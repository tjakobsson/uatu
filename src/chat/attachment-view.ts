// What a chat attachment thumbnail tells the viewer it opens: its source, its
// name and the MIME type chat recorded when it took the image in. One
// contract for the controls the composer strip (ui.ts) and the timeline
// (timeline-renderer.ts) make and for the click that reads them (ui.ts).

import { escapeHtmlAttribute } from "../shared/html";

export type AttachmentView = { source: string; name: string; type: string };

const SOURCE = "data-attachment-view";
const NAME = "data-attachment-view-name";
const TYPE = "data-attachment-view-type";

// A control that opens an attachment in the viewer.
export const ATTACHMENT_VIEW_SELECTOR = `[${SOURCE}]`;

// A control that opens `source` in the viewer.
export function attachmentViewSelectorFor(source: string): string {
  return `[${SOURCE}="${CSS.escape(source)}"]`;
}

// The contract as HTML attributes, escaped, for markup built as a string.
// Each value reads back exactly: a carriage return is written as a character
// reference, which the HTML parser keeps, where a literal one (alone or in
// CRLF) would be read as a line feed.
export function attachmentViewAttributes(view: AttachmentView): string {
  const attribute = (value: string) => escapeHtmlAttribute(value).replaceAll("\r", "&#13;");
  return `${SOURCE}="${attribute(view.source)}" ${NAME}="${attribute(view.name)}" ${TYPE}="${attribute(view.type)}"`;
}

export function setAttachmentView(element: Element, view: AttachmentView): void {
  element.setAttribute(SOURCE, view.source);
  element.setAttribute(NAME, view.name);
  element.setAttribute(TYPE, view.type);
}

// What a control says, or null where it opens nothing (no source).
export function readAttachmentView(element: Element): AttachmentView | null {
  const source = element.getAttribute(SOURCE);
  if (!source) return null;
  return { source, name: element.getAttribute(NAME) ?? "attachment", type: element.getAttribute(TYPE) ?? "" };
}

// The attachment's bytes are gone: the control opens nothing any more.
export function clearAttachmentView(element: Element): void {
  element.removeAttribute(SOURCE);
}
