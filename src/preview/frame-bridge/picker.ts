// The element picker: while on, the element under the pointer is outlined
// with its element path, a click picks it, and Escape cancels. Shared by the
// frame bridge (rendered HTML, inside the sandboxed page) and the in-page
// preview (rendered Markdown and AsciiDoc).
//
// The page's own handlers must not run while picking, so pointer, mouse,
// touch and click events aimed at a pickable element are stopped in the
// capture phase on the window, before any page listener on the target or its
// ancestors. In the frame the bridge script runs first, so its window
// listeners also precede the page's own window capture listeners. Touch
// starts and ends are stopped but not prevented, so the page still scrolls
// and the tap still produces the click that picks.

export type PickerOptions = {
  window: Window;
  // Only elements strictly inside `root` can be picked; null means anything
  // below <body>.
  root: Element | null;
  // The overlay's label for an element (its element path).
  label(element: Element): string;
  // A click picks: `confirm` is true for a mouse or pen click, false for a
  // touch tap, which only highlights and leaves the confirming to the caller.
  onPick(element: Element, confirm: boolean): void;
  onCancel(): void;
};

export type Picker = {
  // Outlines `element`, or clears the outline.
  highlight(element: Element | null): void;
  stop(): void;
};

const STOPPED_EVENTS = ["pointerdown", "pointerup", "mousedown", "mouseup", "dblclick", "auxclick", "contextmenu", "touchstart", "touchend"] as const;
const PREVENTED_EVENTS = new Set(["pointerdown", "mousedown", "mouseup", "dblclick", "auxclick", "contextmenu"]);

const OVERLAY_CSS = `
:host { all: initial; }
.box { position: fixed; pointer-events: none; z-index: 2147483647; box-sizing: border-box;
  border: 2px solid #2f81f7; background: rgb(47 129 247 / 12%); border-radius: 2px; }
.label { position: fixed; pointer-events: none; z-index: 2147483647; max-width: min(32rem, 90vw);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 2px 6px; border-radius: 4px;
  background: #1f2328; color: #ffffff; font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; }
[hidden] { display: none; }
`;

export function startPicker(options: PickerOptions): Picker {
  const { window: win, root } = options;
  const doc = win.document;
  const host = doc.createElement("uatu-picker-overlay");
  host.setAttribute("data-uatu-picker", "");
  const shadow = host.attachShadow({ mode: "open" });
  const style = doc.createElement("style");
  style.textContent = OVERLAY_CSS;
  const box = doc.createElement("div");
  box.className = "box";
  const label = doc.createElement("div");
  label.className = "label";
  shadow.append(style, box, label);
  box.hidden = true;
  label.hidden = true;
  (doc.body ?? doc.documentElement).append(host);

  let current: Element | null = null;
  let lastPointerType = "mouse";

  const pickable = (target: EventTarget | null): Element | null => {
    if (!target || (target as Node).nodeType !== 1) return null;
    const element = target as Element;
    if (host.contains(element)) return null;
    if (root) return element !== root && root.contains(element) ? element : null;
    const tag = element.tagName.toLowerCase();
    return tag === "html" || tag === "body" ? null : element;
  };

  const place = () => {
    if (!current || !current.isConnected) {
      box.hidden = true;
      label.hidden = true;
      return;
    }
    const rect = current.getBoundingClientRect();
    Object.assign(box.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` });
    box.hidden = false;
    label.hidden = false;
    const labelTop = rect.top >= 22 ? rect.top - 22 : rect.bottom + 2;
    Object.assign(label.style, { left: `${Math.max(0, rect.left)}px`, top: `${Math.max(0, labelTop)}px` });
  };

  const highlight = (element: Element | null) => {
    if (element !== current) {
      current = element;
      label.textContent = element ? options.label(element) : "";
    }
    place();
  };

  const onMove = (event: PointerEvent) => {
    if (event.pointerType === "touch") return;
    const element = pickable(event.target);
    if (element) highlight(element);
  };

  const onStopped = (event: Event) => {
    if (!pickable(event.target)) return;
    if (event.type === "pointerdown") lastPointerType = (event as PointerEvent).pointerType || "mouse";
    if (event.type === "touchstart") lastPointerType = "touch";
    if (PREVENTED_EVENTS.has(event.type) && !(event.type === "pointerdown" && lastPointerType === "touch")) event.preventDefault();
    event.stopImmediatePropagation();
  };

  const onClick = (event: MouseEvent) => {
    const element = pickable(event.target);
    if (!element) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const pointerType = (event as PointerEvent).pointerType || lastPointerType;
    highlight(element);
    options.onPick(element, pointerType !== "touch");
  };

  const onKey = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopImmediatePropagation();
    options.onCancel();
  };

  const capture = { capture: true } as const;
  win.addEventListener("pointermove", onMove, capture);
  for (const type of STOPPED_EVENTS) win.addEventListener(type, onStopped, capture);
  win.addEventListener("click", onClick, capture);
  win.addEventListener("keydown", onKey, capture);
  win.addEventListener("scroll", place, { capture: true, passive: true });
  win.addEventListener("resize", place);

  return {
    highlight,
    stop() {
      win.removeEventListener("pointermove", onMove, capture);
      for (const type of STOPPED_EVENTS) win.removeEventListener(type, onStopped, capture);
      win.removeEventListener("click", onClick, capture);
      win.removeEventListener("keydown", onKey, capture);
      win.removeEventListener("scroll", place, capture);
      win.removeEventListener("resize", place);
      host.remove();
      current = null;
    },
  };
}
