// aria-busy on the preview: true from the page's start until the first file (or
// the message in its place) is shown, and again while another load is on its
// way. The newest load owns it, so one it overtook cannot end the wait.

const preview = document.querySelector<HTMLElement>("#preview");
let newest = 0;

/** A load has started. Call what it returns once it has shown something or given up. */
export function previewBusy(): () => void {
  const own = ++newest;
  preview?.setAttribute("aria-busy", "true");
  return () => {
    if (own === newest) preview?.removeAttribute("aria-busy");
  };
}

/** What the preview shows now is all it is going to show. */
export function previewSettled(): void {
  previewBusy()();
}
