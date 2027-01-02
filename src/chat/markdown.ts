import { highlightCodeBlocks } from "../render/markdown";
import { appUrl } from "../shared/app-url";
import { escapeHtml } from "../shared/html";
import { ACTIVATOR_CLASS, inlineFrameHtml, STAGE_CLASS } from "../zoom/inline";
import { prepareChatVisualMarkdown } from "./visual-markdown";
import type { ChatVisualInput, ChatVisualSnapshot } from "./visual-types";
import { CHAT_VISUAL_ID_PATTERN, VISUAL_MAX_COUNT } from "./visual-types";

export type ChatMarkdownOptions = { streaming?: boolean; visuals?: readonly ChatVisualSnapshot[] };

export function renderChatMarkdown(source: string, options: ChatMarkdownOptions = {}): string {
  const prepared = prepareChatVisualMarkdown(options.streaming ? withoutUnsettledTable(source) : source, options.streaming ?? false);
  return prepared.html.replace(/<span data-uatu-visual="(\d+)"( data-uatu-plain="")?><\/span>/g, (_marker, index: string, plain?: string) => {
    const input = prepared.visuals[Number(index)];
    return input ? renderVisual(input, options, plain !== undefined) : "";
  });
}

/**
 * A streaming reply without the table header it ends in, until the row below
 * settles whether it is one: before that it would show as text with pipes.
 */
export function withoutUnsettledTable(source: string): string {
  const row = /^ *\|/;
  let start = source.lastIndexOf("\n") + 1;
  const last = source.slice(start);
  let header = last;
  // The row below the header, as far as it has come.
  if (/^[\s|:-]*$/.test(last) && start > 0) {
    const above = source.lastIndexOf("\n", start - 2) + 1;
    const line = source.slice(above, start - 1);
    if (row.test(line)) {
      header = line;
      start = above;
      const cells = (text: string) => text.trim().replace(/^\||\|$/g, "").split("|").length;
      const columns = last.match(/-+/g)?.length ?? 0;
      if (columns >= cells(line.replace(/\\\|/g, ""))) return source;
    }
  }
  if (!row.test(header)) return source;
  // Below another row this is the table's body.
  if (row.test(source.slice(source.lastIndexOf("\n", start - 2) + 1, Math.max(0, start - 1)))) return source;
  return source.slice(0, start);
}

// `plain`: the image sits in a disclosure's <summary>, and stays a plain
// image there (no zoom frame, no enlarge control), so activating it toggles
// the disclosure.
function renderVisual(input: ChatVisualInput, options: ChatMarkdownOptions, plain = false): string {
  const external = /^(?:https?:)?\/\//i.test(input.source);
  // Original URLs never become image sources. External references need an
  // explicit link follow; local and refused destinations remain inert text.
  const reference = input.kind === "file"
    ? external
      ? `<a href="${escapeHtml(input.source)}" target="_blank" rel="noopener noreferrer">${escapeHtml(input.alt || input.source)}</a>`
      : `<code class="chat-visual-reference">${escapeHtml(input.source)}</code>`
    : "";
  // Side answers, plans, and agent reports cannot capture snapshots. Keep
  // their fences ordinary, visible code and their image destinations inert.
  // An explicitly supplied empty array still opts into captured presentation.
  if (options.visuals === undefined) {
    return input.kind === "svg"
      // Keep CRLF source exact when the browser parses the highlighted HTML.
      ? highlightCodeBlocks(`<pre><code class="language-svg">${escapeHtml(input.source)}</code></pre>`).replaceAll("\r", "&#13;")
      : reference;
  }
  const snapshot = options.visuals.slice(0, VISUAL_MAX_COUNT).find(visual => visual.index === input.index);
  const hasId = snapshot?.id !== undefined && CHAT_VISUAL_ID_PATTERN.test(snapshot.id);
  const ready = snapshot?.status === "ready" && hasId;
  const svg = input.kind === "svg" || (!external && (snapshot?.mimeType === "image/svg+xml" || /\.svg(?:[?#]|$)/i.test(input.source)));
  const pending = snapshot?.status === "pending" || (!snapshot && (options.streaming ?? false));
  const refusedCount = !snapshot && (options.visuals !== undefined || input.index >= VISUAL_MAX_COUNT);
  const src = ready ? appUrl(`/api/chat/visuals/${encodeURIComponent(snapshot.id!)}`) : "";
  const sourceUrl = svg && hasId ? appUrl(`/api/chat/visuals/${encodeURIComponent(snapshot.id!)}/source`) : "";
  let message = snapshot?.message ?? (pending ? "Preparing image…" : "Image unavailable.");
  if (input.kind === "svg" && !input.complete) message = options.streaming ? "Generating image…" : "SVG block is unfinished.";
  if (refusedCount) message = `At most ${VISUAL_MAX_COUNT} images can be displayed per message.`;
  const readyFallback = `<span class="chat-visual-fallback" role="status" hidden>Could not display ${escapeHtml(input.alt || "image")}.${reference ? ` ${reference}` : ""}</span>`;
  const image = ready && !refusedCount && plain
    ? `<img class="chat-visual-plain" src="${escapeHtml(src)}" alt="${escapeHtml(input.alt)}" loading="lazy" decoding="async">${readyFallback}`
    : ready && !refusedCount
    // Framed for inline zoom: the button stays the one named activator, and
    // the zoom toolbar is its sibling, never inside it (visual-ui.ts binds it).
    ? `${inlineFrameHtml(`<button type="button" class="chat-visual-enlarge ${ACTIVATOR_CLASS}" aria-label="Enlarge ${escapeHtml(input.alt)}"><img class="${STAGE_CLASS}" src="${escapeHtml(src)}" alt="${escapeHtml(input.alt)}" loading="lazy" decoding="async"></button>`, input.alt)}${readyFallback}`
    : `<span class="chat-visual-fallback"${pending ? ' role="status"' : ""}>${escapeHtml(message)}${reference ? ` ${reference}` : ""}</span>`;
  const controls = svg
    ? `<span class="chat-visual-controls" role="group" aria-label="SVG view"><button type="button" data-visual-tab="preview" aria-pressed="true">Preview</button><button type="button" data-visual-tab="source" aria-pressed="false">Source</button><button type="button" data-visual-copy${input.kind === "svg" && !hasId ? "" : ' disabled title="Open Source to load SVG before copying"'}>Copy source</button></span>`
    : "";
  const original = input.kind === "svg" && !hasId ? escapeHtml(input.source).replaceAll("\r", "&#13;") : "";
  const source = svg ? `<span class="chat-visual-source" hidden><code>${original}</code></span>` : "";
  // DOM-only identity: document-order indices can shift when a late reference
  // resolves. The renderer scopes this source offset to its native bubble.
  const occurrence = input.key ? ` data-visual-occurrence="${escapeHtml(`${input.kind}:${input.key}`)}"` : "";
  const state = ready && !refusedCount ? "ready" : pending ? "pending" : "unavailable";
  return `<span class="chat-visual${svg ? " is-svg" : ""}" data-visual-index="${input.index}"${occurrence}${plain ? " data-visual-plain" : ""} data-visual-state="${state}"${hasId ? ` data-visual-key="${escapeHtml(snapshot.id!)}"` : ""}${snapshot?.mimeType ? ` data-visual-type="${escapeHtml(snapshot.mimeType)}"` : ""}${sourceUrl ? ` data-visual-source-url="${escapeHtml(sourceUrl)}"` : ""}${input.kind === "svg" && !hasId ? ' data-visual-source-loaded="true"' : ""}>${controls}<span class="chat-visual-preview">${image}</span>${source}<span class="chat-visual-status" role="status"></span></span>`;
}
