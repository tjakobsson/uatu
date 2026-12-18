let pending: (() => void) | null = null;
let observer: MutationObserver | null = null;
let materialized = false;

/**
 * Touch mode shows Preview on its own tab, or beside the active tab while
 * the split is showing (shell/split.ts stamps `data-split`). Anywhere else
 * nothing covers it.
 */
function previewHidden(root: HTMLElement): boolean {
  if (root.getAttribute("data-ui-mode") !== "touch") return false;
  if (root.getAttribute("data-active-tab") === "preview") return false;
  const split = root.getAttribute("data-split");
  return split !== "side" && split !== "stacked";
}

/** Defer the first hidden preview. Mounted previews retain live navigation updates. */
export function deferHiddenPreview(presentCurrent: () => void): boolean {
  const root = document.documentElement;
  if (!previewHidden(root)) { pending = null; materialized = true; return false; }
  if (materialized) return false;
  pending = presentCurrent;
  if (!observer) {
    observer = new MutationObserver(() => {
      if (previewHidden(root)) return;
      const present = pending;
      pending = null;
      present?.();
    });
    observer.observe(root, { attributes: true, attributeFilter: ["data-ui-mode", "data-active-tab", "data-split"] });
  }
  return true;
}
