// Whether a click on a link carries a modifier that asks for the browser's
// own link handling (Meta or Ctrl: a new tab; Shift: a new window; Alt: a
// download). Code that handles a link's click itself (a same-document jump,
// a media viewer) leaves such a click to the browser. The one test for
// every such handler.
export function hasLinkModifier(event: Pick<MouseEvent, "metaKey" | "ctrlKey" | "shiftKey" | "altKey">): boolean {
  return event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
}
