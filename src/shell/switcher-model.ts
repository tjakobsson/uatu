// The pure half of the workspace switcher (shell/switcher.ts): what its
// button and chip say, what each pull request row says and in what order,
// how one search matches both lists, how a typed number or pull request URL
// is read, and how the arrow keys move through the rows. The switcher
// answers two questions in the same words everywhere: the checkout you are
// *working in* (its files, terminal and agent), and what Files and Preview
// are *viewing* (a pull request that is not checked out, when there is one).
//
// No DOM and no imports beyond types and the contracts' pure helpers, so
// both the Hub's part (hub-nav.ts) and the switcher can use it.

import { pullRequestLocalBranch, type GithubRepositoryRef, type PullRequestList, type PullRequestListItem, type PullRequestSummary } from "../shared/github-contract";
import { worktreeFolderName } from "../shared/worktree-branches";

// --- The button and the chip ------------------------------------------------

// A long name is cut in the middle, so both its start (the branch's kind,
// `feat/`, `fix/`) and its end (what it is about) stay readable.
export function middleTruncate(text: string, max: number): string {
  if (text.length <= max || max < 5) return text;
  const keep = max - 1;
  const head = Math.ceil(keep / 2);
  return `${text.slice(0, head)}…${text.slice(text.length - (keep - head))}`;
}

// The spoken name of the touch button (and the chip): where you work, what
// is viewed, then the badge. `repository` is null outside a repository family, where the
// name is the workspace's display name. Inside one the repository always
// leads, even when the branch shares its name (`docs, docs`), as the status
// card reads.
export function switcherSpokenName(input: {
  repository: string | null;
  name: string;
  viewing?: number | null;
  badge: string;
  stopped?: boolean;
}): string {
  const where = input.repository ? `${input.repository}, ${input.name}` : input.name;
  const parts = [`Switch. Working in ${where}${input.stopped ? ", stopped" : ""}.`];
  if (input.viewing != null) parts.push(`Viewing pull request ${input.viewing}.`);
  if (input.badge) parts.push(`${input.badge}.`);
  return parts.join(" ");
}

// What a start from the switcher (a row, or the status card's Start) says
// while it is under way or after it failed.
export const START_WORDS = { starting: "Starting…", unlock: "Unlock in Hub…", failed: "Start failed" } as const;
// Where a Start the switcher asked for stands.
export type StartState = keyof typeof START_WORDS;

// What the switcher's faces badge about OTHER workspaces. Awaiting outranks
// finished, which outranks working: a question the user has to answer is the
// thing worth a glance; work done that they have not seen is worth a look;
// agents merely busy elsewhere are a quieter note.
export type SwitcherBadge =
  | { kind: "awaiting"; count: number }
  | { kind: "finished"; count: number }
  | { kind: "working"; count: number }
  | null;

// The badge's spoken form — the chip's accessible name and tooltip carry it,
// so the state is never colour alone.
export function switcherBadgeLabel(badge: SwitcherBadge): string {
  if (badge === null) return "";
  const plural = badge.count === 1 ? "workspace" : "workspaces";
  switch (badge.kind) {
    case "awaiting":
      return `${badge.count} ${plural} awaiting your reply`;
    case "finished":
      return `Work finished in ${badge.count} ${plural}`;
    case "working":
      return `Agents working in ${badge.count} ${plural}`;
  }
}

// --- Pull request rows --------------------------------------------------------

export type PullRequestFilter = "open" | "review-requested" | "mine" | "drafts";

export const PULL_REQUEST_FILTERS: readonly { value: PullRequestFilter; label: string }[] = [
  { value: "open", label: "Open" },
  { value: "review-requested", label: "Review requested" },
  { value: "mine", label: "Mine" },
  { value: "drafts", label: "Drafts" },
];

// How many pull request rows show before "Show all n".
export const PULL_REQUESTS_FOLDED = 3;

// The open list holds at most 100 pull requests; GitHub may have more. Said
// under the whole list (folded rows aside), with a link to GitHub's own list.
export function morePullRequestsOnGithub(list: Pick<PullRequestList, "repository" | "pullRequests" | "totalCount">): { count: number; href: string } | null {
  const count = (list.totalCount ?? 0) - list.pullRequests.length;
  if (count <= 0) return null;
  const { host, owner, name } = list.repository;
  return { count, href: `https://${host}/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls` };
}

export function filterPullRequests(items: readonly PullRequestListItem[], filter: PullRequestFilter, viewer: string | null): PullRequestListItem[] {
  return items.filter(item => filter === "open"
    || (filter === "review-requested" && item.viewerReviewRequested)
    || (filter === "mine" && item.author === viewer)
    || (filter === "drafts" && item.isDraft));
}

// Pull requests that wait on the viewer — a requested review, or their own
// review still pending — come first; otherwise the list's order (newest
// update first) stands.
export function sortPullRequests(items: readonly PullRequestListItem[], pending: (number: number) => number): PullRequestListItem[] {
  const waits = (item: PullRequestListItem) => item.viewerReviewRequested || pending(item.number) > 0 ? 0 : 1;
  return items.map((item, index) => ({ item, index }))
    .sort((a, b) => waits(a.item) - waits(b.item) || a.index - b.index)
    .map(entry => entry.item);
}

// One muted fact on line 2, with the tone that marks the one fact to act on.
// `drop`: where line 2 is short of room, the parts that give way whole, the
// lowest first, before the author is shortened (switcher.ts).
export type LinePart = { text: string; tone?: "attention" | "danger" | "success" | "progress"; spoken?: string; drop?: number };

export function pullRequestChecksPart(checks: PullRequestListItem["checks"]): LinePart | null {
  if (checks.state === "FAILURE") return { text: "✗ checks", spoken: "checks failing" };
  if (checks.state === "PENDING") return { text: "◷ checks running", spoken: "checks running" };
  if (checks.totalCount || checks.passed > 0) return { text: "✓ checks", spoken: "checks passed" };
  return null;
}

export function pullRequestReviewPart(item: PullRequestListItem, pending: number): LinePart | null {
  if (pending > 0) return { text: `✎ ${pending} pending`, tone: "attention", spoken: `your review pending, ${pending} ${pending === 1 ? "comment" : "comments"}` };
  if (item.viewerReviewRequested) return { text: "review requested", tone: "attention", spoken: "your review requested" };
  switch (item.reviewDecision) {
    case "APPROVED": return { text: "approved", tone: "success" };
    case "CHANGES_REQUESTED": return { text: "changes requested", tone: "danger" };
    case "REVIEW_REQUIRED": return { text: "review required" };
    default: return null;
  }
}

export type PullRequestRowFacts = {
  viewing: boolean;
  // Checked out: here (the branch's own) or in another checkout.
  checkedOut: boolean;
  pending: number;
};

// Line 2 of a pull request row: author · Fork or Draft · checks · review.
// Short of room, Fork or Draft gives way first, then the checks, then the
// author is shortened; the review state, the fact to act on, stays whole.
export function pullRequestLine2(item: PullRequestListItem, pending: number): LinePart[] {
  const parts: LinePart[] = [{ text: item.author }];
  if (item.isCrossRepository) parts.push({ text: "Fork", drop: 1 });
  else if (item.isDraft) parts.push({ text: "Draft", drop: 1 });
  const checks = pullRequestChecksPart(item.checks);
  if (checks) parts.push({ ...checks, drop: 2 });
  const review = pullRequestReviewPart(item, pending);
  if (review) parts.push(review);
  return parts;
}

// A row's name for assistive technology: both lines and the marks in words,
// then what Enter does.
export function pullRequestRowName(item: PullRequestListItem, facts: PullRequestRowFacts, action: string): string {
  const line2 = pullRequestLine2(item, facts.pending).map(part => part.spoken ?? part.text).join(", ");
  const marks = [facts.viewing ? "Viewing" : "", facts.checkedOut ? "Checked out" : ""].filter(Boolean).join(", ");
  return `Pull request ${item.number}, ${item.title}. ${line2}.${marks ? ` ${marks}.` : ""} ${action}`;
}

// The worktree folder and branch a pull request would be checked out as.
export function pullRequestCheckout(item: Pick<PullRequestListItem, "number" | "headRefName" | "isCrossRepository">, repositoryName: string): { branch: string; folder: string; folderName: string } {
  const branch = pullRequestLocalBranch(item);
  // The Hub's own folder rule, so the preview names the folder the Hub
  // creates (unless that one is taken and it disambiguates).
  const folderName = worktreeFolderName(branch);
  return { branch, folderName, folder: `${repositoryName}.worktrees/${folderName}` };
}

// --- Repository headings -------------------------------------------------------

// Repositories that share a name are told apart by their paths. A phone's
// heading has room for little, so each shows only the shortest tail of its
// path that no other one shares (`…/work/atlas` against `…/play/atlas`), and
// the whole path when nothing shorter tells it apart.
export function distinguishingTails(paths: readonly string[]): string[] {
  const segments = paths.map(path => path.split("/").filter(Boolean));
  return paths.map((path, index) => {
    const own = segments[index]!;
    for (let length = 1; length < own.length; length += 1) {
      const tail = own.slice(-length).join("/");
      const shared = segments.some((other, otherIndex) => otherIndex !== index && other.slice(-length).join("/") === tail);
      if (!shared) return `…/${tail}`;
    }
    return path;
  });
}

// --- One search over both lists -------------------------------------------

function searchNeedle(query: string): string {
  return query.trim().toLowerCase();
}

export function matchesSearch(fields: readonly (string | null | undefined)[], query: string): boolean {
  const needle = searchNeedle(query);
  if (!needle) return true;
  return fields.some(field => typeof field === "string" && field.toLowerCase().includes(needle));
}

export function pullRequestMatches(item: PullRequestListItem, query: string): boolean {
  return matchesSearch([`#${item.number}`, String(item.number), item.title, item.author, item.headRefName, item.headOwner], query);
}

// --- A typed number or pull request URL (moved from the retired picker) ----

// The pull request a search names outright: `642`, `#642`, or a pull request
// URL (`https://github.com/<owner>/<repo>/pull/642`, with or without a
// trailing path), with the repository a URL names. Null for anything else.
export type PullRequestQuery = { number: number; repository: GithubRepositoryRef | null };
export function pullRequestQueryTarget(query: string): PullRequestQuery | null {
  const text = query.trim();
  const plain = /^#?(\d{1,9})$/.exec(text);
  const url = plain ? null : /^https?:\/\/([^/\s]+)\/([^/\s]+)\/([^/\s]+)\/pull\/(\d{1,9})(?:[/?#]\S*)?$/i.exec(text);
  const number = Number(plain?.[1] ?? url?.[4] ?? NaN);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  return { number, repository: url ? { host: url[1]!, owner: url[2]!, name: url[3]! } : null };
}

const hostKey = (host: string) => host.toLowerCase().replace(/^www\./, "");

// A URL for another repository than this workspace's: what it names
// ("other/repo", with its host when that differs), else null. Hosts, owners
// and names compare case-insensitively, as GitHub does.
export function otherRepositoryName(target: PullRequestQuery, repository: GithubRepositoryRef): string | null {
  const other = target.repository;
  if (!other) return null;
  const sameHost = hostKey(other.host) === hostKey(repository.host);
  if (sameHost && other.owner.toLowerCase() === repository.owner.toLowerCase() && other.name.toLowerCase() === repository.name.toLowerCase()) return null;
  return sameHost ? `${other.owner}/${other.name}` : `${hostKey(other.host)}/${other.owner}/${other.name}`;
}

// What the switcher says about a number the open list doesn't hold, in one
// sentence: looking, not found, or why GitHub couldn't say.
export type Lookup = { status: "loading" } | { status: "found"; pr: PullRequestSummary } | { status: "error"; message: string; missing: boolean };
export function lookupText(number: number, lookup: Lookup, repositoryName: string): string {
  if (lookup.status === "loading") return `#${number} isn't in the open list. Looking it up on GitHub…`;
  if (lookup.status === "error") return lookup.missing ? `There's no pull request #${number} in ${repositoryName}.` : `Couldn't look up #${number} on GitHub: ${lookup.message}`;
  const pr = lookup.pr;
  return pr.state === "OPEN" ? `#${number} isn't in the list yet; ↻ re-reads it.` : `#${number} is ${pr.state.toLowerCase()}, so it isn't in the open list.`;
}

export const LOOKUP_DELAY_MS = 400;

// Whether a typed number (or URL) is looked up on GitHub now: it names this
// repository's pull request, none of the open list matches the query, and
// typing has paused on this query (or Enter was pressed).
export function shouldLookUp(input: { named: boolean; otherRepository: boolean; exactOpen: boolean; visibleMatches: number; settled: boolean }): boolean {
  return input.named && !input.otherRepository && !input.exactOpen && input.visibleMatches === 0 && input.settled;
}

// ArrowDown / ArrowUp over the rows of both lists, wrapping: with nothing
// active (or the active row filtered away) Down starts at the first row and
// Up at the last.
export function nextListSelection<T>(keys: readonly T[], selected: T | null, key: "ArrowDown" | "ArrowUp"): T | null {
  if (keys.length === 0) return null;
  const index = selected === null ? -1 : keys.indexOf(selected);
  if (index === -1) return key === "ArrowDown" ? keys[0]! : keys.at(-1)!;
  return keys[(index + (key === "ArrowDown" ? 1 : keys.length - 1)) % keys.length]!;
}

// Whether a failed read of the session's own pull request list keeps the
// list read before (by the HTTP status it failed with; 0: no answer at all).
// Only a passing failure keeps it: no answer, the rate limit, GitHub
// unreachable (5xx). A refusal drops it: the credential refused (401) or its
// access to the repository (403, forbidden or single sign-on), or the
// repository gone. Another repository's list keeps nothing (design D19).
export function listReadKeepsList(status: number): boolean {
  return status === 0 || status === 429 || status >= 500;
}
