// The page's one view of GitHub pull request data: the summary for the
// active repository and the details loaded so far. The Pull request pane
// (src/sidebar/pull-request-pane.ts) and the PR preview
// (src/preview/pull-request-view.ts) both read it and re-render on change,
// so a write made in one surface shows in the other without a second fetch.
//
// Refresh policy (design D6): event-driven, with no timer. The summary is read
// when the repository's branch or HEAD changes, when a pull request view
// opens, when the window gets focus or the page becomes visible again (at
// most once per FOCUS_REFRESH_MS), and on manual refresh or Retry; each
// write answers the pull request's fresh detail. The pull requests on screen
// (`watch`) are re-read with it. Never on file-content events.

import type { GithubOff, GithubSummary, PullRequestDetail, PullRequestList, PullRequestRevision, PullRequestWriteResult } from "../shared/github-contract";
import type { RepositorySnapshot } from "../shared/types";
import { githubApi, GithubRequestError } from "./client";
import { pullRequestRepository } from "../shared/github-contract";

export { pullRequestRepository };

// The outcome of the last Retry while GitHub was stale.
export type RetryState =
  | { status: "running" }
  | { status: "done"; at: number; recovered: boolean };

export type PullRequestStoreState = {
  repositoryId: string | null;
  // Branch facts of the repository, for "No pull request for <branch>".
  branch: string | null;
  // False once the session said it serves no GitHub, or that the repository
  // isn't on GitHub.
  enabled: boolean | null;
  summary: GithubSummary | null;
  loading: boolean;
  error: string | null;
  retry: RetryState | null;
};

type Listener = () => void;

// The pull request the workspace shows: one picked from the open pull
// requests, or (with no pick) the checked-out branch's own. Picking the
// branch's own is the same as no pick, so a scoped number is always some
// other pull request.
export function scopedPullRequestNumber(selected: number | null, branchNumber: number | null): number | null {
  return selected !== null && selected !== branchNumber ? selected : null;
}

// Focus and visibility changes come in bursts (switching windows, a tab
// coming back): they refresh at most this often.
// One of the workspace's Git repositories, as the repository selector names
// it: the GitHub repository (`owner/name`) once a summary has said it, else
// its local label.
export type PullRequestRepositoryOption = { id: string; label: string; github: string | null };

export type PullRequestPreviewParams = {
  repositoryId: string;
  number: number;
  // "file" is the pull request file view (`path=`), a changed or unchanged
  // file at the pull request's head (or its base, `rev=base`).
  tab?: "conversation" | "files" | "file";
  // A file to scroll to on Files changed, or a review thread to scroll to
  // and focus there (it wins over a file).
  file?: string;
  thread?: string;
  path?: string;
  rev?: PullRequestRevision;
};

// `?pr=<n>` names a pull request of the workspace's pull request repository
// (`defaultRepositoryId`); `repository=<id>` may name it outright, as older
// URLs and the commit preview's do. Null without a usable number, or with no
// repository to read it from. `path=` opens the file view (and wins over a
// `tab=`).
export function pullRequestPreviewParams(params: URLSearchParams, defaultRepositoryId: string | null): PullRequestPreviewParams | null {
  const named = params.get("repository");
  const repositoryId = named && named.trim() ? named : defaultRepositoryId;
  const pr = params.get("pr");
  if (!repositoryId || !pr || !/^\d{1,9}$/.test(pr) || Number(pr) < 1) return null;
  const path = params.get("path");
  if (path && path.trim() && path.length <= 4096) {
    return { repositoryId, number: Number(pr), tab: "file", path, rev: params.get("rev") === "base" ? "base" : "head" };
  }
  const tab = params.get("tab") === "files" ? "files" : "conversation";
  const file = tab === "files" ? params.get("file") ?? undefined : undefined;
  const thread = tab === "files" ? params.get("thread") ?? undefined : undefined;
  return { repositoryId, number: Number(pr), tab, ...(file ? { file } : {}), ...(thread ? { thread } : {}) };
}

export const FOCUS_REFRESH_MS = 15_000;

// A finished Retry's outcome describes the availability state it ran in
// ("the rate limit still holds"): once GitHub's status changes (another
// outage, a recovery), it no longer does, so it goes. A Retry still running
// keeps going; its own answer replaces it.
export function retryAfterSummary(retry: RetryState | null, previous: GithubSummary["status"] | null, next: GithubSummary["status"]): RetryState | null {
  if (!retry || retry.status === "running") return retry;
  return previous === next ? retry : null;
}

// GitHub answered that the repository has no such pull request, so asking
// again won't help. Any other 404 (a repository not found or not visible to
// the credential, GitHub not enabled) keeps its Retry.
export function pullRequestMissing(error: unknown): boolean {
  return error instanceof GithubRequestError && error.status === 404 && error.state === "missing";
}

export class PullRequestStore {
  state: PullRequestStoreState = { repositoryId: null, branch: null, enabled: null, summary: null, loading: false, error: null, retry: null };
  private readonly details = new Map<number, PullRequestDetail>();
  // Why a pull request's detail couldn't be read, until a read succeeds, and
  // whether GitHub said it isn't there (asking again won't help). The pane
  // and the Files pane's scope say the same.
  private readonly detailFailures = new Map<number, { message: string; missing: boolean }>();
  // The viewer's pending comment counts from the last open-PR list, for the
  // pull requests whose detail this page hasn't read.
  private readonly listedPending = new Map<number, number>();
  // The last pending count each summary reported for its pull request: kept
  // when a later summary no longer names it (no pull request for the branch,
  // no credential), so the reminder stays where the count is known.
  private readonly knownPending = new Map<number, number>();
  // Page-local: the URL's `?pr=` restores it on reload and Back/Forward.
  private selected: number | null = null;
  // The branch's own pull request number (null: none) as GitHub last said
  // on this branch; undefined until it has.
  private knownBranchNumber: number | null | undefined = undefined;
  private readonly listeners = new Set<Listener>();
  private repositoryKey = "";
  // Page-local: the Git repository chosen in the switcher (or by a pull
  // request URL), and the snapshots it is chosen from.
  private chosenRepositoryId: string | null = null;
  private snapshots: readonly RepositorySnapshot[] = [];
  // The GitHub repository (`owner/name`) each local repository's summary or
  // list named.
  private readonly githubNames = new Map<string, string>();
  private generation = 0;
  // Pull requests on screen, by who shows them (the PR view, the pane's
  // picked PR): re-read on focus and Retry.
  private readonly watched = new Map<string, number>();
  private lastRefreshAt = 0;
  private returnListening = false;
  // Whether the session serves GitHub at all, asked once when it has no Git
  // repository (a plain folder asks no summary): null until answered.
  private served: boolean | null = null;
  private servedAsked = false;

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  detail(number: number): PullRequestDetail | null {
    return this.details.get(number) ?? null;
  }

  // GitHub answered that the pull request doesn't exist (or isn't visible):
  // nothing to retry.
  detailMissing(number: number): boolean {
    return this.detailFailures.get(number)?.missing ?? false;
  }

  detailError(number: number): string | null {
    return this.detailFailures.get(number)?.message ?? null;
  }

  // The checked-out branch's pull request number, when it has one.
  branchNumber(): number | null {
    return this.state.summary?.pullRequest?.number ?? null;
  }

  // A pull request other than the branch's own that the workspace shows.
  // Undecided (null) until the summary says which PR is the branch's own, or
  // that it has none, so a reload on the branch's PR never flashes it as a
  // picked one.
  scopedNumber(): number | null {
    const summary = this.state.summary;
    // Without an answer about the branch (no credential, GitHub down with no
    // last result) a `?pr=` URL is just a preview, not a pick, unless an
    // earlier answer on this branch said which pull request is its own: then
    // a pick stays a pick, and the sidebar keeps naming it as the preview
    // does.
    const answered = summary !== null && (Boolean(summary.pullRequest) || summary.status === "no-pull-request");
    if (!answered && this.knownBranchNumber === undefined) return null;
    const scoped = scopedPullRequestNumber(this.selected, answered ? this.branchNumber() : this.knownBranchNumber!);
    // A pull request whose head is the checked-out branch is the branch's
    // own even when the summary no longer names it (a reload after it left
    // the summary): never a pick.
    const head = scoped === null ? undefined : this.details.get(scoped)?.summary;
    if (head && !head.isCrossRepository && head.headRefName === this.state.branch) return null;
    return scoped;
  }

  // What the Pull request pane shows: the scoped pull request, else the
  // branch's own.
  currentNumber(): number | null {
    return this.scopedNumber() ?? this.branchNumber();
  }

  // Null (or the branch's own number) returns to the branch's pull request.
  select(number: number | null): void {
    const next = scopedPullRequestNumber(number, this.branchNumber());
    if (next === this.selected) return;
    this.selected = next;
    this.emit();
  }

  private candidates(): RepositorySnapshot[] {
    const git = this.snapshots.filter(repository => repository.metadata.status === "git");
    const chosen = git.find(repository => repository.id === this.chosenRepositoryId);
    return chosen ? [chosen] : git;
  }

  // Until a URL or the switcher pins a repository, another branch may be
  // the only one with a PR. Track those branches and HEADs too, but not
  // file edits or a change to the comparison base caused by detection.
  syncRepositories(repositories: readonly RepositorySnapshot[]): void {
    this.snapshots = repositories;
    const candidates = this.candidates();
    const key = candidates.map(({ id, metadata }) => JSON.stringify([id, metadata.branch, metadata.commitShort])).join("\n");
    if (!candidates.length) this.askServed();
    if (key === this.repositoryKey) return;
    this.repositoryKey = key;
    this.setRepository(pullRequestRepository(candidates, this.state.repositoryId));
    this.listenForReturn();
    void this.refresh(false);
  }

  private setRepository(repository: RepositorySnapshot | null): void {
    const previousRepositoryId = this.state.repositoryId;
    const repositoryChanged = (repository?.id ?? null) !== previousRepositoryId;
    // Another branch's own pull request is unknown until GitHub says.
    if (repositoryChanged || (repository?.metadata.branch ?? null) !== this.state.branch) this.knownBranchNumber = undefined;
    this.state = { ...this.state, repositoryId: repository?.id ?? null, branch: repository?.metadata.branch ?? null };
    if (repositoryChanged) {
      // Numbers repeat across repositories: nothing read for one stands for another.
      this.details.clear();
      this.detailStamps.clear();
      this.detailFailures.clear();
      this.knownPending.clear();
      this.listedPending.clear();
      // The first snapshot keeps a URL's pick only for the named repository.
      if (previousRepositoryId !== null || (this.chosenRepositoryId !== null && repository?.id !== this.chosenRepositoryId)) {
        this.selected = null;
        this.watched.clear();
      }
      this.state = { ...this.state, summary: null, enabled: null, loading: false, error: null, retry: null };
    }
  }

  // A session without a Git repository has no summary to say GitHub is off,
  // yet a Hub's switcher lists other repositories' pull requests from it
  // only while it serves GitHub: its availability answers that.
  private askServed(): void {
    if (this.served === false && this.state.repositoryId === null && this.state.enabled !== false) {
      this.state = { ...this.state, enabled: false };
      this.emit();
    }
    if (this.servedAsked) return;
    this.servedAsked = true;
    githubApi.availability().then(({ enabled }) => {
      this.served = enabled;
      if (!enabled) this.askServed();
    }, () => undefined);
  }

  // The workspace's Git repositories, the first being the default pull
  // request repository. More than one makes the switcher's Pull requests
  // heading a repository selector.
  repositories(): PullRequestRepositoryOption[] {
    return this.snapshots.filter(repository => repository.metadata.status === "git")
      .map(repository => ({ id: repository.id, label: repository.label, github: this.githubNames.get(repository.id) ?? null }));
  }

  // The GitHub repository (`owner/name`) a local repository's data named.
  githubName(repositoryId: string | null): string | null {
    return repositoryId === null ? null : this.githubNames.get(repositoryId) ?? null;
  }

  // The checkout the page works in, where the terminal and agent run: the
  // workspace's first Git repository and its branch, whichever repository
  // the pull requests are picked from. Null before the snapshots arrive.
  workingRepository(): { id: string; label: string; branch: string | null; github: string | null } | null {
    const first = pullRequestRepository(this.snapshots);
    return first ? { id: first.id, label: first.label, branch: first.metadata.branch ?? null, github: this.githubNames.get(first.id) ?? null } : null;
  }

  // Whether the pull request repository is another than the workspace's
  // first: the status card names it beside a viewed pull request then.
  otherRepositoryChosen(): boolean {
    const first = pullRequestRepository(this.snapshots);
    return first !== null && this.state.repositoryId !== null && this.state.repositoryId !== first.id;
  }

  // Makes another of the workspace's Git repositories the pull request
  // repository (page-local). Before the snapshots arrive it waits for them;
  // an id that names none of them changes nothing.
  chooseRepository(repositoryId: string): void {
    if (repositoryId === this.chosenRepositoryId) return;
    if (this.snapshots.length > 0 && !this.repositories().some(repository => repository.id === repositoryId)) return;
    this.chosenRepositoryId = repositoryId;
    if (this.snapshots.length > 0) this.syncRepositories(this.snapshots);
  }

  // A surface shows (or, with null, stops showing) a pull request.
  watch(key: string, number: number | null): void {
    if (number === null) this.watched.delete(key);
    else this.watched.set(key, number);
  }

  // The viewer's pending review comments on pull requests other than
  // `except`, from the details read so far and the last open-PR list.
  pendingElsewhere(except: readonly (number | null)[]): { number: number; count: number }[] {
    const counts = new Map([...this.knownPending, ...this.listedPending]);
    for (const [number, detail] of this.details) counts.set(number, detail.pendingReview?.comments.length ?? 0);
    const branch = this.state.summary?.pullRequest;
    if (branch) counts.set(branch.number, branch.viewerPendingComments);
    return [...counts].filter(([number, count]) => count > 0 && !except.includes(number))
      .map(([number, count]) => ({ number, count })).sort((a, b) => a.number - b.number);
  }

  // The viewer's pending comment count on one pull request, when known.
  pendingCount(number: number): number {
    return this.details.get(number)?.pendingReview?.comments.length ?? this.listedPending.get(number) ?? 0;
  }

  applyList(list: PullRequestList): void {
    if (this.state.repositoryId) this.githubNames.set(this.state.repositoryId, `${list.repository.owner}/${list.repository.name}`);
    this.listedPending.clear();
    for (const item of list.pullRequests) this.listedPending.set(item.number, item.viewerPendingComments);
    this.emit();
  }

  // Retry from a stale notice: a manual refresh of the summary and of the
  // pull requests on screen, with its outcome kept for the notices to say.
  async retry(): Promise<void> {
    if (this.state.retry?.status === "running") return;
    const repositoryId = this.state.repositoryId;
    this.state = { ...this.state, retry: { status: "running" } };
    this.emit();
    await this.refresh(true);
    if (repositoryId !== this.state.repositoryId) return;
    await this.reloadWatched();
    if (repositoryId !== this.state.repositoryId) return;
    const recovered = !this.state.summary?.stale && !this.state.error;
    this.state = { ...this.state, retry: { status: "done", at: Date.now(), recovered } };
    this.emit();
  }

  async refresh(manual: boolean): Promise<void> {
    const repositoryId = this.state.repositoryId;
    const generation = ++this.generation;
    if (!repositoryId) {
      this.emit();
      return;
    }
    this.lastRefreshAt = Date.now();
    this.state = { ...this.state, loading: true };
    this.emit();
    // Try the current repository first. Don't publish intermediate answers:
    // pane links, detail reads and writes must all refer to the same owner.
    const others = this.candidates().map(repo => repo.id).filter(id => id !== repositoryId);
    let best: { id: string; summary: GithubSummary } | null = null;
    let error: unknown;
    for (const id of [repositoryId, ...others]) {
      let summary: GithubSummary | GithubOff;
      try {
        summary = manual && id === repositoryId ? await githubApi.refresh(id) : await githubApi.summary(id);
      } catch (failure) {
        if (generation !== this.generation) return;
        if (id === repositoryId) error = failure;
        continue;
      }
      if (generation !== this.generation) return;
      if (isGithubOff(summary)) {
        this.state = { ...this.state, enabled: false, loading: false, error: null };
        this.emit();
        return;
      }
      if (summary.repository) this.githubNames.set(id, `${summary.repository.owner}/${summary.repository.name}`);
      else if (summary.status === "not-github") this.githubNames.delete(id);
      // Without a PR, prefer a GitHub repository that can still offer Browse.
      if (!best || summary.pullRequest || (best.summary.status === "not-github" && summary.status !== "not-github")) best = { id, summary };
      if (summary.pullRequest) break;
    }
    if (best) {
      if (best.id !== repositoryId) this.setRepository(pullRequestRepository(this.snapshots, best.id));
      this.applySummary(best.summary);
    } else {
      const notEnabled = error instanceof GithubRequestError && error.status === 404;
      this.state = {
        ...this.state,
        enabled: notEnabled ? false : this.state.enabled,
        loading: false,
        error: notEnabled ? null : errorMessage(error),
      };
    }
    this.emit();
  }

  // A summary answer. A selection the URL made before anyone knew the
  // branch's own pull request (a reload on it) is no pick once the summary
  // names it: it stays the branch's own even if the branch later loses its
  // pull request, so only a real pick of another pull request scopes.
  applySummary(summary: GithubSummary): void {
    if (summary.pullRequest && this.selected === summary.pullRequest.number) this.selected = null;
    if (summary.pullRequest || summary.status === "no-pull-request") this.knownBranchNumber = summary.pullRequest?.number ?? null;
    if (summary.pullRequest) this.knownPending.set(summary.pullRequest.number, summary.pullRequest.viewerPendingComments);
    const retry = retryAfterSummary(this.state.retry, this.state.summary?.status ?? null, summary.status);
    // A repository that isn't on GitHub has no pull request surfaces, as
    // when the session serves none.
    this.state = { ...this.state, enabled: summary.status !== "not-github", summary, loading: false, error: null, retry };
  }

  // `repositoryId` defaults to the active repository; a URL-addressed preview
  // passes its own, which may arrive before repository snapshots do.
  // One read per pull request at a time: callers asking while one is on its
  // way (the view and the pane, on arrival) share its answer, so a large pull
  // request is read, and laid out, once. A caller asking because something
  // changed after that read began (a newer summary, focus, Retry, a refused
  // write) passes `fresh`: it gets the answer of a read that starts after the
  // current one, which every fresh caller meanwhile shares.
  private readonly detailReads = new Map<string, { current: Promise<PullRequestDetail>; next: Promise<PullRequestDetail> | null }>();
  loadDetail(number: number, repositoryId = this.state.repositoryId, options: { fresh?: boolean } = {}): Promise<PullRequestDetail> {
    const key = `${repositoryId}\n${number}`;
    const reading = this.detailReads.get(key);
    if (!reading) return this.startDetailRead(key, number, repositoryId);
    if (!options.fresh) return reading.current;
    reading.next ??= reading.current.then(() => undefined, () => undefined)
      .then(() => this.startDetailRead(key, number, repositoryId));
    return reading.next;
  }

  private startDetailRead(key: string, number: number, repositoryId: string | null): Promise<PullRequestDetail> {
    const read: Promise<PullRequestDetail> = this.readDetail(number, repositoryId).finally(() => {
      // A follow-up read waiting on this one takes its place.
      const entry = this.detailReads.get(key);
      if (entry?.current === read && !entry.next) this.detailReads.delete(key);
    });
    this.detailReads.set(key, { current: read, next: null });
    return read;
  }

  // One clock for ordinary reads and write receipts. A receipt immediately
  // invalidates older reads, even if its own follow-up fails. An ordinary
  // read only supersedes earlier reads once it succeeds.
  private detailClock = 0;
  private readonly detailStamps = new Map<number, { started: number; awaitingWriteDetail?: boolean }>();

  private async readDetail(number: number, repositoryId: string | null): Promise<PullRequestDetail> {
    if (!repositoryId) throw new GithubRequestError(404, "No repository is loaded yet.");
    const started = ++this.detailClock;
    // Asking again: the next answer replaces the last failure.
    if (this.holds(repositoryId)) this.detailFailures.delete(number);
    let detail: PullRequestDetail;
    try {
      detail = await githubApi.pullRequest({ repository: repositoryId, number });
    } catch (error) {
      if (this.holds(repositoryId) && !this.details.has(number)) {
        this.detailFailures.set(number, { message: errorMessage(error), missing: pullRequestMissing(error) });
        this.emit();
      }
      throw error;
    }
    if (!this.holds(repositoryId)) return detail;
    const kept = this.details.get(number);
    // Something newer is kept: its caller gets that instead.
    const stamp = this.detailStamps.get(number);
    if (kept && stamp && stamp.started > started) return kept;
    // A newer ordinary read can get there first (e.g. opening Finish
    // review). It also owns the pending count the write would have updated.
    if (stamp?.awaitingWriteDetail && this.state.repositoryId === repositoryId) {
      const branch = this.state.summary?.pullRequest;
      if (branch?.number !== number || (branch.headRefOid === detail.summary.headRefOid && branch.baseRefOid === detail.summary.baseRefOid)) {
        this.applyDetail(detail, repositoryId, started);
        return detail;
      }
    }
    this.details.set(number, detail);
    this.detailStamps.set(number, { started });
    this.emit();
    return detail;
  }

  // Whether an answer read for `repositoryId` may be kept: the number-keyed
  // details stand for the active repository only (numbers repeat across
  // repositories), so an answer that arrives after another became active is
  // returned to its caller but not kept. With none active yet (a pull
  // request URL at boot), the first snapshot clears whatever was kept.
  private holds(repositoryId: string): boolean {
    return this.state.repositoryId === null || this.state.repositoryId === repositoryId;
  }

  // A confirmed write needs its own read, never one shared with a caller
  // that asked before the mutation. Do not serialize it behind a slow read.
  // null means superseded: the caller still owns its sent draft, but not
  // the displayed detail, focus or a Refresh notice.
  async applyWrite(
    repositoryId: string, number: number, result: PullRequestWriteResult,
    accept: (detail: PullRequestDetail) => boolean,
  ): Promise<PullRequestWriteResult | null> {
    if (this.state.repositoryId !== repositoryId) return null;
    const stamp = { started: ++this.detailClock, awaitingWriteDetail: true };
    this.detailStamps.set(number, stamp);
    // The fake and older sessions may already have returned fresh detail.
    // A failed read leaves the receipt intact: never retry the mutation.
    const next = "written" in result
      ? await githubApi.pullRequest({ repository: repositoryId, number }).catch(() => result)
      : result;
    if (this.detailStamps.get(number) !== stamp) return null;
    if ("written" in next) return next;
    if (!accept(next)) return null;
    this.applyDetail(next, repositoryId, stamp.started);
    return next;
  }

  // A write answered with fresh detail: keep it, and refresh the summary when
  // it is the summary's pull request (pending count, reviewers, state).
  // The caller must pass the repository captured before starting the write.
  applyDetail(detail: PullRequestDetail, repositoryId: string, started = ++this.detailClock): void {
    if (this.state.repositoryId !== repositoryId) return;
    this.details.set(detail.summary.number, detail);
    this.detailStamps.set(detail.summary.number, { started });
    this.knownPending.set(detail.summary.number, detail.pendingReview?.comments.length ?? 0);
    if (this.state.summary?.pullRequest?.number === detail.summary.number) {
      this.state = { ...this.state, summary: { ...this.state.summary, pullRequest: detail.summary } };
    }
    this.emit();
  }

  private async reloadWatched(): Promise<void> {
    const numbers = [...new Set(this.watched.values())];
    await Promise.all(numbers.map(number => this.loadDetail(number, this.state.repositoryId, { fresh: true }).catch(() => undefined)));
  }

  // Coming back to the page (window focus, the tab visible again) re-reads
  // the summary and the pull requests on screen: what changed on GitHub
  // meanwhile shows without a timer.
  private listenForReturn(): void {
    if (this.returnListening || typeof window === "undefined") return;
    this.returnListening = true;
    const onReturn = () => {
      if (document.visibilityState !== "visible" || this.state.enabled === false) return;
      if (Date.now() - this.lastRefreshAt < FOCUS_REFRESH_MS) return;
      void this.refresh(false).then(() => this.reloadWatched());
    };
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

const isGithubOff = (answer: GithubSummary | GithubOff): answer is GithubOff => "enabled" in answer;

export function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "Something went wrong.";
}

export const pullRequestStore = new PullRequestStore();
