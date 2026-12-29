// MOCKED GITHUB BACKEND. An in-memory GithubService seeded with fictional
// data (src/github/fake-data.ts). Writes mutate this process's memory only, so
// the UI round-trips for real while nothing reaches GitHub. Every answer sets
// `mock: true` and the UI labels itself accordingly.
//
// Enabled only by UATU_GITHUB_FAKE=1 (see githubServiceFromEnvironment in
// ./service.ts). The scenario switch reproduces the empty and error states of
// the mockups: `ready`, `no-pull-request`, `no-credential`, `rate-limited`
// and `unavailable`; `head-not-fetched` answers like `ready` while no pull
// request's head but the checked-out branch's is local, so the file view's
// consent card shows (its Fetch succeeds at once).
//
// File contents: a changed file's head is its `new` text and its base its
// `old` text; the seed's `headTree` holds the files a pull request leaves
// unchanged (the same at head and base).
//
// Repositories: the fake answers for the repository the checkout's base
// remote names (./remote.ts) when ./fake-repositories.ts seeds it, with the
// pull request the branch names, as GitHub's detection would; any other
// checkout, or none, answers as octo-org/uatu with #642. The scenario and
// Reset data apply to every repository at once.

import { renderMarkdownToHtml } from "../render/markdown";
import {
  GITHUB_BODY_MAX_LENGTH,
  isGithubFakeScenario,
  type ChecksRollup,
  type CheckRun,
  type GithubComment,
  type GithubFakeScenario,
  type GithubSummary,
  type PendingReview,
  type PendingReviewOnGithub,
  type PullRequestDetail,
  type PullRequestFile,
  type PullRequestList,
  type PullRequestRevision,
  type PullRequestState,
  type PullRequestSummary,
  type ReviewDecision,
  type ReviewerState,
  type ReviewThread,
  type ShownPendingReview,
  type TimelineItem,
} from "../shared/github-contract";
import { assertShownPendingReview, GithubError } from "./error";
import { FAKE_VIEWER, type SeedCheck, type SeedPullRequest } from "./fake-data";
import { largePullRequestSeed } from "./fake-large";
import { FAKE_REPOSITORIES, fakeRepositoryFor, type FakeRepositorySeed } from "./fake-repositories";
import { baseRemoteName, detectionInput, parseRemoteUrl, readRepositoryGitFacts } from "./remote";
import type { GithubService, NewThreadInput, PullRequestBlob, PullRequestTreeAnswer, SubmitReviewInput } from "./service";

const HOUR_MS = 3_600_000;
// How long the fake pretends the rate limit lasts.
const RATE_LIMIT_RESET_MS = 14 * 60_000;

// The fake always has both sides of a file.
type FakeFile = PullRequestFile & { oldContents: string; newContents: string; noDiff?: true };

type PullRequestRecord = {
  repository: FakeRepositorySeed;
  seed: SeedPullRequest;
  state: PullRequestState;
  updatedAt: number;
  createdAt: number;
  files: FakeFile[];
  checks: SeedCheck[];
  reviewerStates: Map<string, ReviewerState>;
  timeline: TimelineItem[];
  threads: ReviewThread[];
  pendingReview: PendingReview | null;
};

// One seeded repository's pull requests, and the heads fetched in it
// (head-not-fetched only).
type RepositoryRecords = { seed: FakeRepositorySeed; records: Map<number, PullRequestRecord>; fetched: Set<number> };
// The repository a request is for, and the checked-out branch's pull request.
// `remote`: the checkout's local name for its GitHub base repository, when
// its URL is a GitHub one (as the real service's base remote, design D3).
type Target = { repo: RepositoryRecords; current: number | null; remote?: string };

export class FakeGithubService implements GithubService {
  readonly mock = true;
  private readonly now: () => number;
  private scenario: GithubFakeScenario;
  private seededAt = 0;
  private lastGoodAt = 0;
  private sequence = 0;
  private repositories = new Map<FakeRepositorySeed, RepositoryRecords>();
  // The session's repository id → its root on disk (absent: always uatu).
  private readonly repositoryRoot: ((repositoryId: string) => string | null) | undefined;
  // Adds the generated large pull request (#650) to octo-org/uatu.
  private readonly largePullRequest: boolean;

  constructor(options: { scenario?: string; now?: () => number; repositoryRoot?: (repositoryId: string) => string | null; largePullRequest?: boolean } = {}) {
    this.now = options.now ?? Date.now;
    this.repositoryRoot = options.repositoryRoot;
    this.largePullRequest = options.largePullRequest ?? false;
    this.scenario = isGithubFakeScenario(options.scenario) ? options.scenario : "ready";
    this.reset();
  }

  // Re-seeds the fake: every comment and review made so far is lost.
  reset(): void {
    this.seededAt = this.now();
    this.lastGoodAt = this.seededAt;
    this.sequence = 0;
    // The default repository first, so its ids stay what they always were.
    this.repositories = new Map(FAKE_REPOSITORIES.map((repository, index) => [repository, {
      seed: repository,
      records: new Map([...repository.pullRequests(), ...(index === 0 && this.largePullRequest ? [largePullRequestSeed()] : [])]
        .map(seed => [seed.number, this.recordFrom(repository, seed)])),
      fetched: new Set<number>(),
    }]));
  }

  setScenario(scenario: GithubFakeScenario): void {
    this.scenario = scenario;
    // Choosing it again shows the consent card again.
    if (scenario === "head-not-fetched") for (const repo of this.repositories.values()) repo.fetched.clear();
    if (scenario === "ready" || scenario === "no-pull-request" || scenario === "head-not-fetched") this.lastGoodAt = this.now();
  }

  async summary(repositoryId: string): Promise<GithubSummary> {
    const target = await this.target(repositoryId);
    const base = { mock: true, repository: { ...target.repo.seed.repository }, mockScenario: this.scenario };
    const current = target.current === null ? null : (target.repo.records.get(target.current) ?? null);
    const known = current ? { pullRequest: this.toSummary(current) } : {};
    switch (this.scenario) {
      case "no-credential":
        return { ...base, status: "no-credential", viewer: null, checkedAt: this.now(), stale: false,
          message: "No GitHub credential is assigned to this workspace." };
      case "no-pull-request":
        this.lastGoodAt = this.now();
        return { ...base, status: "no-pull-request", viewer: FAKE_VIEWER, checkedAt: this.lastGoodAt, stale: false };
      case "rate-limited":
        return { ...base, status: "rate-limited", viewer: FAKE_VIEWER, checkedAt: this.lastGoodAt, stale: true,
          retryAt: this.lastGoodAt + RATE_LIMIT_RESET_MS, message: "API rate limit exceeded.", ...known };
      case "unavailable":
        return { ...base, status: "unavailable", viewer: FAKE_VIEWER, checkedAt: this.lastGoodAt, stale: true,
          message: "GitHub did not answer (connection timed out).", ...known };
      case "ready":
      case "head-not-fetched":
        this.lastGoodAt = this.now();
        if (!current) return { ...base, status: "no-pull-request", viewer: FAKE_VIEWER, checkedAt: this.lastGoodAt, stale: false };
        return { ...base, status: "ready", viewer: FAKE_VIEWER, checkedAt: this.lastGoodAt, stale: false, ...known };
    }
  }

  refresh(repositoryId: string): Promise<GithubSummary> {
    return this.summary(repositoryId);
  }

  async pullRequest(repositoryId: string, number: number): Promise<PullRequestDetail> {
    this.assertReadable();
    return this.toDetail(await this.record(repositoryId, number));
  }

  async pullRequests(repositoryId: string): Promise<PullRequestList> {
    this.assertReadable();
    const { repo, remote } = await this.target(repositoryId);
    const open = [...repo.records.values()].filter(record => record.state === "OPEN");
    open.sort((a, b) => b.updatedAt - a.updatedAt);
    // Rate-limited or unreachable: the last list read, as the real service
    // answers it.
    const stale = this.scenario === "rate-limited" || this.scenario === "unavailable" ? { status: this.scenario, checkedAt: this.lastGoodAt } : undefined;
    return {
      mock: true,
      repository: { ...repo.seed.repository },
      // The remote a checkout of these fetches from, as the real service says.
      ...(remote ? { remote } : {}),
      ...(stale ? { stale } : {}),
      viewer: FAKE_VIEWER,
      pullRequests: open.map(record => {
        const summary = this.toSummary(record);
        return {
          number: summary.number,
          title: summary.title,
          author: summary.author,
          headRefName: summary.headRefName,
          headRefOid: summary.headRefOid,
          headOwner: summary.headOwner,
          isCrossRepository: summary.isCrossRepository,
          isDraft: summary.isDraft,
          reviewDecision: summary.reviewDecision,
          viewerReviewRequested: record.reviewerStates.get(FAKE_VIEWER) === "REQUESTED",
          checks: { state: summary.checks.state, passed: summary.checks.passed, failed: summary.checks.failed, pending: summary.checks.pending },
          updatedAt: summary.updatedAt,
          viewerPendingComments: summary.viewerPendingComments,
        };
      }),
    };
  }

  async addComment(repositoryId: string, number: number, body: string): Promise<PullRequestDetail> {
    const record = await this.writable(repositoryId, number);
    record.timeline.push({ kind: "comment", comment: this.comment(FAKE_VIEWER, checkedBody(body)) });
    this.touch(record);
    return this.toDetail(record);
  }

  async addReviewThread(repositoryId: string, number: number, input: NewThreadInput): Promise<PullRequestDetail> {
    const record = await this.writable(repositoryId, number);
    if (input.headOid !== record.seed.headRefOid || (input.baseOid !== undefined && input.baseOid !== record.seed.baseRefOid)) {
      throw new GithubError(409, "The pull request changed since this diff was loaded. Reload it before commenting.");
    }
    const file = record.files.find(candidate => candidate.path === input.path);
    if (!file) throw new GithubError(422, `${input.path} is not part of this pull request.`);
    const lineCount = lineCountOf(input.side === "RIGHT" ? file.newContents : file.oldContents);
    if (!Number.isInteger(input.line) || input.line < 1 || input.line > lineCount) {
      throw new GithubError(422, `Line ${input.line} is outside ${input.path}.`);
    }
    const pending = this.pendingReviewFor(record);
    if (pending.commitOid !== record.seed.headRefOid) {
      throw new GithubError(409, "Your pending review was started on an older commit. Submit or discard it first.");
    }
    const body = checkedBody(input.body);
    pending.comments.push({ id: this.id("pending"), body, bodyHtml: renderBody(body), createdAt: this.iso(this.now()),
      path: input.path, line: input.line, side: input.side });
    return this.toDetail(record);
  }

  async replyToThread(repositoryId: string, number: number, threadId: string, body: string): Promise<PullRequestDetail> {
    const record = await this.writable(repositoryId, number);
    const thread = this.thread(record, threadId);
    const text = checkedBody(body);
    this.pendingReviewFor(record).comments.push({ id: this.id("pending"), body: text, bodyHtml: renderBody(text),
      createdAt: this.iso(this.now()), path: thread.path, line: thread.line ?? 0, side: thread.side, threadId });
    return this.toDetail(record);
  }

  async setThreadResolved(repositoryId: string, number: number, threadId: string, resolved: boolean): Promise<PullRequestDetail> {
    const record = await this.writable(repositoryId, number);
    this.thread(record, threadId).isResolved = resolved;
    this.touch(record);
    return this.toDetail(record);
  }

  async editPendingComment(repositoryId: string, number: number, commentId: string, body: string): Promise<PullRequestDetail> {
    const record = await this.writable(repositoryId, number);
    const comment = record.pendingReview?.comments.find(candidate => candidate.id === commentId);
    if (!comment) throw new GithubError(404, "That pending comment no longer exists.");
    comment.body = checkedBody(body);
    comment.bodyHtml = renderBody(comment.body);
    return this.toDetail(record);
  }

  async deletePendingComment(repositoryId: string, number: number, commentId: string): Promise<PullRequestDetail> {
    const record = await this.writable(repositoryId, number);
    const pending = record.pendingReview;
    const index = pending?.comments.findIndex(candidate => candidate.id === commentId) ?? -1;
    if (!pending || index < 0) throw new GithubError(404, "That pending comment no longer exists.");
    pending.comments.splice(index, 1);
    // GitHub keeps an empty pending review; so does the fake.
    return this.toDetail(record);
  }

  async submitReview(repositoryId: string, number: number, input: SubmitReviewInput): Promise<PullRequestDetail> {
    const record = await this.writable(repositoryId, number);
    assertShownPendingReview(input.shown, onGithub(record.pendingReview));
    if (!record.pendingReview && input.headOid !== record.seed.headRefOid) {
      throw new GithubError(409, "The pull request changed. Review the latest changes before submitting.", "head-changed");
    }
    if (record.seed.author === FAKE_VIEWER && input.event !== "COMMENT") {
      throw new GithubError(422, "You can't approve or request changes on your own pull request.");
    }
    const body = input.body.trim() === "" ? "" : checkedBody(input.body);
    const comments = record.pendingReview?.comments ?? [];
    // GitHub's rule: a change request needs a body; a comment review needs a
    // body or line comments; an approval needs neither.
    if (input.event === "REQUEST_CHANGES" && body === "") throw new GithubError(422, "Explain what needs to change in the summary.");
    if (input.event === "COMMENT" && body === "" && comments.length === 0) throw new GithubError(422, "Write a summary or add a comment before submitting.");
    const threadIds: string[] = [];
    for (const pending of comments) {
      const comment: GithubComment = { id: this.id("comment"), author: FAKE_VIEWER, body: pending.body, bodyHtml: pending.bodyHtml, createdAt: this.iso(this.now()) };
      const existing = pending.threadId ? record.threads.find(thread => thread.id === pending.threadId) : undefined;
      if (existing) {
        existing.comments.push(comment);
        continue;
      }
      const file = record.files.find(candidate => candidate.path === pending.path);
      const thread: ReviewThread = {
        id: this.id("thread"), path: pending.path, line: pending.line, side: pending.side, isResolved: false, isOutdated: false,
        ...quotedLine(file, pending.side, pending.line),
        comments: [comment],
      };
      record.threads.push(thread);
      threadIds.push(thread.id);
    }
    const state = input.event === "APPROVE" ? "APPROVED" : input.event === "REQUEST_CHANGES" ? "CHANGES_REQUESTED" : "COMMENTED";
    record.timeline.push({ kind: "review", id: this.id("review"), author: FAKE_VIEWER, state, body, bodyHtml: body ? renderBody(body) : "",
      submittedAt: this.iso(this.now()), threadIds });
    const previous = record.reviewerStates.get(FAKE_VIEWER);
    // A comment-only review does not withdraw an earlier approval.
    if (state !== "COMMENTED" || previous === undefined || previous === "REQUESTED") record.reviewerStates.set(FAKE_VIEWER, state);
    record.pendingReview = null;
    this.touch(record);
    return this.toDetail(record);
  }

  // GitHub deletes a pending review whatever the pull request's state: one
  // left on a pull request merged on GitHub can still be discarded here.
  async discardReview(repositoryId: string, number: number, shown: ShownPendingReview): Promise<PullRequestDetail> {
    const record = await this.writable(repositoryId, number, { anyState: true });
    assertShownPendingReview(shown, onGithub(record.pendingReview));
    record.pendingReview = null;
    return this.toDetail(record);
  }

  // The fetch is local Git work against origin: it needs no API budget, so
  // only an unreachable remote (`unavailable`) refuses it.
  async fetchPullRequestHead(repositoryId: string, number: number): Promise<{ headOid: string }> {
    this.assertReadable();
    if (this.scenario === "unavailable") throw new GithubError(503, "Couldn't reach origin to fetch the pull request's head.");
    const { repo } = await this.target(repositoryId);
    const record = this.recordIn(repo, number);
    repo.fetched.add(number);
    return { headOid: record.seed.headRefOid };
  }

  async pullRequestBlob(repositoryId: string, number: number, input: { path: string; rev: PullRequestRevision }): Promise<PullRequestBlob> {
    this.assertReadable();
    const target = await this.target(repositoryId);
    const record = this.recordIn(target.repo, number);
    if (!this.headIsLocal(target, record)) return { state: "not-fetched" };
    const text = this.textAt(record, input.path, input.rev);
    if (text === null) throw new GithubError(404, `${input.path} is not in #${number} at its ${input.rev}.`);
    return { oid: input.rev === "base" ? record.seed.baseRefOid : record.seed.headRefOid, bytes: new TextEncoder().encode(text) };
  }

  async pullRequestTree(repositoryId: string, number: number): Promise<PullRequestTreeAnswer> {
    this.assertReadable();
    const target = await this.target(repositoryId);
    const record = this.recordIn(target.repo, number);
    if (!this.headIsLocal(target, record)) return { state: "not-fetched" };
    const paths = new Set(Object.keys(record.seed.headTree ?? {}));
    for (const file of record.files) {
      if (file.status === "removed") paths.delete(file.path);
      else paths.add(file.path);
    }
    return { headOid: record.seed.headRefOid, paths: [...paths].sort(), truncated: false };
  }

  async pullRequestCommits(repositoryId: string, number: number): Promise<{ headOid: string; baseOid: string }> {
    this.assertReadable();
    const record = await this.record(repositoryId, number);
    return { headOid: record.seed.headRefOid, baseOid: record.seed.baseRefOid };
  }

  // --- internals -------------------------------------------------------

  // The checked-out branch's head is local already; every other one only
  // after its Fetch (in head-not-fetched; every other scenario has them all).
  private headIsLocal(target: Target, record: PullRequestRecord): boolean {
    return this.scenario !== "head-not-fetched" || record.seed.number === target.current || target.repo.fetched.has(record.seed.number);
  }

  // The seeded repository the checkout's base remote names, else the
  // default; and the pull request its branch names (by `refs/pull/<n>/head`
  // upstream, or head branch and owner), else the repository's fallback.
  private async target(repositoryId: string): Promise<Target> {
    const root = this.repositoryRoot?.(repositoryId) ?? null;
    const facts = root ? await readRepositoryGitFacts(root) : null;
    const remote = facts ? baseRemoteName(facts) : null;
    const base = facts && remote ? parseRemoteUrl(facts.remotes.get(remote)!) : null;
    const seed = fakeRepositoryFor(base);
    const named = remote && base ? { remote } : {};
    if (!facts || !base || !seed) {
      const fallback = FAKE_REPOSITORIES[0]!;
      return { repo: this.repositories.get(fallback)!, current: fallback.fallbackPullRequest, ...named };
    }
    const repo = this.repositories.get(seed)!;
    const upstreamUrl = facts.upstreamRemote ? facts.remotes.get(facts.upstreamRemote) : undefined;
    const input = detectionInput(facts, base, upstreamUrl ? parseRemoteUrl(upstreamUrl) : null);
    const found = input.kind === "number"
      ? repo.records.get(input.number)
      : input.kind === "head"
        ? [...repo.records.values()].find(record => record.seed.headRefName === input.headRefName && record.seed.headOwner === input.headOwner)
        : undefined;
    return { repo, current: found?.seed.number ?? seed.fallbackPullRequest, ...named };
  }

  private textAt(record: PullRequestRecord, path: string, rev: PullRequestRevision): string | null {
    const changed = record.files.find(file => file.path === path);
    if (changed) {
      if (rev === "head") return changed.status === "removed" ? null : changed.newContents;
      return changed.status === "added" ? null : changed.oldContents;
    }
    return record.seed.headTree?.[path] ?? null;
  }

  private recordFrom(repository: FakeRepositorySeed, seed: SeedPullRequest): PullRequestRecord {
    const createdAt = this.seededAt - seed.createdHoursAgo * HOUR_MS;
    const files: FakeFile[] = seed.files.map(file => {
      const counts = file.patch ? patchLineChanges(file.patch) : countLineChanges(file.old, file.new);
      return {
        path: file.path,
        status: file.old === "" ? "added" : file.new === "" ? "removed" : "modified",
        additions: counts.additions,
        deletions: counts.deletions,
        oldContents: file.old,
        newContents: file.new,
        ...(file.patch ? { patch: file.patch } : {}),
        ...(file.noDiff ? { noDiff: true as const } : {}),
      };
    });
    const threads: ReviewThread[] = seed.threads.map(thread => {
      const file = files.find(candidate => candidate.path === thread.path);
      return {
        id: thread.id, path: thread.path, line: thread.line, side: "RIGHT", isResolved: false, isOutdated: false,
        ...quotedLine(file, "RIGHT", thread.line),
        comments: thread.comments.map(comment => this.comment(comment.author, comment.body, this.seededAt - comment.hoursAgo * HOUR_MS)),
      };
    });
    const timeline: TimelineItem[] = [
      ...seed.reviews.map(review => ({
        at: this.seededAt - review.hoursAgo * HOUR_MS,
        item: { kind: "review" as const, id: review.id, author: review.author, state: review.state, body: review.body,
          bodyHtml: renderBody(review.body), submittedAt: this.iso(this.seededAt - review.hoursAgo * HOUR_MS), threadIds: review.threadIds },
      })),
      ...seed.comments.map(comment => ({
        at: this.seededAt - comment.hoursAgo * HOUR_MS,
        item: { kind: "comment" as const, comment: this.comment(comment.author, comment.body, this.seededAt - comment.hoursAgo * HOUR_MS) },
      })),
    ].sort((a, b) => a.at - b.at).map(entry => entry.item);
    return {
      repository,
      seed,
      state: seed.state ?? "OPEN",
      createdAt,
      updatedAt: this.seededAt - seed.updatedHoursAgo * HOUR_MS,
      files,
      checks: seed.checks.map(check => ({ ...check })),
      reviewerStates: new Map(Object.entries(seed.reviewerStates)),
      timeline,
      threads,
      pendingReview: null,
    };
  }

  private async record(repositoryId: string, number: number): Promise<PullRequestRecord> {
    return this.recordIn((await this.target(repositoryId)).repo, number);
  }

  private recordIn(repo: RepositoryRecords, number: number): PullRequestRecord {
    const record = repo.records.get(number);
    const { owner, name } = repo.seed.repository;
    if (!record) throw new GithubError(404, `Pull request #${number} does not exist in ${owner}/${name}.`, "missing");
    return record;
  }

  private assertReadable(): void {
    if (this.scenario === "no-credential") throw new GithubError(401, "GitHub isn't connected for this workspace.");
  }

  private async writable(repositoryId: string, number: number, options: { anyState?: boolean } = {}): Promise<PullRequestRecord> {
    this.assertReadable();
    if (this.scenario === "rate-limited") throw new GithubError(429, "GitHub's API rate limit is exhausted. Comments and reviews are paused until it resets.");
    if (this.scenario === "unavailable") throw new GithubError(503, "GitHub is unreachable. Comments and reviews are paused.");
    const record = await this.record(repositoryId, number);
    if (record.state !== "OPEN" && !options.anyState) throw new GithubError(422, `Pull request #${number} is ${record.state.toLowerCase()}.`);
    return record;
  }

  private pendingReviewFor(record: PullRequestRecord): PendingReview {
    record.pendingReview ??= { id: this.id("pending-review"), commitOid: record.seed.headRefOid, comments: [] };
    return record.pendingReview;
  }

  private thread(record: PullRequestRecord, threadId: string): ReviewThread {
    const thread = record.threads.find(candidate => candidate.id === threadId);
    if (!thread) throw new GithubError(404, "That review thread no longer exists.");
    return thread;
  }

  private touch(record: PullRequestRecord): void {
    record.updatedAt = this.now();
  }

  private id(prefix: string): string {
    this.sequence += 1;
    return `${prefix}-${this.sequence}`;
  }

  private iso(ms: number): string {
    return new Date(ms).toISOString();
  }

  private comment(author: string, body: string, at = this.now()): GithubComment {
    return { id: this.id("comment"), author, body, bodyHtml: renderBody(body), createdAt: this.iso(at) };
  }

  private checkRuns(record: PullRequestRecord): CheckRun[] {
    const elapsed = this.now() - this.seededAt;
    return record.checks.map(check => {
      if (check.state === "PENDING" && check.finishesAfterMs !== undefined && elapsed >= check.finishesAfterMs) {
        return { name: check.name, state: "SUCCESS", detail: check.finishedDetail ?? "passed" };
      }
      if (check.state === "PENDING") {
        return { name: check.name, state: "PENDING", detail: `running ${Math.max(1, Math.round((elapsed + 9 * 60_000) / 60_000))}m` };
      }
      return { name: check.name, state: check.state, detail: check.detail };
    });
  }

  private rollup(record: PullRequestRecord): ChecksRollup {
    const runs = this.checkRuns(record);
    const passed = runs.filter(run => run.state === "SUCCESS").length;
    const failed = runs.filter(run => run.state === "FAILURE").length;
    const pending = runs.filter(run => run.state === "PENDING").length;
    return { state: failed > 0 ? "FAILURE" : pending > 0 ? "PENDING" : "SUCCESS", passed, failed, pending, runs };
  }

  private reviewDecision(record: PullRequestRecord): ReviewDecision {
    const states = [...record.reviewerStates.values()];
    if (states.includes("CHANGES_REQUESTED")) return "CHANGES_REQUESTED";
    const approvals = states.filter(state => state === "APPROVED").length;
    return approvals >= record.repository.settings.requiredApprovals ? "APPROVED" : "REVIEW_REQUIRED";
  }

  // Why GitHub would refuse a merge now, most important first (empty when
  // it would merge). Read-only: the fake never merges.
  private mergeBlockers(record: PullRequestRecord): string[] {
    if (record.state === "MERGED") return ["Already merged."];
    if (record.state === "CLOSED") return ["Closed."];
    const blockers: string[] = [];
    if (record.seed.isDraft) blockers.push("Draft: mark it ready for review on GitHub first.");
    if (record.seed.conflicting) blockers.push(`Conflicts with ${record.seed.baseRefName} must be resolved.`);
    blockers.push(...reviewBlockers([...record.reviewerStates.values()], record.repository.settings.requiredApprovals, record.seed.baseRefName));
    const runs = this.checkRuns(record);
    const failing = runs.filter(run => run.state === "FAILURE").map(run => run.name);
    if (failing.length > 0) blockers.push(`Required ${failing.length === 1 ? "check" : "checks"} failing: ${failing.join(", ")}.`);
    const pending = runs.filter(run => run.state === "PENDING").map(run => run.name);
    if (pending.length > 0) blockers.push(`Waiting for required ${pending.length === 1 ? "check" : "checks"}: ${pending.join(", ")}.`);
    return blockers;
  }

  private toSummary(record: PullRequestRecord): PullRequestSummary {
    const seed = record.seed;
    const { host, owner, name } = record.repository.repository;
    return {
      number: seed.number,
      title: seed.title,
      url: `https://${host}/${owner}/${name}/pull/${seed.number}`,
      state: record.state,
      isDraft: seed.isDraft,
      author: seed.author,
      baseRefName: seed.baseRefName,
      headRefName: seed.headRefName,
      baseRefOid: seed.baseRefOid,
      headRefOid: seed.headRefOid,
      isCrossRepository: seed.isCrossRepository,
      headOwner: seed.headOwner,
      reviewDecision: this.reviewDecision(record),
      checks: this.rollup(record),
      reviewers: [...record.reviewerStates.entries()].map(([login, state]) => ({ login, state })),
      commits: seed.commits,
      changedFiles: record.files.length,
      additions: record.files.reduce((sum, file) => sum + file.additions, 0),
      deletions: record.files.reduce((sum, file) => sum + file.deletions, 0),
      createdAt: this.iso(record.createdAt),
      updatedAt: this.iso(record.updatedAt),
      viewerPendingComments: record.pendingReview?.comments.length ?? 0,
    };
  }

  private toDetail(record: PullRequestRecord): PullRequestDetail {
    const seed = record.seed;
    return {
      mock: true,
      repository: { ...record.repository.repository },
      viewer: FAKE_VIEWER,
      summary: this.toSummary(record),
      body: seed.body,
      bodyHtml: renderBody(seed.body),
      timeline: record.timeline.map(item => structuredClone(item)),
      threads: record.threads.map(thread => structuredClone(thread)),
      pendingReview: record.pendingReview ? structuredClone(record.pendingReview) : null,
      // A file seeded with GitHub's patch, or with no diff, is sent as GitHub
      // sends it.
      files: record.files.map(({ oldContents, newContents, noDiff, ...file }) => (file.patch || noDiff ? file : { ...file, oldContents, newContents })),
      mergeReadiness: (() => {
        const blockers = this.mergeBlockers(record);
        return {
          mergeable: blockers.length === 0,
          blockers,
          allowedMethods: [...record.repository.settings.allowed],
          deleteBranchOnMerge: record.repository.settings.deleteBranchOnMerge,
        };
      })(),
    };
  }
}

// The review rules' blockers, every one that holds: a change request and
// too few approvals are separate rules, so a change request never hides
// that approvals are still missing.
export function reviewBlockers(states: readonly string[], requiredApprovals: number, baseRefName: string): string[] {
  const blockers: string[] = [];
  if (states.includes("CHANGES_REQUESTED")) blockers.push("Changes were requested; that reviewer must approve.");
  const approvals = states.filter(state => state === "APPROVED").length;
  if (approvals < requiredApprovals) {
    blockers.push(`${baseRefName} requires ${requiredApprovals} approving ${requiredApprovals === 1 ? "review" : "reviews"}.`);
  }
  return blockers;
}

function checkedBody(body: string): string {
  if (typeof body !== "string" || body.trim() === "") throw new GithubError(422, "The comment is empty.");
  if (body.length > GITHUB_BODY_MAX_LENGTH) throw new GithubError(422, `Comments are limited to ${GITHUB_BODY_MAX_LENGTH} characters.`);
  return body;
}

function renderBody(body: string): string {
  return renderMarkdownToHtml(body).html;
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function lineCountOf(text: string): number {
  return splitLines(text).length;
}

// No GitHub diffHunk in the fake. Walk the same common lines as the file
// counts so a context line still reads as context after an insertion.
function quotedLine(file: FakeFile | undefined, side: ReviewThread["side"], line: number): Pick<ReviewThread, "lineText" | "lineMarker"> {
  if (!file) return { lineText: "" };
  const { a, b, lengths } = compareLines(file.oldContents, file.newContents);
  const right = side === "RIGHT";
  const lineText = (right ? b : a)[line - 1];
  if (lineText === undefined) return { lineText: "" };
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      if ((right ? j : i) === line - 1) return { lineText, lineMarker: " " };
      i++;
      j++;
    } else if (lengths[i + 1]![j]! >= lengths[i]![j + 1]!) i++;
    else j++;
  }
  return { lineText, lineMarker: right ? "+" : "-" };
}

// Added and deleted line counts from a patch's hunks.
function patchLineChanges(patch: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  return { additions, deletions };
}

// Added and deleted line counts between two texts, from a longest common
// subsequence of their lines. The fake's files are small, so O(n·m) is fine.
export function countLineChanges(before: string, after: string): { additions: number; deletions: number } {
  const { a, b, lengths } = compareLines(before, after);
  const common = lengths[0]![0]!;
  return { additions: b.length - common, deletions: a.length - common };
}

function compareLines(before: string, after: string) {
  const a = splitLines(before);
  const b = splitLines(after);
  const lengths: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lengths[i]![j] = a[i] === b[j] ? lengths[i + 1]![j + 1]! + 1 : Math.max(lengths[i + 1]![j]!, lengths[i]![j + 1]!);
    }
  }
  return { a, b, lengths };
}

// The pending review as GitHub's write check reads it: one page (100) of its
// comment ids and their total.
function onGithub(review: PendingReview | null): PendingReviewOnGithub {
  return review ? { id: review.id, commentIds: review.comments.slice(0, 100).map(comment => comment.id), commentCount: review.comments.length } : null;
}
