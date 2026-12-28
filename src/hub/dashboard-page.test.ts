import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { createDashboard, type DashboardHubState, type DashboardPage, type DashboardWorkspace } from "./dashboard-page";
import { retryWorktreeRefresh, workspaceIsCheckout, worktreeRowActions } from "../shell/worktree-dialog";

type RowSpec = Parameters<DashboardPage["row"]>[0];

// Runs the dashboard against a fetched workspace list in a linkedom page,
// with the page script's shared helpers stood in by small fakes. Rows render
// as `.row` nodes carrying their title (a link when the row has one), detail,
// and labelled action buttons; `overrides` replaces any collaborator a test
// needs to observe (api calls, dialog opens, ...). `workspaceLabel` and
// `workspacePolicyOwner` follow the page script's rules.
function dashboardHarness(entries: unknown[], overrides: Partial<DashboardPage> = {}) {
  const { document, window } = parseHTML('<html><body><div id="hub-version"></div><div id="sessions"></div><div id="workspaces"></div></body></html>');
  let published: DashboardWorkspace[] = [];
  const el = (tag: string, className?: string | null, text?: string) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const row = (spec: RowSpec) => {
    const node = el("div", "row");
    const main = el("div", "row-main");
    const title = el("div", "row-title");
    if (spec.href) { const link = el("a", null, spec.title); link.setAttribute("href", spec.href); title.append(link); }
    else title.append(el("strong", null, spec.title));
    main.append(title, el("div", "row-detail", spec.detail));
    const actions = el("div", "row-actions");
    for (const action of spec.buttons ?? []) {
      const button = el("button", action.className, action.label) as HTMLButtonElement;
      if (action.ariaLabel) button.setAttribute("aria-label", action.ariaLabel);
      button.onclick = () => action.onClick(button);
      actions.append(button);
    }
    node.append(main, actions);
    return node;
  };
  const page: DashboardPage = {
    window: window as unknown as DashboardPage["window"],
    document: document as unknown as Document,
    readHubState: async () => ({ worktreeApi: "/api/hub/worktrees", workspaces: entries as DashboardWorkspace[] }),
    loadDashboardCredentials: async () => {},
    setWorkspaces: workspaces => { published = workspaces; },
    isBusy: () => false,
    resetBusy: () => {},
    el: el as DashboardPage["el"], row,
    hubDialog: async () => null,
    askConfirm: async () => true,
    stopConsequences: () => [],
    copyPathAction: () => [],
    hasCredentialAssignments: assignments => Boolean(assignments?.authentication?.length || assignments?.signing?.length),
    assignCredentialsUrl: w => "/settings?assign=" + w.id,
    focusAnchor: node => node,
    restoreFocus: () => {},
    focusStart: () => false,
    announce: () => {},
    renderInto: (container, rows) => container.replaceChildren(...rows),
    withBusy: async (_button, _label, action) => action(),
    api: async () => {},
    actionErrorFor: () => el("p"),
    setLocalError: () => {},
    sessionUrl: id => "/s/" + id + "/",
    openSession: () => {},
    startRegisteredWorkspace: async () => {},
    workspaceLabel: w => (w.parentId && w.branch) || w.displayName || w.id,
    workspacePolicyOwner: w => published.find(entry => entry.id === (w.parentId || w.id)) || w,
    renderDashboardGroups: Object.assign(() => {}, { reveal: () => {} }),
    worktreeRowActions: worktreeRowActions as DashboardPage["worktreeRowActions"],
    workspaceIsCheckout: workspaceIsCheckout as DashboardPage["workspaceIsCheckout"],
    retryWorktreeRefresh: retryWorktreeRefresh as DashboardPage["retryWorktreeRefresh"],
    worktreeProvenanceLabel: () => "",
    worktreeForkIcon: "",
    openWorktreeDialog: () => {},
    openWorktreeFork: () => {},
    ...overrides,
  };
  const { refresh } = createDashboard(page);
  return { document: document as unknown as Document, window, refresh, published: () => published };
}

const actionsOf = (document: Document, id: string) =>
  [...document.querySelectorAll(`[data-workspace="${id}"] .row-actions button`)].map(node => node.getAttribute("aria-label") || node.textContent);

test("the dashboard reads the Hub's state only through the page's announced read, and publishes what it rendered", async () => {
  const entries = [{ id: "atlas", displayName: "atlas", path: "/src/atlas", running: false }];
  let reads = 0;
  const { refresh, published } = dashboardHarness([], {
    readHubState: async () => { reads++; return { worktreeApi: "/api/hub/worktrees", workspaces: entries }; },
  });
  await refresh(true);
  expect(reads).toBe(1);
  expect(published()).toEqual(entries);
});

test("the dashboard's version line says when the build was made, and nothing for a run from source", async () => {
  const state: DashboardHubState = { version: "main@6fa9c10", worktreeApi: "/api/hub/worktrees", workspaces: [] };
  const { document, refresh } = dashboardHarness([], { readHubState: async () => state });
  const line = document.getElementById("hub-version")!;
  line.setAttribute("data-built", "2026-12-16T04:52:00Z");
  await refresh(true);
  expect(line.textContent).toMatch(/^main@6fa9c10 · built .*2026.* \d{2}:\d{2}$/);
  // A run from source has no build time: the page is served with none.
  line.setAttribute("data-built", "");
  await refresh(true);
  expect(line.textContent).toBe("main@6fa9c10");
});

test("dashboard rows offer Start, Rename workspace and Remove from UatuCode, and rename changes only the display name", async () => {
  const calls: unknown[] = [];
  const started: string[] = [];
  const { document, refresh } = dashboardHarness([{ id: "docs", displayName: "Docs" }], {
    api: async (url, body) => calls.push([url, body]),
    startRegisteredWorkspace: async w => started.push(w.id),
    hubDialog: async () => "Handbook",
  });
  await refresh();
  expect(document.querySelector('[data-workspace="docs"] .row-title')!.textContent).toBe("Docs");
  expect(actionsOf(document, "docs")).toEqual(["Start and open Docs", "Rename workspace Docs", "Remove Docs from UatuCode", "Assign credentials to Docs"]);
  await (document.querySelector('[aria-label="Start and open Docs"]') as any).onclick();
  expect(started).toEqual(["docs"]);
  await (document.querySelector('[aria-label="Rename workspace Docs"]') as any).onclick();
  expect(calls).toEqual([["/api/hub/workspaces/docs/display-name", { displayName: "Handbook" }]]);
});

test("dashboard preserves ordinary-folder removal and routes repository removal safely", async () => {
  const calls: string[] = [];
  const { document, refresh } = dashboardHarness(
    [{ id: "docs" }, { id: "main", createWorktree: true }, { id: "child", parentId: "main" }],
    { api: async (url: string) => calls.push(url), openWorktreeDialog: (options: any) => calls.push(options.view + ":" + options.id) },
  );
  await refresh();
  for (const id of ["docs", "main", "child"]) await (document.querySelector(`[data-workspace="${id}"] [aria-label^="Remove "]`) as any).onclick();
  expect(calls).toEqual(["/api/hub/workspaces/docs/forget", "forget:main", "forget:child"]);
});

// Issue #504 (demo 04a/06a): a top-level row whose folder was deleted
// outside Uatu answers `availability: "missing"` too. It gets the same
// missing-checkout state a worktree row gets — warning, no Start, Remove from
// Uatu through the guarded dialog — whether or not worktrees are left under
// it, and the dialog is told what the row knows: its name, that its folder
// is gone, and how many worktrees must go first.
describe("#504 a top-level row whose folder is missing", () => {
  const harness = (entries: unknown[]) => {
    const opened: any[] = [];
    const calls: string[] = [];
    const page = dashboardHarness(entries, {
      api: async (url: string) => calls.push(url),
      openWorktreeDialog: (options: any) => opened.push(options),
    });
    return { ...page, opened, calls };
  };

  test("with worktrees under it, it reads as a missing checkout and its removal names its dependents", async () => {
    const { document, refresh, opened, calls } = harness([
      { id: "atlas", displayName: "Atlas", repositoryId: "r", availability: "missing" },
      { id: "atlas-a", parentId: "atlas", repositoryId: "r", branch: "feature/a", availability: "missing" },
    ]);
    await refresh();
    const main = document.querySelector('[data-workspace="atlas"]')!;
    expect(main.querySelector('[role="alert"]')!.textContent)
      .toBe("Missing checkout. Restore the original checkout externally, then retry, or remove it from UatuCode. Nothing will be recreated.");
    expect(actionsOf(document, "atlas")).toEqual(["Rename workspace Atlas", "Remove Atlas from UatuCode", "Retry refresh"]);
    await (main.querySelector('[aria-label="Remove Atlas from UatuCode"]') as any).onclick();
    expect(calls).toEqual([]);
    expect(opened).toEqual([expect.objectContaining({ view: "forget", id: "atlas", label: "Atlas", availability: "missing", dependents: 1, checkout: true })]);
  });

  test("with nothing under it, it is still removed from UatuCode through the confirmation, never unregistered on one click", async () => {
    const { document, refresh, opened, calls } = harness([{ id: "docs", displayName: "Docs", availability: "missing" }]);
    await refresh();
    const row = document.querySelector('[data-workspace="docs"]')!;
    expect(row.querySelector('[role="alert"]')!.textContent)
      .toBe("Missing folder. Restore the original folder externally, then retry, or remove it from UatuCode. Nothing will be recreated.");
    expect(actionsOf(document, "docs")).toEqual(["Rename workspace Docs", "Remove Docs from UatuCode", "Retry refresh"]);
    await (row.querySelector('[aria-label="Remove Docs from UatuCode"]') as any).onclick();
    expect(calls).toEqual([]);
    expect(opened).toEqual([expect.objectContaining({ view: "forget", id: "docs", label: "Docs", availability: "missing", dependents: 0, checkout: false })]);
  });

  // PR #515 review: a workspace still running when its folder was deleted
  // (the child keeps an unlinked cwd) is a running row. Running rows had no
  // Remove button to relabel, so the warning promised a removal the row did
  // not offer. The forget route stops the workspace itself (stop: true).
  test("still running, it offers Remove from UatuCode beside Stop, through the same confirmation", async () => {
    const { document, refresh, opened, calls } = harness([{ id: "docs", displayName: "Docs", running: true, availability: "missing" }]);
    await refresh();
    const row = document.querySelector('#sessions [data-workspace="docs"]')!;
    expect(row.querySelector('[role="alert"]')!.textContent)
      .toBe("Missing folder. Restore the original folder externally, then retry, or remove it from UatuCode. Nothing will be recreated.");
    expect(actionsOf(document, "docs")).toEqual(["Stop Docs", "Rename workspace Docs", "Remove Docs from UatuCode", "Retry refresh"]);
    const remove = row.querySelector('[aria-label="Remove Docs from UatuCode"]') as any;
    expect(remove.textContent).toBe("Remove from UatuCode");
    // It keeps every file, so it is not coloured as destructive.
    expect(remove.className).not.toContain("danger");
    await remove.onclick();
    expect(calls).toEqual([]);
    expect(opened).toEqual([expect.objectContaining({ view: "forget", id: "docs", label: "Docs", availability: "missing", dependents: 0, checkout: false })]);
  });

  test("a running repository family keeps its worktrees-first count and calls itself a checkout", async () => {
    const { document, refresh, opened } = harness([
      { id: "atlas", displayName: "Atlas", repositoryId: "r", running: true, availability: "missing" },
      { id: "atlas-a", parentId: "atlas", repositoryId: "r", branch: "feature/a", running: true, availability: "missing" },
    ]);
    await refresh();
    expect(actionsOf(document, "atlas")).toEqual(["Stop Atlas", "Rename workspace Atlas", "Remove Atlas from UatuCode", "Retry refresh"]);
    expect(actionsOf(document, "atlas-a")).toEqual(["Stop feature/a", "Remove feature/a from UatuCode", "Retry refresh"]);
    await (document.querySelector('[aria-label="Remove Atlas from UatuCode"]') as any).onclick();
    await (document.querySelector('[aria-label="Remove feature/a from UatuCode"]') as any).onclick();
    expect(opened).toEqual([
      expect.objectContaining({ view: "forget", id: "atlas", availability: "missing", dependents: 1, checkout: true }),
      expect.objectContaining({ view: "forget", id: "atlas-a", availability: "missing", checkout: true }),
    ]);
    expect(opened[1].dependents).toBeUndefined();
  });

  test("a running row whose folder is present lists its removal as waiting for Stop", async () => {
    const { document, refresh } = harness([{ id: "docs", displayName: "Docs", running: true }]);
    await refresh();
    expect(actionsOf(document, "docs")).toEqual(["Open Docs", "Stop Docs", "Rename workspace Docs", "Assign credentials to Docs", "Remove Docs from UatuCode"]);
    const remove = document.querySelector<HTMLElement>('[aria-label="Remove Docs from UatuCode"]')!;
    expect(remove.dataset.unavailable).toBe("Stop the workspace first");
    expect((remove as any).onclick ?? null).toBeNull();
  });

  test("a present ordinary folder keeps its one-step Remove from UatuCode", async () => {
    const { document, refresh, opened, calls } = harness([{ id: "docs", displayName: "Docs" }]);
    await refresh();
    expect(actionsOf(document, "docs")).toEqual(["Start and open Docs", "Rename workspace Docs", "Remove Docs from UatuCode", "Assign credentials to Docs"]);
    await (document.querySelector('[aria-label="Remove Docs from UatuCode"]') as any).onclick();
    expect(calls).toEqual(["/api/hub/workspaces/docs/forget"]);
    expect(opened).toEqual([]);
  });
});

test("dashboard rows disclose a linked worktree's inherited parent credentials", async () => {
  const none = { authentication: [], signing: [] };
  const { document, refresh } = dashboardHarness([
    { id: "repo", displayName: "Repo", running: true, shells: [], credentialAssignments: { authentication: ["key-a"], signing: ["gpg-b"] } },
    { id: "repo-child", parentId: "repo", branch: "feature/x", credentialAssignments: none },
    { id: "repo-child-live", parentId: "repo", branch: "feature/live", running: true, shells: [], credentialAssignments: none },
    { id: "bare", displayName: "Bare", credentialAssignments: none },
    { id: "bare-child", parentId: "bare", branch: "feature/y", credentialAssignments: none },
    { id: "plain", credentialAssignments: none },
  ]);
  await refresh();
  const details = Object.fromEntries([...document.querySelectorAll(".row")].map(node => [node.querySelector(".row-title")!.textContent, node.querySelector(".row-detail")!.textContent]));
  expect(details).toEqual({
    "Repo": "🔑 Auth: key-a · ✎ Signing: gpg-b",
    "feature/x": "🔑 Auth: key-a · ✎ Signing: gpg-b · inherited from Repo",
    "feature/live": "🔑 Auth: key-a · ✎ Signing: gpg-b · inherited from Repo",
    "Bare": "⊘ No credentials assigned",
    "feature/y": "⊘ No credentials assigned · inherited from Bare",
    "plain": "⊘ No credentials assigned",
  });
});

test("the grouped dashboard states credentials only on a Hub that assigns them, and offers them in More all the same", async () => {
  const none = { authentication: [], signing: [] };
  const rows = [{ id: "bare", displayName: "Bare", running: true, shells: [], credentialAssignments: none }, { id: "plain", credentialAssignments: none }];
  const shown = async (entries: unknown[]) => {
    const page = dashboardHarness(entries);
    await page.refresh();
    return [...page.document.querySelectorAll(".row")].map(node => [node.querySelector(".row-detail")!.textContent, node.querySelector('[aria-label^="Assign credentials"]') !== null]);
  };
  expect(await shown(rows)).toEqual([["", true], ["", true]]);
  expect(await shown([...rows, { id: "repo", credentialAssignments: { authentication: ["key-a"], signing: [] } }])).toEqual([
    ["⊘ No credentials assigned", true], ["⊘ No credentials assigned", true], ["🔑 Auth: key-a", false],
  ]);
});

test("dashboard marks a running session whose credentials changed after it started as Restart required", async () => {
  const none = { authentication: [], signing: [] };
  const { document, refresh } = dashboardHarness([
    { id: "repo", displayName: "Repo", running: true, shells: [], credentialRestartRequired: true, credentialAssignments: { authentication: ["key-b"], signing: [] } },
    { id: "repo-child", parentId: "repo", branch: "feature/live", running: true, shells: [], credentialRestartRequired: true, credentialAssignments: none },
    { id: "steady", displayName: "Steady", running: true, shells: [], credentialRestartRequired: false, credentialAssignments: none },
  ]);
  await refresh();
  const details = Object.fromEntries([...document.querySelectorAll(".row")].map(node => [node.querySelector(".row-title")!.textContent, node.querySelector(".row-detail")!.textContent]));
  expect(details).toEqual({
    "Repo": "🔑 Auth: key-b · Restart required",
    "feature/live": "🔑 Auth: key-b · inherited from Repo · Restart required",
    "Steady": "⊘ No credentials assigned",
  });
});

describe("worktree dashboard integration (Section 11 UX review)", () => {
  // .row is a row-direction flexbox; .row-main is itself a column flexbox
  // with min-width:0. Appending the warning to .row directly (the bug) makes
  // it a flex item that squeezes .row-main to min-content, breaking the title
  // down to one character per line.
  test("W3 the missing/replaced-checkout warning goes into .row-main, keeping the title/path column width", async () => {
    const { document, refresh } = dashboardHarness([{ id: "docs", availability: "replaced" }]);
    await refresh();
    const warning = document.querySelector('[data-workspace="docs"] [role="alert"]')!;
    expect(warning.textContent).toStartWith("Identity conflict — path replaced.");
    expect(warning.parentElement!.className).toBe("row-main");
  });

  // Bug 2: a running workspace (main checkout or worktree child) must offer
  // Open, not just Stop; a stopped one keeps Start. hub-dashboard/spec.md:
  // "A stopped registered directory SHALL offer Start rather than Open; a
  // running workspace SHALL offer Open." The missing/replaced branch removes
  // both, and defuses the title link — row()'s unclassed <a> inside the
  // `.row-title` div, never an `a.row-title`.
  test("Bug 2 a running row offers Open through openSession(); an unreachable one offers neither Open nor a live title link", async () => {
    const opened: string[] = [];
    const { document, refresh } = dashboardHarness([
      { id: "live", running: true },
      { id: "gone", running: true, availability: "missing" },
    ], { openSession: id => opened.push(id) });
    await refresh();
    expect(actionsOf(document, "live")[0]).toBe("Open live");
    await (document.querySelector('[aria-label="Open live"]') as any).onclick();
    expect(opened).toEqual(["live"]);
    expect(document.querySelector('[data-workspace="live"] .row-title a')!.getAttribute("href")).toBe("/s/live/");
    expect(actionsOf(document, "gone")).not.toContain("Open gone");
    expect(document.querySelector('[data-workspace="gone"] .row-title a')!.hasAttribute("href")).toBe(false);
  });

  // W9, F11: the dashboard's fork control calls the exact openWorktreeFork
  // the switcher calls, and draws the one shared fork icon.
  test("W9 a main checkout's fork control opens the shared worktree menu with the repository's policy and draws the shared icon", async () => {
    const forks: unknown[] = [];
    const { document, refresh } = dashboardHarness([
      { id: "atlas", displayName: "Atlas", createWorktree: true, credentialAssignments: { authentication: ["key-a"], signing: [] } },
    ], { worktreeForkIcon: "<b>fork</b>", openWorktreeFork: (target, opener) => forks.push([target, opener.getAttribute("aria-label")]) });
    await refresh();
    const fork = document.querySelector('[aria-label="New worktree in Atlas"]') as any;
    expect(fork.getAttribute("aria-haspopup")).toBe("menu");
    expect(fork.innerHTML).toBe("<b>fork</b><span>New worktree</span>");
    await fork.onclick();
    expect(forks).toEqual([[{ api: "/api/hub/worktrees", source: { id: "atlas", name: "Atlas", authentication: "key-a", signing: undefined } }, "New worktree in Atlas"]]);
  });

  // Item A and F8: a child row takes its muted provenance label from the
  // shared ownership rule, keeps its parent link for grouping, and is not
  // indented: the repository heading already places it.
  test("child rows take their provenance from the shared rule, name their parent, and carry no inset", async () => {
    const { document, refresh } = dashboardHarness([
      { id: "atlas", displayName: "Atlas" },
      { id: "atlas-a", parentId: "atlas", branch: "feature/a" },
    ], { worktreeProvenanceLabel: () => "External worktree" });
    await refresh();
    const child = document.querySelector('[data-workspace="atlas-a"]') as HTMLElement;
    expect(child.querySelector(".worktree-provenance")!.textContent).toBe("External worktree");
    expect(child.dataset.parent).toBe("atlas");
    expect(child.getAttribute("style")).toBeNull();
    expect(actionsOf(document, "atlas-a")).not.toContain("Rename workspace feature/a");
  });

  test("the rendered rows are handed to the repository groups renderer with the workspace list", async () => {
    const grouped: [DashboardWorkspace[], string[]][] = [];
    const entries = [{ id: "atlas" }, { id: "atlas-a", parentId: "atlas" }];
    const { refresh } = dashboardHarness(entries, {
      renderDashboardGroups: Object.assign((workspaces: DashboardWorkspace[], nodes: Map<string, HTMLElement>) => { grouped.push([workspaces, [...nodes.keys()]]); }, { reveal: () => {} }),
    });
    await refresh();
    expect(grouped).toEqual([[entries, ["atlas", "atlas-a"]]]);
  });
});

// A window and document with only what the worktree live subscription
// touches, plus inert seams for the rest of start().
function liveHarness(timers?: { set: (callback: () => void, delay: number) => number; clear: (id: number) => void }) {
  const streams: FakeStream[] = [];
  class FakeStream extends EventTarget {
    readyState = 0;
    closed = false;
    constructor(readonly url: string) { super(); streams.push(this); }
    close() { this.closed = true; this.readyState = 2; }
    fail() { this.readyState = 2; this.dispatchEvent(new Event("error")); }
    send(ws: string) { this.dispatchEvent(Object.assign(new Event("live"), { data: JSON.stringify({ ws, topic: "worktrees", event: { kind: "data" } }) })); }
  }
  const window = Object.assign(new EventTarget(), {
    EventSource: FakeStream,
    setTimeout: timers?.set ?? setTimeout,
    clearTimeout: timers?.clear ?? clearTimeout,
    setInterval: () => 0,
  });
  const document = Object.assign(new EventTarget(), { visibilityState: "visible", querySelector: () => null, querySelectorAll: () => [] });
  createDashboard({
    window, document, isBusy: () => false, readHubState: async () => null, loadDashboardCredentials: async () => {},
  } as unknown as DashboardPage).start();
  return { window, document, streams };
}

test("dashboard worktree live subscription recovers on visibility-only return before and during a dialog", () => {
  const { window, document, streams } = liveHarness();
  let invalidations = 0;
  window.addEventListener("uatu:worktrees-invalidated", () => invalidations++);
  const open = (source: string) => {
    const controller = new AbortController();
    window.dispatchEvent(Object.assign(new Event("uatu:worktree-dialog-opened"), { detail: { source, signal: controller.signal } }));
    return controller;
  };
  // Standalone iOS can return from an unpersisted pagehide with only a
  // visibilitychange. It must not permanently disable dialogs opened later.
  document.visibilityState = "hidden"; document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: false }));
  document.visibilityState = "visible"; document.dispatchEvent(new Event("visibilitychange"));
  const first = open("main");
  expect(streams).toHaveLength(1);
  expect(new URL(streams[0]!.url, "http://hub").searchParams.get("subs")).toBe('[{"topic":"worktrees"}]');
  streams[0]!.send("other"); streams[0]!.send("main");
  expect(invalidations).toBe(1);
  window.dispatchEvent(new Event("pageshow"));
  expect(streams).toHaveLength(1);
  document.visibilityState = "hidden"; document.dispatchEvent(new Event("visibilitychange"));
  expect(streams[0]!.closed).toBe(true);
  window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: false }));
  document.visibilityState = "visible"; document.dispatchEvent(new Event("visibilitychange"));
  expect(streams).toHaveLength(2);
  window.dispatchEvent(new Event("pageshow"));
  expect(streams).toHaveLength(2);
  const second = open("second");
  first.abort(); streams[1]!.send("main"); streams[2]!.send("second");
  expect(invalidations).toBe(2);
  expect(streams.filter(stream => !stream.closed)).toHaveLength(1);
  second.abort(); window.dispatchEvent(new Event("online"));
  expect(streams.filter(stream => !stream.closed)).toHaveLength(0);
  const reopened = open("main");
  streams[3]!.send("main");
  expect(invalidations).toBe(3);
  expect(streams.filter(stream => !stream.closed)).toHaveLength(1);
  reopened.abort();
});

test("dashboard retries failed live streams with capped backoff and cancels recovery on lifecycle teardown", () => {
  const timers = new Map<number, { callback: () => void; delay: number }>();
  let nextTimer = 0;
  const { window, document, streams } = liveHarness({
    set: (callback, delay) => { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
    clear: id => timers.delete(id),
  });
  const controller = new AbortController();
  window.dispatchEvent(Object.assign(new Event("uatu:worktree-dialog-opened"), { detail: { source: "main", signal: controller.signal } }));
  const tick = (delay: number) => {
    expect(timers.size).toBe(1);
    const [id, timer] = [...timers][0]!;
    expect(timer.delay).toBe(delay);
    timers.delete(id); timer.callback();
    expect(streams.filter(stream => stream.readyState !== 2)).toHaveLength(1);
  };
  for (const delay of [1000, 2000, 4000, 8000, 15000, 15000]) {
    streams.at(-1)!.fail(); streams.at(-1)!.dispatchEvent(new Event("error"));
    window.dispatchEvent(new Event("online")); window.dispatchEvent(new Event("pageshow"));
    tick(delay);
  }
  streams.at(-1)!.dispatchEvent(new Event("open"));
  streams.at(-1)!.fail(); tick(1000);
  streams.at(-1)!.fail();
  document.visibilityState = "hidden"; document.dispatchEvent(new Event("visibilitychange"));
  expect(timers.size).toBe(0);
  expect(streams.every(stream => stream.readyState === 2)).toBe(true);
  document.visibilityState = "visible"; document.dispatchEvent(new Event("visibilitychange"));
  streams.at(-1)!.fail(); window.dispatchEvent(new Event("pagehide"));
  expect(timers.size).toBe(0);
  const count = streams.length;
  window.dispatchEvent(new Event("online"));
  expect(streams).toHaveLength(count);
  document.dispatchEvent(new Event("visibilitychange"));
  expect(streams).toHaveLength(count + 1);
  window.dispatchEvent(new Event("pageshow"));
  expect(streams).toHaveLength(count + 1);
  // A terminal CLOSED source without another error must not block wake-up.
  streams.at(-1)!.readyState = 2;
  window.dispatchEvent(new Event("online"));
  expect(streams).toHaveLength(count + 2);
  streams.at(-1)!.fail(); controller.abort();
  expect(timers.size).toBe(0);
  window.dispatchEvent(new Event("pageshow"));
  expect(streams.every(stream => stream.readyState === 2)).toBe(true);
});
