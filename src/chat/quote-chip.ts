// A quote attachment as a chip: the preview's marked quotes in the composer's
// attachments strip (ui.ts) and under the user's words in a sent, pending or
// queued message (timeline-renderer.ts). A chip names the quote's file and
// place, and opens the full quote, read-only, in the quote dialog. One
// contract for the markup both surfaces make and the click that reads it.
//
// A chip has two lines, the file and then the place, so neither crowds out
// the other, and "with note" never shrinks away. A long file name or element
// path is shortened in the middle, keeping its start and end (an element
// path's first and last steps), since the end names what was quoted; the
// chip's accessible name and tooltip keep the whole of both.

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
  // The file and place as the chip shows them, shortened in the middle.
  shortFile: string;
  shortPlace: string;
  // Whether a note follows the quote (a review comment's).
  note: boolean;
  // The chip's accessible name.
  name: string;
};

// What a chip says about `quote` (its text as preview/quote.ts formats it).
export function quoteChipLabel(quote: string): QuoteChipLabel {
  const head = parseQuote(quote);
  if (!head) return { file: "Quote", path: "", place: "", shortFile: "Quote", shortPlace: "", note: false, name: "Quote" };
  const lines = head.lines ? head.lines.start === head.lines.end ? `line ${head.lines.start}` : `lines ${head.lines.start}–${head.lines.end}` : "";
  const placeOf = (elementPath: string | null) => head.elements !== null
    ? `${head.elements} elements`
    : [lines, elementPath ? (lines ? `(${elementPath})` : elementPath) : ""].filter(Boolean).join(" ");
  const place = placeOf(head.elementPath);
  const file = head.path.split("/").filter(Boolean).at(-1) ?? head.path;
  const name = [`Quote from ${file}`, place, head.note ? "with note" : ""].filter(Boolean).join(", ");
  return {
    file,
    path: head.path,
    place,
    shortFile: shortenMiddle(file, CHIP_FILE_CHARS),
    shortPlace: placeOf(head.elementPath ? shortenElementPath(head.elementPath, CHIP_ELEMENT_PATH_CHARS) : null),
    note: head.note !== null,
    name,
  };
}

// How much of a file name and an element path a chip shows.
export const CHIP_FILE_CHARS = 28;
export const CHIP_ELEMENT_PATH_CHARS = 28;

// `text` cut to at most `max` characters by replacing its middle with "…",
// keeping a little more of the start than the end.
export function shortenMiddle(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const keep = Math.max(0, max - 1);
  const head = Math.ceil(keep / 2);
  return `${chars.slice(0, head).join("")}…${chars.slice(chars.length - (keep - head)).join("")}`;
}

// An element path (`main > section.pricing > h2`) cut to at most `max`
// characters: its first and last steps with "…" for those between, as many
// leading steps as fit; a step too long on its own is shortened in its
// middle.
export function shortenElementPath(path: string, max: number): string {
  if (Array.from(path).length <= max) return path;
  const steps = path.split(" > ");
  const last = steps.at(-1)!;
  if (steps.length === 1) return shortenMiddle(last, max);
  const tail = ` > … > ${last}`;
  let head = "";
  for (const step of steps.slice(0, -1)) {
    const next = head ? `${head} > ${step}` : step;
    if (Array.from(next + tail).length > max) break;
    head = next;
  }
  if (head) return head + tail;
  return shortenMiddle(`… > ${last}`, max);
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
  const place = label.shortPlace ? `<span class="chat-quote-chip-place">${escapeHtml(label.shortPlace)}</span>` : "";
  const note = label.note ? `<span class="chat-quote-chip-note">${label.shortPlace ? "· " : ""}with note</span>` : "";
  const detail = place || note ? `<span class="chat-quote-chip-detail">${place}${note}</span>` : "";
  const title = label.path ? label.name.replace(`Quote from ${label.file}`, () => `Quote from ${label.path}`) : label.name;
  return `<button type="button" class="chat-quote-chip" ${TEXT}="${attribute(quote)}" aria-label="${attribute(label.name)}" title="${attribute(title)}"><span class="chat-quote-chip-icon" aria-hidden="true">❝</span><span class="chat-quote-chip-text"><span class="chat-quote-chip-file">${escapeHtml(label.shortFile)}</span>${detail}</span></button>`;
}

// A message's text as HTML in `tag`: the user's words, then the quotes it
// carried as chips. A message without quotes is its text, exactly as before.
export function quotedMessageMarkup(text: string, tag: "div" | "p"): string {
  const { text: typed, quotes } = splitQuotedPrompt(text);
  const words = typed ? `<${tag}>${escapeHtml(typed)}</${tag}>` : "";
  if (quotes.length === 0) return words;
  return `${words}<div class="chat-message-quotes" role="list" aria-label="Quotes">${quotes.map(quote => `<span class="chat-message-quote" role="listitem">${quoteChipMarkup(quote)}</span>`).join("")}</div>`;
}

// A message's short name, as its card shows it: the user's words, else how
// many quotes it carried, else "" (an image-only message). Never the quote
// text, which the card shows only as chips.
export function quotedMessageName(text: string): string {
  const { text: typed, quotes } = splitQuotedPrompt(text);
  if (typed.trim()) return typed;
  return quotes.length ? `${quotes.length} quote${quotes.length === 1 ? "" : "s"}` : "";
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
