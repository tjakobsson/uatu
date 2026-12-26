import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { LOCAL_CREDENTIAL_ASSIGNMENT_WARNING, parseCloneRemote } from "./credential-context";
import { createDashboardGroups, dashboardGroupsStyle } from "./dashboard-groups";
import { HUB_STATE_EVENT } from "./hub-return";
import { clonePage, dashboardPage, loginPage, settingsPage, stoppedSessionPage } from "./pages";
import { retryWorktreeRefresh, workspaceIsCheckout, worktreeRowActions } from "../shell/worktree-dialog";

const htmlFor = {
  dashboard: () => dashboardPage("alice"),
  clone: () => clonePage("alice"),
  settings: () => settingsPage("alice"),
};

test("the steering preference says its effect first, keeps its two terms in details, and saves without a button", () => {
  const { document } = parseHTML(settingsPage("alice"));
  const pane = document.querySelector("#personal-chat-preferences-pane")!;
  const help = pane.querySelector("#personal-chat-preferences-help")!.textContent!;
  expect(help).toBe("When you steer OpenCode 2, the subagents and shell commands it has running carry on in the background instead of being stopped.");
  // Chat's own two words, told apart, and which agent offers which.
  const details = pane.querySelector("details:not([open])")!.textContent!;
  expect(details).toContain("Steer is available while OpenCode 2 or Antigravity is replying, and sends your message into that reply. Claude Code and OpenCode 1 offer Queue, which holds it until the reply ends.");
  expect(details).toContain("applies to your account on this Hub");
  expect(help + details).not.toMatch(/native|atomic|standalone/i);
  expect(pane.querySelector("button")).toBeNull();
});

test("authenticated navigation lists its labelled actions; the Back control is keyed per user and absent on login", () => {
  for (const render of Object.values(htmlFor)) {
    const html = render();
    const document = parseHTML(html).document;
    const nav = document.querySelector(".hub-nav")!;
    expect([...nav.querySelectorAll("a, button")].map(node => node.textContent)).toEqual(["Dashboard", "Add workspace", "Settings", "Sign out"]);
    const controls = [...document.querySelectorAll<HTMLElement>("[data-hub-return]")];
    expect(controls).toHaveLength(1);
    expect(controls[0]!.hasAttribute("hidden")).toBe(true);
    expect(html).toContain(JSON.stringify(`uatu.hub.return-v1:${Buffer.from("alice").toString("base64url")}`));
  }
  // Without a user (the shared presentation shell) there is no control.
  expect(loginPage()).not.toContain("data-hub-return");
});

function documentFor(page: keyof typeof htmlFor) {
  return parseHTML(htmlFor[page]()).document;
}

test("dashboard child startup checks and unlocks parent policy but starts the child", async () => {
  const script = clientScript(htmlFor.dashboard());
  const source = script.slice(script.indexOf("async function prepareWorkspaceResume"), script.indexOf("// Rename workspace changes"));
  const parent = { id: "parent", credentialAssignments: { authentication: ["key"], signing: [] } };
  const child = { id: "child", parentId: "parent", credentialAssignments: { authentication: [], signing: [] } };
  const checked: string[] = [], started: string[] = [], opened: string[] = [];
  let confirmations = 0, unlocks = 0, allowUnlock = true;
  const start = new Function("dashboardWorkspaces", "loadDashboardCredentials", "lockedWorkspaceCredentials", "unlockForWorkspace", "hasCredentialAssignments", "askConfirm", "setLocalError", "api", "openSession", `let uiBusy = 0; ${source}; return startRegisteredWorkspace;`)(
    [parent, child], async () => {}, (id: string) => { checked.push(id); return id === "parent" ? [{}] : []; },
    async () => { unlocks++; return allowUnlock; }, (a: typeof parent.credentialAssignments) => a.authentication.length > 0,
    () => { confirmations++; return true; }, () => {}, async (url: string) => started.push(url), (id: string) => opened.push(id),
  );
  await start(child, { textContent: "Start" }, {});
  expect({ confirmations, checked, unlocks, started, opened }).toEqual({ confirmations: 0, checked: ["parent"], unlocks: 1, started: ["/api/hub/sessions/child/start"], opened: ["child"] });
  allowUnlock = false;
  await start(child, { textContent: "Start" }, {});
  expect(unlocks).toBe(2);
  expect(started).toHaveLength(1);
  expect(opened).toHaveLength(1);
});

// Runs the dashboard's real refresh() — with the row-summary helpers it
// calls — against a fetched workspace list, faking the page's DOM-building
// and networking seams. Rows render as `.row` nodes carrying their title,
// detail, and labelled action buttons; `overrides` replaces any binding a
// test needs to observe (api calls, dialog opens, ...).
function dashboardRefreshHarness(entries: unknown[], overrides: Record<string, unknown> = {}) {
  const script = clientScript(htmlFor.dashboard());
  // A moved or renamed marker would silently slice an empty string and make
  // every assertion below vacuous, so each one must still be found.
  const mark = (needle: string) => {
    const index = script.indexOf(needle);
    if (index < 0) throw new Error(`dashboard client script no longer contains: ${needle}`);
    return index;
  };
  const summaries = script.slice(mark("function shellSummary(shells)"), mark("function el(tag, className, text)"));
  const helpers = script.slice(mark("function workspaceLabel(w)"), mark("async function startRegisteredWorkspace"));
  const refreshSource = script.slice(mark("async function refresh(force)"), mark("// The device-session list"));
  const readSource = script.slice(mark("async function readHubState()"), mark("async function loadSettingsState()"));
  const { document, window } = parseHTML('<html><body><div id="hub-version"></div><div id="sessions"></div><div id="workspaces"></div></body></html>');
  const row = (spec: any) => {
    const node = document.createElement("div"); node.className = "row";
    node.innerHTML = '<div class="row-main"><div class="row-title"></div><div class="row-detail"></div></div><div class="row-actions"></div>';
    node.querySelector(".row-title")!.textContent = spec.title;
    node.querySelector(".row-detail")!.textContent = spec.detail;
    for (const action of spec.buttons) { const button = document.createElement("button"); button.textContent = action.label; button.setAttribute("aria-label", action.ariaLabel || ""); button.onclick = () => action.onClick(button); node.querySelector(".row-actions")!.append(button); }
    return node;
  };
  const announced: unknown[] = [];
  const events = new EventTarget();
  events.addEventListener(HUB_STATE_EVENT, event => announced.push((event as CustomEvent).detail));
  const bindings: Record<string, unknown> = {
    document, HTMLElement: window.HTMLElement, window: events,
    fetch: async () => ({ ok: true, json: async () => ({ worktreeApi: "/api/hub/worktrees", workspaces: entries }) }),
    row, renderInto: (container: Element, rows: Element[]) => container.replaceChildren(...rows),
    actionErrorFor: () => ({}), setLocalError: () => {}, api: async () => {}, el: (tag: string) => document.createElement(tag),
    worktreeProvenanceLabel: () => "", workspaceIsCheckout, worktreeRowActions, retryWorktreeRefresh, worktreeForkIcon: "", renderDashboardGroups: () => {}, openWorktreeDialog: () => {},
    sessionUrl: (id: string) => "/s/" + id + "/",
    ...overrides,
  };
  const refresh = new Function(...Object.keys(bindings), `let uiBusy=0, dashboardWorkspaces=[]; ${summaries} ${helpers} ${readSource} ${refreshSource}; return refresh;`)(...Object.values(bindings)) as (force?: boolean) => Promise<void>;
  return { document, refresh, announced };
}

test("every dashboard read of the Hub's state is announced, so the pinned Back control follows it", async () => {
  const entries = [{ id: "atlas", displayName: "atlas", path: "/src/atlas", running: false }];
  const { refresh, announced } = dashboardRefreshHarness(entries);
  await refresh(true);
  expect(announced).toEqual([{ requestedAt: expect.any(Number), state: { worktreeApi: "/api/hub/worktrees", workspaces: entries } }]);
});

test("the dashboard's version line says when the build was made, and nothing for a run from source", async () => {
  const state = { version: "main@6fa9c10", worktreeApi: "/api/hub/worktrees", workspaces: [] };
  const { document, refresh } = dashboardRefreshHarness([], { fetch: async () => ({ ok: true, json: async () => state }) });
  const line = document.getElementById("hub-version")!;
  line.setAttribute("data-built", "2026-12-16T04:52:00Z");
  await refresh(true);
  expect(line.textContent).toMatch(/^main@6fa9c10 · built .*2026.* \d{2}:\d{2}$/);
  // A run from source has no build time: the page is served with none.
  expect(htmlFor.dashboard()).toContain('id="hub-version" class="hub-version" data-built=""');
  line.setAttribute("data-built", "");
  await refresh(true);
  expect(line.textContent).toBe("main@6fa9c10");
});

// Renders the settings page's real credentialCard() and workspace
// assignment list — with the credential helpers and the policy-owner lookup
// they call — against a given `dashboardWorkspaces` list (and credential
// catalog), so the "Restart required" notice is asserted on rendered nodes
// rather than on source text. Only the build paths run; action handlers are
// never invoked.
function settingsCredentialHarness(workspaces: unknown[], catalog: unknown[] = []) {
  const script = clientScript(htmlFor.settings());
  // As in dashboardRefreshHarness: a moved marker must fail loudly instead of
  // slicing an empty string and making every assertion vacuous.
  const mark = (needle: string) => {
    const index = script.indexOf(needle);
    if (index < 0) throw new Error(`settings client script no longer contains: ${needle}`);
    return index;
  };
  const elSource = script.slice(mark("function el(tag, className, text)"), mark("function row({ title"));
  const helpers = script.slice(mark("const capabilityLabels = {"), mark("function credentialCard(credential)"));
  const cardSource = script.slice(mark("function credentialCard(credential)"), mark("function workspaceAssignmentEntries(workspaceId)"));
  const assignmentSource = script.slice(mark("function workspaceAssignmentEntries(workspaceId)"), mark("async function credentialAction("));
  const ownerSource = script.slice(mark("function workspaceLabel(w)"), mark("// Row summary of a workspace's effective credential policy"));
  const { document } = parseHTML('<html><body><div id="workspace-credential-assignments"></div></body></html>');
  const bindings: Record<string, unknown> = {
    document,
    credentialAction: async () => {}, loadCredentials: async () => {}, withBusy: async () => {},
    api: async () => {}, askConfirm: async () => false,
    // The assignment form builds <select> options with the DOM's Option().
    Option: function Option(text: string, value: string) {
      const option = document.createElement("option");
      option.textContent = text;
      option.value = value;
      return option;
    },
  };
  const prelude = `const credentialCatalog = ${JSON.stringify(catalog)}; const dashboardWorkspaces = ${JSON.stringify(workspaces)};`
    + ' let assignTarget = null; const openCredentialIds = new Set(); const credentialPath = "/api/hub/credentials";';
  const page = new Function(...Object.keys(bindings), `${prelude} ${elSource} ${helpers} ${ownerSource} ${cardSource} ${assignmentSource} return { credentialCard, renderWorkspaceAssignments };`)(
    ...Object.values(bindings),
  ) as { credentialCard: (credential: unknown) => Element; renderWorkspaceAssignments: () => void };
  return { ...page, document };
}

test("dashboard preserves ordinary-folder removal and routes repository removal safely", async () => {
  const calls: string[] = [];
  const { document, refresh } = dashboardRefreshHarness(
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
    const page = dashboardRefreshHarness(entries, {
      api: async (url: string) => calls.push(url),
      openWorktreeDialog: (options: any) => opened.push(options),
      el: (tag: string, className?: string, text?: string) => {
        const node = page.document.createElement(tag);
        if (className) node.className = className;
        if (text) node.textContent = text;
        return node;
      },
    });
    return { ...page, opened, calls };
  };
  const actionsOf = (document: Document, id: string) =>
    [...document.querySelectorAll(`[data-workspace="${id}"] .row-actions button`)].map(node => node.getAttribute("aria-label") || node.textContent);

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
  const { document, refresh } = dashboardRefreshHarness([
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
    const page = dashboardRefreshHarness(entries, { fetch: async () => ({ ok: true, json: async () => ({ workspaces: entries, worktreeApi: "/api/hub/worktrees" }) }) });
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
  const { document, refresh } = dashboardRefreshHarness([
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

test("dashboard worktree live subscription recovers on visibility-only return before and during a dialog", () => {
  const script = clientScript(htmlFor.dashboard());
  const start = script.indexOf("function initDashboardWorktreeLive()");
  expect(start).toBeGreaterThan(-1);
  const source = script.slice(start, script.indexOf("async function refresh(force)", start));
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const streams: FakeStream[] = [];
  class FakeStream extends EventTarget {
    closed = false;
    constructor(readonly url: string) { super(); streams.push(this); }
    close() { this.closed = true; }
    send(ws: string) { this.dispatchEvent(Object.assign(new Event("live"), { data: JSON.stringify({ ws, topic: "worktrees", event: { kind: "data" } }) })); }
  }
  let invalidations = 0;
  window.addEventListener("uatu:worktrees-invalidated", () => invalidations++);
  new Function("window", "document", "EventSource", `${source}; initDashboardWorktreeLive();`)(window, document, FakeStream);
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

function clientScript(html: string): string {
  const start = html.indexOf("<script>");
  const end = html.lastIndexOf("</script>");
  return start >= 0 && end > start ? html.slice(start + "<script>".length, end) : "";
}

test("dashboard retries failed live streams with capped backoff and cancels recovery on lifecycle teardown", () => {
  const script = clientScript(htmlFor.dashboard());
  const start = script.indexOf("function initDashboardWorktreeLive()");
  const source = script.slice(start, script.indexOf("async function refresh(force)", start));
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const timers = new Map<number, { callback: () => void; delay: number }>();
  let nextTimer = 0;
  const streams: FakeStream[] = [];
  class FakeStream extends EventTarget {
    readyState = 0;
    constructor(_url: string) { super(); streams.push(this); }
    close() { this.readyState = 2; }
    fail() { this.readyState = 2; this.dispatchEvent(new Event("error")); }
  }
  new Function("window", "document", "EventSource", "setTimeout", "clearTimeout", `${source}; initDashboardWorktreeLive();`)(
    window, document, FakeStream,
    (callback: () => void, delay: number) => { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
    (id: number) => timers.delete(id),
  );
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

function folderMutationFunction(html: string) {
  const script = clientScript(html);
  const start = script.indexOf("async function requestFolderMutation");
  const end = script.indexOf("async function refreshAfterFolderMutation", start);
  const source = script.slice(start, end);
  return (api: (path: string, body: Record<string, unknown>) => Promise<unknown>, confirm: (message: string) => boolean) =>
    new Function("api", "askConfirm", `${source}\nreturn requestFolderMutation;`)(api, async (question: { title: string; body: string[] }) => confirm([question.title, ...question.body].join(" "))) as (
      path: string,
      body: Record<string, unknown>,
    ) => Promise<unknown>;
}

// Extracts the clone form's retained-host resolution (remoteHostFromUrl +
// retainedHostFor) with the clone-url input faked, so the client's parsing
// can be asserted against the server's for the same remote spelling.
function retainedHostFunction(html: string) {
  const script = clientScript(html);
  const start = script.indexOf("function normalizedUrlHost");
  const end = script.indexOf("function updateCloneCredentials", start);
  const source = script.slice(start, end);
  return (remote: string, credential: { type: string; metadata: Record<string, string> }) =>
    new Function("document", `${source}\nreturn retainedHostFor;`)({
      getElementById: () => ({ value: remote }),
    })(credential) as string | null;
}

function cloneCompatibleFunction(html: string) {
  const script = clientScript(html);
  const start = script.indexOf("function normalizedUrlHost");
  const end = script.indexOf("// Host a retained authentication selection applies", start);
  return new Function(`${script.slice(start, end)}\nreturn cloneCompatible;`)() as (
    credential: { enabled: boolean; type: string; capabilities: string[]; metadata: { host: string } },
    kind: string,
    remote: string,
  ) => boolean;
}

// Extracts the clone page's terminal-result handling (resetCloneForm +
// finishClone) with the form controls and the page's side effects faked, so
// what a given job result does to the submitted form can be exercised
// directly. Returns the fake controls alongside the handler.
function cloneFinishFunction(html: string) {
  const script = clientScript(html);
  const reset = script.slice(script.indexOf("function resetCloneForm"), script.indexOf("function parseCloneEvent"));
  const finish = script.slice(script.indexOf("async function finishClone"), script.indexOf("function connectCloneEvents"));
  expect(reset).toContain("cloneStartAfter.checked = false");
  expect(finish).toContain("const status = result.status || result.result");
  return () => {
    const form = {
      url: { value: "https://github.com/acme/docs.git" },
      folderName: { value: "docs" },
      displayName: { value: "Docs site" },
      credential: { value: "cred-token" },
      retainedAuth: { value: "cred-key" },
      signing: { value: "cred-sign" },
      startAfter: { checked: true },
    };
    const opened: string[] = [];
    const refused: string[] = [];
    const output = { textContent: "" };
    const handler = new Function(
      "document",
      "cloneDisplayName",
      "cloneCredential",
      "cloneRetainedAuth",
      "cloneSigning",
      "cloneStartAfter",
      "updateCloneCredentials",
      "clearCloneState",
      "setClonePhase",
      "appendCloneOutput",
      "cloneOutput",
      "cloneResponse",
      "cloneResponseLabel",
      "loadBrowser",
      "openSession",
      "refreshWorkspaceState",
      "cloneHasFocus",
      "clonePanel",
      "cloneFormError",
      "refuseField",
      "bringIntoView",
      `let cloneJobId = null;\n${script.slice(script.indexOf("function cloneAddressProblem"), script.indexOf("// Whether the clone still"))}\nlet cloneNameTouched = true;\n${reset}\n${finish}\nreturn finishClone;`,
    )(
      { getElementById: (id: string) => (id === "clone-url" ? form.url : form.folderName) },
      form.displayName,
      form.credential,
      form.retainedAuth,
      form.signing,
      form.startAfter,
      () => {},
      () => {},
      () => {},
      () => {},
      output,
      { value: "" },
      { textContent: "" },
      async () => {},
      (id: string) => opened.push(id),
      async () => {},
      () => false,
      {},
      {},
      (_field: unknown, _target: unknown, reason: string) => refused.push(reason),
      () => {},
    ) as (result: Record<string, unknown>) => Promise<void>;
    return { form, opened, refused, output, finishClone: handler };
  };
}

describe("authenticated Hub pages", () => {
  test("share navigation and have syntactically valid page-scoped initialization", () => {
    for (const pageName of ["dashboard", "clone", "settings"] as const) {
      const html = htmlFor[pageName]();
      expect(html).toContain(`data-hub-page="${pageName}"`);
      expect(html).toContain('href="/"');
      expect(html).toContain("Dashboard</a>");
      expect(html).toContain('href="/clone"');
      expect(html).toContain('href="/settings"');
      expect(html).toContain('action="/logout"');
      expect(() => new Function(clientScript(html))).not.toThrow();
    }
    expect(htmlFor.dashboard()).toContain('href="/" aria-current="page"');
    expect(htmlFor.clone()).toContain('href="/clone" aria-current="page"');
    expect(htmlFor.settings()).toContain('href="/settings" aria-current="page"');
  });

  test("keeps moved sections out of the dashboard DOM", () => {
    const document = documentFor("dashboard");
    expect(document.getElementById("sessions")).not.toBeNull();
    expect(document.getElementById("workspaces")).not.toBeNull();
    for (const id of ["browser", "clone-form", "credentials-pane", "credential-tools", "devices"]) {
      expect(document.getElementById(id)).toBeNull();
    }
  });

  test("shows neutral credential summaries and starts an unassigned workspace without asking", () => {
    const html = htmlFor.dashboard();
    const refreshBody = html.slice(html.indexOf("async function refresh(force)"), html.indexOf("async function loadDevices()"));
    expect(html).toContain('return parts.join(" · ") || "⊘ No credentials assigned"');
    expect(html).toContain('parts.push("🔑 Auth: " + authentication.join(", "))');
    expect(html).toContain('parts.push("✎ Signing: " + signing.join(", "))');
    const startFlow = html.slice(html.indexOf("async function startRegisteredWorkspace"), html.indexOf("// Rename workspace changes"));
    expect(startFlow.length).toBeGreaterThan(0);
    expect(startFlow).not.toContain("askConfirm");
    expect(html).toContain("prepareWorkspaceResume(w, target)");
    expect(html).toContain('label: "Start and open"');
    expect(html).toContain('label: "Rename workspace"');
    expect(html).toContain('label: "Remove from UatuCode"');
    expect(html).not.toContain('label: "Resume"');
    expect(html).not.toContain('label: "Forget"');
    // Rows title by mutable display name with the path as secondary detail.
    expect(html).toContain("title: workspaceLabel(w)");
    expect(html).toContain('"/display-name", { displayName: next }');
    expect(html).toContain("Unlock credentials for ");
    expect(html).toContain("Unlock and start");
    expect(html).toContain('field.credential.id) + "/unlock"');
    expect(refreshBody).not.toContain("renderCredentialCatalog()");
  });
});

describe("worktree dashboard integration (Section 11 UX review)", () => {
  test("W3 the missing/replaced-checkout warning goes into .row-main, keeping the title/path column width", () => {
    const html = htmlFor.dashboard();
    // .row is a row-direction flexbox; .row-main is itself a column
    // flexbox with min-width:0. Appending the warning to .row directly (the
    // bug) makes it a flex item that squeezes .row-main to min-content,
    // breaking the title down to one character per line. Appending it
    // inside .row-main keeps the row's existing columns their size.
    expect(html).toContain('node.querySelector(".row-main").append(warning);');
    expect(html).not.toContain("node.append(warning);");
  });

  test("W9 the parent fork button opens the shared three-item menu (New branch, Existing branch, Add existing worktree)", () => {
    const html = htmlFor.dashboard();
    // The dashboard's own fork button calls the exact same openWorktreeFork
    // the switcher calls — inlined once as worktreeDialogScript, not
    // reimplemented — so the menu shape (including W1's third item) is
    // identical on both surfaces by construction.
    expect(html).toContain('fork.onclick = () => openWorktreeFork(target, fork.standIn || fork); actions.append(fork);');
    // The trailing ellipsis survives bundling as either the literal
    // character or its \u escape, so match just the stable label prefix.
    expect(html).toMatch(/label: "Add existing worktree/);
    expect(html).not.toMatch(/label: "Repository worktrees/);
  });

  // Item A (2026-09-19 live-test decision): a dashboard child row labels a
  // tree Uatu did not create "External worktree" — the same rule the register
  // list applies, from the one inlined helper rather than a
  // second spelling of it here.
  test("child rows take their muted provenance label from the shared ownership rule", () => {
    const html = htmlFor.dashboard();
    expect(html).toContain('el("span", "worktree-provenance", worktreeProvenanceLabel(w))');
    expect(html).not.toContain('w.sourceRef ? "from " + w.sourceRef : "origin unknown"');
    // The helper it calls is part of the inlined module's public surface.
    expect(html).toContain("function worktreeProvenanceLabel(");
    expect(html).toContain("worktreeProvenanceLabel,");
  });

  // Decision F8 (2026-09-19, second round): the Active-groups heading and the
  // main checkout's own row already say which rows belong to which
  // repository, so a child shares the main row's left edge — exactly as the
  // switcher's Checkouts do. No inset, no tree line.
  test("child rows are not indented under the repository heading", () => {
    const html = htmlFor.dashboard();
    // The parent link itself is what grouping reads; only the inset is gone.
    expect(html).toContain("node.dataset.parent = w.parentId;");
    expect(html).not.toContain("marginInlineStart");
    expect(html).not.toContain("paddingInlineStart");
    expect(html).not.toContain("padding-inline-start");
    expect(html).not.toContain("border-inline-start");
    // The dashboard's styles carry exactly one inline-start rule, and it is
    // F10's heading-actions alignment — nothing insets a workspace row.
    expect(html.match(/inline-start/g) ?? []).toHaveLength(1);
    expect(dashboardGroupsStyle).toContain(".dashboard-group-heading .row-actions{margin-inline-start:auto}");
  });

  // Decision F9 (2026-09-19, second round): the per-repository Configure
  // button only navigated to the global Settings page, which the Hub's own
  // navigation already reaches, so it is gone. Parent credentials and shared
  // policy are still managed there; the heading keeps Rename workspace and
  // the fork control.
  test("a repository heading carries no Configure button, and no state field points one at Settings", () => {
    const html = htmlFor.dashboard();
    expect(html).not.toContain("worktreeConfigureNavigation");
    expect(html).not.toContain('" credentials and shared settings"');
    expect(html).not.toContain('el("button", null, "Configure")');
  });

  // Decision F10 (2026-09-19): the repository heading's actions sit at the
  // row's right edge, where Open/Stop end on the rows beneath — the same
  // treatment F2 gave the old workspace menu's group header.
  test("the repository heading pushes its actions to the row's trailing edge", () => {
    expect(dashboardGroupsStyle).toContain(".dashboard-group-heading .row-actions{margin-inline-start:auto}");
    expect(dashboardGroupsStyle).toContain(".dashboard-group-heading .row-title{flex:1 1 auto;min-width:0}");
    // The actions drop under a name too long to share the line, still right-aligned.
    expect(dashboardGroupsStyle).toContain(".dashboard-group-heading{flex-wrap:wrap}");
  });

  // Decision F11 (2026-09-19): one sideways fork glyph, defined once on the
  // dialog module's public surface so the SPA's switcher and the dashboard's
  // inlined script cannot drift apart.
  test("both dashboard fork controls draw the one shared fork icon", () => {
    const html = htmlFor.dashboard();
    expect(html).toContain('fork.innerHTML = worktreeForkIcon + "<span>New worktree</span>";');
    expect(html).toContain("action.innerHTML = worktreeForkIcon;");
    // Exactly one definition of the glyph, inside the inlined module.
    expect(html.split('viewBox="0 0 32 20"').length - 1).toBe(1);
    expect(html).toContain("M6.4 6h19.2M6.4 6.8c7 1.5 8 8.2 15 8.2h4.2");
    // The old three-node glyph is gone from every surface.
    expect(html).not.toContain("M6 7.5v9M18 7.5v1a4 4 0 0 1-4 4H6");
  });

  test("the worktree dialog module is inlined once and the dashboard groups renderer is wired to it", () => {
    const html = htmlFor.dashboard();
    expect(html).toContain("function openWorktreeDialog(");
    expect(html).toContain("function openWorktreeFork(");
    expect(html).toContain("const renderDashboardGroups = (");
    expect(html).toContain("renderDashboardGroups(dashboardWorkspaces, nodes);");
  });

  // Bug 2: a running workspace (main checkout or worktree child) must offer
  // Open, not just Stop; a stopped one keeps Start. hub-dashboard/spec.md:
  // "A stopped registered directory SHALL offer Start rather than Open; a
  // running workspace SHALL offer Open."
  test("Bug 2 a running row gets an explicit Open action alongside the openSession() the folder browser already uses", () => {
    const html = htmlFor.dashboard();
    expect(html).toContain('ariaLabel: "Open " + workspaceLabel(w),');
    expect(html).toContain("onClick: () => openSession(w.id),");
    // The availability branch (missing/replaced checkout) removes both
    // Start and this same Open action — an unreachable checkout offers
    // neither.
    expect(html).toContain('const openAction = actions.querySelector(\'[aria-label^="Open "]\'); if (openAction) openAction.remove();');
  });

  // Drive-by fix alongside Bug 2: `a.row-title` never matched row()'s
  // actual markup (an unclassed <a> nested inside a *div* with that class),
  // so a missing/replaced checkout's title link was never actually
  // defused.
  test("the missing/replaced-checkout branch defuses the real title link selector, not the always-empty a.row-title", () => {
    const html = htmlFor.dashboard();
    expect(html).toContain('node.querySelector(".row-title a")');
    expect(html).not.toContain('node.querySelector("a.row-title")');
  });
});

describe("clone page", () => {
  test("renders folder registration and prompt-capable clone controls", () => {
    const html = htmlFor.clone();
    const document = documentFor("clone");
    for (const id of ["browser", "clone-form", "clone-panel", "clone-output", "clone-response", "clone-cancel", "clone-folder-name"]) {
      expect(document.getElementById(id)).not.toBeNull();
    }
    expect(document.querySelector('#clone-response[type="password"]')).not.toBeNull();
    expect(html).toContain("folderNameInput.value.trim()");
    expect(html).toContain("{ url, dest: browsePath, folderName, start: cloneStartAfter.checked }");
    // Start after clone is explicit and defaults off; stopped completion is the norm.
    expect(document.querySelector("#clone-start-after[type=checkbox]")?.hasAttribute("checked")).toBe(false);
    expect(html).toContain("Workspace added. Start it from its folder row or the dashboard.");
    expect(html).toContain("if (workspaceId && result.running !== false) {");
    expect(html).toContain("Available for any Git or SSH prompt");
  });

  test("fetches credentials independently and preserves clone reconnect behavior", () => {
    const html = htmlFor.clone();
    expect(html).toContain("async function loadCloneCredentials()");
    expect(html).toContain("const response = await fetch(credentialPath)");
    expect(html).not.toContain("updateCloneCredentials();\n}");
    expect(html).toContain('api("/api/hub/clone-jobs"');
    expect(html).toContain('new EventSource("/api/hub/clone-jobs/"');
    expect(html).toContain("sessionStorage.getItem(cloneJobStorageKey)");
    expect(html).toContain('{ method: "HEAD" }');
    expect(html).toContain('events.addEventListener("output"');
    expect(html).toContain('events.addEventListener("phase"');
    expect(html).toContain('events.addEventListener("result"');
    expect(html).toContain("cloneOutput.textContent += text");
    expect(html).toContain('window.addEventListener("pageshow"');
    expect(html).toContain("uiBusy = cloneJobId ? 1 : 0;");
    expect(html).toContain("if (cloneJobId) connectCloneEvents();");
  });

  test("preserves credential selection, masked unlock, retention, and shared-UID warning", () => {
    const html = htmlFor.clone();
    const document = documentFor("clone");
    const select = document.getElementById("clone-credential") as HTMLSelectElement;
    expect(select.options[0]?.value).toBe("");
    expect(select.options[0]?.textContent).toContain("None (ask me if needed)");
    expect(document.querySelector('#clone-unlock-passphrase[type="password"]')).not.toBeNull();
    expect((document.getElementById("clone-retained-auth") as HTMLSelectElement).options[0]?.textContent).toBe("None");
    expect(document.querySelector("[data-shared-uid-details]")?.textContent).toBe(LOCAL_CREDENTIAL_ASSIGNMENT_WARNING);
    expect(document.querySelector("[data-dismiss-shared-uid]")).not.toBeNull();
    expect(html).toContain("uatu.hub.notice.shared-uid-v1:YWxpY2U");
    expect(html).toContain("cloneCompatible");
    expect(html).toContain("isCredentialLocked(selectedCredential)");
    expect(html).toContain("request.credentialId = selectedCredential.id");
    // A requested start must not be doomed by locked retained or signing
    // credentials: they go through the masked dialog before the job is
    // created, with the already-unlocked clone credential excluded.
    expect(html).toContain("Unlock credentials to start after clone");
    expect(html).toContain('"Unlock and clone"');
    expect(html).toContain("item.id !== selectedCredential.id");
    // The clone identity is never an implicit workspace grant: nothing
    // pre-fills the retained control, so an untouched form retains nothing.
    expect(html).toContain("The clone credential is never retained on its own");
    expect(html).toContain("NEVER pre-fills this control");
    expect(html).not.toContain("cloneRetainedAuth.value = selected");
    expect(html).toContain("request.retainedAuthentication = [{ credentialId: retainedCredential.id, host: retainedHostFor(retainedCredential) }]");
    expect(html).not.toContain("retainAssignment");
    expect(html).toContain('(?:[^@/:\\s]+@)?');
    expect(html).toContain('value.startsWith("git+ssh://")');
    // HTTPS hosts are normalized like the backend before token matching.
    expect(html).toContain('parsed.hostname.endsWith(".")');
    expect(html).not.toContain("at > 0");
  });

  test("resolves the retained SSH host from the same remote spellings the server parses", () => {
    const retainedHostFor = retainedHostFunction(htmlFor.clone());
    const sshKey = { type: "ssh", metadata: {} };
    const token = { type: "token", metadata: { host: "github.example.com" } };
    // A bracketed IPv6 literal survives whole — cutting it at the first
    // colon (or falling back to github.com) would commit the retained key
    // for a host the cloned origin never presents.
    for (const remote of [
      "https://GitHub.EXAMPLE.com.:443/owner/repo.git",
      "https://github.example.com:0443/owner/repo.git",
      "git@[2001:db8::1]:owner/repo.git",
      "ssh://git@[2001:db8::1]/owner/repo.git",
      "git@github.example.com:owner/repo.git",
      "ssh://git@github.example.com/owner/repo.git",
      "git@192.0.2.10:owner/repo.git",
      "git@[github.example.com]:owner/repo.git",
    ]) {
      expect(retainedHostFor(remote, sshKey)).toBe(parseCloneRemote(remote).host!);
    }
    expect(retainedHostFor("git@[2001:db8::1]:owner/repo.git", sshKey)).toBe("[2001:db8::1]");
    expect(retainedHostFor("https://github.example.com:443/owner/repo.git", sshKey)).toBe("github.example.com:443");
    // Tokens still pin their provider host, and an unusable remote keeps
    // the existing default.
    expect(retainedHostFor("git@[2001:db8::1]:owner/repo.git", token)).toBe("github.example.com");
    expect(retainedHostFor("not a remote", sshKey)).toBe("github.com");
  });

  test("matches HTTPS clone credentials without dropping explicit default ports", () => {
    const cloneCompatible = cloneCompatibleFunction(htmlFor.clone());
    const token = (host: string) => ({ enabled: true, type: "token", capabilities: ["https-git"], metadata: { host } });
    const remote = "https://GitHub.EXAMPLE.com.:0443/owner/repo.git";
    expect(cloneCompatible(token("github.example.com:443"), "https", remote)).toBe(true);
    expect(cloneCompatible(token("github.example.com"), "https", remote)).toBe(false);
    expect(cloneCompatible(token("github.example.com"), "https", "https://github.example.com/owner/repo.git")).toBe(true);
  });

  test("keeps the submitted clone form until the job succeeds", async () => {
    const html = htmlFor.clone();
    // Accepting the job must not clear the form: the same controls are what
    // finishClone re-enables for the retry after a failed job.
    const submit = html.slice(html.indexOf("cloneForm.onsubmit"), html.indexOf("cloneResponseForm.onsubmit"));
    expect(submit).toContain("sessionStorage.setItem(cloneJobStorageKey, cloneJobId)");
    for (const cleared of [
      'input.value = ""',
      'folderNameInput.value = ""',
      'cloneDisplayName.value = ""',
      'cloneRetainedAuth.value = ""',
      'cloneSigning.value = ""',
      "cloneStartAfter.checked = false",
    ]) {
      expect(submit).not.toContain(cleared);
    }
    const buildClone = cloneFinishFunction(html);
    for (const status of ["clone-failed", "register-failed", "cleanup-failed", "start-failed", "cancelled", "timed-out"]) {
      const { form, finishClone } = buildClone();
      await finishClone({ status, error: "remote hung up" });
      expect(form.url.value).toBe("https://github.com/acme/docs.git");
      expect(form.displayName.value).toBe("Docs site");
      expect(form.credential.value).toBe("cred-token");
      expect(form.retainedAuth.value).toBe("cred-key");
      expect(form.signing.value).toBe("cred-sign");
      expect(form.startAfter.checked).toBe(true);
    }
    // Only a successful terminal result clears it, including the run that
    // navigates straight into the started session.
    for (const result of [
      { status: "succeeded", workspaceId: "ws-1", running: false },
      { status: "succeeded", workspaceId: "ws-1" },
    ]) {
      const { form, opened, finishClone } = buildClone();
      await finishClone(result);
      expect([form.url.value, form.folderName.value, form.displayName.value, form.credential.value, form.retainedAuth.value, form.signing.value]).toEqual(["", "", "", "", "", ""]);
      expect(form.startAfter.checked).toBe(false);
      expect(opened).toEqual(result.running === false ? [] : ["ws-1"]);
    }
  });

  test("marks the address only when Git's answer is about it", async () => {
    const buildClone = cloneFinishFunction(htmlFor.clone());
    const problem = async (answer: string, status = "clone-failed") => {
      const { output, refused, finishClone } = buildClone();
      output.textContent = answer;
      await finishClone({ status, error: "git clone exited 128" });
      return refused;
    };
    expect(await problem("fatal: unable to access 'https://exmple.test/a/b/': Could not resolve host: exmple.test")).toEqual([expect.stringContaining("could not be found")]);
    expect(await problem("ssh: Could not resolve hostname exmple.test: Name or service not known")).toEqual([expect.stringContaining("could not be found")]);
    expect(await problem("fatal: unable to connect to 127.0.0.1:\n127.0.0.1[0: 127.0.0.1]: errno=Connection refused")).toEqual([expect.stringContaining("did not answer")]);
    expect(await problem("fatal: Unable to find remote helper for 'htps'")).toEqual([expect.stringContaining("kind of address")]);
    for (const answer of ["fatal: '/srv/none' does not appear to be a git repository", "remote: Repository not found.", "fatal: repository 'https://forge.test/a/b/' not found"]) {
      expect(await problem(answer)).toEqual([expect.stringContaining("No repository was found")]);
    }
    // A login, the disk, and what comes after the clone are not the address.
    expect(await problem("fatal: Authentication failed for 'https://forge.test/a/b/'")).toEqual([]);
    expect(await problem("fatal: write error: No space left on device")).toEqual([]);
    expect(await problem("remote: Repository not found.", "register-failed")).toEqual([]);
  });

  test("renders accessible folder management controls and a prefilled rename dialog", () => {
    const html = htmlFor.clone();
    const document = documentFor("clone");
    for (const id of [
      "new-folder-form",
      "new-folder-name",
      "new-folder-error",
      "browser-error",
      "rename-folder-dialog",
      "rename-folder-form",
      "rename-folder-name",
      "rename-folder-error",
      "rename-folder-cancel",
      "rename-folder-submit",
    ]) {
      expect(document.getElementById(id)).not.toBeNull();
    }
    expect(document.querySelector("#new-folder-name")!.closest("label")).not.toBeNull();
    expect(document.querySelector('#rename-folder-dialog[aria-labelledby="rename-folder-title"]')).not.toBeNull();
    expect(document.querySelectorAll('[role="alert"]').length).toBeGreaterThanOrEqual(4);
    expect(html).toContain('input.value = name;');
    expect(html).toContain('input.select();');
    expect(html).toContain('{ label: "Rename folder", onClick');
    expect(html).toContain('{ label: "Remove folder", className: "danger", onClick');
    expect(html).toContain('Only empty folders can be removed. This cannot be undone.');
  });

  test("posts closed folder payloads and refreshes browser and workspace state", () => {
    const html = htmlFor.clone();
    expect(html).toContain('api("/api/hub/folders/create", { parent: browsePath, name })');
    expect(html).toContain('requestFolderMutation("/api/hub/folders/rename", { path: rename.folder, name })');
    expect(html).toContain('requestFolderMutation("/api/hub/folders/remove", { path: folder })');
    expect(html).toContain('loadBrowser({ fallbackToParent: true })');
    expect(html).toContain('refreshWorkspaceState().catch(() => {})');
    expect(html).toContain('response.status === 404 && browseParent');
    expect(html).toContain("another client may have renamed or removed it");
    // A configured-but-unavailable default parent silently falls back to
    // home; the page must say so before the user onboards into home.
    expect(html).toContain('id="defaults-fallback-notice"');
    expect(html).toContain("updateDefaultsFallbackNotice(state.workspaceDefaults)");
    expect(html).toContain("is currently unavailable — showing ");
    // Folder names may legitimately carry whitespace (the rename field is
    // even pre-filled with the current basename); only emptiness is judged
    // trimmed and the submitted name keeps its whitespace.
    expect(html).toContain("const name = renameFolderName.value;");
    expect(html).toContain("const name = newFolderName.value;");
    expect(html).toContain("if (!name.trim()) { refuseField(renameFolderName,");
    expect(html).not.toContain("renameFolderName.value.trim()");
    expect(html).not.toContain("newFolderName.value.trim()");
    // Create workspace follows the same FolderName contract: trim only the
    // display label, never the directory segment the user entered.
    expect(html).toContain("folderName: createWorkspaceFolder.value,");
    expect(html).not.toContain("folderName: createWorkspaceFolder.value.trim()");
  });

  test("retries needsStop with named workspace confirmation and stop authorization", async () => {
    const calls: { path: string; body: Record<string, unknown> }[] = [];
    const confirmations: string[] = [];
    const conflict = Object.assign(new Error("workspaces are running"), {
      payload: { needsStop: true, workspaceIds: ["alpha", "nested-beta"] },
    });
    const api = async (path: string, body: Record<string, unknown>) => {
      calls.push({ path, body });
      if (calls.length === 1) throw conflict;
      return { path: "/work/team" };
    };
    const mutate = folderMutationFunction(htmlFor.clone())(api, message => {
      confirmations.push(message);
      return true;
    });

    await expect(mutate("/api/hub/folders/rename", { path: "/work/group", name: "team" })).resolves.toEqual({ path: "/work/team" });
    expect(calls).toEqual([
      { path: "/api/hub/folders/rename", body: { path: "/work/group", name: "team" } },
      { path: "/api/hub/folders/rename", body: { path: "/work/group", name: "team", stop: true } },
    ]);
    expect(confirmations[0]).toContain('"alpha", "nested-beta"');
    expect(confirmations[0]).toContain("agents and terminals will stop");
  });

  test("cancelling a needsStop prompt sends no mutation retry", async () => {
    const calls: Record<string, unknown>[] = [];
    const api = async (_path: string, body: Record<string, unknown>) => {
      calls.push(body);
      throw Object.assign(new Error("workspace is running"), {
        payload: { needsStop: true, workspaceIds: ["alpha"] },
      });
    };
    const mutate = folderMutationFunction(htmlFor.clone())(api, () => false);

    await expect(mutate("/api/hub/folders/remove", { path: "/work/alpha" })).resolves.toBeNull();
    expect(calls).toEqual([{ path: "/work/alpha" }]);
  });

  test("keeps folder controls busy through retry and exposes local actionable errors", () => {
    const html = htmlFor.clone();
    expect(html).toContain('await withBusy(button, "Creating…"');
    expect(html).toContain('await withBusy(rename.button, "Renaming…"');
    expect(html).toContain('await withBusy(button, "Removing…"');
    expect(html).toContain('Could not create "');
    expect(html).toContain('Could not rename "');
    expect(html).toContain('Could not remove "');
    expect(html).toContain('if (!result) return;');
    expect(html).toContain('renameFolderSubmit.disabled = true;');
    expect(html).toContain('if (renameFolderSubmit.disabled)');
    expect(html).toContain('event.preventDefault();');
    expect(html).toContain('.folder-browser .row { flex-wrap: wrap;');
  });
});

describe("add workspace page", () => {
  test("labels the page Add workspace and organizes three entry modes", () => {
    const html = htmlFor.clone();
    expect(html).toContain("Add workspace</a>");
    expect(html).toContain("UatuCode Hub — Add workspace");
    expect([...documentFor("clone").querySelectorAll("main .pane h2, .pane-header h2")].map(node => node.textContent)).toEqual(["Open an existing folder", "Create a workspace", "Clone a repository"]);
    expect(html).toContain("Open a folder that is already on this machine, create a new one, or clone a repository.");
    const document = documentFor("clone");
    expect(document.getElementById("create-workspace-open")).not.toBeNull();
    expect(document.getElementById("add-workspace-dialog")).not.toBeNull();
    expect(document.getElementById("clone-form")).not.toBeNull();
  });

  test("the existing-folder dialog carries name, path, credentials, and both add actions", () => {
    const html = htmlFor.clone();
    const document = documentFor("clone");
    for (const id of [
      "add-workspace-path", "add-workspace-name", "add-workspace-auth", "add-workspace-host",
      "add-workspace-signing", "add-workspace-error", "add-workspace-cancel", "add-workspace-only", "add-workspace-submit",
    ]) {
      expect(document.getElementById(id)).not.toBeNull();
    }
    expect(document.querySelector('#add-workspace-dialog[aria-labelledby="add-workspace-title"]')).not.toBeNull();
    expect(document.getElementById("add-workspace-submit")?.textContent).toBe("Add and open");
    expect(document.getElementById("add-workspace-only")?.textContent).toBe("Add stopped");
    // The display name prefills from the folder basename and stays editable.
    expect(html).toContain("addWorkspaceName.value = name;");
    expect(html).toContain("addWorkspaceName.select();");
    // Add stopped commits it stopped; Add and open carries the start
    // intent through the same lifecycle-protected request (after the
    // masked unlock for locked selected credentials) — a separate start
    // after the commit could target an entry another client already forgot.
    expect(html).toContain('api("/api/hub/workspaces/configure", request)');
    expect(html).toContain("if (start) request.start = true;");
    expect(html).toContain("addWorkspace(addWorkspaceSubmit, true)");
    expect(html).toContain("Unlock credentials to start the workspace");
    expect(html).toContain("openSession(result.workspace.id)");
    expect(html).toContain("result.recoveryRequired");
    // Cancellation is mutation-free and errors preserve the form.
    expect(html).toContain("Cancellation is mutation-free: nothing was sent.");
    expect(html).toContain("setLocalError(addWorkspaceError, error.message)");
  });

  test("the create-workspace dialog links names until edited and reports retained folders", () => {
    const html = htmlFor.clone();
    const document = documentFor("clone");
    for (const id of [
      "create-workspace-parent", "create-workspace-folder", "create-workspace-name",
      "create-workspace-auth", "create-workspace-signing", "create-workspace-error", "create-workspace-submit",
    ]) {
      expect(document.getElementById(id)).not.toBeNull();
    }
    expect(html).toContain("if (createNameLinked) createWorkspaceName.value = createWorkspaceFolder.value;");
    expect(html).toContain('api("/api/hub/workspaces/create"');
    expect(html).toContain("“Create stopped” adds the workspace without starting it.");
    expect(html).toContain('Use "Add workspace" on the retained folder to finish adding it.');
    expect(html).toContain("setCreateWorkspaceBusy(true)");
  });

  test("browser rows are lifecycle-aware with display-name detail", () => {
    const html = htmlFor.clone();
    expect(html).toContain('label: "Open"');
    expect(html).toContain('label: "Start and open"');
    expect(html).toContain('label: "Add workspace"');
    expect(html).toContain('dir.running ? "running" : "stopped"');
    expect(html).toContain("'workspace \"' + dir.displayName + '\"'");
  });
});

describe("settings page", () => {
  test("manages the default workspace parent with fallback explanation", () => {
    const html = htmlFor.settings();
    const document = documentFor("settings");
    for (const id of ["workspace-defaults-form", "workspace-defaults-parent", "workspace-defaults-clear", "workspace-defaults-status", "workspace-defaults-error"]) {
      expect(document.getElementById(id)).not.toBeNull();
    }
    expect(html).toContain('api("/api/hub/settings/workspace-defaults", { defaultWorkspaceParent: value })');
    expect(html).toContain('api("/api/hub/settings/workspace-defaults", { defaultWorkspaceParent: null })');
    expect(html).toContain("const value = input.value;");
    expect(html).toContain("if (!value.trim())");
    expect(html).not.toContain("const value = input.value.trim()");
    expect(html).toContain("is currently unavailable; Add workspace falls back to");
    expect(html).toContain("Workspaces can still be added from anywhere.");
  });

  test("shares the dismissible shared-UID advisory with clone", () => {
    const alice = htmlFor.settings();
    const bob = settingsPage("bob");
    expect(alice).toContain("uatu.hub.notice.shared-uid-v1:YWxpY2U");
    expect(htmlFor.clone()).toContain("uatu.hub.notice.shared-uid-v1:YWxpY2U");
    expect(bob).toContain("uatu.hub.notice.shared-uid-v1:Ym9i");
    expect(settingsPage('</script><script id="injected">')).not.toContain('<script id="injected">');
    expect(loginPage()).not.toContain("shared-uid-v1");
  });

  test("renders masked credential forms, tools, assignments, and devices", () => {
    const html = htmlFor.settings();
    const document = documentFor("settings");
    for (const id of ["ssh-generate-form", "ssh-import-form", "openpgp-generate-form", "openpgp-import-form", "token-form", "credentials-pane", "credential-tools", "devices"]) {
      expect(document.getElementById(id)).not.toBeNull();
    }
    const secrets = [...document.querySelectorAll<HTMLInputElement>('input[type="password"]')];
    expect(secrets.length).toBeGreaterThanOrEqual(4);
    expect(secrets.every(input => input.value === "" && !input.hasAttribute("value"))).toBe(true);
    expect([...document.querySelectorAll("textarea")].every(input => input.textContent === "")).toBe(true);
    expect(document.querySelector('#ssh-import-form input[type="file"][name="privateKeyFile"]')).not.toBeNull();
    expect(document.querySelector("#ssh-import-form .paste-option textarea[name=privateKey]")).not.toBeNull();
    for (const id of ["ssh-private-key", "openpgp-private-key"]) {
      expect(document.querySelector(`#${id}.secret-paste-masked`)).not.toBeNull();
      const reveal = document.querySelector(`[data-reveal-secret="${id}"]`);
      expect(reveal?.textContent).toBe("Reveal");
      expect(reveal?.getAttribute("aria-controls")).toBe(id);
      expect(reveal?.getAttribute("aria-pressed")).toBe("false");
    }
    expect(document.getElementById("workspace-credential-assignments")).not.toBeNull();
    expect(document.querySelector("details.workspace-credential-section")?.hasAttribute("open")).toBe(false);
    expect(document.querySelectorAll("[data-form-error][role=alert]").length).toBe(5);
    expect(html).toContain("Copy public key");
    expect(html).toContain('else if (credential.type === "ssh")');
    expect(document.querySelector("[data-shared-uid-details]")?.textContent).toBe(LOCAL_CREDENTIAL_ASSIGNMENT_WARNING);
  });

  test("credential card raises the restart notice on a running row whose policy owner the assignment names", () => {
    const parent = { id: "repo", displayName: "Repo", credentialAssignments: { authentication: [], signing: [] } };
    const child = {
      id: "child", parentId: "repo", branch: "feature/x", credentialRestartRequired: true,
      credentialAssignments: { authentication: [], signing: [] },
    };
    const credential = {
      id: "token-a", name: "Parent token", type: "token", enabled: true, capabilities: ["https-git"],
      metadata: { host: "github.com" },
      readiness: [{ layer: "credential", status: "ready", message: "The token credential is available." }],
      assignments: [{ workspaceId: "repo", credentialId: "token-a", role: "authentication", host: "github.com" }],
    };
    const notice = (workspaces: unknown[]) => {
      const card = settingsCredentialHarness(workspaces).credentialCard(credential);
      // #305: the notice sits in the card's always-visible summary, not in
      // its collapsed body, so a replacement is never silent.
      return card.querySelector("summary .restart-required")?.textContent ?? null;
    };
    // The server flags the RUNNING child; the assignment names its parent.
    expect(notice([parent, child])).toBe("Restart required: restart feature/x to apply the credential change.");
    // A flagged row governed by some other policy owner, and an unflagged
    // child, both leave the card quiet.
    expect(notice([parent, { ...child, parentId: "elsewhere" }])).toBeNull();
    expect(notice([parent, { ...child, credentialRestartRequired: false }])).toBeNull();
  });

  // #305: replacing a workspace's credentials in the assignment form, while
  // the workspace (or a linked worktree inheriting its policy) runs, marks
  // that workspace's row with the sessions to restart.
  test("workspace assignment rows name the running sessions a credential change needs restarted", () => {
    const none = { authentication: [], signing: [] };
    const workspaces = [
      { id: "repo", displayName: "Repo", path: "/src/repo", running: true, credentialRestartRequired: true, credentialAssignments: none },
      { id: "child", parentId: "repo", branch: "feature/x", path: "/src/child", running: true, credentialRestartRequired: true, credentialAssignments: none },
      { id: "steady", displayName: "Steady", path: "/src/steady", running: true, credentialRestartRequired: false, credentialAssignments: none },
    ];
    const credential = (id: string, workspaceId: string) => ({
      id, name: id, type: "token", enabled: true, capabilities: ["https-git"], metadata: { host: "github.com" }, readiness: [],
      assignments: [{ workspaceId, credentialId: id, role: "authentication", host: "github.com" }],
    });
    const { document, renderWorkspaceAssignments } = settingsCredentialHarness(workspaces, [credential("token-b", "repo"), credential("token-s", "steady")]);
    renderWorkspaceAssignments();
    const notices = [...document.querySelectorAll("#workspace-credential-assignments .assignment-row")].map(row => [
      row.querySelector("strong")!.textContent,
      row.querySelector(".restart-required")?.textContent ?? null,
    ]);
    expect(notices).toEqual([
      ["Repo", "Restart required: restart Repo, feature/x to apply the credential change."],
      ["Steady", null],
    ]);
  });

  // Removing the last credential leaves no assignment, yet the running session
  // still holds the old projection: the policy owner's row stays with the notice.
  test("workspace assignment rows stay after the last credential is removed while a session needs a restart", () => {
    const none = { authentication: [], signing: [] };
    const workspaces = [
      { id: "repo", displayName: "Repo", path: "/src/repo", running: false, credentialRestartRequired: false, credentialAssignments: none },
      { id: "child", parentId: "repo", branch: "feature/x", path: "/src/child", running: true, credentialRestartRequired: true, credentialAssignments: none },
      { id: "steady", displayName: "Steady", path: "/src/steady", running: true, credentialRestartRequired: false, credentialAssignments: none },
    ];
    const { document, renderWorkspaceAssignments } = settingsCredentialHarness(workspaces, []);
    renderWorkspaceAssignments();
    const rows = [...document.querySelectorAll("#workspace-credential-assignments .assignment-row")].map(row => [
      row.querySelector("strong")!.textContent,
      row.querySelector(".restart-required")?.textContent ?? null,
    ]);
    expect(rows).toEqual([["Repo", "Restart required: restart feature/x to apply the credential change."]]);
  });

  test("preserves lifecycle actions, tool probes, and responsive controls", () => {
    const html = htmlFor.settings();
    for (const action of ["unlock", "lock", "enable", "disable", "assign", "unassign", "test", "delete"]) {
      expect(html).toContain(action);
    }
    expect(html).toContain('askConfirm({ title: \'Delete credential "\'');
    expect(html).toContain("{ confirm: true, unassign: assigned }");
    expect(html).toContain("Disabling this provider CLI token may stop running workspaces that still use it, with their agents and terminals.");
    expect(html).toContain("This may stop running workspaces that still use the token, with their agents and terminals.");
    expect(html).toContain('toolPath + "/" + encodeURIComponent(tool.tool) + "/test"');
    expect(html).toContain('const card = el("details", "credential-card")');
    expect(html).toContain("openCredentialIds.has(credential.id)");
    expect(html).toContain("Assign selected");
    expect(html).toContain("Selected credentials replace the current defaults");
    expect(html).toContain('"/credential-assignments"');
    expect(html).toContain("authentication: { credentialId: authentication.value");
    expect(html).not.toContain("authenticationAssigned");
    expect(html).not.toContain("previousAuthentication");
    expect(html).toContain('host.disabled = !selected');
    expect(html).toContain('value === "github-cli" || value === "gitlab-cli"');
    expect(html).toContain("Authentication host");
    expect(html).toContain("No workspace credentials assigned.");
    expect(html).toContain("workspaceAssignmentEntries");
    expect(html).toContain("removeWorkspaceAssignment(entry, workspace, remove, actionError)");
    expect(html).toContain('{ host: entry.assignment.host }');
    expect(html).toContain("and remove its ");
    expect(html).toContain("Its agents and terminals will stop.");
    // Stop-and-remove is one request: the server runs the unassignment
    // inside the stop lifecycle instead of the page issuing two racy POSTs.
    expect(html).toContain('role: entry.assignment.role, stop: true');
    expect(html).not.toContain('/sessions/" + encodeURIComponent(workspace.id) + "/stop');
    expect(html).not.toContain("Continue with this assignment?");
    expect(html).toContain("Choose exactly one private key source");
    expect(html).toContain("file.size > 1024 * 1024");
    expect(html).toContain("const body = await buildBody(data, form)");
    expect(html).toContain('classList.toggle("secret-paste-masked")');
    expect(html).toContain('input[type="file"]');
    expect(html).toContain('toolError.setAttribute("role", "alert")');
    expect(html).not.toContain('showError("")');
    expect(html).toContain("@container (max-width: 30rem)");
    expect(html).not.toMatch(/least[- ]privilege|credential isolation|isolated credential/i);
  });
});

describe("stopped session page", () => {
  test("titles by display name and offers Start, Dashboard and Settings for registered workspaces", () => {
    const html = stoppedSessionPage("payments-service", true, "Payments API");
    expect(html).toContain("<strong>Payments API</strong>");
    expect(html).toContain('id="stopped-start"');
    const document = parseHTML(html).document;
    expect([...document.querySelectorAll("a.button")].map(node => node.textContent)).toEqual(["Dashboard", "Settings"]);
    expect(html).not.toContain("Assign credentials");
    // Without credentials it says so, as the dashboard's row does, and links
    // to the assignment form; starting asks nothing.
    const unassigned = parseHTML(stoppedSessionPage("child", true, "Child", undefined, "parent")).document;
    expect(unassigned.querySelector("p a")!.getAttribute("href")).toBe("/settings?assign=parent#workspace-assignments");
    expect(unassigned.querySelector("#stopped-start")).not.toBeNull();
    expect(html).toContain('"/api/hub/sessions/payments-service/start"');
    expect(html).not.toContain("<strong>payments-service</strong>");
    // A locked-credential rejection routes to the dashboard's masked
    // unlock flow instead of dead-ending on this page.
    expect(html).toContain("/locked|unlock/i.test(error.message)");
    expect(html).toContain('location.href = "/"');
  });

  test("an unregistered id only links back to the dashboard", () => {
    const html = stoppedSessionPage("gone", false);
    expect(html).toContain("<strong>gone</strong>");
    expect(html).not.toContain('id="stopped-start"');
    expect(html).toContain('href="/"');
  });

  test("escapes display names and ids, including inside the Back-return script", () => {
    const html = stoppedSessionPage("x", true, "</script><script>alert(1)</script>", { user: "alice", path: "/tmp/x" });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain(JSON.stringify(`uatu.hub.return-v1:${Buffer.from("alice").toString("base64url")}`));
  });
});

// Item D: the worktree confirmation is rendered by the inlined dialog module
// on the dashboard exactly as in the SPA, so the Hub's own pages must define
// the success tint it uses — otherwise the dashboard falls back to a literal
// light green in dark mode.
describe("the Hub's shared style carries the success palette the confirmation uses", () => {
  test("--success-soft and --success-strong are defined for both colour schemes", () => {
    const html = htmlFor.dashboard();
    expect(html).toContain("--success-soft: light-dark(#dafbe1, #12261e);");
    expect(html).toContain("--success-strong: light-dark(#1a7f37, #3fb950);");
    expect(html).toContain("background:var(--success-soft,#dafbe1)");
  });
});
