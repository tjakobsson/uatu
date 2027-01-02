// The Side by side / Stacked chooser, first of the header's view options, shown
// while Both is. Kept free of `appState` and module-level DOM lookups so
// the mount-in-place contract can be unit tested; `layout.ts` supplies the
// elements, the current layout, and the click handler.
//
// The toolbar is created once and then only *updated* on later renders. Every
// document render (a layout switch completing, a live reload of the open file)
// calls `ensureLayoutToolbar`. When that used to remove and rebuild the
// toolbar, a render landing between a click's mousedown and mouseup left the
// two events on different buttons, the browser fired no click, and the user's
// layout choice was silently dropped.

import { attachRadioKeys, syncRadioTabStop } from "../shared/radio-group";
import type { ViewLayout } from "../shared/types";

export const LAYOUT_TOOLBAR_SEGMENTS: ReadonlyArray<{ value: ViewLayout; label: string; name: string; title: string }> = [
  { value: "split-h", label: "Side by side", name: "Side by side, Source and Rendered", title: "Show Source and Rendered side by side" },
  { value: "split-v", label: "Stacked", name: "Stacked, Source above Rendered", title: "Show Source above Rendered" },
];

// A segmented control like every other in the header.
export function renderLayoutToolbar(
  doc: Document,
  current: ViewLayout,
  onSelect: (next: ViewLayout) => void,
  sideBySideFits = true,
  offered = sideBySideFits,
): HTMLElement {
  const toolbar = doc.createElement("div");
  toolbar.className = "view-control uatu-layout-toolbar";
  toolbar.setAttribute("role", "radiogroup");
  toolbar.setAttribute("aria-label", "Arrange Source and Rendered");

  for (const segment of LAYOUT_TOOLBAR_SEGMENTS) {
    const button = doc.createElement("button");
    button.type = "button";
    button.className = "view-segment uatu-layout-toolbar-segment";
    button.setAttribute("role", "radio");
    button.setAttribute("data-layout-value", segment.value);
    button.setAttribute("aria-label", segment.name);
    button.title = segment.title;
    button.textContent = segment.label;
    button.addEventListener("click", () => onSelect(segment.value));
    toolbar.appendChild(button);
  }

  attachRadioKeys(toolbar);
  syncLayoutToolbar(toolbar, current, sideBySideFits, offered);
  return toolbar;
}

// The layout on screen: a stored side-by-side is shown stacked while the
// preview is too narrow for it (see layout.ts), unless the reader chose it there.
export function shownLayout(current: ViewLayout, sideBySideFits: boolean): ViewLayout {
  return current === "split-h" && !sideBySideFits ? "split-v" : current;
}

// Reflect `current` on an existing toolbar's segments without touching the
// elements themselves. `offered` is false where two columns are out of the
// question and there is nothing to choose; in a view other than Both there is
// nothing to arrange, at any width.
export function syncLayoutToolbar(toolbar: HTMLElement, current: ViewLayout, sideBySideFits = true, offered = sideBySideFits): void {
  const shown = shownLayout(current, sideBySideFits);
  toolbar.toggleAttribute("hidden", !offered || toolbar.hasAttribute("data-withdrawn"));
  for (const button of toolbar.querySelectorAll<HTMLElement>(".uatu-layout-toolbar-segment")) {
    const value = button.getAttribute("data-layout-value");
    const isActive = value === shown;
    button.setAttribute("aria-checked", String(isActive));
    button.classList.toggle("is-active", isActive);
  }
  syncRadioTabStop(toolbar);
}

// Show the toolbar at the start of the view options, or hide it. An existing
// toolbar is updated in place, never replaced.
export function ensureLayoutToolbar(
  options: HTMLElement,
  show: boolean,
  current: ViewLayout,
  onSelect: (next: ViewLayout) => void,
  sideBySideFits = true,
  offered = sideBySideFits,
): void {
  const existing = options.querySelector<HTMLElement>(".uatu-layout-toolbar");
  existing?.toggleAttribute("data-withdrawn", !show);
  if (!show) existing?.toggleAttribute("hidden", true);
  else if (existing) syncLayoutToolbar(existing, current, sideBySideFits, offered);
  else options.prepend(renderLayoutToolbar(options.ownerDocument, current, onSelect, sideBySideFits, offered));
}
