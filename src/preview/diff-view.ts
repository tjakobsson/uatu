// Diff view rendering. The single source of @pierre/diffs usage in the app —
// other code paths (Rendered / Source) MUST NOT import this module. Pierre and
// its Shiki highlighter are lazy-loaded on the first Pierre-path render so the
// initial bundle stays small for users who never open the Diff view.

// Type-only import — erased at compile time, so the runtime module still
// loads exclusively through the dynamic import below.
import type { SupportedLanguages } from "@pierre/diffs";
import { attachOverflowCue } from "../shared/overflow-cue";
import type { DiffStyle, FileFacts } from "../shared/types";
import { decorateDiffRows, DIFF_ROWS_CSS } from "./diff-rows";

// The server's diff route attaches `fileFacts` on top of the diff variants
// so a diff-first load can populate the facts strip without a separate
// /api/document fetch.
export type DocumentDiffPayload = DocumentDiffVariant & { fileFacts?: FileFacts };

type DocumentDiffVariant =
  | {
      kind: "text";
      baseRef: string;
      patch: string;
      bytes: number;
      addedLines: number;
      deletedLines: number;
      // When the server attached blob contents (small-enough files in a
      // git workspace) we feed them to Pierre's two-blob input so the
      // "N unmodified lines" chevrons can expand to arbitrary surrounding
      // context. Absent for large files, where Pierre falls back to the
      // patch-only metadata path.
      oldContents?: string;
      newContents?: string;
      oldPath?: string;
    }
  | { kind: "unchanged"; baseRef: string }
  | { kind: "binary"; baseRef: string }
  | { kind: "unsupported-no-git" };

// Performance cutoffs above which we skip Pierre entirely and render a
// lightweight escaped-HTML diff. Both are exported so tests can override.
export const DIFF_MAX_BYTES = 256 * 1024;
export const DIFF_MAX_LINES = 5000;

// Below the Pierre cutoffs but above this threshold, Pierre still renders
// (structure, word-diffs, chevrons, unified/split) but with the plaintext
// language, skipping grammar tokenization — Shiki highlighting is the
// dominant main-thread cost on large inputs and the least valuable part
// of a diff. Measured against patch bytes plus both blob sizes.
export const DIFF_MAX_HIGHLIGHT_BYTES = 128 * 1024;

// Chunk size for the lightweight fallback: line spans are grouped into
// `content-visibility: auto` blocks so the browser skips layout and paint
// for offscreen chunks of very large patches.
const FALLBACK_CHUNK_LINES = 500;

// Languages pre-loaded into Pierre's shared Shiki highlighter on first init.
// Mirrors the file-extension language map used by the source view; unknown
// languages fall back to Pierre's `text` plaintext path.
const PRELOADED_LANGS = [
  "text",
  "typescript",
  "javascript",
  "tsx",
  "jsx",
  "json",
  "yaml",
  "markdown",
  "asciidoc",
  "python",
  "go",
  "rust",
  "shell",
  "css",
  "html",
];

type PierreModule = typeof import("@pierre/diffs");

// GitHub's palettes chosen for the diff's tints: with the backgrounds
// styles.css sets (--diffs-bg-*-override), every token colour reads at 4.5:1
// or better on context, added, removed and changed-word backgrounds.
// syntax-contrast.test.ts computes it.
export const DIFF_THEMES = { light: "github-light-high-contrast", dark: "github-dark-default" } as const;

let pierreModulePromise: Promise<PierreModule> | null = null;
let highlighterPromise: Promise<void> | null = null;
const loadedLangs = new Set<string>(PRELOADED_LANGS);

function getPierre(): Promise<PierreModule> {
  return (pierreModulePromise ??= import("@pierre/diffs"));
}

async function ensureHighlighter(): Promise<void> {
  if (highlighterPromise) return highlighterPromise;
  highlighterPromise = (async () => {
    const pierre = await getPierre();
    // Cast: Pierre types `langs` as a tightened BundledLanguage union;
    // our allowlist matches at runtime but uses plain string literals.
    await pierre.preloadHighlighter({
      themes: Object.values(DIFF_THEMES),
      langs: PRELOADED_LANGS as unknown as Parameters<typeof pierre.preloadHighlighter>[0]["langs"],
    });
  })();
  return highlighterPromise;
}

async function loadLanguage(lang: string): Promise<void> {
  if (loadedLangs.has(lang)) return;
  loadedLangs.add(lang);
  const pierre = await getPierre();
  await pierre.preloadHighlighter({
    themes: Object.values(DIFF_THEMES),
    langs: [lang] as unknown as Parameters<typeof pierre.preloadHighlighter>[0]["langs"],
  });
}

// Total decoded size of a text payload: patch bytes plus both blobs when
// present. Drives the plaintext-highlighting tier decision.
function textPayloadSizeBytes(payload: Extract<DocumentDiffPayload, { kind: "text" }>): number {
  const encoder = new TextEncoder();
  const oldBytes = payload.oldContents ? encoder.encode(payload.oldContents).length : 0;
  const newBytes = payload.newContents ? encoder.encode(payload.newContents).length : 0;
  return payload.bytes + oldBytes + newBytes;
}

function exceedsPierreCutoffs(payload: Extract<DocumentDiffPayload, { kind: "text" }>): {
  exceedsBytes: boolean;
  exceedsLines: boolean;
} {
  return {
    exceedsBytes: payload.bytes >= DIFF_MAX_BYTES,
    exceedsLines: payload.addedLines + payload.deletedLines >= DIFF_MAX_LINES,
  };
}

// The three size bands a text diff can render in, decided purely from the
// payload: full Pierre with grammar highlighting, Pierre with the
// plaintext language (structure and word-diffs but no tokenizing), or the
// escaped-HTML lightweight fallback. Exported for tests.
export type DiffRenderTier = "pierre" | "pierre-plaintext" | "lightweight";

export function diffRenderTier(payload: Extract<DocumentDiffPayload, { kind: "text" }>): DiffRenderTier {
  const { exceedsBytes, exceedsLines } = exceedsPierreCutoffs(payload);
  if (exceedsBytes || exceedsLines) return "lightweight";
  return textPayloadSizeBytes(payload) >= DIFF_MAX_HIGHLIGHT_BYTES ? "pierre-plaintext" : "pierre";
}

// Kick the Pierre + Shiki load ahead of any render. Used by the idle/hover
// prewarm triggers so the first Diff open doesn't pay the module import
// and the 15-grammar highlighter preload on the critical path. Callers
// must only invoke this when Diff rendering is plausibly imminent (git
// workspace at idle, or pointer/focus on the Diff segment) — the fallback
// render paths still never import Pierre themselves.
export function prewarmDiffView(): Promise<void> {
  return ensureHighlighter();
}

// Await everything a Pierre-path render needs (module, highlighter, the
// file's grammar) WITHOUT touching the DOM. The caller keeps the previous
// view on screen until this resolves, then clears and renders — so the
// pane is never blanked while the library loads. No-op on the state-card
// and lightweight-fallback paths, which must not trigger the import.
export async function prepareDiffRender(
  payload: DocumentDiffPayload,
  languageHint: string | null,
): Promise<void> {
  if (payload.kind !== "text") return;
  const tier = diffRenderTier(payload);
  if (tier === "lightweight") return;
  await ensureHighlighter();
  if (languageHint && tier === "pierre") {
    await loadLanguage(languageHint);
  }
}

export type RenderDiffOptions = {
  // Default "unified" (stacked, classic git-diff layout). "split" puts
  // deletions and additions side-by-side inside Pierre.
  diffStyle?: DiffStyle;
  // False where the preview is too narrow for two columns: the diff is drawn
  // unified whatever `diffStyle` says.
  twoColumnsFit?: boolean;
  // Soft word-wrap for long diff lines. When true, Pierre wraps lines
  // (overflow: "wrap"); when false/undefined it scrolls horizontally
  // (overflow: "scroll", Pierre's default). The global preference lives in
  // appState.wrap; this module just renders what it's told.
  wrap?: boolean;
  // Offered as "Show document" on a card that has no diff to show for the
  // file; the app shows the file itself.
  onShowDocument?: () => void;
};

export async function renderDocumentDiff(
  host: HTMLElement,
  payload: DocumentDiffPayload,
  languageHint: string | null,
  options: RenderDiffOptions = {},
): Promise<void> {
  clearHost(host);

  switch (payload.kind) {
    case "unsupported-no-git":
      host.appendChild(stateCard("No git history available.", options.onShowDocument));
      return;
    case "unchanged":
      host.appendChild(stateCard(`No changes against ${payload.baseRef}.`, options.onShowDocument));
      return;
    case "binary":
      host.appendChild(stateCard(`Binary file changed against ${payload.baseRef}.`));
      return;
  }

  const tier = diffRenderTier(payload);
  if (tier === "lightweight") {
    // A plain `<pre>`, with no notion of a unified/split layout.
    host.appendChild(renderLightweightFallback(payload.patch, payload.bytes >= DIFF_MAX_BYTES));
    return;
  }

  // Plaintext tier: Pierre renders with the `text` language so no grammar
  // tokenization runs — multi-second synchronous Shiki passes on large
  // blob pairs were the main "frozen tab" cost this tier removes.
  const plainText = tier === "pierre-plaintext";
  if (plainText) {
    const notice = document.createElement("div");
    notice.className = "uatu-diff-fallback-notice";
    notice.textContent = "Large diff — syntax highlighting disabled for size.";
    host.appendChild(notice);
  }

  const twoColumnsFit = options.twoColumnsFit ?? true;
  const diffStyle: DiffStyle = twoColumnsFit ? options.diffStyle ?? "unified" : "unified";
  const body = document.createElement("div");
  body.className = "uatu-diff-body";
  host.appendChild(body);
  await renderWithPierre(body, payload, plainText ? null : languageHint, diffStyle, options.wrap ?? false, plainText);
}

// Inside Pierre's shadow root, every diff: the line-number column and the
// change bar read their sizes from custom properties, which inherit through
// the shadow boundary. styles.css sets them where horizontal space is scarce
// (touch mode, phone widths): a smaller number font, less padding and a
// slimmer bar, with Pierre's own --diffs-min-number-column-width letting the
// column be as wide as its digits. Unset, Pierre's sizes stand.
const COMPACT_NUMBERS_CSS = `
[data-column-number], [data-gutter-buffer] {
  padding-left: var(--uatu-diff-number-pad-start, 2ch);
  padding-right: var(--uatu-diff-number-pad-end, 1ch);
}
[data-column-number] { font-size: var(--uatu-diff-number-size, inherit); }
[data-indicators=bars] [data-line-type][data-column-number]::before { width: var(--uatu-diff-bar-width, 4px); }
[data-separator=line-info], [data-separator=line-info-basic], [data-separator=metadata] { height: var(--uatu-diff-separator-height, 32px); }`;

// Pierre dilutes the row colours it is given to about an eighth of their
// strength. The app's tokens are finished row colours, so take them whole.
const ROW_COLORS_CSS = `
  [data-line-type^="change-"] {
    --mix-light: 0%;
    --mix-dark: 0%;
  }
`;

const HEADER_COUNTS_CSS = `
[data-additions-count], [data-deletions-count] { display: none; }`;

async function renderWithPierre(
  host: HTMLElement,
  payload: Extract<DocumentDiffPayload, { kind: "text" }>,
  languageHint: string | null,
  diffStyle: DiffStyle,
  wrap: boolean,
  plainText = false,
): Promise<void> {
  // Anything thrown by Pierre or its Shiki peer is caught here and surfaced
  // as a state card so the user sees an explanation instead of an empty
  // pane. Without this guard, a render-time error in the dynamically loaded
  // dependency would leave `host` blank.
  try {
    const pierre = await getPierre();
    await ensureHighlighter();
    if (languageHint) {
      await loadLanguage(languageHint);
    }

    const newName = filenameFromPatch(payload.patch, "+++") ?? "file";
    const oldName = payload.oldPath ?? filenameFromPatch(payload.patch, "---") ?? newName;
    const diff = new pierre.FileDiff({
      unsafeCSS: COMPACT_NUMBERS_CSS + DIFF_ROWS_CSS + ROW_COLORS_CSS + HEADER_COUNTS_CSS,
      // The preview header names the file and counts its lines. Pierre's own
      // header adds something only for a rename: the old name.
      disableFileHeader: oldName === newName || newName === "file",
      // Dual theme + system themeType: Pierre emits both palettes and
      // switches on `prefers-color-scheme` itself, so an OS scheme flip
      // restyles an already-rendered diff without a re-render.
      theme: DIFF_THEMES,
      themeType: "system",
      diffStyle,
      // "wrap" soft-wraps long lines; "scroll" (Pierre's default) keeps
      // them on one row behind a horizontal scrollbar. Pierre keeps its own
      // per-line line numbers correct in both modes.
      overflow: wrap ? "wrap" : "scroll",
      lineDiffType: "word-alt",
      onPostRender: (container, _diff, phase) => {
        if (phase !== "unmount") decorateDiffRows(container);
      },
      // Leave `expandUnchanged` unset (default false). The flag means
      // "show ALL unchanged regions pre-expanded", which would dump the
      // whole file into the diff view. With it off, the diff opens
      // collapsed with "N unmodified lines" chevrons. Clicking a chevron
      // is interactive by default whenever Pierre has the source to
      // expand to — i.e., the two-blob render path below.
    });

    // Two render paths, picked by what the server gave us:
    //
    //   - Both blobs present → feed `oldFile` + `newFile` so Pierre runs
    //     the diff itself and the chevrons can expand to any unchanged
    //     range. The header file names track the rename (oldPath → name).
    //
    //   - Patch-only fallback → parse the unified diff string and feed
    //     `fileDiff`. Chevrons render but expansion is bounded by whatever
    //     context git embedded in the patch (default ~3 lines).
    //
    // Pass `containerWrapper` (not `fileContainer`) in both cases: Pierre's
    // CSS lives in a `<diffs-container>` custom element that adopts the
    // stylesheet on construction; handing it our own `<div>` as
    // `fileContainer` skips that path and the diff renders unstyled.
    // In plaintext mode, force Pierre's `text` language on the inputs so
    // Shiki's tokenizer never runs over the contents.
    const forcedLang: SupportedLanguages | undefined = plainText
      ? ("text" as SupportedLanguages)
      : undefined;
    if (payload.oldContents !== undefined && payload.newContents !== undefined) {
      diff.render({
        oldFile: { name: oldName, contents: payload.oldContents, ...(forcedLang ? { lang: forcedLang } : {}) },
        newFile: { name: newName, contents: payload.newContents, ...(forcedLang ? { lang: forcedLang } : {}) },
        containerWrapper: host,
      });
    } else {
      const parsed = pierre.parsePatchFiles(payload.patch);
      const fileDiff = parsed[0]?.files[0];
      if (!fileDiff) {
        host.appendChild(stateCard("Diff could not be parsed."));
        return;
      }
      if (forcedLang) {
        fileDiff.lang = forcedLang;
      }
      diff.render({ fileDiff, containerWrapper: host });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "render error";
    host.appendChild(stateCard(`Diff render failed: ${message}`));
  }
}

// Pull the `a/...` or `b/...` filename out of a unified diff's --- / +++
// header line. Returns null when the patch doesn't carry the expected
// shape (e.g. a wholly new file's `--- /dev/null`).
function filenameFromPatch(patch: string, prefix: "---" | "+++"): string | null {
  for (const line of patch.split("\n")) {
    if (!line.startsWith(`${prefix} `)) continue;
    const rest = line.slice(prefix.length + 1);
    if (rest === "/dev/null") return null;
    return rest.startsWith("a/") || rest.startsWith("b/") ? rest.slice(2) : rest;
  }
  return null;
}

function stateCard(text: string, onShowDocument?: () => void): HTMLElement {
  const div = document.createElement("div");
  div.className = "uatu-diff-state";
  const message = document.createElement("p");
  message.textContent = text;
  div.appendChild(message);
  if (onShowDocument) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "uatu-diff-show-document";
    button.textContent = "Show document";
    button.addEventListener("click", onShowDocument);
    div.appendChild(button);
  }
  return div;
}

function renderLightweightFallback(patch: string, exceedsBytes: boolean): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "uatu-diff-fallback";

  const notice = document.createElement("div");
  notice.className = "uatu-diff-fallback-notice";
  notice.textContent = exceedsBytes
    ? "Large diff — rendered without syntax highlighting."
    : "Diff exceeds line cutoff — rendered without syntax highlighting.";
  wrap.appendChild(notice);

  const pre = document.createElement("pre");
  pre.className = "uatu-diff-fallback-pre";
  const lines = patch.split("\n");
  // Group line spans into fixed-size chunks styled `content-visibility:
  // auto`, so the browser skips layout and paint for offscreen chunks of
  // very large patches. Line classification is unchanged.
  let chunk: HTMLElement | null = null;
  for (let i = 0; i < lines.length; i++) {
    if (chunk === null || i % FALLBACK_CHUNK_LINES === 0) {
      chunk = document.createElement("div");
      chunk.className = "uatu-diff-fallback-chunk";
      pre.appendChild(chunk);
    }
    const line = lines[i] ?? "";
    const span = document.createElement("span");
    span.className = classForDiffLine(line);
    // No trailing newline on a chunk's last line — the chunk div is a
    // block box, so its boundary already breaks the line; keeping the
    // "\n" would render a doubled blank line every chunk.
    const lastOfChunk = i === lines.length - 1 || i % FALLBACK_CHUNK_LINES === FALLBACK_CHUNK_LINES - 1;
    span.textContent = lastOfChunk ? line : line + "\n";
    chunk.appendChild(span);
  }
  attachOverflowCue([pre]);
  wrap.appendChild(pre);

  return wrap;
}

function classForDiffLine(line: string): string {
  if (line.startsWith("+++") || line.startsWith("---")) return "uatu-diff-line-header";
  if (line.startsWith("@@")) return "uatu-diff-line-hunk";
  if (line.startsWith("+")) return "uatu-diff-line-added";
  if (line.startsWith("-")) return "uatu-diff-line-deleted";
  return "uatu-diff-line-context";
}

function clearHost(host: HTMLElement): void {
  while (host.firstChild) {
    host.removeChild(host.firstChild);
  }
}

// Test-only escape hatch: forget cached Pierre module and highlighter so
// unit tests can assert lazy-load behavior between cases. Production code
// MUST NOT call this.
export function __resetDiffViewCachesForTests(): void {
  pierreModulePromise = null;
  highlighterPromise = null;
  loadedLangs.clear();
  for (const lang of PRELOADED_LANGS) loadedLangs.add(lang);
}

// Test-only inspectors so unit tests can assert that the lazy caches are
// populated / unpopulated without re-importing the module.
export function __pierreModuleLoadedForTests(): boolean {
  return pierreModulePromise !== null;
}
export function __highlighterLoadedForTests(): boolean {
  return highlighterPromise !== null;
}
