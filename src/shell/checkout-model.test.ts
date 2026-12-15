import { describe, expect, test } from "bun:test";

import {
  applyWorkspaceActivity,
  checkoutBranchLabel,
  checkoutDetail,
  checkoutDetailShown,
  checkoutName,
  checkoutRepositoryKey,
  checkoutRow,
  checkoutStateWord,
  chipBranchLabel,
  currentSessionRunning,
  foldNewerActivity,
  groupCheckouts,
  layoutCheckouts,
  orderCheckouts,
  repositoryPullRequests,
  repositoryTitle,
  switcherBadge,
} from "./checkout-model";
import { worktreeRowActions } from "./worktree-dialog";

function summary(id: string, running: boolean, displayName = id, path = "/src/" + id) {
  return { id, displayName, path, running };
}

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
    expect(checkoutDetail(rows, childA)).toBeNull();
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
      .toEqual({ pullRequest: null, name: "fix/pane-heights", facts: [], spokenFacts: [], state: { text: "Awaiting you", tone: "awaiting" }, mark: "live" });
    expect(checkoutRow(all, child, new Map())).toMatchObject({ name: "fix/pane-heights", facts: [], state: null });
  });

  test("a main checkout: the repository, then its branch; stopped is hollow", () => {
    expect(checkoutRow(all, docs, new Map()))
      .toEqual({ pullRequest: null, name: "octo-docs", facts: ["main"], spokenFacts: ["main"], state: { text: "Stopped", tone: "stopped" }, mark: "hollow" });
  });

  test("a worktree whose branch has a pull request: the pull request on line 1, the branch on line 2", () => {
    expect(checkoutRow(all, child, awaiting, { pullRequest: { number: 636, title: "fix(sidebar): restore pane heights" } }))
      .toMatchObject({ pullRequest: { number: 636, title: "fix(sidebar): restore pane heights" }, name: "fix/pane-heights", facts: ["fix/pane-heights"] });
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
    // Kept, empty and first, where it carries the repository's pull requests.
    expect(view(groupCheckouts([main, docs, docsChild], new Map(), "uatu", { keepCurrent: true }))).toEqual({ headings: true, groups: [["uatu"], ["docs-site", "docs-y", "docs"]] });
    expect(view(groupCheckouts([plain, docs], new Map(), "notes", { keepCurrent: true }))).toEqual({ headings: false, groups: [["docs-site", "docs"]] });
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
    expect(groups.map(group => [group.name, group.detail, group.shortDetail])).toEqual([["docs", "/home/a/docs", "…/docs"], ["docs", "docs-b", "docs-b"]]);
    expect(groupCheckouts([main, docsA, child], new Map(), "uatu").groups.map(group => group.detail)).toEqual([null, null]);
  });

  test("plain folders never count as a repository: one repository and a plain folder have no headings, nor do plain folders alone", () => {
    expect(view(groupCheckouts([main, child, plain], new Map(), "uatu"))).toEqual({ headings: false, groups: [["uatu", "uatu-x"], ["Other folders", "notes"]] });
    expect(groupCheckouts([main, plain], new Map(), "notes").headings).toBe(false);
    expect(view(groupCheckouts([plain, summary("other", true, "Other")], new Map(), "notes"))).toEqual({ headings: false, groups: [["Other folders", "other"]] });
  });
});

describe("layoutCheckouts", () => {
  const main = { ...summary("uatu", true, "uatu"), repositoryId: "r", createWorktree: true, branch: "main" };
  const child = { ...summary("uatu-x", false, "x"), repositoryId: "r", parentId: "uatu", branch: "fix/pane-heights" };
  const busy = { ...summary("uatu-y", true, "y"), repositoryId: "r", parentId: "uatu", branch: "feat/search" };
  const plain = summary("notes", true, "Notes");
  const missing = { ...summary("gone", false, "Gone"), availability: "missing" as const };

  test("without headings, one list by who needs you across the repository and plain folders; each row knows its repository", () => {
    // The plain folder awaits you, so it comes before the repository's
    // working and stopped worktrees; the missing folder is last.
    const activity = new Map([
      ["notes", { running: true, working: false, awaiting: true, finished: false }],
      ["uatu-y", { running: true, working: true, awaiting: false, finished: false }],
    ]);
    const layout = layoutCheckouts([main, child, busy, plain, missing], activity, "uatu");
    expect(layout.headings).toBe(false);
    if (layout.headings) return;
    expect(layout.rows.map(row => [row.workspace.id, row.repository])).toEqual([
      ["notes", null],
      ["uatu-y", "uatu"],
      ["uatu-x", "uatu"],
      ["gone", null],
    ]);
  });

  test("with headings, the groups are groupCheckouts'", () => {
    const docs = { ...summary("docs", true, "docs"), repositoryId: "d", createWorktree: true, branch: "main" };
    const layout = layoutCheckouts([main, child, docs], new Map(), "uatu");
    expect(layout).toEqual(groupCheckouts([main, child, docs], new Map(), "uatu") as typeof layout);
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

describe("checkout labels", () => {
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
    expect(checkoutDetail(duplicates, duplicates[0]!)).toBe("/home/a/api");
    expect(checkoutDetail(duplicates, duplicates[1]!)).toBe("/home/b/api");
    expect(checkoutDetail(duplicates, duplicates[2]!)).toBeNull();
  });

  test("line 2 shows the shortest path tail that tells duplicates apart; the accessible name and search keep the whole path", () => {
    const duplicates = [
      summary("api", true, "API", "/home/me/work/api"),
      summary("api-2", false, "API", "/home/me/play/api"),
      summary("docs", false, "Docs", "/home/me/docs"),
    ];
    expect(checkoutDetailShown(duplicates, duplicates[0]!)).toBe("…/work/api");
    expect(checkoutDetailShown(duplicates, duplicates[1]!)).toBe("…/play/api");
    expect(checkoutDetailShown(duplicates, duplicates[2]!)).toBeNull();
    expect(checkoutRow(duplicates, duplicates[1]!, new Map())).toMatchObject({ facts: ["…/play/api"], spokenFacts: ["/home/me/play/api"] });
  });

  test("the repository groups and the row actions share one checkout rule: a standalone registration with a readable HEAD is both grouped and removable", () => {
    for (const head of [{ branch: "main" }, { detached: true }]) {
      const standalone: { id: string; displayName: string; path: string; running: boolean; parentId?: string; branch?: string; detached?: boolean } = { ...summary("linked", false), ...head };
      expect(checkoutRepositoryKey([standalone], standalone)).toBe("linked");
      expect(worktreeRowActions(standalone, [standalone], "linked").forget?.view).toBe("forget");
    }
    const folder: { id: string; displayName: string; path: string; running: boolean; parentId?: string } = summary("notes", false);
    expect(checkoutRepositoryKey([folder], folder)).toBeNull();
    expect(worktreeRowActions(folder, [folder], "notes").forget).toBeUndefined();
  });

  test("a duplicate without a path falls back to the stable id", () => {
    const duplicates = [
      summary("api", true, "API", ""),
      summary("api-2", false, "API", ""),
    ];
    expect(checkoutDetail(duplicates, duplicates[1]!)).toBe("api-2");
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
    expect(checkoutStateWord(summary("two", true), activity, [])).toEqual({ text: "Working", tone: "working" });
    expect(checkoutStateWord(summary("three", true), activity, [])).toEqual({ text: "Awaiting you", tone: "awaiting" });
    expect(checkoutStateWord(summary("four", true), activity, [])).toEqual({ text: "Awaiting you", tone: "awaiting" });
    expect(switcherBadge(list, activity, "uatu")).toEqual({ kind: "awaiting", count: 2 });
    activity.delete("three");
    activity.delete("four");
    expect(switcherBadge(list, activity, "uatu")).toEqual({ kind: "working", count: 1 });
    // Beside a genuinely finished workspace, the busy one is not counted as a
    // second finish.
    activity.set("three", facts(true, false, false, true));
    expect(switcherBadge(list, activity, "uatu")).toEqual({ kind: "finished", count: 1 });
  });

  // A newer list that says a workspace stopped outranks the stream's older
  // running report (refreshHubState keeps only reports newer than the
  // answer). The row then says Stopped, and the badge reads the same state.
  test("the badge and the rows agree: a workspace the list says stopped or unavailable never counts, whatever older activity says", () => {
    const activity = new Map([
      ["two", facts(true, false, true)],
      ["three", facts(true, true, false)],
      ["four", facts(true, false, false, true)],
    ]);
    const list = [summary("uatu", true), summary("two", false), summary("three", false), summary("four", false)];
    for (const workspace of list.slice(1)) expect(checkoutStateWord(workspace, activity, list)).toEqual({ text: "Stopped", tone: "stopped" });
    expect(switcherBadge(list, activity, "uatu")).toBeNull();
    const missing = [summary("uatu", true), { ...summary("two", true), availability: "missing" as const }];
    expect(checkoutStateWord(missing[1]!, activity, missing)?.text).toBe("Missing folder");
    expect(switcherBadge(missing, activity, "uatu")).toBeNull();
  });

  test("Checkouts rows name stopped, awaiting, working, and finished; idle running entries stay quiet", () => {
    const activity = new Map([["a", facts(true, true, true)], ["b", facts(true, true, false)], ["c", facts(true)], ["e", facts(true, false, false, true)]]);
    expect(checkoutStateWord(summary("a", true), activity, [])).toEqual({ text: "Awaiting you", tone: "awaiting" });
    expect(checkoutStateWord(summary("b", true), activity, [])).toEqual({ text: "Working", tone: "working" });
    expect(checkoutStateWord(summary("c", true), activity, [])).toBeNull();
    expect(checkoutStateWord(summary("d", true), activity, [])).toBeNull();
    expect(checkoutStateWord(summary("e", true), activity, [])).toEqual({ text: "Finished", tone: "finished" });
    expect(checkoutStateWord(summary("a", false), activity, [])).toEqual({ text: "Stopped", tone: "stopped" });
    expect(checkoutStateWord(summary("e", false), activity, [])).toEqual({ text: "Stopped", tone: "stopped" });
  });

  test("an activity update folds its running fact into the hub list without touching other entries", () => {
    const list = [summary("uatu", true), summary("two", false)];
    const updated = applyWorkspaceActivity(list, "two", facts(true, true, false));
    expect(updated.map(workspace => workspace.running)).toEqual([true, true]);
    expect(updated[0]).toBe(list[0]);
    expect(applyWorkspaceActivity(list, "unknown", facts(true))).toEqual(list);
  });

  test("a list answer asked before a report keeps that newer report, for every row; older reports yield to it", () => {
    // The list request went out after report 3; "beta" started at report 5,
    // "gamma" stopped at report 2, before it.
    const answer = [summary("current", true), summary("beta", false), summary("gamma", true)];
    const activity = new Map([["beta", facts(true)], ["gamma", facts(false)]]);
    const reportedAt = new Map([["beta", 5], ["gamma", 2]]);
    const folded = foldNewerActivity(answer, activity, reportedAt, 3, "current");
    expect(folded.map(workspace => [workspace.id, workspace.running])).toEqual([["current", true], ["beta", true], ["gamma", true]]);
    // So the started checkout no longer offers Remove from Uatu.
    expect(folded.find(workspace => workspace.id === "beta")!.running).toBe(true);
  });

  test("the current workspace keeps the stream's word that its child is gone, however old; a running report only when newer", () => {
    const answer = [summary("current", true)];
    expect(foldNewerActivity(answer, new Map([["current", facts(false)]]), new Map([["current", 1]]), 3, "current")[0]!.running).toBe(false);
    const stopped = [summary("current", false)];
    expect(foldNewerActivity(stopped, new Map([["current", facts(true)]]), new Map([["current", 1]]), 3, "current")[0]!.running).toBe(false);
    expect(foldNewerActivity(stopped, new Map([["current", facts(true)]]), new Map([["current", 4]]), 3, "current")[0]!.running).toBe(true);
  });
});

describe("repository identity", () => {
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
});

describe("repositoryPullRequests", () => {
  const main = { ...summary("atlas", true, "atlas"), repositoryId: "a", createWorktree: true, branch: "main" };
  const tile = { ...summary("tile", true, "tile"), repositoryId: "a", parentId: "atlas", branch: "feat/tile-cache" };
  const later = { ...summary("later", true, "later"), repositoryId: "a", parentId: "atlas", branch: "zz/later" };
  const missing = { ...summary("gone", true, "gone"), repositoryId: "a", parentId: "atlas", branch: "gone", availability: "missing" as const };
  const uatu = { ...summary("uatu", true, "uatu"), repositoryId: "u", createWorktree: true, branch: "main" };

  test("read through the main checkout while it runs, from any workspace of the Hub", () => {
    expect(repositoryPullRequests([uatu, main, tile], new Map(), "atlas", "uatu")).toEqual({
      key: "atlas", name: "atlas", current: false, source: { id: "atlas", name: "atlas" }, start: null,
    });
    expect(repositoryPullRequests([uatu, main, tile], new Map(), "atlas", "tile").current).toBe(true);
  });

  test("with the main checkout stopped, the first running checkout in the Checkouts order; never an unavailable one", () => {
    const stopped = { ...main, running: false };
    expect(repositoryPullRequests([stopped, later, tile, missing], new Map(), "atlas", null).source).toEqual({ id: "tile", name: "feat/tile-cache" });
    expect(repositoryPullRequests([stopped, { ...missing, running: true }], new Map(), "atlas", null).source).toBeNull();
  });

  test("none running: Start offers the main checkout, else the first available checkout, with how its start stands", () => {
    const stopped = { ...main, running: false };
    const tileStopped = { ...tile, running: false };
    expect(repositoryPullRequests([stopped, tileStopped], new Map(), "atlas", "uatu", id => id === "atlas" ? "starting" : null).start)
      .toEqual({ id: "atlas", name: "atlas", state: "starting" });
    expect(repositoryPullRequests([tileStopped, missing], new Map(), "atlas", "uatu").start).toEqual({ id: "tile", name: "feat/tile-cache", state: null });
    expect(repositoryPullRequests([missing], new Map(), "atlas", "uatu")).toMatchObject({ source: null, start: null });
  });
});
