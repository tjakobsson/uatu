// Terminal state across workspace navigation, through a REAL hub
// (fix-terminal-workspace-navigation). The reported flow: select a
// workspace from the switcher — even the one already open — and the
// terminal is gone, its shell behind a Take over action. Every test here
// drives `/s/<id>/` traffic through the hub's proxy and bridge, with two
// workspaces registered, and tells the SAME shell from a replacement by a
// variable set in it: `echo got_${NAME}_end` prints the value in the shell
// that set it and nothing in a fresh one.
//
// Each test also saves a lifecycle trace as evidence: page lifecycle events,
// terminal WebSocket open/close (with codes), the workspace-scoped terminal
// storage, and the child's inventory, plus browser and app versions. The
// trace is appended to sessionStorage so it survives a same-tab navigation.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { captureScreenshot, saveEvidence } from "./evidence";
import { expect, openWorkspaceSwitcher, openSessionTab, test, type HubE2EInfo, type HubE2EWorkspace } from "./hub-fixtures";
import { openTerminal, paneHost, typeInTerminal, waitForShell } from "./terminal-helpers";
import { RECOVERY_BUDGET_MS, RECOVERY_MAX_DELAY_MS } from "../../src/terminal/recovery";
import type { BrowserContext, Page, TestInfo } from "@playwright/test";

const appVersion = (JSON.parse(readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json"), "utf8")) as { version: string }).version;

test.use({ hubWorkspaces: ["alpha", "beta"] });

type Inventory = { id: string; attached: boolean }[];

const TRACE_KEY = "__uatuTerminalTrace";

// Installed before any page script: records lifecycle events and every
// terminal WebSocket's open/close into sessionStorage, where a same-tab
// navigation cannot lose it.
async function installTrace(context: BrowserContext): Promise<void> {
  await context.addInitScript((key: string) => {
    const record = (entry: Record<string, unknown>) => {
      try {
        const existing = JSON.parse(window.sessionStorage.getItem(key) ?? "[]") as unknown[];
        existing.push({ t: Date.now(), href: location.href, ...entry });
        window.sessionStorage.setItem(key, JSON.stringify(existing));
      } catch {
        // Storage unavailable — the trace is evidence, not a dependency.
      }
    };
    record({ event: "document-start", visibility: document.visibilityState });
    window.addEventListener("pagehide", event => record({ event: "pagehide", persisted: (event as PageTransitionEvent).persisted }));
    window.addEventListener("pageshow", event => record({ event: "pageshow", persisted: (event as PageTransitionEvent).persisted }));
    document.addEventListener("visibilitychange", () => record({ event: "visibilitychange", visibility: document.visibilityState }));
    const Native = window.WebSocket;
    let serial = 0;
    const Wrapped = function (this: WebSocket, url: string | URL, protocols?: string | string[]) {
      const socket = new Native(url, protocols);
      const text = String(url);
      if (text.includes("/api/terminal")) {
        const id = ++serial;
        const sessionId = new URL(text).searchParams.get("sessionId");
        record({ event: "ws-new", ws: id, sessionId, takeover: new URL(text).searchParams.get("takeover") === "1" });
        socket.addEventListener("open", () => record({ event: "ws-open", ws: id, sessionId }));
        socket.addEventListener("close", event => record({ event: "ws-close", ws: id, sessionId, code: event.code, reason: event.reason }));
        const close = socket.close.bind(socket);
        socket.close = (code?: number, reason?: string) => {
          record({ event: "ws-close-called", ws: id, sessionId, code, reason });
          close(code, reason);
        };
      }
      return socket;
    } as unknown as typeof WebSocket;
    Wrapped.prototype = Native.prototype;
    for (const name of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"] as const) {
      Object.defineProperty(Wrapped, name, { value: Native[name] });
    }
    window.WebSocket = Wrapped;
  }, TRACE_KEY);
}

function readTrace(page: Page): Promise<unknown[]> {
  return page.evaluate(key => JSON.parse(window.sessionStorage.getItem(key) ?? "[]") as unknown[], TRACE_KEY);
}

// The workspace-scoped terminal keys in this tab's session storage.
function scopedTerminalStorage(page: Page): Promise<Record<string, string>> {
  return page.evaluate(() => {
    const out: Record<string, string> = {};
    for (let index = 0; index < window.sessionStorage.length; index += 1) {
      const key = window.sessionStorage.key(index)!;
      if (key.startsWith("uatu:presentation:v1:") && key.includes("terminal")) out[key] = window.sessionStorage.getItem(key)!;
    }
    return out;
  });
}

async function inventory(context: BrowserContext, workspace: HubE2EWorkspace): Promise<Inventory> {
  const response = await context.request.get(`${workspace.sessionUrl}api/terminal/sessions`);
  expect(response.ok()).toBe(true);
  return ((await response.json()) as { sessions: Inventory }).sessions;
}

async function armCloseDelay(workspace: HubE2EWorkspace, ms: number): Promise<void> {
  const response = await fetch(`${workspace.childOrigin}/s/${workspace.id}/__e2e/terminal-close-delay`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ms }),
  });
  expect(response.ok).toBe(true);
}

// Hold every terminal socket close in the child until `releaseCloses`: the
// departing holder keeps the PTY for exactly as long as the test decides,
// not for a timer that a slow reload can outlast.
async function holdCloses(workspace: HubE2EWorkspace): Promise<void> {
  const response = await fetch(`${workspace.childOrigin}/s/${workspace.id}/__e2e/terminal-close-delay`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hold: true }),
  });
  expect(response.ok).toBe(true);
}

async function releaseCloses(workspace: HubE2EWorkspace): Promise<void> {
  const response = await fetch(`${workspace.childOrigin}/s/${workspace.id}/__e2e/terminal-close-delay`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ release: true }),
  });
  expect(response.ok).toBe(true);
}

// Held socket closes the child has yet to process.
async function heldCloses(workspace: HubE2EWorkspace): Promise<number> {
  const response = await fetch(`${workspace.childOrigin}/s/${workspace.id}/__e2e/terminal-close-delay`);
  expect(response.ok).toBe(true);
  return ((await response.json()) as { pending: number }).pending;
}

async function saveTrace(page: Page, context: BrowserContext, workspace: HubE2EWorkspace, testInfo: TestInfo, name: string): Promise<void> {
  const report = {
    test: testInfo.title,
    status: testInfo.status,
    browser: `${page.context().browser()?.browserType().name()} ${page.context().browser()?.version()}`,
    app: appVersion,
    workspace: workspace.id,
    finalUrl: page.url(),
    terminalPanelHidden: await page.locator("#terminal-panel").isHidden(),
    paneSessionIds: await paneSessionIds(page),
    storage: await scopedTerminalStorage(page),
    inventory: await inventory(context, workspace),
    trace: await readTrace(page),
  };
  await saveEvidence(testInfo, `terminal-navigation-trace-${name}.json`, JSON.stringify(report, null, 2));
}

function paneSessionIds(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>(".terminal-pane[data-session-id]")].map(pane => pane.dataset.sessionId!),
  );
}

async function typeLine(page: Page, paneIndex: number, line: string): Promise<void> {
  await typeInTerminal(page, line, paneIndex);
}

async function expectShellValue(page: Page, paneIndex: number, name: string, value: string): Promise<void> {
  await typeLine(page, paneIndex, `echo got_\${${name}}_end`);
  await expect(paneHost(page, paneIndex)).toContainText(`got_${value}_end`);
}

// A restored pane paints its previous screen before the reattached socket
// is live, so a non-empty screen proves nothing: each pane waits for its
// shell to answer.
async function expectTerminalRestored(page: Page, paneCount: number): Promise<void> {
  await expect(page.locator("#terminal-panel")).toBeVisible();
  await expect(page.locator(".terminal-pane-host .xterm")).toHaveCount(paneCount);
  await expect(page.locator(".terminal-taken, .terminal-occupied, .terminal-picker, .terminal-auth")).toHaveCount(0);
  for (let index = 0; index < paneCount; index += 1) await waitForShell(page, index);
}

async function openSwitcher(page: Page): Promise<void> {
  await expect(page.locator("#hub-control")).toBeVisible();
  await openWorkspaceSwitcher(page);
}

function menuEntry(page: Page, workspaceId: string) {
  return page.locator(`#hub-menu .hub-menu-item[data-workspace-id="${workspaceId}"]`);
}

async function switchTo(page: Page, workspace: HubE2EWorkspace): Promise<void> {
  await openSwitcher(page);
  await menuEntry(page, workspace.id).click();
  // The SPA rewrites the entry to the document it opened, so the session
  // URL is a prefix of what the page ends on.
  await expect(page).toHaveURL(sessionUrlPattern(workspace));
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
}

function sessionUrlPattern(workspace: HubE2EWorkspace): RegExp {
  return new RegExp(`^${workspace.sessionUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);
}

function byId(hub: HubE2EInfo, id: string): HubE2EWorkspace {
  return hub.workspaces.find(workspace => workspace.id === id)!;
}

// The hub and its children are worker-scoped; hub-fixtures' per-test reset
// restarts every child, so each test starts with no shells in either
// workspace and no held close.
test.beforeEach(async ({ hubContext }) => {
  await installTrace(hubContext);
});

// The trace is evidence of the lifecycle whether the test passed or not, so
// it is saved after every test for each page still open, named by the
// workspace the page ended on.
test.afterEach(async ({ hub, hubContext }, testInfo) => {
  for (const [index, page] of hubContext.pages().entries()) {
    if (page.isClosed()) continue;
    const id = /\/s\/([^/]+)\//.exec(page.url())?.[1];
    const workspace = id ? hub.workspaces.find(candidate => candidate.id === id) : undefined;
    if (!workspace) continue;
    await saveTrace(page, hubContext, workspace, testInfo, `page-${index + 1}`);
  }
});

test.describe("terminal survives workspace navigation through the hub", () => {
  test("opening and closing the switcher keeps the page, its panes, and its shells", async ({ hub, hubContext }, testInfo) => {
    const alpha = byId(hub, "alpha");
    const page = await openSessionTab(hubContext, alpha);
    await openTerminal(page);
    await typeLine(page, 0, "UATU_NAV=same_page");
    const url = page.url();
    const paneIds = await paneSessionIds(page);
    expect(paneIds).toHaveLength(1);
    await page.evaluate(() => { (window as unknown as { __uatuMarker: string }).__uatuMarker = "original document"; });

    // The current workspace is the switcher's status card, not a row: there
    // is nothing to activate that could replace this page.
    await openSwitcher(page);
    await expect(menuEntry(page, "alpha")).toHaveCount(0);
    await expect(page.locator("#switcher-status")).toContainText("alpha");
    await page.keyboard.press("Escape");

    // No navigation: the same document, the same URL, the switcher closed.
    await expect(page.locator("#hub-menu")).toBeHidden();
    expect(page.url()).toBe(url);
    expect(await page.evaluate(() => (window as unknown as { __uatuMarker?: string }).__uatuMarker)).toBe("original document");
    expect(await paneSessionIds(page)).toEqual(paneIds);
    await expect(page.locator("#terminal-panel")).toBeVisible();
    await expect(page.locator(".terminal-taken, .terminal-occupied")).toHaveCount(0);
    await expectShellValue(page, 0, "UATU_NAV", "same_page");
    const sessions = await inventory(hubContext, alpha);
    expect(sessions.map(session => session.id)).toEqual(paneIds);
    expect(sessions[0]!.attached).toBe(true);
  });

  test("an explicit new-tab gesture on another checkout opens it there and leaves this page intact", async ({ hub, hubContext }) => {
    const alpha = byId(hub, "alpha");
    const beta = byId(hub, "beta");
    const page = await openSessionTab(hubContext, alpha);
    await openTerminal(page);
    await typeLine(page, 0, "UATU_NAV=still_here");
    const paneIds = await paneSessionIds(page);

    await openSwitcher(page);
    // Short and explicit: the gesture opens the tab at once or not at all.
    const opened = hubContext.waitForEvent("page", { timeout: 5_000 });
    await menuEntry(page, "beta").click({ modifiers: ["ControlOrMeta"] });
    const other = await opened;
    // The SPA rewrites the entry to the document it opened, so the session
    // URL is a prefix of what the tab ends on.
    await expect(other).toHaveURL(sessionUrlPattern(beta));
    // The new tab is its own document with no pane references: it must not
    // claim this tab's shell.
    await expect(other.locator("#connection-state .connection-label")).toHaveText("Connected");
    await expect(other.locator("#terminal-panel")).toBeHidden();

    // The switcher is modal and stays open on this page; close it before
    // typing into the shell again.
    await page.bringToFront();
    await page.keyboard.press("Escape");
    await expect(page.locator("#hub-menu")).toBeHidden();
    expect(await paneSessionIds(page)).toEqual(paneIds);
    await expectShellValue(page, 0, "UATU_NAV", "still_here");
    await other.close();
  });

  test("a round trip through another workspace restores both panes and leaves the other workspace's terminal hidden", async ({ hub, hubContext }, testInfo) => {
    const alpha = byId(hub, "alpha");
    const beta = byId(hub, "beta");
    const page = await openSessionTab(hubContext, alpha);
    await openTerminal(page);
    await page.locator("#terminal-split").click();
    await expect(page.locator(".terminal-pane-host .xterm")).toHaveCount(2);
    await waitForShell(page, 1);
    await typeLine(page, 0, "UATU_PANE=first");
    await typeLine(page, 1, "UATU_PANE=second");
    // A layout preference that must still be in effect afterwards.
    await page.locator("#terminal-dock-toggle").click();
    await expect(page.locator("#terminal-panel")).toHaveAttribute("data-dock", "right");
    const paneIds = await paneSessionIds(page);
    expect(paneIds).toHaveLength(2);
    expect(await inventory(hubContext, alpha)).toHaveLength(2);

    await switchTo(page, beta);
    await expect(page.locator("#terminal-panel")).toBeHidden();
    expect(await inventory(hubContext, beta)).toHaveLength(0);

    await switchTo(page, alpha);
    await expectTerminalRestored(page, 2);
    expect(await paneSessionIds(page)).toEqual(paneIds);
    await expect(page.locator("#terminal-panel")).toHaveAttribute("data-dock", "right");
    await expectShellValue(page, 0, "UATU_PANE", "first");
    await expectShellValue(page, 1, "UATU_PANE", "second");
    const sessions = await inventory(hubContext, alpha);
    expect(sessions.map(session => session.id).sort()).toEqual([...paneIds].sort());
    expect(sessions.every(session => session.attached)).toBe(true);
    expect(await inventory(hubContext, beta)).toHaveLength(0);
  });

  test("reload restores the same shells without a takeover action", async ({ hub, hubContext }, testInfo) => {
    const alpha = byId(hub, "alpha");
    const page = await openSessionTab(hubContext, alpha);
    await openTerminal(page);
    await typeLine(page, 0, "UATU_RELOAD=survived");
    const paneIds = await paneSessionIds(page);

    await page.reload();
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    await expectTerminalRestored(page, 1);
    expect(await paneSessionIds(page)).toEqual(paneIds);
    await expectShellValue(page, 0, "UATU_RELOAD", "survived");
    expect(await inventory(hubContext, alpha)).toHaveLength(1);
  });

  test("browser back and forward restore each workspace's own terminal state", async ({ hub, hubContext }, testInfo) => {
    const alpha = byId(hub, "alpha");
    const beta = byId(hub, "beta");
    const page = await openSessionTab(hubContext, alpha);
    await openTerminal(page);
    await typeLine(page, 0, "UATU_HISTORY=alpha_shell");
    const paneIds = await paneSessionIds(page);
    const alphaUrl = page.url();

    await switchTo(page, beta);
    await expect(page.locator("#terminal-panel")).toBeHidden();
    const betaUrl = page.url();

    await page.goBack();
    await expect(page).toHaveURL(alphaUrl);
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    await expectTerminalRestored(page, 1);
    expect(await paneSessionIds(page)).toEqual(paneIds);
    await expectShellValue(page, 0, "UATU_HISTORY", "alpha_shell");

    await page.goForward();
    await expect(page).toHaveURL(betaUrl);
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    await expect(page.locator("#terminal-panel")).toBeHidden();
    expect(await inventory(hubContext, beta)).toHaveLength(0);

    await page.goBack();
    await expect(page).toHaveURL(alphaUrl);
    await expectTerminalRestored(page, 1);
    expect(await paneSessionIds(page)).toEqual(paneIds);
    expect(await inventory(hubContext, alpha)).toHaveLength(1);
  });

  test("a departing holder released late is reattached within the recovery window, not taken over", async ({ hub, hubContext }, testInfo) => {
    const alpha = byId(hub, "alpha");
    const page = await openSessionTab(hubContext, alpha);
    await openTerminal(page);
    await typeLine(page, 0, "UATU_LATE=released_late");
    const paneIds = await paneSessionIds(page);

    // The child holds the departing socket's close until the test releases
    // it: the replacement page attaches into a PTY still held by its
    // predecessor, however long the reload takes.
    //
    // What is measured is the product's recovery window: a release within
    // RECOVERY_BUDGET_MS of the refused attach must end in a reattach. So the
    // release comes as soon as the pane is seen reconciling against a close
    // still held; only the evidence screenshot sits inside the window, and
    // every other wait comes after it.
    await holdCloses(alpha);
    try {
      await page.reload();
      // While the departing holder is still being processed the pane stays
      // visible, reconciling, and says so.
      await expect(page.locator(".terminal-pane[data-state=\"recovering\"] .terminal-pane-status")).toBeVisible();
      expect(await heldCloses(alpha)).toBeGreaterThan(0);
      await captureScreenshot(page, testInfo, "terminal-reconnecting");
    } finally {
      // The late release: the departing holder lets go now.
      await releaseCloses(alpha);
    }
    await expect.poll(() => heldCloses(alpha)).toBe(0);
    // The run's verdict rather than a moment before it: reattached, not
    // settled as occupied or unreachable.
    await expect(page.locator(".terminal-pane")).toHaveAttribute("data-state", "ready");
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    await expectTerminalRestored(page, 1);
    expect(await paneSessionIds(page)).toEqual(paneIds);
    // The same shell (its variable survives) through ordinary attaches only:
    // no socket of this page ever asked to take the shell over.
    await expectShellValue(page, 0, "UATU_LATE", "released_late");
    const takeovers = (await readTrace(page)).filter(entry => (entry as { event?: string; takeover?: boolean }).event === "ws-new"
      && (entry as { takeover?: boolean }).takeover === true);
    expect(takeovers).toEqual([]);
    const sessions = await inventory(hubContext, alpha);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.attached).toBe(true);
  });

  test("a shell another window holds is offered for explicit takeover after the recovery window", async ({ hub, hubContext }, testInfo) => {
    const alpha = byId(hub, "alpha");
    const page = await openSessionTab(hubContext, alpha);
    await openTerminal(page);
    await typeLine(page, 0, "UATU_OWNER=first_window");
    const paneIds = await paneSessionIds(page);

    // A second window takes the shell over explicitly.
    const other = await openSessionTab(hubContext, alpha);
    await other.locator("#terminal-toggle").click();
    await expect(other.locator(".terminal-picker")).toBeVisible();
    await other.locator(".terminal-picker-attach").first().click();
    await expect(other.locator(".terminal-pane-host .xterm").first()).toBeVisible();
    await expect(page.locator(".terminal-taken")).toBeVisible();

    // The first window reloads onto its saved reference. The holder is real,
    // so recovery ends in an explicit choice — never a silent reclaim.
    await page.reload();
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    await expect(page.locator("#terminal-panel")).toBeVisible();
    await expect(page.locator(".terminal-occupied")).toBeVisible({ timeout: 15_000 });
    await expect(page.locator(".terminal-occupied-takeover")).toBeVisible();
    await captureScreenshot(page, testInfo, "terminal-occupied");
    await expect(other.locator(".terminal-taken")).toHaveCount(0);
    expect(await inventory(hubContext, alpha)).toEqual([{ id: paneIds[0]!, attached: true, createdAt: expect.any(Number), cols: expect.any(Number), rows: expect.any(Number), label: expect.any(String) }]);

    // Explicit takeover moves it back; the other window parks with Take back.
    // The card goes with the attach: the terminal is the pane's whole surface.
    await page.locator(".terminal-occupied-takeover").click();
    await expect(page.locator(".terminal-pane-host .xterm").first()).toBeVisible();
    await expect(page.locator(".terminal-occupied")).toHaveCount(0);
    await waitForShell(page, 0);
    await expectShellValue(page, 0, "UATU_OWNER", "first_window");
    await expect(other.locator(".terminal-taken")).toBeVisible();
    await other.close();
  });

  test("an exited shell is reported as ended with a way to open a new one, not offered for takeover", async ({ hub, hubContext }, testInfo) => {
    const alpha = byId(hub, "alpha");
    const page = await openSessionTab(hubContext, alpha);
    await openTerminal(page);
    await typeLine(page, 0, "exit");
    await expect(page.locator(".terminal-ended")).toBeVisible();
    await captureScreenshot(page, testInfo, "terminal-ended");
    await expect(page.locator("#terminal-panel")).toBeVisible();
    await expect(page.locator(".terminal-taken, .terminal-occupied")).toHaveCount(0);
    expect(await inventory(hubContext, alpha)).toHaveLength(0);

    await page.locator(".terminal-ended-new").click();
    await waitForShell(page, 0);
    expect(await inventory(hubContext, alpha)).toHaveLength(1);
  });

  test("a duplicated tab's copied pane reference does not bypass explicit takeover", async ({ hub, hubContext }) => {
    const alpha = byId(hub, "alpha");
    const page = await openSessionTab(hubContext, alpha);
    await openTerminal(page);
    await typeLine(page, 0, "UATU_DUP=original_tab");
    const paneIds = await paneSessionIds(page);
    const copied = await page.evaluate(() => {
      const out: Record<string, string> = {};
      for (let index = 0; index < window.sessionStorage.length; index += 1) {
        const key = window.sessionStorage.key(index)!;
        if (key.startsWith("uatu:presentation:v1:")) out[key] = window.sessionStorage.getItem(key)!;
      }
      return out;
    });

    // A duplicated tab carries the original's session storage — visibility
    // and pane records included. Its reference is a hint, never ownership:
    // the original keeps the shell, and the copy parks on the explicit
    // choice.
    const duplicate = await hubContext.newPage();
    await duplicate.goto(alpha.sessionUrl);
    await expect(duplicate.locator("#connection-state .connection-label")).toHaveText("Connected");
    await duplicate.evaluate(entries => {
      for (const [key, value] of Object.entries(entries)) window.sessionStorage.setItem(key, value);
    }, copied);
    await duplicate.reload();
    await expect(duplicate.locator("#connection-state .connection-label")).toHaveText("Connected");
    await expect(duplicate.locator("#terminal-panel")).toBeVisible();
    await expect(duplicate.locator(".terminal-pane[data-state=\"occupied\"]")).toHaveCount(1, { timeout: 15_000 });
    await expect(duplicate.locator(".terminal-occupied-takeover")).toBeVisible();

    await expect(page.locator(".terminal-taken")).toHaveCount(0);
    expect(await paneSessionIds(page)).toEqual(paneIds);
    await expectShellValue(page, 0, "UATU_DUP", "original_tab");
    const sessions = await inventory(hubContext, alpha);
    expect(sessions.map(session => session.id)).toEqual(paneIds);
    await duplicate.close();
  });

  test("a confirmed close during recovery terminates the shell and leaves no retry work behind", async ({ hub, hubContext }) => {
    const alpha = byId(hub, "alpha");
    const page = await openSessionTab(hubContext, alpha);
    await openTerminal(page);
    const paneIds = await paneSessionIds(page);

    // A long-held departing holder keeps the restored pane reconciling.
    await armCloseDelay(alpha, 4_000);
    const reloadedAt = Date.now();
    await page.reload();
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    await expect(page.locator(".terminal-pane[data-state=\"recovering\"]")).toHaveCount(1);

    // Closing it is a real loss (the shell is alive somewhere), so it is
    // confirmed — and the confirmation kills the PTY even though this pane
    // holds no connection the server would act on.
    // A lone pane is closed by the panel's own control.
    await page.locator("#terminal-close").click();
    await expect(page.locator("#terminal-confirm")).toBeVisible();
    await page.locator("#terminal-confirm-accept").click();
    await expect(page.locator(".terminal-pane")).toHaveCount(0);
    await expect(page.locator("#terminal-panel")).toBeHidden();

    // The abandoned recovery must not come back. Wait for the two events
    // after which it would already have acted: the child processing the old
    // holder's release (what it was waiting for), and the end of the
    // bounded budget the recovery started with at reload, plus its longest
    // retry delay. Then nothing may have reappeared.
    await expect.poll(() => heldCloses(alpha)).toBe(0);
    const budgetLeft = reloadedAt + RECOVERY_BUDGET_MS + RECOVERY_MAX_DELAY_MS - Date.now();
    if (budgetLeft > 0) await page.waitForTimeout(budgetLeft);
    await expect(page.locator(".terminal-pane")).toHaveCount(0);
    await expect(page.locator("#terminal-panel")).toBeHidden();
    await expect.poll(async () => (await inventory(hubContext, alpha)).map(session => session.id), { timeout: 10_000 })
      .not.toContain(paneIds[0]!);
    await armCloseDelay(alpha, 0);
  });

  test("an unreachable session leaves the pane retryable rather than ended; a retry after restart reports what became of the shell", async ({ hub, hubContext }, testInfo) => {
    // beta is used so alpha's stop/start elsewhere in the worker cannot
    // interfere, and so that this workspace's child restarting does not
    // affect any other test's shells.
    const beta = byId(hub, "beta");
    const page = await openSessionTab(hubContext, beta);
    await openTerminal(page);
    const paneIds = await paneSessionIds(page);

    // The child stops: the connection drops and every read of its inventory
    // fails (the hub answers 503 for a stopped session). A failed read
    // proves nothing about the shell, so the pane may not claim it ended.
    const stop = await hubContext.request.post(`${hub.origin}/api/hub/sessions/beta/stop`);
    expect(stop.ok()).toBe(true);
    await expect(page.locator(".terminal-pane[data-state=\"unreachable\"]")).toHaveCount(1, { timeout: 15_000 });
    await expect(page.locator(".terminal-unreachable-retry")).toBeVisible();
    await expect(page.locator(".terminal-ended, .terminal-occupied, .terminal-taken")).toHaveCount(0);
    expect(await paneSessionIds(page)).toEqual(paneIds);
    await captureScreenshot(page, testInfo, "terminal-unreachable");

    // Back up, the shell is gone with the old child: Retry reads a
    // successful inventory that omits it and says so.
    const start = await hubContext.request.post(`${hub.origin}/api/hub/sessions/beta/start`);
    expect(start.ok()).toBe(true);
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected", { timeout: 15_000 });
    await page.locator(".terminal-unreachable-retry").click();
    await expect(page.locator(".terminal-ended")).toBeVisible({ timeout: 15_000 });
    await expect(page.locator(".terminal-ended-new")).toBeVisible();
  });
});
