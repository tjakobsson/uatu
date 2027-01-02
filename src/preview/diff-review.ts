// Files changed: the pull request's diffs against its base, with inline
// review on top of `@pierre/diffs` line annotations (design D10). Threads,
// the viewer's pending comments and the open composers are annotations;
// the gutter "+", a click or tap on a line number, or Enter on a focused
// line number (src/preview/diff-review-lines.ts) opens a composer, and
// "Add to review" is its only action, so every inline comment lands in the
// pending review. Several lines may hold unsent drafts at once: opening
// another line keeps a composer with text open and closes an empty one.
// Files are listed in tree order (src/shared/tree-order.ts), as the Files
// pane lists them. Each file's header, pinned only within its own file
// while its diff scrolls, names the file and holds Comment on a line (a
// composer on the file's first non-blank changed line, whose line picker
// moves it; on touch with a visible "Comment" label). Jump to file (a list of
// every file) is one button in the preview header's pinned tabs row
// (pull-request-view.ts opens it through openJump), and so is the one review
// button, Review (it opens the review dialog, whose Add line comments comes
// back here through addLineComments), or Finish (n) while a review is in
// progress (reviewBarShownOn). On desktop a bar above the files holds the
// how-to and, while a review is in progress, the pending count and Discard
// review, pinned. On touch the how-to is a one-line hint in the files
// toolbar that folds to an icon once the reviewer starts or scrolls
// (remembered per device), and a tap on a line's row opens its composer. A
// resolved thread folds away the moment it is resolved, unless it holds the
// viewer's pending reply or reply text; a pending reply has its own Edit and
// Discard.
//
// Unsent text survives re-renders and reloads: composers are kept across
// annotation re-renders and their text is saved per location
// (src/preview/pr-drafts.ts); a saved draft GitHub already holds is dropped,
// not reopened. The viewer's pending comments can be edited in place. While
// GitHub can't take writes, composers stay open for drafting and every
// sending control says why it waits. Opening the composer keeps the line it
// comments on in view above it, and its actions clear of the touch tab bar.
//
// A large pull request stays responsive: every file's header is listed at
// once, but a diff renders only as it nears the viewport (or is revealed,
// loaded or commented on), one per task; long diffs render plain and very
// long ones wait for Load diff (src/preview/diff-review-model.ts). A thread
// link renders its file first and holds the thread in place while the page
// settles around it.
//
// The pull request file view (src/preview/pull-request-file.ts) mounts the
// same view for one file (`only`) as its Diff mode: the same threads,
// composers and pending review. Each file header here has View file, which
// opens that file in the file view (`onViewFile`).
//
// The diffs come from the GitHub service: GitHub's own diff of the pull
// request (the fake's are synthetic), so every displayed line is the pull
// request's line and commenting is always offered here (D8's scope). The
// document Diff view mounts this view for one file only when the session's
// anchoring rule proves the checkout shows that same diff (`fromCheckout`,
// src/preview/diff-pr-review.ts).

import { githubSendingPaused, githubWritesPausedReason, sendBlockedReason } from "../github/availability";
import { githubApi, GithubRequestError } from "../github/client";
import { pullRequestStore } from "../github/pull-request-store";
import { age, avatar, omittedNoteHtml, omittedNotes, pausedMarkHtml, shortOid } from "../github/present";
import { PENDING_CHANGED_STATE, shownPendingReview, type DiffSide, type PendingComment, type PullRequestDetail, type PullRequestFile, type PullRequestWriteResult, type ReviewThread } from "../shared/github-contract";
import { escapeHtml, escapeHtmlAttribute } from "../shared/html";
import { appState } from "../shell/state";
import { previewScrollEventTarget, previewScrollRoot } from "../shell/preview-scroll-root";
import { tabBarBottomInset } from "../shell/tab-bar";
import { onUiModeChange } from "../shell/ui-mode";
import type { DiffStyle } from "../shared/types";
import { createComposer, type Composer } from "./pr-composer";
import { draftAlreadySent, lineDraftLocation, matchingComments, prDrafts, reviewTarget, sameDiff, sameGithubRepository } from "./pr-drafts";
import { applyReviewWrite, checkLineRevision, confirmDiscardPendingComment, confirmDiscardReview, currentRepository, discardReviewLabel, openSubmitReviewDialog, reviewActionLabel, reviewDiscardedMessage, showToast, trackDialogFooter } from "./review-dialogs";
import { anchorLabel, filePathHtml, filterJumpPaths, firstCommentLine, inlineComposerPrompt, lineOptionText, moveLineIndex } from "./diff-review-lines";
import { inTreeOrder } from "../shared/tree-order";
import { presentationLocalStorage } from "../shell/presentation-storage";
import { loadSidesFindText, renderReviewDiff, revealRangeInColumn, type DiffAnnotationSide, type DiffReviewAnnotation, type DiffReviewHandle } from "./diff-view";
import { BACKGROUND_ROWS, diffFindText, diffShape, intrinsicBodyHeight, placeholderHeight, rendersPlain, reviewFilesMatch, waitsForLoad } from "./diff-review-model";
import { setFindStandIn } from "../find/stand-in";

type AnnotationData =
  | { kind: "thread"; threadId: string; version: number }
  | { kind: "pending"; commentId: string; version: number }
  | { kind: "composer"; key: string; version: number };

type ComposerTarget = { path: string; side: DiffSide; line: number };
const composerKey = (target: ComposerTarget) => `${target.path}\n${target.side}\n${target.line}`;

export type FilesChangedView = {
  update: (detail: PullRequestDetail) => void;
  // Re-reads whether GitHub takes writes now (the summary moved).
  syncAvailability: () => void;
  reveal: (target: { path?: string; threadId?: string; pendingId?: string }) => void;
  // "Add line comments" (the review dialog): a composer on the first file's
  // first non-blank changed line, with focus in its text (the line picker is
  // one Shift+Tab back).
  addLineComments: () => void;
  // Jump to file: the list of every file, the one being read marked.
  openJump: (opener: HTMLElement) => void;
  // Back in the page after the file view set it aside: it listens to the
  // window again and catches up with what changed meanwhile (the mode, and
  // the preview's scroller, which the observer's root must be).
  shown: () => void;
};

// How many quiet frames end a reveal's hold once it has reached its target
// (about a third of a second).
const HOLD_QUIET_FRAMES = 20;

// About a file header's height, for an off-screen file's estimated size.
const FILE_HEADER_PX = 36;

// Split needs room for two code columns; below this the diff stays Unified.
export const SPLIT_MIN_WIDTH = 600;

export type FilesChangedOptions = {
  // One file only: the file view's Diff.
  only?: string;
  // View file on each header: open that file in the file view.
  onViewFile?: (path: string) => void;
  // Mounted by the document Diff view over the local checkout (D8: only when
  // it is provably the pull request's diff): new comments ask the session to
  // re-check the checkout when they are sent.
  fromCheckout?: boolean;
};

const VIEW_FILE_ICON = `<svg class="pr-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/><path d="M8 13h8M8 17h5"/></svg>`;

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  md: "markdown", ts: "typescript", tsx: "tsx", js: "javascript", json: "json", css: "css", html: "html", yaml: "yaml", yml: "yaml",
};

function languageFor(path: string): string | null {
  const extension = path.split(".").pop()?.toLowerCase() ?? "";
  return LANGUAGE_BY_EXTENSION[extension] ?? null;
}

const toSide = (side: DiffAnnotationSide): DiffSide => (side === "deletions" ? "LEFT" : "RIGHT");
const fromSide = (side: DiffSide): DiffAnnotationSide => (side === "LEFT" ? "deletions" : "additions");
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

// The per-file counts the Files pane badges and the file headers share.
export function reviewMarksByPath(detail: PullRequestDetail): Map<string, { threads: number; pending: number }> {
  const marks = new Map<string, { threads: number; pending: number }>();
  const entry = (path: string) => {
    let mark = marks.get(path);
    if (!mark) marks.set(path, (mark = { threads: 0, pending: 0 }));
    return mark;
  };
  for (const thread of detail.threads) if (!thread.isResolved) entry(thread.path).threads += 1;
  for (const comment of detail.pendingReview?.comments ?? []) entry(comment.path).pending += 1;
  return marks;
}

// The glyphs are decoration; the count reads as words.
export function reviewMarkBadges(mark: { threads: number; pending: number } | undefined): string {
  if (!mark) return "";
  const threads = `${plural(mark.threads, "open review thread", "open review threads")}`;
  const pending = `${plural(mark.pending, "pending comment", "pending comments")} in your review`;
  return `${mark.threads > 0 ? `<span class="gh-count gh-count-thread" title="${threads}"><span aria-hidden="true">💬 ${mark.threads}</span><span class="sr-only">${threads}</span></span>` : ""}`
    + `${mark.pending > 0 ? `<span class="gh-count gh-count-pending" title="${pending}"><span aria-hidden="true">✎ ${mark.pending}</span><span class="sr-only">${pending}</span></span>` : ""}`;
}

// Whether the composer's line picker should be offered as a separate,
// full-size control: touch, where line numbers are too small to aim at.
const touchMode = () => document.documentElement.dataset.uiMode === "touch";

// Resolve / Unresolve's words. On touch, where no tooltip shows, the button
// is the short verb over a small `Applies now` (resolving is not part of the
// pending review), so it shares the Reply… row; the name says both.
function resolveLabel(resolve: boolean, note: boolean): string {
  const words = resolve ? `Resolve<span class="pr-resolve-more"> conversation</span>` : "Unresolve";
  return `<span class="pr-resolve-label">${words}</span>${note ? `<span class="pr-applies-now" aria-hidden="true">Applies now</span>` : ""}`;
}
// How long a thread just resolved offers Undo in its folded footer.
const UNDO_RESOLVE_MS = 8000;

// The file header's Comment button icon (decoration: the button is named;
// on touch a short visible label sits beside it).
const COMMENT_PLUS_ICON = `<svg class="pr-icon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.5 8.5 0 0 1-12.4 7.6L3.5 20.5l1.4-4.6A8.5 8.5 0 1 1 21 11.5z"/><path d="M12.25 8v7M8.75 11.5h7"/></svg>`;

// The how-to hint (in the files toolbar), once folded to its icon on this
// device: dismissed, or folded on its own once the reviewer started (a
// pending comment, an open composer) or scrolled the files.
const REVIEW_HINT_KEY = "uatu:pr-review-hint-dismissed";
export const reviewHintDismissed = (): boolean => presentationLocalStorage()?.getItem(REVIEW_HINT_KEY) === "1";
const dismissReviewHint = () => presentationLocalStorage()?.setItem(REVIEW_HINT_KEY, "1");

// Where the review state shows. The one review button (Review, or Finish
// while a review is pending) is in the preview header's tabs row (the
// "header" surface, pinned while the diff scrolls) on both tabs, on touch
// and desktop alike. Desktop adds a bar above the files on Files changed
// while a review is pending (its count and Discard review) or the pull
// request is closed, and above the conversation while a review is pending;
// touch has no such band, so it takes no rows. The how-to is a hint in the
// files toolbar, on both.
export type ReviewBarSurface = "files" | "conversation" | "header";
export function reviewBarShownOn(surface: ReviewBarSurface, layout: { touch: boolean; pending: number; open: boolean }): boolean {
  if (surface === "header") return layout.open || layout.pending > 0;
  if (surface === "files") return !layout.touch && (layout.pending > 0 || !layout.open);
  return layout.pending > 0 && !layout.touch;
}

// What a Pending badge means, said once per card as its description.
const PENDING_NOTE = "Visible only to you until you finish your review.";

// The keys that comment on a line, said in the desktop hint.
export const REVIEW_KEYS_HINT = "Click a line number (or hover a line and click <kbd>+</kbd>) to comment on it. From the keyboard: <kbd>Tab</kbd> to a file's line numbers, move with <kbd>↑</kbd> <kbd>↓</kbd>, and press <kbd>Enter</kbd>.";

export function mountFilesChanged(host: HTMLElement, initial: PullRequestDetail, repositoryId: string, options: FilesChangedOptions = {}): FilesChangedView {
  let detail = initial;
  let version = 0;
  const draftTarget = reviewTarget(repositoryId, initial);
  // The open inline composers, by line (composerKey), kept across
  // annotation re-renders. Several may hold drafts at once; an empty one
  // gives way when another line is opened.
  const composers = new Map<string, ComposerTarget>();
  const composerBoxes = new Map<string, { wrapper: HTMLElement; box: Composer }>();
  const composerOpeners = new Map<string, HTMLElement | null>();
  // Focus a composer's textarea (or its line picker) when it next renders.
  let composerFocus: { key: string; kind: "text" | "line" } | null = null;
  // Threads whose reply box is open, and their composers.
  const openReplies = new Set<string>();
  const replyBoxes = new Map<string, Composer>();
  // What an open composer or reply holds while it has no box (its file's diff
  // is not rendered, or a rebuild dropped it): its text as the box last had
  // it, by composerKey or thread id. Read only when there is no box.
  const unrenderedText = new Map<string, string>();
  // Pending comments being edited in place, and their composers.
  const openEdits = new Set<string>();
  const editBoxes = new Map<string, Composer>();
  // Reply and edit boxes the reader just opened (Reply…, Edit), by thread or
  // comment id, and the one that held focus as a rebuild dropped it: only
  // those take focus when created. One restored from a draft, or rebuilt
  // unfocused as its diff renders on scrolling near, never does.
  const focusOnCreate = new Set<string>();
  const expandedResolved = new Set<string>();
  // Threads being resolved or unresolved: shown in their new state at once,
  // while GitHub takes the write.
  const resolving = new Map<string, boolean>();
  // Threads the reviewer has just resolved: their folded footer says so,
  // with the way back named Undo, for UNDO_RESOLVE_MS (the same button as
  // Unresolve, so focus stays on it when the window ends).
  const justResolved = new Map<string, ReturnType<typeof setTimeout>>();
  const forgetJustResolved = (threadId: string) => {
    const timer = justResolved.get(threadId);
    if (timer !== undefined) clearTimeout(timer);
    justResolved.delete(threadId);
  };
  // The files in tree order, as the Files pane lists them (or the one file).
  const orderedFiles = () => inTreeOrder(options.only === undefined ? detail.files : detail.files.filter(file => file.path === options.only));
  // The rendered files' diffs. A file's diff renders only once it nears the
  // viewport (or is revealed, loaded or commented on), one file per task:
  // rendering every diff at once froze the page for seconds on a large pull
  // request. Until then a placeholder of about its height holds its place.
  const handles = new Map<string, DiffReviewHandle<AnnotationData>>();
  // Each file: its section and diff host, and whether its diff is waiting
  // (near the viewport or not), waits for Load diff (large), is queued, is
  // rendering or is done.
  type FileSlot = {
    file: PullRequestFile;
    section: HTMLElement;
    diffHost: HTMLElement;
    state: "waiting" | "large" | "queued" | "rendering" | "done";
    priority: boolean;
    done: Promise<void>;
    resolve: () => void;
  };
  let slots = new Map<string, FileSlot>();
  // Large files the reader has loaded (Load diff, a reveal, a comment on the
  // file): they stay rendered when the files are rebuilt (Unified/Split, a
  // resize, a mode switch). Reset when the pull request changes.
  const loadedLarge = new Set<string>();
  const queue: FileSlot[] = [];
  let draining = false;
  // Rows of the diffs rendered so far (BACKGROUND_ROWS bounds the background).
  let renderedRows = 0;
  // Bumped by every renderFiles: a render begun for an earlier one is dropped.
  let generation = 0;
  let observer: IntersectionObserver | null = null;
  let observerRoot: Element | null = null;
  const active = () => host.isConnected && currentRepository(repositoryId);
  let diffStyle: DiffStyle = appState.diffStyle;
  let narrow = false;
  const blockedReason = () => sendBlockedReason(pullRequestStore.state.summary, detail.summary);

  // Drafts left by an earlier page: reopen them where they were, except
  // those GitHub already holds (the page went away after sending them).
  const unsent = (kind: "reply" | "edit") => prDrafts.list(draftTarget, kind).filter(entry => {
    if (!draftAlreadySent(entry.location, entry.draft, initial)) return true;
    prDrafts.clear(draftTarget, entry.location);
    return false;
  });
  function restoreLineDrafts() {
    const drafts: { location: ComposerTarget; text: string }[] = [];
    for (const { location, draft } of prDrafts.list(draftTarget, "inline")) {
      if (location.kind !== "inline" || (options.only !== undefined && location.path !== options.only)) continue;
      if (!sameDiff(location.revision, detail.summary)) {
        drafts.push({ location, text: draft.text });
        continue;
      }
      if (draftAlreadySent(location, draft, detail)) {
        prDrafts.clear(draftTarget, location);
        continue;
      }
      if (!detail.files.some(file => file.path === location.path)) continue;
      const position = { path: location.path, side: location.side, line: location.line };
      composers.set(composerKey(position), position);
      unrenderedText.set(composerKey(position), draft.text);
    }
    // Never re-anchor old text automatically, even if a line with the
    // same number exists. A removed file's drafts are still in Files changed.
    const recovery = host.querySelector<HTMLElement>("[data-older-drafts]")!;
    recovery.hidden = drafts.length === 0;
    recovery.innerHTML = drafts.length ? `<details class="gh-notice gh-notice-warn">
      <summary>${plural(drafts.length, "line draft", "line drafts")} from an earlier diff</summary>
      <p>These drafts won’t be sent. To reuse one, check the new diff and copy the text into a new comment.</p>
      ${drafts.map(({ location, text }) => `<label>${escapeHtml(anchorLabel(location))}<textarea class="gh-input" readonly>${escapeHtml(text)}</textarea></label>`).join("")}
    </details>` : "";
  }
  for (const entry of unsent("reply")) {
    if (entry.location.kind === "reply" && initial.threads.some(thread => thread.id === (entry.location as { threadId: string }).threadId)) {
      openReplies.add(entry.location.threadId);
      unrenderedText.set(entry.location.threadId, entry.draft.text);
    }
  }
  for (const entry of unsent("edit")) if (entry.location.kind === "edit") openEdits.add(entry.location.commentId);

  host.innerHTML = `
    <div class="pr-review-bar" data-pr-review-bar role="region" aria-label="Your review"></div>
    <div class="pr-files-toolbar" data-pr-files-toolbar>
      <p class="pr-files-summary" data-pr-files-summary></p>
      <span class="pr-review-hint" data-review-hint hidden></span>
      <div class="view-control" role="radiogroup" aria-label="Diff layout">
        <button type="button" class="view-segment" role="radio" data-diff-style="unified">Unified</button>
        <button type="button" class="view-segment" role="radio" data-diff-style="split">Split</button>
      </div>
    </div>
    <div class="pr-omitted-slot" data-pr-files-omitted></div>
    <div data-older-drafts hidden></div>
    <div class="pr-files" data-pr-files></div>`;
  restoreLineDrafts();
  const bar = host.querySelector<HTMLElement>("[data-pr-review-bar]")!;
  const filesElement = host.querySelector<HTMLElement>("[data-pr-files]")!;
  // Unified / Split. In the file view's Diff on a desktop it sits in the one
  // file's header instead of a row of its own (placeLayoutControl).
  const layoutControl = host.querySelector<HTMLElement>(".pr-files-toolbar .view-control")!;
  const effectiveStyle = (): DiffStyle => (narrow ? "unified" : diffStyle);

  // The bar is pinned under the preview's sticky header, at
  // --pr-sticky-top (set on the view by pull-request-view.ts).
  // Jumps and focus scrolling land below the pinned review bar (CSS
  // scroll-margin reads this); an inactive bar scrolls away, so it counts 0.
  const syncBarHeight = () => {
    host.style.setProperty("--pr-review-bar-height", `${bar.classList.contains("is-active") ? bar.offsetHeight : 0}px`);
    const header = filesElement.querySelector<HTMLElement>(".pr-file-header");
    if (header) host.style.setProperty("--pr-file-header-height", `${header.offsetHeight}px`);
  };
  // What is pinned over the files at the top of the scroll root: the preview
  // header, an active review bar, and (inside a file) its header.
  const pinnedHeight = (insideFile: boolean) => (parseFloat(getComputedStyle(host).getPropertyValue("--pr-sticky-top")) || 0)
    + (bar.classList.contains("is-active") ? bar.offsetHeight : 0)
    + (insideFile ? filesElement.querySelector<HTMLElement>(".pr-file-header")?.offsetHeight ?? 0 : 0);
  const resizeObserver = new ResizeObserver(() => {
    syncBarHeight();
    const nextNarrow = host.clientWidth > 0 && host.clientWidth < SPLIT_MIN_WIDTH;
    if (nextNarrow === narrow) return;
    narrow = nextNarrow;
    renderSummary();
    if (diffStyle === "split") renderFiles();
  });
  resizeObserver.observe(host);
  resizeObserver.observe(bar);
  narrow = host.clientWidth > 0 && host.clientWidth < SPLIT_MIN_WIDTH;

  const pendingComments = () => detail.pendingReview?.comments ?? [];
  const write = async (run: () => Promise<PullRequestWriteResult>) => {
    const before = detail;
    const next = await applyReviewWrite(repositoryId, before, await run());
    return next !== null && !("written" in next) && active();
  };
  // The one review button, in the preview header's tabs row; else the bar.
  const focusBar = () => {
    const button = document.querySelector<HTMLElement>("#pr-view-review [data-review-finish]:not(:disabled), #pr-view-review [data-review-open]");
    if (button) { button.focus({ preventScroll: true }); return; }
    bar.tabIndex = -1;
    bar.focus({ preventScroll: true });
  };

  function renderBar() {
    renderReviewBar(bar, detail, repositoryId, { surface: "files", fallbackFocus: afterReviewFocus });
    renderHint();
    syncBarHeight();
  }

  // The how-to: a line in the files toolbar (touch: "Tap a line…"; a
  // desktop: the keys), with a button that folds it to an icon (remembered
  // on this device). It folds on its own once the reviewer has started (a
  // pending comment, an open composer) or scrolled the files; the icon opens
  // it again for this page. One file's Diff (the file view) shows it only
  // until it folds: no icon takes a row there.
  const toolbar = host.querySelector<HTMLElement>("[data-pr-files-toolbar]")!;
  // The pull request file view's Diff (not the document Diff over the
  // checkout, which has no file bar of its own).
  const fileView = options.only !== undefined && !options.fromCheckout;
  const hintElement = host.querySelector<HTMLElement>("[data-review-hint]")!;
  let hintOpen: boolean | null = null;
  // The toolbar takes no row when nothing in it shows.
  const syncToolbar = () => {
    toolbar.hidden = [...toolbar.children].every(child => (child as HTMLElement).hidden);
  };
  function renderHint() {
    if (pendingComments().length > 0 || composers.size > 0) foldHint();
    const expanded = hintOpen ?? !reviewHintDismissed();
    const show = detail.summary.state === "OPEN" && (expanded || !fileView);
    hintElement.hidden = !show;
    if (!show) { hintElement.innerHTML = ""; syncToolbar(); return; }
    const hadFocus = hintElement.contains(document.activeElement);
    const id = `pr-review-hint-${detail.summary.number}`;
    const text = touchMode() ? "Tap a line to comment on it." : `${REVIEW_KEYS_HINT} Comments stay pending until you finish your review.`;
    hintElement.classList.toggle("is-folded", !expanded);
    hintElement.innerHTML = `${expanded ? `<span class="pr-review-hint-text" id="${id}">${text}</span>` : ""}<button type="button" class="pr-review-hint-toggle" data-review-hint-toggle aria-expanded="${expanded}"${expanded ? ` aria-controls="${id}" aria-label="Hide how to comment" title="Hide this hint"` : ` aria-label="How to comment" title="How to comment"`}>${expanded ? "×" : "?"}</button>`;
    if (hadFocus) {
      const toggle = hintElement.querySelector<HTMLElement>("[data-review-hint-toggle]");
      if (toggle) toggle.focus({ preventScroll: true });
    }
    syncToolbar();
  }
  // Folded for good on this device; a hint reopened on this page stays open.
  function foldHint() {
    if (!reviewHintDismissed()) dismissReviewHint();
  }
  hintElement.addEventListener("click", event => {
    if (!(event.target as HTMLElement).closest("[data-review-hint-toggle]")) return;
    const expanded = hintOpen ?? !reviewHintDismissed();
    if (expanded) { dismissReviewHint(); hintOpen = false; } else hintOpen = true;
    renderHint();
    // Gone with its button (one file's Diff): focus goes to the file.
    if (hintElement.hidden) filesElement.querySelector<HTMLElement>("[data-file-toggle]")?.focus({ preventScroll: true });
  });
  // The first scroll of the files folds the hint.
  const scrollTarget = previewScrollEventTarget();
  const scrollStart = previewScrollRoot().scrollTop;
  const onFirstScroll = () => {
    if (!host.isConnected) { scrollTarget.removeEventListener("scroll", onFirstScroll); return; }
    if (host.closest<HTMLElement>("[data-pr-panel]")?.hidden || Math.abs(previewScrollRoot().scrollTop - scrollStart) < 24) return;
    scrollTarget.removeEventListener("scroll", onFirstScroll);
    if (reviewHintDismissed()) return;
    foldHint();
    renderHint();
  };
  scrollTarget.addEventListener("scroll", onFirstScroll, { passive: true });

  // The file being read: the one taking the most of the visible rows under
  // the pinned chrome, else the first.
  function currentSection(): HTMLElement | null {
    const sections = [...filesElement.querySelectorAll<HTMLElement>(".pr-file")];
    const root = previewScrollRoot();
    const page = root === document.scrollingElement;
    const top = (page ? 0 : root.getBoundingClientRect().top) + pinnedHeight(false);
    const bottom = Math.min(window.innerHeight, page ? window.innerHeight : root.getBoundingClientRect().bottom) - tabBarBottomInset();
    let best: HTMLElement | null = null;
    let most = 0;
    for (const section of sections) {
      const rect = section.getBoundingClientRect();
      const shown = Math.min(rect.bottom, bottom) - Math.max(rect.top, top);
      if (shown > most) { most = shown; best = section; }
    }
    return best ?? sections[0] ?? null;
  }

  // After Finish review publishes the review (the bar's Finish is gone),
  // focus stays in Files changed: on the bar when it is in view, else on
  // the header of the file being read.
  function afterReviewFocus(): HTMLElement | null {
    const rect = bar.getBoundingClientRect();
    if (rect.bottom > 0 && rect.top < window.innerHeight - tabBarBottomInset()) {
      bar.tabIndex = -1;
      return bar;
    }
    return currentSection()?.querySelector<HTMLElement>("[data-file-toggle]") ?? null;
  }

  // One line: the counts, then head → base (what the diffs compare, the
  // way Conversation names the branches). The file view's Diff leaves it
  // out: the file's header has its counts, and the file bar its commits.
  function renderSummary() {
    const pr = detail.summary;
    const refs = `Compared against the pull request's base, ${pr.baseRefName} at ${shortOid(pr.baseRefOid)}; head ${shortOid(pr.headRefOid)}`;
    const summary = host.querySelector<HTMLElement>("[data-pr-files-summary]")!;
    const only = options.only === undefined ? null : detail.files.find(file => file.path === options.only) ?? null;
    const counts = only
      ? `<strong>This file</strong> · <span class="gh-add">+${only.additions}</span> <span class="gh-del">−${only.deletions}</span>`
      : `<strong>${plural(pr.changedFiles, "file", "files")}</strong> · <span class="gh-add">+${pr.additions}</span> <span class="gh-del">−${pr.deletions}</span>`;
    summary.hidden = fileView;
    summary.innerHTML = summary.hidden ? "" : `${counts} · <span class="pr-files-refs" title="${escapeHtmlAttribute(refs)}"><span class="sr-only">head </span><code>${escapeHtml(shortOid(pr.headRefOid))}</code> <span aria-hidden="true">→</span><span class="sr-only"> into base </span> <code>${escapeHtml(pr.baseRefName)}@${escapeHtml(shortOid(pr.baseRefOid))}</code></span>${detail.mock ? ` · <span class="gh-mock-label" title="Mocked diffs: served by the in-memory fake; nothing reaches GitHub">Mocked</span>` : ""}`;
    // One file of it (`only`) leaves the others out by design: only what
    // GitHub's answer lacks is said.
    const omitted = host.querySelector<HTMLElement>("[data-pr-files-omitted]")!;
    const omittedHtml = options.only === undefined ? omittedNoteHtml(omittedNotes(detail, "files"), `${pr.url}/files`) : "";
    if (omitted.dataset.html !== omittedHtml) {
      omitted.dataset.html = omittedHtml;
      omitted.innerHTML = omittedHtml;
    }
    for (const button of host.querySelectorAll<HTMLButtonElement>("[data-diff-style]")) {
      const active = button.dataset.diffStyle === effectiveStyle();
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-checked", String(active));
    }
    // Below SPLIT_MIN_WIDTH Split isn't offered at all (two code columns
    // don't fit), so there is no layout to choose.
    layoutControl.hidden = narrow;
    syncToolbar();
    const marks = reviewMarksByPath(detail);
    for (const file of detail.files) {
      const header = filesElement.querySelector<HTMLElement>(`[data-file-header="${CSS.escape(file.path)}"] [data-file-badges]`);
      if (header) header.innerHTML = reviewMarkBadges(marks.get(file.path));
    }
  }

  // Jump to file (openFileJumpDialog): picking one scrolls to it and
  // focuses its header.
  function openJumpDialog(opener: HTMLElement) {
    openFileJumpDialog(detail, opener, {
      current: currentSection()?.dataset.filePath ?? null,
      onPick: picked => {
        if (!active()) return;
        view.reveal({ path: picked });
        // The URL follows (pull-request-view.ts), so a reload lands here too.
        document.dispatchEvent(new CustomEvent("uatu:pull-request-anchor", { detail: { number: detail.summary.number, file: picked } }));
        filesElement.querySelector<HTMLElement>(`[data-file-path="${CSS.escape(picked)}"] [data-file-toggle]`)?.focus({ preventScroll: true });
      },
    });
  }

  // A file's header toggles its diff; Comment on a line opens its composer.
  function setFileOpen(section: HTMLElement, open: boolean) {
    section.classList.toggle("is-collapsed", !open);
    section.querySelector<HTMLElement>("[data-file-toggle]")?.setAttribute("aria-expanded", String(open));
    const body = section.querySelector<HTMLElement>(".pr-file-body");
    if (body) body.hidden = !open;
  }

  // A whole file's composer: on its first non-blank changed line
  // (firstCommentLine). From the file's Comment button focus goes to the
  // line picker, so the composer can be moved; from Add line comments, into
  // the text.
  async function commentOnFile(path: string, opener: HTMLElement | null = null, focus: "text" | "line" = "line") {
    const section = filesElement.querySelector<HTMLElement>(`[data-file-path="${CSS.escape(path)}"]`);
    if (section) setFileOpen(section, true);
    const mine = generation;
    await ensureRendered(path);
    if (mine !== generation) return;
    const first = firstCommentLine(handles.get(path)?.lines() ?? []);
    if (first) startComment({ path, side: toSide(first.side), line: first.lineNumber }, focus, opener);
  }
  for (const button of host.querySelectorAll<HTMLButtonElement>("[data-diff-style]")) {
    button.addEventListener("click", () => {
      const next = button.dataset.diffStyle as DiffStyle;
      if (next === diffStyle || button.disabled) return;
      diffStyle = next;
      renderSummary();
      // In a file's header the control moves with the re-rendered header;
      // focus goes with it.
      const hadFocus = layoutControl.contains(document.activeElement);
      renderFiles();
      if (hadFocus) button.focus({ preventScroll: true });
    });
  }

  // The file view's Diff on a desktop has one file: Unified / Split joins
  // its header's buttons, so the code starts a row higher. Elsewhere it is
  // in the toolbar.
  function placeLayoutControl(section: HTMLElement | null) {
    if (section && fileView && !touchMode()) section.querySelector(".pr-file-actions")!.prepend(layoutControl);
    else if (layoutControl.parentElement !== toolbar) toolbar.append(layoutControl);
    syncToolbar();
  }

  // A file's annotations, rebuilt (with a new version, so Pierre renders
  // them again) only when what they show changed: everything a card reads,
  // as one key. A background re-read of the pull request then re-renders
  // only the files it changed, not every file.
  const annotationCache = new Map<string, { key: string; annotations: DiffReviewAnnotation<AnnotationData>[] }>();
  function annotationsFor(file: PullRequestFile): { annotations: DiffReviewAnnotation<AnnotationData>[]; changed: boolean } {
    const threads = detail.threads.filter(thread => thread.path === file.path && thread.line !== null && !thread.isOutdated);
    const pending = pendingComments().filter(comment => comment.path === file.path);
    const fileComposers = [...composers].filter(([, position]) => position.path === file.path);
    const key = threads.length + pending.length + fileComposers.length === 0 ? "" : JSON.stringify([
      threads.map(thread => [thread, resolving.get(thread.id) ?? null, expandedResolved.has(thread.id), openReplies.has(thread.id), justResolved.has(thread.id)]),
      pending.map(comment => [comment, openEdits.has(comment.id)]),
      fileComposers.map(([composer]) => composer),
      // A composer's note counts the whole review's pending comments.
      fileComposers.length > 0 ? pendingComments().length : 0,
      blockedReason(), detail.summary.state, detail.viewer,
    ]);
    const cached = annotationCache.get(file.path);
    if (cached && cached.key === key) return { annotations: cached.annotations, changed: false };
    version += 1;
    const annotations: DiffReviewAnnotation<AnnotationData>[] = [];
    for (const thread of threads) annotations.push({ side: fromSide(thread.side), lineNumber: thread.line!, metadata: { kind: "thread", threadId: thread.id, version } });
    for (const comment of pending) {
      if (!comment.threadId) annotations.push({ side: fromSide(comment.side), lineNumber: comment.line, metadata: { kind: "pending", commentId: comment.id, version } });
    }
    for (const [composer, position] of fileComposers) annotations.push({ side: fromSide(position.side), lineNumber: position.line, metadata: { kind: "composer", key: composer, version } });
    annotationCache.set(file.path, { key, annotations });
    return { annotations, changed: true };
  }

  function renderAnnotation(file: PullRequestFile, annotation: DiffReviewAnnotation<AnnotationData>): HTMLElement | undefined {
    const data = annotation.metadata;
    if (data.kind === "thread") {
      const thread = detail.threads.find(candidate => candidate.id === data.threadId);
      return thread ? renderThread(thread) : undefined;
    }
    if (data.kind === "pending") {
      const comment = pendingComments().find(candidate => candidate.id === data.commentId);
      return comment ? renderPending(comment) : undefined;
    }
    return renderInlineComposer(file, data.key);
  }

  function commentHtml(author: string, createdAt: string, bodyHtml: string, pending = false): string {
    return `<div class="pr-thread-comment">
      ${avatar(author, "sm")}
      <div class="pr-thread-comment-main">
        <div class="pr-thread-comment-meta"><strong>${escapeHtml(author)}</strong> · ${escapeHtml(age(createdAt))}${pending ? ` <span class="gh-pill gh-pill-attention" title="${PENDING_NOTE}">Pending</span>` : ""}</div>
        <div class="markdown-body pr-thread-comment-body">${bodyHtml}</div>
      </div>
    </div>`;
  }

  // The viewer's pending reply in a thread: the comment with its Pending
  // badge, then Edit and Discard (or its open edit).
  function pendingReplyHtml(comment: PendingComment, where: string, blocked: string | null): string {
    const editing = openEdits.has(comment.id) && detail.summary.state === "OPEN";
    return `<div class="pr-pending-reply" data-pending-id="${escapeHtmlAttribute(comment.id)}" tabindex="-1" role="group" aria-label="Your pending reply on ${escapeHtmlAttribute(where)}">
      ${editing ? `<div class="pr-pending-edit" data-pending-edit-slot></div>` : `${commentHtml(detail.viewer, comment.createdAt, comment.bodyHtml, true)}
      <div class="pr-pending-reply-actions">
        <button type="button" class="gh-button gh-button-quiet" data-pending-edit aria-label="Edit pending reply on ${escapeHtmlAttribute(where)}"${detail.summary.state === "OPEN" ? "" : " disabled"}>Edit</button>
        <button type="button" class="gh-button gh-button-quiet" data-pending-discard aria-label="Discard pending reply on ${escapeHtmlAttribute(where)}"${blocked ? ` disabled title="${escapeHtmlAttribute(blocked)}"` : ""}>Discard</button>
      </div>`}
    </div>`;
  }

  function replyComposer(thread: ReviewThread): Composer {
    let reply = replyBoxes.get(thread.id);
    if (reply) return reply;
    reply = createComposer({
      placeholder: "Reply…",
      label: `Reply to the thread on ${thread.line === null ? thread.path : anchorLabel({ path: thread.path, line: thread.line, side: thread.side })}`,
      draftName: `your reply on ${thread.line === null ? thread.path : anchorLabel({ path: thread.path, line: thread.line, side: thread.side })}`,
      submitLabel: "Add reply to review",
      shortcutAction: "adds to review",
      note: `Goes into your pending review as @${detail.viewer}.`,
      draft: { target: draftTarget, location: { kind: "reply", threadId: thread.id } },
      sentAgainst: () => detail,
      blockedReason: blockedReason(),
      autofocus: focusOnCreate.delete(thread.id),
      rows: 2,
      onCancel: () => {
        closeReply(thread.id);
        focusLater(`[data-thread-id="${CSS.escape(thread.id)}"] [data-thread-reply-open]`);
      },
      send: async body => {
        const before = detail;
        const result = await githubApi.reply(draftTarget, thread.id, body);
        return async () => {
          const own = replyBoxes.get(thread.id) === reply && !reply?.value();
          if (own && active()) closeReply(thread.id);
          const next = await applyReviewWrite(repositoryId, before, result);
          if (!next || "written" in next || !own || openReplies.has(thread.id)) return;
          focusLater(`[data-thread-id="${CSS.escape(thread.id)}"] [data-thread-reply-open]`);
        };
      },
    });
    replyBoxes.set(thread.id, reply);
    return reply;
  }

  function closeReply(threadId: string) {
    openReplies.delete(threadId);
    replyBoxes.delete(threadId);
    unrenderedText.delete(threadId);
    refreshAnnotations();
  }

  function renderThread(thread: ReviewThread): HTMLElement {
    const element = document.createElement("div");
    element.className = "pr-thread";
    element.dataset.threadId = thread.id;
    element.tabIndex = -1;
    element.setAttribute("role", "group");
    const where = `${thread.path} line ${thread.line}`;
    element.setAttribute("aria-label", `Review thread on ${where}`);
    // Shown as resolved (or not) the moment the button is pressed.
    const isResolved = resolving.get(thread.id) ?? thread.isResolved;
    const replies = pendingComments().filter(comment => comment.threadId === thread.id);
    const total = thread.comments.length;
    const blocked = blockedReason();
    // Resolving isn't part of the pending review: GitHub applies it at once,
    // which the tooltip and the accessible name say.
    const resolveNow = "Applies on GitHub now, not with your review";
    const resolveAttributes = blocked ? ` disabled title="${escapeHtmlAttribute(blocked)}"` : ` title="${resolveNow}"`;
    const header = `<div class="pr-thread-header">
        <span>Line ${thread.line} · ${plural(total, "comment", "comments")}${replies.length ? ` · ${replies.length} pending` : ""}</span>
        ${isResolved ? `<span class="gh-pill">Resolved</span>` : `<span class="gh-pill gh-pill-attention">Unresolved</span>`}
      </div>`;
    // A resolved thread folds away, unless it holds something of the
    // viewer's not yet sent: a pending reply, or an open reply box.
    if (isResolved && !expandedResolved.has(thread.id) && replies.length === 0 && !openReplies.has(thread.id)) {
      element.classList.add("is-resolved");
      const undo = justResolved.has(thread.id) && !blocked;
      element.innerHTML = `${header}<div class="pr-thread-footer">
        <span class="pr-muted"${undo ? ` data-thread-outcome` : ""}>${undo ? "Resolved on GitHub just now." : "Conversation resolved."}</span>
        <span class="pr-thread-actions"><button type="button" class="gh-button gh-button-quiet" data-thread-show aria-label="Show resolved conversation on ${escapeHtmlAttribute(where)}">Show</button>
        <button type="button" class="gh-button pr-resolve" data-thread-resolve="false" aria-label="${undo ? "Undo: unresolve" : "Unresolve"} conversation on ${escapeHtmlAttribute(where)} (applies now)"${resolveAttributes}>${undo ? "Undo" : resolveLabel(false, !blocked)}</button></span></div>`;
    } else {
      element.innerHTML = `${header}
        ${thread.comments.map(comment => commentHtml(comment.author, comment.createdAt, comment.bodyHtml)).join("")}
        ${replies.map(comment => pendingReplyHtml(comment, where, blocked)).join("")}
        <div class="pr-thread-footer">
          <div class="pr-thread-reply" data-thread-reply></div>
          <span class="pr-thread-actions">
            ${isResolved && replies.length === 0 && !openReplies.has(thread.id) ? `<button type="button" class="gh-button gh-button-quiet" data-thread-hide aria-label="Hide resolved conversation on ${escapeHtmlAttribute(where)}">Hide</button>` : ""}
            <button type="button" class="gh-button pr-resolve" data-thread-resolve="${isResolved ? "false" : "true"}" aria-label="${isResolved ? "Unresolve" : "Resolve"} conversation on ${escapeHtmlAttribute(where)} (applies now)"${resolveAttributes}>${resolveLabel(!isResolved, !blocked)}</button>
          </span>
        </div>`;
      const replySlot = element.querySelector<HTMLElement>("[data-thread-reply]")!;
      if (openReplies.has(thread.id) && detail.summary.state === "OPEN") {
        const reply = replyComposer(thread);
        reply.setBlocked(blocked);
        replySlot.append(reply.element);
        element.querySelector(".pr-thread-footer")!.classList.add("is-replying");
      } else {
        replySlot.innerHTML = `<button type="button" class="pr-thread-reply-placeholder" data-thread-reply-open aria-label="Reply to the thread on ${escapeHtmlAttribute(where)}…"${detail.summary.state === "OPEN" ? "" : " disabled"}>Reply…</button>`;
        replySlot.querySelector("[data-thread-reply-open]")!.addEventListener("click", () => {
          openReplies.add(thread.id);
          focusOnCreate.add(thread.id);
          refreshAnnotations();
        });
      }
    }
    // A pending reply is edited or discarded in place, as a pending line
    // comment is.
    for (const reply of replies) {
      const slot = element.querySelector<HTMLElement>(`[data-pending-id="${CSS.escape(reply.id)}"]`);
      if (!slot) continue;
      if (openEdits.has(reply.id) && detail.summary.state === "OPEN") {
        const box = editComposer(reply);
        box.setBlocked(blocked);
        slot.querySelector<HTMLElement>("[data-pending-edit-slot]")?.append(box.element);
      }
      slot.querySelector("[data-pending-edit]")?.addEventListener("click", () => {
        openEdits.add(reply.id);
        focusOnCreate.add(reply.id);
        refreshAnnotations();
      });
      slot.querySelector("[data-pending-discard]")?.addEventListener("click", async () => {
        if (!(await confirmDiscardPendingComment(`your reply on ${where}`, draftTarget)) || !active()) return;
        await write(() => githubApi.deletePendingComment(draftTarget, reply.id)).then(
          applied => { if (applied) focusLater(`[data-thread-id="${CSS.escape(thread.id)}"] [data-thread-reply-open]`); },
          error => { if (active()) alertError(error); });
      });
    }
    element.querySelector("[data-thread-show]")?.addEventListener("click", () => {
      expandedResolved.add(thread.id);
      refreshAnnotations();
      focusLater(`[data-thread-id="${CSS.escape(thread.id)}"] [data-thread-hide]`);
    });
    element.querySelector("[data-thread-hide]")?.addEventListener("click", () => {
      expandedResolved.delete(thread.id);
      refreshAnnotations();
      focusLater(`[data-thread-id="${CSS.escape(thread.id)}"] [data-thread-show]`);
    });
    element.querySelector<HTMLButtonElement>("[data-thread-resolve]")?.addEventListener("click", event => {
      if (!active()) return;
      const resolved = (event.currentTarget as HTMLButtonElement).dataset.threadResolve === "true";
      if (resolved) {
        expandedResolved.delete(thread.id);
        // An empty reply box goes with it; reply text keeps the thread open.
        if (openReplies.has(thread.id) && (replyBoxes.get(thread.id)?.value() ?? "").trim() === "") {
          openReplies.delete(thread.id);
          replyBoxes.delete(thread.id);
          prDrafts.clear(draftTarget, { kind: "reply", threadId: thread.id });
        }
      }
      const focusResolve = () => focusLater(`[data-thread-id="${CSS.escape(thread.id)}"] [data-thread-resolve]`);
      forgetJustResolved(thread.id);
      if (resolved) {
        justResolved.set(thread.id, setTimeout(() => {
          justResolved.delete(thread.id);
          if (!host.isConnected) return;
          const focused = document.activeElement?.closest?.(`[data-thread-id="${CSS.escape(thread.id)}"] [data-thread-resolve]`);
          refreshAnnotations();
          if (focused) focusResolve();
        }, UNDO_RESOLVE_MS));
      }
      resolving.set(thread.id, resolved);
      refreshAnnotations();
      focusResolve();
      void write(() => githubApi.resolve(draftTarget, thread.id, resolved))
        .then(() => { resolving.delete(thread.id); }, error => {
          resolving.delete(thread.id);
          forgetJustResolved(thread.id);
          refreshAnnotations();
          if (!active()) return;
          focusResolve();
          alertError(error);
        });
    });
    return element;
  }

  function renderPending(comment: PendingComment): HTMLElement {
    const element = document.createElement("div");
    element.className = "pr-thread is-pending";
    element.dataset.pendingId = comment.id;
    element.tabIndex = -1;
    element.setAttribute("role", "group");
    const where = anchorLabel(comment);
    element.setAttribute("aria-label", `Your pending comment on ${where}`);
    const blocked = blockedReason();
    const editing = openEdits.has(comment.id) && detail.summary.state === "OPEN";
    // One compact card: the line, the Pending badge and Edit / Discard on
    // its header row, then the comment. That nobody else sees it yet is the
    // badge's description (the desktop review bar says it once for the
    // whole review), not a line in every card.
    const noteId = `pr-pending-note-${comment.id}`;
    element.setAttribute("aria-describedby", noteId);
    element.innerHTML = `<div class="pr-thread-header pr-pending-header"><span class="pr-pending-where">Line ${comment.line} (${comment.side === "LEFT" ? "old" : "new"})</span><span class="gh-pill gh-pill-attention" title="${PENDING_NOTE}">Pending</span><span class="sr-only" id="${escapeHtmlAttribute(noteId)}">${PENDING_NOTE}</span>
      ${editing ? "" : `<span class="pr-thread-actions">
          <button type="button" class="gh-button gh-button-quiet" data-pending-edit aria-label="Edit pending comment on ${escapeHtmlAttribute(where)}"${detail.summary.state === "OPEN" ? "" : " disabled"}>Edit</button>
          <button type="button" class="gh-button gh-button-quiet" data-pending-discard aria-label="Discard pending comment on ${escapeHtmlAttribute(where)}"${blocked ? ` disabled title="${escapeHtmlAttribute(blocked)}"` : ""}>Discard</button>
        </span>`}</div>
      ${editing ? `<div class="pr-pending-edit" data-pending-edit-slot></div>` : commentHtml(detail.viewer, comment.createdAt, comment.bodyHtml, false)}`;
    if (editing) {
      const box = editComposer(comment);
      box.setBlocked(blocked);
      element.querySelector<HTMLElement>("[data-pending-edit-slot]")!.append(box.element);
    }
    element.querySelector("[data-pending-edit]")?.addEventListener("click", () => {
      openEdits.add(comment.id);
      focusOnCreate.add(comment.id);
      refreshAnnotations();
    });
    element.querySelector("[data-pending-discard]")?.addEventListener("click", async () => {
      if (!(await confirmDiscardPendingComment(where, draftTarget)) || !active()) return;
      await write(() => githubApi.deletePendingComment(draftTarget, comment.id)).then(applied => {
        if (!applied) return;
        if (!handles.get(comment.path)?.focusLine({ side: fromSide(comment.side), lineNumber: comment.line })) focusBar();
      }, error => { if (active()) alertError(error); });
    });
    return element;
  }

  // Edits one of the viewer's pending comments in place; the text is a
  // draft like any other, and Cancel or Escape with changes asks first.
  function editComposer(comment: PendingComment): Composer {
    let box = editBoxes.get(comment.id);
    if (box) return box;
    const location = { kind: "edit" as const, commentId: comment.id };
    const close = () => {
      openEdits.delete(comment.id);
      editBoxes.delete(comment.id);
      refreshAnnotations();
      focusLater(`[data-pending-id="${CSS.escape(comment.id)}"] [data-pending-edit]`);
    };
    box = createComposer({
      placeholder: "Edit your pending comment…",
      label: `Edit your pending comment on ${anchorLabel(comment)}`,
      draftName: `your edit of the comment on ${anchorLabel(comment)}`,
      submitLabel: "Save",
      shortcutAction: "saves",
      note: "Still pending: nobody sees it until you finish your review.",
      draft: { target: draftTarget, location },
      sentAgainst: () => detail,
      initialText: comment.body,
      blockedReason: blockedReason(),
      autofocus: focusOnCreate.delete(comment.id),
      rows: 3,
      onCancel: close,
      send: async body => {
        const before = detail;
        const result = await githubApi.editPendingComment(draftTarget, comment.id, body);
        return async () => {
          const own = editBoxes.get(comment.id) === box && box?.value() === "";
          if (own) {
            openEdits.delete(comment.id);
            editBoxes.delete(comment.id);
            if (active()) refreshAnnotations();
          }
          const next = await applyReviewWrite(repositoryId, before, result);
          if (!next || "written" in next || !own || openEdits.has(comment.id)) return;
          focusLater(`[data-pending-id="${CSS.escape(comment.id)}"] [data-pending-edit]`);
        };
      },
    });
    editBoxes.set(comment.id, box);
    return box;
  }

  // "New comment on line [picker]": the picker lists the file's diff lines,
  // so a comment can be placed (or moved) without aiming at a line number.
  function lineHeading(file: PullRequestFile, position: ComposerTarget): HTMLElement {
    const heading = document.createElement("label");
    heading.className = "pr-composer-line";
    heading.append("New comment on ");
    const select = document.createElement("select");
    select.dataset.composerLine = "";
    select.setAttribute("aria-label", "Line to comment on");
    fillLinePicker(select, file.path, position);
    select.addEventListener("change", () => {
      if (!select.isConnected || !active()) return;
      const [side, line] = select.value.split(":");
      const next: ComposerTarget = { path: file.path, side: side as DiffSide, line: Number(line) };
      const key = composerKey(position);
      const nextKey = composerKey(next);
      // That line already has a composer: go there, this one stays put.
      if (composers.has(nextKey)) {
        select.value = `${position.side}:${position.line}`;
        composerBoxes.get(nextKey)?.box.focus();
        return;
      }
      // The text moves with the composer.
      const text = composerBoxes.get(key)?.box.value() ?? "";
      prDrafts.clear(draftTarget, lineDraftLocation(position, detail.summary));
      prDrafts.set(draftTarget, lineDraftLocation(next, detail.summary), text);
      composers.delete(key);
      composerBoxes.delete(key);
      composers.set(nextKey, next);
      composerFocus = { key: nextKey, kind: "line" };
      refreshAnnotations();
    });
    heading.append(select);
    return heading;
  }

  // The file's diff lines, once its diff can give them: a composer restored
  // from a draft renders with the diff, before its handle is there, and is
  // filled again when it is (renderSlot).
  function fillLinePicker(select: HTMLSelectElement, path: string, position: ComposerTarget) {
    select.replaceChildren();
    const seen = new Set<string>();
    for (const line of handles.get(path)?.lines() ?? []) {
      const value = `${toSide(line.side)}:${line.lineNumber}`;
      if (seen.has(value)) continue;
      seen.add(value);
      const option = document.createElement("option");
      option.value = value;
      option.textContent = lineOptionText(line, line.text);
      select.append(option);
    }
    const current = `${position.side}:${position.line}`;
    if (!seen.has(current)) {
      const option = document.createElement("option");
      option.value = current;
      option.textContent = lineOptionText({ side: fromSide(position.side), lineNumber: position.line }, "");
      select.prepend(option);
    }
    select.value = current;
  }

  function closeComposer(key: string) {
    composers.delete(key);
    composerBoxes.delete(key);
    composerOpeners.delete(key);
    unrenderedText.delete(key);
    refreshAnnotations();
  }

  // A composer closed meanwhile (Finish review took its text) has no card.
  function renderInlineComposer(file: PullRequestFile, key: string): HTMLElement | undefined {
    const position = composers.get(key);
    if (!position) return undefined;
    const kept = composerBoxes.get(key);
    if (kept) {
      kept.box.setBlocked(blockedReason());
      kept.box.refresh();
      return kept.wrapper;
    }
    const wrapper = document.createElement("div");
    wrapper.className = "pr-inline-composer";
    const focus = composerFocus?.key === key ? composerFocus.kind : null;
    if (focus) composerFocus = null;
    const revision = detail.summary;
    const box = createComposer({
      heading: lineHeading(file, position),
      shortcutAction: "adds to review",
      placeholder: inlineComposerPrompt(position, detail.viewer),
      draftName: `your comment on ${anchorLabel({ path: file.path, line: position.line, side: position.side })}`,
      submitLabel: "Add to review",
      // Read live: a review submitted or a comment added elsewhere changes it.
      note: () => {
        const count = pendingComments().length;
        return count === 0 ? "Starts your review. Nothing is published until you finish it." : `Your review has ${plural(count, "pending comment", "pending comments")}.`;
      },
      draft: { target: draftTarget, location: lineDraftLocation(position, revision) },
      sentAgainst: () => detail,
      blockedReason: blockedReason(),
      autofocus: focus === "text",
      onCancel: () => {
        const opener = composerOpeners.get(key);
        closeComposer(key);
        if (opener?.isConnected && opener.checkVisibility()) opener.focus({ preventScroll: true });
        else handles.get(position.path)?.focusLine({ side: fromSide(position.side), lineNumber: position.line });
      },
      // The draft goes the moment GitHub has the comment (sendThenClearDraft),
      // before the page updates: a reload can't bring it back as unsent.
      send: async body => {
        const before = detail;
        checkLineRevision(revision);
        const result = await githubApi.createThread(draftTarget, { headOid: revision.headRefOid, baseOid: revision.baseRefOid, path: file.path, line: position.line, side: position.side, body, ...(options.fromCheckout ? { fromCheckout: true } : {}) });
        return async () => {
          const own = composerBoxes.get(key)?.box === box && box.value() === "";
          if (own && active()) closeComposer(key);
          const next = await applyReviewWrite(repositoryId, before, result);
          if (!next || "written" in next || !own || composers.has(key) || !sameDiff(revision, next.summary)) return;
          // Focus the comment just added (the newest pending one on that line).
          const added = next.pendingReview?.comments.filter(comment => comment.path === file.path && comment.line === position.line && comment.side === position.side && !comment.threadId).at(-1);
          if (added) focusLater(`[data-pending-id="${CSS.escape(added.id)}"]`);
        };
      },
    });
    wrapper.append(box.element);
    composerBoxes.set(key, { wrapper, box });
    if (focus === "line") queueMicrotask(() => wrapper.querySelector<HTMLSelectElement>("[data-composer-line]")?.focus());
    return wrapper;
  }

  // Opens a composer on a line. Composers holding text elsewhere stay open
  // as drafts (Finish review lists them); empty ones give way.
  function startComment(next: ComposerTarget, focus: "text" | "line" = "text", opener: HTMLElement | null = null) {
    if (detail.summary.state !== "OPEN") return;
    const key = composerKey(next);
    // Cancel gives focus back to what opened it: Comment on a line, else
    // the line's number (a click or tap on the number or its row).
    composerOpeners.set(key, opener);
    if (composers.has(key)) {
      const kept = composerBoxes.get(key);
      if (focus === "line") kept?.wrapper.querySelector<HTMLElement>("[data-composer-line]")?.focus();
      else kept?.box.focus();
      return;
    }
    for (const [other, position] of composers) {
      const location = lineDraftLocation(position, detail.summary);
      if ((composerBoxes.get(other)?.box.value() ?? prDrafts.text(draftTarget, location)).trim() !== "") continue;
      composers.delete(other);
      composerBoxes.delete(other);
      prDrafts.clear(draftTarget, location);
    }
    composers.set(key, next);
    composerFocus = { key, kind: focus };
    refreshAnnotations();
    renderHint();
    keepComposerInView(key);
  }

  // A rotation or a resized window keeps the composer being written in view
  // and its actions above the touch tab bar.
  let resizeFrame = 0;
  const onResize = () => {
    if (!host.isConnected) { stopListening(); return; }
    cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(() => {
      if (options.only === undefined) observeFiles();
      for (const [key, { wrapper }] of composerBoxes) if (wrapper.contains(document.activeElement)) keepComposerInView(key, 20);
    });
  };

  // The line being commented on stays visible above the composer (about two
  // lines of room under the pinned header and review bar), and the
  // composer's actions stay clear of the touch tab bar; when both can't fit,
  // the line wins.
  function keepComposerInView(key: string, frames = 10) {
    requestAnimationFrame(() => {
      const wrapper = composerBoxes.get(key)?.wrapper;
      if (!wrapper?.isConnected) {
        if (frames > 0) keepComposerInView(key, frames - 1);
        return;
      }
      const root = previewScrollRoot();
      const viewport = root === document.scrollingElement
        ? { top: 0, bottom: window.innerHeight }
        : root.getBoundingClientRect();
      const lineRoom = 48;
      const top = viewport.top + pinnedHeight(true) + lineRoom;
      const bottom = Math.min(viewport.bottom, window.innerHeight) - tabBarBottomInset() - 8;
      const rect = wrapper.getBoundingClientRect();
      let delta = rect.bottom > bottom ? rect.bottom - bottom : 0;
      if (rect.top - delta < top) delta = rect.top - top;
      if (Math.abs(delta) >= 1) root.scrollTop += delta;
    });
  }

  // Annotations are rebuilt on every refresh; give focus back to the same
  // control (by selector) once the new ones are in place.
  function focusLater(selector: string, frames = 10) {
    requestAnimationFrame(() => {
      if (!active()) return;
      const element = host.querySelector<HTMLElement>(selector);
      if (element) element.focus();
      else if (frames > 0) focusLater(selector, frames - 1);
    });
  }

  // Annotations (and Pierre's line numbers) are rebuilt on every refresh,
  // which a background re-read of the pull request can trigger at any time:
  // whatever had focus gets it back afterwards.
  function captureFocus(): () => void {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !host.contains(active)) return () => undefined;
    let restore: () => boolean;
    if (active instanceof HTMLTextAreaElement || active instanceof HTMLSelectElement) {
      // A kept composer: the same element moves into the new annotation.
      const selection = active instanceof HTMLTextAreaElement ? [active.selectionStart, active.selectionEnd] as const : null;
      restore = () => {
        if (!active.isConnected) return false;
        active.focus({ preventScroll: true });
        if (selection && active instanceof HTMLTextAreaElement) active.setSelectionRange(selection[0], selection[1]);
        return true;
      };
    } else if (active.tagName === "DIFFS-CONTAINER") {
      const path = active.closest<HTMLElement>("[data-file-path]")?.dataset.filePath ?? "";
      const line = handles.get(path)?.focusedLine() ?? null;
      restore = () => line !== null && Boolean(handles.get(path)?.focusLine(line));
    } else {
      // A thread or pending card, or a button in one, found again by its keys.
      const card = active.closest<HTMLElement>("[data-thread-id], [data-pending-id]");
      if (!card) return () => undefined;
      const cardSelector = card.dataset.threadId ? `[data-thread-id="${CSS.escape(card.dataset.threadId)}"]` : `[data-pending-id="${CSS.escape(card.dataset.pendingId!)}"]`;
      const control = active === card ? null : Object.keys(active.dataset)[0];
      const selector = control ? `${cardSelector} [data-${control.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}]` : cardSelector;
      restore = () => {
        const element = host.querySelector<HTMLElement>(selector);
        element?.focus({ preventScroll: true });
        return Boolean(element);
      };
    }
    return () => {
      if (document.activeElement === active && active.isConnected) return;
      if (!restore()) requestAnimationFrame(() => { if (!host.contains(document.activeElement)) restore(); });
    };
  }

  function refreshAnnotations() {
    const restoreFocus = captureFocus();
    for (const [path, handle] of handles) refreshFileAnnotations(path, handle);
    restoreFocus();
  }
  function refreshFileAnnotations(path: string, handle: DiffReviewHandle<AnnotationData>) {
    const { annotations, changed } = annotationsFor(slots.get(path)!.file);
    if (!changed) return;
    handle.setAnnotations(annotations);
    if (![...composers.values()].some(position => position.path === path)) handle.clearSelection();
  }

  // A rebuild drops the boxes, so the one holding focus is marked to take it
  // again when it is created (possibly later, as its file renders). Focus
  // moving anywhere else first cancels that.
  function keepFocusAcrossRebuild() {
    const active = document.activeElement;
    if (!(active instanceof HTMLTextAreaElement || active instanceof HTMLSelectElement) || !host.contains(active)) return;
    const marked: Array<() => void> = [];
    for (const [id, box] of replyBoxes) if (box.element.contains(active)) { focusOnCreate.add(id); marked.push(() => focusOnCreate.delete(id)); }
    for (const [id, box] of editBoxes) if (box.element.contains(active)) { focusOnCreate.add(id); marked.push(() => focusOnCreate.delete(id)); }
    for (const [key, { wrapper }] of composerBoxes) {
      if (!wrapper.contains(active)) continue;
      const mark = { key, kind: active instanceof HTMLSelectElement ? "line" as const : "text" as const };
      composerFocus = mark;
      marked.push(() => { if (composerFocus === mark) composerFocus = null; });
    }
    if (marked.length === 0) return;
    document.addEventListener("focusin", () => { for (const unmark of marked) unmark(); }, { once: true });
  }

  // Builds every file's section (header and a placeholder of about its
  // diff's height); the diffs render as they near the viewport (lazily,
  // through the observer), a large one only on Load diff, and the file
  // view's one file at once.
  function renderFiles() {
    generation += 1;
    for (const slot of slots.values()) slot.resolve();
    observer?.disconnect();
    observer = null;
    handles.clear();
    annotationCache.clear();
    keepFocusAcrossRebuild();
    for (const [key, { box }] of composerBoxes) unrenderedText.set(key, box.value());
    for (const [threadId, box] of replyBoxes) unrenderedText.set(threadId, box.value());
    composerBoxes.clear();
    replyBoxes.clear();
    editBoxes.clear();
    slots = new Map();
    queue.length = 0;
    draining = false;
    renderedRows = 0;
    filesElement.innerHTML = "";
    filesElement.setAttribute("aria-busy", "false");
    placeLayoutControl(null);
    const marks = reviewMarksByPath(detail);
    const split = effectiveStyle() === "split";
    for (const [index, file] of orderedFiles().entries()) {
      const section = document.createElement("section");
      section.className = "pr-file";
      section.dataset.filePath = file.path;
      const bodyId = `pr-file-body-${detail.summary.number}-${index}`;
      const shape = diffShape(file, split);
      // The header is one row: the toggle (path, then its facts: New, the
      // counts, the marks), then the icon buttons. Short of room, the folder
      // gives way first (filePathHtml), then the facts, whole, New first and
      // the marks last (styles.css, .pr-file-facts-row, written in reverse),
      // and the file's name last of all.
      section.innerHTML = `<div class="pr-file-header" data-file-header="${escapeHtmlAttribute(file.path)}">
          <button type="button" class="pr-file-toggle" data-file-toggle aria-expanded="true" aria-controls="${bodyId}">
            <span class="pr-file-chevron" aria-hidden="true"></span>
            <span class="pr-file-path">${filePathHtml(file.path)}</span>
            <span class="pr-file-facts-row">
              <span class="pr-file-badges" data-file-badges>${reviewMarkBadges(marks.get(file.path))}</span>
              <span class="pr-file-counts"><span class="gh-add">+${file.additions}</span> <span class="gh-del">−${file.deletions}</span></span>
              ${file.status === "added" ? `<span class="gh-pill">New</span>` : ""}
            </span>
          </button>
          <span class="pr-file-actions">
            ${options.onViewFile ? `<button type="button" class="pr-file-action" data-file-view aria-label="View ${escapeHtmlAttribute(file.path)} at the pull request's head" title="View file: Rendered, Source or Diff">${VIEW_FILE_ICON}<span class="pr-file-action-label" aria-hidden="true">View</span></button>` : ""}
            ${detail.summary.state === "OPEN" ? `<button type="button" class="pr-file-action" data-file-comment aria-label="Comment on a line in ${escapeHtmlAttribute(file.path)}" title="Comment on a line…">${COMMENT_PLUS_ICON}<span class="pr-file-action-label" aria-hidden="true">Comment</span></button>` : ""}
          </span>
        </div>
        <div class="pr-file-body" id="${bodyId}"><div class="uatu-diff-host pr-file-diff"><div class="pr-file-placeholder" style="height: ${placeholderHeight(shape)}px"></div></div></div>`;
      // Off screen, a file is skipped by style and layout (styles.css:
      // content-visibility), at about its height until it has shown.
      // A file waiting for Load diff is sized as its card, not its diff.
      const waits = options.only === undefined && waitsForLoad(file) && !loadedLarge.has(file.path);
      section.style.setProperty("contain-intrinsic-block-size", `auto ${FILE_HEADER_PX + intrinsicBodyHeight(shape, waits)}px`);
      filesElement.append(section);
      if (index === 0) placeLayoutControl(section);
      section.querySelector("[data-file-toggle]")!.addEventListener("click", () => setFileOpen(section, section.classList.contains("is-collapsed")));
      section.querySelector("[data-file-comment]")?.addEventListener("click", event => void commentOnFile(file.path, event.currentTarget as HTMLElement));
      section.querySelector("[data-file-view]")?.addEventListener("click", () => options.onViewFile?.(file.path));
      if (index === 0) syncBarHeight();
      let resolve!: () => void;
      const done = new Promise<void>(settle => { resolve = settle; });
      const slot: FileSlot = { file, section, diffHost: section.querySelector<HTMLElement>(".pr-file-diff")!, state: "waiting", priority: false, done, resolve };
      slots.set(file.path, slot);
      if (waits) showLoadDiff(slot, shape.rows);
      // Until it renders, ⌘F counts the diff's lines (from GitHub's patch,
      // or from both sides once Pierre has loaded to diff them, as the
      // render will), and moving to a match in it renders it. The text is
      // made on find's first read.
      const standIn = (make: () => string) => {
        let text: string | null = null;
        setFindStandIn(slot.diffHost, { text: () => (text ??= make()), reveal: locate => revealFindMatch(file.path, locate) });
      };
      const { patch, oldContents, newContents } = file;
      if (patch) standIn(() => diffFindText(patch, split));
      else if (oldContents !== undefined && newContents !== undefined) {
        void loadSidesFindText().then(sidesText => {
          // Rendered meanwhile, or the files rebuilt: nothing to stand in for.
          if (slots.get(file.path) === slot && slot.state !== "done") standIn(() => sidesText(oldContents, newContents, split));
        });
      }
    }
    if (options.only !== undefined) {
      for (const slot of slots.values()) want(slot, true);
      return;
    }
    observeFiles();
  }

  // A large diff waits for Load diff (GitHub's "Large diffs are not rendered
  // by default"); revealing a thread or pending comment in it loads it too.
  function showLoadDiff(slot: FileSlot, rows: number) {
    slot.state = "large";
    slot.diffHost.innerHTML = `<div class="pr-file-load"><p>Large diff: ${rows.toLocaleString("en-US")} lines aren't shown until you load them.</p><button type="button" class="gh-button" data-file-load aria-label="Load diff of ${escapeHtmlAttribute(slot.file.path)}">Load diff</button></div>`;
    const button = slot.diffHost.querySelector<HTMLElement>("[data-file-load]")!;
    button.addEventListener("click", () => {
      const mine = generation;
      void ensureRendered(slot.file.path).then(() => {
        // Focus went with the button the diff replaced: the file's header
        // takes it. Focus the reader moved elsewhere meanwhile stays there.
        const active = document.activeElement;
        const lost = active === null || active === document.body || active === button;
        if (mine === generation && lost) slot.section.querySelector<HTMLElement>("[data-file-toggle]")?.focus({ preventScroll: true });
      });
    });
  }

  // The observer renders a file's diff once it comes within a screen of the
  // viewport; leaving that again before its turn takes it out of the queue.
  // Its root is the preview's scroller, read again when it may have changed
  // (a resize crossing the stacked layout's breakpoint).
  function observeFiles() {
    const root = previewScrollRoot();
    const observed = root === document.scrollingElement ? null : root;
    if (observer && observed === observerRoot) return;
    observer?.disconnect();
    observerRoot = observed;
    observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const slot = slots.get((entry.target as HTMLElement).dataset.filePath ?? "");
        if (!slot) continue;
        if (entry.isIntersecting) want(slot);
        else if (slot.state === "queued" && !slot.priority) {
          queue.splice(queue.indexOf(slot), 1);
          slot.state = "waiting";
        }
      }
    }, { root: observed, rootMargin: "100% 0px" });
    for (const slot of slots.values()) if (slot.state === "waiting" || slot.state === "queued") observer.observe(slot.section);
  }

  // Queues a file's diff; `priority` (revealed, loaded, commented on, the
  // file view's one file) goes first and stays queued off screen.
  function want(slot: FileSlot, priority = false) {
    if (slot.state === "queued" && priority && !slot.priority) queue.splice(queue.indexOf(slot), 1);
    else if (slot.state !== "waiting" && !(slot.state === "large" && priority)) return;
    if (slot.state === "large") {
      loadedLarge.add(slot.file.path);
      // Loaded, it reserves its diff's height off screen, not its card's:
      // what lies past it (and a find match in it) is then about where it
      // will be once it shows.
      slot.section.style.setProperty("contain-intrinsic-block-size", `auto ${FILE_HEADER_PX + placeholderHeight(diffShape(slot.file, effectiveStyle() === "split"))}px`);
    }
    slot.state = "queued";
    slot.priority = priority;
    if (priority) queue.unshift(slot);
    else queue.push(slot);
    void drain();
  }

  // Renders the queued diffs one per task, so input and painting go on
  // between them; then, in the background, the next waiting ones in list
  // order while the rendered rows stay within BACKGROUND_ROWS.
  // While diffs render, the list says it is busy.
  async function drain() {
    if (draining) return;
    draining = true;
    filesElement.setAttribute("aria-busy", "true");
    const mine = generation;
    while (mine === generation) {
      const slot = queue.shift() ?? nextInBackground();
      if (!slot) break;
      await renderSlot(slot, mine);
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    if (mine !== generation) return;
    draining = false;
    filesElement.setAttribute("aria-busy", "false");
  }
  function nextInBackground(): FileSlot | undefined {
    for (const slot of slots.values()) {
      if (slot.state !== "waiting") continue;
      return renderedRows + diffShape(slot.file, false).rows <= BACKGROUND_ROWS ? slot : undefined;
    }
    return undefined;
  }

  async function renderSlot(slot: FileSlot, mine: number) {
    slot.state = "rendering";
    observer?.unobserve(slot.section);
    const { file } = slot;
    renderedRows += diffShape(file, false).rows;
    // The render may wait (a grammar loading) while the files are rebuilt
    // (Unified/Split): one begun for an earlier build then stops, and never
    // renders a card, which would take a kept composer or reply box out of
    // the page and into its detached diff.
    const current = () => mine === generation && slots.get(file.path) === slot;
    const handle = await renderReviewDiff<AnnotationData>(slot.diffHost, {
      path: file.path,
      oldContents: file.oldContents,
      newContents: file.newContents,
      patch: file.patch,
      languageHint: languageFor(file.path),
    }, {
      diffStyle: effectiveStyle(),
      // Touch screens are too narrow for side-scrolling code beside a
      // comment box: always wrap there.
      wrap: appState.wrap || touchMode(),
      plainText: rendersPlain(file),
      review: {
        // What they show as the render draws: a comment added or a draft
        // taken while it waited counts.
        annotations: () => annotationsFor(file).annotations,
        renderAnnotation: annotation => (current() ? renderAnnotation(file, annotation) : undefined),
        current,
        onStartComment: position => {
          if (current()) startComment({ path: file.path, side: toSide(position.side), line: position.lineNumber });
        },
        rowTap: touchMode,
      },
    });
    if (!current()) return;
    if (handle) {
      handles.set(file.path, handle);
      // The annotations may have changed since Pierre drew them, before
      // this file had a handle (refreshAnnotations skipped it): catch up.
      const restoreFocus = captureFocus();
      refreshFileAnnotations(file.path, handle);
      restoreFocus();
      // Its composers' line pickers were built before it could list lines.
      for (const [key, position] of composers) {
        const select = position.path === file.path ? composerBoxes.get(key)?.wrapper.querySelector<HTMLSelectElement>("[data-composer-line]") : null;
        if (select) fillLinePicker(select, file.path, position);
      }
    }
    slot.state = "done";
    // Find reads the rendered lines now (the attribute change re-runs it).
    setFindStandIn(slot.diffHost, null);
    slot.resolve();
  }

  // A file's diff, rendered now if it isn't (Load diff included); resolves
  // once it is, or once the files are rebuilt.
  function ensureRendered(path: string): Promise<void> {
    const slot = slots.get(path);
    if (!slot) return Promise.resolve();
    want(slot, true);
    return slot.done;
  }

  // Scrolls the preview (vertically only: scrollIntoView would also scroll a
  // Split column sideways) so `element` (or a find match) sits near the
  // middle.
  function scrollToElement(element: HTMLElement | Range, block: "start" | "center") {
    previewScrollRoot().scrollTop += scrollDelta(element, block);
  }
  // How far the preview must scroll for `element` to sit where
  // scrollToElement puts it.
  function scrollDelta(element: HTMLElement | Range, block: "start" | "center"): number {
    const root = previewScrollRoot();
    const rootTop = root === document.scrollingElement ? 0 : root.getBoundingClientRect().top;
    const rect = element.getBoundingClientRect();
    // Never under the pinned header and review bar (pinned only while a
    // review is active), even for a card taller than half the screen.
    const pinned = pinnedHeight(element instanceof Range || !element.classList.contains("pr-file")) + 12;
    const offset = block === "center" ? Math.max(pinned, (Math.min(window.innerHeight, root.clientHeight) - rect.height) / 2) : pinned;
    return rect.top - rootTop - offset;
  }

  // A revealed thread, pending comment or file stays where reveal put it
  // while the page settles around it: its file's diff rendering, the diffs
  // near it rendering in (above it too), its card attaching late, the
  // preview restoring a scroll position of its own. Every size change of the
  // files, and every scroll that moved it, puts it back, and the card is
  // focused the moment it exists. The reader taking over (a wheel, touch,
  // pointer or key) ends that; so does the next reveal, and the page
  // settling: the target reached (the card, while one may still come), no
  // diff left to render, and HOLD_QUIET_FRAMES frames without a change.
  // A ⌘F match in a diff not rendered yet is held the same way, with the
  // match as its card. Returns the stop.
  let stopHolding: (() => void) | null = null;
  function holdRevealed(find: () => { element: HTMLElement | Range; card: boolean } | null, onCard: (card: HTMLElement) => void, cardMayCome: () => boolean): () => void {
    stopHolding?.();
    let focused = false;
    let foundCard: boolean | null = null;
    let quiet = 0;
    let frame = 0;
    const watchSettling = () => {
      quiet = 0;
      cancelAnimationFrame(frame);
      const tick = () => {
        // The card came without a resize or scroll to say so (a find
        // match's range, once find has re-run over the rendered diff).
        if (foundCard === false && find()?.card) { align(); return; }
        const reached = foundCard === true || (foundCard === false && !cardMayCome());
        quiet = reached && !draining && queue.length === 0 ? quiet + 1 : 0;
        if (quiet >= HOLD_QUIET_FRAMES) stop();
        else frame = requestAnimationFrame(tick);
      };
      frame = requestAnimationFrame(tick);
    };
    const align = () => {
      if (!host.isConnected) { stop(); return; }
      // Hidden (the other tab, or touch's Preview tab not yet in front): it
      // lines up once it shows, which resizes it.
      if (host.getClientRects().length === 0) return;
      const found = find();
      if (!found) return;
      scrollToElement(found.element, found.card ? "center" : "start");
      // A find match also sideways, within its code column (Wrap off).
      if (found.card && found.element instanceof Range) revealRangeInColumn(found.element);
      if (found.card && !focused) {
        focused = true;
        if (found.element instanceof HTMLElement) onCard(found.element);
      }
      foundCard = found.card;
      watchSettling();
    };
    const resizes = new ResizeObserver(align);
    resizes.observe(filesElement);
    resizes.observe(host);
    const takenOver = () => stop();
    const userEvents = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    for (const type of userEvents) window.addEventListener(type, takenOver, { capture: true, passive: true });
    const scrollTarget = previewScrollEventTarget();
    // Not the reader's (their scrolls begin with an input event): put back.
    const onScroll = () => {
      const found = find();
      if (found && host.getClientRects().length > 0 && Math.abs(scrollDelta(found.element, found.card ? "center" : "start")) > 4) align();
    };
    scrollTarget.addEventListener("scroll", onScroll, { passive: true });
    function stop() {
      cancelAnimationFrame(frame);
      resizes.disconnect();
      for (const type of userEvents) window.removeEventListener(type, takenOver, { capture: true });
      scrollTarget.removeEventListener("scroll", onScroll);
      if (stopHolding === stop) stopHolding = null;
    }
    stopHolding = stop;
    align();
    return stop;
  }

  // A ⌘F match in a file whose diff isn't rendered yet (find counts it from
  // the file's stand-in): the diff renders now (loaded, if it is large), the
  // file comes into view, then the match, once find has re-run over the
  // rendered lines and `locate` has its range. Focus stays in the find bar.
  function revealFindMatch(path: string, locate: () => Range | null): () => void {
    const findSection = () => filesElement.querySelector<HTMLElement>(`[data-file-path="${CSS.escape(path)}"]`);
    void ensureRendered(path);
    return holdRevealed(() => {
      const section = findSection();
      if (!section) return null;
      // While the file is off screen its content is skipped (styles.css:
      // content-visibility) and sized by estimate, so a range in it can sit
      // past the file's own box: the file comes into view first, and the
      // match once the file is laid out around it.
      const range = locate();
      const box = section.getBoundingClientRect();
      const rect = range?.startContainer.isConnected ? range.getBoundingClientRect() : null;
      return rect && rect.top >= box.top && rect.bottom <= box.bottom ? { element: range!, card: true } : { element: section, card: false };
    }, () => {}, () => slots.get(path)?.state !== "done");
  }

  // Text Finish review added to the review ("Add it to the review") is no
  // longer a draft: its saved copy is gone and GitHub holds it, so its
  // composer closes.
  function dropTakenComposers() {
    for (const [key, position] of composers) {
      const location = lineDraftLocation(position, detail.summary);
      const text = composerBoxes.get(key)?.box.value() ?? unrenderedText.get(key) ?? "";
      if (text.trim() !== "" && prDrafts.text(draftTarget, location) === "" && matchingComments(location, text, detail).length > 0) {
        composers.delete(key);
        composerBoxes.delete(key);
      }
    }
    for (const threadId of [...openReplies]) {
      const location = { kind: "reply" as const, threadId };
      const text = replyBoxes.get(threadId)?.value() ?? unrenderedText.get(threadId) ?? "";
      if (text.trim() !== "" && prDrafts.text(draftTarget, location) === "" && matchingComments(location, text, detail).length > 0) {
        openReplies.delete(threadId);
        replyBoxes.delete(threadId);
      }
    }
  }

  // Whether a thread or pending comment shows as a card in the diff: placed
  // on a line and current (an outdated thread or a file-level one has none).
  function cardExpected(threadId?: string, pendingId?: string): boolean {
    if (threadId) {
      const thread = detail.threads.find(candidate => candidate.id === threadId);
      return Boolean(thread && thread.line !== null && !thread.isOutdated);
    }
    return Boolean(pendingId && pendingComments().some(comment => comment.id === pendingId));
  }

  const view: FilesChangedView = {
    update(next) {
      if (next.summary.number !== draftTarget.number || !currentRepository(repositoryId) || !sameGithubRepository(next.repository, draftTarget.expectedRepository)) return;
      const revisionChanged = !sameDiff(detail.summary, next.summary);
      const rebuild = revisionChanged || !reviewFilesMatch(slots, next.files, options.only);
      detail = next;
      if (revisionChanged) {
        loadedLarge.clear();
        for (const key of composers.keys()) unrenderedText.delete(key);
        composers.clear();
        composerBoxes.clear();
        composerOpeners.clear();
        composerFocus = null;
      }
      // Drafts for missing files couldn't reopen on the first read. Keep
      // existing composers and their focus when only the files recovered.
      if (rebuild) restoreLineDrafts();
      dropTakenComposers();
      renderBar();
      renderSummary();
      if (rebuild) renderFiles();
      else refreshAnnotations();
    },
    syncAvailability() {
      renderBar();
      refreshAnnotations();
    },
    reveal({ path, threadId, pendingId }) {
      const threadPath = threadId ? detail.threads.find(thread => thread.id === threadId)?.path : undefined;
      const pendingPath = pendingId ? pendingComments().find(comment => comment.id === pendingId)?.path : undefined;
      const filePath = path ?? threadPath ?? pendingPath ?? "";
      const cardSelector = threadId ? `[data-thread-id="${CSS.escape(threadId)}"]` : pendingId ? `[data-pending-id="${CSS.escape(pendingId)}"]` : null;
      const findSection = () => filesElement.querySelector<HTMLElement>(`[data-file-path="${CSS.escape(filePath)}"]`);
      const section = findSection();
      if (section) setFileOpen(section, true);
      // The file's diff renders now (loaded, if it is large), wherever it
      // is in the list; the hold keeps it, then its card, in place.
      if (cardSelector) void ensureRendered(filePath);
      holdRevealed(() => {
        const card = cardSelector ? host.querySelector<HTMLElement>(cardSelector) : null;
        if (card) return { element: card, card: true };
        const current = findSection();
        return current ? { element: current, card: false } : null;
      }, card => {
        handles.get(filePath)?.resetHorizontalScroll();
        card.focus({ preventScroll: true });
        card.classList.add("is-flash");
        setTimeout(() => card.classList.remove("is-flash"), 1600);
      // A card may come while its file's diff is still to render; once it
      // has rendered (GitHub sent no patch, it couldn't be parsed, or it has
      // no line for the card), none will.
      }, () => {
        const slot = slots.get(filePath);
        return cardSelector !== null && cardExpected(threadId, pendingId) && slot !== undefined && slot.state !== "done";
      });
    },
    openJump: opener => openJumpDialog(opener),
    shown() {
      if (!host.isConnected) return;
      listen();
      onUiMode();
      if (options.only === undefined) observeFiles();
    },
    addLineComments() {
      const first = orderedFiles()[0];
      if (!first) return;
      const mine = generation;
      void ensureRendered(first.path).then(() => requestAnimationFrame(() => {
        const section = filesElement.querySelector<HTMLElement>(`[data-file-path="${CSS.escape(first.path)}"]`);
        if (mine !== generation || !section) return;
        setFileOpen(section, true);
        // Files changed from its top when the first file's opening lines
        // still show below the bar and summary; otherwise the first file
        // goes to the top. Then the composer opens there (keepComposerInView
        // settles its position).
        const root = previewScrollRoot();
        const page = root === document.scrollingElement;
        const rootTop = page ? 0 : root.getBoundingClientRect().top;
        const viewportBottom = Math.min(window.innerHeight, page ? window.innerHeight : root.getBoundingClientRect().bottom) - tabBarBottomInset();
        const pinnedTop = rootTop + (parseFloat(getComputedStyle(host).getPropertyValue("--pr-sticky-top")) || 0);
        const hostTop = host.getBoundingClientRect().top;
        const sectionTop = section.getBoundingClientRect().top;
        const room = 160;
        if (hostTop >= pinnedTop - 1 && sectionTop + room <= viewportBottom) {
          // Already in view from its top.
        } else if (pinnedTop + (sectionTop - hostTop) + room <= viewportBottom) {
          root.scrollTop += hostTop - pinnedTop;
        } else {
          scrollToElement(section, "start");
        }
        if (detail.summary.state === "OPEN" && (handles.get(first.path)?.lines().length ?? 0) > 0) void commentOnFile(first.path, null, "text");
        else section.querySelector<HTMLElement>("[data-file-toggle]")?.focus({ preventScroll: true });
      }));
    },
  };

  // Touch and desktop render the files differently (touch always wraps), and
  // the review bar's place follows the mode: a switch re-renders what
  // changed, without a reload.
  let wasTouch = touchMode();
  function onUiMode() {
    if (!host.isConnected) { stopListening(); return; }
    renderBar();
    renderSummary();
    if (touchMode() === wasTouch) return;
    wasTouch = touchMode();
    renderFiles();
  }

  // The window's resizes and mode switches reach the view while it is in the
  // page. Set aside (the file view takes the preview, pull-request-view.ts),
  // it stops listening at the next one, and `shown` starts it again.
  let listening = false;
  let stopUiMode = () => {};
  function listen() {
    if (listening) return;
    listening = true;
    window.addEventListener("resize", onResize);
    stopUiMode = onUiModeChange(onUiMode);
  }
  function stopListening() {
    listening = false;
    window.removeEventListener("resize", onResize);
    stopUiMode();
  }
  listen();

  renderBar();
  renderSummary();
  renderFiles();
  return view;
}

// Jump to file: every file in tree order, with its counts; the file being
// read is marked. A filter field over the list narrows it by path (focused
// on desktop; on touch, where it would raise the keyboard, a tap away):
// Enter there opens the first match, and the arrow keys move between the
// filter and the rows. Files changed scrolls to the pick; the file view
// opens it.
export function openFileJumpDialog(detail: PullRequestDetail, opener: HTMLElement, options: { current: string | null; onPick: (path: string) => void }): void {
  const marks = reviewMarksByPath(detail);
  const current = options.current;
  const files = inTreeOrder(detail.files);
  const dialog = document.createElement("dialog");
  dialog.className = "gh-dialog pr-jump-dialog";
  dialog.setAttribute("aria-labelledby", "pr-jump-title");
  dialog.innerHTML = `<div class="gh-dialog-body">
      <h2 class="gh-dialog-title" id="pr-jump-title">Jump to file</h2>
      <p class="gh-dialog-sub">${plural(files.length, "file", "files")} in #${detail.summary.number}</p>
      <input type="search" class="gh-input pr-jump-filter" data-jump-filter placeholder="Filter by path" aria-label="Filter files by path" aria-controls="pr-jump-list" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go">
      <p class="pr-muted pr-jump-empty" data-jump-empty role="status" hidden></p>
      <ul class="pr-jump-list" id="pr-jump-list">${files.map(file => `<li data-jump-row="${escapeHtmlAttribute(file.path)}"><button type="button" class="pr-jump-item" data-jump-path="${escapeHtmlAttribute(file.path)}"${file.path === current ? ` aria-current="true"` : ""}>
          <span class="pr-jump-path">${escapeHtml(file.path)}</span>
          ${reviewMarkBadges(marks.get(file.path))}
          <span class="pr-jump-counts"><span class="gh-add">+${file.additions}</span> <span class="gh-del">−${file.deletions}</span></span>
        </button></li>`).join("")}</ul>
      <div class="gh-dialog-footer"><span></span><span class="gh-dialog-actions"><button type="button" class="gh-button" data-dialog-cancel>Close</button></span></div>
    </div>`;
  document.body.append(dialog);
  const filter = dialog.querySelector<HTMLInputElement>("[data-jump-filter]")!;
  const empty = dialog.querySelector<HTMLElement>("[data-jump-empty]")!;
  const shownItems = () => [...dialog.querySelectorAll<HTMLElement>("[data-jump-row]:not([hidden]) [data-jump-path]")];
  filter.addEventListener("input", () => {
    const matches = new Set(filterJumpPaths(files.map(file => file.path), filter.value));
    for (const row of dialog.querySelectorAll<HTMLElement>("[data-jump-row]")) row.hidden = !matches.has(row.dataset.jumpRow!);
    empty.hidden = matches.size > 0;
    empty.textContent = matches.size > 0 ? "" : `No file path contains “${filter.value.trim()}”.`;
  });
  let picked: string | null = null;
  filter.addEventListener("keydown", event => {
    if (event.key === "Enter") {
      event.preventDefault();
      const first = shownItems()[0];
      if (first) { picked = first.dataset.jumpPath!; dialog.close(); }
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      shownItems()[0]?.focus();
    }
  });
  dialog.querySelector(".pr-jump-list")!.addEventListener("keydown", event => {
    const key = (event as KeyboardEvent).key;
    const items = shownItems();
    const index = items.indexOf(event.target as HTMLElement);
    if (index < 0) return;
    if (key === "ArrowUp" && index === 0) {
      event.preventDefault();
      filter.focus();
      return;
    }
    const next = moveLineIndex(index, key, items.length);
    if (next === null) return;
    event.preventDefault();
    items[next]!.focus();
  });
  dialog.addEventListener("close", () => {
    dialog.remove();
    if (picked === null) { if (opener.isConnected) opener.focus({ preventScroll: true }); return; }
    options.onPick(picked);
  });
  dialog.addEventListener("click", event => {
    if (event.target === dialog) { dialog.close(); return; }
    const item = (event.target as HTMLElement).closest<HTMLElement>("[data-jump-path]");
    if (item) { picked = item.dataset.jumpPath!; dialog.close(); }
  });
  dialog.querySelector("[data-dialog-cancel]")!.addEventListener("click", () => dialog.close());
  trackDialogFooter(dialog);
  dialog.showModal();
  if (touchMode()) (dialog.querySelector<HTMLElement>('[aria-current="true"]') ?? dialog.querySelector<HTMLElement>("[data-jump-path]"))?.focus();
  else filter.focus();
}

// The review bar, on Files changed and (while a review is pending) on
// Conversation, or on touch in the preview header's tabs row
// (reviewBarShownOn). One review button everywhere: Review, which opens the
// review dialog (verdict, summary, the pending comments, and Add line
// comments), or Finish review (n) while comments are pending; the desktop
// bars add the pending count and Discard review (on touch Discard is in the
// dialog). One paused-write rule for every review write: while GitHub can't
// take writes (rate limit, outage, no credential), Discard is disabled, while
// Finish review (and Review) stay enabled and open the dialog read-only; the
// reason is shown in the bar and named by the buttons.
export function renderReviewBar(bar: HTMLElement, detail: PullRequestDetail, repositoryId: string, options: {
  surface: ReviewBarSurface;
  // The pull request view's tab (the header surface follows it).
  tab?: "files" | "conversation" | "file";
  // Where focus goes once Finish review has published the review and the
  // bar's Finish is gone (Files changed: the bar, or the file being read).
  fallbackFocus?: () => HTMLElement | null;
}): void {
  const count = detail.pendingReview?.comments.length ?? 0;
  const pr = detail.summary;
  const open = pr.state === "OPEN";
  const header = options.surface === "header";
  const base = header ? "pr-header-review" : "pr-review-bar";
  // (The bar itself, focused after a review was published, keeps focus as is.)
  const focused = bar.contains(document.activeElement) && document.activeElement !== bar ? (document.activeElement as HTMLElement).dataset : null;
  const touch = touchMode();
  if (!reviewBarShownOn(options.surface, { touch, pending: detail.pendingReview ? count : 0, open })) {
    bar.hidden = true;
    bar.className = base;
    bar.innerHTML = "";
    // Moved away under focus (touch: to the tabs row and back).
    if (focused) options.fallbackFocus?.()?.focus({ preventScroll: true });
    return;
  }
  const paused = githubWritesPausedReason(pullRequestStore.state.summary);
  const reasonId = `pr-review-bar-reason-${options.surface}`;
  const reason = paused ? `<span class="pr-review-bar-reason" id="${reasonId}">${escapeHtml(paused)} Your comments stay pending.</span>` : "";
  const pausedAttributes = paused ? ` disabled aria-describedby="${reasonId}" title="${escapeHtmlAttribute(paused)}"` : "";
  // The tabs row's button says sending is paused itself: the sidebar's
  // notice may be out of sight (touch's Preview tab, a closed pane, the
  // file view without the banner). Only a pause that will pass carries the
  // sign; a read-only session's reason is the description alone.
  const pausedMark = header && githubSendingPaused(pullRequestStore.state.summary) ? pausedMarkHtml("pr-header-paused") : "";
  bar.hidden = false;
  if (detail.pendingReview && count > 0) {
    const comments = plural(count, "pending comment", "pending comments");
    bar.className = `${base} is-active${paused ? " is-paused" : ""}`;
    // In the tabs row it is one short button: the count and Finish review,
    // named in full. Where the row is short of room its words give way, the
    // last first (styles.css: "review", then "Finish"), and the count stays.
    // Paused, the reason is its description, and it opens the review dialog
    // read-only: the pending list, why sending waits and until when. The
    // desktop bars say what is pending and hold Discard review.
    bar.innerHTML = header
      ? `<button type="button" class="gh-button gh-button-primary" data-review-finish aria-label="${reviewActionLabel(count)}" title="${escapeHtmlAttribute(paused ?? `${reviewActionLabel(count)}: publish your pending comments as a comment, approval or change request`)}"${paused ? ` aria-describedby="${reasonId}"` : ""}>${pausedMark}<span class="pr-header-review-label" aria-hidden="true"><span class="pr-header-review-count">✎ ${count}</span><span>Finish</span><span class="pr-header-review-word">review</span></span></button>${reason}`
      : `<span class="gh-pill gh-pill-solid-attention">Review in progress</span>
      <span class="pr-review-bar-text"><strong>${comments}</strong> on #${pr.number} · visible only to you until submitted</span>
      <span class="pr-review-bar-actions">
        <button type="button" class="gh-button" data-review-discard aria-label="${discardReviewLabel(count)}"${pausedAttributes}>Discard review</button>
      </span>
      ${reason}`;
  } else {
    bar.className = `${base}${paused && header && open ? " is-paused" : ""}`;
    // The how-to is a hint in the files toolbar (mountFilesChanged); with
    // nothing pending, the desktop bar only says a closed pull request is
    // closed. The tabs-row copy is the one button.
    bar.innerHTML = !open || !header ? `<span class="pr-review-bar-text">This pull request is ${pr.state.toLowerCase()}; reviewing is closed.</span>`
      : `<span class="pr-review-bar-actions"><button type="button" class="gh-button" data-review-open title="${escapeHtmlAttribute(paused ?? "Approve, comment or request changes, with a summary and any line comments")}"${paused ? ` aria-describedby="${reasonId}"` : ""}>${pausedMark}${reviewActionLabel(0)}</button></span>${reason}`;
  }
  const target = reviewTarget(repositoryId, detail);
  // Never scrolling: the bar may be pinned (the tabs row on touch), and a
  // plain focus() scrolls to where it would sit unpinned.
  const focusFinish = () => (bar.querySelector<HTMLElement>("[data-review-finish]") ?? bar.querySelector<HTMLElement>("[data-review-open]"))?.focus({ preventScroll: true });
  bar.querySelector("[data-review-discard]")?.addEventListener("click", async () => {
    if (!(await confirmDiscardReview(count, target)) || !bar.isConnected || !currentRepository(repositoryId)) return;
    // The bar's pending review, as counted; a changed one is refused, and
    // the bar is read again so it shows GitHub's.
    await githubApi.discardReview(target, shownPendingReview(detail.pendingReview)).then(async result => {
      const next = await applyReviewWrite(repositoryId, detail, result);
      if (!next || "written" in next || !bar.isConnected) return;
      showToast(reviewDiscardedMessage(pr.number, count));
      // The bar may have moved (touch: the header copy goes with the review).
      if (bar.contains(document.activeElement)) return;
      if (!bar.hidden) focusFinish();
      if (!bar.contains(document.activeElement)) options.fallbackFocus?.()?.focus({ preventScroll: true });
    }, error => {
      if (!bar.isConnected || !currentRepository(repositoryId)) return;
      alertError(error);
      if (error instanceof GithubRequestError && error.state === PENDING_CHANGED_STATE) void pullRequestStore.loadDetail(pr.number, repositoryId, { fresh: true }).catch(() => undefined);
    });
  });
  // After the dialog: the bar's review button (Review, or Finish while
  // comments stay pending), else the fallback.
  const afterReview = () => bar.querySelector<HTMLElement>("[data-review-finish], [data-review-open]") ?? options.fallbackFocus?.() ?? null;
  for (const button of bar.querySelectorAll("[data-review-finish], [data-review-open]")) {
    button.addEventListener("click", () => {
      if (button.isConnected) openSubmitReviewDialog({ repositoryId, number: pr.number, expectedRepository: detail.repository }, { fallbackFocus: afterReview });
    });
  }
  // A re-render keeps the bar's focused button focused.
  if (focused) {
    const key = "reviewDiscard" in focused ? "[data-review-discard]" : "[data-review-finish], [data-review-open]";
    const next = bar.querySelector<HTMLButtonElement>(key);
    if (next && !next.disabled) next.focus({ preventScroll: true });
    else focusFinish();
  }
}

// Writes from buttons outside a composer have no inline error line; a
// short-lived toast keeps the refusal visible without a modal.
export function alertError(error: unknown) {
  showToast(error instanceof Error ? error.message : "The request failed.", "alert");
}
