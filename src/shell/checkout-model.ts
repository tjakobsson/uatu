// Pure Hub workspace and checkout projection rules shared by the Hub
// switcher controller (shell/hub-nav.ts) and the Checkouts DOM view
// (shell/switcher-checkouts.ts): checkout naming, state classification,
// sorting, repository grouping, disambiguation tails, row presentation, the
// badge's count, and how live activity folds into the Hub's list.

import type { WorkspaceActivity } from "../shared/live-protocol";
import { distinguishingTails, type StartState, type SwitcherBadge } from "./switcher-model";
import { workspaceIsCheckout } from "./worktree-dialog";

export type HubWorkspaceSummary = {
  id: string;
  // Mutable human label; the id stays the routing identity. Pre-display-name
  // hubs are tolerated by falling back to the id.
  displayName: string;
  path: string;
  running: boolean;
  parentId?: string;
  repositoryId?: string;
  branch?: string;
  detached?: boolean;
  availability?: "missing" | "replaced";
  readonly sourceRef?: string;
  // Verified provenance of a registered child checkout, as the Hub decided
  // it: never inferred from names or paths here.
  ownership?: "main" | "uatu" | "external" | "uncertain";
  // Present and true on a main checkout that can host linked worktrees.
  createWorktree?: boolean;
  // The workspace's own credential assignments, flattened for display. On a
  // main checkout these ARE the policy its children inherit live, which the
  // worktree dialog discloses at registration.
  authentication?: string;
  signing?: string;
};

// Live facts per workspace, from the activity topic. Absent means "not
// reported yet": the hub state list still says whether it runs.
export type WorkspaceActivityMap = ReadonlyMap<string, WorkspaceActivity>;

// A workspace's own name: its display name, or its stable id on a hub from
// before display names.
export function workspaceName(workspace: Pick<HubWorkspaceSummary, "id" | "displayName">): string {
  return workspace.displayName || workspace.id;
}

// A checkout's own name (a Checkouts row's line 1, the attention notices):
// the branch for a worktree on one, and otherwise the display name — a main
// checkout's is its repository's, and a detached worktree's tells it apart
// from its detached siblings, its `Detached HEAD` being line 2's fact.
export function checkoutName(workspace: HubWorkspaceSummary): string {
  return (workspace.parentId && !workspace.detached && workspace.branch) || workspaceName(workspace);
}

// Duplicate display names are legal; the switcher disambiguates them with the
// workspace path (or stable id when no path is known).
function sameNamed(workspaces: readonly HubWorkspaceSummary[], workspace: HubWorkspaceSummary): HubWorkspaceSummary[] {
  const label = checkoutName(workspace);
  return workspaces.filter(candidate => checkoutName(candidate) === label
    && (!workspace.parentId || (candidate.parentId === workspace.parentId && candidate.repositoryId === workspace.repositoryId)));
}

export function checkoutDetail(
  workspaces: HubWorkspaceSummary[],
  workspace: HubWorkspaceSummary,
): string | null {
  if (sameNamed(workspaces, workspace).length < 2) return null;
  return workspace.path || workspace.id;
}

// The same detail as a row's line 2 shows it: the shortest tail of the path
// that the others of that name do not share (`…/work/api`), as repository
// headings do, so a phone's narrow line keeps the part that tells them
// apart. Accessible names keep the whole path.
export function checkoutDetailShown(
  workspaces: HubWorkspaceSummary[],
  workspace: HubWorkspaceSummary,
): string | null {
  const duplicates = sameNamed(workspaces, workspace);
  if (duplicates.length < 2) return null;
  return distinguishingTails(duplicates.map(entry => entry.path || entry.id))[duplicates.indexOf(workspace)] ?? workspace.path ?? workspace.id;
}

// One checkout state classification shared by the Checkouts row's state word
// (`checkoutStateWord`) and its sort rank (`checkoutRank`), so a row's label
// and ordering can never drift. The running states are exclusive by
// construction: finished requires neither working nor awaiting. Within one
// workspace the order is awaiting, working, finished — unlike the chip's
// ranking across workspaces — because work starting again clears finished.
export type CheckoutStateKind = "missing" | "replaced" | "stopped" | "awaiting" | "working" | "finished" | "idle";

export function classifyCheckoutState(
  workspace: HubWorkspaceSummary,
  activity: WorkspaceActivityMap,
): CheckoutStateKind {
  if (workspace.availability) return workspace.availability;
  if (!workspace.running) return "stopped";
  const facts = activity.get(workspace.id);
  if (!facts?.running) return "idle";
  if (facts.awaiting) return "awaiting";
  if (facts.working) return "working";
  if (facts.finished) return "finished";
  return "idle";
}

// A Checkouts row's state word (line 2). Running and idle needs no word — the
// live dot says it — so the row only speaks when there is something to say.
export type CheckoutStateWord = { text: string; tone: "stopped" | "working" | "awaiting" | "finished" } | null;

// `workspaces` is the Hub list the entry belongs to: a missing registration is
// named a checkout or a folder by the same rule the dashboard uses.
export function checkoutStateWord(
  workspace: HubWorkspaceSummary,
  activity: WorkspaceActivityMap,
  workspaces: readonly HubWorkspaceSummary[],
): CheckoutStateWord {
  switch (classifyCheckoutState(workspace, activity)) {
    case "missing":
      return { text: workspaceIsCheckout(workspace, workspaces) ? "Missing checkout" : "Missing folder", tone: "stopped" };
    case "replaced":
      return { text: "Identity conflict", tone: "stopped" };
    case "stopped":
      return { text: "Stopped", tone: "stopped" };
    case "awaiting":
      return { text: "Awaiting you", tone: "awaiting" };
    case "working":
      return { text: "Working", tone: "working" };
    case "finished":
      return { text: "Finished", tone: "finished" };
    case "idle":
      return null;
  }
}

export function chipBranchLabel(workspaces: HubWorkspaceSummary[], currentId: string): string | null {
  const current = workspaces.find(workspace => workspace.id === currentId);
  if (!current || repositoryTitle(workspaces, currentId) === null) return null;
  return checkoutBranchLabel(current);
}

// Whether the hub's list says the current session runs. Unlisted is
// unknown, not stopped: a forgotten workspace has no session to start, and
// the indicator must not offer one.
export function currentSessionRunning(workspaces: HubWorkspaceSummary[], currentId: string | null): boolean | null {
  const current = workspaces.find(workspace => workspace.id === currentId);
  return current ? current.running : null;
}

// The repository the current workspace belongs to, by name: the status card's
// leading half and the chip's spoken name. The family rule is
// `checkoutRepositoryKey`'s, the one the Checkouts groups use, so the card
// and the groups never disagree. Null outside any repository family, which
// is also what tells the chip it has no branch to name.
export function repositoryTitle(
  workspaces: HubWorkspaceSummary[],
  currentId: string | null,
): string | null {
  const current = workspaces.find(workspace => workspace.id === currentId);
  if (!current) return null;
  const key = checkoutRepositoryKey(workspaces, current);
  return key === null ? null : repositoryName(workspaces, key);
}

// A checkout's current branch, as a label. Detached and unknown are explicit;
// neither is ever guessed to be main.
export function checkoutBranchLabel(workspace: HubWorkspaceSummary): string {
  return workspace.detached ? "Detached HEAD" : workspace.branch || "Branch unknown";
}

const CHECKOUT_STATE_RANK: Record<CheckoutStateKind, number> = {
  awaiting: 0,
  working: 1,
  finished: 2,
  idle: 3,
  stopped: 5,
  missing: 6,
  replaced: 6,
};

// Where a Checkouts row ranks: who needs you first, stopped and unavailable
// last (the order Navigator's board uses).
export function checkoutRank(
  workspace: HubWorkspaceSummary,
  activity: WorkspaceActivityMap,
): number {
  return CHECKOUT_STATE_RANK[classifyCheckoutState(workspace, activity)];
}

// The Checkouts list: every workspace but the current one (the status card
// names it), by rank, then by name, then by id.
export function orderCheckouts(
  workspaces: HubWorkspaceSummary[],
  activity: WorkspaceActivityMap,
  currentId: string | null,
): HubWorkspaceSummary[] {
  return workspaces.filter(workspace => workspace.id !== currentId)
    .map(workspace => ({ workspace, rank: checkoutRank(workspace, activity), name: checkoutName(workspace) }))
    .sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name) || a.workspace.id.localeCompare(b.workspace.id))
    .map(entry => entry.workspace);
}

// The repository family a workspace belongs to, by its main checkout's id: a
// child's parent, or the workspace itself when it is a Git checkout by the
// one rule its row actions use too (workspaceIsCheckout: it can host
// worktrees, has children, or reports a HEAD). Null outside any repository
// family. Read from the Hub's explicit facts, never from names.
// Whether a main checkout can fork (`createWorktree`) is a separate fact:
// + New reads that, not this.
export function checkoutRepositoryKey(workspaces: readonly HubWorkspaceSummary[], workspace: HubWorkspaceSummary): string | null {
  if (workspace.parentId) return workspace.parentId;
  return workspaceIsCheckout(workspace, workspaces) ? workspace.id : null;
}

// A repository family's name: its main checkout's, or the key itself while
// the list does not name the main checkout.
export function repositoryName(workspaces: readonly HubWorkspaceSummary[], key: string): string {
  const main = workspaces.find(workspace => workspace.id === key);
  return main ? workspaceName(main) : key;
}

// The heading of the folders outside any repository family.
export const OTHER_FOLDERS_HEADING = "Other folders";

// `detail` tells apart repositories that share a name: their main
// checkout's path, or its stable id when no path is known. `shortDetail` is
// the shortest tail of it that still tells them apart, for the heading.
export type CheckoutGroup = { key: string | null; name: string; detail: string | null; shortDetail: string | null; workspaces: HubWorkspaceSummary[] };

// The Checkouts list in groups, one per repository (design: "Checkouts by
// repository"). Headings show only when more than one repository is present,
// counting the current checkout's own repository even when it has no other
// row: a list that is all another repository's must say so. Folders outside
// any repository never count toward that, but go last when headings show. The current
// repository's group comes first, then the others by name, then the folders
// outside any repository; rows keep `orderCheckouts`' order within a group.
// `keepCurrent` keeps the current repository's group when it has no other
// row: it still carries the repository's pull requests.
export function groupCheckouts(
  workspaces: HubWorkspaceSummary[],
  activity: WorkspaceActivityMap,
  currentId: string | null,
  options: { keepCurrent?: boolean } = {},
): { headings: boolean; groups: CheckoutGroup[] } {
  const current = workspaces.find(workspace => workspace.id === currentId);
  const currentKey = current ? checkoutRepositoryKey(workspaces, current) : undefined;
  const byKey = new Map<string | null, HubWorkspaceSummary[]>();
  for (const workspace of orderCheckouts(workspaces, activity, currentId)) {
    const key = checkoutRepositoryKey(workspaces, workspace);
    const bucket = byKey.get(key);
    if (bucket) bucket.push(workspace);
    else byKey.set(key, [workspace]);
  }
  const keys = new Set(byKey.keys());
  if (currentKey !== undefined) keys.add(currentKey);
  if (options.keepCurrent && currentKey != null && !byKey.has(currentKey)) byKey.set(currentKey, []);
  const name = (key: string | null) => key === null ? OTHER_FOLDERS_HEADING : repositoryName(workspaces, key);
  const detail = (key: string | null): string | null => {
    if (key === null) return null;
    const own = name(key);
    if (![...keys].some(other => other !== null && other !== key && name(other) === own)) return null;
    return workspaces.find(workspace => workspace.id === key)?.path || key;
  };
  // Other folders always last, also when the current workspace is one of
  // them; then the current repository first.
  const rank = (key: string | null) => key === null ? 2 : key === currentKey ? 0 : 1;
  const details = new Map([...keys].map(key => [key, detail(key)]));
  const shortDetail = (key: string | null): string | null => {
    const own = details.get(key);
    if (own == null) return null;
    const sharing = [...keys].filter(other => details.get(other) != null && name(other) === name(key));
    return distinguishingTails(sharing.map(other => details.get(other)!))[sharing.indexOf(key)]!;
  };
  const groups = [...byKey].map(([key, members]) => ({ key, name: name(key), detail: details.get(key) ?? null, shortDetail: shortDetail(key), workspaces: members }))
    .sort((a, b) => rank(a.key) - rank(b.key) || a.name.localeCompare(b.name) || (a.key ?? "").localeCompare(b.key ?? ""));
  return { headings: [...keys].filter(key => key !== null).length > 1, groups };
}

// The Checkouts list as shown. With headings, one group per repository
// (`groupCheckouts`). Without them (one repository, plain folders beside it
// or not) one flat list in the order of who needs you, across repository and
// folders alike (`orderCheckouts`), each row carrying the repository a search
// matches it by (null for a folder outside any repository).
export type CheckoutsLayout =
  | { headings: true; groups: CheckoutGroup[] }
  | { headings: false; rows: { workspace: HubWorkspaceSummary; repository: string | null }[] };

export function layoutCheckouts(
  workspaces: HubWorkspaceSummary[],
  activity: WorkspaceActivityMap,
  currentId: string | null,
  options: { keepCurrent?: boolean } = {},
): CheckoutsLayout {
  const { headings, groups } = groupCheckouts(workspaces, activity, currentId, options);
  if (headings) return { headings, groups };
  const repository = new Map(groups.flatMap(group => group.workspaces.map(workspace => [workspace.id, group.key === null ? null : group.name] as const)));
  return {
    headings,
    rows: orderCheckouts(workspaces, activity, currentId).map(workspace => ({ workspace, repository: repository.get(workspace.id) ?? null })),
  };
}

// A repository family's pull requests, as the switcher's group for it reads
// them (design: "Pull requests under each repository"): through a running
// checkout of that repository, with that checkout's own credential.
export type RepositoryPullRequests = {
  // The main checkout's id: the group's key.
  key: string;
  name: string;
  // The current workspace's repository: its list is the session's own.
  current: boolean;
  // The running checkout the list is read through, and where View opens a
  // pull request: the main checkout while it runs, else the first running
  // checkout in the Checkouts order. Null while none runs.
  source: { id: string; name: string } | null;
  // What Start starts while none runs (the main checkout, else the first
  // available checkout), with how a start asked for stands. Null while one
  // runs, or when none can run.
  start: { id: string; name: string; state: StartState | null } | null;
};

export function repositoryPullRequests(
  workspaces: HubWorkspaceSummary[],
  activity: WorkspaceActivityMap,
  key: string,
  currentId: string | null,
  startState: (workspaceId: string) => StartState | null = () => null,
): RepositoryPullRequests {
  const members = workspaces.filter(workspace => !workspace.availability && (workspace.id === key || workspace.parentId === key));
  const main = members.find(workspace => workspace.id === key) ?? null;
  const running = orderCheckouts(members, activity, null).filter(workspace => workspace.running);
  const source = main?.running ? main : running[0] ?? null;
  const startTarget = source ? null : main ?? orderCheckouts(members, activity, null)[0] ?? null;
  const current = workspaces.find(workspace => workspace.id === currentId);
  return {
    key,
    name: repositoryName(workspaces, key),
    current: current !== undefined && checkoutRepositoryKey(workspaces, current) === key,
    source: source && { id: source.id, name: checkoutName(source) },
    start: startTarget && { id: startTarget.id, name: checkoutName(startTarget), state: startState(startTarget.id) },
  };
}

export type CheckoutRow = {
  // Line 1: the checkout's pull request (when its branch has one), else its
  // name.
  pullRequest: { number: number; title: string } | null;
  name: string;
  // Line 2: muted facts as shown; `state` is the one state word, if any.
  facts: string[];
  // The same facts in full (a whole path), for the accessible name and
  // the search.
  spokenFacts: string[];
  state: CheckoutStateWord;
  // The status mark: a live dot, a hollow one, or a spinner while busy.
  mark: "live" | "hollow" | "busy";
};

// What one Checkouts row says (design: "What each row shows"). Its
// repository is its group's heading, never a fact on the row.
export function checkoutRow(
  workspaces: HubWorkspaceSummary[],
  workspace: HubWorkspaceSummary,
  activity: WorkspaceActivityMap,
  options: { pullRequest?: { number: number; title: string } | null } = {},
): CheckoutRow {
  const name = checkoutName(workspace);
  const pullRequest = options.pullRequest ?? null;
  const facts: string[] = [];
  // A Git checkout's branch, unless line 1 already is it (a pull request on
  // line 1 leaves the branch to line 2).
  if (checkoutRepositoryKey(workspaces, workspace) !== null) {
    const branch = checkoutBranchLabel(workspace);
    if (pullRequest !== null || branch !== name) facts.push(branch);
  }
  const spokenFacts = [...facts];
  const detail = checkoutDetail(workspaces, workspace);
  if (detail !== null) {
    facts.push(checkoutDetailShown(workspaces, workspace)!);
    spokenFacts.push(detail);
  }
  const state = checkoutStateWord(workspace, activity, workspaces);
  const mark = !workspace.running || workspace.availability ? "hollow" : state?.tone === "working" ? "busy" : "live";
  return { pullRequest, name, facts, spokenFacts, state, mark };
}

// Folds an activity update into the hub state list: `running` is the fact
// the two sources share, and the chip's dot reads the list. Unknown
// workspaces are left to the caller (a refetch of the list adds them).
export function applyWorkspaceActivity(
  workspaces: HubWorkspaceSummary[],
  ws: string,
  activity: WorkspaceActivity,
): HubWorkspaceSummary[] {
  return workspaces.map(workspace => (
    workspace.id === ws && workspace.running !== activity.running
      ? { ...workspace, running: activity.running }
      : workspace
  ));
}

// A list answer replaces the folded list, but the stream's word can be newer
// than it: activity reported after the answer was asked for (`reportedAt`
// above `reportsBefore`, the report count when the request went out) is
// kept for every row, so a checkout that started meanwhile is not shown
// stopped (and offered Remove from Uatu) by a slow answer. The current
// workspace also keeps the stream's word that its child is gone, however
// old: the list says running for as long as a stop is in progress, and the
// chip must not blink live meanwhile.
export function foldNewerActivity(
  workspaces: HubWorkspaceSummary[],
  activity: WorkspaceActivityMap,
  reportedAt: ReadonlyMap<string, number>,
  reportsBefore: number,
  currentId: string | null,
): HubWorkspaceSummary[] {
  let folded = workspaces;
  for (const [ws, facts] of activity) {
    const newer = (reportedAt.get(ws) ?? 0) > reportsBefore;
    if (newer || (ws === currentId && !facts.running)) folded = applyWorkspaceActivity(folded, ws, facts);
  }
  return folded;
}

// What the collapsed chip's badge says about OTHER workspaces
// (SwitcherBadge, switcher-model.ts). Counts only workspaces the hub list has: the stream never reports a
// workspace being forgotten, so activity for one the list no longer names is
// left over from before and must not claim anything. Each workspace counts
// by the state its Checkouts row shows (classifyCheckoutState), so a
// workspace a newer list says stopped or unavailable is no badge however its
// older activity reads: the badge and the rows cannot disagree.
export function switcherBadge(
  workspaces: HubWorkspaceSummary[],
  activity: WorkspaceActivityMap,
  currentId: string | null,
): SwitcherBadge {
  let awaiting = 0;
  let finished = 0;
  let working = 0;
  for (const workspace of workspaces) {
    if (workspace.id === currentId) continue;
    const state = classifyCheckoutState(workspace, activity);
    if (state === "awaiting") awaiting += 1;
    else if (state === "working") working += 1;
    else if (state === "finished") finished += 1;
  }
  if (awaiting > 0) return { kind: "awaiting", count: awaiting };
  if (finished > 0) return { kind: "finished", count: finished };
  if (working > 0) return { kind: "working", count: working };
  return null;
}
