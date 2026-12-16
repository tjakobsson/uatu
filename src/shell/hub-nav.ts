// The Hub's part of the workspace switcher (shell/switcher.ts). When the SPA
// is served through a uatu hub (base path /s/<id>/, hub APIs answering at
// the origin root), this reads the Hub's workspace list and the brokered
// activity, and gives the switcher what it says about them: the status
// card's facts and Start, the badge, the Checkouts rows (two lines each,
// ordered by who needs you, grouped under repository headings when there is
// more than one repository; the current workspace is the status card, not
// a row), each row's `More actions` menu (Delete worktree, Remove from Uatu,
// Retry refresh, as the Hub's state allows), `+ New` for the current
// repository, the footer's Hub links, and what each repository group's pull
// requests need: its checkouts, worktree source, a Start that stays on this
// page, and a way to open a pull request in another workspace.
// Everywhere else — a source run, the e2e harness — the page carries no
// Hub marker (`<meta name="uatu-hub">`, which the Hub's proxy adds) or the
// base path is "/", and nothing registers.
//
// The facts are live: the brokered stream's `activity` topic
// (shell/live-channel.ts) says, for every workspace the user may access,
// whether its session is running, whether an agent is working in it,
// whether an interaction awaits the user, and whether work there finished
// since this user last viewed its chat. The collapsed chip and the touch
// button carry a badge while another workspace is waiting on the user, a
// distinct one while work finished unviewed, both distinct from mere agent
// activity; the open switcher names each workspace's state and updates in
// place. Nothing here reveals conversation content or titles — the topic
// carries four booleans and a workspace id. The one write back is the
// viewed acknowledgement: while this page has the chat in view and its own
// workspace reads finished, it tells the hub, which clears the mark for
// this user on every device.
//
// The hub's URLs here are origin-rooted, NOT appUrl()-based: they belong to
// the hub (outside the session's base path), so they go through hubUrl().
// The viewed acknowledgement is the exception: it is a session-path route
// the hub answers itself (`/s/<ws>/api/activity-viewed`), so it goes through
// appUrl() like any other session URL.

import { CHAT_SURFACE_ACTIVE_EVENT, chatSurfaceInView } from "../chat/surface-visibility";
import { appBasePath, appUrl, hubUrl, hubWorkspaceUrl, isHubPage, workspaceIdFromBasePath } from "../shared/app-url";
import { HUB_WORKSPACE_PATH_META } from "../shared/hub-return";
import type { WorkspaceActivity } from "../shared/live-protocol";
import { AttentionNotices, renderAttentionNotices } from "./attention-notice";
import {
  applyWorkspaceActivity,
  checkoutName,
  checkoutBranchLabel,
  checkoutRepositoryKey,
  checkoutStateWord,
  chipBranchLabel,
  currentSessionRunning,
  foldNewerActivity,
  repositoryPullRequests,
  repositoryTitle,
  switcherBadge,
  workspaceName,
  type HubWorkspaceSummary,
  type WorkspaceActivityMap,
} from "./checkout-model";
import { trackHubLocation } from "./hub-return";
import { noteViewIntent } from "./view-intent";
import { awaitConfirmedLive, holdManualReload, liveChannel } from "./live";
import { setCurrentSessionRunning } from "./session-running";
import { refreshSwitcher, registerSwitcherHub, type SwitcherHub, type SwitcherHubFacts } from "./switcher";
import { switcherBadgeLabel, type StartState } from "./switcher-model";
import { createCheckoutsView } from "./switcher-checkouts";
import { watchWorktreeInventory, WORKTREES_CHANGED_EVENT } from "./worktree-live";

export { workspaceIdFromBasePath, type HubWorkspaceSummary, type WorkspaceActivityMap };

// Whether a failed switcher start is the locked-credential rejection from
// credential-context resolution — normal after a Hub restart, when every
// encrypted assigned credential starts locked. The switcher has no masked
// passphrase surface, so this failure routes to the dashboard's
// credential-aware start flow instead of dead-ending at "start failed".
export function startFailureNeedsHubUnlock(message: string): boolean {
  return /locked|unlock/i.test(message);
}

// One start, shared by the switcher's rows and the connection indicator.
// Asks the hub to start the workspace's session; the caller decides what
// happens after. A locked-credential refusal is handed to the dashboard's
// credential-aware start flow, which has the passphrase surface this page
// lacks — the navigation happens here so both callers behave alike.
//
// A start of the CURRENT workspace also owns the page's way back to
// `Connected`: the wait for the channel to confirm live is armed before the
// hub is asked (a quick start confirms before the answer lands), and the
// manual recovery's reload fallback is held until that wait settles, so a
// recovery requested meanwhile — from the indicator, from Chat's Reconnect —
// cannot reload the page whose state the in-place start preserves. Both
// live here so every caller gets them. `confirmed` is that wait.
export type WorkspaceStartOutcome =
  | { ok: true; confirmed: Promise<"live" | "timeout" | "cancelled"> }
  | { ok: false; unlock: true }
  | { ok: false; unlock: false; message: string };

// Every navigation the switcher performs goes through here, so a test can
// observe one without a `window.location`.
let hubNavigation = (href: string): void => { window.location.href = href; };

// Test seam: an injected navigation. `null` restores the default.
export function installHubNavigationForTests(navigate: ((href: string) => void) | null): void {
  hubNavigation = navigate ?? (href => { window.location.href = href; });
}

// How long the switcher waits between re-reads of the hub list while the
// stream says the current session is not running but the list still says it
// is (see `reconcileStop` in initHubNav). The first read is immediate.
export const STOP_RECONCILE_DELAYS_MS: readonly number[] = [0, 500, 1_000, 2_000, 4_000, 8_000];

let reconcileDelays: readonly number[] = STOP_RECONCILE_DELAYS_MS;
let reconcileTimer: ReturnType<typeof setTimeout> | null = null;

// Test seam: a faster schedule, and a way to cancel a pending re-read so
// one test's timer cannot read another test's hub. `null` restores defaults.
export function installStopReconcileForTests(delays: readonly number[] | null): void {
  reconcileDelays = delays ?? STOP_RECONCILE_DELAYS_MS;
  if (reconcileTimer !== null) {
    clearTimeout(reconcileTimer);
    reconcileTimer = null;
  }
}

export async function startWorkspaceSession(workspaceId: string): Promise<WorkspaceStartOutcome> {
  const current = workspaceId === workspaceIdFromBasePath(appBasePath());
  const wait = current ? awaitConfirmedLive() : null;
  // The hold lasts exactly as long as the wait, however the request fares:
  // a stalled answer must not keep the page's recovery from reloading once
  // the wait has run out, and a refusal cancels the wait.
  if (wait) {
    const releaseReload = holdManualReload();
    void wait.outcome.finally(releaseReload);
  }
  const refuse = (outcome: Exclude<WorkspaceStartOutcome, { ok: true }>): WorkspaceStartOutcome => {
    wait?.cancel();
    return outcome;
  };
  let response: Response;
  try {
    response = await fetch(hubUrl(`/api/hub/sessions/${encodeURIComponent(workspaceId)}/start`), { method: "POST" });
  } catch {
    return refuse({ ok: false, unlock: false, message: "start failed" });
  }
  if (response.ok) {
    return { ok: true, confirmed: wait ? wait.outcome : Promise.resolve("live" as const) };
  }
  const body = (await response.json().catch(() => ({}))) as { error?: unknown };
  const message = typeof body.error === "string" && body.error !== "" ? body.error : `start failed (${response.status})`;
  if (startFailureNeedsHubUnlock(message)) {
    hubNavigation(hubUrl("/"));
    return refuse({ ok: false, unlock: true });
  }
  return refuse({ ok: false, unlock: false, message });
}

export type HubStateSummary = {
  workspaces: HubWorkspaceSummary[];
  worktreeApi?: string;
};

// The Hub publishes assignment names per role; the dialog shows them as one
// readable value, or omits the field so it reads "none".
function credentialSummary(value: unknown): { authentication?: string; signing?: string } {
  const record = value as { authentication?: unknown; signing?: unknown } | null | undefined;
  const join = (list: unknown) => Array.isArray(list)
    ? list.filter((name): name is string => typeof name === "string" && name !== "").join(", ")
    : "";
  const authentication = join(record?.authentication);
  const signing = join(record?.signing);
  return {
    ...(authentication === "" ? {} : { authentication }),
    ...(signing === "" ? {} : { signing }),
  };
}

export function parseHubState(payload: unknown): HubStateSummary | null {
  const record = payload as { workspaces?: unknown; worktreeApi?: unknown } | null;
  const workspaces = record?.workspaces;
  if (!Array.isArray(workspaces)) {
    return null;
  }
  return {
    ...(typeof record?.worktreeApi === "string" ? { worktreeApi: record.worktreeApi } : {}),
    workspaces: workspaces
      .filter(
        (entry): entry is { id: string; running: boolean; displayName?: unknown; path?: unknown; parentId?: unknown; repositoryId?: unknown; branch?: unknown; detached?: unknown; availability?: unknown; sourceRef?: unknown; ownership?: unknown; createWorktree?: unknown; credentialAssignments?: unknown } =>
          typeof entry === "object" &&
          entry !== null &&
          typeof (entry as { id?: unknown }).id === "string" &&
          typeof (entry as { running?: unknown }).running === "boolean",
      )
      .map(entry => ({
        id: entry.id,
        displayName: typeof entry.displayName === "string" && entry.displayName !== "" ? entry.displayName : entry.id,
        path: typeof entry.path === "string" ? entry.path : "",
        running: entry.running,
        ...(typeof entry.parentId === "string" ? { parentId: entry.parentId } : {}),
        ...(typeof entry.repositoryId === "string" ? { repositoryId: entry.repositoryId } : {}),
        ...(typeof entry.branch === "string" ? { branch: entry.branch } : {}),
        ...(typeof entry.sourceRef === "string" && entry.sourceRef !== "" ? { sourceRef: entry.sourceRef } : {}),
        ...(entry.ownership === "main" || entry.ownership === "uatu" || entry.ownership === "external" || entry.ownership === "uncertain"
          ? { ownership: entry.ownership }
          : {}),
        ...(entry.detached === true ? { detached: true } : {}),
        ...(entry.availability === "missing" || entry.availability === "replaced" ? { availability: entry.availability } : {}),
        ...(entry.createWorktree === true ? { createWorktree: true } : {}),
        ...credentialSummary(entry.credentialAssignments),
      })),
  };
}

// One read of the Hub's list. Without one, `transient` says whether asking
// again may help: no answer at all, or a Hub that is busy or failing, as
// opposed to an origin that is no Hub (a 404, or an answer that is not the
// Hub's list).
type HubStateProbe = { state: HubStateSummary } | { state: null; transient: boolean };

async function probeHubState(): Promise<HubStateProbe> {
  let response: Response;
  try {
    response = await fetch(hubUrl("/api/hub/state"));
  } catch {
    return { state: null, transient: true };
  }
  if (!response.ok) {
    return { state: null, transient: response.status >= 500 || response.status === 408 || response.status === 429 };
  }
  const state = parseHubState(await response.json().catch(() => null));
  return state === null ? { state: null, transient: false } : { state };
}

async function fetchHubState(): Promise<HubStateSummary | null> {
  return (await probeHubState()).state;
}

// How long the page waits before asking again after a first Hub read that
// failed transiently; the last delay repeats until the Hub answers.
export const HUB_PROBE_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];

export function initHubNav(): void {
  const control = document.querySelector<HTMLDivElement>("#hub-control");
  if (!control) {
    return;
  }

  const currentId = workspaceIdFromBasePath(appBasePath());
  if (currentId === null || !isHubPage()) {
    return;
  }

  let latest: HubWorkspaceSummary[] = [];
  let worktreeApi: string | undefined;
  const activity = new Map<string, WorkspaceActivity>();
  // What the hub's list last said about the current session, apart from
  // `latest`, which folds the stream's activity in. `Stopped` is asserted
  // from this, never from a fold.
  let listedRunning: boolean | null = null;
  // Activity reports, counted, and the count each workspace was last
  // reported at: what tells a list answer from a report newer than it.
  let reports = 0;
  const reportedAt = new Map<string, number>();
  // Questions raised in other workspaces while this page is open
  // (src/shell/attention-notice.ts). Named as the switcher names them.
  const renderNotices = () => renderAttentionNotices(document, attention.notices(), {
    label: ws => {
      const workspace = latest.find(entry => entry.id === ws);
      return workspace ? checkoutName(workspace) : ws;
    },
    dismiss: ws => attention.dismiss(ws),
  });
  const attention = new AttentionNotices(currentId, renderNotices);

  // What a stopped row's start is up to, by workspace id: the rows are
  // re-rendered whenever the list or the stream changes, so a row's own
  // node cannot carry it. Cleared once the workspace runs.
  const rowStart = new Map<string, StartState>();

  // A start of `workspace` from the switcher: a row, the status card, or Go
  // to its worktree (a pull request's). Only
  // a successful start of ANOTHER workspace navigates:
  // the current one is already on screen, and its page recovers from the
  // stream once the session is back (the connection indicator offers the
  // same start).
  const startAndGo = (workspace: HubWorkspaceSummary) => {
    if (rowStart.get(workspace.id) === "starting") return;
    rowStart.set(workspace.id, "starting");
    refreshSwitcher();
    void startWorkspaceSession(workspace.id).then(outcome => {
      if (outcome.ok) {
        if (workspace.id !== currentId) {
          rowStart.delete(workspace.id);
          hubNavigation(hubWorkspaceUrl(workspace.id));
          refreshSwitcher();
          return;
        }
        // The current session stays `Starting…` until the Hub reports it
        // running (applyListedRunning and the activity report clear it), so
        // the card never offers Start again in between. Only a wait that
        // ends without the page going live gives Start back.
        void outcome.confirmed.then(result => {
          if (result === "live" || rowStart.get(currentId) !== "starting") return;
          rowStart.delete(currentId);
          refreshSwitcher();
        });
        return;
      }
      rowStart.set(workspace.id, outcome.unlock ? "unlock" : "failed");
      // The row may have been re-rendered meanwhile; say it on whichever
      // node the switcher shows now.
      refreshSwitcher();
    });
  };

  const facts = (): SwitcherHubFacts => {
    const current = latest.find(entry => entry.id === currentId);
    const repository = repositoryTitle(latest, currentId);
    const branch = chipBranchLabel(latest, currentId);
    const badge = switcherBadge(latest, activity, currentId);
    return {
      repository,
      name: branch ?? (current ? checkoutName(current) : currentId),
      branchLike: branch !== null,
      running: listedRunning,
      // From the folded list: the stream's word that the child is gone
      // dims the dot before the list confirms the stop.
      live: currentSessionRunning(latest, currentId) === true,
      badge,
      badgeLabel: switcherBadgeLabel(badge),
      start: rowStart.get(currentId) ?? null,
      unavailable: current?.availability ? checkoutStateWord(current, activity, latest)?.text ?? null : null,
    };
  };

  const checkoutsView = createCheckoutsView({
    workspaces: () => latest,
    activity: () => activity,
    currentId: () => currentId,
    worktreeApi: () => worktreeApi,
    rowStart: () => rowStart,
    startAndGo,
    refreshHubState: () => refreshHubState(),
  });

  const hubPart: SwitcherHub = {
    facts,
    renderCheckouts: checkoutsView.renderCheckouts,
    newControl: checkoutsView.newControl,
    ownsPopup: checkoutsView.ownsPopup,
    closePopup: checkoutsView.closePopup,
    startCurrent: () => {
      const current = latest.find(entry => entry.id === currentId);
      if (current) startAndGo(current);
    },
    // A repository's checkout of `branch` (a pull request's), if any: the
    // current repository's, or the one whose main checkout is `repositoryKey`.
    findCheckout: (branch, repositoryKey) => {
      const mainId = repositoryKey ?? checkoutsView.mainCheckout()?.id;
      if (!mainId) return null;
      const match = latest.find(entry => (entry.id === mainId || entry.parentId === mainId) && entry.branch === branch && !entry.detached);
      if (!match) return null;
      const state = checkoutStateWord(match, activity, latest);
      return { id: match.id, label: checkoutBranchLabel(match), current: match.id === currentId, state: state?.text ?? null, tone: state?.tone ?? null };
    },
    goTo: id => {
      const workspace = latest.find(entry => entry.id === id);
      if (!workspace || workspace.availability) return;
      if (workspace.running) hubNavigation(hubWorkspaceUrl(workspace.id));
      else startAndGo(workspace);
    },
    repositoryName: repositoryKey => {
      const main = repositoryKey ? latest.find(entry => entry.id === repositoryKey) : checkoutsView.mainCheckout();
      return main ? workspaceName(main) : repositoryKey ?? "this repository";
    },
    // A pull request checkout is created from the main checkout (the current
    // repository's, or `repositoryKey`'s), through the Hub's published
    // worktree family (shell/pull-request-checkout.ts).
    worktreeSource: repositoryKey => {
      const main = repositoryKey ? latest.find(entry => entry.id === repositoryKey) : checkoutsView.mainCheckout();
      return worktreeApi && main?.createWorktree ? { api: worktreeApi, sourceId: main.id } : null;
    },
    currentRepositoryKey: () => {
      const current = latest.find(entry => entry.id === currentId);
      return current ? checkoutRepositoryKey(latest, current) : null;
    },
    // A repository group's pull request facts as the Hub's list says them
    // now (its source, its Start), or null when no such group is listed.
    pullRequestRepository: key => latest.some(entry => entry.id === key || entry.parentId === key)
      ? repositoryPullRequests(latest, activity, key, currentId, id => rowStart.get(id) ?? null)
      : null,
    // A repository group's Start, which lists its pull requests: the session
    // starts and the page stays; the Hub's report that it runs re-renders
    // the group, which then reads the list.
    startForPullRequests: id => {
      const workspace = latest.find(entry => entry.id === id);
      if (!workspace || workspace.availability || rowStart.get(id) === "starting") return;
      rowStart.set(id, "starting");
      refreshSwitcher();
      void startWorkspaceSession(id).then(outcome => {
        if (!outcome.ok) {
          rowStart.set(id, outcome.unlock ? "unlock" : "failed");
          refreshSwitcher();
          return;
        }
        // `Starting…` until the list read after the start says it runs.
        void refreshHubState().finally(() => {
          rowStart.delete(id);
          refreshSwitcher();
        });
      });
    },
    // View a pull request in another workspace: that workspace's page on it,
    // its Preview in front (view-intent.ts).
    openPullRequestIn: (id, number) => {
      const url = `${hubWorkspaceUrl(id)}?pr=${number}`;
      noteViewIntent(url);
      hubNavigation(url);
    },
    footerLinks: () => [
      { label: "Hub dashboard", href: hubUrl("/") },
      { label: "Settings", href: hubUrl("/settings") },
    ],
    refresh: () => { void refreshHubState(); },
  };

  // Every refresh of the hub list goes through here. The list is the
  // authority on which workspaces exist, so activity for any it no longer
  // names is dropped: the stream never says a workspace was forgotten, and a
  // stream reopened afterwards simply leaves it out of its snapshot. Two
  // races are guarded. An answer issued before one already applied describes
  // an older hub and must not put back what the newer list dropped. And
  // activity reported while a request was out is kept even when its answer
  // does not list the workspace: that answer may predate it.
  let requested = 0;
  let applied = 0;
  let outstanding = 0;
  const isListed = (ws: string) => latest.some(workspace => workspace.id === ws);
  // The list is the authority on whether the current session runs: it is
  // what the shell's `Stopped` state and the manual recovery's no-reload
  // rule are keyed on, so it is published only from the hub's own answer
  // (and from a running report, which is never stale the wrong way).
  // A list answer speaks for the moment it was asked. A running report for
  // the current workspace that arrived after that (`reportsBefore` is the
  // report count when the request went out) is newer than the answer, and
  // the hub only reports running for a session in its table: the answer
  // must not put the fact back to stopped. Boot's probe has no earlier
  // reports to defer to.
  const applyListedRunning = (workspaces: HubWorkspaceSummary[], reportsBefore = -1) => {
    const listed = currentSessionRunning(workspaces, currentId);
    const facts = activity.get(currentId);
    const newerRunning = facts?.running === true && (reportedAt.get(currentId) ?? 0) > reportsBefore;
    listedRunning = listed === false && newerRunning ? true : listed;
    if (listedRunning === true) rowStart.delete(currentId);
    setCurrentSessionRunning(listedRunning);
  };
  // Resolves whether the hub answered.
  const refreshHubState = async (): Promise<boolean> => {
    const request = ++requested;
    const reportsBefore = reports;
    outstanding += 1;
    const fresh = await fetchHubState().finally(() => { outstanding -= 1; });
    if (fresh === null) {
      resumeReconcile();
      return false;
    }
    if (request < applied) {
      resumeReconcile();
      return true;
    }
    applied = request;
    latest = foldNewerActivity(fresh.workspaces, activity, reportedAt, reportsBefore, currentId);
    worktreeApi = fresh.worktreeApi;
    for (const ws of [...activity.keys()]) {
      if (!isListed(ws) && (reportedAt.get(ws) ?? 0) <= reportsBefore) {
        activity.delete(ws);
        reportedAt.delete(ws);
        attention.forget(ws);
      }
    }
    // A rename reaches the notices' labels too.
    if (attention.notices().length) renderNotices();
    applyListedRunning(fresh.workspaces, reportsBefore);
    refreshSwitcher();
    resumeReconcile();
    return true;
  };

  // Activity named a workspace the list lacks (one registered since the
  // last read): read the list again, and again while an answer still lacks
  // one reported after that request went out. The next answer lists it or,
  // no longer predating the report, prunes it.
  window.addEventListener(WORKTREES_CHANGED_EVENT, () => { void refreshHubState(); });
  let refreshPending = false;
  const refreshForUnlisted = () => {
    if (refreshPending || [...activity.keys()].every(isListed)) return;
    refreshPending = true;
    void refreshHubState().then(answered => {
      refreshPending = false;
      if (answered) refreshForUnlisted();
    });
  };

  // The stream said the current workspace is not running. That is also what
  // it says for a running session whose child is momentarily unreachable,
  // so `Stopped` is asserted only from the list — and the list lags a stop:
  // the child is gone (and the stream says so) before the hub's session
  // table records the stop, so a read in that window still says running,
  // and the table's later change repeats a value the stream already sent.
  // While the two disagree the list is re-read on a short backoff, until it
  // says stopped, the stream says running again, or the schedule runs out
  // (an unreachable child of a running session: `Reconnecting` is right,
  // and the next reconnect, menu open, or page-cache restore reads again).
  // An answer already on its way counts as a read.
  let reconcileAttempt = 0;
  // Set while the reconcile is waiting for a read it did not issue; that
  // read's settling resumes it, whatever it answered.
  let reconcileWaiting = false;
  const disagree = () => activity.get(currentId)?.running === false && listedRunning === true;
  const reconcileStop = () => {
    if (reconcileTimer !== null || reconcileWaiting) return;
    if (!disagree()) {
      reconcileAttempt = 0;
      return;
    }
    const delay = reconcileDelays[reconcileAttempt];
    if (delay === undefined) {
      reconcileAttempt = 0;
      return;
    }
    reconcileAttempt += 1;
    reconcileTimer = setTimeout(() => {
      reconcileTimer = null;
      if (!disagree()) {
        reconcileAttempt = 0;
        return;
      }
      if (outstanding > 0) {
        // A read is on its way: its answer counts as this attempt's. The
        // slot is given back so a slow answer does not use up the schedule.
        reconcileAttempt -= 1;
        reconcileWaiting = true;
        return;
      }
      void refreshHubState().then(reconcileStop);
    }, delay);
  };
  const resumeReconcile = () => {
    if (!reconcileWaiting) return;
    reconcileWaiting = false;
    reconcileStop();
  };

  // Everything that needs the Hub starts on its first answer: the switcher,
  // the Back location, the live facts and the re-reads on reconnect and
  // page-cache restore.
  const startHubPart = (state: HubStateSummary) => {
    latest = state.workspaces;
    applyListedRunning(state.workspaces);
    worktreeApi = state.worktreeApi;
    registerSwitcherHub(hubPart);
    // Where this page is, for the Hub dashboard's and Settings' Back control.
    // Pinned to the folder that served this HTML response (meta uatu-hub-path,
    // falling back to the initial list answer when absent): if another tab
    // forgets this workspace and reuses its slug for a different folder even
    // before the first state read, this stale tab never writes Back with the
    // replacement's path.
    const servedPath = document.querySelector(`meta[name="${HUB_WORKSPACE_PATH_META}"]`)?.getAttribute("content") ?? "";
    const initialPath = servedPath || state.workspaces.find(entry => entry.id === currentId)?.path || "";
    trackHubLocation(currentId, () => {
      if (initialPath === "") return null;
      const current = latest.find(entry => entry.id === currentId);
      if (!current || current.path !== initialPath) return null;
      return { name: workspaceName(current), path: initialPath };
    });

    // A Hub that serves worktree operations publishes inventory
    // invalidations on the page's existing live stream. The real Hub and the
    // isolated review host are told apart by nothing but this state field:
    // the same switcher code runs against both.
    if (worktreeApi) watchWorktreeInventory(liveChannel(), window);

    // The viewed acknowledgement. Posted when this workspace reads finished
    // and the chat is in view — on the activity update that says so, or on
    // the chat surface coming into view while it says so. Once per finished
    // state: the hub's answer to the POST is an update with finished
    // cleared, which re-arms it; a failed POST re-arms it too, so the next
    // cue retries. Never more than one in flight. Only a hub page reaches
    // here, so a page without a hub never posts.
    //
    // A cue that lands while a POST is in flight is not dropped: the hub's
    // clearing update can arrive before the POST's own answer, and a new
    // turn can finish in that gap too, after which nothing else would cue
    // while the user simply keeps looking. So a successful POST checks once
    // more on settling. A failed one does not: it has re-armed for the next
    // cue, and checking at once would turn a hub that keeps refusing into a
    // tight loop of POSTs.
    let viewedPosted = false;
    let viewedInFlight = false;
    const maybeAcknowledgeViewed = () => {
      if (viewedPosted || viewedInFlight) return;
      if (!activity.get(currentId)?.finished) return;
      if (!chatSurfaceInView()) return;
      viewedPosted = true;
      viewedInFlight = true;
      void fetch(appUrl("/api/activity-viewed"), { method: "POST" })
        .then(response => response.ok, () => false)
        .then(ok => {
          viewedInFlight = false;
          if (!ok) {
            viewedPosted = false;
            return;
          }
          maybeAcknowledgeViewed();
        });
    };
    document.addEventListener(CHAT_SURFACE_ACTIVE_EVENT, maybeAcknowledgeViewed);

    // Live facts from the stream. The channel replays the latest facts per
    // workspace as this registers, so the snapshot the hub sent while the
    // probe was in flight is not lost. A workspace the list does not know
    // (one registered since the probe) triggers a list refresh; the activity
    // is kept meanwhile so the badge is right as soon as the entry exists.
    liveChannel().onActivity((ws, facts) => {
      reports += 1;
      reportedAt.set(ws, reports);
      activity.set(ws, facts);
      latest = applyWorkspaceActivity(latest, ws, facts);
      attention.report(ws, facts);
      // Before the chip and menu render: the current row reads the fact.
      if (ws === currentId) {
        // A running report is the hub's own: the feed only says so for a
        // session in its table.
        if (facts.running) {
          listedRunning = true;
          rowStart.delete(currentId);
          setCurrentSessionRunning(true);
        } else {
          reconcileStop();
        }
        if (!facts.finished) viewedPosted = false;
        maybeAcknowledgeViewed();
      }
      refreshSwitcher();
      refreshForUnlisted();
    });

    // A replacement stream (after the page was hidden and shown again, the
    // connection was lost and regained, or the hub restarted) cannot tell
    // the page what happened to the list while it held none: a workspace
    // forgotten meanwhile is simply absent from its snapshot, and nothing
    // says it went. Re-read the list as each replacement says hello, not
    // when the stream is confirmed live: a stopped current workspace leaves
    // the document topic unavailable, so the stream would never count as
    // live. The page's first stream is skipped, since the probe above read
    // the list. The hub writes hello before any envelope, so the request goes
    // out before the new snapshot is dispatched. Whether its answer lands
    // before or after the snapshot, it drops only activity reported before
    // it was asked (see refreshHubState).
    liveChannel().onStreamOpened(stream => {
      if (stream.replacement) void refreshHubState();
    });

    // A back/forward-cache restore revives this page exactly as it was —
    // possibly for a session that was stopped in the meantime. Re-fetch so
    // the chip tells the truth before the user opens the switcher.
    window.addEventListener("pageshow", event => {
      if (!event.persisted) {
        return;
      }
      void refreshHubState();
    });
  };

  // One probe decides hub-ness; only a hub origin answers this at the root.
  // A probe that got no answer, or a busy or failing Hub's, is asked again
  // on a backoff, so a transient failure at load does not leave this page
  // without the switcher until a reload.
  let probeAttempt = 0;
  const probe = () => {
    void probeHubState().then(read => {
      if (read.state !== null) {
        startHubPart(read.state);
        return;
      }
      if (!read.transient) return;
      const delays = HUB_PROBE_RETRY_DELAYS_MS;
      setTimeout(probe, delays[Math.min(probeAttempt, delays.length - 1)]);
      probeAttempt += 1;
    });
  };
  probe();
}
