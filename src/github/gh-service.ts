// The real GithubService: GitHub through `gh api` (src/github/gh.ts), one
// narrow adapter per call (src/github/ops/), for the repositories of this
// session. Identity is derived server-side from Git (src/github/remote.ts);
// the displayed repository on a write can veto, never redirect, that choice.
//
// Refresh (design D6) is driven by requests, never by a timer: the browser
// asks on branch/HEAD changes, view opens, focus (throttled) and Retry, and
// each successful write is acknowledged before the browser reads detail. Here:
// - one in-flight summary per repository; concurrent asks share it;
// - a summary younger than SUMMARY_MIN_INTERVAL_MS for the same branch facts
//   is answered from memory (several tabs, focus bursts);
// - detection (branch → pull request number) reruns on manual refresh or
//   when the branch, HEAD, upstream or base repository changes;
// - `unavailable` backs off exponentially, capped at BACKOFF_MAX_MS;
// - `rate-limited` stops every request to that host until GitHub's reset
//   time, except a manual refresh (Retry), which also lets the reads right
//   after it through once (MANUAL_BYPASS_MS);
// - nothing here starts a request on its own, and the file observer has no
//   path to this module.
//
// Writes need the `full` setting, re-read their preconditions from GitHub
// first (head, state, pending review), and run one at a time per pull
// request.
//
// The file view reads from Git (src/document/git-objects.ts), never from
// GitHub's contents API: a commit that is local (the checkout's own branch,
// or the private ref the narrow fetch writes) is read with `cat-file` and
// `ls-tree`; one that isn't answers `not-fetched`, and only the reviewer's
// Fetch (src/document/pull-request-refs.ts) makes it local. The branch's own
// pull request usually needs no fetch: its head is the checkout's.
//
// A summary with an open pull request for the checked-out branch also sets
// that repository's pull request base (src/document/pull-request-base.ts),
// which base resolution reads (D7); a change of association or base makes
// the session collect Git data again.

import {
  failureMessage,
  GitHubFailure,
  httpStatusForFailure,
  statusForFailure,
} from "./classify";
import { GitHubApi } from "./api";
import { assertShownPendingReview, assertWriteRepository, GithubError, repositoryChanged } from "./error";
import { READ_ONLY_REASON } from "./availability";
import { PULL_REQUEST_CONVERSATION, parseConversation } from "./ops/conversation";
import {
  FILES_PAGE_LIMIT,
  filesPath,
  parseFilesPage,
  parsePullRequestComparison,
  PATCH_BYTES_LIMIT,
  PULL_REQUEST_COMPARISON,
  PULL_REQUEST_FILES,
} from "./ops/files";
import { OPEN_PULL_REQUESTS, parseOpenPullRequests } from "./ops/list";
import {
  ADD_COMMENT,
  ADD_REVIEW,
  ADD_REVIEW_THREAD,
  DELETE_PENDING_COMMENT,
  DISCARD_REVIEW,
  EDIT_PENDING_COMMENT,
  parseWritePrecondition,
  REPLY_TO_THREAD,
  RESOLVE_THREAD,
  SUBMIT_REVIEW,
  UNRESOLVE_THREAD,
  WRITE_PRECONDITION,
  type WritePrecondition,
} from "./ops/mutations";
import { ParseNotes } from "./ops/parse";
import { checkoutReview } from "./anchoring";
import { commitPresent, listTree, readBlob } from "../document/git-objects";
import { pullRequestRefsFetched, setPullRequestBase } from "../document/pull-request-base";
import { fetchPullRequestRefs, prunePullRequestRefs } from "../document/pull-request-refs";
import { DETECT_PULL_REQUEST, parsePullRequestSummary, pickDetected, PULL_REQUEST_SUMMARY } from "./ops/summary";
import { parseThreads, PULL_REQUEST_THREADS, type ParsedThreads } from "./ops/threads";
import {
  baseRemoteName,
  detectionInput,
  detectionKey,
  isAlwaysGithubHost,
  parseRemoteUrl,
  readRepositoryGitFacts,
  type RemoteRepository,
  type RepositoryGitFacts,
} from "./remote";
import type {
  GithubService,
  NewThreadInput,
  PullRequestBlob,
  PullRequestCommits,
  PullRequestReviewContext,
  PullRequestTreeAnswer,
  SubmitReviewInput,
} from "./service";
import {
  GITHUB_BODY_MAX_LENGTH,
  type GithubRepositoryRef,
  type GithubWriteTarget,
  type GithubSummary,
  type PullRequestDetail,
  type PullRequestFile,
  type PullRequestList,
  type PullRequestSummary,
  type PullRequestWriteResult,
  type ShownPendingReview,
} from "../shared/github-contract";

export type GithubWriteMode = "read" | "full";

export const SUMMARY_MIN_INTERVAL_MS = 5_000;
export const LIST_CACHE_MS = 30_000;
// What `pullRequestTree` lists at most (the route shows 50,000 after the
// exposure filter; reading one more says the list stops there).
const PULL_REQUEST_TREE_READ_LIMIT = 50_001;
export const BACKOFF_BASE_MS = 15_000;
export const BACKOFF_MAX_MS = 10 * 60_000;
export const MANUAL_BYPASS_MS = 15_000;
// The largest blob the file view's routes read into memory. The rendered
// views stop at 1 MB (src/github/http.ts); images may be larger.
export const BLOB_READ_LIMIT = 20 * 1024 * 1024;

export type GhGithubServiceOptions = {
  api: GitHubApi;
  mode: GithubWriteMode;
  // The session's repository id → its root on disk (null: not this session's).
  repositoryRoot: (repositoryId: string) => string | null;
  // The Hub projects the credential's host here; it counts as GitHub.
  ghHost?: string;
  readGitFacts?: (root: string) => Promise<RepositoryGitFacts | null>;
  // The environment the narrow fetch runs Git in: the session's own (its
  // projected Git credentials). Tests pass a clean one.
  gitEnv?: Record<string, string | undefined>;
  fetchTimeoutMs?: number;
  now?: () => number;
  // The child log. Gets the operation, failure class and GitHub's error type,
  // never a body, token or stderr.
  log?: (line: string) => void;
};

type Context = { root: string; facts: RepositoryGitFacts; base: RemoteRepository; key: string; upstream: GithubRepositoryRef | null };

// A pull request's commits as last read (summary or detail), for the file
// view and anchoring without asking GitHub again.
type KnownCommits = PullRequestCommits & { filesKey: string; state: string; readId: number };

function filesKey(number: number, comparison: Pick<PullRequestSummary, "headRefOid" | "baseRefOid" | "baseRefName">): string {
  return JSON.stringify([number, comparison.headRefOid, comparison.baseRefOid, comparison.baseRefName]);
}

type RepositoryState = {
  // The checkout path can stay put while its GitHub remote changes.
  repositoryId: string;
  identity: string | null;
  identityRead: number;
  // Order the Git lookups separately from the GitHub request they may
  // share: another caller for the same checkout must not cancel that read.
  latestFacts: number;
  summaryOwner: number;
  key: string | null;
  detectedKey: string | null;
  number: number | null;
  viewer: string | null;
  summary: GithubSummary | null;
  // The last answer GitHub gave, for stale data while it can't be asked.
  lastGood: { at: number; key: string; pullRequest?: PullRequestSummary } | null;
  queriedAt: number;
  inflight: { manual: boolean; result: Promise<GithubSummary> } | null;
  failures: number;
  nextAttemptAt: number;
  bypassUntil: number;
  details: Map<number, PullRequestDetail>;
  files: Map<string, { files: PullRequestFile[]; truncated: boolean }>;
  list: { at: number; value: PullRequestList } | null;
  commits: Map<number, KnownCommits>;
  fetching: Map<number, Promise<{ headOid: string }>>;
};

function newState(repositoryId: string, identity: string | null): RepositoryState {
  return {
    repositoryId, identity, identityRead: 0,
    latestFacts: 0, summaryOwner: 0,
    key: null, detectedKey: null, number: null, viewer: null, summary: null, lastGood: null, queriedAt: 0, inflight: null,
    failures: 0, nextAttemptAt: 0, bypassUntil: 0, details: new Map(), files: new Map(), list: null,
    commits: new Map(), fetching: new Map(),
  };
}

const FILES_CACHE_LIMIT = 20;

export class GhGithubService implements GithubService {
  readonly mock = false;
  private readId = 0;
  private readonly states = new Map<string, RepositoryState>();
  // Writes are serialized by checkout path even while the remote changes.
  private readonly writing = new Set<string>();
  // host → when its rate limit lifts.
  private readonly hostLimits = new Map<string, number>();
  private readonly now: () => number;
  private readonly readGitFacts: (root: string) => Promise<RepositoryGitFacts | null>;
  private readonly log: (line: string) => void;

  constructor(private readonly options: GhGithubServiceOptions) {
    this.now = options.now ?? Date.now;
    this.readGitFacts = options.readGitFacts ?? readRepositoryGitFacts;
    this.log = options.log ?? (line => console.warn(`[github] ${line}`));
  }

  dispose(): void {
    this.options.api.transport.dispose?.();
  }

  // --- summary -------------------------------------------------------------

  summary(repositoryId: string): Promise<GithubSummary> {
    return this.readSummary(repositoryId, false);
  }

  refresh(repositoryId: string): Promise<GithubSummary> {
    return this.readSummary(repositoryId, true);
  }

  private async readSummary(repositoryId: string, manual: boolean): Promise<GithubSummary> {
    const readId = ++this.readId;
    const context = await this.context(repositoryId);
    const key = context?.key ?? null;
    const previous = this.states.get(repositoryId);
    if (previous && readId < previous.latestFacts && previous.key !== key) return this.currentSummary(previous);
    const state = this.bindRepository(repositoryId, context, readId);
    if (manual) {
      state.bypassUntil = this.now() + MANUAL_BYPASS_MS;
      state.list = null;
    }
    state.latestFacts = Math.max(state.latestFacts, readId);
    if (state.key !== key) {
      state.key = key;
      state.summaryOwner = readId;
      state.inflight = null;
      state.summary = null;
      state.lastGood = null;
      state.detectedKey = null;
      state.number = null;
      state.viewer = null;
      state.failures = state.nextAttemptAt = 0;
    }
    if (!context) return this.notGithub(state, this.options.repositoryRoot(repositoryId)!);
    const now = this.now();
    if (state.inflight) {
      if (!manual || state.inflight.manual) return state.inflight.result;
      // An ordinary read can skip discovery. Do not lose an explicit
      // Refresh behind it; coalesce simultaneous manual requests below.
      const owner = state.summaryOwner;
      const result = await state.inflight.result;
      if (state.summaryOwner !== owner) return result;
      return this.readSummary(repositoryId, true);
    }
    if (!manual) {
      const limit = this.hostLimits.get(context.base.host) ?? 0;
      if (limit > now) {
        state.summary = this.limitedSummary(state, context, limit);
        if (!state.summary.stale) this.setBase(context, undefined);
        return state.summary;
      }
      if (state.summary && (state.nextAttemptAt > now || now - state.queriedAt < SUMMARY_MIN_INTERVAL_MS)) return state.summary;
    }
    state.summaryOwner = readId;
    // A branch can gain a PR or be reused without any local Git change.
    if (manual) state.detectedKey = null;
    const run = this.querySummary(state, context, readId).finally(() => {
      if (state.inflight?.result === run) state.inflight = null;
    });
    state.inflight = { manual, result: run };
    return run;
  }

  // A superseded call follows the winning request, including an A → B → A
  // switch. Each accepted Git lookup leaves either a result or a live read.
  private currentSummary(previous: RepositoryState): GithubSummary | Promise<GithubSummary> {
    const state = this.states.get(previous.repositoryId);
    const result = state?.inflight?.result ?? state?.summary;
    if (!result) throw repositoryChanged();
    return result;
  }

  private async querySummary(state: RepositoryState, context: Context, readId: number): Promise<GithubSummary> {
    const { base } = context;
    const repository = { host: base.host, owner: base.owner, name: base.name };
    const variables = { owner: base.owner, name: base.name };
    state.queriedAt = this.now();
    try {
      if (state.detectedKey !== context.key) {
        const input = detectionInput(context.facts, base, context.upstream);
        if (input.kind === "detached") {
          state.number = null;
        } else if (input.kind === "number") {
          state.number = input.number;
        } else {
          const answer = await this.options.api.graphql(base.host, DETECT_PULL_REQUEST, { ...variables, head: input.headRefName });
          if (state.summaryOwner !== readId) return this.currentSummary(state);
          const detected = pickDetected(answer.data, input.headOwner);
          if (!detected.repositoryFound) throw new GitHubFailure("not-found", `${base.owner}/${base.name} wasn't found on ${base.host}.`);
          state.viewer = detected.viewer;
          state.number = detected.number;
        }
        state.detectedKey = context.key;
      }
      let pullRequest: PullRequestSummary | undefined;
      if (state.number !== null) {
        const answer = await this.options.api.graphql(base.host, PULL_REQUEST_SUMMARY, { ...variables, number: state.number });
        if (state.summaryOwner !== readId) return this.currentSummary(state);
        const root = answer.data as Record<string, unknown>;
        const repositoryNode = root.repository as Record<string, unknown> | null;
        if (!repositoryNode) throw new GitHubFailure("not-found", `${base.owner}/${base.name} wasn't found on ${base.host}.`);
        state.viewer = typeof (root.viewer as { login?: unknown } | null)?.login === "string" ? (root.viewer as { login: string }).login : state.viewer;
        const node = repositoryNode.pullRequest as Record<string, unknown> | null;
        if (node) pullRequest = parsePullRequestSummary(node, new ParseNotes(), PULL_REQUEST_SUMMARY.name).summary;
      }
      const at = this.now();
      state.failures = 0;
      state.nextAttemptAt = 0;
      state.lastGood = { at, key: context.key, ...(pullRequest ? { pullRequest } : {}) };
      if (pullRequest) this.noteCommits(state, pullRequest, readId);
      this.setBase(context, pullRequest);
      state.summary = {
        status: pullRequest ? "ready" : "no-pull-request",
        mock: false,
        repository,
        viewer: state.viewer,
        checkedAt: at,
        stale: false,
        ...(pullRequest ? { pullRequest } : context.facts.detached ? { message: "No branch is checked out (detached HEAD)." } : {}),
        ...this.modeFields(),
      };
      return state.summary;
    } catch (error) {
      if (state.summaryOwner !== readId) return this.currentSummary(state);
      const failure = this.asFailure(error, "summary");
      // Detect again next time unless GitHub only couldn't be asked.
      if (statusForFailure(failure) !== "rate-limited" && statusForFailure(failure) !== "unavailable") state.detectedKey = null;
      state.summary = this.failedSummary(state, context, failure);
      // A stale answer keeps the base it had; any other refusal drops it.
      this.setBase(context, state.summary.stale ? state.summary.pullRequest : undefined);
      return state.summary;
    }
  }

  private failedSummary(state: RepositoryState, context: Context, failure: GitHubFailure): GithubSummary {
    const status = statusForFailure(failure);
    const now = this.now();
    if (status === "rate-limited") this.hostLimits.set(context.base.host, failure.retryAt ?? now + 60_000);
    if (status === "unavailable") {
      state.failures += 1;
      state.nextAttemptAt = now + Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (state.failures - 1));
    }
    const keepLast = (status === "rate-limited" || status === "unavailable") && state.lastGood?.key === context.key;
    const pullRequest = keepLast ? state.lastGood?.pullRequest : undefined;
    return {
      status,
      mock: false,
      repository: { host: context.base.host, owner: context.base.owner, name: context.base.name },
      viewer: status === "no-credential" || status === "gh-missing" ? null : state.viewer,
      checkedAt: state.lastGood?.at ?? now,
      stale: pullRequest !== undefined,
      ...(status === "rate-limited" ? { retryAt: failure.retryAt ?? now + 60_000 } : {}),
      message: failureMessage(failure, context.base.host, now),
      ...(pullRequest ? { pullRequest } : {}),
      ...this.modeFields(),
    };
  }

  private limitedSummary(state: RepositoryState, context: Context, retryAt: number): GithubSummary {
    const keep = state.lastGood?.key === context.key ? state.lastGood?.pullRequest : undefined;
    return {
      status: "rate-limited",
      mock: false,
      repository: { host: context.base.host, owner: context.base.owner, name: context.base.name },
      viewer: state.viewer,
      checkedAt: state.lastGood?.at ?? this.now(),
      stale: keep !== undefined,
      retryAt,
      message: failureMessage(new GitHubFailure("rate-limited", "", { retryAt }), context.base.host, this.now()),
      ...(keep ? { pullRequest: keep } : {}),
      ...this.modeFields(),
    };
  }

  private notGithub(state: RepositoryState, root: string): GithubSummary {
    setPullRequestBase(root, null);
    state.summary = { status: "not-github", mock: false, repository: null, viewer: null, checkedAt: this.now(), stale: false, ...this.modeFields() };
    return state.summary;
  }

  private modeFields(): { readOnly?: true } {
    return this.options.mode === "read" ? { readOnly: true } : {};
  }

  // --- detail ----------------------------------------------------------------

  async pullRequest(repositoryId: string, number: number): Promise<PullRequestDetail> {
    const { state, context } = await this.requireContext(repositoryId);
    return this.detailFor(state, context, number);
  }

  private async detailFor(state: RepositoryState, context: Context, number: number): Promise<PullRequestDetail> {
    this.assertCurrent(state);
    const cached = state.details.get(number);
    const gate = this.readGate(state, context);
    if (gate) {
      if (cached) return cached;
      throw gate;
    }
    try {
      const detail = await this.readDetail(state, context, number);
      this.assertCurrent(state);
      return detail;
    } catch (error) {
      this.assertCurrent(state);
      if (error instanceof GithubError) throw error;
      const failure = this.asFailure(error, "pull request");
      this.noteFailure(state, context, failure);
      if (cached && (failure.kind === "rate-limited" || failure.kind === "unavailable" || failure.kind === "timeout")) return cached;
      throw this.githubError(failure, context);
    }
  }

  private async readDetail(state: RepositoryState, context: Context, number: number): Promise<PullRequestDetail> {
    const readId = ++this.readId;
    const { base } = context;
    const variables = { owner: base.owner, name: base.name, number };
    const notes = new ParseNotes();
    const [conversationAnswer, threadsAnswer] = await Promise.allSettled([
      this.options.api.graphql(base.host, PULL_REQUEST_CONVERSATION, variables),
      this.options.api.graphql(base.host, PULL_REQUEST_THREADS, variables),
    ]);
    if (conversationAnswer.status === "rejected") throw conversationAnswer.reason;
    const conversation = parseConversation(conversationAnswer.value.data, notes);
    if (!conversation) {
      const refused = this.options.api.sectionFailure(conversationAnswer.value, ["repository"]);
      if (refused && refused.kind !== "not-found") throw refused;
      const repositoryMissing = !(conversationAnswer.value.data as { repository?: unknown }).repository;
      if (repositoryMissing) throw new GithubError(404, `${base.owner}/${base.name} wasn't found on ${base.host}.`);
      throw new GithubError(404, `There's no pull request #${number} in ${base.owner}/${base.name}.`, "missing");
    }
    const unavailable: string[] = [];
    if (this.options.api.sectionFailure(conversationAnswer.value, ["repository", "pullRequest", "lastCommit"])) unavailable.push("checks");
    const url = conversation.parsed.summary.url;
    let threads: ParsedThreads = { threads: [], pendingReview: null, threadsByReview: new Map(), truncated: false };
    if (threadsAnswer.status === "fulfilled") {
      const parsed = parseThreads(threadsAnswer.value.data, notes, url);
      if (parsed) threads = parsed;
      const threadsFailed = this.options.api.sectionFailure(threadsAnswer.value, ["repository", "pullRequest", "reviewThreads"])
        ?? this.options.api.sectionFailure(threadsAnswer.value, ["repository", "pullRequest", "pendingReviews"]);
      if (!parsed || threadsFailed) unavailable.push("threads");
    } else {
      const failure = this.asFailure(threadsAnswer.reason, "threads");
      if (failure.kind === "rate-limited") throw failure;
      unavailable.push("threads");
    }
    const key = filesKey(number, conversation.parsed.summary);
    let files: { files: PullRequestFile[]; truncated: boolean } = { files: [], truncated: false };
    try {
      files = state.files.get(key) ?? await this.readFiles(context, number, key, conversation.parsed.summary.changedFiles);
    } catch (error) {
      // A changed comparison invalidates the conversation's snapshot too.
      if (error instanceof GithubError) throw error;
      const failure = this.asFailure(error, "files");
      if (failure.kind === "rate-limited") throw failure;
      unavailable.push("files");
    }
    const timeline = conversation.timeline.map(item => item.kind === "review" ? { ...item, threadIds: threads.threadsByReview.get(item.id) ?? [] } : item);
    const detail: PullRequestDetail = {
      mock: false,
      repository: { host: base.host, owner: base.owner, name: base.name },
      viewer: conversation.viewer,
      summary: { ...conversation.parsed.summary, viewerPendingComments: threads.pendingReview?.comments.length ?? conversation.parsed.summary.viewerPendingComments },
      body: conversation.body,
      bodyHtml: conversation.bodyHtml,
      timeline,
      threads: threads.threads,
      pendingReview: threads.pendingReview,
      files: files.files,
      mergeReadiness: conversation.readiness,
      omitted: { timeline: conversation.omitted, threads: threads.truncated, files: files.truncated, unavailable,
        ...(threads.pendingIncomplete ? { pendingReview: true } : {}) },
    };
    // A newer refresh may have observed a retarget while REST pages were in flight.
    if (this.noteCommits(state, detail.summary, readId)) {
      state.viewer = conversation.viewer;
      if (!unavailable.includes("files")) state.details.set(number, detail);
    }
    // A concurrent summary for the same comparison still needs these paths.
    if (!unavailable.includes("files") && state.commits.get(number)?.filesKey === key && !state.files.has(key)) {
      state.files.set(key, files);
      if (state.files.size > FILES_CACHE_LIMIT) state.files.delete(state.files.keys().next().value!);
    }
    if (notes.notes.length) this.log(`parsed #${number} with notes: ${notes.notes.slice(0, 10).join("; ")}`);
    return detail;
  }

  private async readFiles(context: Context, number: number, expectedKey: string, changedFiles = 0): Promise<{ files: PullRequestFile[]; truncated: boolean }> {
    const { base } = context;
    const files: PullRequestFile[] = [];
    let budget = PATCH_BYTES_LIMIT;
    let truncated = false;
    for (let page = 1; page <= FILES_PAGE_LIMIT; page += 1) {
      const answer = await this.options.api.rest<unknown>(base.host, PULL_REQUEST_FILES, filesPath(base.owner, base.name, number, page));
      const parsed = parseFilesPage(answer.json, budget, new ParseNotes());
      if (!Array.isArray(answer.json) || parsed.files.length !== answer.json.length) {
        throw new GitHubFailure("unavailable", "GitHub returned an incomplete files page.", { operation: PULL_REQUEST_FILES });
      }
      files.push(...parsed.files);
      budget -= parsed.patchBytes;
      if (parsed.patchesDropped) truncated = true;
      if (!parsed.full) break;
      if (page === FILES_PAGE_LIMIT) truncated = true;
    }
    // The PR can move between pages even if no other local read noticed.
    // Never return, cache or authorize a comment with unverified pages.
    const answer = await this.options.api.graphql(base.host, PULL_REQUEST_COMPARISON, { owner: base.owner, name: base.name, number });
    const failure = this.options.api.sectionFailure(answer, []);
    if (failure) throw failure;
    if (filesKey(number, parsePullRequestComparison(answer.data)) !== expectedKey) {
      throw new GithubError(409, "The pull request changed while loading its files. Refresh the pull request.");
    }
    if (changedFiles > files.length) truncated = true;
    return { files, truncated };
  }

  // --- list ------------------------------------------------------------------

  async pullRequests(repositoryId: string): Promise<PullRequestList> {
    const { context, state } = await this.requireContext(repositoryId);
    this.assertCurrent(state);
    const now = this.now();
    if (state.list && now - state.list.at < LIST_CACHE_MS) return state.list.value;
    const gate = this.readGate(state, context);
    if (gate) {
      if (state.list) return staleList(state.list, "rate-limited");
      throw gate;
    }
    try {
      const answer = await this.options.api.graphql(context.base.host, OPEN_PULL_REQUESTS, { owner: context.base.owner, name: context.base.name });
      this.assertCurrent(state);
      const parsed = parseOpenPullRequests(answer.data, new ParseNotes());
      if (!parsed) throw new GithubError(404, `${context.base.owner}/${context.base.name} wasn't found on ${context.base.host}.`);
      const value: PullRequestList = {
        mock: false,
        repository: { host: context.base.host, owner: context.base.owner, name: context.base.name },
        // The base repository's local remote (D3), which a pull request
        // check-out fetches from.
        remote: context.base.remote,
        viewer: parsed.viewer,
        pullRequests: parsed.items,
        totalCount: parsed.totalCount,
      };
      state.list = { at: this.now(), value };
      return value;
    } catch (error) {
      this.assertCurrent(state);
      // Only a passing failure answers the last list, as stale. A refusal
      // (the credential, its access, the repository gone) forgets it, so a
      // later outage can't answer a list this credential may not read.
      if (error instanceof GithubError) {
        state.list = null;
        throw error;
      }
      const failure = this.asFailure(error, "list");
      this.noteFailure(state, context, failure);
      if (failure.kind === "rate-limited" || failure.kind === "unavailable" || failure.kind === "timeout") {
        if (state.list) return staleList(state.list, failure.kind === "rate-limited" ? "rate-limited" : "unavailable");
      } else {
        state.list = null;
      }
      throw this.githubError(failure, context);
    }
  }

  // --- writes ----------------------------------------------------------------

  addComment(target: GithubWriteTarget, body: string): Promise<PullRequestWriteResult> {
    return this.write(target, {}, async (pre, context) => {
      await this.mutate(context, ADD_COMMENT, { subjectId: pre.id, body: checkedBody(body) });
    });
  }

  addReviewThread(target: GithubWriteTarget, input: NewThreadInput): Promise<PullRequestWriteResult> {
    const { number } = target;
    return this.write(target, {}, async (pre, context, state) => {
      const body = checkedBody(input.body);
      if (input.headOid !== pre.headRefOid || (input.baseOid !== undefined && input.baseOid !== pre.baseRefOid)) {
        throw new GithubError(409, "The pull request changed since this diff was loaded. Reload it before commenting.");
      }
      if (!Number.isInteger(input.line) || input.line < 1) throw new GithubError(422, `Line ${input.line} is outside ${input.path}.`);
      // Reuse the potentially paginated list only for the exact comparison
      // GitHub just confirmed, never for a previous target of this head.
      const key = filesKey(number, pre);
      const files = state.files.get(key) ?? await this.readFiles(context, number, key);
      if (!files.truncated && !files.files.some(file => file.path === input.path)) throw new GithubError(422, `${input.path} is not part of this pull request.`);
      if (input.fromCheckout) {
        // The document Diff view showed the checkout: it must still be the
        // pull request's diff (D8), checked against the head GitHub names now.
        const review = await checkoutReview(context.root, input.path, {
          number, headOid: pre.headRefOid, paths: files.truncated ? null : new Set(files.files.map(file => file.path)),
        });
        if (!review?.exact) throw new GithubError(409, `Your checkout no longer shows #${number}'s diff of ${input.path}${review && !review.exact ? ` (${review.reason})` : ""}. Reload the diff; your comment is kept.`);
      }
      if (pre.pending && pre.pending.commitOid !== pre.headRefOid) {
        throw new GithubError(409, "Your pending review was started on an older commit. Submit or discard it first.");
      }
      this.assertCurrent(state);
      const reviewId = pre.pending?.id ?? await this.startReview(context, pre);
      await this.mutate(context, ADD_REVIEW_THREAD, { pullRequestReviewId: reviewId, path: input.path, line: input.line, side: input.side, body });
    });
  }

  replyToThread(target: GithubWriteTarget, threadId: string, body: string): Promise<PullRequestWriteResult> {
    return this.write(target, {}, async (pre, context) => {
      const text = checkedBody(body);
      const reviewId = pre.pending?.id ?? await this.startReview(context, pre);
      await this.mutate(context, REPLY_TO_THREAD, { pullRequestReviewThreadId: threadId, pullRequestReviewId: reviewId, body: text });
    });
  }

  setThreadResolved(target: GithubWriteTarget, threadId: string, resolved: boolean): Promise<PullRequestWriteResult> {
    return this.write(target, {}, async (_pre, context) => {
      await this.mutate(context, resolved ? RESOLVE_THREAD : UNRESOLVE_THREAD, { threadId });
    });
  }

  editPendingComment(target: GithubWriteTarget, commentId: string, body: string): Promise<PullRequestWriteResult> {
    return this.write(target, {}, async (pre, context) => {
      const text = checkedBody(body);
      if (!pre.pending?.commentIds.includes(commentId)) throw new GithubError(404, "That pending comment no longer exists.");
      await this.mutate(context, EDIT_PENDING_COMMENT, { pullRequestReviewCommentId: commentId, body: text });
    });
  }

  deletePendingComment(target: GithubWriteTarget, commentId: string): Promise<PullRequestWriteResult> {
    return this.write(target, {}, async (pre, context) => {
      if (!pre.pending?.commentIds.includes(commentId)) throw new GithubError(404, "That pending comment no longer exists.");
      await this.mutate(context, DELETE_PENDING_COMMENT, { id: commentId });
    });
  }

  submitReview(target: GithubWriteTarget, input: SubmitReviewInput): Promise<PullRequestWriteResult> {
    return this.write(target, {}, async (pre, context) => {
      // What the dialog showed is what is published, or nothing is.
      assertShownPendingReview(input.shown, pre.pending);
      // An existing review already names its commit. Never start a new one
      // on a commit the reviewer hasn't seen.
      if (!pre.pending && input.headOid !== pre.headRefOid) {
        throw new GithubError(409, "The pull request changed. Review the latest changes before submitting.", "head-changed");
      }
      if (pre.viewer.toLowerCase() === pre.author.toLowerCase() && input.event !== "COMMENT") {
        throw new GithubError(422, "You can't approve or request changes on your own pull request.");
      }
      const body = input.body.trim() === "" ? "" : checkedBody(input.body);
      const pendingComments = pre.pending?.commentCount ?? 0;
      if (input.event === "REQUEST_CHANGES" && body === "") throw new GithubError(422, "Explain what needs to change in the summary.");
      if (input.event === "COMMENT" && body === "" && pendingComments === 0) throw new GithubError(422, "Write a summary or add a comment before submitting.");
      if (pre.pending) {
        await this.mutate(context, SUBMIT_REVIEW, { pullRequestReviewId: pre.pending.id, event: input.event, ...(body ? { body } : {}) });
      } else {
        await this.mutate(context, ADD_REVIEW, { pullRequestId: pre.id, commitOID: input.headOid, event: input.event, ...(body ? { body } : {}) });
      }
    });
  }

  // GitHub deletes a pending review whatever the pull request's state.
  discardReview(target: GithubWriteTarget, shown: ShownPendingReview): Promise<PullRequestWriteResult> {
    return this.write(target, { anyState: true }, async (pre, context) => {
      assertShownPendingReview(shown, pre.pending);
      if (pre.pending) await this.mutate(context, DISCARD_REVIEW, { pullRequestReviewId: pre.pending.id });
    });
  }

  // --- the file view (design D17) and anchoring (D8) ------------------------

  async pullRequestCommits(repositoryId: string, number: number): Promise<PullRequestCommits> {
    const { state, known } = await this.commitsOf(repositoryId, number);
    this.assertCurrent(state);
    return { headOid: known.headOid, baseOid: known.baseOid };
  }

  async pullRequestBlob(repositoryId: string, number: number, input: { path: string; rev: "head" | "base" }): Promise<PullRequestBlob> {
    const { root, state, known } = await this.commitsOf(repositoryId, number);
    const oid = input.rev === "base" ? known.baseOid : known.headOid;
    if (!(await commitPresent(root, oid))) return { state: "not-fetched" };
    const read = await readBlob(root, oid, input.path, { maxBytes: BLOB_READ_LIMIT });
    this.assertCurrent(state);
    if (read.kind === "missing") throw new GithubError(404, `${input.path} isn't in #${number} at its ${input.rev} (${oid.slice(0, 7)}).`);
    if (read.kind === "too-large") return { state: "too-large", oid, size: read.size };
    return { oid, bytes: read.bytes };
  }

  async pullRequestTree(repositoryId: string, number: number): Promise<PullRequestTreeAnswer> {
    const { root, state, known: { headOid } } = await this.commitsOf(repositoryId, number);
    if (!(await commitPresent(root, headOid))) return { state: "not-fetched" };
    // One over the route's cap, so it can say the list stops there.
    const tree = await listTree(root, headOid, { limit: PULL_REQUEST_TREE_READ_LIMIT });
    this.assertCurrent(state);
    if (!tree) throw new GithubError(500, `#${number}'s files couldn't be listed.`);
    return { headOid, paths: tree.entries.map(entry => entry.path), truncated: tree.truncated };
  }

  // The explicit, narrow fetch (D7): only what isn't local yet, the head into
  // `refs/uatu/pull/<n>/head` and, when the base commit is missing, the base
  // branch into its remote-tracking ref. A head that is local (the branch's
  // own pull request, usually) fetches nothing. One fetch per pull request
  // at a time.
  async fetchPullRequestHead(repositoryId: string, number: number): Promise<{ headOid: string }> {
    const { state, context } = await this.requireContext(repositoryId);
    this.assertCurrent(state);
    const running = state.fetching.get(number);
    if (running) return running;
    const run = this.fetchHead(context, number, state).finally(() => state.fetching.delete(number));
    state.fetching.set(number, run);
    return run;
  }

  private async fetchHead(context: Context, number: number, state: RepositoryState): Promise<{ headOid: string }> {
    // The reviewer asked: read where the pull request is now.
    const detail = await this.detailFor(state, context, number);
    const { headRefOid: headOid, baseRefOid: baseOid, baseRefName } = detail.summary;
    const [headLocal, baseLocal] = await Promise.all([commitPresent(context.root, headOid), commitPresent(context.root, baseOid)]);
    this.assertCurrent(state);
    if (headLocal && baseLocal) return { headOid };
    const outcome = await fetchPullRequestRefs({
      repoRoot: context.root,
      remote: context.base.remote,
      number,
      head: !headLocal,
      baseRefName: baseLocal ? null : baseRefName,
      env: this.options.gitEnv,
      timeoutMs: this.options.fetchTimeoutMs,
    });
    this.assertCurrent(state);
    if (!outcome.ok) {
      this.log(`fetch #${number}: ${outcome.failure}`);
      const status = outcome.failure === "missing-ref" ? 404
        : outcome.failure === "no-credential" ? 403
        : outcome.failure === "invalid" ? 422
        : outcome.failure === "timeout" ? 504
        : 502;
      throw new GithubError(status, `${outcome.message} Nothing in your checkout changed.`);
    }
    // A base commit may be local now: measure and collect again.
    pullRequestRefsFetched(context.root);
    // Merged or closed pull requests' refs go first, then the oldest.
    const closed = [...state.commits].filter(([, known]) => known.state !== "OPEN").map(([candidate]) => candidate);
    await prunePullRequestRefs(context.root, { protect: [number], closed });
    this.assertCurrent(state);
    if (outcome.headOid && outcome.headOid !== headOid) {
      // It moved on GitHub since the detail was read: read it again, so the
      // view and the cache name the fetched head.
      state.details.delete(number);
      return { headOid: (await this.detailFor(state, context, number)).summary.headRefOid };
    }
    return { headOid };
  }

  // Memory only: anchoring must never become a GitHub request.
  reviewContext(repositoryId: string): PullRequestReviewContext | null {
    const state = this.states.get(repositoryId);
    const pullRequest = state?.summary?.pullRequest;
    if (!state || !pullRequest || pullRequest.state !== "OPEN") return null;
    const known = state.commits.get(pullRequest.number);
    const headOid = known?.headOid ?? pullRequest.headRefOid;
    const files = known && state.files.get(known.filesKey);
    return {
      number: pullRequest.number,
      headOid,
      paths: files && !files.truncated ? new Set(files.files.map(file => file.path)) : null,
    };
  }

  // --- internals ---------------------------------------------------------------

  private async write(
    { repository: repositoryId, number, expectedRepository }: GithubWriteTarget,
    options: { anyState?: boolean },
    run: (pre: WritePrecondition, context: Context, state: RepositoryState) => Promise<void>,
  ): Promise<PullRequestWriteResult> {
    if (this.options.mode !== "full") throw new GithubError(403, READ_ONLY_REASON);
    // Taken before anything is awaited, so overlapping writes can't both pass.
    const key = `${repositoryId}\n${number}`;
    if (this.writing.has(key)) throw new GithubError(409, `Another change to #${number} is still being sent.`);
    this.writing.add(key);
    let scope: { state: RepositoryState; context: Context } | undefined;
    try {
      scope = await this.requireContext(repositoryId);
      const { state, context } = scope;
      this.assertCurrent(state);
      assertWriteRepository(expectedRepository, context.base);
      const limit = this.hostLimits.get(context.base.host) ?? 0;
      if (limit > this.now()) throw this.githubError(new GitHubFailure("rate-limited", "", { retryAt: limit }), context);
      const answer = await this.options.api.graphql(context.base.host, WRITE_PRECONDITION, { owner: context.base.owner, name: context.base.name, number });
      this.assertCurrent(state);
      const pre = parseWritePrecondition(answer.data, new ParseNotes());
      if (!pre) throw new GithubError(404, `There's no pull request #${number} in ${context.base.owner}/${context.base.name}.`, "missing");
      if (pre.state !== "OPEN" && !options.anyState) throw new GithubError(422, `Pull request #${number} is ${pre.state.toLowerCase()}.`);
      await run(pre, context, state);
      // The write changed what every cached answer says.
      state.list = null;
      state.queriedAt = 0;
      state.details.delete(number);
      // Do not hold this HTTP response or the write lock for another
      // network round trip. A slow detail read cannot undo a mutation.
      return { written: true };
    } catch (error) {
      if (error instanceof GithubError || !scope) throw error;
      const { state, context } = scope;
      const failure = this.asFailure(error, "write");
      this.noteFailure(state, context, failure);
      throw this.githubError(failure, context);
    } finally {
      this.writing.delete(key);
    }
  }

  private noteCommits(state: RepositoryState, pullRequest: PullRequestSummary, readId: number): boolean {
    if ((state.commits.get(pullRequest.number)?.readId ?? 0) > readId) return false;
    state.commits.set(pullRequest.number, { headOid: pullRequest.headRefOid, baseOid: pullRequest.baseRefOid, filesKey: filesKey(pullRequest.number, pullRequest), state: pullRequest.state, readId });
    return true;
  }

  // The base of the checked-out branch's open pull request (D7), or none.
  private setBase(context: Context, pullRequest: PullRequestSummary | undefined): void {
    const branch = context.facts.branch;
    setPullRequestBase(context.root, pullRequest && pullRequest.state === "OPEN" && branch
      ? { number: pullRequest.number, remote: context.base.remote, baseRefName: pullRequest.baseRefName, baseRefOid: pullRequest.baseRefOid, branch }
      : null);
  }

  // A pull request's commits from memory, else from a detail read.
  private async commitsOf(repositoryId: string, number: number) {
    const { state, context } = await this.requireContext(repositoryId);
    this.assertCurrent(state);
    if (!state.commits.has(number)) await this.detailFor(state, context, number);
    this.assertCurrent(state);
    const known = state.commits.get(number);
    if (!known) throw repositoryChanged();
    return { root: context.root, state, known };
  }

  private rootOf(repositoryId: string): string {
    const root = this.options.repositoryRoot(repositoryId);
    if (!root) throw new GithubError(404, "Unknown repository.");
    return root;
  }

  private async startReview(context: Context, pre: WritePrecondition): Promise<string> {
    const answer = await this.mutate(context, ADD_REVIEW, { pullRequestId: pre.id, commitOID: pre.headRefOid });
    const id = (answer as { addPullRequestReview?: { pullRequestReview?: { id?: unknown } } }).addPullRequestReview?.pullRequestReview?.id;
    if (typeof id !== "string" || !id) throw new GitHubFailure("unavailable", "GitHub didn't say which review it started.");
    return id;
  }

  private async mutate(context: Context, operation: { name: string; query: string; write?: boolean }, input: Record<string, unknown>): Promise<unknown> {
    const answer = await this.options.api.graphql(context.base.host, operation, { input });
    // A mutation answering with errors did not do what was asked.
    const error = answer.errors[0];
    if (error) throw new GitHubFailure(error.type === "FORBIDDEN" ? "forbidden" : "invalid", error.message, { operation: operation.name, githubType: error.type });
    return answer.data;
  }

  // Why a read can't be sent now (null when it can).
  private readGate(state: RepositoryState, context: Context): GithubError | null {
    const now = this.now();
    if (state.bypassUntil > now) return null;
    const limit = this.hostLimits.get(context.base.host) ?? 0;
    if (limit > now) return this.githubError(new GitHubFailure("rate-limited", "", { retryAt: limit }), context);
    return null;
  }

  private noteFailure(state: RepositoryState, context: Context, failure: GitHubFailure): void {
    if (failure.kind === "rate-limited") this.hostLimits.set(context.base.host, failure.retryAt ?? this.now() + 60_000);
    // A summary read next time asks GitHub again, so the status follows.
    state.queriedAt = 0;
  }

  private githubError(failure: GitHubFailure, context: Context): GithubError {
    return new GithubError(httpStatusForFailure(failure), failureMessage(failure, context.base.host, this.now()));
  }

  private asFailure(error: unknown, what: string): GitHubFailure {
    const failure = error instanceof GitHubFailure
      ? error
      : error instanceof GithubError
        ? new GitHubFailure("invalid", error.message)
        : new GitHubFailure("unavailable", "GitHub's answer couldn't be read.");
    if (!(error instanceof GitHubFailure) && !(error instanceof GithubError)) this.log(`${what}: unexpected ${error instanceof Error ? error.name : typeof error}`);
    else this.log(`${what}: ${failure.kind}${failure.details.operation ? ` in ${failure.details.operation}` : ""}${failure.details.httpStatus ? ` (HTTP ${failure.details.httpStatus})` : ""}${failure.details.githubType ? ` [${failure.details.githubType}]` : ""}`);
    return failure;
  }

  private assertCurrent(state: RepositoryState): void {
    if (this.states.get(state.repositoryId) !== state) throw repositoryChanged();
  }

  // Replace rather than clear the cache: late replies still reference the
  // old object and can never repopulate the new repository's maps.
  private bindRepository(repositoryId: string, context: Context | null, readId: number): RepositoryState {
    const base = context?.base;
    const identity = base ? JSON.stringify([base.host, base.owner, base.name, base.remote]) : null;
    let state = this.states.get(repositoryId);
    if (state?.identity !== identity) {
      if (state && readId < state.identityRead) throw repositoryChanged();
      if (state) {
        state.summaryOwner = -1;
        setPullRequestBase(this.rootOf(repositoryId), null);
      }
      state = newState(repositoryId, identity);
      this.states.set(repositoryId, state);
    }
    state.identityRead = Math.max(readId, state.identityRead);
    return state;
  }

  private async requireContext(repositoryId: string) {
    const readId = ++this.readId;
    const context = await this.context(repositoryId);
    const state = this.bindRepository(repositoryId, context, readId);
    if (!context) throw new GithubError(404, "This repository isn't on GitHub.", "not-github");
    return { state, context };
  }

  // The repository's GitHub identity and branch facts, from local Git (no
  // network) — except an Enterprise host, which counts only when `gh` is
  // signed in to it (asked once per host).
  private async context(repositoryId: string): Promise<Context | null> {
    const root = this.options.repositoryRoot(repositoryId);
    if (!root) throw new GithubError(404, "Unknown repository.");
    const facts = await this.readGitFacts(root);
    if (!facts) return null;
    const remoteName = baseRemoteName(facts);
    const parsed = remoteName ? parseRemoteUrl(facts.remotes.get(remoteName)!) : null;
    if (!remoteName || !parsed) return null;
    if (!(await this.isGithubHost(parsed.host))) return null;
    const base: RemoteRepository = { ...parsed, remote: remoteName };
    const upstreamUrl = facts.upstreamRemote ? facts.remotes.get(facts.upstreamRemote) : undefined;
    const upstream = upstreamUrl ? parseRemoteUrl(upstreamUrl) : null;
    return { root, facts, base, upstream, key: detectionKey(facts, base, upstream) };
  }

  private async isGithubHost(host: string): Promise<boolean> {
    if (isAlwaysGithubHost(host) || host === this.options.ghHost) return true;
    return (await this.options.api.transport.authenticated?.(host)) ?? false;
  }
}

function checkedBody(body: string): string {
  if (typeof body !== "string" || body.trim() === "") throw new GithubError(422, "The comment is empty.");
  if (body.length > GITHUB_BODY_MAX_LENGTH) throw new GithubError(422, `Comments are limited to ${GITHUB_BODY_MAX_LENGTH} characters.`);
  return body;
}

// The last list read, said to be stale: GitHub couldn't be asked now. A
// caller without the session's summary (another workspace's switcher group)
// learns it from the list itself.
function staleList(list: { at: number; value: PullRequestList }, status: "rate-limited" | "unavailable"): PullRequestList {
  return { ...list.value, stale: { status, checkedAt: list.at } };
}
