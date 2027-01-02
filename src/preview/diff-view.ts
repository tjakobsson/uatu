// Diff view rendering. The single source of @pierre/diffs usage in the app —
// other code paths (Rendered / Source) MUST NOT import this module. Pierre and
// its Shiki highlighter are lazy-loaded on the first Pierre-path render so the
// initial bundle stays small for users who never open the Diff view.

// Type-only import — erased at compile time, so the runtime module still
// loads exclusively through the dynamic import below.
import type { SupportedLanguages } from "@pierre/diffs";
import type { DiffStyle, FileFacts } from "../shared/types";
import type { DocumentDiffReview } from "../shared/github-contract";
import { attachReviewLineKeys, type ReviewLine } from "./diff-review-lines";
import { FIND_SKIP_ATTRIBUTE } from "../find/text-index";
import { markFindRedrawn } from "../find/stand-in";
import { diffRowsFindText } from "./diff-review-model";

// The server's diff route attaches `fileFacts` on top of the diff variants
// so a diff-first load can populate the facts strip without a separate
// /api/document fetch, and `review` when the checked-out branch has a pull
// request (src/github/anchoring.ts, design D8).
export type DocumentDiffPayload = DocumentDiffVariant & { fileFacts?: FileFacts; review?: DocumentDiffReview };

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
      themes: ["github-light", "github-dark"],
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
    themes: ["github-light", "github-dark"],
    langs: [lang] as unknown as Parameters<typeof pierre.preloadHighlighter>[0]["langs"],
  });
}

// A language's first tokenization compiles its grammar's rules, which made
// the first highlighted diff on a page its longest task. A few typical lines
// tokenized in a task of their own take that cost apart from the diff's.
const warmedLangs = new Set<string>();
const WARM_SAMPLE = `import { thing } from "./module";
// A comment, then the usual shapes.
export const value = compute("text", 42, { scale: 1.5 });
function name(input: string): number { return input.trim().length; }
if (value > 1) return items.map(item => item.count * 2);
`;
async function warmLanguage(lang: string): Promise<void> {
  if (warmedLangs.has(lang)) return;
  warmedLangs.add(lang);
  const pierre = await getPierre();
  const highlighter = pierre.getHighlighterIfLoaded({ lang: lang as SupportedLanguages });
  if (!highlighter) return;
  await new Promise(resolve => setTimeout(resolve, 0));
  try {
    highlighter.codeToTokens(WARM_SAMPLE, { lang: lang as SupportedLanguages, themes: { light: "github-light", dark: "github-dark" } });
  } catch {
    // Only a warm-up: the diff's own render reports what fails.
  }
  await new Promise(resolve => setTimeout(resolve, 0));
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
  // Soft word-wrap for long diff lines. When true, Pierre wraps lines
  // (overflow: "wrap"); when false/undefined it scrolls horizontally
  // (overflow: "scroll", Pierre's default). The global preference lives in
  // appState.wrap; this module just renders what it's told.
  wrap?: boolean;
  // Fired when the user clicks a segment of the in-host style toggle.
  // The app owns persistence and re-render — this module just renders
  // what it's told.
  onDiffStyleChange?: (next: DiffStyle) => void;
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
      host.appendChild(stateCard("No git history available."));
      return;
    case "unchanged":
      host.appendChild(stateCard(`No changes against ${payload.baseRef}.`));
      return;
    case "binary":
      host.appendChild(stateCard(`Binary file changed against ${payload.baseRef}.`));
      return;
  }

  const tier = diffRenderTier(payload);
  if (tier === "lightweight") {
    // Lightweight fallback renders a plain `<pre>` and has no notion of
    // a unified/split layout — the toolbar would do nothing here, so we
    // skip it. The state cards above are similarly toolbar-less.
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

  const diffStyle: DiffStyle = options.diffStyle ?? "unified";
  if (options.onDiffStyleChange) {
    host.appendChild(renderDiffStyleToggle(diffStyle, options.onDiffStyleChange));
  }
  const body = document.createElement("div");
  body.className = "uatu-diff-body";
  host.appendChild(body);
  await renderWithPierre(body, payload, plainText ? null : languageHint, diffStyle, options.wrap ?? false, plainText);
}

// Inline review on top of a Pierre diff (design D10): threads and pending
// comments render as Pierre line annotations below their line, and the
// gutter's hover "+" (or a tap on a line number, for touch) asks the caller
// to open a composer there. The caller owns what the annotations contain.
export type DiffAnnotationSide = "deletions" | "additions";
export type DiffReviewAnnotation<T> = { side: DiffAnnotationSide; lineNumber: number; metadata: T };
export type DiffReviewOptions<T> = {
  // Read once the render no longer waits, right before Pierre draws: what
  // they show may change while a grammar loads.
  annotations: () => DiffReviewAnnotation<T>[];
  // Nothing (undefined) leaves the line without a card.
  renderAnnotation: (annotation: DiffReviewAnnotation<T>) => HTMLElement | undefined;
  // Whether the caller still wants this render (Files changed rebuilds its
  // files meanwhile on a layout change): once it doesn't, the render stops
  // without touching the host or asking for annotations.
  current?: () => boolean;
  onStartComment: (position: { side: DiffAnnotationSide; lineNumber: number }) => void;
  // A tap on a line's code opens its composer too (touch).
  rowTap?: () => boolean;
};
// Replaces the annotations on the rendered diff in place (no new FileDiff),
// so posting a comment keeps the reader's scroll position.
export type DiffReviewHandle<T> = {
  setAnnotations: (annotations: DiffReviewAnnotation<T>[]) => void;
  // Drops the line highlight Pierre leaves on the line the "+" was used on.
  clearSelection: () => void;
  // The keyboard path (src/preview/diff-review-lines.ts): the diff's lines,
  // and focus on one line's number.
  lines: () => (ReviewLine & { text: string; changed: boolean })[];
  focusLine: (line: ReviewLine) => boolean;
  focusedLine: () => ReviewLine | null;
  // Scrolls every code column back to its start (a thread revealed in Split
  // must not leave the new side scrolled sideways).
  resetHorizontalScroll: () => void;
};

// Inside Pierre's shadow root, every diff: the line-number column and the
// change bar read their sizes from custom properties, which inherit through
// the shadow boundary. styles.css sets them where horizontal space is scarce
// (touch mode, phone widths): a smaller number font, less padding and a
// slimmer bar, with Pierre's own --diffs-min-number-column-width letting the
// column be as wide as its digits. Unset, Pierre's sizes stand. Touch mode
// also drops the gutter "+": a tap reveals it over the narrow number it was
// meant to sit beside, and the tap's click would land on it instead of the
// line number (which opens the same composer).
const COMPACT_NUMBERS_CSS = `
[data-column-number], [data-gutter-buffer] {
  padding-left: var(--uatu-diff-number-pad-start, 2ch);
  padding-right: var(--uatu-diff-number-pad-end, 1ch);
}
[data-column-number] { font-size: var(--uatu-diff-number-size, inherit); }
[data-line] { padding-inline: var(--uatu-diff-line-pad, 1ch); }
[data-indicators=bars] [data-line-type][data-column-number]::before { width: var(--uatu-diff-bar-width, 4px); }
[data-gutter-utility-slot] { display: var(--uatu-diff-gutter-utility, flex); }
[data-separator=line-info], [data-separator=line-info-basic], [data-separator=metadata] { height: var(--uatu-diff-separator-height, 32px); }
/* Wrapped lines (Wrap on): the code's own indentation stays on the first
   row with the text after it (an indented line breaks inside its text
   rather than after its leading whitespace, which used to leave an empty
   first row), and continuation rows hang 2ch past that indentation.
   --uatu-indent is the line's leading whitespace, set per line by
   markIndentedLines after every render. */
[data-overflow=wrap] [data-line] {
  padding-left: calc(var(--uatu-diff-line-pad, 1ch) + var(--uatu-indent, 0ch) + 2ch);
  text-indent: calc(-1 * (var(--uatu-indent, 0ch) + 2ch));
}
[data-overflow=wrap] [data-line][data-uatu-indented] { word-break: break-all; }
/* Dark: a changed word's emphasis is a lighter fill than its line, which
   leaves dim tokens (a comment's grey) hard to read on it; their colours
   are lifted toward white there. Light keeps the theme's colours. */
[data-line-type=change-addition] [data-diff-span], [data-line-type=change-addition] [data-diff-span] span,
[data-line-type=change-deletion] [data-diff-span], [data-line-type=change-deletion] [data-diff-span] span {
  color: light-dark(var(--diffs-token-light, var(--diffs-light)), color-mix(in srgb, var(--diffs-token-dark, var(--diffs-dark)) 55%, #fff));
}`;

// The leading whitespace of one line, in columns (a tab is `tabSize`).
export function leadingColumns(text: string, tabSize = 4): number {
  let columns = 0;
  for (const character of text) {
    if (character === " ") columns += 1;
    else if (character === "\t") columns += tabSize - (columns % tabSize);
    else break;
  }
  return columns;
}

// Marks every rendered line with its indentation (see the wrap rules above).
// Runs after each Pierre render: a re-render replaces the lines.
function markIndentedLines(host: HTMLElement): void {
  const root = host.querySelector("diffs-container")?.shadowRoot;
  if (!root) return;
  let tabSize: number | null = null;
  for (const line of root.querySelectorAll<HTMLElement>("[data-line]")) {
    const text = line.textContent ?? "";
    if (text === "" || (text[0] !== " " && text[0] !== "\t")) {
      if (line.hasAttribute("data-uatu-indented")) {
        line.removeAttribute("data-uatu-indented");
        line.style.removeProperty("--uatu-indent");
      }
      continue;
    }
    tabSize ??= Number.parseInt(getComputedStyle(line).tabSize, 10) || 4;
    line.setAttribute("data-uatu-indented", "");
    line.style.setProperty("--uatu-indent", `${leadingColumns(text, tabSize)}ch`);
  }
}

// Keeps a review diff's chrome out of ⌘F: the gutter's line numbers, the
// "N unmodified lines" separators and the no-newline marker. Find reads the
// lines' content only, the text Files changed gives it for a diff not
// rendered yet (diffFindText, src/preview/diff-review-model.ts), so a file's
// matches are the same before and after it renders. Runs after each Pierre
// render: a re-render replaces the rows.
function markFindChrome(host: HTMLElement): void {
  const root = host.querySelector("diffs-container")?.shadowRoot;
  for (const element of root?.querySelectorAll("[data-gutter], [data-separator], [data-no-newline]") ?? []) {
    element.setAttribute(FIND_SKIP_ATTRIBUTE, "");
  }
}

// Scrolls the code column holding `range` sideways so the range shows in
// it, clear of the column's pinned line numbers: with Wrap off a long line
// scrolls within its column (Unified's one, or Split's side), and a match
// past the column's edge is clipped however the page scrolls. A range in no
// such column, or already showing, moves nothing.
export function revealRangeInColumn(range: Range): void {
  const column = range.startContainer.parentElement?.closest<HTMLElement>("[data-code]");
  if (!column || column.scrollWidth <= column.clientWidth) return;
  const box = column.getBoundingClientRect();
  const numbers = column.querySelector<HTMLElement>(":scope > [data-gutter]")?.getBoundingClientRect().width ?? 0;
  const margin = 16;
  const left = box.left + numbers + margin;
  const right = box.left + column.clientWidth - margin;
  const rect = range.getBoundingClientRect();
  let delta = rect.right > right ? rect.right - right : 0;
  // Wider than the room: its start shows.
  if (rect.left - delta < left) delta = rect.left - left;
  if (Math.abs(delta) >= 1) column.scrollLeft += delta;
}

// ⌘F's text for a review diff given as both sides (the fake's files), before
// it renders (diffRowsFindText, src/preview/diff-review-model.ts): Pierre
// diffs the sides here as its render will, and its row cursor lists the rows
// the render draws, an unchanged run short enough to show whole included.
// Resolves once Pierre has loaded; the function it gives is synchronous.
export function loadSidesFindText(): Promise<(oldContents: string, newContents: string, split: boolean) => string> {
  return getPierre().then(pierre => (oldContents, newContents, split) => {
    let diff: ReturnType<typeof pierre.parseDiffFromFile>;
    try {
      diff = pierre.parseDiffFromFile({ name: "old", contents: oldContents }, { name: "new", contents: newContents });
    } catch {
      // Sides Pierre can't diff (the same text) render no lines either.
      return "";
    }
    const cursor = new pierre.DiffRowCursor({ diff, diffStyle: "unified", collapsedContextThreshold: pierre.DEFAULT_COLLAPSED_CONTEXT_THRESHOLD });
    const line = (text: string | undefined) => (text ?? "").replace(/\r?\n$/, "");
    function* rows() {
      while (cursor.next()) {
        yield {
          ...(cursor.hasDeletion ? { old: line(diff.deletionLines[cursor.deletionLineIndex]) } : {}),
          ...(cursor.hasAddition ? { new: line(diff.additionLines[cursor.additionLineIndex]) } : {}),
        };
      }
    }
    return diffRowsFindText(rows(), split);
  });
}

// Inside Pierre's shadow root: the line-number buttons' focus ring. Custom
// properties inherit through the shadow boundary.
const REVIEW_CSS = `
[data-column-number][role="button"] { cursor: pointer; }
/* The hover "+" has a column of its own, right of the line number, so it
   never covers the number (Pierre lays it over the number's last digit).
   Touch, which has no "+", sets the room to 0 (styles.css). */
[data-column-number] { padding-right: calc(var(--uatu-diff-number-pad-end, 1ch) + var(--uatu-diff-plus-room, calc(1lh + 4px))); }
[data-utility-button] { margin-right: 2px; }
[data-column-number][role="button"]:focus-visible,
[data-expand-button]:focus-visible {
  outline: 2px solid var(--accent, #0969da);
  outline-offset: -2px;
  border-radius: 3px;
}`;

// One pull request file: both sides (expandable context), or GitHub's
// patch alone (the hunks GitHub shows). Always Pierre (the review UI needs
// annotations), highlighted unless it is large. With neither, GitHub sent no
// diff (a binary or very large file) and a note says so.
export async function renderReviewDiff<T>(
  host: HTMLElement,
  file: { path: string; oldContents?: string; newContents?: string; patch?: string; languageHint: string | null },
  // `plainText`: without syntax highlighting whatever its size (Files
  // changed's long diffs, src/preview/diff-review-model.ts).
  options: { diffStyle: DiffStyle; wrap: boolean; review: DiffReviewOptions<T>; plainText?: boolean },
): Promise<DiffReviewHandle<T> | null> {
  const encoder = new TextEncoder();
  const both = file.oldContents !== undefined && file.newContents !== undefined;
  if (!both && !file.patch) {
    clearHost(host);
    const note = document.createElement("p");
    note.className = "uatu-diff-note pr-muted";
    note.textContent = "GitHub sends no diff for this file (binary or too large); see it on GitHub.";
    // Chrome, not the file's lines: ⌘F counted nothing for the file before
    // it rendered (Files changed has no stand-in text for it), and counts
    // the same after.
    note.setAttribute(FIND_SKIP_ATTRIBUTE, "");
    host.appendChild(note);
    return null;
  }
  const bytes = both
    ? encoder.encode(file.oldContents!).length + encoder.encode(file.newContents!).length
    : encoder.encode(file.patch!).length;
  const plainText = options.plainText === true || bytes >= DIFF_MAX_HIGHLIGHT_BYTES;
  // What the render awaits comes first, so whatever the host shows (Files
  // changed's placeholder) gives way to the diff in one task, never to an
  // empty host for a frame. A failure here is the render's to report.
  await ensureHighlighter()
    .then(() => (plainText || !file.languageHint ? undefined : loadLanguage(file.languageHint).then(() => warmLanguage(file.languageHint!))))
    .catch(() => undefined);
  if (options.review.current?.() === false) return null;
  clearHost(host);
  const payload: Extract<DocumentDiffPayload, { kind: "text" }> = {
    kind: "text",
    baseRef: "",
    patch: both ? `--- a/${file.path}\n+++ b/${file.path}\n` : file.patch!,
    bytes,
    addedLines: 0,
    deletedLines: 0,
    ...(both ? { oldContents: file.oldContents!, newContents: file.newContents! } : {}),
  };
  const body = document.createElement("div");
  body.className = "uatu-diff-body";
  host.appendChild(body);
  const keys = attachReviewLineKeys(body, () => options.diffStyle === "split", file.path, options.review.rowTap);
  const handle = await renderWithPierre(body, payload, plainText ? null : file.languageHint, options.diffStyle, options.wrap, plainText, options.review, keys.decorate);
  if (!handle) return null;
  keys.decorate();
  return {
    ...handle,
    lines: keys.lines,
    focusLine: keys.focus,
    focusedLine: keys.focused,
    resetHorizontalScroll: () => {
      const root = body.querySelector("diffs-container")?.shadowRoot;
      for (const element of root?.querySelectorAll<HTMLElement>("pre, code, [data-code]") ?? []) element.scrollLeft = 0;
    },
  };
}

async function renderWithPierre<T = undefined>(
  host: HTMLElement,
  payload: Extract<DocumentDiffPayload, { kind: "text" }>,
  languageHint: string | null,
  diffStyle: DiffStyle,
  wrap: boolean,
  plainText = false,
  review?: DiffReviewOptions<T>,
  afterRender?: () => void,
): Promise<Pick<DiffReviewHandle<T>, "setAnnotations" | "clearSelection"> | null> {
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
    if (review?.current?.() === false) return null;

    // Set once the first render has drawn: what follows is a redraw.
    let drawn = false;
    const diff = new pierre.FileDiff<T>({
      ...(review ? {
        // The review surface draws its own per-file header.
        disableFileHeader: true,
        renderAnnotation: annotation => review.renderAnnotation(annotation as DiffReviewAnnotation<T>),
        enableGutterUtility: true,
        onGutterUtilityClick: range => review.onStartComment({ side: range.endSide ?? range.side ?? "additions", lineNumber: range.end }),
        onLineNumberClick: props => review.onStartComment({ side: props.annotationSide, lineNumber: props.lineNumber }),
      } : {}),
      onPostRender: () => {
        if (wrap) markIndentedLines(host);
        if (review) markFindChrome(host);
        afterRender?.();
        // Pierre draws in its shadow root, and may draw again later (once a
        // grammar it had to load has, the plain rows give way to
        // highlighted ones): an open ⌘F re-reads the rows each time. The
        // first drawing comes with the host's own changes, which find sees.
        if (drawn) markFindRedrawn(host);
      },
      unsafeCSS: review ? COMPACT_NUMBERS_CSS + REVIEW_CSS : COMPACT_NUMBERS_CSS,
      // Dual theme + system themeType: Pierre emits both palettes and
      // switches on `prefers-color-scheme` itself, so an OS scheme flip
      // restyles an already-rendered diff without a re-render.
      theme: { light: "github-light", dark: "github-dark" },
      themeType: "system",
      diffStyle,
      // "wrap" soft-wraps long lines; "scroll" (Pierre's default) keeps
      // them on one row behind a horizontal scrollbar. Pierre keeps its own
      // per-line line numbers correct in both modes.
      overflow: wrap ? "wrap" : "scroll",
      lineDiffType: "word-alt",
      // Leave `expandUnchanged` unset (default false). The flag means
      // "show ALL unchanged regions pre-expanded", which would dump the
      // whole file into the diff view. With it off, the diff opens
      // collapsed with "N unmodified lines" chevrons. Clicking a chevron
      // is interactive by default whenever Pierre has the source to
      // expand to — i.e., the two-blob render path below.
    });

    // Read now, with nothing left to wait for: Pierre draws them at once.
    const lineAnnotations = review ? { lineAnnotations: review.annotations() as unknown as Parameters<typeof diff.setLineAnnotations>[0] } : {};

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
      const newName = filenameFromPatch(payload.patch, "+++") ?? "file";
      const oldName = payload.oldPath ?? filenameFromPatch(payload.patch, "---") ?? newName;
      diff.render({
        oldFile: { name: oldName, contents: payload.oldContents, ...(forcedLang ? { lang: forcedLang } : {}) },
        newFile: { name: newName, contents: payload.newContents, ...(forcedLang ? { lang: forcedLang } : {}) },
        containerWrapper: host,
        ...lineAnnotations,
      });
    } else {
      const parsed = pierre.parsePatchFiles(payload.patch);
      const fileDiff = parsed[0]?.files[0];
      if (!fileDiff) {
        host.appendChild(reviewStateCard("Diff could not be parsed.", review !== undefined));
        return null;
      }
      if (forcedLang) {
        fileDiff.lang = forcedLang;
      }
      // The review's annotations go with the patch too: a real pull
      // request's files are patches, and its threads must be there when the
      // render returns (a revealed thread is looked for then).
      diff.render({ fileDiff, containerWrapper: host, ...lineAnnotations });
    }
    drawn = true;
    if (wrap) markIndentedLines(host);
    if (review) markFindChrome(host);
    return review
      ? {
          // setLineAnnotations only stages the data; rerender() applies it.
          setAnnotations: annotations => {
            diff.setLineAnnotations(annotations as unknown as Parameters<typeof diff.setLineAnnotations>[0]);
            diff.rerender();
          },
          clearSelection: () => diff.setSelectedLines(null),
        }
      : null;
  } catch (error) {
    const message = error instanceof Error ? error.message : "render error";
    host.appendChild(reviewStateCard(`Diff render failed: ${message}`, review !== undefined));
    return null;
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

function renderDiffStyleToggle(
  active: DiffStyle,
  onChange: (next: DiffStyle) => void,
): HTMLElement {
  const toolbar = document.createElement("div");
  toolbar.className = "uatu-diff-toolbar";
  toolbar.setAttribute("role", "radiogroup");
  toolbar.setAttribute("aria-label", "Diff layout");

  const segments: Array<{ value: DiffStyle; label: string; title: string }> = [
    { value: "unified", label: "Unified", title: "Stacked layout (deletions then additions)" },
    { value: "split", label: "Split", title: "Side-by-side layout (deletions left, additions right)" },
  ];

  for (const segment of segments) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "uatu-diff-toolbar-segment";
    button.setAttribute("role", "radio");
    button.setAttribute("aria-checked", String(segment.value === active));
    button.setAttribute("data-style-value", segment.value);
    button.title = segment.title;
    button.textContent = segment.label;
    if (segment.value === active) {
      button.classList.add("is-active");
    }
    button.addEventListener("click", () => {
      if (segment.value === active) return;
      onChange(segment.value);
    });
    toolbar.appendChild(button);
  }

  return toolbar;
}

function stateCard(text: string): HTMLElement {
  const div = document.createElement("div");
  div.className = "uatu-diff-state";
  div.textContent = text;
  return div;
}

// A review diff's card (Files changed) is chrome to ⌘F, like the no-diff
// note: it stands where the lines would be, and find's count of the file
// must not change as it renders.
function reviewStateCard(text: string, review: boolean): HTMLElement {
  const card = stateCard(text);
  if (review) card.setAttribute(FIND_SKIP_ATTRIBUTE, "");
  return card;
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
