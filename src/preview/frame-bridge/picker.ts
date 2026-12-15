// The element picker: while on, the element under a mouse or pen pointer is
// outlined with its element path; a click or tap marks one element (or
// unmarks a marked one) and a drag draws a box that marks the elements
// inside it (mark-set.ts holds the rules). The marks build up one set, each
// marked element outlined, until the caller adds or cancels them; Escape
// cancels. The same with mouse, pen and touch. Shared by the frame bridge
// (rendered HTML, inside the sandboxed page) and the in-page preview
// (rendered Markdown and AsciiDoc).
//
// The page's own handlers must not run while picking, so pointer, mouse,
// touch and click events aimed inside the picking area are stopped in the
// capture phase on the window, before any page listener on the target or its
// ancestors. In the frame the bridge script runs first, so its window
// listeners also precede the page's own window capture listeners.
//
// A one-finger drag draws a box instead of scrolling: the picking area gets
// `touch-action: pinch-zoom`, which leaves two-finger panning and zooming to
// the browser, and a one-finger touchmove is prevented where the browser
// does not honour that. Turning the picker off restores both.

import { addMarks, boxFromPoints, elementsInBox, isDrag, snapToArea, toggleMark, type MarkPoint, type MarkRect } from "./mark-set";

export type PickerOptions = {
  window: Window;
  // Only elements strictly inside `root` can be marked; null means anything
  // below <body>.
  root: Element | null;
  // The overlay's label for an element (its element path).
  label(element: Element): string;
  // The marked set changed: its elements in document order. `limited` when
  // an addition was left out at the set's limit.
  onChange(marked: Element[], limited: boolean): void;
  onCancel(): void;
};

export type Picker = {
  // Empties the marked set.
  clear(): void;
  stop(): void;
};

// Stopped inside the picking area; all but the touch events also prevented,
// so a mouse drag selects no text and drags no link or image.
const STOPPED_EVENTS = ["mousedown", "mouseup", "dblclick", "auxclick", "contextmenu", "dragstart", "selectstart", "touchstart", "touchend"] as const;
const PREVENTED_EVENTS = new Set(["mousedown", "mouseup", "dblclick", "auxclick", "contextmenu", "dragstart", "selectstart"]);
// Elements a box looks at, at most: a bound on one drag's work.
const MAX_BOX_CANDIDATES = 20_000;

const OVERLAY_CSS = `
:host { all: initial; }
.box, .mark, .drag { position: fixed; pointer-events: none; z-index: 2147483647; box-sizing: border-box; border-radius: 2px; }
.box { border: 2px solid #2f81f7; background: rgb(47 129 247 / 12%); }
.mark { border: 2px solid #2f81f7; background: rgb(47 129 247 / 22%); box-shadow: 0 0 0 1px rgb(255 255 255 / 70%); }
.drag { border: 1px dashed #2f81f7; background: rgb(47 129 247 / 8%); }
.label { position: fixed; pointer-events: none; z-index: 2147483647; max-width: min(32rem, 90vw);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 2px 6px; border-radius: 4px;
  background: #1f2328; color: #ffffff; font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; }
[hidden] { display: none; }
`;

type Gesture = { pointerId: number; pointerType: string; start: MarkPoint; target: Element | null; dragging: boolean };

function placeBox(element: HTMLElement, rect: { left: number; top: number; width: number; height: number }): void {
  Object.assign(element.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` });
  element.hidden = false;
}

export function startPicker(options: PickerOptions): Picker {
  const { window: win, root } = options;
  const doc = win.document;
  const host = doc.createElement("uatu-picker-overlay");
  host.setAttribute("data-uatu-picker", "");
  const shadow = host.attachShadow({ mode: "open" });
  const style = doc.createElement("style");
  style.textContent = OVERLAY_CSS;
  const marks = doc.createElement("div");
  const box = doc.createElement("div");
  box.className = "box";
  const drag = doc.createElement("div");
  drag.className = "drag";
  const label = doc.createElement("div");
  label.className = "label";
  shadow.append(style, marks, box, drag, label);
  box.hidden = true;
  drag.hidden = true;
  label.hidden = true;
  (doc.body ?? doc.documentElement).append(host);

  // One-finger drags draw boxes, not scroll (see the header).
  const touchArea = (root ?? doc.documentElement) as HTMLElement;
  const touchAction = { value: touchArea.style.getPropertyValue("touch-action"), priority: touchArea.style.getPropertyPriority("touch-action") };
  touchArea.style.setProperty("touch-action", "pinch-zoom", "important");

  let hovered: Element | null = null;
  let marked: Element[] = [];
  let gesture: Gesture | null = null;
  // When the last press ended: the click that follows it has nothing to do.
  let pressEndedAt = -Infinity;

  const isElement = (target: EventTarget | null): target is Element => Boolean(target) && (target as Node).nodeType === 1;

  // Inside the picking area: where presses are the picker's.
  const inArea = (target: EventTarget | null): boolean => {
    if (!isElement(target) || host.contains(target)) return false;
    return root ? root.contains(target) : true;
  };

  // An element that can be marked.
  const markable = (target: EventTarget | null): Element | null => {
    if (!isElement(target) || host.contains(target)) return null;
    if (root) return target !== root && root.contains(target) ? target : null;
    const tag = target.tagName.toLowerCase();
    return tag === "html" || tag === "body" ? null : target;
  };

  const contains = (outer: Element, inner: Element) => outer.contains(inner);
  const inDocumentOrder = (elements: Element[]) =>
    [...elements].sort((a, b) => (a.compareDocumentPosition(b) & 4 /* FOLLOWING */ ? -1 : 1));

  const placeHover = () => {
    if (!hovered || !hovered.isConnected || gesture?.dragging) {
      box.hidden = true;
      label.hidden = true;
      return;
    }
    const rect = hovered.getBoundingClientRect();
    placeBox(box, rect);
    label.hidden = false;
    const labelTop = rect.top >= 22 ? rect.top - 22 : rect.bottom + 2;
    Object.assign(label.style, { left: `${Math.max(0, rect.left)}px`, top: `${Math.max(0, labelTop)}px` });
  };

  const placeMarks = () => {
    while (marks.children.length < marked.length) {
      const outline = doc.createElement("div");
      outline.className = "mark";
      marks.append(outline);
    }
    while (marks.children.length > marked.length) marks.lastElementChild!.remove();
    marked.forEach((element, index) => placeBox(marks.children[index] as HTMLElement, element.getBoundingClientRect()));
  };

  const place = () => {
    // A page script may have removed a marked element.
    const connected = marked.filter(element => element.isConnected);
    if (connected.length !== marked.length) {
      marked = connected;
      options.onChange([...marked], false);
    }
    placeMarks();
    placeHover();
  };

  const setMarked = (next: Element[], limited: boolean) => {
    marked = inDocumentOrder(next);
    placeMarks();
    options.onChange([...marked], limited);
  };

  const hover = (element: Element | null) => {
    if (element !== hovered) {
      hovered = element;
      label.textContent = element ? options.label(element) : "";
    }
    placeHover();
  };

  const tap = (element: Element | null, pointerType = "mouse") => {
    if (!element) return;
    const result = toggleMark(marked, element, contains);
    setMarked(result.marked, result.limited);
    // A touch has no hover: the tapped element shows its path while marked.
    if (pointerType === "touch") hover(marked.includes(element) ? element : null);
  };

  const markBox = (area: MarkRect) => {
    const scope = root ?? doc.body;
    if (!scope) return;
    const candidates: { node: Element; rect: MarkRect }[] = [];
    for (const element of scope.querySelectorAll("*")) {
      if (candidates.length >= MAX_BOX_CANDIDATES) break;
      if (element === host) continue;
      candidates.push({ node: element, rect: element.getBoundingClientRect() });
    }
    const visible = (element: Element) => {
      const check = (element as Element & { checkVisibility?: (options?: object) => boolean }).checkVisibility;
      return check ? check.call(element, { visibilityProperty: true, opacityProperty: true }) : true;
    };
    const inside = elementsInBox(candidates, snapToArea(area, (root ?? doc.documentElement).getBoundingClientRect()), contains, visible);
    const result = addMarks(marked, inside, contains);
    setMarked(result.marked, result.limited);
  };

  const showDrag = (from: MarkPoint, to: MarkPoint) => {
    const area = boxFromPoints(from, to);
    placeBox(drag, { left: area.left, top: area.top, width: area.right - area.left, height: area.bottom - area.top });
  };

  const endGesture = () => {
    gesture = null;
    drag.hidden = true;
    placeHover();
  };

  const onPointerDown = (event: PointerEvent) => {
    if (!inArea(event.target)) return;
    if (event.pointerType !== "touch") event.preventDefault();
    event.stopImmediatePropagation();
    // A second finger is a pinch or a two-finger pan, not a pick.
    if (!event.isPrimary || (event.pointerType === "mouse" && event.button !== 0)) {
      endGesture();
      return;
    }
    gesture = { pointerId: event.pointerId, pointerType: event.pointerType, start: { x: event.clientX, y: event.clientY }, target: markable(event.target), dragging: false };
  };

  const onPointerMove = (event: PointerEvent) => {
    if (gesture && event.pointerId === gesture.pointerId) {
      // The button was released outside the window.
      if (event.pointerType === "mouse" && event.buttons === 0) {
        endGesture();
        return;
      }
      const point = { x: event.clientX, y: event.clientY };
      if (!gesture.dragging && isDrag(gesture.start, point)) {
        gesture.dragging = true;
        placeHover();
      }
      if (gesture.dragging) showDrag(gesture.start, point);
      return;
    }
    if (event.pointerType === "touch") return;
    const element = markable(event.target);
    if (element) hover(element);
  };

  const onPointerUp = (event: PointerEvent) => {
    if (gesture && event.pointerId === gesture.pointerId) {
      const ended = gesture;
      endGesture();
      pressEndedAt = event.timeStamp;
      if (ended.dragging) markBox(boxFromPoints(ended.start, { x: event.clientX, y: event.clientY }));
      else tap(ended.target, ended.pointerType);
    }
    if (inArea(event.target)) event.stopImmediatePropagation();
  };

  const onPointerCancel = (event: PointerEvent) => {
    if (gesture && event.pointerId === gesture.pointerId) endGesture();
  };

  const onStopped = (event: Event) => {
    if (!inArea(event.target)) return;
    if (PREVENTED_EVENTS.has(event.type)) event.preventDefault();
    event.stopImmediatePropagation();
  };

  // One finger moving draws the box; two fingers still pan and zoom.
  const onTouchMove = (event: TouchEvent) => {
    if (!inArea(event.target)) return;
    if (event.touches.length === 1 && event.cancelable) event.preventDefault();
    event.stopImmediatePropagation();
  };

  // A click's work was done at pointerup; it must not reach the page (a link
  // would navigate). A click without a pointer (the keyboard) marks too.
  const onClick = (event: MouseEvent) => {
    if (!inArea(event.target)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.detail === 0 && event.timeStamp - pressEndedAt > 500) tap(markable(event.target));
  };

  const onKey = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopImmediatePropagation();
    options.onCancel();
  };

  const capture = { capture: true } as const;
  const activeCapture = { capture: true, passive: false } as const;
  win.addEventListener("pointerdown", onPointerDown, capture);
  win.addEventListener("pointermove", onPointerMove, capture);
  win.addEventListener("pointerup", onPointerUp, capture);
  win.addEventListener("pointercancel", onPointerCancel, capture);
  for (const type of STOPPED_EVENTS) win.addEventListener(type, onStopped, capture);
  win.addEventListener("touchmove", onTouchMove, activeCapture);
  win.addEventListener("click", onClick, capture);
  win.addEventListener("keydown", onKey, capture);
  win.addEventListener("scroll", place, { capture: true, passive: true });
  win.addEventListener("resize", place);

  return {
    clear() {
      if (marked.length === 0) return;
      setMarked([], false);
    },
    stop() {
      win.removeEventListener("pointerdown", onPointerDown, capture);
      win.removeEventListener("pointermove", onPointerMove, capture);
      win.removeEventListener("pointerup", onPointerUp, capture);
      win.removeEventListener("pointercancel", onPointerCancel, capture);
      for (const type of STOPPED_EVENTS) win.removeEventListener(type, onStopped, capture);
      win.removeEventListener("touchmove", onTouchMove, activeCapture);
      win.removeEventListener("click", onClick, capture);
      win.removeEventListener("keydown", onKey, capture);
      win.removeEventListener("scroll", place, capture);
      win.removeEventListener("resize", place);
      touchArea.style.removeProperty("touch-action");
      if (touchAction.value) touchArea.style.setProperty("touch-action", touchAction.value, touchAction.priority);
      host.remove();
      hovered = null;
      marked = [];
      gesture = null;
    },
  };
}
