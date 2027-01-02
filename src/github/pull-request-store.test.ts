import { describe, expect, test } from "bun:test";

import type { GithubSummary, PullRequestDetail, PullRequestSummary } from "../shared/github-contract";
import { githubApi, GithubRequestError } from "./client";
import { PullRequestStore, pullRequestMissing, pullRequestPreviewParams, pullRequestRepository, retryAfterSummary, scopedPullRequestNumber } from "./pull-request-store";

function withBranchPullRequest(store: PullRequestStore, number: number | null): void {
  const summary = {
    status: number === null ? "no-pull-request" : "ready",
    mock: true,
    repository: null,
    viewer: "octo-reviewer",
    checkedAt: 0,
    stale: false,
    ...(number === null ? {} : { pullRequest: { number } as PullRequestSummary }),
  } satisfies GithubSummary;
  store.state = { ...store.state, repositoryId: "repo", summary };
}

describe("scopedPullRequestNumber", () => {
  test("a pick other than the branch's own pull request scopes the workspace", () => {
    expect(scopedPullRequestNumber(639, 642)).toBe(639);
    expect(scopedPullRequestNumber(639, null)).toBe(639);
  });

  test("no pick, or the branch's own, is no scope", () => {
    expect(scopedPullRequestNumber(null, 642)).toBeNull();
    expect(scopedPullRequestNumber(642, 642)).toBeNull();
  });
});

describe("PullRequestStore selection", () => {
  test("the current pull request is the pick, else the branch's own", () => {
    const store = new PullRequestStore();
    withBranchPullRequest(store, 642);
    expect(store.currentNumber()).toBe(642);
    store.select(639);
    expect(store.scopedNumber()).toBe(639);
    expect(store.currentNumber()).toBe(639);
    store.select(null);
    expect(store.scopedNumber()).toBeNull();
    expect(store.currentNumber()).toBe(642);
  });

  test("picking the branch's own pull request returns to it", () => {
    const store = new PullRequestStore();
    withBranchPullRequest(store, 642);
    store.select(639);
    store.select(642);
    expect(store.scopedNumber()).toBeNull();
    expect(store.currentNumber()).toBe(642);
  });

  test("a branch without a pull request can still show a picked one", () => {
    const store = new PullRequestStore();
    withBranchPullRequest(store, null);
    expect(store.currentNumber()).toBeNull();
    store.select(627);
    expect(store.currentNumber()).toBe(627);
  });

  test("a pick waits for the summary to say which pull request is the branch's own", () => {
    const store = new PullRequestStore();
    store.select(642);
    expect(store.scopedNumber()).toBeNull();
    withBranchPullRequest(store, 642);
    expect(store.scopedNumber()).toBeNull();
    store.select(639);
    withBranchPullRequest(store, 642);
    expect(store.scopedNumber()).toBe(639);
  });

  test("the branch's own pull request, opened before the summary named it, is no pick after the branch loses it", () => {
    const store = new PullRequestStore();
    store.state = { ...store.state, repositoryId: "repo" };
    const summary = (number: number | null): GithubSummary => ({
      status: number === null ? "no-pull-request" : "ready", mock: true, repository: null, viewer: "octo-reviewer", checkedAt: 0, stale: false,
      ...(number === null ? {} : { pullRequest: { number } as PullRequestSummary }),
    });
    store.select(642);
    store.applySummary(summary(642));
    expect(store.scopedNumber()).toBeNull();
    store.applySummary(summary(null));
    expect(store.scopedNumber()).toBeNull();
    expect(store.currentNumber()).toBeNull();
    // A real pick still counts.
    store.select(627);
    expect(store.scopedNumber()).toBe(627);
  });

  test("a pick stays a pick when GitHub stops answering about the branch, if it answered before", () => {
    const store = new PullRequestStore();
    store.state = { ...store.state, repositoryId: "repo" };
    const answer = (status: GithubSummary["status"], number?: number): GithubSummary => ({
      status, mock: true, repository: null, viewer: "octo-reviewer", checkedAt: 0, stale: false,
      ...(number === undefined ? {} : { pullRequest: { number } as PullRequestSummary }),
    });
    store.select(639);
    // Never answered: a preview, not a pick.
    store.applySummary(answer("no-credential"));
    expect(store.scopedNumber()).toBeNull();
    store.applySummary(answer("ready", 642));
    expect(store.scopedNumber()).toBe(639);
    // The credential goes: the pick stays, against the branch's last known #642.
    store.applySummary(answer("no-credential"));
    expect(store.scopedNumber()).toBe(639);
    store.select(642);
    expect(store.scopedNumber()).toBeNull();
  });

  test("a pull request whose head is the checked-out branch is never a pick", () => {
    const store = new PullRequestStore();
    withBranchPullRequest(store, null);
    store.state = { ...store.state, branch: "feat/view-pr" };
    store.select(642);
    expect(store.scopedNumber()).toBe(642);
    store.applyDetail({ summary: { number: 642, headRefName: "feat/view-pr", isCrossRepository: false } } as PullRequestDetail, "repo");
    expect(store.scopedNumber()).toBeNull();
    store.applyDetail({ summary: { number: 627, headRefName: "feat/view-pr", isCrossRepository: true } } as PullRequestDetail, "repo");
    store.select(627);
    expect(store.scopedNumber()).toBe(627);
  });

  test("no pick is in force while GitHub cannot say which pull request is the branch's", () => {
    const store = new PullRequestStore();
    store.state = { ...store.state, repositoryId: "repo", summary: { status: "no-credential", mock: true, repository: null, viewer: null, checkedAt: 0, stale: false } };
    store.select(642);
    expect(store.scopedNumber()).toBeNull();
    expect(store.currentNumber()).toBeNull();
  });

  test("selection changes notify subscribers once, and repeats do not", () => {
    const store = new PullRequestStore();
    withBranchPullRequest(store, 642);
    let calls = 0;
    store.subscribe(() => { calls += 1; });
    store.select(639);
    store.select(639);
    store.select(null);
    expect(calls).toBe(2);
  });
});

describe("PullRequestStore pending reviews elsewhere", () => {
  const detail = (number: number, pending: number) => ({
    summary: { number } as PullRequestSummary,
    pendingReview: pending ? { id: "r", commitOid: "c", comments: Array.from({ length: pending }, (_, index) => ({ id: `p${index}` })) } : null,
  }) as unknown as PullRequestDetail;

  test("lists the viewer's pending reviews on other pull requests, from details and the open list", () => {
    const store = new PullRequestStore();
    withBranchPullRequest(store, 642);
    store.applyDetail(detail(639, 1), "repo");
    store.applyDetail(detail(627, 0), "repo");
    store.applyList({ mock: true, repository: { host: "github.com", owner: "o", name: "r" }, viewer: "me", pullRequests: [
      { number: 618, viewerPendingComments: 2 }, { number: 639, viewerPendingComments: 0 },
    ] } as never);
    // A detail this page read wins over the list's older count.
    expect(store.pendingElsewhere([642])).toEqual([{ number: 618, count: 2 }, { number: 639, count: 1 }]);
    expect(store.pendingElsewhere([639, 642])).toEqual([{ number: 618, count: 2 }]);
    expect(store.pendingCount(639)).toBe(1);
    expect(store.pendingCount(618)).toBe(2);
    expect(store.pendingCount(1)).toBe(0);
  });

  test("keeps the branch's last known pending count once a summary no longer names its pull request", () => {
    const store = new PullRequestStore();
    const summary = (status: GithubSummary["status"], pullRequest?: Partial<PullRequestSummary>) => ({
      status, mock: true, repository: null, viewer: "v", checkedAt: 0, stale: false,
      ...(pullRequest ? { pullRequest: pullRequest as PullRequestSummary } : {}),
    }) satisfies GithubSummary;
    store.applySummary(summary("ready", { number: 642, viewerPendingComments: 2 }));
    expect(store.pendingElsewhere([])).toEqual([{ number: 642, count: 2 }]);
    // No pull request for the branch any more, then no credential: still known.
    store.applySummary(summary("no-pull-request"));
    expect(store.pendingElsewhere([])).toEqual([{ number: 642, count: 2 }]);
    store.applySummary(summary("no-credential"));
    expect(store.pendingElsewhere([])).toEqual([{ number: 642, count: 2 }]);
    // A finished review is known too.
    store.applySummary(summary("ready", { number: 642, viewerPendingComments: 0 }));
    expect(store.pendingElsewhere([])).toEqual([]);
  });

  test("a repository that isn't on GitHub turns the pull request surfaces off", () => {
    const store = new PullRequestStore();
    const base = { mock: false, repository: null, viewer: null, checkedAt: 0, stale: false } as const;
    store.applySummary({ ...base, status: "not-github" });
    expect(store.state.enabled).toBe(false);
    store.applySummary({ ...base, status: "no-pull-request" });
    expect(store.state.enabled).toBe(true);
  });
});

describe("PullRequestStore retry", () => {
  test("says Retrying while it runs, then whether GitHub answered", async () => {
    const { githubApi } = await import("./client");
    const original = githubApi.refresh;
    const stale = { status: "unavailable", mock: true, repository: null, viewer: "v", checkedAt: 1, stale: true } satisfies GithubSummary;
    let answer: GithubSummary = stale;
    githubApi.refresh = async () => answer;
    try {
      const store = new PullRequestStore();
      withBranchPullRequest(store, null);
      const seen: string[] = [];
      store.subscribe(() => seen.push(store.state.retry?.status ?? "none"));
      await store.retry();
      expect(seen[0]).toBe("running");
      expect(store.state.retry).toMatchObject({ status: "done", recovered: false });
      answer = { ...stale, status: "ready", stale: false, checkedAt: 2 };
      await store.retry();
      expect(store.state.retry).toMatchObject({ status: "done", recovered: true });
    } finally {
      githubApi.refresh = original;
    }
  });
});

describe("retryAfterSummary", () => {
  const done = { status: "done", at: 5, recovered: false } as const;
  test("a finished Retry's outcome goes once GitHub's status changes", () => {
    expect(retryAfterSummary(done, "rate-limited", "unavailable")).toBeNull();
    expect(retryAfterSummary(done, "rate-limited", "ready")).toBeNull();
    expect(retryAfterSummary(done, "rate-limited", "rate-limited")).toBe(done);
    expect(retryAfterSummary(null, "ready", "rate-limited")).toBeNull();
  });
  test("a running Retry keeps going", () => {
    expect(retryAfterSummary({ status: "running" }, "rate-limited", "ready")).toEqual({ status: "running" });
  });
  test("the store drops it when a refresh brings another status", () => {
    const store = new PullRequestStore();
    const base = { status: "rate-limited", mock: true, repository: null, viewer: "v", checkedAt: 1, stale: true } satisfies GithubSummary;
    store.applySummary(base);
    store.state = { ...store.state, retry: done };
    store.applySummary({ ...base, checkedAt: 2 });
    expect(store.state.retry).toBe(done);
    store.applySummary({ ...base, status: "unavailable", checkedAt: 3 });
    expect(store.state.retry).toBeNull();
  });
});

describe("pull request URLs", () => {
  const repo = "/work/uatu";
  test("?pr=<n> alone names the workspace's pull request repository", () => {
    expect(pullRequestPreviewParams(new URLSearchParams("pr=642"), repo)).toEqual({ repositoryId: repo, number: 642, tab: "conversation" });
    expect(pullRequestPreviewParams(new URLSearchParams("pr=642&tab=files&file=a.md"), repo)).toEqual({ repositoryId: repo, number: 642, tab: "files", file: "a.md" });
    expect(pullRequestPreviewParams(new URLSearchParams("pr=642&tab=files&thread=T1"), repo)).toEqual({ repositoryId: repo, number: 642, tab: "files", thread: "T1" });
    // A thread belongs to Files changed.
    expect(pullRequestPreviewParams(new URLSearchParams("pr=642&thread=T1"), repo)).toEqual({ repositoryId: repo, number: 642, tab: "conversation" });
  });
  test("`path=` opens the file view, at the head unless `rev=base`", () => {
    expect(pullRequestPreviewParams(new URLSearchParams("pr=639&path=docs%2Fterminal.md"), repo)).toEqual({ repositoryId: repo, number: 639, tab: "file", path: "docs/terminal.md", rev: "head" });
    expect(pullRequestPreviewParams(new URLSearchParams("pr=639&path=docs/terminal.md&rev=base"), repo)?.rev).toBe("base");
    expect(pullRequestPreviewParams(new URLSearchParams("pr=639&path=docs/terminal.md&rev=tip"), repo)?.rev).toBe("head");
    // The file wins over a tab.
    expect(pullRequestPreviewParams(new URLSearchParams("pr=639&tab=files&path=a.md"), repo)?.tab).toBe("file");
    expect(pullRequestPreviewParams(new URLSearchParams("pr=639&path=%20"), repo)?.tab).toBe("conversation");
  });
  test("older URLs that name the repository keep working", () => {
    expect(pullRequestPreviewParams(new URLSearchParams(`repository=${encodeURIComponent("/other")}&pr=7`), repo)?.repositoryId).toBe("/other");
    expect(pullRequestPreviewParams(new URLSearchParams("repository=&pr=7"), repo)?.repositoryId).toBe(repo);
  });
  test("no number, a bad number, or no repository names nothing", () => {
    expect(pullRequestPreviewParams(new URLSearchParams("pr=abc"), repo)).toBeNull();
    expect(pullRequestPreviewParams(new URLSearchParams("pr=0"), repo)).toBeNull();
    expect(pullRequestPreviewParams(new URLSearchParams(""), repo)).toBeNull();
    expect(pullRequestPreviewParams(new URLSearchParams("pr=642"), null)).toBeNull();
  });
  test("the default for a short URL is the first Git repository", () => {
    const repositories = [{ id: "a", metadata: { status: "non-git" } }, { id: "b", metadata: { status: "git" } }, { id: "c", metadata: { status: "git" } }];
    expect(pullRequestRepository(repositories)?.id).toBe("b");
    expect(pullRequestRepository([])).toBeNull();
  });
  test("a chosen Git repository wins; a chosen id that names none, or a non-Git one, doesn't", () => {
    const repositories = [{ id: "a", metadata: { status: "non-git" } }, { id: "b", metadata: { status: "git" } }, { id: "c", metadata: { status: "git" } }];
    expect(pullRequestRepository(repositories, "c")?.id).toBe("c");
    expect(pullRequestRepository(repositories, "a")?.id).toBe("b");
    expect(pullRequestRepository(repositories, "gone")?.id).toBe("b");
  });
});

describe("PullRequestStore repository choice", () => {
  const snapshot = (id: string, label: string, branch: string, status = "git") =>
    ({ id, label, metadata: { status, branch, commitShort: "abc1234" } }) as unknown as import("../shared/types").RepositorySnapshot;
  const summary = (owner: string, name: string): GithubSummary => ({ status: "no-pull-request", mock: true, repository: { host: "github.com", owner, name }, viewer: "v", checkedAt: 0, stale: false });
  const ready: GithubSummary = { ...summary("octo-org", "uatu"), status: "ready", pullRequest: { number: 42, viewerPendingComments: 0 } as PullRequestSummary };
  const docs = snapshot("/docs", "docs", "main");
  const uatu = snapshot("/uatu", "uatu", "feat/login");

  function settled(store: PullRequestStore): Promise<void> {
    if (!store.state.loading) return Promise.resolve();
    return new Promise(resolve => {
      const stop = store.subscribe(() => {
        if (store.state.loading) return;
        stop();
        resolve();
      });
    });
  }

  for (const status of ["not-github", "no-pull-request"] as const) {
    test(`the only detected PR wins in either order alongside ${status}, until a repository is chosen`, async () => {
      const { githubApi } = await import("./client");
      const original = githubApi.summary;
      const other = status === "not-github" ? { ...summary("octo-org", "docs"), status, repository: null } : summary("octo-org", "docs");
      const asked: string[] = [];
      githubApi.summary = async id => { asked.push(id); return id === "/uatu" ? ready : other; };
      try {
        for (const repositories of [[docs, uatu], [uatu, docs]]) {
          const store = new PullRequestStore();
          asked.length = 0;
          store.syncRepositories(repositories);
          await settled(store);
          expect(store.state).toMatchObject({ repositoryId: "/uatu", branch: "feat/login", enabled: true });
          expect(store.currentNumber()).toBe(42);
          expect(store.workingRepository()?.id).toBe(repositories[0]!.id);
          expect(store.otherRepositoryChosen()).toBe(repositories[0] === docs);
          store.syncRepositories([...repositories]);
          expect(asked).toEqual(repositories[0] === docs ? ["/docs", "/uatu"] : ["/uatu"]);
          store.applyList({ repository: ready.repository, pullRequests: [{ number: 7, viewerPendingComments: 2 }] } as never);
          store.chooseRepository("/docs");
          await settled(store);
          await store.refresh(false);
          expect(store.state).toMatchObject({ repositoryId: "/docs", branch: "main", enabled: status !== "not-github" });
          expect(store.currentNumber()).toBeNull();
          expect(store.pendingCount(7)).toBe(0);
          expect(asked.slice(-2)).toEqual(["/docs", "/docs"]);
        }
      } finally {
        githubApi.summary = original;
      }
    });
  }

  test("a branch change in another repository restarts discovery; an explicit choice beats its late result", async () => {
    const { githubApi } = await import("./client");
    const original = githubApi.summary;
    const started = Promise.withResolvers<void>();
    const late = Promise.withResolvers<GithubSummary>();
    let pending = false;
    githubApi.summary = id => {
      if (id === "/uatu" && pending) { started.resolve(); return late.promise; }
      return Promise.resolve(summary("octo-org", id.slice(1)));
    };
    try {
      const store = new PullRequestStore();
      store.syncRepositories([docs, snapshot("/uatu", "uatu", "main")]);
      await settled(store);
      expect(store.state.repositoryId).toBe("/docs");
      pending = true;
      store.syncRepositories([docs, uatu]);
      await started.promise;
      store.chooseRepository("/docs");
      store.select(7);
      await settled(store);
      late.resolve(ready);
      await late.promise;
      expect(store.state.repositoryId).toBe("/docs");
      expect(store.scopedNumber()).toBe(7);
      expect(store.branchNumber()).toBeNull();
    } finally {
      githubApi.summary = original;
    }
  });

  test("without a detected PR, Browse stays available even if a local-only repository comes first", async () => {
    const { githubApi } = await import("./client");
    const original = githubApi.summary;
    githubApi.summary = async id => id === "/docs"
      ? { ...summary("octo-org", "docs"), status: "not-github", repository: null }
      : summary("octo-org", "uatu");
    try {
      const store = new PullRequestStore();
      store.syncRepositories([docs, uatu]);
      await settled(store);
      expect(store.state).toMatchObject({ repositoryId: "/uatu", enabled: true, summary: { status: "no-pull-request" } });
      expect(store.workingRepository()?.id).toBe("/docs");
    } finally {
      githubApi.summary = original;
    }
  });

  test("lists the Git repositories, chooses another, and names each by GitHub once known", async () => {
    const { githubApi } = await import("./client");
    const original = githubApi.summary;
    const asked: string[] = [];
    githubApi.summary = async repositoryId => {
      asked.push(repositoryId);
      return repositoryId === "/docs" ? summary("octo-org", "docs") : summary("octo-org", "uatu");
    };
    try {
      const store = new PullRequestStore();
      store.syncRepositories([snapshot("/uatu", "uatu", "main"), snapshot("/notes", "notes", "", "non-git"), snapshot("/docs", "docs", "feat/search")]);
      await settled(store);
      expect(store.state.repositoryId).toBe("/uatu");
      expect(store.repositories()).toEqual([{ id: "/uatu", label: "uatu", github: "octo-org/uatu" }, { id: "/docs", label: "docs", github: "octo-org/docs" }]);
      expect(store.otherRepositoryChosen()).toBe(false);

      store.select(7);
      store.chooseRepository("/docs");
      await settled(store);
      // Another repository: its branch, its summary, and no pick carried over.
      expect(store.state).toMatchObject({ repositoryId: "/docs", branch: "feat/search" });
      expect(store.scopedNumber()).toBeNull();
      expect(store.otherRepositoryChosen()).toBe(true);
      expect(store.githubName("/docs")).toBe("octo-org/docs");
      expect(asked).toEqual(["/uatu", "/docs", "/docs"]);

      // An id that names none of them changes nothing.
      store.chooseRepository("/gone");
      store.chooseRepository("/notes");
      expect(store.state.repositoryId).toBe("/docs");
    } finally {
      githubApi.summary = original;
    }
  });

  test("a detail failure for a number in one repository is not said for that number in another", async () => {
    const { githubApi } = await import("./client");
    const original = { summary: githubApi.summary, pullRequest: githubApi.pullRequest };
    githubApi.summary = async repositoryId => repositoryId === "/docs" ? summary("octo-org", "docs") : summary("octo-org", "uatu");
    githubApi.pullRequest = async () => { throw new GithubRequestError(404, "No such pull request.", "missing"); };
    try {
      const store = new PullRequestStore();
      store.syncRepositories([snapshot("/uatu", "uatu", "main"), snapshot("/docs", "docs", "feat/search")]);
      await store.loadDetail(7).catch(() => undefined);
      expect(store.detailError(7)).toBe("No such pull request.");
      expect(store.detailMissing(7)).toBe(true);
      store.chooseRepository("/docs");
      expect(store.detailError(7)).toBeNull();
      expect(store.detailMissing(7)).toBe(false);
    } finally {
      Object.assign(githubApi, original);
    }
  });

  test("a detail read for one repository that answers after another became active is not kept for that number", async () => {
    const { githubApi } = await import("./client");
    const original = { summary: githubApi.summary, pullRequest: githubApi.pullRequest };
    githubApi.summary = async repositoryId => repositoryId === "/docs" ? summary("octo-org", "docs") : summary("octo-org", "uatu");
    const answers: Array<{ repository: string; settle: (outcome: "ok" | "missing") => void }> = [];
    githubApi.pullRequest = target => new Promise((resolve, reject) => {
      answers.push({
        repository: target.repository,
        settle: outcome => outcome === "ok"
          ? resolve({ summary: { number: target.number, title: `${target.repository} #${target.number}` } } as unknown as PullRequestDetail)
          : reject(new GithubRequestError(404, "No such pull request.", "missing")),
      });
    });
    try {
      const store = new PullRequestStore();
      store.syncRepositories([snapshot("/uatu", "uatu", "main"), snapshot("/docs", "docs", "feat/search")]);
      const found = store.loadDetail(7);
      const missing = store.loadDetail(8);
      store.chooseRepository("/docs");
      answers[0]!.settle("ok");
      answers[1]!.settle("missing");
      // Its caller still gets the answer; the store keeps neither for /docs.
      expect((await found).summary.title).toBe("/uatu #7");
      await missing.catch(() => undefined);
      expect(store.detail(7)).toBeNull();
      expect(store.detailError(8)).toBeNull();
      expect(store.detailMissing(8)).toBe(false);
      // A write's answer named for /uatu is not kept either; one for /docs is.
      store.applyDetail({ summary: { number: 9, title: "/uatu #9" } } as unknown as PullRequestDetail, "/uatu");
      expect(store.detail(9)).toBeNull();
      const docs = store.loadDetail(7);
      answers[2]!.settle("ok");
      await docs;
      expect(store.detail(7)?.summary.title).toBe("/docs #7");
    } finally {
      Object.assign(githubApi, original);
    }
  });

  test("asking for a pull request while it is being read shares that read; asking after it answered reads again", async () => {
    const { githubApi } = await import("./client");
    const original = { summary: githubApi.summary, pullRequest: githubApi.pullRequest };
    githubApi.summary = async () => summary("octo-org", "uatu");
    let reads = 0;
    githubApi.pullRequest = async target => {
      reads += 1;
      return { summary: { number: target.number, title: `read ${reads}` } } as unknown as PullRequestDetail;
    };
    try {
      const store = new PullRequestStore();
      // The summary's answer first, so only the detail reads are counted.
      const summarized = new Promise<void>(resolve => {
        const stop = store.subscribe(() => { if (store.state.summary) { stop(); resolve(); } });
      });
      store.syncRepositories([snapshot("/uatu", "uatu", "main")]);
      await summarized;
      let emitted = 0;
      store.subscribe(() => { emitted += 1; });
      const [first, second] = await Promise.all([store.loadDetail(7), store.loadDetail(7)]);
      expect(reads).toBe(1);
      expect(first).toBe(second);
      expect(emitted).toBe(1);
      expect((await store.loadDetail(7)).summary.title).toBe("read 2");
      // Another number is its own read.
      await Promise.all([store.loadDetail(7), store.loadDetail(8)]);
      expect(reads).toBe(4);
    } finally {
      Object.assign(githubApi, original);
    }
  });

  // Each read waits until the test answers it, numbered from 1.
  async function controlledReads(): Promise<{ store: PullRequestStore; started: () => number; answer: (read: number) => void; restore: () => void }> {
    const { githubApi } = await import("./client");
    const original = { summary: githubApi.summary, pullRequest: githubApi.pullRequest };
    githubApi.summary = async () => summary("octo-org", "uatu");
    const answers: Array<() => void> = [];
    githubApi.pullRequest = target => new Promise(resolve => {
      const read = answers.length + 1;
      answers.push(() => resolve({ summary: { number: target.number, title: `read ${read}` } } as unknown as PullRequestDetail));
    });
    const store = new PullRequestStore();
    const summarized = new Promise<void>(resolve => {
      const stop = store.subscribe(() => { if (store.state.summary) { stop(); resolve(); } });
    });
    store.syncRepositories([snapshot("/uatu", "uatu", "main")]);
    await summarized;
    return { store, started: () => answers.length, answer: read => answers[read - 1]!(), restore: () => Object.assign(githubApi, original) };
  }

  test("a fresh ask while a read is under way gets the answer of one read that starts after it", async () => {
    const reads = await controlledReads();
    try {
      // Arrival: the view and the pane share one read.
      const view = reads.store.loadDetail(7);
      const pane = reads.store.loadDetail(7);
      expect(reads.started()).toBe(1);
      // A newer summary, then focus: both need data newer than read 1, and
      // share the one follow-up read.
      const changed = reads.store.loadDetail(7, undefined, { fresh: true });
      const focus = reads.store.loadDetail(7, undefined, { fresh: true });
      expect(reads.started()).toBe(1);
      reads.answer(1);
      expect((await view).summary.title).toBe("read 1");
      expect(await pane).toBe(await view);
      await Bun.sleep(0);
      expect(reads.started()).toBe(2);
      reads.answer(2);
      expect((await changed).summary.title).toBe("read 2");
      expect(await focus).toBe(await changed);
      expect(reads.store.detail(7)?.summary.title).toBe("read 2");
      // With nothing under way, a fresh ask reads at once.
      const again = reads.store.loadDetail(7, undefined, { fresh: true });
      expect(reads.started()).toBe(3);
      reads.answer(3);
      expect((await again).summary.title).toBe("read 3");
    } finally {
      reads.restore();
    }
  });

  test("a read that began before a write answered does not replace it; one that began after does", async () => {
    const reads = await controlledReads();
    try {
      // A read under way when the reviewer's own write answers.
      const before = reads.store.loadDetail(7);
      reads.store.applyDetail({ summary: { number: 7, title: "written" } } as unknown as PullRequestDetail, "/uatu");
      reads.answer(1);
      // Its caller gets the newer detail; the store keeps it.
      expect((await before).summary.title).toBe("written");
      expect(reads.store.detail(7)?.summary.title).toBe("written");

      // A read that starts after the write is kept.
      const after = reads.store.loadDetail(7, undefined, { fresh: true });
      reads.answer(2);
      expect((await after).summary.title).toBe("read 2");
      expect(reads.store.detail(7)?.summary.title).toBe("read 2");
    } finally {
      reads.restore();
    }
  });

  test("a session with no Git repository asks once whether it serves GitHub, and off turns the pull request surfaces off", async () => {
    const { githubApi } = await import("./client");
    const original = githubApi.availability;
    let asked = 0;
    let answer: () => Promise<{ enabled: boolean }> = async () => ({ enabled: true });
    githubApi.availability = () => { asked += 1; return answer(); };
    try {
      const served = new PullRequestStore();
      served.syncRepositories([snapshot("/notes", "notes", "", "non-git")]);
      served.syncRepositories([snapshot("/notes", "notes", "", "non-git")]);
      await Promise.resolve();
      expect(asked).toBe(1);
      expect(served.state.enabled).toBeNull();

      answer = async () => ({ enabled: false });
      const off = new PullRequestStore();
      const emitted = new Promise<void>(resolve => off.subscribe(resolve));
      off.syncRepositories([snapshot("/notes", "notes", "", "non-git")]);
      await emitted;
      expect(off.state.enabled).toBe(false);
      expect(asked).toBe(2);
    } finally {
      githubApi.availability = original;
    }
  });

  test("a session with a Git repository and GitHub off: its summary says so, with no error", async () => {
    const { githubApi } = await import("./client");
    const original = githubApi.summary;
    githubApi.summary = async () => ({ enabled: false });
    try {
      const store = new PullRequestStore();
      store.syncRepositories([snapshot("/uatu", "uatu", "main")]);
      await store.refresh(false);
      expect(store.state).toMatchObject({ enabled: false, summary: null, loading: false, error: null });
    } finally {
      githubApi.summary = original;
    }
  });

  test("a choice made before the snapshots arrive (a pull request URL at boot) applies when they do", async () => {
    const { githubApi } = await import("./client");
    const original = githubApi.summary;
    const asked: string[] = [];
    githubApi.summary = async id => { asked.push(id); return id === "/uatu" ? ready : summary("octo-org", "docs"); };
    try {
      const store = new PullRequestStore();
      store.chooseRepository("/docs");
      store.select(12);
      store.syncRepositories([snapshot("/uatu", "uatu", "main"), snapshot("/docs", "docs", "feat/search")]);
      await settled(store);
      expect(store.state.repositoryId).toBe("/docs");
      expect(store.scopedNumber()).toBe(12);
      expect(asked).toEqual(["/docs"]);
    } finally {
      githubApi.summary = original;
    }
  });
});

describe("confirmed writes and detail reads share one clock", () => {
  const receipt = { written: true } as const;
  const detail = (count: number) => ({
    summary: { number: 642, headRefOid: "head", baseRefOid: "base", viewerPendingComments: count },
    pendingReview: { comments: Array.from({ length: count }, (_, i) => ({ id: `c${i}` })) },
  }) as PullRequestDetail;

  function controlled() {
    const store = new PullRequestStore();
    withBranchPullRequest(store, 642);
    store.applyDetail(detail(0), "repo");
    const original = githubApi.pullRequest;
    const reads: PromiseWithResolvers<PullRequestDetail>[] = [];
    githubApi.pullRequest = () => {
      const read = Promise.withResolvers<PullRequestDetail>();
      reads.push(read);
      return read.promise;
    };
    const write = (result: PullRequestDetail | typeof receipt = receipt) => store.applyWrite("repo", 642, result, () => true);
    return { store, reads, write, restore: () => { githubApi.pullRequest = original; } };
  }

  for (const newer of ["write", "ordinary read", "embedded detail"] as const) {
    test(`a late post-write GET cannot undo a newer ${newer} on unchanged commits`, async () => {
      const { store, reads, write, restore } = controlled();
      try {
        const counts: number[] = [];
        store.subscribe(() => counts.push(store.pendingCount(642)));
        const older = write();
        const both = detail(2);
        const latest = newer === "ordinary read" ? store.loadDetail(642) : write(newer === "embedded detail" ? both : receipt);
        expect(reads.length).toBe(newer === "embedded detail" ? 1 : 2);
        reads[1]?.resolve(both);
        expect(await latest).toBe(both);
        reads[0]!.resolve(detail(1));
        expect(await older).toBeNull();
        expect(store.detail(642)).toBe(both);
        expect(store.state.summary?.pullRequest).toBe(both.summary);
        expect(store.pendingElsewhere([])).toEqual([{ number: 642, count: 2 }]);
        expect(counts).toEqual([2]);
      } finally {
        restore();
      }
    });
  }

  test("a receipt supersedes a prior ordinary read but not a later read still in flight", async () => {
    const { store, reads, write, restore } = controlled();
    try {
      const earlier = store.loadDetail(642);
      const first = write();
      const kept = detail(1);
      reads[1]!.resolve(kept);
      expect(await first).toBe(kept);
      reads[0]!.resolve(detail(0));
      expect(await earlier).toBe(kept);
      const second = write();
      const later = store.loadDetail(642);
      reads[2]!.resolve(detail(2));
      expect(await second).toBe(store.detail(642)!);
      const newest = detail(3);
      reads[3]!.resolve(newest);
      expect(await later).toBe(newest);
      expect(store.detail(642)).toBe(newest);
    } finally {
      restore();
    }
  });

  test("a failed new GET keeps its receipt and does not let an older snapshot win", async () => {
    const { store, reads, write, restore } = controlled();
    try {
      const older = write();
      const newer = write();
      reads[1]!.reject(new DOMException("Slow read", "TimeoutError"));
      expect(await newer).toEqual(receipt);
      reads[0]!.resolve(detail(1));
      expect(await older).toBeNull();
      expect(store.pendingCount(642)).toBe(0);
      const recovery = store.loadDetail(642);
      reads[2]!.resolve(detail(2));
      await recovery;
      expect(store.pendingCount(642)).toBe(2);
    } finally {
      restore();
    }
  });
});

describe("pullRequestMissing", () => {
  test("the server's 404 marked missing (the repository has no such pull request): nothing to retry", () => {
    expect(pullRequestMissing(new GithubRequestError(404, "There's no pull request #9999 in octo-org/uatu.", "missing"))).toBe(true);
  });

  test("a repository not found or not visible, one that isn't on GitHub, GitHub not enabled, a transient failure, or no answer is not", () => {
    expect(pullRequestMissing(new GithubRequestError(404, "octo-org/uatu wasn't found on github.com."))).toBe(false);
    expect(pullRequestMissing(new GithubRequestError(404, "Unknown repository."))).toBe(false);
    expect(pullRequestMissing(new GithubRequestError(404, "GitHub pull requests are not enabled for this session."))).toBe(false);
    expect(pullRequestMissing(new GithubRequestError(404, "This repository isn't on GitHub.", "not-github"))).toBe(false);
    expect(pullRequestMissing(new GithubRequestError(502, "GitHub didn't answer."))).toBe(false);
    expect(pullRequestMissing(new Error("offline"))).toBe(false);
  });
});
