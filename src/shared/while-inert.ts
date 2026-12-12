// Run `run` with `element` inert, then give the element back the inert state
// it had: an element already inert stays so. A modal dialog's close() puts
// focus back on what had it before showModal(), and the browser's focusing
// steps pass over an inert element, which is how a close that must not
// return focus there keeps it away.
export function whileInert<T>(element: Element, run: () => T): T {
  const wasInert = element.hasAttribute("inert");
  if (!wasInert) element.setAttribute("inert", "");
  try {
    return run();
  } finally {
    if (!wasInert) element.removeAttribute("inert");
  }
}
