import { fromHtml } from "hast-util-from-html";
import { sanitize } from "hast-util-sanitize";
import { toHtml } from "hast-util-to-html";
import { compile, parse, postprocess, preprocess } from "micromark";
import { frontmatter, frontmatterHtml } from "micromark-extension-frontmatter";
import { gfm, gfmHtml } from "micromark-extension-gfm";

import { markExternalAnchors } from "../render/external-links";
import { applyGithubMarkup, highlightCodeBlocks, markdownSanitizeSchema, sanitizeSrcsets } from "../render/markdown";
import { MARKDOWN_CODE_ATTRIBUTE } from "../shared/code-copy";
import { measureChatWork } from "./performance";
import type { ChatVisualInput } from "./visual-types";

type HtmlNode = ReturnType<typeof fromHtml>["children"][number];
type MarkdownEvent = ReturnType<typeof postprocess>[number];
type Origin = { offset: number; complete?: boolean; codeBlock?: boolean; svg?: { source: string; complete: boolean; provisional?: boolean } };
declare module "micromark-util-types" {
  interface TokenTypeMap { chatVisualOrigin: "chatVisualOrigin" }
}
declare module "hast" {
  interface ElementData { chatVisualOrigin?: Origin; chatVisualSource?: string }
}

type Prepared = { html: string; visuals: ChatVisualInput[] };
type CachedPrepared = { prepared: Prepared; provisionalSvgClosures: ReadonlySet<number> };
const cache = new Map<string, CachedPrepared>();
const BYTE_LIMIT = 4 * 1024 * 1024;
let retainedBytes = 0;

/** One parser for snapshot capture and presentation, so occurrence ids agree. */
export function prepareChatVisualMarkdown(source: string, streaming: boolean): Prepared {
  return prepareVisualMarkdown(source, streaming, true);
}

function prepareVisualMarkdown(source: string, streaming: boolean, presentation: boolean): Prepared {
  const key = `${presentation ? "p" : "v"}${source}`;
  const previous = cache.get(key);
  let result: CachedPrepared;
  if (previous) {
    cache.delete(key); cache.set(key, previous); result = previous;
  } else {
    const finish = measureChatWork("markdown");
    try { result = prepareUncached(source, key, presentation); }
    finally { finish(); }
  }
  // Parsing/presentation are shared across modes. Text completion only makes
  // provisional references and EOF closing-fence candidates capture-eligible.
  // An SVG with no closing candidate remains incomplete in either view.
  const { prepared, provisionalSvgClosures } = result;
  const promote = (input: ChatVisualInput) => !input.complete && (input.kind === "file" || provisionalSvgClosures.has(input.index));
  if (streaming || !prepared.visuals.some(promote)) return prepared;
  return { html: prepared.html, visuals: prepared.visuals.map(input => promote(input) ? { ...input, complete: true } : input) };
}

function prepareUncached(source: string, key: string, presentation: boolean): CachedPrepared {
  // Extract SVG before syntax highlighting: source text is not HTML, and
  // must never be reconstructed by decoding highlighted markup.
  const { html, attribute, origins } = visualSyntax(source);
  let unsafe = fromHtml(html, { fragment: true });
  const inertAnnotation = new RegExp(` ${attribute}="[0-9]+"`, "g");
  const rawText = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "plaintext", "noscript"]);
  const inertInsertions: { start: number; end: number }[] = [];
  const attributeOrigins = (parent: { children: HtmlNode[]; tagName?: string }, collectInert = true) => {
    for (const node of parent.children) {
      // Separate inline HTML tokens can rejoin inside a raw-text container.
      // Remove markers from their raw source spans, not decoded text: authored
      // character references may legitimately decode to the same spelling.
      if (collectInert && node.type === "text" && rawText.has(parent.tagName ?? "")
        && node.position?.start.offset !== undefined && node.position.end.offset !== undefined) {
        const start = node.position.start.offset;
        for (const match of html.slice(start, node.position.end.offset).matchAll(inertAnnotation)) {
          inertInsertions.push({ start: start + match.index!, end: start + match.index! + match[0].length });
        }
      }
      if (node.type !== "element") continue;
      const origin = origins.get(String(node.properties[attribute]));
      if (origin) {
        node.data ??= { position: {} };
        node.data.chatVisualOrigin = origin;
      }
      if (node.tagName === "img") {
        // Retain refused schemes as private text before the shared sanitizer
        // removes src. This never grants a URL presentation or file authority.
        node.data ??= { position: {} };
        node.data.chatVisualSource = String(node.properties.src ?? "");
      }
      delete node.properties[attribute];
      attributeOrigins(node, collectInert);
    }
  };
  attributeOrigins(unsafe);
  if (inertInsertions.length) {
    // Raw-text spans do not overlap. One bounded reparse restores their exact
    // literal/decoded text without private markers, including across tokens.
    const segments: string[] = [];
    let previous = 0;
    for (const insertion of inertInsertions.sort((a, b) => a.start - b.start)) {
      if (insertion.start < previous) continue;
      segments.push(html.slice(previous, insertion.start));
      previous = insertion.end;
    }
    segments.push(html.slice(previous));
    unsafe = fromHtml(segments.join(""), { fragment: true });
    attributeOrigins(unsafe, false);
  }
  const tree = sanitize(unsafe, markdownSanitizeSchema);
  sanitizeSrcsets(tree);
  if (presentation) markExternalAnchors(tree);
  const visuals: ChatVisualInput[] = [];
  const provisionalSvgClosures = new Set<number>();
  // `inSummary`: inside a disclosure's <summary>, where an image stays plain
  // (no zoom frame, no enlarge control): activating it toggles the
  // disclosure, as in the preview.
  const visit = (parent: { children: HtmlNode[] }, inSummary = false) => {
    parent.children = parent.children.map(node => {
      if (node.type !== "element") return node;
      let input: Omit<ChatVisualInput, "index"> | undefined;
      const origin = node.data?.chatVisualOrigin;
      if (node.tagName === "img") {
        const offset = origin?.offset;
        input = { kind: "file", source: node.data?.chatVisualSource ?? String(node.properties.src ?? ""), alt: String(node.properties.alt ?? "Image"), complete: origin?.complete !== false, ...(offset === undefined ? {} : { key: `offset:${offset}` }) };
      } else if (node.tagName === "pre") {
        const code = node.children.find(child => child.type === "element" && child.tagName === "code");
        if (code?.type === "element" && Array.isArray(code.properties.className)
          && code.properties.className.some(name => String(name).toLowerCase() === "language-svg")) {
          // Only Markdown SVG fences are previews. A raw HTML <pre><code>
          // remains ordinary code, including when its tags span tokens.
          if (origin?.svg) input = { kind: "svg", source: origin.svg.source, alt: "SVG graphic", complete: origin.svg.complete, key: `offset:${origin.offset}` };
        }
      }
      if (!input) {
        if (node.tagName === "pre") {
          if (!presentation) return node;
          // HTML pre is formatted text, not an inert container. Quote its
          // nested markup so a raw <img> can never escape the capture path.
          const code = node.children.length === 1 && node.children[0]?.type === "element" && node.children[0].tagName === "code"
            ? node.children[0] : node;
          code.children = [{ type: "text", value: code.children.map(child => child.type === "text" ? child.value : toHtml(child)).join("") }];
          if (origin?.codeBlock) node.properties[MARKDOWN_CODE_ATTRIBUTE] = true;
          return node;
        }
        visit(node, inSummary || node.tagName === "summary");
        // Linked images open in the in-chat viewer, never navigate away from
        // the conversation through a wrapping Markdown link.
        if (presentation && node.tagName === "a" && node.children.some(containsVisual)) {
          node.tagName = "span";
          node.properties = {};
        }
        return node;
      }
      const index = visuals.length;
      visuals.push({ ...input, index });
      if (origin?.svg?.provisional) provisionalSvgClosures.add(index);
      // Replace every img before HTML reaches a DOM. Even a failed or not-yet
      // captured reference must never trigger a request to the original URL.
      return { type: "element", tagName: "span", properties: { "data-uatu-visual": String(index), ...(inSummary ? { "data-uatu-plain": "" } : {}) }, children: [] };
    });
  };
  if (tree.type === "root") {
    visit(tree);
    if (presentation) applyGithubMarkup(tree);
  }
  // Capture-only enrichment shares occurrence parsing, not presentation work.
  const result = { html: presentation ? highlightCodeBlocks(toHtml(tree)) : "", visuals };
  const bytes = 2 * (key.length + result.html.length + visuals.reduce((n, visual) => n + visual.source.length + visual.alt.length, 0));
  if (bytes <= BYTE_LIMIT) {
    while (cache.size >= 128 || retainedBytes + bytes > BYTE_LIMIT) {
      const [oldKey, old] = cache.entries().next().value!;
      cache.delete(oldKey);
      retainedBytes -= 2 * (oldKey.length + old.prepared.html.length + old.prepared.visuals.reduce((n, visual) => n + visual.source.length + visual.alt.length, 0));
    }
    cache.set(key, { prepared: result, provisionalSvgClosures });
    retainedBytes += bytes;
  }
  return { prepared: result, provisionalSvgClosures };
}

export function getChatVisuals(source: string, streaming: boolean): ChatVisualInput[] {
  return prepareVisualMarkdown(source, streaming, false).visuals;
}

function containsVisual(node: HtmlNode): boolean {
  return node.type === "element" && ("data-uatu-visual" in node.properties || node.children.some(containsVisual));
}

// micromark knows fences inside lists/quotes, tilde fences, escaping, and
// fences inside other code. A regex over Markdown cannot make this decision.
function visualSyntax(source: string): { html: string; attribute: string; origins: Map<string, Origin> } {
  const events = postprocess(parse({ extensions: [gfm(), frontmatter(["yaml", "toml"])] }).document().write(preprocess()(source, undefined, true)));
  // Pick an attribute absent from the source so raw HTML cannot forge an origin.
  // It is removed before sanitization and never reaches presentation HTML.
  // Fixed-width suffixes outnumber source characters. Collect their used
  // prefixes once, then choose a short absent name without rescanning source.
  const prefix = "uatu-origin-";
  const width = String(source.length).length;
  const usedSuffixes = new Set<number>();
  for (const match of source.matchAll(new RegExp(`${prefix}([0-9]{${width}})`, "gi"))) {
    usedSuffixes.add(Number(match[1]));
  }
  let suffix = 0;
  while (usedSuffixes.has(suffix)) suffix++;
  const attribute = prefix + String(suffix).padStart(width, "0");
  const origins = new Map<string, Origin>();
  const annotation = (origin: Origin) => {
    const id = String(origins.size);
    origins.set(id, origin);
    return ` ${attribute}="${id}"`;
  };
  const annotate = (html: string, position: number, origin: Origin) => html.slice(0, position) + annotation(origin) + html.slice(position);
  const wrapped: MarkdownEvent[] = [];
  const wrappers = new Map<MarkdownEvent[1], MarkdownEvent[1]>();
  const fenceOrigins = new Map<MarkdownEvent[1], Origin>();
  const inlineImages = new Set<MarkdownEvent[1]>();
  const media: MarkdownEvent[1][] = [];
  let unfinishedDefinition = false;
  let imageDepth = 0;
  let block: { svg: boolean; fences: number; parts: string[]; firstEnding: boolean; offset: number; closingEnd?: number } | undefined;
  for (const [event, token, context] of events) {
    if (token.type === "image" || token.type === "link") {
      if (event === "enter") media.push(token);
      else media.pop();
    }
    if (event === "enter" && token.type === "resource" && media.at(-1)?.type === "image") inlineImages.add(media.at(-1)!);
    if (event === "exit" && token.type === "definition" && token.end.offset === source.length) unfinishedDefinition = true;
    if (event === "enter" && imageDepth === 0 && ["image", "htmlFlow", "htmlText", "codeFenced", "codeIndented"].includes(token.type)) {
      const wrapper = { ...token, type: "chatVisualOrigin" as const };
      wrappers.set(token, wrapper);
      wrapped.push(["enter", wrapper, context]);
    }
    wrapped.push([event, token, context]);
    if (event === "exit" && wrappers.has(token)) wrapped.push(["exit", wrappers.get(token)!, context]);
    if (token.type === "image") {
      if (event === "enter") imageDepth += 1;
      if (event === "exit") imageDepth -= 1;
    }
    if (event === "enter" && token.type === "codeFenced") block = { svg: false, fences: 0, parts: [], firstEnding: true, offset: token.start.offset! };
    if (!block) continue;
    if (event === "enter" && token.type === "codeFencedFence") block.fences += 1;
    if (event === "exit" && token.type === "codeFencedFenceSequence" && block.fences === 2) block.closingEnd = token.end.offset;
    if (event === "exit" && token.type === "codeFencedFenceInfo") {
      block.svg = source.slice(token.start.offset, token.end.offset).toLowerCase() === "svg";
    }
    if (event === "exit" && block.fences === 1) {
      if (token.type === "codeFlowValue") block.parts.push(source.slice(token.start.offset, token.end.offset));
      if (token.type === "lineEnding") {
        if (!block.firstEnding) block.parts.push(source.slice(token.start.offset, token.end.offset).match(/^(?:\r\n|\r|\n)/)?.[0] ?? "\n");
        block.firstEnding = false;
      }
    }
    if (event === "exit" && token.type === "codeFenced") {
      // At EOF a fence marker plus optional whitespace can still grow into
      // ordinary source (e.g. ```label inside SVG text). Its line ending or
      // authoritative text completion, not this transient parse, seals it.
      const provisional = block.closingEnd !== undefined && /^[\t ]*$/.test(source.slice(block.closingEnd));
      fenceOrigins.set(wrappers.get(token)!, { offset: block.offset, codeBlock: true, ...(block.svg ? { svg: {
        source: block.parts.join(""), complete: block.fences === 2 && !provisional, ...(provisional ? { provisional: true } : {}),
      } } : {}) });
      block = undefined;
    }
  }
  const originals = new Map([...wrappers].map(([token, wrapper]) => [wrapper, token]));
  const html = compile({
    allowDangerousHtml: true,
    // Let the private tree retain image destinations for refusal references.
    // The shared sanitizer still strips unsafe URL attributes before output,
    // and every image is replaced by a captured-snapshot placeholder.
    allowDangerousProtocol: true,
    htmlExtensions: [gfmHtml(), frontmatterHtml(["yaml", "toml"]), {
      enter: { chatVisualOrigin(token) {
        const original = originals.get(token)!;
        if (["htmlFlow", "codeFenced", "codeIndented"].includes(original.type)) this.lineEndingIfNeeded();
        this.buffer();
      } },
      exit: {
      // GFM's tagfilter escapes only raw-text container tags, which promotes
      // their literal <img> content into active elements and shifts origins.
      // Keep CommonMark's raw HTML emission until the HAST parse/sanitizer:
      // script is stripped; other disallowed containers retain inert text.
      htmlFlowData(token) { this.raw(this.encode(this.sliceSerialize(token))); },
      htmlTextData(token) { this.raw(this.encode(this.sliceSerialize(token))); },
      chatVisualOrigin(token) {
        const original = originals.get(token)!;
        let html = this.resume();
        if (original.type === "htmlFlow" || original.type === "htmlText") {
          // Positions refer to the un-repaired tag text, not foster-parented
          // DOM order. Source slices retain list/quote prefixes and offsets.
          const positions = (raw: string) => {
            const result: { tag: string; offset: number; insertion: number }[] = [];
            // Match only the parsed node's lexical tag name, without copying
            // the entire remaining block for each image/pre occurrence.
            const name = /<[^\t\n\f\r />]+/y;
            const visit = (parent: { children: HtmlNode[] }) => {
              for (const node of parent.children) {
                if (node.type !== "element") continue;
                if ((node.tagName === "img" || node.tagName === "pre") && node.position?.start.offset !== undefined) {
                  const offset = node.position.start.offset;
                  // HTML normalizes aliases such as <image> to img. Insert
                  // after the lexical name, not inside its longer source tag.
                  name.lastIndex = offset;
                  const matched = name.exec(raw);
                  if (matched) result.push({ tag: node.tagName, offset, insertion: offset + matched[0].length });
                }
                visit(node);
              }
            };
            visit(fromHtml(raw, { fragment: true }));
            return result.sort((a, b) => a.offset - b.offset);
          };
          const sourcePositions = positions(source.slice(original.start.offset, original.end.offset));
          const renderedPositions = positions(html);
          const insertions: { position: number; attribute: string }[] = [];
          for (let i = renderedPositions.length - 1; i >= 0; i--) {
            const rendered = renderedPositions[i]!;
            const sourcePosition = sourcePositions[i];
            if (sourcePosition?.tag === rendered.tag) insertions.push({ position: rendered.insertion,
              attribute: annotation({ offset: original.start.offset! + sourcePosition.offset }) });
          }
          if (insertions.length) {
            // Positions all refer to the original block. Copy each character
            // once, rather than rebuilding the growing block for every tag.
            const segments: string[] = [];
            let previous = 0;
            for (let i = insertions.length - 1; i >= 0; i--) {
              const insertion = insertions[i]!;
              segments.push(html.slice(previous, insertion.position), insertion.attribute);
              previous = insertion.position;
            }
            segments.push(html.slice(previous));
            html = segments.join("");
          }
        } else {
          const tag = original.type === "image" ? "img" : "pre";
          const position = html.indexOf(`<${tag}`);
          // A streaming shortcut at EOF can still become an inline/full
          // reference image. The parser can also fall back to the shortcut
          // while its following resource/reference syntax is incomplete.
          // Do not bind bytes (or a missing-file hash) to that interpretation.
          // Completed resource syntax is unambiguous; native text completion
          // promotes the same cached file inputs without another parse.
          const following = source.slice(original.end.offset, original.end.offset! + 1);
          const provisionalReference = unfinishedDefinition || following === "" || following === "(" || following === "[";
          if (position !== -1) html = annotate(html, position + tag.length + 1, fenceOrigins.get(token) ?? {
            offset: original.start.offset!,
            ...(original.type === "codeIndented" ? { codeBlock: true } : {}),
            ...(original.type === "image" ? { complete: inlineImages.has(original) || !provisionalReference } : {}),
          });
        }
        const lastWasTag = this.getData("lastWasTag");
        this.raw(html);
        this.setData("lastWasTag", lastWasTag);
      } },
    }],
  })(wrapped);
  return { html, attribute, origins };
}
