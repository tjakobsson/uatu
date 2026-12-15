// A quote attachment as a chip: the preview's marked quotes in the composer's
// attachments strip (ui.ts) and under the user's words in a sent, pending or
// queued message (timeline-renderer.ts). A chip names the quote's file and
// place, and opens the full quote, read-only, in the quote dialog. One
// contract for the markup both surfaces make and the click that reads it.

import { parseQuote, splitQuotedPrompt } from "../preview/quote";
import { escapeHtml, escapeHtmlAttribute } from "../shared/html";

const TEXT = "data-chat-quote";

// A control that opens a quote in the quote dialog.
export const QUOTE_CHIP_SELECTOR = `[${TEXT}]`;

export type QuoteChipLabel = {
  // The quoted file's name, without its folders.
  file: string;
  // The workspace-relative path.
  path: string;
  // Where in the file: the lines and element path, or "N elements".
  place: string;
  // Whether a note follows the quote (a review comment's).
  note: boolean;
  // The chip's accessible name.
  name: string;
};

// What a chip says about `quote` (its text as preview/quote.ts formats it).
export function quoteChipLabel(quote: string): QuoteChipLabel {
  const head = parseQuote(quote);
  if (!head) return { file: "Quote", path: "", place: "", note: false, name: "Quote" };
  const lines = head.lines ? head.lines.start === head.lines.end ? `line ${head.lines.start}` : `lines ${head.lines.start}–${head.lines.end}` : "";
  const place = head.elements !== null
    ? `${head.elements} elements`
    : [lines, head.elementPath ? (lines ? `(${head.elementPath})` : head.elementPath) : ""].filter(Boolean).join(" ");
  const file = head.path.split("/").filter(Boolean).at(-1) ?? head.path;
  const name = [`Quote from ${file}`, place, head.note ? "with note" : ""].filter(Boolean).join(", ");
  return { file, path: head.path, place, note: head.note !== null, name };
}

// What the composer's attachment count says: "2 images", "1 image, 2 quotes".
export function attachmentCountLabel(images: number, quotes: number): string {
  return [
    images ? `${images} ${images === 1 ? "image" : "images"}` : "",
    quotes ? `${quotes} ${quotes === 1 ? "quote" : "quotes"}` : "",
  ].filter(Boolean).join(", ");
}

// A carriage return is written as a character reference, which the HTML
// parser keeps, where a literal one would be read as a line feed.
const attribute = (value: string) => escapeHtmlAttribute(value).replaceAll("\r", "&#13;");

// The chip for `quote`, as HTML.
export function quoteChipMarkup(quote: string): string {
  const label = quoteChipLabel(quote);
  const place = [label.place, label.note ? "with note" : ""].filter(Boolean).join(" · ");
  const detail = place ? `<span class="chat-quote-chip-place">${escapeHtml(place)}</span>` : "";
  return `<button type="button" class="chat-quote-chip" ${TEXT}="${attribute(quote)}" aria-label="${attribute(label.name)}" title="${attribute(label.path || label.name)}"><span class="chat-quote-chip-icon" aria-hidden="true">❝</span><span class="chat-quote-chip-file">${escapeHtml(label.file)}</span>${detail}</button>`;
}

// A message's text as HTML in `tag`: the user's words, then the quotes it
// carried as chips. A message without quotes is its text, exactly as before.
export function quotedMessageMarkup(text: string, tag: "div" | "p"): string {
  const { text: typed, quotes } = splitQuotedPrompt(text);
  const words = typed ? `<${tag}>${escapeHtml(typed)}</${tag}>` : "";
  if (quotes.length === 0) return words;
  return `${words}<div class="chat-message-quotes" role="list" aria-label="Quotes">${quotes.map(quote => `<span class="chat-message-quote" role="listitem">${quoteChipMarkup(quote)}</span>`).join("")}</div>`;
}

// The quote a chip opens, or null for any other element.
export function readQuoteChip(element: Element): string | null {
  return element.getAttribute(TEXT);
}

// Shows `quote` in the quote dialog, read-only; closing it returns focus to
// `opener`.
export function openQuoteDialog(quote: string, opener: HTMLElement): void {
  const dialog = document.querySelector<HTMLDialogElement>("#chat-quote-dialog");
  if (!dialog || dialog.open) return;
  const label = quoteChipLabel(quote);
  dialog.querySelector("#chat-quote-dialog-title")!.textContent = [`Quote from ${label.path || label.file}`, label.place].filter(Boolean).join(", ");
  dialog.querySelector("#chat-quote-dialog-text")!.textContent = quote;
  dialog.addEventListener("close", () => { if (opener.isConnected) opener.focus({ preventScroll: true }); }, { once: true });
  dialog.showModal();
}
