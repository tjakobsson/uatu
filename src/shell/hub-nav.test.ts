import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { resetAppBasePathForTests } from "../shared/app-url";
import { worktreeForkIcon } from "./worktree-dialog";
import { createLiveChannel, type LiveChannel, type LiveChannelStatus } from "./live-channel";
import { disposeLiveChannel, installLiveChannelForTests, watchPageLifecycle } from "./live";
import { currentSessionRunningFact, onCurrentSessionRunning, resetCurrentSessionRunningForTests } from "./session-running";
import {
  applyWorkspaceActivity,
  checkoutBranchLabel,
  checkoutName,
  checkoutRepositoryKey,
  checkoutRow,
  groupCheckouts,
  chipBranchLabel,
  currentSessionRunning,
  initHubNav,
  installHubNavigationForTests,
  installStopReconcileForTests,
  orderCheckouts,
  parseHubState,
  reconcileMenuEntries,
  repositoryTitle,
  startFailureNeedsHubUnlock,
  startWorkspaceSession,
  switcherBadge,
  switcherBadgeLabel,
  workspaceIdFromBasePath,
  workspaceMenuDetail,
  workspaceMenuState,
} from "./hub-nav";

function summary(id: string, running: boolean, displayName = id, path = "/src/" + id) {
  return { id, displayName, path, running };
}

describe("workspaceIdFromBasePath", () => {
  test("extracts the id from a hub-shaped base path", () => {
    expect(workspaceIdFromBasePath("/s/uatu/")).toBe("uatu");
    expect(workspaceIdFromBasePath("/s/my-project-2/")).toBe("my-project-2");
    expect(workspaceIdFromBasePath("/s/sp%20ace/")).toBe("sp ace");
  });

  test("returns null for the default and non-hub-shaped prefixes", () => {
    expect(workspaceIdFromBasePath("/")).toBeNull();
    expect(workspaceIdFromBasePath("/docs/")).toBeNull();
    expect(workspaceIdFromBasePath("/s/")).toBeNull();
    expect(workspaceIdFromBasePath("/s/a/b/")).toBeNull();
    expect(workspaceIdFromBasePath("/s/%GG/")).toBeNull();
  });
});

describe("orderCheckouts", () => {
  const facts = (running: boolean, working = false, awaiting = false, finished = false) => ({ running, working, awaiting, finished });
  test("every workspace but the current one, by who needs you: awaiting, working, finished, idle, stopped, unavailable", () => {
    const rows = [
      summary("idle", true), summary("stopped", false), summary("uatu", true), summary("awaits", true),
      summary("busy", true), summary("done", true), { ...summary("gone", false), availability: "missing" as const },
    ];
    const activity = new Map([
      ["awaits", facts(true, true, true)], ["busy", facts(true, true)], ["done", facts(true, false, false, true)], ["idle", facts(true)],
    ]);
    expect(orderCheckouts(rows, activity, "uatu").map(row => row.id)).toEqual(["awaits", "busy", "done", "idle", "stopped", "gone"]);
  });

  test("alphabetical by name within a rank, and the input is not mutated", () => {
    const input = [summary("b", false, "Zed"), summary("a", false, "Alpha")];
    expect(orderCheckouts(input, new Map(), null).map(row => row.id)).toEqual(["a", "b"]);
    expect(input.map(workspace => workspace.id)).toEqual(["b", "a"]);
  });

  test("explicit repository parents decide a child's name, never display names", () => {
    const a = { ...summary("a", true, "Same name"), repositoryId: "repo-a", createWorktree: true, branch: "main" };
    const childA = { ...summary("child-a", false, "Old label"), repositoryId: "repo-a", parentId: "a", branch: "feature/login" };
    const rows = [childA, a];
    expect(checkoutName(childA)).toBe("feature/login");
    expect(workspaceMenuDetail(rows, childA)).toBeNull();
    expect(parseHubState({ workspaces: rows })?.workspaces[0]).toMatchObject(childA);
  });
});

describe("checkoutRow", () => {
  const main = { ...summary("uatu", true, "uatu"), repositoryId: "r", createWorktree: true, branch: "main" };
  const child = { ...summary("uatu-x", true, "x"), repositoryId: "r", parentId: "uatu", branch: "fix/pane-heights" };
  const docs = { ...summary("docs", false, "octo-docs"), repositoryId: "d", createWorktree: true, branch: "main" };
  const docsChild = { ...summary("docs-y", true, "y"), repositoryId: "d", parentId: "docs", branch: "draft" };
  const plain = summary("notes", true, "Notes");
  const all = [main, child, docs, docsChild, plain];
  const awaiting = new Map([["uatu-x", { running: true, working: true, awaiting: true, finished: false }]]);

  test("a worktree is named by its branch, which line 2 doesn't repeat; line 2 holds one state", () => {
    expect(checkoutRow(all, child, awaiting))
      .toEqual({ name: "fix/pane-heights", facts: [], state: { text: "Awaiting you", tone: "awaiting" }, mark: "live" });
    expect(checkoutRow(all, child, new Map())).toMatchObject({ name: "fix/pane-heights", facts: [], state: null });
  });

  test("a main checkout: the repository, then its branch; stopped is hollow", () => {
    expect(checkoutRow(all, docs, new Map()))
      .toEqual({ name: "octo-docs", facts: ["main"], state: { text: "Stopped", tone: "stopped" }, mark: "hollow" });
  });

  test("another repository's worktree leaves its repository to the group heading; a busy one has a spinner", () => {
    const busy = new Map([["docs-y", { running: true, working: true, awaiting: false, finished: false }]]);
    expect(checkoutRow(all, docsChild, busy)).toMatchObject({ name: "draft", facts: [], state: { text: "Working", tone: "working" }, mark: "busy" });
  });

  test("a workspace outside any repository keeps its display name alone", () => {
    expect(checkoutRow(all, plain, new Map())).toMatchObject({ name: "Notes", facts: [], state: null, mark: "live" });
  });

  test("detached worktrees are named by their display names, with Detached HEAD as line 2's fact", () => {
    // The Hub sends a detached child's display name as its branch.
    const one = { ...summary("uatu-a", true, "probe-a"), repositoryId: "r", parentId: "uatu", branch: "probe-a", detached: true };
    const two = { ...summary("uatu-b", true, "probe-b"), repositoryId: "r", parentId: "uatu", branch: "probe-b", detached: true };
    const rows = [main, one, two];
    expect(checkoutRow(rows, one, new Map())).toMatchObject({ name: "probe-a", facts: ["Detached HEAD"] });
    expect(checkoutRow(rows, two, new Map())).toMatchObject({ name: "probe-b", facts: ["Detached HEAD"] });
  });
});

describe("groupCheckouts", () => {
  const main = { ...summary("uatu", true, "uatu"), repositoryId: "r", createWorktree: true, branch: "main" };
  const child = { ...summary("uatu-x", true, "x"), repositoryId: "r", parentId: "uatu", branch: "fix/pane-heights" };
  const docs = { ...summary("docs", false, "docs-site"), repositoryId: "d", createWorktree: true, branch: "main" };
  const docsChild = { ...summary("docs-y", true, "y"), repositoryId: "d", parentId: "docs", branch: "draft" };
  const docsOther = { ...summary("docs-z", false, "z"), repositoryId: "d", parentId: "docs", branch: "fix/typos" };
  const atlas = { ...summary("atlas", true, "atlas"), repositoryId: "a", createWorktree: true, branch: "main" };
  const plain = summary("notes", true, "Notes");
  const view = (result: ReturnType<typeof groupCheckouts>) => ({ headings: result.headings, groups: result.groups.map(group => [group.name, ...group.workspaces.map(workspace => workspace.id)]) });

  test("one repository: no headings, one group in status order", () => {
    expect(view(groupCheckouts([main, child], new Map(), "uatu"))).toEqual({ headings: false, groups: [["uatu", "uatu-x"]] });
  });

  test("several repositories: the current one first, then the others by name, folders outside any repository last", () => {
    const awaiting = new Map([["docs-y", { running: true, working: false, awaiting: true, finished: false }]]);
    expect(view(groupCheckouts([plain, docs, docsOther, atlas, docsChild, main, child], awaiting, "uatu-x"))).toEqual({
      headings: true,
      groups: [["uatu", "uatu"], ["atlas", "atlas"], ["docs-site", "docs-y", "docs", "docs-z"], ["Other folders", "notes"]],
    });
  });

  test("the current repository counts even with no row of its own", () => {
    expect(view(groupCheckouts([main, docs, docsChild], new Map(), "uatu"))).toEqual({ headings: true, groups: [["docs-site", "docs-y", "docs"]] });
  });

  test("folders outside any repository come last, also when the current workspace is one of them", () => {
    expect(view(groupCheckouts([plain, summary("other", true, "Other"), docs, atlas], new Map(), "notes"))).toEqual({
      headings: true,
      groups: [["atlas", "atlas"], ["docs-site", "docs"], ["Other folders", "other"]],
    });
  });

  test("repositories that share a name carry their path, or their id without one; unique ones carry nothing", () => {
    const docsA = { ...summary("docs-a", true, "docs", "/home/a/docs"), createWorktree: true, branch: "main" };
    const docsB = { ...summary("docs-b", true, "docs", ""), createWorktree: true, branch: "main" };
    const { groups } = groupCheckouts([main, docsA, docsB], new Map(), "uatu");
    expect(groups.map(group => [group.name, group.detail])).toEqual([["docs", "/home/a/docs"], ["docs", "docs-b"]]);
    expect(groupCheckouts([main, docsA, child], new Map(), "uatu").groups.map(group => group.detail)).toEqual([null, null]);
  });

  test("one repository and plain folders are two groups; plain folders alone are one", () => {
    expect(groupCheckouts([main, child, plain], new Map(), "uatu").headings).toBe(true);
    expect(view(groupCheckouts([plain, summary("other", true, "Other")], new Map(), "notes"))).toEqual({ headings: false, groups: [["Other folders", "other"]] });
  });
});

describe("currentSessionRunning", () => {
  test("reads the current workspace's running flag from the hub list", () => {
    const list = [summary("uatu", true), summary("two", false)];
    expect(currentSessionRunning(list, "uatu")).toBe(true);
    expect(currentSessionRunning(list, "two")).toBe(false);
  });

  test("an unlisted or absent current workspace is unknown, not stopped", () => {
    expect(currentSessionRunning([summary("uatu", true)], "gone")).toBeNull();
    expect(currentSessionRunning([], "uatu")).toBeNull();
    expect(currentSessionRunning([summary("uatu", false)], null)).toBeNull();
  });
});

describe("startWorkspaceSession", () => {
  const savedFetch = globalThis.fetch;
  const navigations: string[] = [];
  afterEach(() => {
    globalThis.fetch = savedFetch;
    installHubNavigationForTests(null);
    navigations.length = 0;
  });
  const answer = (status: number, body: unknown) => {
    const calls: { url: string; method?: string }[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method });
      return Response.json(body, { status });
    }) as unknown as typeof fetch;
    installHubNavigationForTests(href => navigations.push(href));
    return calls;
  };

  test("posts the hub's start route for the workspace and reports success", async () => {
    const calls = answer(200, { id: "pay ments", running: true });
    const outcome = await startWorkspaceSession("pay ments");
    expect(outcome.ok).toBe(true);
    // Not the current workspace (no hub base path here): nothing to wait for.
    expect(outcome.ok && await outcome.confirmed).toBe("live");
    expect(calls).toEqual([{ url: "/api/hub/sessions/pay%20ments/start", method: "POST" }]);
    expect(navigations).toEqual([]);
  });

  test("a start of the current workspace holds the recovery's reload until the channel confirms, from before the request", async () => {
    const { installManualRecoveryForTests, requestManualRecovery } = await import("./live");
    const html = await Bun.file(`${import.meta.dir}/../index.html`).text();
    const { document, window } = parseHTML(html);
    const meta = document.createElement("meta");
    meta.setAttribute("name", "uatu-base-path");
    meta.setAttribute("content", "/s/uatu/");
    document.head.appendChild(meta);
    const savedDocument = globalThis.document;
    const savedWindow = globalThis.window;
    Reflect.set(globalThis, "document", document);
    Reflect.set(globalThis, "window", window);
    resetAppBasePathForTests();
    try {
      const scheduled: (() => void)[] = [];
      let reloads = 0;
      installManualRecoveryForTests({
        reload: () => { reloads += 1; },
        timers: {
          setTimeout(callback) { scheduled.push(callback); return scheduled.length as unknown as ReturnType<typeof setTimeout>; },
          clearTimeout(timer) { scheduled[(timer as unknown as number) - 1] = () => {}; },
        },
        sessionStopped: () => false,
      });
      const listeners = new Set<(status: "live" | "reconnecting" | "connecting") => void>();
      installLiveChannelForTests({
        connect() {},
        onStatus(listener: (status: "live" | "reconnecting" | "connecting") => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
        suspend() {},
        dispose() {},
      } as unknown as LiveChannel);
      let answerStart!: () => void;
      globalThis.fetch = (async () => {
        await new Promise<void>(resolve => { answerStart = resolve; });
        return Response.json({ id: "uatu", running: true });
      }) as unknown as typeof fetch;
      installHubNavigationForTests(href => navigations.push(href));

      // The start is requested; a recovery is asked for and times out
      // while the hub has not even answered: no reload.
      const started = startWorkspaceSession("uatu");
      const recovery = requestManualRecovery();
      for (const listener of [...listeners]) listener("reconnecting");
      scheduled.at(-1)!();
      await recovery;
      expect(reloads).toBe(0);

      // The channel confirms while the hub's answer is still on the way:
      // the hold goes with the wait, so the next timed-out recovery
      // reloads as it always did, whatever the stalled request does later.
      for (const listener of [...listeners]) listener("live");
      await Bun.sleep(0);
      const later = requestManualRecovery();
      scheduled.at(-1)!();
      await later;
      expect(reloads).toBe(1);

      answerStart();
      const outcome = await started;
      expect(outcome.ok).toBe(true);
      expect(outcome.ok && await outcome.confirmed).toBe("live");
    } finally {
      installManualRecoveryForTests(null);
      installLiveChannelForTests(null);
      disposeLiveChannel();
      Reflect.set(globalThis, "document", savedDocument);
      Reflect.set(globalThis, "window", savedWindow);
      resetAppBasePathForTests();
    }
  });

  test("a locked-credential refusal hands off to the dashboard's unlock flow", async () => {
    answer(500, { error: "an assigned SSH credential is locked; unlock it before starting the workspace" });
    expect(await startWorkspaceSession("uatu")).toEqual({ ok: false, unlock: true });
    expect(navigations).toEqual(["/"]);
  });

  test("any other refusal is surfaced with the hub's message, or the status when there is none", async () => {
    answer(409, { error: "a folder mutation is pending" });
    expect(await startWorkspaceSession("uatu")).toEqual({ ok: false, unlock: false, message: "a folder mutation is pending" });
    answer(502, "not json");
    expect(await startWorkspaceSession("uatu")).toEqual({ ok: false, unlock: false, message: "start failed (502)" });
    globalThis.fetch = (async () => { throw new TypeError("network down"); }) as unknown as typeof fetch;
    expect(await startWorkspaceSession("uatu")).toEqual({ ok: false, unlock: false, message: "start failed" });
    expect(navigations).toEqual([]);
  });
});

describe("the current checkout's name", () => {
  // Decision F1 (2026-09-19, second round): the chip reads
  // `<repository> <branch>` for EVERY checkout, so a child names its
  // repository first — `atlas probe/first-attempt` — exactly the way its
  // main checkout already reads `atlas main`.
  test("names the repository and then the branch for every checkout in a repository family", () => {
    const main = {
      id: "atlas", displayName: "atlas", path: "/src/atlas", running: true,
      repositoryId: "repo-1", branch: "main", createWorktree: true as const,
    };
    const child = {
      id: "atlas-probe", displayName: "Probe", path: "/src/atlas.worktrees/probe", running: true,
      repositoryId: "repo-1", parentId: "atlas", branch: "probe/first-attempt", ownership: "uatu" as const,
    };
    const loose = summary("notes", true, "Notes");
    const family = [main, child, loose];
    expect(repositoryTitle(family, "atlas-probe")).toBe("atlas");
    expect(chipBranchLabel(family, "atlas-probe")).toBe("probe/first-attempt");
    expect(repositoryTitle(family, "atlas")).toBe("atlas");
    expect(chipBranchLabel(family, "atlas")).toBe("main");
    // Detached and unknown heads stay explicit on the chip too.
    expect(chipBranchLabel([{ ...main, detached: true }], "atlas")).toBe("Detached HEAD");
    expect(chipBranchLabel([{ ...main, branch: undefined }], "atlas")).toBe("Branch unknown");
    // A workspace outside any repository family carries no branch at all.
    expect(repositoryTitle(family, "notes")).toBeNull();
    expect(chipBranchLabel(family, "notes")).toBeNull();
    expect(chipBranchLabel(family, "missing")).toBeNull();
  });

  test("the status card and the Checkouts groups read one family rule, apart from fork eligibility", () => {
    // A main checkout whose folder went missing keeps its children but can
    // no longer fork: it is still their repository, named on its branch.
    const main = { ...summary("atlas", false, "atlas"), repositoryId: "repo-1", availability: "missing" as const };
    const child = { ...summary("atlas-x", true, "x"), repositoryId: "repo-1", parentId: "atlas", branch: "feat/x" };
    // A linked worktree registered on its own is a Git checkout too.
    const linked = { ...summary("linked", true, "Linked"), branch: "topic" };
    const plain = summary("notes", true, "Notes");
    const all = [main, child, linked, plain];
    for (const workspace of all) {
      const key = checkoutRepositoryKey(all, workspace);
      const title = repositoryTitle(all, workspace.id);
      expect(title).toBe(key === null ? null : groupCheckouts(all, new Map(), null).groups.find(group => group.key === key)!.name);
    }
    expect(repositoryTitle(all, "atlas")).toBe("atlas");
    expect(chipBranchLabel(all, "atlas")).toBe("Branch unknown");
    expect(repositoryTitle(all, "linked")).toBe("Linked");
    expect(chipBranchLabel(all, "linked")).toBe("topic");
    expect(repositoryTitle(all, "notes")).toBeNull();
  });
});

describe("parseHubState", () => {
  test("unavailable checkouts remain unavailable even while stale activity says running", () => {
    const state = parseHubState({ workspaces: [
      { ...summary("missing", true), repositoryId: "r", parentId: "main", availability: "missing" },
      { ...summary("replaced", true), repositoryId: "r", parentId: "main", availability: "replaced" },
    ] })!;
    const activity = new Map(state.workspaces.map(row => [row.id, { running: true, working: true, awaiting: false, finished: false }]));
    expect(state.workspaces.map(row => workspaceMenuState(row, activity, state.workspaces)?.text)).toEqual(["Missing checkout", "Identity conflict"]);
  });

  // #504: a top-level registration whose folder is gone is reported missing
  // too. The picker names it the way the dashboard does: a checkout when Hub
  // state says it is one (a linked worktree, a main checkout that can fork,
  // or a main workspace with worktrees still registered under it), and a
  // folder otherwise — a deleted docs workspace is not a checkout.
  test("a missing registration is a checkout or a folder by the dashboard's rule", () => {
    const state = parseHubState({ workspaces: [
      { ...summary("docs", false), availability: "missing" },
      { ...summary("atlas", false), repositoryId: "r", availability: "missing" },
      { ...summary("atlas-a", false), repositoryId: "r", parentId: "atlas", branch: "a", availability: "missing" },
      { ...summary("beacon", false), createWorktree: true, availability: "missing" },
    ] })!;
    const activity = new Map();
    expect(state.workspaces.map(row => workspaceMenuState(row, activity, state.workspaces)?.text))
      .toEqual(["Missing folder", "Missing checkout", "Missing checkout", "Missing checkout"]);
  });

  test("preserves only explicit string source snapshots, never infers from upstream", () => {
    const workspaces = [
      { ...summary("new", false), sourceRef: "release" },
      { ...summary("remote", false), sourceRef: "origin/topic", upstream: "upstream/topic" },
      { ...summary("existing", false), upstream: "origin/main", base: "main" },
      { ...summary("invalid", false), sourceRef: { ref: "main" } },
      { ...summary("empty", false), sourceRef: "" },
    ];
    expect(parseHubState({ workspaces })!.workspaces.map(row => row.sourceRef)).toEqual(["release", "origin/topic", undefined, undefined, undefined]);
  });

  test("extracts well-formed workspace entries with display names and paths", () => {
    const state = parseHubState({
      workspaces: [
        { id: "uatu", displayName: "Uatu Docs", path: "/src/uatu", running: true },
        { id: "junk" },
      ],
    });
    expect(state).toEqual({ workspaces: [{ id: "uatu", displayName: "Uatu Docs", path: "/src/uatu", running: true }] });
  });

  test("pre-display-name hubs fall back to the id as the label", () => {
    const state = parseHubState({ workspaces: [{ id: "uatu", running: false }] });
    expect(state).toEqual({ workspaces: [{ id: "uatu", displayName: "uatu", path: "", running: false }] });
  });

  test("rejects non-hub payloads", () => {
    expect(parseHubState({ workspaces: [] })).toEqual({ workspaces: [] });
    expect(parseHubState({})).toBeNull();
    expect(parseHubState(null)).toBeNull();
  });
});

describe("workspace menu labels", () => {
  test("labels by display name and sorts by it within groups", () => {
    const workspaces = [
      summary("payments-service", false, "Payments API"),
      summary("api", false, "Billing"),
    ];
    expect(checkoutName(workspaces[0]!)).toBe("Payments API");
    expect(orderCheckouts(workspaces, new Map(), null).map(workspace => workspace.id)).toEqual(["api", "payments-service"]);
  });

  test("duplicate display names get path detail; unique names get none", () => {
    const duplicates = [
      summary("api", true, "API", "/home/a/api"),
      summary("api-2", false, "API", "/home/b/api"),
      summary("docs", false, "Docs"),
    ];
    expect(workspaceMenuDetail(duplicates, duplicates[0]!)).toBe("/home/a/api");
    expect(workspaceMenuDetail(duplicates, duplicates[1]!)).toBe("/home/b/api");
    expect(workspaceMenuDetail(duplicates, duplicates[2]!)).toBeNull();
  });

  test("a duplicate without a path falls back to the stable id", () => {
    const duplicates = [
      summary("api", true, "API", ""),
      summary("api-2", false, "API", ""),
    ];
    expect(workspaceMenuDetail(duplicates, duplicates[1]!)).toBe("api-2");
  });
});

describe("startFailureNeedsHubUnlock", () => {
  test("locked-credential rejections route to the dashboard's unlock flow", () => {
    // The exact server messages from credential-context resolution.
    expect(startFailureNeedsHubUnlock("an assigned SSH credential is locked; unlock it before starting the workspace")).toBe(true);
    expect(startFailureNeedsHubUnlock("the assigned OpenPGP credential is locked; unlock it before starting the workspace")).toBe(true);
  });

  test("other failures stay inline in the switcher", () => {
    expect(startFailureNeedsHubUnlock("session for 'repo' failed to start: child exited (code 1)")).toBe(false);
    expect(startFailureNeedsHubUnlock("")).toBe(false);
  });
});

describe("switcher activity", () => {
  const facts = (running: boolean, working = false, awaiting = false, finished = false) => ({ running, working, awaiting, finished });

  test("a question in another workspace badges the chip; agents merely working are a quieter note; the current workspace never counts", () => {
    const list = [summary("uatu", true), summary("two", true), summary("three", true)];
    const activity = new Map([
      ["uatu", facts(true, true, true)],
      ["two", facts(true, true, false)],
      ["three", facts(true, false, false)],
    ]);
    expect(switcherBadge(list, activity, "uatu")).toEqual({ kind: "working", count: 1 });
    activity.set("three", facts(true, true, true));
    expect(switcherBadge(list, activity, "uatu")).toEqual({ kind: "awaiting", count: 1 });
    // Answered from any device: the badge clears back to the quieter note.
    activity.set("three", facts(true, true, false));
    expect(switcherBadge(list, activity, "uatu")).toEqual({ kind: "working", count: 2 });
    activity.set("two", facts(true, false, false));
    activity.set("three", facts(false, true, true));
    expect(switcherBadge(list, activity, "uatu")).toBeNull();
  });

  test("activity for a workspace the hub list no longer has never counts toward the badge", () => {
    // Facts left over from before the workspace was forgotten: the stream
    // never says so, and a reopened stream simply omits it.
    const activity = new Map([
      ["gone", facts(true, true, true)],
      ["two", facts(true, true, false)],
    ]);
    expect(switcherBadge([summary("uatu", true), summary("two", true)], activity, "uatu")).toEqual({ kind: "working", count: 1 });
    expect(switcherBadge([summary("uatu", true)], activity, "uatu")).toBeNull();
    expect(switcherBadge([], activity, "uatu")).toBeNull();
  });

  test("finished work elsewhere badges the chip below awaiting and above working; the current workspace never counts", () => {
    const list = [summary("uatu", true), summary("two", true), summary("three", true), summary("four", true)];
    const activity = new Map([
      ["uatu", facts(true, false, false, true)],
      ["two", facts(true, true, false)],
      ["three", facts(true, false, false, true)],
      ["four", facts(true, false, true)],
    ]);
    // All three present: awaiting wins.
    expect(switcherBadge(list, activity, "uatu")).toEqual({ kind: "awaiting", count: 1 });
    // Answered: finished outranks the working dot.
    activity.set("four", facts(true, true, false));
    expect(switcherBadge(list, activity, "uatu")).toEqual({ kind: "finished", count: 1 });
    activity.set("two", facts(true, false, false, true));
    expect(switcherBadge(list, activity, "uatu")).toEqual({ kind: "finished", count: 2 });
    // Viewed: back to the quieter note. The current workspace's own finish
    // is never a badge — the user is looking at it.
    activity.set("two", facts(true));
    activity.set("three", facts(true));
    expect(switcherBadge(list, activity, "uatu")).toEqual({ kind: "working", count: 1 });
    activity.set("four", facts(true));
    expect(switcherBadge(list, activity, "uatu")).toBeNull();
    // A stopped workspace cannot be finished, whatever stale facts say.
    activity.set("three", facts(false, false, false, true));
    expect(switcherBadge(list, activity, "uatu")).toBeNull();
  });

  // The hub never sends finished alongside working or awaiting, but a payload
  // that did must still read per the contract rather than by accident of
  // branch order. Finished is cleared by work starting again, so for ONE
  // workspace a live fact outranks it: working-and-finished is working,
  // awaiting-and-finished is awaiting. The chip's awaiting > finished >
  // working order ranks the kinds ACROSS workspaces, after each workspace
  // has been read once.
  test("a workspace reported both finished and busy reads as busy, in its entry and in the chip's count", () => {
    const list = [summary("uatu", true), summary("two", true), summary("three", true), summary("four", true)];
    const activity = new Map([
      ["two", facts(true, true, false, true)],
      ["three", facts(true, false, true, true)],
      ["four", facts(true, true, true, true)],
    ]);
    expect(workspaceMenuState(summary("two", true), activity, [])).toEqual({ text: "Working", tone: "working" });
    expect(workspaceMenuState(summary("three", true), activity, [])).toEqual({ text: "Awaiting you", tone: "awaiting" });
    expect(workspaceMenuState(summary("four", true), activity, [])).toEqual({ text: "Awaiting you", tone: "awaiting" });
    expect(switcherBadge(list, activity, "uatu")).toEqual({ kind: "awaiting", count: 2 });
    activity.delete("three");
    activity.delete("four");
    expect(switcherBadge(list, activity, "uatu")).toEqual({ kind: "working", count: 1 });
    // Beside a genuinely finished workspace, the busy one is not counted as a
    // second finish.
    activity.set("three", facts(true, false, false, true));
    expect(switcherBadge(list, activity, "uatu")).toEqual({ kind: "finished", count: 1 });
  });

  test("the badge is spoken, never colour alone", () => {
    expect(switcherBadgeLabel({ kind: "awaiting", count: 1 })).toBe("1 workspace awaiting your reply");
    expect(switcherBadgeLabel({ kind: "awaiting", count: 2 })).toBe("2 workspaces awaiting your reply");
    expect(switcherBadgeLabel({ kind: "finished", count: 1 })).toBe("Work finished in 1 workspace");
    expect(switcherBadgeLabel({ kind: "finished", count: 3 })).toBe("Work finished in 3 workspaces");
    expect(switcherBadgeLabel({ kind: "working", count: 1 })).toBe("Agents working in 1 workspace");
    expect(switcherBadgeLabel(null)).toBe("");
  });

  test("Checkouts rows name stopped, awaiting, working, and finished; idle running entries stay quiet", () => {
    const activity = new Map([["a", facts(true, true, true)], ["b", facts(true, true, false)], ["c", facts(true)], ["e", facts(true, false, false, true)]]);
    expect(workspaceMenuState(summary("a", true), activity, [])).toEqual({ text: "Awaiting you", tone: "awaiting" });
    expect(workspaceMenuState(summary("b", true), activity, [])).toEqual({ text: "Working", tone: "working" });
    expect(workspaceMenuState(summary("c", true), activity, [])).toBeNull();
    expect(workspaceMenuState(summary("d", true), activity, [])).toBeNull();
    expect(workspaceMenuState(summary("e", true), activity, [])).toEqual({ text: "Finished", tone: "finished" });
    expect(workspaceMenuState(summary("a", false), activity, [])).toEqual({ text: "Stopped", tone: "stopped" });
    expect(workspaceMenuState(summary("e", false), activity, [])).toEqual({ text: "Stopped", tone: "stopped" });
  });

  test("an activity update folds its running fact into the hub list without touching other entries", () => {
    const list = [summary("uatu", true), summary("two", false)];
    const updated = applyWorkspaceActivity(list, "two", facts(true, true, false));
    expect(updated.map(workspace => workspace.running)).toEqual([true, true]);
    expect(updated[0]).toBe(list[0]);
    expect(applyWorkspaceActivity(list, "unknown", facts(true))).toEqual(list);
  });
});

describe("initHubNav with the live activity topic", () => {
  const savedGlobals = new Map<string, unknown>();
  const setGlobal = (key: string, value: unknown) => {
    if (!savedGlobals.has(key)) savedGlobals.set(key, Reflect.get(globalThis, key));
    Reflect.set(globalThis, key, value);
  };

  afterEach(() => {
    disposeLiveChannel();
    installLiveChannelForTests(null);
    installHubNavigationForTests(null);
    installStopReconcileForTests(null);
    resetCurrentSessionRunningForTests();
    for (const [key, value] of savedGlobals) Reflect.set(globalThis, key, value);
    savedGlobals.clear();
    resetAppBasePathForTests();
  });

  test("a question elsewhere badges the chip and names the workspace in the open menu; answering clears it", async () => {
    const html = await Bun.file(`${import.meta.dir}/../index.html`).text();
    const { document, window } = parseHTML(html);
    const meta = document.createElement("meta");
    meta.setAttribute("name", "uatu-base-path");
    meta.setAttribute("content", "/s/uatu/");
    document.head.appendChild(meta);
    setGlobal("document", document);
    setGlobal("window", window);
    setGlobal("Node", (window as unknown as Record<string, unknown>).Node);
    resetAppBasePathForTests();

    let stateFetches = 0;
    const workspaces: unknown[] = [
      { id: "uatu", displayName: "Uatu", path: "/src/uatu", running: true },
      { id: "two", displayName: "Payments", path: "/src/two", running: true },
    ];
    setGlobal("fetch", async (url: string) => {
      if (url === "/api/hub/state") {
        stateFetches += 1;
        return Response.json({ workspaces });
      }
      return Response.json({ error: "unexpected" }, { status: 404 });
    });
    let deliver: ((ws: string, activity: { running: boolean; working: boolean; awaiting: boolean; finished?: boolean }) => void) | null = null;
    installLiveChannelForTests({
      onActivity(listener: typeof deliver) { deliver = listener; return () => {}; },
      onStreamOpened() { return () => {}; },
      dispose() {},
    } as unknown as LiveChannel);

    initHubNav();
    const control = document.querySelector<HTMLElement>("#hub-control")!;
    const toggle = document.querySelector<HTMLButtonElement>("#hub-toggle")!;
    const badge = document.querySelector<HTMLElement>("#hub-activity-badge")!;
    const menu = document.querySelector<HTMLElement>("#hub-menu")!;
    for (let attempt = 0; attempt < 100 && control.hidden; attempt += 1) await Bun.sleep(1);
    expect(control.hidden).toBe(false);
    expect(badge.hidden).toBe(true);
    expect(deliver).not.toBeNull();

    // An agent in Payments asks the user a question.
    deliver!("two", { running: true, working: true, awaiting: true });
    expect(badge.hidden).toBe(false);
    expect(badge.className).toBe("hub-activity-badge is-awaiting");
    expect(badge.textContent).toBe("1");
    expect(toggle.getAttribute("aria-label")).toContain("1 workspace awaiting your reply");
    expect(toggle.title).toContain("1 workspace awaiting your reply");

    // The open menu names it, and keeps up without being reopened.
    toggle.dispatchEvent(new window.Event("click", { bubbles: true }));
    expect(menu.hidden).toBe(false);
    const entryState = () => [...menu.querySelectorAll<HTMLElement>(".hub-menu-item")]
      .find(item => item.textContent?.includes("Payments"))
      ?.querySelector<HTMLElement>(".hub-menu-state")?.textContent ?? null;
    expect(entryState()).toBe("Awaiting you");
    // No conversation content or title reaches the menu.
    expect(menu.textContent).not.toContain("question");

    // Answered from another device: the badge falls back to the quieter
    // working note, then clears once the agent goes idle.
    deliver!("two", { running: true, working: true, awaiting: false });
    expect(badge.className).toBe("hub-activity-badge is-working");
    expect(badge.textContent).toBe("");
    expect(toggle.getAttribute("aria-label")).toContain("Agents working in 1 workspace");
    expect(entryState()).toBe("Working");
    deliver!("two", { running: true, working: false, awaiting: false });
    expect(badge.hidden).toBe(true);
    expect(toggle.getAttribute("aria-label")).toMatch(/^Switch\. Working in [^.]+\.$/);
    expect(entryState()).toBeNull();

    // Work finished there unviewed: an accent count pill, the entry named,
    // and the spoken form on the chip. Viewed from another device: gone.
    deliver!("two", { running: true, working: false, awaiting: false, finished: true });
    expect(badge.hidden).toBe(false);
    expect(badge.className).toBe("hub-activity-badge is-finished");
    expect(badge.textContent).toBe("1");
    expect(toggle.getAttribute("aria-label")).toContain("Work finished in 1 workspace");
    expect(entryState()).toBe("Finished");
    expect([...menu.querySelectorAll<HTMLElement>(".hub-menu-state.is-finished")]).toHaveLength(1);
    deliver!("two", { running: true, working: false, awaiting: false, finished: false });
    expect(badge.hidden).toBe(true);
    expect(entryState()).toBeNull();

    // The current workspace stopping elsewhere turns the chip's dot off —
    // and, the list still saying it runs, asks the list once more (one
    // read here; the schedule is the reconcile test's concern).
    installStopReconcileForTests([0]);
    const chipDot = toggle.querySelector<HTMLElement>(".indicator-dot")!;
    expect(chipDot.className).toBe("indicator-dot is-live");
    deliver!("uatu", { running: false, working: false, awaiting: false });
    expect(chipDot.className).toBe("indicator-dot");

    // A workspace the list does not know yet: the list is refetched, and the
    // activity kept meanwhile badges the chip as soon as the entry exists.
    const fetchesBefore = stateFetches;
    workspaces.push({ id: "three", displayName: "New", path: "/src/three", running: true });
    deliver!("three", { running: true, working: false, awaiting: true });
    for (let attempt = 0; attempt < 100 && badge.hidden; attempt += 1) await Bun.sleep(1);
    await Bun.sleep(5);
    expect(stateFetches).toBe(fetchesBefore + 2);
    // The list's stale word on the stopped session does not put the dot back.
    expect(chipDot.className).toBe("indicator-dot");
    expect(badge.className).toBe("hub-activity-badge is-awaiting");
    expect(badge.textContent).toBe("1");
  });

  type Facts = { running: boolean; working: boolean; awaiting: boolean; finished: boolean };
  type Workspace = { id: string; displayName: string; path: string; running: boolean };
  type FakeStream = {
    closed: boolean;
    hello(streamId: string): void;
    activity(ws: string, facts: Facts): void;
    documentState(): void;
    documentUnavailable(): void;
    fail(): void;
    addEventListener(type: string, listener: (event: Event) => void): void;
    close(): void;
  };
  const idle: Facts = { running: true, working: false, awaiting: false, finished: false };
  const working: Facts = { running: true, working: true, awaiting: false, finished: false };
  const awaiting: Facts = { running: true, working: true, awaiting: true, finished: false };
  const stopped: Facts = { running: false, working: false, awaiting: false, finished: false };
  const workspace = (id: string, displayName: string, running = true): Workspace =>
    ({ id, displayName, path: `/src/${id}`, running });
  const waitFor = async (condition: () => boolean) => {
    for (let attempt = 0; attempt < 100 && !condition(); attempt += 1) await Bun.sleep(1);
  };
  const settle = () => Bun.sleep(5);

  // A session page at /s/uatu/ on a hub, holding the page's real live channel
  // over fake streams and timers. Its document consumer does what
  // shell/events.ts does: state or `ready` confirms the generation, and
  // `unavailable` invalidates it.
  async function mountHubPage(initial: Workspace[]) {
    const html = await Bun.file(`${import.meta.dir}/../index.html`).text();
    const { document, window } = parseHTML(html);
    const meta = document.createElement("meta");
    meta.setAttribute("name", "uatu-base-path");
    meta.setAttribute("content", "/s/uatu/");
    document.head.appendChild(meta);
    let visibility = "visible";
    Object.defineProperty(document, "visibilityState", { get: () => visibility, configurable: true });
    setGlobal("document", document);
    setGlobal("window", window);
    setGlobal("Node", (window as unknown as Record<string, unknown>).Node);
    resetAppBasePathForTests();

    // The hub answers with its list as it is when asked. While answers are
    // held, each waits for its own release, in request order.
    const hub = {
      workspaces: initial,
      stateFetches: 0,
      starts: [] as string[],
      // How the hub answers a start; null is an immediate 200.
      startAnswer: null as (() => Promise<Response>) | null,
    };
    const held: (() => void)[] = [];
    let holding = false;
    setGlobal("fetch", async (url: string, init?: RequestInit) => {
      const start = /^\/api\/hub\/sessions\/([^/]+)\/start$/.exec(url);
      if (start && init?.method === "POST") {
        hub.starts.push(decodeURIComponent(start[1]!));
        return hub.startAnswer ? hub.startAnswer() : Response.json({ id: start[1], running: true });
      }
      if (url !== "/api/hub/state") return Response.json({ error: "unexpected" }, { status: 404 });
      hub.stateFetches += 1;
      const answer = Response.json({ workspaces: hub.workspaces });
      if (holding) await new Promise<void>(resolve => { held.push(resolve); });
      return answer;
    });

    let cursor = 0;
    const sources: FakeStream[] = [];
    const timers = new Map<number, () => void>();
    let nextTimer = 1;
    const channel = createLiveChannel({
      ws: "uatu",
      activity: true,
      fetcher: async () => Response.json({ ok: true }),
      timers: {
        setTimeout(callback) {
          const id = nextTimer++;
          timers.set(id, callback);
          return id as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout(timer) { timers.delete(timer as unknown as number); },
      },
      openSource: () => {
        const listeners = new Map<string, (event: Event) => void>();
        const emit = (type: string, data?: unknown) =>
          listeners.get(type)?.({ type, data: data === undefined ? undefined : JSON.stringify(data) } as unknown as Event);
        const document = (event: unknown) =>
          emit("live", { ws: "uatu", topic: "document", key: "scope=folder", cursor: `d${++cursor}`, event });
        const stream: FakeStream = {
          closed: false,
          hello: streamId => emit("hello", { streamId }),
          activity: (ws, facts) => emit("live", { ws, topic: "activity", cursor: `a${++cursor}`, event: { kind: "data", data: facts } }),
          documentState: () => document({ kind: "data", data: {} }),
          documentUnavailable: () => document({ kind: "unavailable" }),
          fail: () => emit("error"),
          addEventListener(type, listener) { listeners.set(type, listener); },
          close() { stream.closed = true; },
        };
        sources.push(stream);
        return stream;
      },
    });
    const statuses: LiveChannelStatus[] = [];
    channel.onStatus(status => statuses.push(status));
    const facts: (boolean | null)[] = [];
    onCurrentSessionRunning(fact => facts.push(fact));
    const navigations: string[] = [];
    installHubNavigationForTests(href => navigations.push(href));
    channel.subscribe({ topic: "document", key: "scope=folder" }, {
      data: (_data, _cursor, generation) => channel.confirm(generation),
      ready: generation => channel.confirm(generation),
      unavailable: generation => channel.invalidate(generation),
    });
    installLiveChannelForTests(channel);

    const control = document.querySelector<HTMLElement>("#hub-control")!;
    const toggle = document.querySelector<HTMLButtonElement>("#hub-toggle")!;
    const badge = document.querySelector<HTMLElement>("#hub-activity-badge")!;
    const menu = document.querySelector<HTMLElement>("#hub-menu")!;
    const setVisibility = (next: "visible" | "hidden") => {
      visibility = next;
      document.dispatchEvent(new window.Event("visibilitychange"));
    };
    return {
      hub,
      sources,
      statuses,
      // Every value the session fact took, starting with the unknown it
      // held before the probe.
      facts,
      navigations,
      badge,
      toggle,
      menu,
      latest: () => sources.at(-1)!,
      hold() { holding = true; },
      heldAnswers: () => held.length,
      release: (index: number) => held[index]!(),
      runPendingTimer() {
        const [id, run] = [...timers][0]!;
        timers.delete(id);
        run();
      },
      hide: () => setVisibility("hidden"),
      show: () => setVisibility("visible"),
      // The menu as it renders the moment it opens, before the refresh that
      // opening starts has answered: what the page already believed.
      openMenu() {
        toggle.dispatchEvent(new window.Event("click", { bubbles: true }));
        expect(menu.hidden).toBe(false);
        return [...menu.querySelectorAll<HTMLAnchorElement>(".hub-menu-item")];
      },
      // Boot as the app does: the stream opens, the lifecycle watch is
      // installed, and the switcher probes. Then the stream says hello, the
      // document state lands, and the hub sends its activity snapshot.
      async boot(snapshot: [string, Facts][]) {
        channel.connect();
        watchPageLifecycle();
        initHubNav();
        await waitFor(() => !control.hidden);
        expect(control.hidden).toBe(false);
        sources[0]!.hello("stream-boot");
        sources[0]!.documentState();
        for (const [ws, facts] of snapshot) sources[0]!.activity(ws, facts);
      },
    };
  }
  const hrefs = (items: HTMLAnchorElement[]) => items.map(item => item.getAttribute("href"));

  test("a workspace forgotten while the page was hidden leaves no badge and no menu entry, though the stopped current workspace never lets the stream count as live", async () => {
    const page = await mountHubPage([workspace("uatu", "Uatu"), workspace("two", "Payments"), workspace("scratch", "Scratch")]);
    // An agent in Scratch is waiting on the user.
    await page.boot([["uatu", idle], ["two", idle], ["scratch", awaiting]]);
    expect(page.badge.hidden).toBe(false);
    expect(page.badge.className).toBe("hub-activity-badge is-awaiting");

    // The page goes to the background and releases its stream. Meanwhile,
    // from another device, this workspace is stopped, and Scratch is stopped
    // and forgotten.
    page.hide();
    expect(page.sources[0]!.closed).toBe(true);
    page.hub.workspaces = [workspace("uatu", "Uatu", false), workspace("two", "Payments")];

    // Shown again: a replacement stream opens. Nothing is asked of the hub
    // before it says hello.
    const fetchesBefore = page.hub.stateFetches;
    const statusesBefore = page.statuses.length;
    page.show();
    expect(page.sources).toHaveLength(2);
    await settle();
    expect(page.hub.stateFetches).toBe(fetchesBefore);

    // It says hello, its snapshot no longer mentions Scratch, and the stopped
    // workspace's document topic is unavailable.
    const replacement = page.latest();
    replacement.hello("stream-shown");
    replacement.activity("uatu", stopped);
    replacement.activity("two", idle);
    replacement.documentUnavailable();

    await waitFor(() => page.badge.hidden === true);
    // The stream never counted as live.
    expect(page.statuses.slice(statusesBefore)).toEqual(["reconnecting"]);
    expect(page.hub.stateFetches).toBe(fetchesBefore + 1);
    expect(page.badge.hidden).toBe(true);
    expect(page.toggle.getAttribute("aria-label")).toMatch(/^Switch\. Working in [^.]+\.$/);
    const entries = hrefs(page.openMenu());
    expect(entries).toContain("/s/two/");
    expect(entries).not.toContain("/s/scratch/");
    expect(page.menu.textContent).not.toContain("Scratch");
    expect(page.menu.textContent).not.toContain("awaiting you");
  });

  for (const [interruption, failedAttempts] of [["a dropped connection", 0], ["a hub restart", 2]] as const) {
    test(`after ${interruption}, the list is read once, when the replacement stream says hello`, async () => {
      const page = await mountHubPage([workspace("uatu", "Uatu"), workspace("two", "Payments"), workspace("scratch", "Scratch")]);
      await page.boot([["uatu", idle], ["two", idle], ["scratch", awaiting]]);
      expect(page.badge.hidden).toBe(false);
      const fetchesBefore = page.hub.stateFetches;

      // The stream is lost; Scratch is forgotten before one is back. While
      // the hub restarts, the first reconnect attempts fail before hello.
      page.sources[0]!.fail();
      page.hub.workspaces = [workspace("uatu", "Uatu"), workspace("two", "Payments")];
      page.runPendingTimer();
      for (let attempt = 0; attempt < failedAttempts; attempt += 1) {
        page.latest().fail();
        page.runPendingTimer();
      }
      expect(page.sources).toHaveLength(2 + failedAttempts);
      await settle();
      expect(page.hub.stateFetches).toBe(fetchesBefore);

      page.latest().hello("stream-back");
      page.latest().activity("uatu", idle);
      page.latest().activity("two", idle);
      await waitFor(() => page.badge.hidden === true);
      expect(page.hub.stateFetches).toBe(fetchesBefore + 1);
      expect(page.badge.hidden).toBe(true);
      expect(hrefs(page.openMenu())).not.toContain("/s/scratch/");

      // The document confirming the stream live asks nothing more.
      const fetchesAtOpen = page.hub.stateFetches;
      page.latest().documentState();
      expect(page.statuses.at(-1)).toBe("live");
      await settle();
      expect(page.hub.stateFetches).toBe(fetchesAtOpen);
    });
  }

  for (const order of ["after", "before"] as const) {
    test(`the reconnect list answer landing ${order} the new stream's activity drops the forgotten workspace and keeps what the stream reported since`, async () => {
      const page = await mountHubPage([workspace("uatu", "Uatu"), workspace("two", "Payments"), workspace("scratch", "Scratch")]);
      await page.boot([["uatu", idle], ["two", idle], ["scratch", awaiting]]);
      page.hide();
      page.hub.workspaces = [workspace("uatu", "Uatu", false), workspace("two", "Payments")];
      page.hold();
      page.show();

      // Hello: the reconnect's request goes out, and its answer is the list
      // as it is at this moment.
      const replacement = page.latest();
      replacement.hello("stream-shown");
      expect(page.heldAnswers()).toBe(1);
      if (order === "before") {
        page.release(0);
        await settle();
        expect(page.badge.hidden).toBe(true);
      }

      // The stream reports: the snapshot, then a workspace registered after
      // that request, whose agent at once asks a question. Scratch is
      // registered again too, and not started.
      page.hub.workspaces = [
        workspace("uatu", "Uatu", false),
        workspace("two", "Payments"),
        workspace("three", "New"),
        workspace("scratch", "Scratch", false),
      ];
      replacement.activity("uatu", stopped);
      replacement.activity("two", working);
      replacement.activity("three", awaiting);
      // "three" is not in the list the page holds, so the list is read again.
      expect(page.heldAnswers()).toBe(2);
      if (order === "after") {
        // The reconnect's answer lands only now. It does not list "three",
        // whose report is newer than the answer and is kept; Scratch's old
        // question, reported before the request, is dropped.
        page.release(0);
        await settle();
        expect(page.badge.className).toBe("hub-activity-badge is-working");
      }

      page.release(1);
      await waitFor(() => page.badge.className === "hub-activity-badge is-awaiting");
      // Only New's question counts: Scratch, listed again but not started,
      // carries nothing of its old one.
      expect(page.badge.className).toBe("hub-activity-badge is-awaiting");
      expect(page.badge.textContent).toBe("1");
      const items = page.openMenu();
      expect(hrefs(items)).toContain("/s/three/");
      const scratch = items.find(item => item.getAttribute("href") === "/s/scratch/");
      expect(scratch?.querySelector(".hub-menu-state")?.textContent).toBe("Stopped");
    });
  }

  test("the stream saying the current workspace stopped is checked against the list on a bounded schedule: a running list keeps the fact, a stopped one publishes it", async () => {
    installStopReconcileForTests([0, 0, 0]);
    const page = await mountHubPage([workspace("uatu", "Uatu"), workspace("two", "Payments")]);
    await page.boot([["uatu", idle], ["two", idle]]);
    await settle();
    expect(page.facts).toEqual([null, true]);
    const fetchesBefore = page.hub.stateFetches;

    // The child is unreachable: the stream says not running, the document
    // topic is unavailable, but the hub's list keeps saying the session
    // runs. The list is asked as many times as the schedule allows, then
    // left alone. No `Stopped`; the chip's dot stays off.
    page.latest().activity("uatu", stopped);
    page.latest().documentUnavailable();
    await waitFor(() => page.hub.stateFetches === fetchesBefore + 3);
    await settle();
    expect(page.hub.stateFetches).toBe(fetchesBefore + 3);
    expect(currentSessionRunningFact()).toBe(true);
    expect(page.facts).toEqual([null, true]);
    expect(page.toggle.querySelector(".indicator-dot")!.className).toBe("indicator-dot");

    // The child is back: no read, the fact is untouched.
    page.latest().activity("uatu", idle);
    await settle();
    expect(page.hub.stateFetches).toBe(fetchesBefore + 3);
    expect(currentSessionRunningFact()).toBe(true);

    // Stopped for real, as a stop happens: the child goes first, so the
    // first read still says running; the next sees the table updated.
    page.latest().activity("uatu", stopped);
    await waitFor(() => page.hub.stateFetches === fetchesBefore + 4);
    page.hub.workspaces = [workspace("uatu", "Uatu", false), workspace("two", "Payments")];
    await waitFor(() => currentSessionRunningFact() === false);
    expect(page.hub.stateFetches).toBe(fetchesBefore + 5);
    expect(page.facts).toEqual([null, true, false]);
    expect(page.toggle.querySelector(".indicator-dot")!.className).toBe("indicator-dot");

    // Started from elsewhere: a running report clears it at once, no read.
    page.hub.workspaces = [workspace("uatu", "Uatu"), workspace("two", "Payments")];
    page.latest().activity("uatu", idle);
    expect(currentSessionRunningFact()).toBe(true);
    await settle();
    expect(page.hub.stateFetches).toBe(fetchesBefore + 5);
    expect(page.toggle.querySelector(".indicator-dot")!.className).toBe("indicator-dot is-live");
  });

  test("a list answer already on its way confirms the stop without a second read", async () => {
    installStopReconcileForTests([0, 0]);
    const page = await mountHubPage([workspace("uatu", "Uatu"), workspace("two", "Payments")]);
    await page.boot([["uatu", idle], ["two", idle]]);
    await settle();
    const fetchesBefore = page.hub.stateFetches;

    // A replacement stream's hello reads the list; the stop arrives while
    // that answer is held.
    page.hide();
    page.hub.workspaces = [workspace("uatu", "Uatu", false), workspace("two", "Payments")];
    page.hold();
    page.show();
    page.latest().hello("stream-shown");
    expect(page.heldAnswers()).toBe(1);
    page.latest().activity("uatu", stopped);
    page.latest().documentUnavailable();
    await settle();
    expect(page.heldAnswers()).toBe(1);
    expect(currentSessionRunningFact()).toBe(true);

    page.release(0);
    await waitFor(() => currentSessionRunningFact() === false);
    expect(page.hub.stateFetches).toBe(fetchesBefore + 1);
  });

  test("a list answer asked for while stopped does not undo a running report that arrived after it", async () => {
    installStopReconcileForTests([0]);
    const page = await mountHubPage([workspace("uatu", "Uatu"), workspace("two", "Payments")]);
    await page.boot([["uatu", idle], ["two", idle]]);
    page.hub.workspaces = [workspace("uatu", "Uatu", false), workspace("two", "Payments")];
    page.latest().activity("uatu", stopped);
    await waitFor(() => currentSessionRunningFact() === false);

    // Opening the menu asks for the list; the answer (stopped) is held.
    page.hold();
    page.openMenu();
    expect(page.heldAnswers()).toBe(1);
    // The session is started meanwhile and the stream says so first.
    page.hub.workspaces = [workspace("uatu", "Uatu"), workspace("two", "Payments")];
    page.latest().activity("uatu", idle);
    expect(currentSessionRunningFact()).toBe(true);

    page.release(0);
    await settle();
    expect(currentSessionRunningFact()).toBe(true);
    expect(page.facts).toEqual([null, true, false, true]);
    expect(page.toggle.querySelector(".indicator-dot")!.className).toBe("indicator-dot is-live");
    // The current workspace is the status card, never a row; it no longer
    // says Stopped or offers Start.
    expect(page.menu.querySelector('.hub-menu-item[href="/s/uatu/"]')).toBeNull();
    expect(page.menu.querySelector("#switcher-status")!.textContent).not.toContain("Stopped");
    expect(page.menu.querySelector("[data-switcher-start]")).toBeNull();
  });

  test("a read already on its way that answers stale does not use up the schedule: the reconcile resumes with its own read", async () => {
    installStopReconcileForTests([0]);
    const page = await mountHubPage([workspace("uatu", "Uatu"), workspace("two", "Payments")]);
    await page.boot([["uatu", idle], ["two", idle]]);
    await settle();
    const fetchesBefore = page.hub.stateFetches;

    // The menu opens and asks for the list; that answer is slow. The stop
    // happens meanwhile: the child goes, and the list catches up later.
    page.hold();
    page.openMenu();
    expect(page.heldAnswers()).toBe(1);
    page.latest().activity("uatu", stopped);
    page.latest().documentUnavailable();
    await settle();
    expect(page.heldAnswers()).toBe(1);
    expect(page.hub.stateFetches).toBe(fetchesBefore + 1);

    // The slow answer is from before the stop: still running. The reconcile
    // reads for itself now, and that read sees the stop.
    page.hub.workspaces = [workspace("uatu", "Uatu", false), workspace("two", "Payments")];
    page.release(0);
    await waitFor(() => page.heldAnswers() === 2);
    expect(currentSessionRunningFact()).toBe(true);
    page.release(1);
    await waitFor(() => currentSessionRunningFact() === false);
    expect(page.hub.stateFetches).toBe(fetchesBefore + 2);
  });

  test("the status card offers Start only on the hub's word, not on an unreachable child", async () => {
    installStopReconcileForTests([0]);
    const page = await mountHubPage([workspace("uatu", "Uatu"), workspace("two", "Payments")]);
    await page.boot([["uatu", idle], ["two", idle]]);
    await settle();

    // The stream says not running; the list keeps saying running.
    page.latest().activity("uatu", stopped);
    page.latest().documentUnavailable();
    await settle();
    expect(currentSessionRunningFact()).toBe(true);
    const items = page.openMenu();
    // The current workspace is not a row; the card says neither Stopped nor
    // Start, and the chip's dot is dark.
    expect(items.some(item => item.getAttribute("href") === "/s/uatu/")).toBe(false);
    expect(page.toggle.querySelector(".indicator-dot")!.className).toBe("indicator-dot");
    expect(page.menu.querySelector("#switcher-status")!.textContent).not.toContain("Stopped");
    expect(page.menu.querySelector("[data-switcher-start]")).toBeNull();
    expect(page.hub.starts).toEqual([]);
  });

  test("a start refused after the dialog re-rendered still says so in the status card", async () => {
    installStopReconcileForTests([0]);
    const page = await mountHubPage([workspace("uatu", "Uatu"), workspace("two", "Payments")]);
    await page.boot([["uatu", idle], ["two", idle]]);
    page.hub.workspaces = [workspace("uatu", "Uatu", false), workspace("two", "Payments")];
    page.latest().activity("uatu", stopped);
    await waitFor(() => currentSessionRunningFact() === false);

    let refuse!: () => void;
    page.hub.startAnswer = () => new Promise<Response>(resolve => {
      refuse = () => resolve(Response.json({ error: "a folder mutation is pending" }, { status: 409 }));
    });
    const start = () => page.menu.querySelector<HTMLElement>("[data-switcher-start]");
    const click = (element: HTMLElement) => element.dispatchEvent(new (globalThis.window as unknown as { Event: typeof Event }).Event("click", { bubbles: true, cancelable: true }));
    page.openMenu();
    await settle();
    expect(page.menu.querySelector("#switcher-status")!.textContent).toContain("Stopped");
    expect(start()!.textContent).toBe("Start");
    click(start()!);
    expect(start()!.textContent).toBe("Starting…");
    // A second click while starting does not start again.
    click(start()!);
    await waitFor(() => page.hub.starts.length === 1);
    await settle();
    expect(page.hub.starts).toEqual(["uatu"]);

    // Payments reports activity: the open dialog re-renders.
    page.latest().activity("two", working);
    expect(start()!.textContent).toBe("Starting…");

    refuse();
    await waitFor(() => start()?.textContent === "Start failed");

    // Started elsewhere: the card's Start goes with the running list.
    page.hub.workspaces = [workspace("uatu", "Uatu"), workspace("two", "Payments")];
    page.latest().activity("uatu", idle);
    expect(start()).toBeNull();
  });

  test("the status card starts the current stopped session and stays on the page", async () => {
    installStopReconcileForTests([0]);
    const page = await mountHubPage([workspace("uatu", "Uatu"), workspace("two", "Payments", false)]);
    await page.boot([["uatu", idle], ["two", stopped]]);
    page.hub.workspaces = [workspace("uatu", "Uatu", false), workspace("two", "Payments", false)];
    page.latest().activity("uatu", stopped);
    await waitFor(() => currentSessionRunningFact() === false);

    const items = page.openMenu();
    const click = (element: HTMLElement) => element.dispatchEvent(new (globalThis.window as unknown as { Event: typeof Event }).Event("click", { bubbles: true, cancelable: true }));
    click(page.menu.querySelector<HTMLElement>("[data-switcher-start]")!);
    expect(page.menu.querySelector("[data-switcher-start]")!.textContent).toBe("Starting…");
    await waitFor(() => page.hub.starts.length === 1);
    await settle();
    expect(page.hub.starts).toEqual(["uatu"]);
    // No navigation: the page is already here, and recovers from the stream.
    expect(page.navigations).toEqual([]);

    // Another stopped workspace's row still navigates on success.
    const other = items.find(item => item.getAttribute("href") === "/s/two/")!;
    expect(other.querySelector(".hub-menu-state")!.textContent).toBe("Stopped");
    click(other);
    await waitFor(() => page.navigations.length === 1);
    expect(page.hub.starts).toEqual(["uatu", "two"]);
    expect(page.navigations).toEqual(["/s/two/"]);
  });

  test("the page's first stream saying hello asks the hub for nothing beyond the boot probe", async () => {
    const page = await mountHubPage([workspace("uatu", "Uatu"), workspace("two", "Payments")]);
    await page.boot([["uatu", idle], ["two", working]]);
    await settle();
    expect(page.hub.stateFetches).toBe(1);
    expect(page.statuses).toEqual(["live"]);
    expect(page.badge.className).toBe("hub-activity-badge is-working");
  });

  test("an older list answer landing last does not bring back a workspace a newer one dropped", async () => {
    const html = await Bun.file(`${import.meta.dir}/../index.html`).text();
    const { document, window } = parseHTML(html);
    const meta = document.createElement("meta");
    meta.setAttribute("name", "uatu-base-path");
    meta.setAttribute("content", "/s/uatu/");
    document.head.appendChild(meta);
    setGlobal("document", document);
    setGlobal("window", window);
    setGlobal("Node", (window as unknown as Record<string, unknown>).Node);
    resetAppBasePathForTests();

    let workspaces = [
      { id: "uatu", displayName: "Uatu", path: "/src/uatu", running: true },
      { id: "scratch", displayName: "Scratch", path: "/src/scratch", running: true },
    ];
    let hold: Promise<void> | null = null;
    setGlobal("fetch", async (url: string) => {
      if (url !== "/api/hub/state") return Response.json({ error: "unexpected" }, { status: 404 });
      // The hub answers with the list as it is now; delivery may be held.
      const answer = Response.json({ workspaces });
      const gate = hold;
      hold = null;
      if (gate) await gate;
      return answer;
    });
    let deliver: ((ws: string, activity: { running: boolean; working: boolean; awaiting: boolean; finished?: boolean }) => void) | null = null;
    installLiveChannelForTests({
      onActivity(listener: typeof deliver) { deliver = listener; return () => {}; },
      onStreamOpened() { return () => {}; },
      dispose() {},
    } as unknown as LiveChannel);

    initHubNav();
    const control = document.querySelector<HTMLElement>("#hub-control")!;
    const toggle = document.querySelector<HTMLButtonElement>("#hub-toggle")!;
    const badge = document.querySelector<HTMLElement>("#hub-activity-badge")!;
    const menu = document.querySelector<HTMLElement>("#hub-menu")!;
    for (let attempt = 0; attempt < 100 && control.hidden; attempt += 1) await Bun.sleep(1);
    deliver!("scratch", { running: true, working: true, awaiting: true });
    expect(badge.hidden).toBe(false);

    // Opening the menu asks for the list; that answer is slow to arrive.
    let release!: () => void;
    hold = new Promise<void>(resolve => { release = resolve; });
    const click = () => toggle.dispatchEvent(new window.Event("click", { bubbles: true }));
    click();
    // Scratch is forgotten; reopening the menu asks again and hears at once.
    workspaces = workspaces.filter(workspace => workspace.id !== "scratch");
    click();
    click();
    for (let attempt = 0; attempt < 100 && !badge.hidden; attempt += 1) await Bun.sleep(1);
    expect(badge.hidden).toBe(true);
    const entries = () => [...menu.querySelectorAll<HTMLAnchorElement>(".hub-menu-item")].map(item => item.getAttribute("href"));
    expect(entries()).not.toContain("/s/scratch/");

    // The first, older answer finally lands.
    release();
    await Bun.sleep(5);
    expect(menu.hidden).toBe(false);
    expect(entries()).not.toContain("/s/scratch/");
    expect(badge.hidden).toBe(true);
  });

  test("activity the stream delivered before the hub probe answered still badges the chip", async () => {
    const html = await Bun.file(`${import.meta.dir}/../index.html`).text();
    const { document, window } = parseHTML(html);
    const meta = document.createElement("meta");
    meta.setAttribute("name", "uatu-base-path");
    meta.setAttribute("content", "/s/uatu/");
    document.head.appendChild(meta);
    setGlobal("document", document);
    setGlobal("window", window);
    setGlobal("Node", (window as unknown as Record<string, unknown>).Node);
    resetAppBasePathForTests();

    // The hub probe is held until the stream has already sent its snapshot.
    let answerState!: () => void;
    const stateHeld = new Promise<void>(resolve => { answerState = resolve; });
    setGlobal("fetch", async (url: string) => {
      if (url === "/api/hub/state") {
        await stateHeld;
        return Response.json({ workspaces: [
          { id: "uatu", displayName: "Uatu", path: "/src/uatu", running: true },
          { id: "two", displayName: "Payments", path: "/src/two", running: true },
        ] });
      }
      return Response.json({ error: "unexpected" }, { status: 404 });
    });
    let live: ((data: string) => void) | null = null;
    const channel = createLiveChannel({
      ws: "uatu",
      activity: true,
      fetcher: async () => Response.json({ ok: true }),
      openSource: () => ({
        addEventListener(type, listener) {
          if (type === "live") live = data => listener({ type, data } as unknown as Event);
        },
        close() {},
      }),
    });
    installLiveChannelForTests(channel);
    channel.connect();

    initHubNav();
    // The per-workspace snapshot the hub sends once, as the stream opens.
    live!(JSON.stringify({ ws: "two", topic: "activity", cursor: "a1", event: { kind: "data", data: { running: true, working: true, awaiting: true } } }));
    answerState();

    const control = document.querySelector<HTMLElement>("#hub-control")!;
    const badge = document.querySelector<HTMLElement>("#hub-activity-badge")!;
    for (let attempt = 0; attempt < 100 && control.hidden; attempt += 1) await Bun.sleep(1);
    expect(control.hidden).toBe(false);
    expect(badge.hidden).toBe(false);
    expect(badge.className).toBe("hub-activity-badge is-awaiting");
    expect(badge.textContent).toBe("1");
    channel.dispose();
  });
});

// Items A and E of the 2026-09-19 live-test decisions: the selector says
// which repository the current checkout belongs to, groups the menu by
// repository, and labels a checkout Uatu did not create for what it is.
describe("the viewed acknowledgement", () => {
  const savedGlobals = new Map<string, unknown>();
  const setGlobal = (key: string, value: unknown) => {
    if (!savedGlobals.has(key)) savedGlobals.set(key, Reflect.get(globalThis, key));
    Reflect.set(globalThis, key, value);
  };

  afterEach(() => {
    disposeLiveChannel();
    installLiveChannelForTests(null);
    resetCurrentSessionRunningForTests();
    for (const [key, value] of savedGlobals) Reflect.set(globalThis, key, value);
    savedGlobals.clear();
    resetAppBasePathForTests();
  });

  type Facts = { running: boolean; working: boolean; awaiting: boolean; finished: boolean };
  const idle: Facts = { running: true, working: false, awaiting: false, finished: false };
  const working: Facts = { running: true, working: true, awaiting: false, finished: false };
  const finished: Facts = { running: true, working: false, awaiting: false, finished: true };

  // A session page at /s/uatu/ whose hub probe answers (or, without a hub,
  // 404s), recording every POST the switcher makes. `answer` stands in for
  // the hub's reply to each POST; it defaults to an immediate 204.
  async function mountPage(options: { hub?: boolean; answer?: () => Promise<Response> } = {}) {
    const html = await Bun.file(`${import.meta.dir}/../index.html`).text();
    const { document, window } = parseHTML(html);
    const meta = document.createElement("meta");
    meta.setAttribute("name", "uatu-base-path");
    meta.setAttribute("content", "/s/uatu/");
    document.head.appendChild(meta);
    let visibility = "visible";
    Object.defineProperty(document, "visibilityState", { get: () => visibility, configurable: true });
    setGlobal("document", document);
    setGlobal("window", window);
    setGlobal("Node", (window as unknown as Record<string, unknown>).Node);
    resetAppBasePathForTests();

    const posts: string[] = [];
    let probes = 0;
    setGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url === "/api/hub/state") {
        probes += 1;
        if (options.hub === false) return Response.json({ error: "not a hub" }, { status: 404 });
        return Response.json({ workspaces: [
          { id: "uatu", displayName: "Uatu", path: "/src/uatu", running: true },
          { id: "two", displayName: "Payments", path: "/src/two", running: true },
        ] });
      }
      if (init?.method === "POST") {
        posts.push(url);
        return options.answer ? options.answer() : new Response(null, { status: 204 });
      }
      return Response.json({ error: "unexpected" }, { status: 404 });
    });
    let deliver: ((ws: string, activity: Facts) => void) | null = null;
    installLiveChannelForTests({
      onActivity(listener: typeof deliver) { deliver = listener; return () => {}; },
      onStreamOpened() { return () => {}; },
      dispose() {},
    } as unknown as LiveChannel);
    initHubNav();
    for (let attempt = 0; attempt < 100 && probes === 0; attempt += 1) await Bun.sleep(1);
    await Bun.sleep(2);
    return {
      document,
      posts,
      deliver: (ws: string, facts: Facts) => deliver!(ws, facts),
      delivered: () => deliver !== null,
      chatInView: (open: boolean) => document.documentElement.setAttribute("data-chat-panel", open ? "open" : "collapsed"),
      hide: () => { visibility = "hidden"; },
      surfaceActive: () => document.dispatchEvent(new window.Event("uatu:chat-surface-active")),
      // Lets the POST's promise chain settle, as the page would between
      // the hub's 204 and the next activity update.
      settle: () => Bun.sleep(2),
    };
  }

  test("posts once when this workspace reads finished while the chat is in view, and not again until the state cycles", async () => {
    const page = await mountPage();
    page.chatInView(true);
    page.deliver("uatu", finished);
    expect(page.posts).toEqual(["/s/uatu/api/activity-viewed"]);
    // Neither a repeat of the same fact nor the surface cue posts again.
    page.deliver("uatu", finished);
    page.surfaceActive();
    await page.settle();
    expect(page.posts).toHaveLength(1);
    // The hub's answer clears it; work runs and finishes once more: posted
    // again.
    page.deliver("uatu", idle);
    page.deliver("uatu", working);
    page.deliver("uatu", finished);
    expect(page.posts).toHaveLength(2);
  });

  test("a finish that arrives while the POST is in flight is acknowledged once the POST succeeds", async () => {
    const held: Array<() => void> = [];
    const page = await mountPage({
      answer: () => new Promise<Response>(resolve => held.push(() => resolve(new Response(null, { status: 204 })))),
    });
    page.chatInView(true);
    page.deliver("uatu", finished);
    expect(page.posts).toHaveLength(1);
    // The hub clears the mark and the next turn runs and finishes, all
    // before the first POST's answer reaches the page.
    page.deliver("uatu", idle);
    page.deliver("uatu", working);
    page.deliver("uatu", finished);
    expect(page.posts).toHaveLength(1);
    // The answer lands; the user is still looking at a finished chat, and
    // nothing else will cue.
    held.shift()!();
    await page.settle();
    expect(page.posts).toHaveLength(2);
    held.shift()!();
    await page.settle();
    // The second answer finds that finish already acknowledged.
    expect(page.posts).toHaveLength(2);
  });

  test("a failing POST re-arms for the next cue without retrying on its own", async () => {
    const page = await mountPage({ answer: async () => new Response(null, { status: 500 }) });
    page.chatInView(true);
    page.deliver("uatu", finished);
    await page.settle();
    await page.settle();
    expect(page.posts).toHaveLength(1);
    // The next cue retries, once.
    page.surfaceActive();
    await page.settle();
    expect(page.posts).toHaveLength(2);
  });

  test("an idle workspace, another workspace's finish, and a hidden chat post nothing; the surface coming into view posts", async () => {
    const page = await mountPage();
    page.chatInView(true);
    page.deliver("uatu", idle);
    page.deliver("uatu", working);
    page.deliver("two", finished);
    page.surfaceActive();
    expect(page.posts).toEqual([]);
    // The chat panel is collapsed: the user cannot see the chat.
    page.chatInView(false);
    page.deliver("uatu", finished);
    expect(page.posts).toEqual([]);
    // Opening the panel is the cue.
    page.chatInView(true);
    page.surfaceActive();
    expect(page.posts).toEqual(["/s/uatu/api/activity-viewed"]);
  });

  test("a hidden page never posts, whatever the panel says", async () => {
    const page = await mountPage();
    page.chatInView(true);
    page.hide();
    page.deliver("uatu", finished);
    page.surfaceActive();
    expect(page.posts).toEqual([]);
  });

  test("a page without a hub never posts", async () => {
    const page = await mountPage({ hub: false });
    page.document.documentElement.setAttribute("data-chat-panel", "open");
    page.surfaceActive();
    expect(page.delivered()).toBe(false);
    expect(page.posts).toEqual([]);
  });
});

describe("reconcileMenuEntries", () => {
  // Builds entries as the switcher does: a node plus the signature it was
  // rendered with.
  function fixture() {
    const { document } = parseHTML("<div id=menu></div>");
    const container = document.querySelector("#menu")!;
    const signatures = new WeakMap<Element, string>();
    const row = (id: string, text = id) => {
      const node = document.createElement("a");
      node.setAttribute("data-workspace-id", id);
      node.textContent = text;
      signatures.set(node, node.outerHTML);
      return node;
    };
    const header = (id: string) => {
      const node = document.createElement("div");
      node.setAttribute("data-repository", id);
      signatures.set(node, node.outerHTML);
      return node;
    };
    const divider = () => {
      const node = document.createElement("hr");
      signatures.set(node, node.outerHTML);
      return node;
    };
    return { container, signatures, row, header, divider };
  }
  const same = (actual: Element[], expected: Element[]) =>
    actual.length === expected.length && actual.every((node, index) => node === expected[index]);

  test("a pure reorder keeps every node and ends in exactly the new order", () => {
    const { container, signatures, row, header, divider } = fixture();
    const initial = [header("r"), row("a"), row("b"), divider(), row("c"), row("d")];
    initial.forEach(node => container.appendChild(node));
    const [r, a, b, hr, c, d] = initial;
    reconcileMenuEntries(container, [row("d"), divider(), row("b"), header("r"), row("a"), row("c")], signatures);
    expect(same([...container.children], [d!, hr!, b!, r!, a!, c!])).toBe(true);
  });

  test("changed entries are replaced, vanished ones removed, new ones inserted, duplicates paired in order", () => {
    const { container, signatures, row, divider } = fixture();
    const initial = [row("a"), divider(), row("x", "first"), row("x", "second"), divider(), row("gone")];
    initial.forEach(node => container.appendChild(node));
    const [a, hr1, x1, x2, hr2] = initial;
    const changed = row("a", "renamed");
    const added = row("new");
    reconcileMenuEntries(container, [added, changed, divider(), row("x", "first"), row("x", "second"), divider()], signatures);
    expect(same([...container.children], [added, changed, hr1!, x1!, x2!, hr2!])).toBe(true);
    expect([...container.children].includes(a!)).toBe(false);
  });
});

describe("repository identity around the workspace selector", () => {
  const atlas = {
    id: "atlas", displayName: "atlas", path: "/src/atlas", running: true,
    repositoryId: "repo-1", branch: "main", createWorktree: true as const,
  };
  const trst = {
    id: "atlas-trst", displayName: "Trst", path: "/src/atlas.worktrees/trst", running: true,
    repositoryId: "repo-1", parentId: "atlas", branch: "Trst", ownership: "uatu" as const, sourceRef: "main",
  };
  const external = {
    id: "atlas-ext", displayName: "agent/outside", path: "/src/atlas-agent", running: false,
    repositoryId: "repo-1", parentId: "atlas", branch: "agent/outside", ownership: "external" as const,
  };
  const loose = { id: "notes", displayName: "Notes", path: "/src/notes", running: true };
  const family = [atlas, trst, external, loose];

  test("the repository is the parent for a child and its own name for a main checkout", () => {
    expect(repositoryTitle(family, "atlas-trst")).toBe("atlas");
    expect(repositoryTitle(family, "atlas")).toBe("atlas");
    // A workspace outside any repository family has no repository at all.
    expect(repositoryTitle(family, "notes")).toBeNull();
    expect(repositoryTitle(family, "missing")).toBeNull();
  });

  test("a checkout's branch is explicit, never guessed", () => {
    expect(checkoutBranchLabel(atlas)).toBe("main");
    expect(checkoutBranchLabel({ ...atlas, detached: true })).toBe("Detached HEAD");
    expect(checkoutBranchLabel({ ...atlas, branch: undefined })).toBe("Branch unknown");
    // A same-named workspace in another repository is never absorbed: a
    // child's name is its own branch, its repository its parent.
    const twin = { ...atlas, id: "atlas-two", repositoryId: "repo-2" };
    expect(repositoryTitle([...family, twin], "atlas-ext")).toBe("atlas");
  });

  test("parseHubState carries the Hub's verified ownership through to the picker", () => {
    const parsed = parseHubState({
      workspaces: [
        { id: "atlas-ext", running: false, parentId: "atlas", repositoryId: "repo-1", branch: "agent/outside", ownership: "external" },
        { id: "atlas-bogus", running: false, parentId: "atlas", repositoryId: "repo-1", ownership: "invented" },
      ],
    });
    expect(parsed!.workspaces[0]!.ownership).toBe("external");
    expect(parsed!.workspaces[1]!.ownership).toBeUndefined();
  });
});

describe("initHubNav renders the status card, the chip and the Checkouts rows", () => {
  const savedGlobals = new Map<string, unknown>();
  const setGlobal = (key: string, value: unknown) => {
    if (!savedGlobals.has(key)) savedGlobals.set(key, Reflect.get(globalThis, key));
    Reflect.set(globalThis, key, value);
  };

  afterEach(() => {
    disposeLiveChannel();
    installLiveChannelForTests(null);
    for (const [key, value] of savedGlobals) Reflect.set(globalThis, key, value);
    savedGlobals.clear();
    resetAppBasePathForTests();
  });

  // Boots hub-nav against a parsed index.html and a stubbed hub state, and
  // resolves once the probe has unhidden the control.
  async function mount(basePath: string, workspaces: unknown[]) {
    const html = await Bun.file(`${import.meta.dir}/../index.html`).text();
    const { document, window } = parseHTML(html);
    const meta = document.createElement("meta");
    meta.setAttribute("name", "uatu-base-path");
    meta.setAttribute("content", basePath);
    document.head.appendChild(meta);
    setGlobal("document", document);
    setGlobal("window", window);
    setGlobal("Node", (window as unknown as Record<string, unknown>).Node);
    resetAppBasePathForTests();
    setGlobal("fetch", async (url: string) => {
      if (url !== "/api/hub/state") return Response.json({ error: "unexpected" }, { status: 404 });
      return Response.json({ worktreeApi: "/api/hub/worktrees", workspaces });
    });
    installLiveChannelForTests({
      onActivity() { return () => {}; },
      onStreamOpened() { return () => {}; },
      subscribe() { return { close() {} }; },
      dispose() {},
    } as unknown as LiveChannel);

    initHubNav();
    const control = document.querySelector<HTMLElement>("#hub-control")!;
    for (let attempt = 0; attempt < 200 && control.hidden; attempt += 1) await Bun.sleep(1);
    expect(control.hidden).toBe(false);
    return { document, window };
  }

  test("workspace Hub menu links to personal Settings without workspace-relative routing", async () => {
    const { document, window } = await mount("/s/atlas/", []);
    const toggle = document.querySelector<HTMLElement>("#hub-toggle")!;
    toggle.dispatchEvent(new window.Event("click", { bubbles: true }));
    const settings = document.querySelector<HTMLAnchorElement>('#hub-menu a[href="/settings#personal-chat-preferences-pane"]')!;
    expect(settings).not.toBeNull();
    expect(settings.textContent).toBe("Settings");
    toggle.dispatchEvent(new window.Event("click", { bubbles: true }));
    toggle.dispatchEvent(new window.Event("click", { bubbles: true }));
    expect(document.querySelector('#hub-menu a[href="/settings#personal-chat-preferences-pane"]')).toBe(settings);
  });

  test("the chip names the branch, the status card the repository, and the rows are grouped by repository", async () => {
    const { document, window } = await mount("/s/atlas-trst/", [
      { id: "atlas", displayName: "atlas", path: "/src/atlas", running: true, repositoryId: "repo-1", branch: "main", createWorktree: true },
      { id: "atlas-trst", displayName: "Trst", path: "/src/atlas.worktrees/trst", running: true, repositoryId: "repo-1", parentId: "atlas", branch: "Trst", ownership: "uatu", sourceRef: "main" },
      { id: "atlas-ext", displayName: "agent/outside", path: "/src/atlas-agent", running: false, repositoryId: "repo-1", parentId: "atlas", branch: "agent/outside", ownership: "external" },
      { id: "notes", displayName: "Notes", path: "/src/notes", running: true },
    ]);

    // The chip names the checkout this page works in: its branch.
    const chip = document.querySelector<HTMLElement>("#hub-current")!;
    expect(chip.querySelector(".hub-toggle-branch")!.textContent).toBe("Trst");
    expect(document.querySelector("#hub-toggle")!.getAttribute("aria-label")).toBe("Switch. Working in atlas, Trst.");

    document.querySelector<HTMLElement>("#hub-toggle")!.dispatchEvent(new window.Event("click", { bubbles: true }));
    const menu = document.querySelector<HTMLElement>("#hub-menu")!;
    expect(menu.hidden).toBe(false);
    // The status card names the repository, then the branch.
    expect(menu.querySelector("#switcher-status")!.textContent).toMatch(/Working in\s*atlas\s*·\s*Trst/);
    // No Sign out; one + New, for this repository.
    expect(menu.textContent).not.toContain("Sign out");
    expect([...menu.querySelectorAll("[data-fork-for]")].map(button => button.getAttribute("aria-label"))).toEqual(["New worktree in atlas"]);

    // A repository and a folder outside any: two groups, each a labelled
    // group with a small heading, this repository's first.
    const groups = [...menu.querySelectorAll<HTMLElement>("#switcher-checkouts > .switcher-repo-group")];
    expect(groups.map(group => [group.getAttribute("role"), group.getAttribute("aria-label"), group.querySelector(".switcher-repo-heading")!.textContent])).toEqual([
      ["group", "atlas", "atlas"],
      ["group", "Other folders", "Other folders"],
    ]);
    const rows = [...menu.querySelectorAll<HTMLElement>(".hub-menu-item[data-workspace-id]")];
    // Every checkout but the current one; running before stopped in a group.
    expect(rows.map(row => row.dataset.workspaceId)).toEqual(["atlas", "atlas-ext", "notes"]);
    const row = (id: string) => menu.querySelector<HTMLElement>(`.hub-menu-item[data-workspace-id="${id}"]`)!;
    expect(row("atlas").getAttribute("role")).toBe("option");
    expect(row("atlas").querySelector(".switcher-row-line1")!.textContent).toBe("atlas");
    expect(row("atlas").querySelector(".switcher-row-line2")!.textContent).toBe("main");
    expect(row("atlas-ext").querySelector(".switcher-row-line1")!.textContent).toBe("agent/outside");
    expect(row("atlas-ext").querySelector(".switcher-row-line2")!.textContent).toBe("Stopped");
    expect(row("atlas-ext").getAttribute("aria-label")).toBe("agent/outside, Stopped. Start and go to checkout");
    expect(row("notes").querySelector(".switcher-row-line1")!.textContent).toBe("Notes");
    // Provenance stays on the dashboard.
    expect(menu.querySelector(".hub-menu-provenance")).toBeNull();

    // A re-render keeps the groups and their rows as the nodes on screen.
    const group = groups[0]!;
    const atlasRow = row("atlas");
    const toggle = document.querySelector<HTMLElement>("#hub-toggle")!;
    toggle.dispatchEvent(new window.Event("click", { bubbles: true }));
    toggle.dispatchEvent(new window.Event("click", { bubbles: true }));
    for (let attempt = 0; attempt < 20; attempt += 1) await Bun.sleep(1);
    expect(menu.querySelector("#switcher-checkouts > .switcher-repo-group")).toBe(group);
    expect(row("atlas")).toBe(atlasRow);
  });

  test("a missing docs folder is labelled a folder in the picker, a missing worktree a checkout", async () => {
    const { document, window } = await mount("/s/notes/", [
      { id: "notes", displayName: "Notes", path: "/src/notes", running: true },
      { id: "docs", displayName: "Docs", path: "/src/docs", running: false, availability: "missing" },
      { id: "atlas", displayName: "atlas", path: "/src/atlas", running: false, repositoryId: "repo-1", branch: "main", createWorktree: true },
      { id: "atlas-gone", displayName: "gone", path: "/src/atlas.worktrees/gone", running: false, repositoryId: "repo-1", parentId: "atlas", branch: "gone", ownership: "uatu", availability: "missing" },
    ]);
    document.querySelector<HTMLElement>("#hub-toggle")!.dispatchEvent(new window.Event("click", { bubbles: true }));
    const menu = document.querySelector<HTMLElement>("#hub-menu")!;
    const row = (id: string) => menu.querySelector<HTMLElement>(`.hub-menu-item[data-workspace-id="${id}"]`)!;
    expect(row("docs").getAttribute("aria-disabled")).toBe("true");
    expect(row("docs").querySelector(".hub-menu-state.is-stopped")!.textContent).toBe("Missing folder");
    expect(row("docs").title).toBe("Folder missing. Restore it externally, then reopen the switcher to refresh.");
    expect(row("atlas-gone").getAttribute("aria-disabled")).toBe("true");
    expect(row("atlas-gone").querySelector(".hub-menu-state.is-stopped")!.textContent).toBe("Missing checkout");
    expect(row("atlas-gone").title).toBe("Checkout missing. Restore it externally, then reopen the switcher to refresh.");
    // Not actionable: no link for a middle click or a link menu to open.
    expect(row("docs").hasAttribute("href")).toBe(false);
    expect(row("atlas-gone").hasAttribute("href")).toBe(false);
  });

  test("a search over the rows matches names, branches and states", async () => {
    const { document, window } = await mount("/s/atlas/", [
      { id: "atlas", displayName: "atlas", path: "/src/atlas", running: true, repositoryId: "repo-1", branch: "main", createWorktree: true },
      { id: "atlas-trst", displayName: "Trst", path: "/src/atlas.worktrees/trst", running: true, repositoryId: "repo-1", parentId: "atlas", branch: "fix/pane-heights", ownership: "uatu", sourceRef: "main" },
      { id: "beacon", displayName: "beacon", path: "/src/beacon", running: false, repositoryId: "repo-2", branch: "main", createWorktree: true },
      { id: "b2", displayName: "Probe", path: "/src/b2", running: false, repositoryId: "repo-2", parentId: "beacon", branch: "probe" },
    ]);
    document.querySelector<HTMLElement>("#hub-toggle")!.dispatchEvent(new window.Event("click", { bubbles: true }));
    const menu = document.querySelector<HTMLElement>("#hub-menu")!;
    const search = menu.querySelector<HTMLInputElement>("#switcher-search")!;
    const ids = () => [...menu.querySelectorAll<HTMLElement>(".hub-menu-item[data-workspace-id]")].map(row => row.dataset.workspaceId);
    const headings = () => [...menu.querySelectorAll(".switcher-repo-heading")].map(heading => heading.textContent);
    expect(ids()).toEqual(["atlas-trst", "beacon", "b2"]);
    expect(headings()).toEqual(["atlas", "beacon"]);
    search.value = "pane";
    search.dispatchEvent(new window.Event("input", { bubbles: true }));
    expect(ids()).toEqual(["atlas-trst"]);
    // A group with no match folds away; the match keeps its heading.
    expect(headings()).toEqual(["atlas"]);
    // A repository's name lists its rows, the ones that don't say it too.
    search.value = "beacon";
    search.dispatchEvent(new window.Event("input", { bubbles: true }));
    expect(ids()).toEqual(["beacon", "b2"]);
    expect(headings()).toEqual(["beacon"]);
    // While searching, the status card folds away.
    expect(menu.hasAttribute("data-searching")).toBe(true);
    search.value = "stopped";
    search.dispatchEvent(new window.Event("input", { bubbles: true }));
    expect(ids()).toEqual(["beacon", "b2"]);
    // Arrow keys make a row active for the combobox; Escape closes.
    search.dispatchEvent(Object.assign(new window.Event("keydown", { bubbles: true }), { key: "ArrowDown" }));
    expect(search.getAttribute("aria-activedescendant")).toBe("switcher-checkout-beacon");
    expect(menu.querySelector("#switcher-checkout-beacon")!.getAttribute("aria-selected")).toBe("true");
    document.dispatchEvent(Object.assign(new window.Event("keydown", { bubbles: true }), { key: "Escape" }));
    expect(menu.hidden).toBe(true);
  });
});

describe("the Checkouts rows in the switcher", () => {
  const savedGlobals = new Map<string, unknown>();
  const setGlobal = (key: string, value: unknown) => {
    if (!savedGlobals.has(key)) savedGlobals.set(key, Reflect.get(globalThis, key));
    Reflect.set(globalThis, key, value);
  };

  afterEach(() => {
    disposeLiveChannel();
    installLiveChannelForTests(null);
    installHubNavigationForTests(null);
    installStopReconcileForTests(null);
    resetCurrentSessionRunningForTests();
    for (const [key, value] of savedGlobals) Reflect.set(globalThis, key, value);
    savedGlobals.clear();
    resetAppBasePathForTests();
  });

  // A hub page on `/s/uatu/` whose list holds the current workspace, a
  // running sibling that shares its display name, and a stopped one.
  async function mountSwitcher(currentRunning: boolean) {
    const html = await Bun.file(`${import.meta.dir}/../index.html`).text();
    const { document, window } = parseHTML(html);
    const meta = document.createElement("meta");
    meta.setAttribute("name", "uatu-base-path");
    meta.setAttribute("content", "/s/uatu/");
    document.head.appendChild(meta);
    setGlobal("document", document);
    setGlobal("window", window);
    setGlobal("Node", (window as unknown as Record<string, unknown>).Node);
    resetAppBasePathForTests();

    const starts: string[] = [];
    const workspaces = [
      { id: "uatu", displayName: "Uatu", path: "/src/uatu", running: currentRunning },
      { id: "twin", displayName: "Uatu", path: "/src/twin", running: true },
      { id: "cold", displayName: "Cold", path: "/src/cold", running: false },
    ];
    let stateReads = 0;
    setGlobal("fetch", async (url: string, init?: { method?: string }) => {
      if (url === "/api/hub/state") {
        stateReads += 1;
        return Response.json({ workspaces });
      }
      const start = /^\/api\/hub\/sessions\/([^/]+)\/start$/.exec(url);
      if (start && init?.method === "POST") {
        starts.push(decodeURIComponent(start[1]!));
        return Response.json({ ok: true });
      }
      return Response.json({ error: "unexpected" }, { status: 404 });
    });
    installLiveChannelForTests({
      onActivity() { return () => {}; },
      onStreamOpened() { return () => {}; },
      // A start of the current workspace waits for the channel to confirm
      // live; the wait subscribes here and is released on teardown.
      onStatus() { return () => {}; },
      dispose() {},
    } as unknown as LiveChannel);
    const navigations: string[] = [];
    installHubNavigationForTests(href => navigations.push(href));

    initHubNav();
    const control = document.querySelector<HTMLElement>("#hub-control")!;
    const toggle = document.querySelector<HTMLButtonElement>("#hub-toggle")!;
    const menu = document.querySelector<HTMLElement>("#hub-menu")!;
    for (let attempt = 0; attempt < 100 && control.hidden; attempt += 1) await Bun.sleep(1);
    expect(control.hidden).toBe(false);
    // linkedom's focus() does not move activeElement; count the calls.
    let toggleFocused = 0;
    toggle.focus = () => { toggleFocused += 1; };

    const list = document.querySelector<HTMLElement>("#switcher-checkouts")!;
    const open = () => {
      toggle.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(menu.hidden).toBe(false);
    };
    const entry = (id: string) => menu.querySelector<HTMLAnchorElement>(`.hub-menu-item[data-workspace-id="${id}"]`)!;
    // A click as the browser dispatches one: cancelable, with the gesture's
    // button and modifiers. Whether the anchor's navigation then happens is
    // what `defaultPrevented` reports.
    const click = (target: HTMLElement, init: { button?: number; metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean } = {}) => {
      const event = Object.assign(new window.Event("click", { bubbles: true, cancelable: true }), { button: 0, ...init });
      target.dispatchEvent(event);
      return event;
    };
    return { document, window, toggle, menu, list, open, entry, click, starts, navigations, workspaces, stateReads: () => stateReads, toggleFocused: () => toggleFocused };
  }

  test("the refresh an opening starts keeps every unchanged entry as the node already on screen", async () => {
    const page = await mountSwitcher(true);
    const readsBefore = page.stateReads();
    page.open();
    const shown = [...page.list.children];
    const twin = page.entry("twin");
    const cold = page.entry("cold");
    // The opening's background read answers with the same list: nothing a
    // pointer, a keyboard focus or an in-flight click is on may be replaced.
    for (let attempt = 0; attempt < 100 && page.stateReads() === readsBefore; attempt += 1) await Bun.sleep(1);
    await Bun.sleep(5);
    expect(page.stateReads()).toBe(readsBefore + 1);
    // Identity, compared as booleans: a linkedom node diff never finishes printing.
    expect(page.list.children.length).toBe(shown.length);
    expect([...page.list.children].every((node, index) => node === shown[index])).toBe(true);

    // A changed workspace re-renders only its own entry.
    page.workspaces[1] = { ...page.workspaces[1]!, path: "/src/twin-moved" };
    page.toggle.dispatchEvent(new page.window.Event("click", { bubbles: true }));
    expect(page.menu.hidden).toBe(true);
    page.open();
    for (let attempt = 0; attempt < 100 && !page.entry("twin").textContent?.includes("twin-moved"); attempt += 1) await Bun.sleep(1);
    expect(page.entry("twin").textContent).toContain("/src/twin-moved");
    expect(page.entry("twin") === twin).toBe(false);
    expect(page.entry("cold") === cold).toBe(true);
    expect(page.list.children.length).toBe(shown.length);
  });

  // Reopens the menu so its opening's refresh reads `page.workspaces` again,
  // and resolves once the menu shows what `rendered` waits for.
  async function refresh(page: Awaited<ReturnType<typeof mountSwitcher>>, rendered: () => boolean) {
    page.toggle.dispatchEvent(new page.window.Event("click", { bubbles: true }));
    expect(page.menu.hidden).toBe(true);
    page.open();
    for (let attempt = 0; attempt < 100 && !rendered(); attempt += 1) await Bun.sleep(1);
    expect(rendered()).toBe(true);
  }
  const rowOrder = (menu: HTMLElement) =>
    [...menu.querySelectorAll(".hub-menu-item[data-workspace-id]")].map(node => node.getAttribute("data-workspace-id"));

  test("a workspace inserted above the row being pressed leaves that row the same node", async () => {
    const page = await mountSwitcher(true);
    page.open();
    const twin = page.entry("twin");
    const cold = page.entry("cold");
    page.workspaces.splice(1, 0, { id: "alpha", displayName: "Alpha", path: "/src/alpha", running: true });
    await refresh(page, () => page.entry("alpha") !== null);
    expect(rowOrder(page.menu)).toEqual(["alpha", "twin", "cold"]);
    // Identity, compared as booleans: a linkedom node diff never finishes printing.
    expect(page.entry("twin") === twin).toBe(true);
    expect(page.entry("cold") === cold).toBe(true);
  });

  test("a workspace removed above the row being pressed leaves that row the same node", async () => {
    const page = await mountSwitcher(true);
    page.workspaces.splice(1, 0, { id: "alpha", displayName: "Alpha", path: "/src/alpha", running: true });
    page.open();
    for (let attempt = 0; attempt < 100 && page.entry("alpha") === null; attempt += 1) await Bun.sleep(1);
    const twin = page.entry("twin");
    const cold = page.entry("cold");
    page.workspaces.splice(1, 1);
    await refresh(page, () => page.entry("alpha") === null);
    expect(rowOrder(page.menu)).toEqual(["twin", "cold"]);
    expect(page.entry("twin") === twin).toBe(true);
    expect(page.entry("cold") === cold).toBe(true);
  });

  test("a reordered list keeps every unchanged entry's node and ends in the new order", async () => {
    const page = await mountSwitcher(true);
    page.open();
    const twin = page.entry("twin");
    const cold = page.entry("cold");
    const dashboard = page.menu.querySelector('a[href="/"]');
    // Cold starts running and moves up among the running rows, above twin.
    page.workspaces[2] = { ...page.workspaces[2]!, running: true };
    await refresh(page, () => !page.entry("cold").textContent?.includes("Stopped"));
    expect(rowOrder(page.menu)).toEqual(["cold", "twin"]);
    expect(page.entry("cold") === cold).toBe(false);
    expect(page.entry("twin") === twin).toBe(true);
    expect(page.menu.querySelector('a[href="/"]') === dashboard).toBe(true);
  });

  test("a changed entry is replaced and stays the combobox's active row", async () => {
    const page = await mountSwitcher(true);
    page.open();
    const twin = page.entry("twin");
    const search = page.menu.querySelector<HTMLInputElement>("#switcher-search")!;
    search.dispatchEvent(Object.assign(new page.window.Event("keydown", { bubbles: true }), { key: "ArrowDown" }));
    expect(search.getAttribute("aria-activedescendant")).toBe(twin.id);
    page.workspaces[1] = { ...page.workspaces[1]!, path: "/src/twin-moved" };
    await refresh(page, () => page.entry("twin").textContent?.includes("twin-moved") === true);
    expect(page.entry("twin") === twin).toBe(false);
    // Reopening starts afresh; the arrow picks the same row by identity.
    search.dispatchEvent(Object.assign(new page.window.Event("keydown", { bubbles: true }), { key: "ArrowDown" }));
    expect(page.entry("twin").getAttribute("aria-selected")).toBe("true");
  });

  test("the current workspace is the status card, not a row; a same-named sibling is a link of its own", async () => {
    const page = await mountSwitcher(true);
    page.open();
    expect(page.entry("uatu")).toBeNull();
    expect(page.menu.querySelector("#switcher-status")!.textContent).toContain("Uatu");
    expect(page.menu.querySelector("[data-switcher-start]")).toBeNull();

    // A sibling with the same display name is matched by id, not name: its
    // link navigates as any other running workspace's does, and the path
    // tells them apart.
    const twin = page.entry("twin");
    expect(twin.getAttribute("href")).toBe("/s/twin/");
    expect(twin.textContent).toContain("/src/twin");
    expect(page.click(twin).defaultPrevented).toBe(false);
    // Open-elsewhere gestures are the anchor's to handle.
    expect(page.click(twin, { metaKey: true }).defaultPrevented).toBe(false);
    expect(page.navigations).toEqual([]);

    // Escape closes and gives focus back to the chip.
    page.document.dispatchEvent(Object.assign(new page.window.Event("keydown", { bubbles: true }), { key: "Escape" }));
    expect(page.menu.hidden).toBe(true);
    expect(page.toggleFocused()).toBe(1);
  });

  test("the current stopped workspace starts from the status card and never navigates; a stopped sibling starts and goes", async () => {
    const page = await mountSwitcher(false);
    page.open();
    expect(page.menu.querySelector("#switcher-status")!.textContent).toContain("Stopped");
    page.click(page.menu.querySelector<HTMLElement>("[data-switcher-start]")!);
    for (let attempt = 0; attempt < 50 && page.starts.length === 0; attempt += 1) await Bun.sleep(1);
    expect(page.starts).toEqual(["uatu"]);
    expect(page.navigations).toEqual([]);

    const cold = page.entry("cold");
    // A modified click keeps the link's open-elsewhere behaviour and starts
    // nothing here.
    for (const modifier of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { button: 1 }]) {
      expect(page.click(cold, modifier).defaultPrevented).toBe(false);
    }
    expect(page.starts).toEqual(["uatu"]);
    expect(page.click(cold).defaultPrevented).toBe(true);
    for (let attempt = 0; attempt < 50 && page.navigations.length === 0; attempt += 1) await Bun.sleep(1);
    expect(page.starts).toEqual(["uatu", "cold"]);
    expect(page.navigations).toEqual(["/s/cold/"]);
  });
});

describe("+ New when main checkouts share a display name", () => {
  const savedGlobals = new Map<string, unknown>();
  const setGlobal = (key: string, value: unknown) => {
    if (!savedGlobals.has(key)) savedGlobals.set(key, Reflect.get(globalThis, key));
    Reflect.set(globalThis, key, value);
  };

  afterEach(() => {
    disposeLiveChannel();
    installLiveChannelForTests(null);
    for (const [key, value] of savedGlobals) Reflect.set(globalThis, key, value);
    savedGlobals.clear();
    resetAppBasePathForTests();
  });

  // Two registered repositories whose main checkouts are both named "docs":
  // legal, and their fork controls both read "Add worktree to docs".
  async function mountTwins() {
    const html = await Bun.file(`${import.meta.dir}/../index.html`).text();
    const { document, window } = parseHTML(html);
    const meta = document.createElement("meta");
    meta.setAttribute("name", "uatu-base-path");
    meta.setAttribute("content", "/s/docs-a/");
    document.head.appendChild(meta);
    setGlobal("document", document);
    setGlobal("window", window);
    setGlobal("Node", (window as unknown as Record<string, unknown>).Node);
    resetAppBasePathForTests();
    const workspaces = [
      { id: "docs-a", displayName: "docs", path: "/src/a/docs", running: true, repositoryId: "repo-a", branch: "main", createWorktree: true },
      { id: "docs-b", displayName: "docs", path: "/src/b/docs", running: true, repositoryId: "repo-b", branch: "main", createWorktree: true },
    ];
    setGlobal("fetch", async (url: string) => {
      if (url !== "/api/hub/state") return Response.json({ error: "unexpected" }, { status: 404 });
      return Response.json({ worktreeApi: "/api/hub/worktrees", workspaces });
    });
    installLiveChannelForTests({
      onActivity() { return () => {}; },
      onStreamOpened() { return () => {}; },
      subscribe() { return { close() {} }; },
      dispose() {},
    } as unknown as LiveChannel);

    initHubNav();
    const control = document.querySelector<HTMLElement>("#hub-control")!;
    const toggle = document.querySelector<HTMLButtonElement>("#hub-toggle")!;
    const menu = document.querySelector<HTMLElement>("#hub-menu")!;
    for (let attempt = 0; attempt < 200 && control.hidden; attempt += 1) await Bun.sleep(1);
    expect(control.hidden).toBe(false);
    const open = () => {
      toggle.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(menu.hidden).toBe(false);
    };
    // Reopens the menu so its opening's refresh reads `workspaces` again, and
    // resolves once the menu shows what `rendered` waits for.
    const refresh = async (rendered: () => boolean) => {
      toggle.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(menu.hidden).toBe(true);
      open();
      for (let attempt = 0; attempt < 100 && !rendered(); attempt += 1) await Bun.sleep(1);
      expect(rendered()).toBe(true);
    };
    const fork = () => menu.querySelector<HTMLButtonElement>("#switcher-new-slot [data-fork-for]");
    return { document, menu, open, refresh, fork, workspaces };
  }

  test("+ New belongs to the current repository only, apart from any row's identity", async () => {
    const page = await mountTwins();
    page.open();
    const forks = page.menu.querySelectorAll("[data-fork-for]");
    expect(forks).toHaveLength(1);
    expect(page.fork()!.getAttribute("aria-label")).toBe("New worktree in docs");
    expect(page.fork()!.textContent).toContain("New");
    expect(page.fork()!.dataset.forkFor).toBe("docs-a");
    // The control never takes a row's identity: the row is the workspace.
    expect(page.fork()!.hasAttribute("data-workspace-id")).toBe(false);
  });

  test("a refresh that changes another repository keeps + New's node", async () => {
    const page = await mountTwins();
    page.open();
    const fork = page.fork();
    page.workspaces[1] = { ...page.workspaces[1]!, path: "/src/b/docs-moved" };
    await page.refresh(() => page.menu.querySelector('[data-workspace-id="docs-b"]')?.textContent?.includes("docs-moved") === true);
    // Identity, compared as booleans: a linkedom node diff never finishes printing.
    expect(page.fork() === fork).toBe(true);
  });
});
