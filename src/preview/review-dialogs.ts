// Review submission and the discard confirmations for a pull request. Each
// dialog re-reads the pull request when it opens, so it shows GitHub's
// pending review rather than an older page render's; Submit and Discard send
// the pending review shown, and the server refuses them when GitHub's differs
// (`pending-changed`). Each states who acts (`As @viewer`) and what will be
// published. uatu never merges: merging happens on GitHub (design
// D11).
//
// Every dialog opens at its top with its footer pinned, puts focus on its
// safe choice (never on a button that publishes; on touch, never on a text
// field, which would raise the keyboard over the facts), and gives focus back
// to whatever opened it when it closes: the same control even when a
// re-render replaced it meanwhile. A dialog belongs to one pull request:
// when the workspace stops showing it (another PR, Back / Forward), the
// dialog closes, and what was typed stays as a draft.

import { githubSendingPaused, githubWritesPausedReason, writesWaitTitle } from "../github/availability";
import { githubApi, GithubRequestError } from "../github/client";
import { errorMessage, pullRequestStore } from "../github/pull-request-store";
import { branchesHtml, clockTime, mockNotice } from "../github/present";
import { bodyLengthCheck, PENDING_CHANGED_STATE, shownPendingReview, type PendingComment, type PullRequestDetail, type PullRequestWriteResult, type ReviewEvent } from "../shared/github-contract";
import { escapeHtml, escapeHtmlAttribute } from "../shared/html";
import { detectIsMac } from "../terminal/clipboard";
import { anchorLabel, filePathHtml, lineExcerpt } from "./diff-review-lines";
import { draftAlreadySent, draftKey, matchingComments, pendingReviewComplete, prDrafts, reviewTarget, sameDiff, sameGithubRepository, type Draft, type DraftLocation, type DraftTarget } from "./pr-drafts";

type Target = { repositoryId: string; number: number; expectedRepository?: PullRequestDetail["repository"] };

export function currentRepository(repositoryId: string): boolean {
  const active = pullRequestStore.state.repositoryId;
  return active === null || active === repositoryId;
}

// A dialog or receipt may outlive the detail it was opened or sent from.
// Either a summary or a detail can be first to announce a different remote.
function currentReviewTarget(target: DraftTarget): boolean {
  const held = pullRequestStore.detail(target.number);
  const remote = pullRequestStore.state.summary?.repository;
  return currentRepository(target.repository)
    && (!held || sameGithubRepository(held.repository, target.expectedRepository))
    && (!remote || sameGithubRepository(remote, target.expectedRepository));
}

// The summary can announce a new head or base while the old line is
// still visible. Don't start a write we already know is stale.
export function checkLineRevision(pr: PullRequestDetail["summary"]): void {
  const branch = pullRequestStore.state.summary?.pullRequest;
  const held = pullRequestStore.detail(pr.number);
  if ((branch?.number === pr.number && !sameDiff(pr, branch)) || (held && !sameDiff(pr, held.summary))) {
    throw new Error("The diff changed. Check the refreshed line before commenting.");
  }
}

// A response can arrive after switching repositories (PR numbers repeat),
// or after a refresh already showed another revision. In the latter case
// re-read the result rather than rolling the diff back.
export async function applyReviewWrite(repositoryId: string, before: PullRequestDetail, result: PullRequestWriteResult, announceReceipt = true): Promise<PullRequestWriteResult | null> {
  const target = reviewTarget(repositoryId, before);
  const { number } = target;
  // Don't let a late receipt invalidate a read for another remote.
  if (!currentReviewTarget(target)) return null;
  const next = await pullRequestStore.applyWrite(repositoryId, number, result, detail => {
    const held = pullRequestStore.detail(number);
    const summary = pullRequestStore.state.summary;
    if (detail.summary.number !== number || !sameGithubRepository(detail.repository, before.repository) || !currentReviewTarget(target)) return false;
    const branch = summary?.pullRequest;
    const moved = (pr: PullRequestDetail["summary"]) => !sameDiff(pr, before.summary) && !sameDiff(pr, detail.summary);
    if (!(held && moved(held.summary)) && !(branch?.number === number && moved(branch))) return true;
    void pullRequestStore.loadDetail(number, repositoryId, { fresh: true }).catch(() => undefined);
    return false;
  });
  if (next && "written" in next && announceReceipt) {
    showToast(`GitHub saved your change to #${number}. Refresh to see the latest details.`);
  }
  return next;
}

type DialogOptions = {
  // Where focus goes on close when the element that opened the dialog is
  // gone (re-rendered away) by then.
  fallbackFocus?: () => HTMLElement | null | undefined;
};

type OpenOptions = DialogOptions & {
  // The pull request the dialog acts on; it closes when that PR is no longer
  // shown.
  target?: DraftTarget;
  // Asked before Escape, the backdrop or Cancel closes the dialog; resolves
  // false to keep it open (an unsaved edit).
  guard?: () => Promise<boolean>;
};

type OpenDialog = { target: DraftTarget; label: string; dialog: HTMLDialogElement };
const openDialogs = new Set<OpenDialog>();

const touchMode = () => document.documentElement.dataset.uiMode === "touch";

// Finds a control again after a re-render replaced it: the same data
// attribute (and value) inside the same nearest container with an id (the
// pane header's pending count, the pane's Finish review, Files changed's
// review bar), first one that is shown and enabled.
export function relocateControl(element: HTMLElement): () => HTMLElement | null {
  const scope = element.parentElement?.closest<HTMLElement>("[id]");
  const name = element.getAttributeNames().find(attribute => attribute.startsWith("data-"));
  if (!scope || !name) return () => null;
  const value = element.getAttribute(name) ?? "";
  const selector = value ? `[${name}="${CSS.escape(value)}"]` : `[${name}]`;
  const id = scope.id;
  return () => [...(document.getElementById(id)?.querySelectorAll<HTMLElement>(selector) ?? [])]
    .find(candidate => !(candidate as HTMLButtonElement).disabled && candidate.checkVisibility()) ?? null;
}

function openDialog(label: string, options: OpenOptions = {}): { dialog: HTMLDialogElement; body: HTMLElement; close: () => void; closeTo: (focus: () => void) => void; returnTarget: () => HTMLElement | null; requestClose: () => void } {
  const opener = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
  const relocated = opener ? relocateControl(opener) : () => null;
  const dialog = document.createElement("dialog");
  dialog.className = "gh-dialog";
  dialog.setAttribute("aria-label", label);
  dialog.innerHTML = `<div class="gh-dialog-body"></div>`;
  document.body.append(dialog);
  const repositoryId = pullRequestStore.state.repositoryId;
  const entry = options.target ? { target: options.target, label, dialog } : null;
  if (entry) openDialogs.add(entry);
  // closeTo: the action's own focus target replaces the opener.
  let focusOnClose: (() => void) | null = null;
  dialog.addEventListener("close", () => {
    if (entry) openDialogs.delete(entry);
    dialog.remove();
    if (entry ? !currentReviewTarget(entry.target) : repositoryId && !currentRepository(repositoryId)) return;
    if (focusOnClose) { focusOnClose(); return; }
    // A nested confirmation hands focus back to the dialog under it. An
    // opener that is gone or now disabled gives way to the fallback.
    focusFirst(opener, relocated, () => options.fallbackFocus?.());
  });
  let asking = false;
  const requestClose = () => {
    if (!options.guard) { dialog.close(); return; }
    if (asking) return;
    asking = true;
    void options.guard().then(ok => { asking = false; if (ok && dialog.open) dialog.close(); });
  };
  // Escape asks the guard first. Handled on keydown, not `cancel`: a browser
  // may skip `cancel` on a second Escape and close outright.
  dialog.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    requestClose();
  });
  dialog.addEventListener("cancel", event => {
    if (!options.guard) return;
    event.preventDefault();
    requestClose();
  });
  // A click on the backdrop (the dialog element itself) closes it.
  dialog.addEventListener("click", event => { if (event.target === dialog) requestClose(); });
  trackDialogFooter(dialog);
  dialog.showModal();
  const closeTo = (focus: () => void) => {
    focusOnClose = focus;
    dialog.close();
  };
  // Where the dialog hands focus back to, for an action that chose another
  // place first: the opener, found again, else the fallback.
  const returnTarget = () => [opener, relocated(), options.fallbackFocus?.()]
    .find((candidate): candidate is HTMLElement => !!candidate?.isConnected && !(candidate as HTMLButtonElement).disabled && candidate.checkVisibility()) ?? null;
  return { dialog, body: dialog.querySelector<HTMLElement>(".gh-dialog-body")!, close: () => dialog.close(), closeTo, returnTarget, requestClose };
}

// The pinned footer's height, for the dialog's scroll padding (styles.css):
// a focused control (Tab to Save in an open edit) or one scrolled to never
// ends up under it. The footer is re-rendered with the dialog's content, so
// the dialog's own size changes are what is watched.
export function trackDialogFooter(dialog: HTMLDialogElement): void {
  if (typeof ResizeObserver !== "function") return;
  let last = "";
  const sync = () => {
    const height = dialog.querySelector<HTMLElement>(".gh-dialog-footer")?.offsetHeight ?? 0;
    // A pinned head (the review dialog's) counts at the top the same way.
    const head = dialog.querySelector<HTMLElement>(".gh-dialog-head");
    const headHeight = head && getComputedStyle(head).position === "sticky" ? head.offsetHeight : 0;
    if (`${height}:${headHeight}` === last) return;
    last = `${height}:${headHeight}`;
    dialog.style.setProperty("--gh-dialog-footer-height", `${height}px`);
    dialog.style.setProperty("--gh-dialog-head-height", `${headHeight}px`);
  };
  const observer = new ResizeObserver(sync);
  observer.observe(dialog);
  const mutations = new MutationObserver(() => {
    sync();
    for (const part of dialog.querySelectorAll<HTMLElement>(".gh-dialog-footer, .gh-dialog-head")) observer.observe(part);
  });
  mutations.observe(dialog, { childList: true, subtree: true });
  dialog.addEventListener("close", () => { observer.disconnect(); mutations.disconnect(); }, { once: true });
}

// Closes every pull request dialog whose PR is not among `shown` (the
// previewed PR and the workspace's current one), saying so: the workspace
// moved on (another PR picked, Back / Forward), so its Submit must not stay
// within reach. Drafts are kept, so nothing typed is lost.
export function closePullRequestDialogsOutside(shown: readonly number[]): void {
  for (const entry of [...openDialogs]) {
    const sameRepository = currentReviewTarget(entry.target);
    if (!entry.dialog.open || (shown.includes(entry.target.number) && sameRepository)) continue;
    openDialogs.delete(entry);
    // The workspace moved on: a verdict chosen for that pull request goes.
    keptChoices.delete(draftKey(entry.target, { kind: "review" }));
    entry.dialog.close();
    const now = shown[0];
    const why = !sameRepository ? ": the repository changed"
      : now !== undefined ? `: the workspace now shows #${now}` : "";
    showToast(`Closed “${entry.label}”${why}. What you typed is kept as a draft.`);
  }
}

// Focuses the first candidate that can take focus (connected, enabled,
// rendered); a function is asked only when the ones before it could not.
// Never scrolling: the control focus goes back to may be pinned (the tabs
// row's Review on a phone), and a plain focus() scrolls the page to where it
// would sit unpinned.
export function focusFirst(...candidates: (HTMLElement | null | undefined | (() => HTMLElement | null | undefined))[]): boolean {
  for (const candidate of candidates) {
    const element = typeof candidate === "function" ? candidate() : candidate;
    if (!element?.isConnected) continue;
    element.focus({ preventScroll: true });
    if (document.activeElement === element) return true;
  }
  return false;
}

// A text field whose text was put there for the user (a saved draft, the
// comment being edited) is focused with the caret after that text, never
// before it: typing goes on where the text ends. Applied where the field is
// filled, so every later focus (programmatic or a returning dialog) lands
// there unless the user has moved the caret.
export function caretAtEnd(field: Pick<HTMLTextAreaElement, "value" | "setSelectionRange">): void {
  field.setSelectionRange(field.value.length, field.value.length);
}

// Opens at the top, whatever the focused control's position: on a phone the
// footer is pinned, so focusing Cancel there must not scroll the facts away.
function focusAtTop(dialog: HTMLDialogElement, element: HTMLElement | null | undefined): void {
  element?.focus({ preventScroll: true });
  dialog.scrollTop = 0;
}

function loadingHtml(title: string): string {
  return `<h2 class="gh-dialog-title">${escapeHtml(title)}</h2><p class="pr-muted">Reading the pull request from GitHub…</p>`;
}

function failureHtml(title: string, error: unknown): string {
  return `<h2 class="gh-dialog-title">${escapeHtml(title)}</h2>
    <p class="gh-dialog-error" role="alert">${escapeHtml(errorMessage(error))}</p>
    <div class="gh-dialog-footer"><span></span><span class="gh-dialog-actions"><button type="button" class="gh-button" data-dialog-cancel>Close</button></span></div>`;
}

function readDetail(target: Target): Promise<PullRequestDetail> {
  return pullRequestStore.loadDetail(target.number, target.repositoryId, { fresh: true });
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

// "⌘↵" on a Mac, "Ctrl+Enter" elsewhere: what submits a composer, saves an
// edit, and submits Finish review's summary.
export function submitShortcutLabel(isMac = detectIsMac()): string {
  return isMac ? "⌘↵" : "Ctrl+Enter";
}

// --- Toasts ------------------------------------------------------------------

// A short-lived message for outcomes with no inline place to show them: a
// write refused from a button outside a composer (`alert`), or a confirmation
// that a dialog's action went through (`status`). It never takes focus or
// taps (focus goes to a stable control where the action happened, chosen by
// the caller), it is said through a live region that is always in the page,
// and it goes on its timeout. On a short touch screen it is one compact line
// over the pinned header, clear of the diff (styles.css).
export function showToast(text: string, role: "alert" | "status" = "status"): HTMLElement {
  announce(text, role);
  const toast = document.createElement("div");
  toast.className = `pr-toast${role === "alert" ? " is-error" : ""}`;
  // The live region says it; the toast is what sighted users read.
  toast.setAttribute("aria-hidden", "true");
  toast.textContent = text;
  // Toasts that overlap in time stack instead of covering each other.
  const below = [...document.querySelectorAll<HTMLElement>(".pr-toast")].reduce((sum, other) => sum + other.offsetHeight + 8, 0);
  if (below) toast.style.setProperty("--pr-toast-offset", `${below}px`);
  document.body.append(toast);
  // Long messages stay long enough to be read.
  setTimeout(() => toast.remove(), toastDuration(text, role));
  return toast;
}

export function toastDuration(text: string, role: "alert" | "status"): number {
  return role === "alert" || text.length > 90 ? 7000 : 3500;
}

// One polite and one assertive region, created once: a region added with
// its text already in it is often not read.
const liveRegions = new Map<"alert" | "status", HTMLElement>();
export function announce(text: string, role: "alert" | "status" = "status"): void {
  let region = liveRegions.get(role);
  if (!region?.isConnected) {
    region = document.createElement("div");
    region.className = "sr-only";
    region.setAttribute("role", role);
    region.setAttribute("aria-live", role === "alert" ? "assertive" : "polite");
    region.dataset.prLive = role;
    document.body.append(region);
    liveRegions.set(role, region);
  }
  // Cleared first, so the same words twice are said twice.
  region.textContent = "";
  const target = region;
  requestAnimationFrame(() => { target.textContent = text; });
}

// --- Confirmations -----------------------------------------------------------

function confirmAction(options: { label: string; title: string; bodyHtml: string; keep: string; confirm: string; target?: DraftTarget }): Promise<boolean> {
  return new Promise(resolve => {
    const { dialog, body, close } = openDialog(options.label, { target: options.target });
    let answer = false;
    body.innerHTML = `
      <h2 class="gh-dialog-title">${escapeHtml(options.title)}</h2>
      <p>${options.bodyHtml}</p>
      <div class="gh-dialog-footer"><span></span><span class="gh-dialog-actions">
        <button type="button" class="gh-button" data-dialog-cancel>${escapeHtml(options.keep)}</button>
        <button type="button" class="gh-button gh-button-danger" data-dialog-confirm>${escapeHtml(options.confirm)}</button>
      </span></div>`;
    dialog.addEventListener("close", () => resolve(answer && (!options.target || currentReviewTarget(options.target))));
    body.querySelector("[data-dialog-cancel]")!.addEventListener("click", close);
    body.querySelector("[data-dialog-confirm]")!.addEventListener("click", () => { answer = true; close(); });
    focusAtTop(dialog, body.querySelector<HTMLButtonElement>("[data-dialog-cancel]"));
  });
}

export function confirmDiscardReview(count: number, target: DraftTarget): Promise<boolean> {
  return confirmAction({
    target,
    label: "Discard pending review",
    title: "Discard your pending review?",
    bodyHtml: `${count} pending ${count === 1 ? "comment is" : "comments are"} deleted from GitHub. Nobody else has seen ${count === 1 ? "it" : "them"}, and this can't be undone.`,
    keep: "Keep reviewing",
    confirm: `Discard ${plural(count, "comment", "comments")}`,
  });
}

// Said once a pending review is discarded, wherever that was done.
export function reviewDiscardedMessage(number: number, count: number): string {
  return `Pending review on #${number} discarded: ${plural(count, "comment", "comments")} deleted.`;
}

export function confirmDiscardPendingComment(where: string, target: DraftTarget): Promise<boolean> {
  return confirmAction({
    target,
    label: "Discard pending comment",
    title: "Discard this pending comment?",
    bodyHtml: `Your comment on <code>${escapeHtml(where)}</code> is deleted from your pending review on GitHub. Nobody else has seen it, and this can't be undone.`,
    keep: "Keep it",
    confirm: "Discard comment",
  });
}

// Unsent text in a composer or an open edit (Cancel, Escape, or another
// line clicked). `what` names the draft ("your comment on links.ts:1 (new)"):
// the prompt may come while the user is looking at another line.
export function confirmDiscardDraft(what?: string, target?: DraftTarget): Promise<boolean> {
  return confirmAction({
    target,
    label: "Discard draft",
    title: what ? `Discard ${what}?` : "Discard this draft?",
    bodyHtml: `What you typed${what ? ` in ${escapeHtml(what)}` : ""} hasn't been sent anywhere yet. Discarding it can't be undone.`,
    keep: "Keep editing",
    confirm: "Discard draft",
  });
}

// Dev-only (the fake's Reset data): it deletes what was written so far.
export function confirmResetMockData(pending = 0): Promise<boolean> {
  return confirmAction({
    label: "Reset mocked GitHub data",
    title: "Reset the mocked GitHub data?",
    bodyHtml: `The fake starts over: every comment, reply, review and resolution made in this session is deleted${pending > 0 ? `, including your ${plural(pending, "pending comment", "pending comments")}` : ", pending comments included"}. Unsent drafts stay. Nothing reaches GitHub.`,
    keep: "Keep data",
    confirm: "Reset data",
  });
}

// The one name of the review button everywhere it appears (the Pull request
// pane, the review bar, the touch tabs row): it opens the review dialog, to
// review, or to finish the review in progress.
export function reviewActionLabel(pending: number): string {
  return pending > 0 ? `Finish review (${pending})` : "Review";
}

// Discard review's name: its visible words first (WCAG 2.5.3, so voice
// control finds it by what it shows), then what it deletes.
export function discardReviewLabel(pending: number): string {
  return `Discard review (${plural(pending, "pending comment", "pending comments")})`;
}

// The review dialog's final button names what it publishes.
export function submitReviewLabel(choice: ReviewEvent | null): string {
  return choice === "APPROVE" ? "Publish approval" : choice === "REQUEST_CHANGES" ? "Request changes" : choice === "COMMENT" ? "Post comment review" : "Submit review";
}

// "Add line comments" in the review dialog: the dialog closes (its summary
// and verdict stay as drafts) and Files changed opens a composer on the first
// changed line (pull-request-view.ts listens).
export const ADD_LINE_COMMENTS_EVENT = "uatu:pull-request-add-line-comments";

// Unlike the summary, a verdict belongs to one commit and this page only.
type KeptChoice = { headOid: string; event: ReviewEvent };
const keptChoices = new Map<string, KeptChoice>();

export function reviewDialogStart(saved: Draft | null, headOid: string, kept?: KeptChoice): { summary: string; choice: ReviewEvent | null } {
  return {
    summary: saved && saved.text.trim() !== "" ? saved.text : "",
    choice: kept?.headOid === headOid ? kept.event : null,
  };
}

// Line comments and replies typed in Files changed but not added to the
// review: Finish review names them and asks, so it never publishes without
// them by surprise. Drafts GitHub already holds, or for files and threads
// no longer in the pull request, don't count.
export type UnsentReviewDraft = { location: Extract<DraftLocation, { kind: "inline" } | { kind: "reply" }>; text: string; where: string };
export function unsentReviewDrafts(
  drafts: readonly { location: DraftLocation; draft: Draft }[],
  detail: Pick<PullRequestDetail, "viewer" | "pendingReview" | "timeline" | "files" | "threads" | "summary">,
): UnsentReviewDraft[] {
  return drafts.flatMap(({ location, draft }): UnsentReviewDraft[] => {
    if (draft.text.trim() === "" || draftAlreadySent(location, draft, detail)) return [];
    if (location.kind === "inline") {
      if (!sameDiff(location.revision, detail.summary)) return [];
      if (!detail.files.some(file => file.path === location.path)) return [];
      return [{ location, text: draft.text, where: anchorLabel(location) }];
    }
    if (location.kind === "reply") {
      const thread = detail.threads.find(candidate => candidate.id === location.threadId);
      if (!thread) return [];
      return [{ location, text: draft.text, where: `reply on ${thread.line === null ? thread.path : anchorLabel({ path: thread.path, line: thread.line, side: thread.side })}` }];
    }
    return [];
  });
}

// Unsent drafts the reviewer chose to leave out of the review ("Leave it as
// a draft"): remembered for this page while the draft's text is the text
// that was left, so closing and reopening Finish review doesn't ask again,
// and editing the draft does.
export function createLeftAsDrafts() {
  const left = new Map<string, string>();
  return {
    leave(target: DraftTarget, draft: Pick<UnsentReviewDraft, "location" | "text">): void {
      left.set(draftKey(target, draft.location), draft.text);
    },
    has(target: DraftTarget, draft: Pick<UnsentReviewDraft, "location" | "text">): boolean {
      return left.get(draftKey(target, draft.location)) === draft.text;
    },
  };
}
const leftAsDrafts = createLeftAsDrafts();

// --- Submit review ---------------------------------------------------------

const REVIEW_CHOICES: { event: ReviewEvent; label: string; description: string }[] = [
  { event: "COMMENT", label: "Comment", description: "General feedback without explicit approval." },
  { event: "APPROVE", label: "Approve", description: "Give your approval to merge these changes." },
  { event: "REQUEST_CHANGES", label: "Request changes", description: "Feedback that must be addressed before merging." },
];

const NO_CHOICE_REASON = "Choose Comment, Approve or Request changes.";

// Why Submit review is disabled, first reason first; null when it can go.
// `editing` names the pending comment whose edit is open: submitting then
// would publish its old text and lose the edit.
export function reviewSubmitReason(input: {
  paused: string | null;
  pr: { number: number; state: string };
  choice: ReviewEvent | null;
  summary: string;
  pendingComments: number;
  editing?: string | null;
  // Unsent drafts not yet added to the review or left as drafts.
  unsent?: number;
}): string | null {
  const blank = input.summary.trim() === "";
  if (input.paused) return input.paused;
  if (input.pr.state !== "OPEN") return `#${input.pr.number} is ${input.pr.state.toLowerCase()}; it can no longer be reviewed.`;
  if (input.editing) return `Save or cancel your edit of the comment on ${input.editing} first.`;
  if (input.unsent) return input.unsent === 1 ? "Add your unsent comment to the review, or leave it as a draft." : `Add your ${input.unsent} unsent comments to the review, or leave them as drafts.`;
  const tooLong = bodyLengthCheck(input.summary.length).tooLong;
  if (tooLong) return `Summary: ${tooLong}`;
  if (!input.choice) return NO_CHOICE_REASON;
  if (input.choice === "COMMENT" && blank && input.pendingComments === 0) return "Write a summary or add a line comment first.";
  if (input.choice === "REQUEST_CHANGES" && blank) return "Say what needs to change in the summary.";
  return null;
}

// What the summary field asks for, following the verdict and the pending
// count, by the same rule reviewSubmitReason enforces (and GitHub's): a
// summary is required to request changes, and for a comment review without
// line comments; it is optional for an approval, and for a comment review
// that publishes pending comments.
export function summaryGuidance(choice: ReviewEvent | null, pendingComments: number): { need: "required" | "optional" | null; placeholder: string } {
  const lines = pendingComments === 1 ? "your pending comment" : `your ${pendingComments} pending comments`;
  if (choice === "REQUEST_CHANGES") return { need: "required", placeholder: "Say what needs to change (Markdown)." };
  if (choice === "APPROVE") return { need: "optional", placeholder: "Optional: add a note to your approval (Markdown)." };
  if (choice === "COMMENT") {
    return pendingComments > 0
      ? { need: "optional", placeholder: `Optional: ${lines} ${pendingComments === 1 ? "is" : "are"} published with it (Markdown).` }
      : { need: "required", placeholder: "Write your comment (Markdown)." };
  }
  return { need: null, placeholder: pendingComments > 0
    ? "Leave a summary (Markdown). Required to request changes."
    : "Leave a summary (Markdown). Required to comment or request changes; optional to approve." };
}

export function openSubmitReviewDialog(target: Target, options: DialogOptions = {}): void {
  if (!currentRepository(target.repositoryId)) return;
  // The pane can open Review before the first detail arrives. Pin its
  // repository now and verify the opening read before restoring any text.
  const held = pullRequestStore.detail(target.number);
  const expectedRepository = target.expectedRepository ?? held?.repository ?? pullRequestStore.state.summary?.repository;
  if (!expectedRepository) {
    showToast("Refresh the pull request before reviewing it.", "alert");
    return;
  }
  const draftTarget = { repository: target.repositoryId, number: target.number, expectedRepository };
  // The open edit of a pending comment, if any; its text is a draft too, so
  // neither a re-render nor the dialog closing loses it.
  let editing: string | null = null;
  let savingEdit: string | null = null;
  let syncControls: () => void;
  let editOriginal = "";
  let editText: string | null = null;
  const editDirty = () => editing !== null && editText !== null && (editText !== editOriginal || savingEdit === editing);
  let editWhere = "";
  const editName = () => `your edit of the comment on ${editWhere}`;
  const { dialog, body, close, closeTo, returnTarget, requestClose } = openDialog(`Review #${target.number}`, {
    ...options,
    target: draftTarget,
    // An unsaved edit of a pending comment asks before it goes, as the
    // inline composer does; the summary and verdict are drafts anyway.
    guard: async () => {
      if (!editDirty()) return true;
      if (!(await confirmDiscardDraft(editName(), draftTarget))) return false;
      if (editing) prDrafts.clear(draftTarget, { kind: "edit", commentId: editing });
      return true;
    },
  });
  const active = () => dialog.open && currentReviewTarget(draftTarget);
  // Its head (the number and title) stays pinned while it scrolls, and on a
  // short screen the verdicts come right under it (styles.css).
  dialog.classList.add("gh-review-dialog");
  body.innerHTML = loadingHtml(`Review · #${target.number}`);
  // The summary outlives the dialog (Escape, a backdrop click, a reload)
  // until the review is submitted; the verdict only while this page shows
  // the pull request (reviewDialogStart).
  const choiceKey = draftKey(draftTarget, { kind: "review" });
  const branchHead = () => {
    const branch = pullRequestStore.state.summary?.pullRequest;
    return branch?.number === target.number ? branch.headRefOid : undefined;
  };
  const openedHead = held?.summary.headRefOid ?? branchHead();
  let summary = "";
  let choice: ReviewEvent | null = null;
  let headChanged = false;
  let staleHead: string | null = null;
  const save = () => prDrafts.set(draftTarget, { kind: "review" }, summary);
  const startEdit = (comment: PendingComment) => {
    editing = comment.id;
    editWhere = anchorLabel(comment);
    editOriginal = comment.body;
    const kept = prDrafts.text(draftTarget, { kind: "edit", commentId: comment.id });
    editText = kept || comment.body;
  };
  const stopEdit = (clearDraft = true) => {
    if (editing && clearDraft) prDrafts.clear(draftTarget, { kind: "edit", commentId: editing });
    editing = null;
    editText = null;
  };

  // What the dialog last showed, for a re-render when sending pauses or
  // resumes while it is open.
  let shown: { detail: PullRequestDetail; pause: string; branchHead?: string } | null = null;
  const pauseState = () => {
    const facts = pullRequestStore.state.summary;
    return githubWritesPausedReason(facts) === null ? "open" : facts?.readOnly ? "read-only" : facts?.status ?? "";
  };
  const render = (detail: PullRequestDetail, focus: "summary" | "editing" | "list" | "unsent" | "kept" = "summary") => {
    if (!active() || !sameGithubRepository(detail.repository, expectedRepository)) return close();
    const pr = detail.summary;
    if (!shown) {
      const kept = keptChoices.get(choiceKey);
      ({ summary, choice } = reviewDialogStart(prDrafts.get(draftTarget, { kind: "review" }), pr.headRefOid, kept));
      headChanged = !!kept && !choice;
    }
    // The opening read itself can discover a push since Files changed
    // rendered. Later refreshes must not carry a verdict forward either.
    const previousHead = shown?.detail.summary.headRefOid ?? openedHead;
    if (previousHead && previousHead !== pr.headRefOid) {
      headChanged = true;
      staleHead = null;
    }
    if (headChanged) {
      choice = null;
      keptChoices.delete(choiceKey);
    }
    shown = { detail, pause: pauseState(), branchHead: branchHead() };
    const comments = detail.pendingReview?.comments ?? [];
    const pendingCommit = detail.pendingReview?.commitOid;
    // While GitHub can't take writes the dialog opens read-only: it says why
    // and until when, Submit waits with that reason, and nothing here can
    // change or delete a pending comment. The summary is still a draft.
    const facts = pullRequestStore.state.summary;
    const paused = githubWritesPausedReason(facts);
    // A pause (a rate limit, GitHub unreachable) is headed so, with when it
    // ends; a read-only session or a missing credential is a plain notice.
    const sendingPaused = githubSendingPaused(facts);
    const pausedTitle = sendingPaused ? writesWaitTitle(facts, clockTime) : null;
    const pausedAttribute = paused ? ` disabled title="${escapeHtmlAttribute(paused)}"` : "";
    const own = pr.author === detail.viewer;
    const closed = pr.state !== "OPEN";
    if (choice && (closed || own && choice !== "COMMENT")) {
      choice = null;
      keptChoices.delete(choiceKey);
    }
    if (editing && !comments.some(comment => comment.id === editing)) stopEdit(pendingReviewComplete(detail));
    const lines = prDrafts.list(draftTarget, "inline");
    const older = lines.some(({ location }) => location.kind === "inline" && !sameDiff(location.revision, pr));
    const unsent = closed ? [] : unsentReviewDrafts([...lines, ...prDrafts.list(draftTarget, "reply")], detail);
    const undecided = unsent.filter(draft => !leftAsDrafts.has(draftTarget, draft));
    const one = undecided.length === 1;
    const unsentHtml = undecided.length > 0
      ? `<div class="gh-notice gh-notice-warn gh-unsent" role="group" aria-labelledby="gh-unsent-title" data-unsent>
          <p id="gh-unsent-title"><strong>${one ? "1 comment isn't" : `${undecided.length} comments aren't`} in your review yet.</strong> ${one ? "It was typed in Files changed but not added, so submitting wouldn't publish it." : "They were typed in Files changed but not added, so submitting wouldn't publish them."}</p>
          <ul class="gh-unsent-list">${undecided.map(draft => `<li><code>${escapeHtml(draft.where)}</code> <span class="gh-unsent-text">${escapeHtml(draft.text.trim().replace(/\s+/g, " ").slice(0, 120))}</span></li>`).join("")}</ul>
          <div class="gh-unsent-actions">
            <button type="button" class="gh-button gh-button-primary" data-unsent-add${pausedAttribute}>${one ? "Add it to the review" : "Add them to the review"}</button>
            <button type="button" class="gh-button" data-unsent-leave>${one ? "Leave it as a draft" : "Leave them as drafts"}</button>
          </div>
        </div>`
      : unsent.length > 0
        ? `<p class="gh-dialog-note pr-muted" data-unsent-left>${unsent.length === 1 ? "1 unsent comment stays a draft in Files changed; this review doesn't publish it." : `${unsent.length} unsent comments stay drafts in Files changed; this review doesn't publish them.`}</p>`
        : "";
    body.innerHTML = `
      <div class="gh-dialog-head">
        <h2 class="gh-dialog-title">${comments.length ? "Finish your review" : "Review"} · #${pr.number}</h2>
        <p class="gh-dialog-sub" title="${escapeHtmlAttribute(pr.title)}">${escapeHtml(pr.title)} — ${branchesHtml(pr)} ${mockNotice(detail.mock)}</p>
        ${headChanged ? `<p role="alert" class="gh-notice gh-notice-warn" data-review-changed>The head commit changed. Review the latest changes before choosing a verdict.</p>` : ""}
      </div>
      ${pendingCommit && pendingCommit !== pr.headRefOid ? `<p class="gh-notice gh-notice-warn">Your pending review applies to the earlier commit <code>${escapeHtml(pendingCommit.slice(0, 7))}</code>.</p>` : ""}
      ${paused ? `<p class="gh-notice gh-notice-warn gh-review-paused" data-review-paused>${pausedTitle ? `<strong>${escapeHtml(pausedTitle)}</strong> ` : ""}${escapeHtml(paused)} ${comments.length ? `${comments.length === 1 ? "Your pending comment stays as it is" : `Your ${comments.length} pending comments stay as they are`}, visible only to you${sendingPaused ? ", until you can finish" : ""}.` : "Your summary is kept as a draft."}</p>` : ""}
      ${older ? `<p class="gh-dialog-note pr-muted">Line drafts from an earlier diff won’t be sent. You can copy their text in Files changed.</p>` : ""}
      ${unsentHtml}
      <div class="gh-dialog-label-row"><label class="gh-dialog-label" for="gh-review-summary">Summary <span class="gh-dialog-label-need" data-summary-need></span></label><span class="pr-composer-hint">Markdown · ${escapeHtml(submitShortcutLabel())} to submit</span></div>
      <textarea id="gh-review-summary" class="gh-input" rows="3">${escapeHtml(summary)}</textarea>
      <p class="gh-field-counter" data-summary-counter aria-live="polite" hidden></p>
      <div class="gh-choice-list" role="radiogroup" aria-label="Review type" data-review-choices>
        ${REVIEW_CHOICES.map(item => {
          const disabled = closed || staleHead === pr.headRefOid || own && item.event !== "COMMENT";
          return `<label class="gh-choice${disabled ? " is-disabled" : ""}${choice === item.event ? " is-selected" : ""}">
            <input type="radio" name="gh-review-event" value="${item.event}"${choice === item.event ? " checked" : ""}${disabled ? " disabled" : ""}>
            <span><strong>${item.label}</strong><span class="gh-choice-description">${disabled && own ? "You can't approve or request changes on your own pull request." : item.description}</span></span>
          </label>`;
        }).join("")}
      </div>
      <div class="gh-dialog-section-row">
        <h3 class="gh-dialog-section">Pending comments · ${comments.length}</h3>
        <span class="gh-dialog-section-actions">
          ${comments.length > 0 ? `<button type="button" class="gh-link-button" data-review-discard aria-label="${discardReviewLabel(comments.length)}"${pausedAttribute}>Discard review…</button>` : ""}
          ${closed ? "" : `<button type="button" class="gh-button" data-review-add-lines title="Close this dialog and comment on lines in Files changed; your summary and verdict are kept">Add line comments</button>`}
        </span>
      </div>
      ${comments.length === 0 ? `<p class="pr-muted gh-dialog-empty">No pending comments. The review publishes the summary only, or add line comments first.</p>` : `<ul class="gh-pending-list">
        ${comments.map(comment => {
          const where = anchorLabel(comment);
          const excerpt = lineExcerpt(detail.files, comment);
          return `<li data-pending-id="${escapeHtmlAttribute(comment.id)}">
          <div class="gh-pending-row">
            <a href="#" class="gh-pending-location" data-pending-jump title="${escapeHtmlAttribute(where)}" aria-label="${escapeHtmlAttribute(`${where}${comment.threadId ? " · reply" : ""}`)}">${filePathHtml(comment.path, `${where.slice(comment.path.length)}${comment.threadId ? " · reply" : ""}`)}</a>
            <span class="gh-pending-actions"><button type="button" class="gh-link-button" data-pending-edit aria-label="Edit pending comment on ${escapeHtmlAttribute(where)}"${pausedAttribute}>Edit</button> · <button type="button" class="gh-link-button" data-pending-discard aria-label="Discard pending comment on ${escapeHtmlAttribute(where)}"${pausedAttribute}>Discard</button></span>
          </div>
          ${excerpt ? `<code class="gh-pending-excerpt" title="${escapeHtmlAttribute(excerpt)}">${escapeHtml(excerpt)}</code>` : ""}
          ${editing === comment.id
            ? `<textarea class="gh-input" rows="3" data-pending-text aria-label="Pending comment on ${escapeHtmlAttribute(where)}" aria-describedby="gh-pending-save-reason">${escapeHtml(editText ?? comment.body)}</textarea>
               <div class="gh-pending-edit-actions"><span id="gh-pending-save-reason" class="gh-dialog-reason" data-pending-save-reason></span><button type="button" class="gh-button" data-pending-cancel>Cancel</button><button type="button" class="gh-button gh-button-primary" data-pending-save>Save</button></div>`
            : `<p class="gh-pending-body">${escapeHtml(comment.body)}</p>`}
        </li>`;
        }).join("")}
      </ul>`}
      <p class="gh-dialog-error" role="alert" hidden></p>
      <div class="gh-dialog-footer">
        <p class="gh-dialog-reason" id="gh-review-submit-reason" data-submit-reason></p>
        <span class="gh-dialog-attribution">As <strong>@${escapeHtml(detail.viewer)}</strong> · publishes ${plural(comments.length, "comment", "comments")}</span>
        <span class="gh-dialog-actions">
          <button type="button" class="gh-button" data-dialog-cancel>Cancel</button>
          <button type="button" class="gh-button gh-button-primary" data-review-submit>${escapeHtml(submitReviewLabel(choice))}</button>
        </span>
      </div>`;

    const textarea = body.querySelector<HTMLTextAreaElement>("#gh-review-summary")!;
    for (const field of body.querySelectorAll<HTMLTextAreaElement>("textarea")) caretAtEnd(field);
    const submit = body.querySelector<HTMLButtonElement>("[data-review-submit]")!;
    const reason = body.querySelector<HTMLElement>("[data-submit-reason]")!;
    const summaryCounter = body.querySelector<HTMLElement>("[data-summary-counter]")!;
    const summaryNeed = body.querySelector<HTMLElement>("[data-summary-need]")!;
    const errorLine = body.querySelector<HTMLElement>(".gh-dialog-error")!;
    const edited = editing ? comments.find(comment => comment.id === editing) : undefined;
    const sync = () => {
      const why = staleHead === pr.headRefOid ? "Refresh the pull request before submitting." : reviewSubmitReason({
        // Short: the notice above already says why, once.
        paused: writesWaitTitle(pullRequestStore.state.summary, clockTime), pr, choice, summary, pendingComments: comments.length,
        editing: edited ? anchorLabel(edited) : null, unsent: undecided.length,
      });
      submit.disabled = why !== null || submitting();
      if (submit.textContent !== "Submitting…") submit.textContent = submitReviewLabel(choice);
      reason.textContent = why ?? "";
      // The field says what it needs for the chosen verdict.
      const guidance = summaryGuidance(choice, comments.length);
      textarea.placeholder = guidance.placeholder;
      summaryNeed.textContent = guidance.need === null ? "" : `(${guidance.need})`;
      const length = bodyLengthCheck(summary.length);
      summaryCounter.hidden = length.counter === null;
      summaryCounter.textContent = length.counter ?? "";
      summaryCounter.classList.toggle("is-error", length.tooLong !== null);
      const saveButton = body.querySelector<HTMLButtonElement>("[data-pending-save]");
      if (saveButton) {
        const text = editText ?? "";
        const why = paused ?? (text.trim() === "" ? "A comment can't be empty; Discard removes it." : bodyLengthCheck(text.length).tooLong ?? "");
        saveButton.disabled = savingEdit !== null || why !== "" || text === editOriginal;
        body.querySelector<HTMLElement>("[data-pending-save-reason]")!.textContent = why;
      }
    };
    syncControls = sync;
    textarea.addEventListener("input", () => { summary = textarea.value; save(); sync(); });
    // ⌘/Ctrl+Enter submits, as it does in the composers; while Submit
    // waits, its reason is already in the footer.
    // With no review type chosen it moves to the choice instead, which says
    // why (and the footer's reason stands out) until one is chosen.
    const choices = body.querySelector<HTMLElement>("[data-review-choices]")!;
    const askForChoice = () => {
      choices.classList.add("is-asking");
      choices.setAttribute("aria-describedby", reason.id);
      reason.classList.add("is-asking");
      body.querySelector<HTMLInputElement>("input[name=gh-review-event]:not(:disabled)")?.focus();
    };
    textarea.addEventListener("keydown", event => {
      if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
      event.preventDefault();
      if (!submit.disabled) submit.click();
      else if (reason.textContent === NO_CHOICE_REASON) askForChoice();
    });
    for (const radio of body.querySelectorAll<HTMLInputElement>("input[name=gh-review-event]")) {
      radio.addEventListener("change", () => {
        headChanged = false;
        body.querySelector("[data-review-changed]")?.remove();
        choice = radio.value as ReviewEvent;
        keptChoices.set(choiceKey, { headOid: pr.headRefOid, event: choice });
        save();
        for (const option of body.querySelectorAll(".gh-choice")) option.classList.toggle("is-selected", option.contains(radio));
        choices.classList.remove("is-asking");
        choices.removeAttribute("aria-describedby");
        reason.classList.remove("is-asking");
        sync();
      });
    }
    for (const row of body.querySelectorAll<HTMLElement>("[data-pending-id]")) {
      const id = row.dataset.pendingId!;
      const comment = comments.find(candidate => candidate.id === id)!;
      row.querySelector("[data-pending-jump]")?.addEventListener("click", event => {
        event.preventDefault();
        requestClose();
        // Once the dialog has gone (an unsaved edit may keep it open).
        const reveal = () => document.dispatchEvent(new CustomEvent("uatu:pull-request-reveal", { detail: { repositoryId: target.repositoryId, number: pr.number, path: comment.path, threadId: comment.threadId, pendingId: comment.threadId ? undefined : comment.id } }));
        if (!dialog.open) reveal();
        else dialog.addEventListener("close", reveal, { once: true });
      });
      row.querySelector("[data-pending-edit]")?.addEventListener("click", async () => {
        if (editing === id) return;
        if (editDirty() && !(await confirmDiscardDraft(editName(), draftTarget))) return;
        stopEdit();
        startEdit(comment);
        render(detail, "editing");
      });
      // ⌘/Ctrl+Enter saves, as it does in the composers.
      row.querySelector<HTMLTextAreaElement>("[data-pending-text]")?.addEventListener("keydown", event => {
        if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
        event.preventDefault();
        const save = row.querySelector<HTMLButtonElement>("[data-pending-save]");
        if (save && !save.disabled) save.click();
      });
      row.querySelector<HTMLTextAreaElement>("[data-pending-text]")?.addEventListener("input", event => {
        editText = (event.target as HTMLTextAreaElement).value;
        // While saving, even a return to the old text may be a new edit.
        prDrafts.set(draftTarget, { kind: "edit", commentId: id }, editText === editOriginal && savingEdit !== id ? "" : editText);
        sync();
      });
      row.querySelector("[data-pending-cancel]")?.addEventListener("click", async () => {
        if (editDirty() && !(await confirmDiscardDraft(editName(), draftTarget))) return;
        stopEdit();
        render(detail, "list");
      });
      row.querySelector<HTMLButtonElement>("[data-pending-save]")?.addEventListener("click", async event => {
        const button = event.currentTarget as HTMLButtonElement;
        const text = editText ?? "";
        if (!active() || !button.isConnected || editing !== id || savingEdit || text.trim() === "") return;
        savingEdit = id;
        button.disabled = true;
        try {
          const result = await githubApi.editPendingComment(draftTarget, id, text);
          const location = { kind: "edit", commentId: id } as const;
          if (prDrafts.text(draftTarget, location) === text) prDrafts.clear(draftTarget, location);
          const next = await applyReviewWrite(target.repositoryId, detail, result);
          if (!active()) return;
          // Save acknowledges only the submitted snapshot. A newer draft
          // stays open, compared against the body GitHub now holds.
          const savedHere = editing === id && editText === text;
          if (savedHere) {
            stopEdit(false);
            if (!next) rerender(pullRequestStore.detail(pr.number) ?? shown!.detail);
            else if ("written" in next) close();
          } else if (editing === id) {
            editOriginal = text;
          }
          if (!next || "written" in next) return;
          if (savedHere) render(next, "list");
          else rerender(next);
        } catch (error) {
          if (active() && editing === id) showError(body.querySelector<HTMLElement>(".gh-dialog-error")!, error);
        } finally {
          savingEdit = null;
          if (active()) syncControls();
        }
      });
      row.querySelector("[data-pending-discard]")?.addEventListener("click", async () => {
        if (!(await confirmDiscardPendingComment(anchorLabel(comment), draftTarget)) || !active()) return;
        try {
          const result = await githubApi.deletePendingComment(draftTarget, id);
          const next = await applyReviewWrite(target.repositoryId, detail, result);
          if (!next || !active()) return;
          if (editing === id) stopEdit();
          if ("written" in next) return close();
          render(next, "list");
        } catch (error) { showError(errorLine, error); }
      });
    }
    body.querySelector("[data-review-add-lines]")?.addEventListener("click", () => {
      // The summary is saved as typed and the verdict is kept for this page;
      // an open edit stays a draft and reopens with the dialog.
      closeTo(() => document.dispatchEvent(new CustomEvent(ADD_LINE_COMMENTS_EVENT, { detail: { repositoryId: target.repositoryId, number: pr.number } })));
    });
    body.querySelector("[data-review-discard]")?.addEventListener("click", async () => {
      if (!(await confirmDiscardReview(comments.length, draftTarget)) || !active()) return;
      try {
        const result = await githubApi.discardReview(draftTarget, shownPendingReview(detail.pendingReview));
        const next = await applyReviewWrite(target.repositoryId, detail, result);
        if (!next || !active()) return;
        stopEdit();
        if ("written" in next) return close();
        render(next, "summary");
        showToast(reviewDiscardedMessage(pr.number, comments.length));
      } catch (error) { showError(errorLine, error, reload); }
    });
    body.querySelector("[data-unsent-leave]")?.addEventListener("click", () => {
      for (const draft of undecided) leftAsDrafts.leave(draftTarget, draft);
      render(detail, "unsent");
    });
    body.querySelector<HTMLButtonElement>("[data-unsent-add]")?.addEventListener("click", async event => {
      const button = event.currentTarget as HTMLButtonElement;
      button.disabled = true;
      button.textContent = "Adding…";
      let latest = detail;
      try {
        // One at a time, each draft dropped the moment GitHub has it.
        for (const draft of undecided) {
          if (!active() || !sameDiff(pr, latest.summary)) break;
          const location = draft.location;
          if (location.kind === "inline") checkLineRevision(pr);
          // Marked first, as a composer's send is: a reload mid-way drops it.
          prDrafts.markSending(draftTarget, location, draft.text, matchingComments(location, draft.text, latest));
          let result: PullRequestWriteResult;
          try {
            result = location.kind === "inline"
              ? await githubApi.createThread(draftTarget, { headOid: pr.headRefOid, baseOid: pr.baseRefOid, path: location.path, line: location.line, side: location.side, body: draft.text })
              : await githubApi.reply(draftTarget, location.threadId, draft.text);
          } catch (error) {
            if (prDrafts.isSending(draftTarget, location, draft.text)) prDrafts.set(draftTarget, location, draft.text);
            throw error;
          }
          if (prDrafts.isSending(draftTarget, location, draft.text)) prDrafts.clear(draftTarget, location);
          const next = await applyReviewWrite(target.repositoryId, latest, result);
          if (!next) {
            // A newer read owns the list. Never send the rest against the
            // old one or leave the button stuck on “Adding…”.
            if (active() && button.isConnected) rerender(pullRequestStore.detail(pr.number) ?? shown!.detail);
            return;
          }
          if ("written" in next) {
            // Stop the batch. The remaining drafts were never sent.
            if (active()) close();
            return;
          }
          latest = next;
        }
        if (!active()) return;
        render(latest, "unsent");
      } catch (error) {
        if (!active() || shown?.detail !== detail) return;
        render(pullRequestStore.detail(pr.number) ?? latest, "unsent");
        showError(body.querySelector<HTMLElement>(".gh-dialog-error")!, error);
      }
    });
    body.querySelector("[data-dialog-cancel]")!.addEventListener("click", requestClose);
    submit.addEventListener("click", async () => {
      if (!active() || !submit.isConnected || !choice || editing) return;
      submit.disabled = true;
      submit.textContent = "Submitting…";
      const submittedChoice = choice;
      const submittedDraft = keptChoices.get(choiceKey);
      const submittedSummary = summary;
      try {
        const result = await githubApi.submitReview(draftTarget, pr.headRefOid, submittedChoice, submittedSummary, shownPendingReview(detail.pendingReview));
        if (prDrafts.text(draftTarget, { kind: "review" }) === submittedSummary) prDrafts.clear(draftTarget, { kind: "review" });
        if (keptChoices.get(choiceKey) === submittedDraft) keptChoices.delete(choiceKey);
        const next = await applyReviewWrite(target.repositoryId, detail, result, false);
        if (!active()) return;
        // The confirmation describes the submitted snapshot, not the
        // follow-up read. A newer read can supersede it without undoing
        // the review GitHub already accepted.
        const verdict = REVIEW_CHOICES.find(item => item.event === submittedChoice)!.label;
        // Every entry point (the pane, the review bar, the tabs row) and
        // every device: the outcome is announced, and focus
        // goes back where the dialog came from, or its stable fallback (the
        // review bar or the tabs row, the pane's review button), without
        // scrolling the page.
        closeTo(() => {
          const refresh = next && "written" in next ? " Refresh to see the changes." : "";
          showToast(`Review submitted on #${pr.number}: ${verdict}${comments.length ? `, ${plural(comments.length, "comment", "comments")} published` : ""}.${refresh}`);
          returnTarget()?.focus({ preventScroll: true });
        });
      } catch (error) {
        if (error instanceof GithubRequestError && error.status === 409 && error.state === "head-changed") {
          if (keptChoices.get(choiceKey) === submittedDraft) keptChoices.delete(choiceKey);
          if (!active()) return;
          // Don't allow a retry against the refused commit, even if the
          // refresh fails. Keep the summary and ask for a fresh verdict.
          staleHead = pr.headRefOid;
          headChanged = true;
          render(pullRequestStore.detail(pr.number) ?? detail);
          reload();
          return;
        }
        submit.textContent = submitReviewLabel(choice);
        sync();
        showError(errorLine, error, reload);
      }
    });
    sync();
    // Never onto Submit (it publishes): the choice that is left, else the
    // summary (Cancel on touch, where the keyboard would cover the facts).
    // After the unsent comments were added or left, the dialog stays where
    // it was (its head is pinned) instead of jumping to the focused control.
    if (focus === "kept") return;
    if (focus === "unsent") {
      const scroll = dialog.scrollTop;
      const next = body.querySelector<HTMLElement>("[data-unsent-add]") ?? (touchMode() ? body.querySelector<HTMLElement>("[data-dialog-cancel]") : textarea);
      next?.focus({ preventScroll: true });
      dialog.scrollTop = scroll;
    }
    else if (focus === "editing") body.querySelector<HTMLTextAreaElement>("[data-pending-text]")?.focus();
    else if (focus === "list") (body.querySelector<HTMLElement>("[data-pending-edit]:not(:disabled)") ?? textarea).focus();
    // On touch the keyboard would cover the verdicts and the pending list:
    // focus starts on Cancel there.
    else focusAtTop(dialog, touchMode() ? body.querySelector<HTMLButtonElement>("[data-dialog-cancel]") : textarea);
  };

  // Reload after a changed pending review or head. A new diff may already
  // have been rendered by the store subscription.
  const reload = () => {
    readDetail(target).then(detail => {
      if (active() && shown?.detail !== detail) render(detail, "list");
    }, error => {
      const line = dialog.open ? body.querySelector<HTMLElement>(".gh-dialog-error") : null;
      if (line) showError(line, error);
    });
  };

  // Sending paused or resumed while the dialog is open (a rate limit reset,
  // GitHub answering again): it is shown again with the controls that
  // follow, focus and the scroll kept where they were.
  // On resuming, the pending review is read again, since it may have changed
  // on GitHub meanwhile; until that answers the list shown is the one held.
  // Submit and Discard send what the dialog shows, and the server refuses
  // them if GitHub's pending review differs, so neither can act on comments
  // the reviewer didn't see.
  const rerender = (detail: PullRequestDetail) => {
    const active = document.activeElement instanceof HTMLElement && body.contains(document.activeElement) ? document.activeElement : null;
    const where = active ? focusPlace(active) : null;
    const selection = active instanceof HTMLTextAreaElement ? [active.selectionStart, active.selectionEnd] as const : null;
    const scroll = dialog.scrollTop;
    render(detail, "kept");
    const next = where ? body.querySelector<HTMLElement>(where) : null;
    if (next && !(next as HTMLButtonElement).disabled) {
      next.focus({ preventScroll: true });
      if (selection && next instanceof HTMLTextAreaElement) next.setSelectionRange(selection[0], selection[1]);
    } else if (active) {
      focusAtTop(dialog, touchMode() ? body.querySelector<HTMLButtonElement>("[data-dialog-cancel]") : body.querySelector<HTMLElement>("#gh-review-summary"));
      return;
    }
    dialog.scrollTop = scroll;
  };
  const submitting = () => body.querySelector("[data-review-submit]")?.textContent === "Submitting…";
  const unsubscribe = pullRequestStore.subscribe(() => {
    if (!active() || !shown || submitting()) return;
    const latest = pullRequestStore.detail(target.number);
    if (latest && !sameDiff(latest.summary, shown.detail.summary)) {
      rerender(latest);
      return;
    }
    // A new summary can announce a push before the new diff arrives.
    // A cached summary that predates the dialog's read isn't a new push.
    const head = branchHead();
    if (head && head !== shown.branchHead && head !== shown.detail.summary.headRefOid) {
      staleHead = shown.detail.summary.headRefOid;
      headChanged = true;
      rerender(shown.detail);
      return;
    }
    if (shown.pause === pauseState()) return;
    rerender(shown.detail);
    if (pauseState() !== "open") return;
    // Only while nothing else was shown meanwhile (an edit saved, a comment
    // discarded): that answer is newer.
    const asked = shown;
    readDetail(target).then(detail => {
      if (dialog.open && shown === asked && !submitting()) rerender(detail);
    }, () => undefined);
  });
  dialog.addEventListener("close", unsubscribe, { once: true });

  // Paused, GitHub may not answer the read either: the pull request this
  // page already holds is enough to show what is pending.
  readDetail(target).catch(error => {
    if (held && githubWritesPausedReason(pullRequestStore.state.summary)) return held;
    throw error;
  }).then(detail => {
    if (!active() || !sameGithubRepository(detail.repository, expectedRepository)) return close();
    // An edit left open when the dialog last closed comes back open.
    const kept = prDrafts.list(draftTarget, "edit")
      .map(entry => detail.pendingReview?.comments.find(comment => entry.location.kind === "edit" && comment.id === entry.location.commentId))
      .find(comment => comment !== undefined);
    if (kept) startEdit(kept);
    render(detail, kept ? "editing" : "summary");
  }, error => {
    body.innerHTML = failureHtml(`Review · #${target.number}`, error);
    body.querySelector("[data-dialog-cancel]")!.addEventListener("click", close);
  });
}

// A selector that finds a control of the review dialog again after it is
// rendered anew: its id, else its data attribute inside its pending row.
function focusPlace(element: HTMLElement): string | null {
  if (element.id) return `#${CSS.escape(element.id)}`;
  if (element instanceof HTMLInputElement && element.name) return `input[name="${CSS.escape(element.name)}"][value="${CSS.escape(element.value)}"]`;
  const name = element.getAttributeNames().find(attribute => attribute.startsWith("data-"));
  if (!name) return null;
  const row = element.closest<HTMLElement>("[data-pending-id]");
  return `${row ? `[data-pending-id="${CSS.escape(row.dataset.pendingId!)}"] ` : ""}[${name}]`;
}

// `reload`: offered as a Reload button when the refusal says the pending
// review changed on GitHub; it takes focus.
function showError(element: HTMLElement, error: unknown, reload?: () => void) {
  element.hidden = false;
  element.textContent = errorMessage(error);
  if (reload && error instanceof GithubRequestError && error.state === PENDING_CHANGED_STATE) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "gh-button gh-dialog-error-action";
    button.dataset.reviewReload = "";
    button.textContent = "Reload";
    button.addEventListener("click", reload);
    element.append(" ", button);
    button.focus({ preventScroll: true });
  }
}
