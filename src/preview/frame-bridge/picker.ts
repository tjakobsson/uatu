// The element picker: while on, the element under a mouse or pen pointer is
// outlined with its element path; a click or tap marks one element (or
// unmarks a marked one) and a drag draws a box that marks the elements
// it covers by half or more (mark-set.ts holds the rules). The marks build up one set, each
// marked element outlined, until the caller adds or cancels them; Escape
// cancels. Shared by the frame bridge (rendered HTML, inside the sandboxed
// page) and the in-page preview (rendered Markdown and AsciiDoc).
//
// The page's own handlers must not run while picking, so pointer, mouse,
// touch and click events aimed inside the picking area are stopped in the
// capture phase on the window, before any page listener on the target or its
// ancestors. In the frame the bridge script runs first, so its window
// listeners also precede the page's own window capture listeners.
//
// A mouse drag draws a box at once. A finger or pen drag scrolls; it draws a
// box after a long press (press-rules.ts holds the rules), which shows a mark
// around the press point.
//
// The picker scrolls for the finger itself: the browser never pans the
// picking area while picking. iOS Safari can commit a touch to its own pan
// before the long press decides what the touch is, and then ignores
// preventDefault, so on touch input the picking area is `touch-action: none`
// while picking (which also turns pinch zoom off there) and every touchmove
// aimed inside it is prevented, by a non-passive listener in place before
// any touch starts (iOS ignores one added during the touch). A drag before
// the long press scrolls the viewport by the finger's move and, after the
// lift, flings on with the finger's velocity, decaying every animation
// frame, until it slows down, meets the end or another press stops it. If
// the browser takes a touch in box mode anyway and cancels its pointer, the
// box follows the touch's own events until the finger lifts.
//
// While picking, the picking area selects no text, shows no touch callout,
// drags no link or image and does not zoom on a double tap, so a long press
// opens no loupe, menu or drag (each would cancel the pointer); a selection
// already in it is cleared, so no selection handles take the touch. Stopping
// the picker removes all of it. A mouse or a touch keeps its pointer while
// it leaves the frame or the element it pressed (implicit capture, in
// Chromium and WebKit alike).
//
// A box drag held near the scrolling viewport's top or bottom edge scrolls
// it, and the box keeps its start in the document, so it grows as the
// content scrolls.

import { addMarks, boxFromPoints, elementsInBox, toggleMark, type MarkPoint, type MarkRect } from "./mark-set";
import {
  cancelOutcome, edgeScrollStep, FLING_VELOCITY_WINDOW_MS, flingStep, flingVelocity, LONG_PRESS_MS, nextPressState, pressOutcome,
  type MoveSample, type PressState,
} from "./press-rules";

// The viewport the picking area scrolls in.
export type PickerEdges = { top: number; bottom: number; left: number; right: number };

export type PickerViewport = {
  // Its visible part's edges, in client coordinates.
  edges(): PickerEdges;
  // How far it is scrolled down.
  offset(): number;
  // Scrolls at once (`behavior: "instant"`), whatever the page's
  // `scroll-behavior`: the picker reads the offset right after each step,
  // and a smooth scroll would not have moved yet.
  scrollBy(dy: number): void;
};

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
  // Where the picking area scrolls; the window when absent.
  viewport?: PickerViewport;
};

export type Picker = {
  // Empties the marked set.
  clear(): void;
  stop(): void;
};

// Stopped inside the picking area; all but touchstart also prevented, so a
// mouse drag selects no text and drags no link or image.
const STOPPED_EVENTS = ["mousedown", "mouseup", "dblclick", "auxclick", "contextmenu", "dragstart", "selectstart", "touchstart"] as const;
const PREVENTED_EVENTS = new Set(["mousedown", "mouseup", "dblclick", "auxclick", "contextmenu", "dragstart", "selectstart"]);
// Elements a box looks at, at most: a bound on one drag's work.
const MAX_BOX_CANDIDATES = 20_000;
// Media that is a candidate for a box whatever its display.
const REPLACED_TAGS = new Set(["img", "svg", "video", "canvas", "iframe", "picture", "object", "embed", "math"]);
// The element path label's height before it has been laid out once.
const LABEL_HEIGHT = 20;

const OVERLAY_CSS = `
:host { all: initial; }
.box, .mark, .drag { position: fixed; pointer-events: none; z-index: 2147483647; box-sizing: border-box; border-radius: 2px; }
.box { border: 2px solid #2f81f7; background: rgb(47 129 247 / 12%); }
.mark { border: 2px solid #2f81f7; background: rgb(47 129 247 / 22%); box-shadow: 0 0 0 1px rgb(255 255 255 / 70%); }
.drag { border: 1px dashed #2f81f7; background: rgb(47 129 247 / 8%); }
.press { position: fixed; pointer-events: none; z-index: 2147483647; width: 72px; height: 72px; margin: -36px 0 0 -36px;
  border-radius: 50%; border: 2px solid #2f81f7; background: rgb(47 129 247 / 25%); box-shadow: 0 0 0 4px rgb(47 129 247 / 15%); }
.label { position: fixed; pointer-events: none; z-index: 2147483647; box-sizing: border-box; max-width: min(32rem, 90vw);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 2px 6px; border-radius: 4px;
  background: #1f2328; color: #ffffff; font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; }
[hidden] { display: none; }
`;

// The picking area while picking: no text selection, touch callout, drag or
// double-tap zoom, on every element inside it (a page's own rules included),
// and on touch input no browser panning or zooming at all (see the header).
const PICKING_ATTRIBUTE = "data-uatu-picking";
const pickingCss = (touchAction: "none" | "manipulation") => `[${PICKING_ATTRIBUTE}], [${PICKING_ATTRIBUTE}] * {
  -webkit-touch-callout: none !important; -webkit-user-select: none !important; user-select: none !important;
  -webkit-user-drag: none !important; touch-action: ${touchAction} !important; }`;

// Whether this window takes touch input: a touch screen, or a coarse pointer.
function takesTouch(win: Window): boolean {
  return (win.navigator.maxTouchPoints ?? 0) > 0 || Boolean(win.matchMedia?.("(any-pointer: coarse)").matches);
}

type Gesture = {
  pointerId: number;
  pointerType: string;
  // Where the press started, in client coordinates at `startOffset`.
  start: MarkPoint;
  startOffset: number;
  // The pointer's latest position.
  last: MarkPoint;
  target: Element | null;
  state: PressState;
  longPressTimer: number | undefined;
  // The browser cancelled the pointer of this touch in box mode: the
  // touch's own events carry on.
  followingTouch: boolean;
  // The press stopped a fling.
  stoppedFling: boolean;
  // The pointer's recent positions, for the fling after a scroll.
  samples: MoveSample[];
};

function windowViewport(win: Window): PickerViewport {
  return {
    edges: () => ({ top: 0, bottom: win.innerHeight, left: 0, right: win.innerWidth }),
    offset: () => win.scrollY,
    scrollBy: dy => win.scrollBy({ top: dy, behavior: "instant" }),
  };
}

function placeBox(element: HTMLElement, rect: { left: number; top: number; width: number; height: number }): void {
  Object.assign(element.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` });
  element.hidden = false;
}

// An element's outline, cut to the viewport's visible part on both axes: the
// overlay is fixed over the whole window, and an element scrolled past the
// picking area's edge (under the Chat pane of a split, say) or wider than it
// (a long line in a code block beside Chat) is not outlined there. Hidden
// while none of it shows; the element stays marked.
function placeClipped(element: HTMLElement, rect: DOMRect, edges: PickerEdges): void {
  const top = Math.max(rect.top, edges.top);
  const bottom = Math.min(rect.bottom, edges.bottom);
  const left = Math.max(rect.left, edges.left);
  const right = Math.min(rect.right, edges.right);
  if (bottom <= top || right <= left) {
    element.hidden = true;
    return;
  }
  placeBox(element, { left, top, width: right - left, height: bottom - top });
}

export function startPicker(options: PickerOptions): Picker {
  const { window: win, root } = options;
  const viewport = options.viewport ?? windowViewport(win);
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
  const pressMark = doc.createElement("div");
  pressMark.className = "press";
  shadow.append(style, marks, box, drag, label, pressMark);
  box.hidden = true;
  drag.hidden = true;
  label.hidden = true;
  pressMark.hidden = true;
  (doc.body ?? doc.documentElement).append(host);

  // No selection or callout in the picking area (see the header).
  const pickingArea = root ?? doc.documentElement;
  pickingArea.setAttribute(PICKING_ATTRIBUTE, "");
  const pickingStyle = doc.createElement("style");
  pickingStyle.setAttribute("data-uatu-picker", "");
  pickingStyle.textContent = pickingCss(takesTouch(win) ? "none" : "manipulation");
  (doc.head ?? doc.documentElement).append(pickingStyle);
  const selection = doc.getSelection();
  if (selection && selection.rangeCount > 0 && selection.getRangeAt(0).intersectsNode(pickingArea)) selection.removeAllRanges();

  let hovered: Element | null = null;
  let marked: Element[] = [];
  let gesture: Gesture | null = null;
  // When the last press ended: the click that follows it has nothing to do.
  let pressEndedAt = -Infinity;
  // The pending edge-scroll animation frame.
  let edgeScrollFrame = 0;
  // A fling: its pending animation frame, velocity (CSS pixels per
  // millisecond, the finger's direction) and last step's time.
  let flingFrame = 0;
  let flingVelocityNow = 0;
  let flingAt = 0;
  // The part of a finger scroll not yet scrolled: the viewport scrolls in
  // whole pixels, so a fraction would otherwise be lost every frame.
  let scrollCarry = 0;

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
    if (!hovered || !hovered.isConnected || gesture?.state === "box") {
      box.hidden = true;
      label.hidden = true;
      return;
    }
    const rect = hovered.getBoundingClientRect();
    const edges = viewport.edges();
    const { top, bottom } = edges;
    placeClipped(box, rect, edges);
    // The label names what it sits on: none while the element is scrolled
    // out of the visible area, above it when there is room, else below it,
    // else just inside its top, and always within the visible area's width.
    if (rect.bottom <= top || rect.top >= bottom || rect.right <= edges.left || rect.left >= edges.right) {
      label.hidden = true;
      return;
    }
    label.hidden = false;
    // Never wider than the visible area (a narrow pane beside Chat): a long
    // name is cut with an ellipsis rather than reaching past the pane.
    label.style.maxWidth = `min(32rem, 90vw, ${Math.max(0, Math.floor(edges.right - edges.left))}px)`;
    const height = label.offsetHeight || LABEL_HEIGHT;
    const labelTop = rect.top - height - 2 >= top ? rect.top - height - 2
      : rect.bottom + 2 + height <= bottom ? rect.bottom + 2
      : Math.max(top, rect.top);
    const left = Math.max(edges.left, Math.min(rect.left, edges.right - label.offsetWidth));
    Object.assign(label.style, { left: `${left}px`, top: `${labelTop}px` });
  };

  const placeMarks = () => {
    while (marks.children.length < marked.length) {
      const outline = doc.createElement("div");
      outline.className = "mark";
      marks.append(outline);
    }
    while (marks.children.length > marked.length) marks.lastElementChild!.remove();
    const edges = viewport.edges();
    marked.forEach((element, index) => placeClipped(marks.children[index] as HTMLElement, element.getBoundingClientRect(), edges));
  };

  // The press's start where it is now: it keeps its place in the document
  // as the viewport scrolls.
  const startNow = (pressed: Gesture): MarkPoint => ({ x: pressed.start.x, y: pressed.start.y - (viewport.offset() - pressed.startOffset) });

  const showDrag = () => {
    if (gesture?.state !== "box") return;
    const area = boxFromPoints(startNow(gesture), gesture.last);
    placeBox(drag, { left: area.left, top: area.top, width: area.right - area.left, height: area.bottom - area.top });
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
    showDrag();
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

  // The elements a box can mark: those with a box of their own that is not
  // a run of text. Inline elements (links, emphasis, inline code, spans) and
  // table cells (their row is the unit) are left out; replaced media
  // (images, svg, video, canvas, iframes) are in, though inline by default.
  const isBlockLevel = (element: Element): boolean => {
    if (REPLACED_TAGS.has(element.tagName.toLowerCase())) return true;
    const display = win.getComputedStyle(element).display;
    return display !== "inline" && display !== "contents" && display !== "none" && display !== "table-cell";
  };

  const markBox = (area: MarkRect) => {
    const scope = root ?? doc.body;
    if (!scope) return;
    const candidates: { node: Element; rect: MarkRect }[] = [];
    for (const element of scope.querySelectorAll("*")) {
      if (candidates.length >= MAX_BOX_CANDIDATES) break;
      if (element === host || !isBlockLevel(element)) continue;
      candidates.push({ node: element, rect: element.getBoundingClientRect() });
    }
    const visible = (element: Element) => {
      const check = (element as Element & { checkVisibility?: (options?: object) => boolean }).checkVisibility;
      return check ? check.call(element, { visibilityProperty: true, opacityProperty: true }) : true;
    };
    const inside = elementsInBox(candidates, area, contains, visible);
    const result = addMarks(marked, inside, contains);
    setMarked(result.marked, result.limited);
  };

  // Scrolls the viewport while a box drag is held near its edge, one step a
  // frame, until the drag ends, leaves the edge zone or the viewport stops.
  const edgeScroll = () => {
    edgeScrollFrame = 0;
    if (gesture?.state !== "box") return;
    const { top, bottom } = viewport.edges();
    const step = edgeScrollStep(gesture.last.y, top, bottom);
    if (step === 0) return;
    const before = viewport.offset();
    viewport.scrollBy(step);
    if (viewport.offset() === before) return;
    showDrag();
    edgeScrollFrame = win.requestAnimationFrame(edgeScroll);
  };

  const stopEdgeScroll = () => {
    if (edgeScrollFrame) win.cancelAnimationFrame(edgeScrollFrame);
    edgeScrollFrame = 0;
  };

  // Scrolls the viewport as a finger moving `fingerDy` down drags the content
  // with it. Whether it moved (false at its end).
  const scrollWithFinger = (fingerDy: number): boolean => {
    scrollCarry -= fingerDy;
    const whole = Math.trunc(scrollCarry);
    if (whole === 0) return true;
    scrollCarry -= whole;
    const before = viewport.offset();
    viewport.scrollBy(whole);
    return viewport.offset() !== before;
  };

  // Whether a fling was running; it stops.
  const stopFling = (): boolean => {
    const running = flingFrame !== 0;
    if (running) win.cancelAnimationFrame(flingFrame);
    flingFrame = 0;
    return running;
  };

  const flingFrameStep = (now: number) => {
    const step = flingStep(flingVelocityNow, now - flingAt);
    flingAt = now;
    flingVelocityNow = step.velocity;
    flingFrame = scrollWithFinger(step.distance) && step.velocity !== 0 ? win.requestAnimationFrame(flingFrameStep) : 0;
  };

  const startFling = (velocity: number) => {
    stopFling();
    if (velocity === 0) return;
    flingVelocityNow = velocity;
    flingAt = win.performance.now();
    flingFrame = win.requestAnimationFrame(flingFrameStep);
  };

  const endGesture = () => {
    if (gesture) win.clearTimeout(gesture.longPressTimer);
    stopEdgeScroll();
    gesture = null;
    drag.hidden = true;
    pressMark.hidden = true;
    placeHover();
  };

  // A finger rested long enough: box mode, shown at the press point.
  const onLongPress = (pressed: Gesture) => {
    if (gesture !== pressed) return;
    pressed.longPressTimer = undefined;
    pressed.state = nextPressState(pressed.state, { kind: "long-press" }, true);
    if (pressed.state !== "armed") return;
    Object.assign(pressMark.style, { left: `${pressed.start.x}px`, top: `${pressed.start.y}px` });
    pressMark.hidden = false;
    (win.navigator as Navigator & { vibrate?: (pattern: number) => boolean }).vibrate?.(10);
  };

  // Touch and pen (an iPad Pencil, a stylus) scroll on a drag and draw a box
  // only after a long press; a mouse draws a box at once.
  const dragScrolls = (pointerType: string) => pointerType === "touch" || pointerType === "pen";

  // Ends the press with `outcome`, the box drawn to `end`.
  const finishGesture = (outcome: "tap" | "box" | "none", end: MarkPoint, timeStamp: number) => {
    const ended = gesture;
    if (!ended) return;
    const start = startNow(ended);
    endGesture();
    pressEndedAt = timeStamp;
    if (outcome === "box") {
      markBox(boxFromPoints(start, end));
      // The element hovered before the drag is no longer under the
      // pointer: the next move shows what is.
      hover(null);
    }
    else if (outcome === "tap") tap(ended.target, ended.pointerType);
  };

  // The pressed pointer (or the touch it follows) moved to `point`.
  const moveGesture = (pressed: Gesture, point: MarkPoint) => {
    const before = pressed.state;
    const previous = pressed.last;
    pressed.last = point;
    const now = win.performance.now();
    pressed.samples.push({ t: now, y: point.y });
    while (pressed.samples.length > 2 && now - pressed.samples[0]!.t > FLING_VELOCITY_WINDOW_MS) pressed.samples.shift();
    pressed.state = nextPressState(before, { kind: "move", from: startNow(pressed), to: point }, dragScrolls(pressed.pointerType));
    if (pressed.state !== before) {
      win.clearTimeout(pressed.longPressTimer);
      pressMark.hidden = true;
      placeHover();
    }
    // The content follows the finger, from the press point on.
    if (pressed.state === "scroll") scrollWithFinger(point.y - (before === "scroll" ? previous.y : pressed.start.y));
    if (pressed.state === "box") {
      showDrag();
      // A browser that took the touch scrolls it itself.
      if (!edgeScrollFrame && !pressed.followingTouch) edgeScrollFrame = win.requestAnimationFrame(edgeScroll);
    }
  };

  const onPointerDown = (event: PointerEvent) => {
    // Any press stops a fling, as a touch stops the browser's own.
    const stoppedFling = stopFling();
    if (!inArea(event.target)) return;
    if (!dragScrolls(event.pointerType)) event.preventDefault();
    event.stopImmediatePropagation();
    // A second finger is a pinch or a two-finger pan, not a pick.
    if (!event.isPrimary || (event.pointerType === "mouse" && event.button !== 0)) {
      endGesture();
      return;
    }
    endGesture();
    scrollCarry = 0;
    const start = { x: event.clientX, y: event.clientY };
    const pressed: Gesture = {
      pointerId: event.pointerId, pointerType: event.pointerType, start, startOffset: viewport.offset(), last: start,
      target: markable(event.target), state: "pending", longPressTimer: undefined, followingTouch: false, stoppedFling,
      samples: [{ t: win.performance.now(), y: start.y }],
    };
    if (dragScrolls(event.pointerType)) pressed.longPressTimer = win.setTimeout(() => onLongPress(pressed), LONG_PRESS_MS);
    gesture = pressed;
  };

  const onPointerMove = (event: PointerEvent) => {
    if (gesture && event.pointerId === gesture.pointerId) {
      // The button was released outside the window.
      if (event.pointerType === "mouse" && event.buttons === 0) {
        endGesture();
        return;
      }
      if (!gesture.followingTouch) moveGesture(gesture, { x: event.clientX, y: event.clientY });
      return;
    }
    if (event.pointerType === "touch") return;
    const element = markable(event.target);
    if (element) hover(element);
  };

  const onPointerUp = (event: PointerEvent) => {
    if (gesture && event.pointerId === gesture.pointerId && !gesture.followingTouch) {
      const ended = gesture;
      finishGesture(pressOutcome(ended.state, ended.stoppedFling), { x: event.clientX, y: event.clientY }, event.timeStamp);
      if (ended.state === "scroll") startFling(flingVelocity(ended.samples, win.performance.now()));
    }
    if (inArea(event.target)) event.stopImmediatePropagation();
  };

  // The browser took the pointer: a touch in box mode follows its touch
  // events (see the header); otherwise a box drawn so far is marked.
  const onPointerCancel = (event: PointerEvent) => {
    if (!gesture || event.pointerId !== gesture.pointerId || gesture.followingTouch) return;
    const outcome = cancelOutcome(gesture.state, gesture.pointerType === "touch");
    if (outcome === "follow-touch") {
      gesture.followingTouch = true;
      stopEdgeScroll();
    }
    else finishGesture(outcome, gesture.last, event.timeStamp);
  };

  const onStopped = (event: Event) => {
    if (!inArea(event.target)) return;
    if (PREVENTED_EVENTS.has(event.type)) event.preventDefault();
    event.stopImmediatePropagation();
  };

  // The browser does not pan or zoom the picking area (see the header).
  const onTouchMove = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (gesture?.followingTouch && event.touches.length === 1 && touch) moveGesture(gesture, { x: touch.clientX, y: touch.clientY });
    if (!inArea(event.target)) return;
    if (event.cancelable) event.preventDefault();
    event.stopImmediatePropagation();
  };

  // The finger a box follows lifted (marking the box) or was cancelled
  // (marking the box drawn so far).
  const onTouchEnd = (event: TouchEvent) => {
    if (gesture?.followingTouch && event.touches.length === 0) {
      const touch = event.changedTouches[0];
      const end = touch ? { x: touch.clientX, y: touch.clientY } : gesture.last;
      const outcome = event.type === "touchend" ? pressOutcome(gesture.state) : cancelOutcome(gesture.state, false);
      if (outcome !== "follow-touch") finishGesture(outcome, end, event.timeStamp);
    }
    if (inArea(event.target)) event.stopImmediatePropagation();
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
  win.addEventListener("touchend", onTouchEnd, capture);
  win.addEventListener("touchcancel", onTouchEnd, capture);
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
      win.removeEventListener("touchend", onTouchEnd, capture);
      win.removeEventListener("touchcancel", onTouchEnd, capture);
      win.removeEventListener("click", onClick, capture);
      win.removeEventListener("keydown", onKey, capture);
      win.removeEventListener("scroll", place, capture);
      win.removeEventListener("resize", place);
      endGesture();
      stopFling();
      pickingArea.removeAttribute(PICKING_ATTRIBUTE);
      pickingStyle.remove();
      host.remove();
      hovered = null;
      marked = [];
    },
  };
}
