import type { APIRequestContext, Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { BackgroundTaskItem } from "../../src/chat/types";
import { openChatPanel, openChatWorkers } from "./chat-helpers";
import { test as base, expect } from "./fixtures";
import { withEngineBrowsers } from "./page-diagnostics";
import { captureScreenshot } from "./evidence";
const test = withEngineBrowsers(base);

let inspectionBundle: string | undefined;
for (const engine of ["webkit", "chromium"] as const) test(`inspection metadata repaint retains only its owned native focus: ${engine}`, async ({ launchBrowser }) => {
  // Exercise the real panel with native DOM focus, not LinkeDOM's focus stub.
  // No application server, provider, or authentication is needed at this seam.
  inspectionBundle ??= execFileSync("bun", ["build", fileURLToPath(new URL("../../src/chat/task-inspection.ts", import.meta.url)), "--target=browser"], { encoding: "utf8" });
  const browser = await launchBrowser(engine);
  const page = await browser.newPage();
  try {
    const observations = await page.evaluate(async source => {
      const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
      const { TaskInspectionPanel } = await import(url) as typeof import("../../src/chat/task-inspection");
      URL.revokeObjectURL(url);
      const observations = [];
      for (const scenario of ["result", "legacy result", "stop", "foreign occurrence", "foreign execution", "foreign launch", "foreign child", "foreign output", "foreign conversation", "composer", "other worker", "modal", "removed action", "disabled action"] as const) {
        document.body.innerHTML = '<div id="strip"></div><div id="output"></div><pre id="text"></pre><p id="note"></p><textarea id="composer"></textarea><button id="other-worker" data-task-result="task:other">Other result</button><dialog><button id="cancel">Cancel</button></dialog>';
        const strip = document.querySelector<HTMLElement>("#strip")!;
        const panel = new TaskInspectionPanel({
          hosts: { strip, output: document.querySelector("#output")!, outputText: document.querySelector("#text")!, outputNote: document.querySelector("#note")! },
          fetchOutput: async () => null,
        });
        const running = ["stop", "removed action", "disabled action"].includes(scenario);
        const task: BackgroundTaskItem = { id: "task:one", type: "background_task", taskId: "one", taskType: "agent", status: running ? "running" : "completed", description: "Inspection", createdAt: 1, activity: { kind: running ? "working" : "ended", executionId: "execution-one" }, control: { available: true } };
        if (scenario === "foreign launch") task.activity = { kind: "ended", launchRef: "launch-one" };
        if (["legacy result", "foreign child", "foreign output"].includes(scenario)) {
          delete task.activity;
          task.childConversationId = "child-one";
          task.outputFile = "output-one";
        }
        const link = { conversationId: "parent", taskId: task.taskId, itemId: task.id, view: "transcript" as const };
        panel.show(link, task);
        const a = strip.querySelector<HTMLButtonElement>(running ? "[data-stop-task]" : "[data-task-result]")!;
        a.focus();
        const initiallyFocused = document.activeElement === a;
        const composer = document.querySelector<HTMLTextAreaElement>("#composer")!;
        composer.value = "Preserved draft";
        if (scenario === "composer") composer.focus();
        if (scenario === "other worker") document.querySelector<HTMLButtonElement>("#other-worker")!.focus();
        const dialog = document.querySelector("dialog")!;
        if (scenario === "modal") dialog.showModal();
        const externalOwner = document.activeElement;
        const next: BackgroundTaskItem = { ...task, summary: "Later metadata" };
        if (scenario === "foreign occurrence") next.id = "task:another-occurrence";
        if (scenario === "foreign execution") next.activity = { ...task.activity!, executionId: "execution-two" };
        if (scenario === "foreign launch") next.activity = { ...task.activity!, launchRef: "launch-two" };
        // Target-only changes must themselves invalidate the strip signature.
        if (scenario === "foreign child") { next.childConversationId = "child-two"; next.summary = task.summary; }
        if (scenario === "foreign output") { next.outputFile = "output-two"; next.summary = task.summary; }
        if (scenario === "removed action") next.status = "completed";
        if (scenario === "foreign conversation") panel.show({ ...link, conversationId: "other-parent" }, next);
        else panel.sync(next, scenario === "disabled action");
        const b = strip.querySelector<HTMLButtonElement>(running && scenario !== "removed action" ? "[data-stop-task]" : "[data-task-result]")!;
        observations.push({
          scenario, initiallyFocused, oldDisconnected: !a.isConnected, replaced: a !== b,
          resultFocused: document.activeElement === b,
          externalFocusPreserved: document.activeElement === externalOwner,
          activeTag: document.activeElement?.tagName,
          target: b.getAttribute(running && scenario !== "removed action" ? "data-stop-task" : "data-task-result"),
          draft: composer.value,
        });
        if (dialog.open) dialog.close();
        panel.close();
      }
      return observations;
    }, inspectionBundle);
    for (const observed of observations) {
      expect(observed.initiallyFocused, observed.scenario).toBe(true);
      expect(observed.oldDisconnected, observed.scenario).toBe(true);
      expect(observed.replaced, observed.scenario).toBe(true);
      expect(observed.draft, observed.scenario).toBe("Preserved draft");
      if (["result", "legacy result", "stop"].includes(observed.scenario)) expect(observed.resultFocused, observed.scenario).toBe(true);
      else if (["composer", "other worker", "modal"].includes(observed.scenario)) expect(observed.externalFocusPreserved, observed.scenario).toBe(true);
      else {
        expect(observed.resultFocused, observed.scenario).toBe(false);
        expect(observed.activeTag, observed.scenario).toBe("BODY");
      }
      if (observed.scenario === "foreign occurrence") expect(observed.target).toBe("task:another-occurrence");
    }
  } finally { await page.close(); await browser.close(); }
});

async function control(request: APIRequestContext, body: Record<string, unknown>) {
  const response = await request.post("/__e2e/chat", { data: { action: "opencode", ...body } });
  expect(response.ok()).toBe(true);
  return response.json();
}

async function revealTouchWorkers(page: Page) {
  await openChatWorkers(page);
}

const liveWorkerInspections = '#chat-compact-workers-items .chat-worker-row:is([data-state="working"], [data-state="unknown"]) [data-inspect-task]';
const activeTask = (page: Page, taskId: string) => page.locator(`.chat-worker-row:is([data-state="working"], [data-state="unknown"])[data-background-task="${taskId}"]`);

for (const engine of ["chromium", "webkit"] as const) test(`fresh inventory restores Working after OpenCode reconnect: ${engine}`, async ({ launchBrowser, request, baseURL }) => {
  test.setTimeout(60_000);
  const browser = await launchBrowser(engine);
  const page = await browser.newPage({ baseURL, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    const conversationId = await boot(page, request);
    const worker = await control(request, { op: "launchRequestWorker", conversationId });
    await revealTouchWorkers(page);
    const row = activeTask(page, worker.taskId);
    await expect(row).toHaveAttribute("data-state", "working");
    await page.locator("#chat-input").fill("Keep my draft through reconnect");
    await control(request, { op: "pauseEvents" });
    await expect(row).toHaveAttribute("data-state", "unknown");
    await control(request, { op: "reconnectEvents" });
    await expect(row).toHaveAttribute("data-state", "working");
    await expect(page.locator("#chat-compact-workers-label")).toHaveText("1 working");
    await expect(row.locator("[data-stop-task]")).toBeDisabled();
    await expect(page.locator("#chat-input")).toHaveValue("Keep my draft through reconnect");
    await page.reload(); await page.locator("#touch-tab-chat").tap();
    await revealTouchWorkers(page);
    await expect(row).toHaveAttribute("data-state", "working");
    await control(request, { op: "settleWorker", childId: worker.childId, text: "Recovered worker finished" });
    await expect(page.locator("#chat-compact-workers-label")).toHaveText("1 finished");
    expect((await control(request, { op: "state" })).unhandled).toEqual([]);
  } finally { await control(request, { op: "reconnectEvents" }); await page.close(); await browser.close(); }
});

for (const engine of ["chromium", "webkit"] as const) test(`resumed child remains Working beside its finished occurrence: ${engine}`, async ({ launchBrowser, request, baseURL }) => {
  const browser = await launchBrowser(engine);
  const page = await browser.newPage({ baseURL, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    const conversationId = await boot(page, request);
    const first = await control(request, { op: "launchWorker", conversationId });
    await control(request, { op: "settleWorker", childId: first.childId, text: "First execution finished" });
    const resumed = await control(request, { op: "launchWorker", conversationId, childId: first.childId });
    // Fresh complete inventory, including a still-pending old notification.
    await page.reload(); await page.locator("#touch-tab-chat").tap();
    await revealTouchWorkers(page);
    await expect(activeTask(page, resumed.taskId)).toHaveAttribute("data-state", "working");
    await expect(page.locator("#chat-compact-workers-label")).toHaveText("1 working · 1 finished");
    await control(request, { op: "settleWorker", childId: resumed.childId, text: "Resumed execution finished" });
    await expect(page.locator("#chat-compact-workers-label")).toHaveText("2 finished");
  } finally { await page.close(); await browser.close(); }
});

for (const engine of ["chromium", "webkit"] as const) test(`large resumed-worker recovery does not loop while reading: ${engine}`, async ({ launchBrowser, request, baseURL }) => {
  const browser = await launchBrowser(engine);
  const page = await browser.newPage({ baseURL, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, reducedMotion: "reduce" });
  try {
    const conversationId = await boot(page, request);
    const worker = await control(request, { op: "launchWorker", conversationId });
    await control(request, { op: "settleWorker", childId: worker.childId, text: "Large worker result. ".repeat(14_000) });
    const resumed = await control(request, { op: "launchWorker", conversationId, childId: worker.childId });
    await control(request, { op: "appendHistory", conversationId, count: 60 });
    await page.reload();
    await page.locator("#touch-tab-chat").tap();
    await expect(page.locator("#chat-items")).toContainText("Historical fixture answer 59");
    await revealTouchWorkers(page);
    await expect(activeTask(page, resumed.taskId)).toBeVisible();
    await control(request, { op: "workerReport", childId: worker.childId, usedModel: "Before recovery", usedEffort: "high", costUsd: 0.001 });
    await expect(activeTask(page, resumed.taskId).locator(".chat-worker-model-name")).toHaveText("Before recovery");
    await page.locator("#chat-input").fill("Keep this draft through recovery");
    const timeline = page.locator("#chat-timeline");
    await timeline.evaluate(node => {
      for (const [type, y] of [["touchstart", 100], ["touchmove", 200]] as const) {
        const event = new Event(type, { bubbles: true });
        Object.defineProperty(event, "touches", { value: [{ identifier: 1, clientY: y }] });
        node.dispatchEvent(event);
      }
      node.scrollTop = (node.scrollHeight - node.clientHeight) / 2;
      node.dispatchEvent(new Event("touchend", { bubbles: true }));
    });
    const anchor = await timeline.evaluate(async node => {
      let previous = "", stable = 0;
      for (let frame = 0; frame < 120; frame++) {
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        const top = node.getBoundingClientRect().top;
        const row = [...node.querySelectorAll<HTMLElement>("[data-chat-item-id]")].find(row => row.getBoundingClientRect().top >= top)!;
        const anchor = { id: row.dataset.chatItemId!, offset: row.getBoundingClientRect().top - top };
        const geometry = JSON.stringify([node.scrollTop, node.scrollHeight, anchor]);
        stable = geometry === previous ? stable + 1 : 0;
        if (stable === 3) return anchor;
        previous = geometry;
      }
      throw new Error("Reader geometry never settled before recovery");
    });
    let reads = 0;
    page.on("request", request => {
      const url = new URL(request.url());
      if (request.method() === "GET" && decodeURIComponent(url.pathname).endsWith(`/api/chat/conversations/${conversationId}`) && !url.searchParams.has("cursor")) reads++;
    });
    await control(request, { op: "holdNextMessageRead", conversationId });
    // A native restatement invalidates the connected-generation history cache.
    await control(request, { op: "appendHistory", conversationId, count: 0 });
    await control(request, { op: "resync", conversationId });
    await expect.poll(async () => (await control(request, { op: "state" })).heldMessageRead).toBe(conversationId.replace(/^opencode:/, ""));
    await control(request, { op: "workerReport", childId: worker.childId, usedModel: "Concurrent recovery report", usedEffort: "high", costUsd: 0.001 });
    await expect.poll(async () => (await control(request, { op: "state", conversationId })).workerModels).toContain("Concurrent recovery report");
    await control(request, { op: "releaseMessageRead" });
    await expect(activeTask(page, resumed.taskId).locator(".chat-worker-model-name")).toHaveText("Concurrent recovery report");
    await expect(page.locator('#chat-timeline[aria-busy="true"]')).toHaveCount(0);
    // A cold loaded range needs one warming traversal and one stable-cursor
    // verification head. Neither the unchanged pages nor later native reports
    // may restart recovery after that bounded handoff.
    expect(reads).toBe(2);
    // A fresh native update proves that recovery reattached a usable stream.
    await control(request, { op: "workerReport", childId: worker.childId, usedModel: "After recovery", usedEffort: "medium", costUsd: 0.001 });
    await expect(activeTask(page, resumed.taskId).locator(".chat-worker-model-name")).toHaveText("After recovery");
    expect(reads).toBe(2);
    await expect(page.locator("#chat-input")).toHaveValue("Keep this draft through recovery");
    await expect.poll(() => timeline.evaluate((node, anchor) => {
      const row = node.querySelector<HTMLElement>(`[data-chat-item-id="${CSS.escape(anchor.id)}"]`);
      return row ? Math.abs(row.getBoundingClientRect().top - node.getBoundingClientRect().top - anchor.offset) : Infinity;
    }, anchor)).toBeLessThan(2);
  } finally {
    await control(request, { op: "releaseMessageRead" });
    await page.close(); await browser.close();
  }
});

for (const engine of ["chromium", "webkit"] as const) test(`scrolling parent and child during worker reports does not restart snapshots: ${engine}`, async ({ launchBrowser, request, baseURL }) => {
  const browser = await launchBrowser(engine);
  const page = await browser.newPage({ baseURL, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    const conversationId = await boot(page, request);
    const worker = await control(request, { op: "launchWorker", conversationId });
    await control(request, { op: "appendHistory", conversationId, count: 60 });
    await page.reload();
    await page.locator("#touch-tab-chat").tap();
    await expect(page.locator("#chat-items")).toContainText("Historical fixture answer 59");
    await revealTouchWorkers(page);
    await activeTask(page, worker.taskId).locator("[data-inspect-task]").click();
    await expect(page.locator("#chat-drilldown-items")).toContainText("Check fixture");
    const reads: string[] = [];
    page.on("request", request => {
      const url = new URL(request.url());
      if (request.method() === "GET" && /\/api\/chat\/conversations\/[^/]+$/.test(url.pathname) && !url.searchParams.has("cursor")) reads.push(url.pathname);
    });
    for (let report = 0; report < 8; report++) {
      await page.locator("#chat-drilldown-timeline").evaluate(node => {
        node.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
        node.scrollTop = Math.max(0, node.scrollTop - 100);
      });
      await control(request, { op: "workerReport", childId: worker.childId, usedModel: `Report ${report}`, usedEffort: "high", costUsd: report / 1000 });
      await expect(page.locator("#chat-drilldown-task")).not.toContainText("Status unavailable");
    }
    await page.keyboard.press("Escape");
    for (let scroll = 0; scroll < 8; scroll++) await page.locator("#chat-timeline").evaluate(node => {
      node.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
      node.scrollTop = Math.max(0, node.scrollTop - 100);
    });
    expect(reads.filter(path => decodeURIComponent(path).endsWith(`/${conversationId}`))).toEqual([]);
    await expect(page.locator('#chat-timeline[aria-busy="true"]')).toHaveCount(0);
  } finally { await page.close(); await browser.close(); }
});

for (const width of [320, 390, 1280]) for (const colorScheme of ["light", "dark"] as const) {
  test(`worker latest effort and session cost at ${width}px ${colorScheme}`, async ({ browser, request, baseURL }, info) => {
    const page = await browser.newPage({ baseURL, viewport: { width, height: 900 }, hasTouch: width < 600, isMobile: width < 600, colorScheme });
    try {
      if (width >= 600) await page.addInitScript(() => localStorage.setItem("uatu:presentation:v1:%2F:uatu:chat-panel", JSON.stringify({ open: true, fraction: 0.95 })));
      const conversationId = await boot(page, request);
      const worker = await control(request, { op: "launchWorker", conversationId });
      await revealTouchWorkers(page);
      const row = activeTask(page, worker.taskId);
      await expect(row.locator(".chat-worker-cost")).toHaveText("—");
      await expect(row.locator(".chat-worker-cost")).toHaveAttribute("aria-label", "Subagent session cost not reported");
      await control(request, { op: "workerReport", childId: worker.childId, usedModel: "Fixture Model", usedEffort: "high", costUsd: 0 });
      await expect(row.locator(".chat-worker-effort")).toHaveText("high");
      // OpenCode's zero is an unpriced model, not free: a dash, labeled as such.
      await expect(row.locator(".chat-worker-cost")).toHaveText("—");
      await expect(row.locator(".chat-worker-cost")).toHaveAttribute("aria-label", "No price reported for the subagent session's model");
      // A zero on a model the (fake) list-price catalog prices is that list price:
      // 1,200 input at $2 and 120 output and reasoning at $10 per million tokens.
      await control(request, { op: "workerReport", childId: worker.childId, usedModel: "Subscription Fixture", providerId: "openai", usedEffort: "high", costUsd: 0 });
      // A list-price figure reads as an estimate, not money spent.
      await expect(row.locator(".chat-worker-cost")).toHaveText("≈ $0.0036");
      await expect(row.locator(".chat-worker-cost")).toHaveAttribute("aria-label", "Cumulative subagent session cost: 0.0036 USD, list-price estimate");
      await control(request, { op: "workerReport", childId: worker.childId, usedModel: "Fixture Model", usedEffort: "medium", costUsd: 0.0012 });
      await expect(row.locator(".chat-worker-effort")).toHaveText("medium");
      // OpenCode's own $0.0012 plus the list-priced $0.0036 step, as the receipt counts them: still an estimate.
      await expect(row.locator(".chat-worker-cost")).toHaveText("≈ $0.0048");
      await expect(row.locator(".chat-worker-tokens")).not.toHaveText("—");
      const bounds = await row.evaluate(node => {
        const parts = [node, ...node.querySelectorAll(".chat-worker-inspect, .chat-worker-model, .chat-worker-tokens, .chat-worker-cost, .chat-task-stop")];
        return parts.map(part => { const b = part.getBoundingClientRect(); return { left: b.left, right: b.right, width: b.width, height: b.height }; });
      });
      expect(bounds.every(b => b.left >= 0 && b.right <= width)).toBe(true);
      expect(bounds.at(-1)!.height).toBeGreaterThanOrEqual(width < 600 ? 44 : 28);
      if (width >= 600) {
        const paneWidth = await page.locator("#chat-work-dock").evaluate(node => node.clientWidth);
        // At 1280px the preview's minimum width leaves a narrow desktop pane.
        // The gallery separately exercises a genuinely wide >=40rem work pane.
        if (paneWidth >= 640) expect(bounds[1]!.height).toBeLessThanOrEqual(30);
        else expect(bounds[1]!.height).toBeGreaterThanOrEqual(44);
      } else expect(await row.locator(".chat-worker-model-name").evaluate(node => node.clientWidth)).toBeGreaterThan(24);
      await captureScreenshot(page, info, `worker-effort-cost-${width}-${colorScheme}`);
      await control(request, { op: "workerReport", childId: worker.childId, usedModel: "Other Fixture" });
      await expect(row.locator(".chat-worker-model-name")).toHaveText("Other Fixture");
      await expect(row.locator(".chat-worker-effort")).toHaveText("—");
      await expect(row.locator(".chat-worker-cost")).toHaveText("—");
      // Recover from the native child history without opening its transcript.
      await page.reload();
      await expect(page.locator("#chat-conversation-select")).toHaveValue(conversationId);
      await revealTouchWorkers(page);
      await expect(activeTask(page, worker.taskId).locator(".chat-worker-model-name")).toHaveText("Other Fixture");
      await expect(activeTask(page, worker.taskId).locator(".chat-worker-effort")).toHaveText("—");
    } finally { await page.close(); }
  });
}

// Manual backgrounding remains an API contract, not a chat control. Drive the
// browser HTTP boundary so response-loss/receipt tests retain their real route.
async function backgroundViaAPI(page: Page, conversationId: string, requestId = crypto.randomUUID()) {
  return page.evaluate(async ({ conversationId, requestId }) => {
    try {
      const response = await fetch(`/api/chat/conversations/${encodeURIComponent(conversationId)}/background`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId }),
      });
      return { status: response.status, body: await response.json() };
    } catch { return { status: 0, body: null }; }
  }, { conversationId, requestId });
}

async function boot(page: Page, request: APIRequestContext, preview = true) {
  await request.post("/__e2e/reset");
  await control(request, { action: "agents", stack: "opencode-v2", backgroundPreview: preview });
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json());
  await page.goto(`/?t=${encodeURIComponent(token)}`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  if (await page.locator("html").getAttribute("data-ui-mode") === "touch") await page.locator("#touch-tab-chat").tap();
  else await openChatPanel(page);
  await expect(page.locator("#chat-state")).not.toContainText("Loading chat");
  await page.getByRole("button", { name: "New conversation" }).click();
  await expect(page.locator("#chat-state")).toContainText("Started new conversation with OpenCode");
  const conversationId = await page.locator("#chat-conversation-select").inputValue();
  await page.locator("#chat-input").fill("Start fixture work");
  await page.locator("#chat-send").click();
  await expect(page.locator("#chat-stop")).toBeEnabled();
  return conversationId;
}

async function settleDuringShellConfirmation(page: Page, request: APIRequestContext) {
  const conversationId = await boot(page, request);
  const shell = await control(request, { op: "launchShell", conversationId });
  await revealTouchWorkers(page);
  await page.locator(`[data-background-task="${shell.taskId}"] [data-inspect-task]`).click();
  await expect(page.locator("#chat-drilldown-output-text")).toContainText("safe shell output");
  await page.locator("#chat-drilldown-task [data-stop-task]").click();
  const confirmation = page.getByRole("dialog", { name: "Stop shell worker?" });
  await expect(confirmation).toBeVisible();
  await control(request, { op: "shellPhase", shellId: shell.shellId, shellPhase: "capture" });
  const result = page.locator("#chat-drilldown-task [data-task-result]");
  await expect(result).toBeAttached();
  await expect(page.locator("#chat-drilldown-task [data-stop-task]")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(confirmation).toBeHidden();
  await expect(page.locator("#chat-drilldown")).toBeVisible();
  await expect(result).toBeFocused();
  expect((await control(request, { op: "state" })).calls.filter((call: string) => call.startsWith("DELETE /api/shell/"))).toHaveLength(0);
}

for (const engine of ["chromium", "webkit"] as const) for (const layout of ["touch", "desktop", "wide desktop"] as const) {
  const touch = layout === "touch";
  const wide = layout === "wide desktop";
  const width = touch ? 320 : wide ? 1920 : 1280;
  test(`native report clocks preserve ordering and contained controls: ${engine} ${layout}`, async ({ launchBrowser, request, baseURL }, info) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, viewport: { width, height: 844 }, hasTouch: touch, isMobile: touch });
    try {
      if (wide) await page.addInitScript(() => localStorage.setItem("uatu:presentation:v1:%2F:uatu:chat-panel", JSON.stringify({ open: true, fraction: 0.95 })));
      const conversationId = await boot(page, request);
      const shell = await control(request, { op: "launchShell", conversationId });
      const worker = await control(request, { op: "launchWorker", conversationId });
      const active = await control(request, { op: "launchWorker", conversationId });
      await revealTouchWorkers(page);
      const track = page.locator("#chat-compact-workers");
      const activeRow = activeTask(page, active.taskId);
      const inspect = activeRow.locator(".chat-worker-inspect");
      const stop = activeRow.locator("[data-stop-task]");
      await stop.focus();
      const original = await stop.elementHandle();
      await control(request, { op: "settleWorker", childId: worker.childId, text: "Safe native report" });
      await expect(track.locator(`[data-background-task="${worker.taskId}"] .chat-worker-meta`)).toContainText(/Reported \d{2}:\d{2}/);
      await control(request, { op: "shellPhase", shellId: shell.shellId, shellPhase: "capture" });
      const assertReports = async () => {
        await expect(page.locator("html")).toHaveAttribute("data-ui-mode", touch ? "touch" : "desktop");
        const workWidth = await page.locator("#chat-work-dock").evaluate(node => node.clientWidth);
        if (wide) {
          expect(workWidth).toBeGreaterThanOrEqual(640);
          expect(await page.evaluate(() => matchMedia("(pointer: fine)").matches)).toBe(true);
        } else expect(workWidth).toBeLessThan(640);
        await expect.poll(() => track.locator("[data-background-task]").evaluateAll(nodes => nodes.map(node => (node as HTMLElement).dataset.backgroundTask))).toEqual([active.taskId, shell.taskId, worker.taskId]);
        for (const taskId of [shell.taskId, worker.taskId]) {
          const row = track.locator(`[data-background-task="${taskId}"]`);
          const meta = row.locator(".chat-worker-meta");
          await expect(meta).toContainText(/Reported \d{2}:\d{2}/);
          // Opposite explicit expectations are negative controls: hidden
          // finished metadata is intentional except in a genuinely wide pane.
          if (wide) {
            await expect(meta).toBeVisible();
            const clock = meta.locator(".chat-worker-clock");
            await expect(clock).toHaveText(/^Reported \d{2}:\d{2}$/);
            const glyphs = await meta.evaluate(metaNode => {
              const node = metaNode.querySelector(".chat-worker-clock")!;
              const range = document.createRange(); range.selectNodeContents(node);
              const meta = metaNode.getBoundingClientRect();
              const rects = [...range.getClientRects()].map(rect => rect.toJSON());
              return { text: node.textContent, meta: meta.toJSON(), rects, contained: rects.length === 1 && rects.every(rect => rect.left >= meta.left && rect.right <= meta.right && rect.top >= meta.top && rect.bottom <= meta.bottom) };
            });
            await info.attach(`native-clock-${taskId.replaceAll(":", "-")}.json`, { body: JSON.stringify(glyphs, null, 2), contentType: "application/json" });
            expect(glyphs.contained, JSON.stringify(glyphs)).toBe(true);
          } else {
            await expect(meta).not.toBeVisible();
            expect(await meta.evaluate(node => getComputedStyle(node).display)).toBe("none");
          }
          await expect(row.locator("[data-stop-task]")).toHaveCount(0);
          await expect(row.locator(".chat-worker-inspect")).toBeVisible();
          const geometry = await row.evaluate(node => {
            const inspect = node.querySelector(".chat-worker-inspect")!;
            const name = node.querySelector(".chat-worker-name")!;
            const model = node.querySelector(".chat-worker-model")!;
            const css = getComputedStyle(node);
            return { row: node.getBoundingClientRect().height, inspect: inspect.getBoundingClientRect().height,
              top: parseFloat(css.borderTopWidth), bottom: parseFloat(css.borderBottomWidth),
              nameTop: name.getBoundingClientRect().top, modelTop: model.getBoundingClientRect().top,
              modelRow: getComputedStyle(model).gridRowStart };
          });
          expect(geometry.top).toBe(1);
          expect(geometry.row).toBe(geometry.inspect + geometry.top + geometry.bottom);
          if (wide) {
            expect(geometry.inspect).toBeLessThanOrEqual(28);
            expect(geometry.row).toBeLessThanOrEqual(29);
          } else {
            expect(workWidth).toBeLessThanOrEqual(384);
            expect(geometry.modelRow).toBe("2");
            expect(geometry.modelTop).toBeGreaterThan(geometry.nameTop);
            expect(geometry.row).toBeLessThanOrEqual(48);
          }
          const contained = await row.evaluate(node => {
            const row = node.getBoundingClientRect();
            return [...node.querySelectorAll(".chat-worker-inspect")].every(part => {
              const box = part.getBoundingClientRect();
              return box.left >= row.left - 1 && box.right <= row.right + 1 && box.top >= row.top - 1 && box.bottom <= row.bottom + 1 && part.scrollWidth <= part.clientWidth + 1;
            });
          });
          expect(contained).toBe(true);
        }
        const a = (await inspect.boundingBox())!;
        const b = (await stop.boundingBox())!;
        expect(b.x - a.x - a.width).toBeGreaterThanOrEqual(8);
        expect(b.height).toBeGreaterThanOrEqual(touch ? 44 : 28);
        expect(a.height).toBeGreaterThanOrEqual(touch ? 44 : 28);
        expect(b.x + b.width).toBeLessThanOrEqual(width);
      };
      await assertReports();
      await expect(stop).toBeFocused();
      expect(await stop.evaluate((node, original) => node === original, original)).toBe(true);
      await captureScreenshot(page, info, `native-report-${engine}-${layout.replaceAll(" ", "-")}`);
      await page.reload();
      await expect(page.locator("#chat-conversation-select")).toHaveValue(conversationId);
      await revealTouchWorkers(page);
      await assertReports();
      await inspect.click();
      await expect(page.locator("#chat-drilldown-items")).toContainText("Check fixture");
    } finally { await page.close(); await browser.close(); }
  });
}

for (const engine of ["chromium", "webkit"] as const) test(`reported caption keeps its full suffix with a long kind and enlarged text: ${engine}`, async ({ launchBrowser, request, baseURL }, info) => {
  const browser = await launchBrowser(engine);
  const page = await browser.newPage({ baseURL, viewport: { width: 1920, height: 1000 }, timezoneId: "UTC" });
  try {
    await page.addInitScript(() => {
      localStorage.setItem("uatu:presentation:v1:%2F:uatu:chat-panel", JSON.stringify({ open: true, fraction: 0.95 }));
      localStorage.setItem("uatu:presentation:v1:%2F:uatu:ui-mode", "desktop");
    });
    await request.post("/__e2e/reset");
    await request.post("/__e2e/chat", { data: { action: "agents", count: 2 } });
    const agent = "synthetic-long-agent-kind-with-no-breaks".repeat(8);
    const report = Date.UTC(2026, 9, 22, 19, 43);
    const seed = await request.post("/__e2e/chat", { data: { action: "seed", agent: "claude", title: "Synthetic long report caption", items: [{
      id: "long-report", type: "background_task", taskId: "long-report", taskType: "agent", description: "Synthetic worker report", subagentType: agent,
      status: "completed", createdAt: report - 60_000, terminalReportedAt: report, usage: { totalTokens: 230000, toolUses: 1, durationMs: 60000 },
      workerSession: { model: "Fixture Model", effort: "high", costUsd: 0.0012 },
    }] } });
    expect(seed.ok()).toBe(true);
    const { token } = await request.get("/__e2e/terminal-token").then(response => response.json());
    await page.goto(`/?t=${encodeURIComponent(token)}`);
    await openChatPanel(page);
    await openChatWorkers(page);
    const row = page.locator('[data-worker-id="long-report"]');
    const meta = row.locator(".chat-worker-meta");
    const work = page.locator("#chat-work-dock");
    const initialWork = await work.evaluate(node => node.clientWidth);
    // Exercise the real pane at its existing rem-based wide threshold too.
    const thresholdViewport = 1920 - initialWork + 640;
    for (const scene of [
      { name: "wide", width: 1920, font: 16, wide: true },
      { name: "wide-threshold", width: thresholdViewport, font: 16, wide: true },
      { name: "narrow", width: 1280, font: 16, wide: false },
      { name: "enlarged-fallback", width: 1920, font: 32, wide: false },
      { name: "enlarged-wide", width: 3200, font: 32, wide: true },
    ]) {
      await page.setViewportSize({ width: scene.width, height: 1000 });
      await page.evaluate(font => { document.documentElement.style.fontSize = `${font}px`; }, scene.font);
      await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
      await expect(row.locator(".chat-worker-model-name")).toHaveText("Fixture Model");
      await expect(row.locator(".chat-worker-effort")).toHaveText("high");
      await expect(row.locator(".chat-worker-tokens")).toHaveText("Σ 230k");
      await expect(row.locator(".chat-worker-cost")).toHaveText("$0.0012");
      await expect(meta).toHaveText(`${agent} · Reported 19:43`);
      await expect(meta).toHaveAttribute("title", `${agent} · Reported 19:43 · finished`);
      // desktop-viewport writes the shell width in a requestAnimationFrame after resize; read the dock only once it has.
      await expect.poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue("--desktop-visual-width"))).toBe(`${scene.width}px`);
      const workWidth = await work.evaluate(node => node.clientWidth);
      if (scene.wide) {
        expect(workWidth).toBeGreaterThanOrEqual(40 * scene.font);
        if (scene.name === "wide-threshold") expect(workWidth).toBeLessThanOrEqual(642);
        await expect(meta).toBeVisible();
        const geometry = await meta.evaluate(node => {
          const box = node.getBoundingClientRect();
          const clock = node.querySelector(".chat-worker-clock")!;
          const kind = node.querySelector(".chat-worker-kind")!;
          const range = document.createRange(); range.selectNodeContents(clock);
          const rects = [...range.getClientRects()].map(rect => rect.toJSON());
          return { meta: box.toJSON(), rects, font: getComputedStyle(node).fontSize,
            kindElides: kind.scrollWidth > kind.clientWidth && getComputedStyle(kind).textOverflow === "ellipsis",
            contained: rects.length === 1 && rects.every(rect => rect.left >= box.left && rect.right <= box.right && rect.top >= box.top && rect.bottom <= box.bottom) };
        });
        await info.attach(`long-kind-${scene.name}.json`, { body: JSON.stringify(geometry, null, 2), contentType: "application/json" });
        expect(geometry.font).toBe(`${0.8125 * scene.font}px`);
        expect(geometry.kindElides).toBe(true);
        expect(geometry.contained, JSON.stringify(geometry)).toBe(true);
        expect((await row.locator(".chat-worker-inspect").boundingBox())!.height).toBeLessThanOrEqual(scene.font === 16 ? 28 : 44);
      } else {
        expect(workWidth).toBeLessThan(40 * scene.font);
        await expect(meta).not.toBeVisible();
        expect(await meta.evaluate(node => getComputedStyle(node).display)).toBe("none");
      }
      const contained = await row.evaluate(node => {
        const row = node.getBoundingClientRect();
        return [...node.querySelectorAll(".chat-worker-inspect, .chat-worker-name, .chat-worker-model, .chat-worker-tokens, .chat-worker-cost")].every(part => {
          const box = part.getBoundingClientRect();
          return box.left >= row.left && box.right <= row.right && box.right <= innerWidth;
        });
      });
      expect(contained).toBe(true);
      await captureScreenshot(page, info, `long-kind-${engine}-${scene.name}`);
    }
  } finally { await page.close(); await browser.close(); }
});

test("settlement during shell confirmation restores the surviving inspection action", async ({ page, request }, testInfo) => {
  await settleDuringShellConfirmation(page, request);
  await captureScreenshot(page, testInfo, "review-shell-confirmation-focus-desktop");
});

test("manual background API stays available without Continue or success feedback", async ({ page, request }) => {
  const conversationId = await boot(page, request);
  const worker = await control(request, { op: "launchWorker", conversationId, background: false });
  await expect(page.getByRole("button", { name: "Continue while workers run", exact: true })).toHaveCount(0);
  await expect(page.locator(".chat-background-help")).toHaveCount(0);
  expect((await backgroundViaAPI(page, conversationId)).status).toBe(200);
  await control(request, { op: "finish", conversationId });
  await control(request, { op: "settleWorker", childId: worker.childId });
  await expect(page.locator(liveWorkerInspections)).toHaveCount(0);
  await expect(page.locator("#chat-background-action")).toBeHidden();
  await expect(page.locator("#chat-background-feedback")).toHaveCount(0);
  await control(request, { op: "wakeParent", conversationId });
  await expect(page.locator("#chat-background-feedback")).toHaveCount(0);
});

for (const theme of ["light", "dark"] as const) test(`background audit desktop ${theme}`, async ({ page, request }, testInfo) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.emulateMedia({ colorScheme: theme });
  const conversationId = await boot(page, request);
  const stopBeforeWorkers = (await page.locator("#chat-stop").boundingBox())!;
  const worker = await control(request, { op: "launchWorker", conversationId, background: false });
  const sibling = await control(request, { op: "launchWorker", conversationId });
  const proceed = page.getByRole("button", { name: "Continue while workers run", exact: true });
  await expect(proceed).toHaveCount(0);
  const stopWithWorkers = (await page.locator("#chat-stop").boundingBox())!;
  expect(stopWithWorkers.width).toBe(stopBeforeWorkers.width);
  expect(stopWithWorkers.x).toBe(stopBeforeWorkers.x);
  await expect(page.locator(".chat-background-help")).toHaveCount(0);
  await captureScreenshot(page, testInfo, `audit-background-desktop-${theme}-blocking`);
  expect((await backgroundViaAPI(page, conversationId)).status).toBe(200);
  await expect(page.locator(liveWorkerInspections)).toHaveCount(2);
  await expect(proceed).toBeHidden();
  await captureScreenshot(page, testInfo, `audit-background-desktop-${theme}-detached`);
  await control(request, { op: "finish", conversationId });
  await control(request, { op: "settleWorker", childId: worker.childId });
  await control(request, { op: "settleWorker", childId: sibling.childId });
  await expect(page.locator("#chat-background-action")).toBeHidden();
  for (const group of await page.locator("#chat-items details.chat-activity-group:not([open]) > summary").all()) await group.click();
  await captureScreenshot(page, testInfo, `audit-background-desktop-${theme}-settled`);
});

async function uploadPreservedAttachment(page: Page, observe: { uploaded?: () => void; snapshotting?: () => void } = {}) {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB1sAAAAASUVORK5CYII=", "base64");
  const upload = page.waitForResponse(response => response.url().includes("/attachments") && response.request().method() === "POST");
  await page.locator("#chat-attach-input").setInputFiles({ name: "preserved.png", mimeType: "image/png", buffer: png });
  expect((await upload).status()).toBe(201);
  observe.uploaded?.();
  // Response headers acknowledge storage, not publication to the composer.
  // Preserve an attachment that actually exists before the background action.
  await expect(page.locator("#chat-attachments .chat-attachment-name")).toHaveText("preserved.png");
  observe.snapshotting?.();
  return page.locator("#chat-attachments").textContent();
}

test("manual background API is parent-wide, keeps the draft, and inspection survives worker failure", async ({ page, request }) => {
  const conversationId = await boot(page, request);
  const worker = await control(request, { op: "launchWorker", conversationId, background: false });
  await page.locator("#chat-input").fill("Keep this draft");
  const attachments = await uploadPreservedAttachment(page);
  const configuration = await page.locator("#chat-configuration-summary").textContent();
  const delivery = await page.locator("#chat-send-help").textContent();
  const proceed = page.getByRole("button", { name: "Continue while workers run", exact: true });
  await expect(proceed).toHaveCount(0);
  expect((await backgroundViaAPI(page, conversationId)).status).toBe(200);
  await expect(page.locator(liveWorkerInspections)).toHaveCount(1);
  await expect(page.locator("#chat-input")).toHaveValue("Keep this draft");
  await expect(page.locator("#chat-attachments")).toHaveText(attachments!);
  await expect(page.locator("#chat-configuration-summary")).toHaveText(configuration!);
  expect(await page.locator("#chat-send-help").textContent()).toBe(delivery);
  const state = await control(request, { op: "state" });
  expect(state.calls.filter((call: string) => call.startsWith("POST ") && call.includes("/background"))).toHaveLength(1);
  await openChatWorkers(page);
  await page.locator(liveWorkerInspections).click();
  await expect(page.locator("#chat-drilldown-items")).toContainText("Check fixture");
  await control(request, { op: "settleWorker", childId: worker.childId, workerState: "error", text: "Fixture failed safely" });
  await expect(page.locator("#chat-drilldown-task")).toContainText("failed");
  await expect(page.locator("#chat-drilldown-items")).toContainText("Fixture failed safely");
  await page.keyboard.press("Escape");
  await expect(page.locator("#chat-input")).toHaveValue("Keep this draft");
  for (const group of await page.locator("#chat-items details.chat-activity-group:not([open]) > summary").all()) await group.click();
  await page.locator(`[data-chat-item-id="task:${worker.taskId}"] > summary`).click();
  await expect(page.locator(".chat-task-summary", { hasText: "Fixture failed safely" })).toHaveCount(1);
  await page.reload();
  await openChatPanel(page);
  await expect(page.locator(liveWorkerInspections)).toHaveCount(0);
  const report = page.locator(`[data-chat-item-id="task:${worker.taskId}"]`);
  await expect(report).toContainText("failed");
});

test("manual background preservation baseline waits for attachment publication after upload", async ({ page, request }) => {
  const conversationId = await boot(page, request);
  await control(request, { op: "launchWorker", conversationId, background: false });
  await page.locator("#chat-input").fill("Keep this draft");
  type PublicationGate = { held: boolean; release: () => void; restore: () => void };
  await page.evaluate(({ conversationId }) => {
    const original = window.fetch.bind(window);
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    const gate = { held: false, release, restore: () => { window.fetch = original; } };
    Object.assign(window, { __attachmentPublicationGate: gate });
    window.fetch = async (...args: Parameters<typeof fetch>) => {
      const response = await original(...args);
      const input = args[0];
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
      const method = args[1]?.method ?? (input instanceof Request ? input.method : "GET");
      if (method === "POST" && url.pathname === `/api/chat/conversations/${encodeURIComponent(conversationId)}/attachments`) {
        const json = response.json.bind(response);
        response.json = async () => {
          const value = await json();
          gate.held = true;
          await released;
          return value;
        };
      }
      return response;
    };
  }, { conversationId });
  let markUploaded!: () => void;
  const uploaded = new Promise<void>(resolve => { markUploaded = resolve; });
  let snapshotting = false;
  // The callbacks observe the actual 201 receipt and exact pre-snapshot point
  // in the same helper used by the original preservation case.
  const preparation = uploadPreservedAttachment(page, {
    uploaded: markUploaded,
    snapshotting: () => { snapshotting = true; },
  }).then(attachments => ({ attachments, error: null }), error => ({ attachments: null, error }));
  let heldCheckFailure: unknown;
  try {
    await page.waitForFunction(() => (window as unknown as { __attachmentPublicationGate: PublicationGate }).__attachmentPublicationGate.held);
    await uploaded;
    await expect(page.locator("#chat-attachments")).toHaveText("");
    expect(snapshotting, "preservation baseline must wait for the uploaded attachment to be published").toBe(false);
  } catch (error) {
    heldCheckFailure = error;
  } finally {
    await page.evaluate(() => {
      const gate = (window as unknown as { __attachmentPublicationGate: PublicationGate }).__attachmentPublicationGate;
      gate.release();
      gate.restore();
    });
  }
  const prepared = await preparation;
  if (prepared.error) throw prepared.error;
  // No background operation has happened yet. Releasing the real JSON must
  // publish the named attachment before the preservation action can begin.
  await expect(page.locator("#chat-attachments .chat-attachment-name")).toHaveText("preserved.png");
  const before = await control(request, { op: "state" });
  expect(before.calls.filter((call: string) => call.startsWith("POST ") && call.includes("/background"))).toHaveLength(0);
  if (heldCheckFailure) throw heldCheckFailure;
  expect(prepared.attachments).toContain("preserved.png");
  expect((await backgroundViaAPI(page, conversationId)).status).toBe(200);
  await expect(page.locator("#chat-input")).toHaveValue("Keep this draft");
  await expect(page.locator("#chat-attachments")).toHaveText(prepared.attachments!);
  const after = await control(request, { op: "state" });
  expect(after.calls.filter((call: string) => call.startsWith("POST ") && call.includes("/background"))).toHaveLength(1);
});

for (const [workerState, outcome] of [["completed", "finished"], ["error", "failed"], ["cancelled", "stopped"]] as const) {
  test(`native worker ${workerState} settles independently; Stop acknowledgement is not settlement`, async ({ page, request }) => {
    const conversationId = await boot(page, request);
    const worker = await control(request, { op: "launchWorker", conversationId });
    const sibling = await control(request, { op: "launchWorker", conversationId });
    await control(request, { op: "finish", conversationId, text: "Parent finished" });
    await expect(page.locator("#chat-stop")).toBeDisabled();
    await openChatWorkers(page);
    const row = activeTask(page, worker.taskId);
    await expect(row).toBeVisible();
    if (workerState === "cancelled") {
      const acknowledged = page.waitForResponse(response => response.url().includes("/tasks/") && response.url().endsWith("/stop"));
      await row.locator("[data-stop-task]").click();
      await expect(row.locator("[data-stop-task]")).toHaveText("Stopping…");
      await expect(row.locator("[data-stop-task]")).toBeDisabled();
      // Stopping is immediate UI feedback, not proof the provider dispatched.
      // Count native requests only after admission acknowledges, before the
      // test emits settlement. Keep the exact target and sibling assertions.
      expect((await acknowledged).ok()).toBe(true);
      const state = await control(request, { op: "state" });
      expect(state.calls.filter((call: string) => call.startsWith("POST ") && call.includes("/interrupt"))).toEqual([`POST /api/session/${worker.childId}/interrupt?resume=false`]);
      expect(state.sessions[sibling.childId].running).toBe(true);
    }
    await control(request, { op: "settleWorker", childId: worker.childId, workerState, text: `Report ${outcome}` });
    await expect(row).toHaveCount(0);
    await expect(page.locator(liveWorkerInspections)).toHaveCount(1);
    await expect(page.locator(`[data-chat-item-id="task:${worker.taskId}"]`)).toContainText(outcome);
    expect((await control(request, { op: "state" })).sessions[sibling.childId].running).toBe(true);
  });
}

test("a sibling settling or launching preserves the focused surviving worker control", async ({ page, request }) => {
  const conversationId = await boot(page, request);
  const a = await control(request, { op: "launchWorker", conversationId });
  const b = await control(request, { op: "launchWorker", conversationId });
  await openChatWorkers(page);
  const row = activeTask(page, a.taskId);
  const inspect = row.locator("[data-inspect-task]");
  const stop = row.locator("[data-stop-task]");
  await inspect.focus();
  await control(request, { op: "settleWorker", childId: b.childId, text: "Sibling finished" });
  await expect(activeTask(page, b.taskId)).toHaveCount(0);
  await expect(inspect).toBeFocused();
  await stop.focus();
  const c = await control(request, { op: "launchWorker", conversationId });
  await expect(activeTask(page, c.taskId)).toBeVisible();
  await expect(stop).toBeFocused();
  await control(request, { op: "settleWorker", childId: c.childId });
  await expect(activeTask(page, c.taskId)).toHaveCount(0);
  await expect(stop).toBeFocused();
  expect((await control(request, { op: "state" })).calls.some((call: string) => call.startsWith("POST ") && call.includes("/interrupt"))).toBe(false);
});

test("completion wins a delayed worker Stop response; an idle parent can prompt while its sibling runs", async ({ page, request }) => {
  const conversationId = await boot(page, request);
  const worker = await control(request, { op: "launchWorker", conversationId });
  const sibling = await control(request, { op: "launchWorker", conversationId });
  await control(request, { op: "finish", conversationId });
  let release!: () => void;
  let admitted!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const stopAdmitted = new Promise<void>(resolve => { admitted = resolve; });
  await page.route("**/api/chat/conversations/*/tasks/*/stop", async route => {
    const response = await route.fetch();
    // Delay only the browser acknowledgement, not server admission. The UI's
    // optimistic Stopping label alone does not prove the interrupt dispatched.
    admitted();
    await gate; await route.fulfill({ response });
  });
  await openChatWorkers(page);
  const row = activeTask(page, worker.taskId);
  await row.locator("[data-stop-task]").click();
  await expect(row.locator("[data-stop-task]")).toHaveText("Stopping…");
  await stopAdmitted;
  expect((await control(request, { op: "state" })).calls.filter((call: string) => call.startsWith("POST ") && call.includes("/interrupt"))).toEqual([`POST /api/session/${worker.childId}/interrupt?resume=false`]);
  await control(request, { op: "settleWorker", childId: worker.childId, text: "Completion won the race" });
  await expect(page.locator(`[data-chat-item-id="task:${worker.taskId}"]`)).toContainText("finished");
  const stopped = page.waitForResponse(response => response.url().endsWith("/stop"));
  release(); expect((await stopped).ok()).toBe(true);
  await expect(page.locator(`[data-chat-item-id="task:${worker.taskId}"]`)).toContainText("finished");
  await page.locator("#chat-input").fill("Continue parent independently");
  const prompted = page.waitForResponse(response => response.url().endsWith("/prompts"));
  await page.locator("#chat-send").click(); expect((await prompted).ok()).toBe(true);
  await expect(page.locator(`[data-background-task="${sibling.taskId}"]`)).toBeVisible();
  const state = await control(request, { op: "state" });
  expect(state.sessions[sibling.childId].running).toBe(true);
  expect(state.calls.filter((call: string) => call.startsWith("POST ") && call.includes("/background"))).toHaveLength(0);
  expect(state.calls.filter((call: string) => call.startsWith("POST ") && call.includes("/prompt"))).toHaveLength(2);
});

for (const boundary of ["browser", "upstream"] as const) {
  test(`${boundary} response loss retains the receipt and reconnect never replays Continue`, async ({ page, request }) => {
    const conversationId = await boot(page, request);
    await control(request, { op: "launchWorker", conversationId, background: false });
    if (boundary === "upstream") await control(request, { op: "loseBackgroundResponse" });
    let requestId = "";
    await page.route("**/api/chat/conversations/*/background", async route => {
      requestId = route.request().postDataJSON().requestId;
      const response = await route.fetch();
      if (boundary === "browser") await route.abort("connectionreset");
      else await route.fulfill({ response });
    });
    const first = await backgroundViaAPI(page, conversationId);
    expect(first.status).toBe(boundary === "browser" ? 0 : 409);
    await control(request, { op: "launchWorker", conversationId, background: false });
    const retry = await page.request.post(`/api/chat/conversations/${encodeURIComponent(conversationId)}/background`, { headers: { origin: new URL(page.url()).origin }, data: { requestId } });
    expect(retry.status()).toBe(boundary === "browser" ? 200 : 409);
    await page.unroute("**/api/chat/conversations/*/background");
    await control(request, { op: "disconnect" });
    await page.reload(); await openChatPanel(page);
    await expect(page.locator(liveWorkerInspections)).toHaveCount(1);
    const state = await control(request, { op: "state" });
    expect(state.calls.filter((call: string) => call.startsWith("POST ") && call.includes("/background"))).toHaveLength(1);
  });
}

for (const engine of ["chromium", "webkit"] as const) for (const mode of ["touch", "desktop"] as const) {
  test(`foreground-only parent Stop owns canonical scope and confirmation: ${engine} ${mode}`, async ({ launchBrowser, request, baseURL }) => {
    const touch = mode === "touch";
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, viewport: { width: touch ? 390 : 1280, height: 844 }, hasTouch: touch, isMobile: touch });
    try {
      const conversationId = await boot(page, request);
      const nativeId = conversationId.replace(/^opencode:/, "");
      // Stage input before launching the foreground dependency: sending a steer
      // afterwards would intentionally background it and miss this regression.
      await page.locator("#chat-input").fill("Pending foreground steer");
      await page.locator("#chat-send").click();
      await expect(page.locator("#chat-input")).toHaveValue("");
      await page.locator("#chat-input").fill("Held foreground queue");
      await expect(page.locator("#chat-send")).toBeEnabled();
      await page.locator("#chat-input").press("Alt+Enter");
      await expect(page.locator("#chat-input")).toHaveValue("");
      await page.locator("#chat-input").fill("Foreground draft survives");
      await expect(page.locator("#chat-send")).toBeEnabled();
      const worker = await control(request, { op: "launchWorker", conversationId, background: false });
      await openChatWorkers(page);
      const row = page.locator('#chat-compact-workers-items .chat-worker-row[data-state="working"]');
      await expect(row).toHaveCount(1);
      await expect(row).toHaveAttribute("data-worker-id", `tool:${worker.callId}`);
      await expect(row.locator("[data-stop-task]")).toHaveCount(0);
      const readSnapshot = async () => {
        // Share the page's normal authentication; the global request fixture
        // has no authenticated chat cookie.
        const response = await page.request.get(`/api/chat/conversations/${encodeURIComponent(conversationId)}`);
        expect(response.ok()).toBe(true);
        return response.json();
      };
      const before = await readSnapshot();
      expect(before.items.filter((item: { type: string }) => item.type === "background_task")).toEqual([]);
      expect(before.queued.map((entry: { text: string }) => entry.text)).toEqual(["Pending foreground steer", "Held foreground queue"]);
      const nativeBefore = await control(request, { op: "state" });
      const inspect = row.locator(".chat-worker-inspect");
      await inspect.focus();
      await control(request, { op: "workerReport", childId: worker.childId, usedModel: "Foreground fixture", costUsd: 0 });
      await expect(row.locator(".chat-worker-model-name")).toHaveText("Foreground fixture");
      await expect(inspect).toBeFocused();
      const stop = page.locator("#chat-stop");
      await expect(stop).toHaveAccessibleName("Stop parent");
      await expect(stop).toHaveText("Stop parent");
      await expect(stop).toHaveAttribute("title", /still-blocking work.*Detached workers continue.*wake the parent again/);
      const mutations: string[] = [];
      page.on("request", request => {
        if (request.method() === "POST" && /\/(cancel|tasks\/[^/]+\/stop)$/.test(new URL(request.url()).pathname)) mutations.push(new URL(request.url()).pathname);
      });
      const confirmation = page.getByRole("dialog", { name: "Stop parent?", exact: true });
      if (touch) {
        for (const dismiss of ["cancel", "escape"] as const) {
          await stop.click();
          await expect(confirmation).toBeVisible();
          await expect(confirmation.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
          await expect(confirmation).toContainText("still-blocking foreground work");
          await expect(confirmation).toContainText("Detached workers continue");
          await expect(confirmation).toContainText("wake the parent again");
          if (dismiss === "cancel") await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
          else await page.keyboard.press("Escape");
          await expect(confirmation).toBeHidden();
          await expect(stop).toBeFocused();
          await expect(page.locator("#chat-compact-workers")).toHaveAttribute("open", "");
          expect(mutations).toEqual([]);
          expect((await control(request, { op: "state" })).calls.filter((call: string) => call.startsWith("POST ") && call.includes("/interrupt"))).toEqual([]);
        }
      }
      const cancelled = page.waitForResponse(response => response.url().endsWith("/cancel") && response.request().method() === "POST");
      await stop.click();
      if (touch) await confirmation.getByRole("button", { name: "Stop parent", exact: true }).click();
      else await expect(confirmation).toBeHidden();
      expect((await cancelled).ok()).toBe(true);
      await expect(stop).toBeDisabled();
      await expect(page.locator('#chat-compact-workers-items [data-state="working"]')).toHaveCount(0);
      await expect(page.locator('#chat-compact-workers-items [data-state="failed"]')).toHaveCount(1);
      await expect(stop).toHaveAccessibleName("Stop response");
      await expect(page.locator("#chat-input")).toHaveValue("Foreground draft survives");
      const after = await readSnapshot();
      expect(after.queued.map((entry: { id: string }) => entry.id)).toEqual(before.queued.map((entry: { id: string }) => entry.id));
      expect(after.queued.map((entry: { text: string }) => entry.text)).toEqual(before.queued.map((entry: { text: string }) => entry.text));
      expect(mutations).toEqual([`/api/chat/conversations/${encodeURIComponent(conversationId)}/cancel`]);
      const stopped = await control(request, { op: "state" });
      expect(stopped.sessions[worker.childId].running).toBe(false);
      expect(stopped.sessions[nativeId].pending.map((entry: { id: string }) => entry.id)).toEqual(nativeBefore.sessions[nativeId].pending.map((entry: { id: string }) => entry.id));
      expect(stopped.calls.filter((call: string) => call.startsWith("POST ") && call.includes("/interrupt"))).toEqual([`POST /api/session/${nativeId}/interrupt?resume=false`]);
      expect(stopped.calls.filter((call: string) => call.startsWith("POST ") && call.includes("/background"))).toEqual([]);

      if (touch) {
        const startForeground = async () => {
          await page.getByRole("button", { name: "New conversation" }).click();
          await expect(page.locator("#chat-state")).toContainText("Started new conversation with OpenCode");
          const id = await page.locator("#chat-conversation-select").inputValue();
          await page.locator("#chat-input").fill("Revalidate parent fixture");
          await page.locator("#chat-send").click();
          await expect(stop).toBeEnabled();
          await control(request, { op: "launchWorker", conversationId: id, background: false });
          await expect(stop).toHaveAccessibleName("Stop parent");
          await stop.click();
          await expect(confirmation).toBeVisible();
          return id;
        };
        const settling = await startForeground();
        await control(request, { op: "finish", conversationId: settling, text: "Parent settled during confirmation" });
        await expect(stop).toBeDisabled();
        await confirmation.getByRole("button", { name: "Stop parent", exact: true }).click();
        await expect(confirmation).toBeHidden();
        expect(mutations).toHaveLength(1);
        const switching = await startForeground();
        // Model a selection change arriving while the native modal owns input.
        // This still uses the public select/change path, not application state.
        await page.locator("#chat-conversation-select").evaluate((select: HTMLSelectElement, id) => {
          select.value = id;
          select.dispatchEvent(new Event("change", { bubbles: true }));
        }, conversationId);
        await expect(page.locator("#chat-conversation-select")).toHaveValue(conversationId);
        await expect(page.locator("#chat-input")).toHaveValue("Foreground draft survives");
        await confirmation.getByRole("button", { name: "Stop parent", exact: true }).click();
        await expect(confirmation).toBeHidden();
        expect(mutations).toHaveLength(1);
        const revalidated = await control(request, { op: "state" });
        expect(revalidated.sessions[switching.replace(/^opencode:/, "")].running).toBe(true);
        expect(revalidated.calls.filter((call: string) => call.startsWith("POST ") && call.includes("/interrupt"))).toEqual([`POST /api/session/${nativeId}/interrupt?resume=false`]);
      }
    } finally { await page.close(); }
  }, 60_000);
}

test("Stop parent cancels blocking children, preserves detached work and paused input; native wake preserves the draft", async ({ page, request }) => {
  const conversationId = await boot(page, request);
  const nativeId = conversationId.replace(/^opencode:/, "");
  const foreground = await control(request, { op: "launchWorker", conversationId, background: false });
  const detached = await control(request, { op: "launchWorker", conversationId });
  await page.locator("#chat-input").fill("Pending steer");
  await page.locator("#chat-send").click();
  await expect(page.locator("#chat-input")).toHaveValue("");
  await page.locator("#chat-input").fill("Held queue");
  // The previous steer clears its draft before its admission finishes.
  // Wait for the submission guard to release, not merely for an empty input.
  await expect(page.locator("#chat-send")).toBeEnabled();
  await page.locator("#chat-input").press("Alt+Enter");
  await expect(page.locator("#chat-input")).toHaveValue("");
  await page.locator("#chat-input").fill("Draft must survive");
  const cancelled = page.waitForResponse(response => response.url().endsWith("/cancel") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Stop parent", exact: true }).click();
  expect((await cancelled).ok()).toBe(true);
  await expect(page.locator("#chat-stop")).toBeDisabled();
  const stopped = await control(request, { op: "state" });
  expect(stopped.sessions[foreground.childId].running).toBe(false);
  expect(stopped.sessions[detached.childId].running).toBe(true);
  expect(stopped.sessions[nativeId].pending.some((entry: { payload: { text: string } }) => entry.payload.text === "Pending steer")).toBe(true);
  expect(stopped.calls.filter((call: string) => call.startsWith("POST ") && call.includes("/interrupt"))).toEqual([`POST /api/session/${nativeId}/interrupt?resume=false`]);
  expect(stopped.calls.some((call: string) => call.startsWith("POST ") && call.includes("/background"))).toBe(false);
  await control(request, { op: "settleWorker", childId: detached.childId, text: "Detached report" });
  await control(request, { op: "wakeParent", conversationId });
  await expect(page.locator("#chat-stop")).toBeEnabled();
  await expect(page.locator("#chat-input")).toHaveValue("Draft must survive");
  await expect(page.locator("#chat-queue")).toContainText("Held queue");
  const resumed = await control(request, { op: "state" });
  expect(resumed.calls.filter((call: string) => call.startsWith("POST ") && call.includes("/interrupt"))).toHaveLength(1);
  expect(resumed.calls.filter((call: string) => call.startsWith("POST ") && call.includes("/prompt"))).toHaveLength(2);
});

test("an accepted no-op invents no tasks; unadvertised capability offers no Continue", async ({ page, request }) => {
  const conversationId = await boot(page, request);
  await expect(page.getByRole("button", { name: "Continue while workers run", exact: true })).toBeHidden();
  const worker = await control(request, { op: "launchWorker", conversationId, background: false });
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const dispatched = new Promise<void>(resolve => { entered = resolve; });
  await page.route("**/api/chat/conversations/*/background", async route => { entered(); await gate; await route.continue(); }, { times: 1 });
  const accepted = page.waitForResponse(response => response.url().endsWith("/background") && response.request().method() === "POST");
  const pending = backgroundViaAPI(page, conversationId);
  await dispatched;
  await control(request, { op: "settleWorker", childId: worker.childId });
  release();
  // The request is deliberately held before dispatch. Await its real no-op
  // acknowledgement before inspecting accepted feedback, not elapsed time.
  const response = await accepted;
  await pending;
  expect(response.ok()).toBe(true);
  expect(await response.json()).toEqual({ accepted: true });
  await expect(page.locator("#chat-background-feedback")).toHaveCount(0);
  await expect(page.locator(liveWorkerInspections)).toHaveCount(0);
  expect((await control(request, { op: "state" })).calls.filter((call: string) => call.startsWith("POST ") && call.includes("/background"))).toHaveLength(1);
  await boot(page, request, false);
  await expect(page.getByRole("button", { name: "Continue while workers run", exact: true })).toHaveCount(0);
});

for (const phase of ["running", "exit", "captureBeforeRemove"] as const) {
  test(`shell removal with ${phase} preserves available output and reports the capture outcome truthfully`, async ({ page, request }) => {
    const conversationId = await boot(page, request);
    await control(request, { op: "launchWorker", conversationId, background: false });
    await control(request, { op: "launchWorker", conversationId, background: false });
    const shell = await control(request, { op: "launchShell", conversationId, background: false });
    expect((await backgroundViaAPI(page, conversationId)).status).toBe(200);
    await expect(page.locator(liveWorkerInspections)).toHaveCount(3);
    await openChatWorkers(page);
    await page.locator(`[data-background-task="${shell.taskId}"] [data-inspect-task]`).click();
    await expect(page.locator("#chat-drilldown-output-text")).toContainText("safe shell output");
    if (phase !== "running") await control(request, { op: "shellPhase", shellId: shell.shellId, shellPhase: phase });
    const removed = page.waitForResponse(response => response.url().includes("/tasks/") && response.url().endsWith("/stop"));
    await page.locator("#chat-drilldown-task [data-stop-task]").click();
    const confirmation = page.getByRole("dialog", { name: "Stop shell worker?" });
    await expect(confirmation).toContainText("deletes this job’s saved record and output—even if it has already finished");
    await expect(confirmation).toContainText("Uatu may lose the final result");
    await expect(confirmation).toContainText("output won’t be available after reload");
    await expect(confirmation).toContainText("OpenCode may show “Failed” instead of “Cancelled”");
    await expect(confirmation).toContainText("Your project files are not deleted.");
    if (phase === "exit") {
      await expect(page.locator("#chat-drilldown-task")).toContainText("Ended · result unavailable");
      await expect(page.locator("#chat-drilldown-task")).toContainText("Uatu may lose the final result");
      await expect(page.locator("#chat-drilldown-task [data-task-elapsed]")).toHaveCount(0);
    }
    await page.keyboard.press("Escape");
    await expect(confirmation).toBeHidden();
    await expect(page.locator("#chat-drilldown")).toBeVisible();
    await expect(page.locator("#chat-drilldown-task [data-stop-task]")).toBeFocused();
    expect((await control(request, { op: "state" })).calls.filter((call: string) => call.startsWith("DELETE /api/shell/"))).toHaveLength(0);
    await page.locator("#chat-drilldown-task [data-stop-task]").click();
    await confirmation.getByRole("button", { name: "Stop shell worker", exact: true }).click();
    expect((await removed).ok()).toBe(true);
    if (phase !== "captureBeforeRemove") {
      await expect(page.locator("#chat-drilldown-task [data-stop-task]")).toHaveText("Stopping…");
      await control(request, { op: "shellPhase", shellId: shell.shellId, shellPhase: "capture" });
    }
    await expect(page.locator("#chat-drilldown-task")).toContainText(phase === "captureBeforeRemove" ? "finished" : "failed");
    await expect(page.locator("#chat-drilldown-output-note")).toContainText("Output unavailable");
    await expect(page.locator("#chat-drilldown-output-text")).toContainText("safe shell output");
    await page.keyboard.press("Escape");
    await expect(page.locator(liveWorkerInspections)).toHaveCount(2);
    const state = await control(request, { op: "state" });
    expect(state.calls.filter((call: string) => call.startsWith("POST ") && call.includes("/background"))).toHaveLength(1);
    expect(state.calls.filter((call: string) => call.startsWith("DELETE /api/shell/"))).toHaveLength(1);
    expect(state.shells[shell.shellId]).toMatchObject({ removed: true, waiter: phase === "running" ? "failed" : "exited", captured: true, outputAvailable: false });
    expect(state.calls.some((call: string) => call.startsWith("POST ") && call.includes("/interrupt"))).toBe(false);
  });
}

for (const kind of ["child", "shell"] as const) test(`unknown ${kind} stop stays deduplicated through refresh and reload`, async ({ page, request }) => {
  const conversationId = await boot(page, request);
  const worker = await control(request, { op: kind === "child" ? "launchWorker" : "launchShell", conversationId });
  await control(request, { op: "loseWorkerResponse" });
  let requestId = "";
  page.on("request", request => { if (request.url().includes("/tasks/") && request.url().endsWith("/stop")) requestId = request.postDataJSON().requestId; });
  await openChatWorkers(page);
  await activeTask(page, worker.taskId).locator("[data-stop-task]").click();
  if (kind === "shell") await page.getByRole("dialog", { name: "Stop shell worker?" }).getByRole("button", { name: "Stop shell worker", exact: true }).click();
  await expect(page.locator("#chat-composer-error")).toBeVisible();
  await expect(page.locator("#chat-composer-error")).toContainText("Outcome unknown");
  const retry = await page.request.post(`/api/chat/conversations/${encodeURIComponent(conversationId)}/tasks/${encodeURIComponent(worker.taskId)}/stop`, { headers: { origin: new URL(page.url()).origin }, data: { requestId } });
  expect(retry.status()).toBe(409);
  await page.reload(); await openChatPanel(page);
  await expect(page.locator(liveWorkerInspections)).toHaveCount(1);
  const state = await control(request, { op: "state" });
  const calls = state.calls.filter((call: string) => kind === "child" ? call.startsWith("POST ") && call.includes("/interrupt") : call.startsWith("DELETE /api/shell/"));
  expect(calls).toHaveLength(1);
});

test("historical result inspection stays on the selected occurrence when its child is reused", async ({ page, request }) => {
  const conversationId = await boot(page, request);
  const first = await control(request, { op: "launchWorker", conversationId });
  await control(request, { op: "settleWorker", childId: first.childId, text: "Earlier worker report" });
  await expect(page.locator(`[data-chat-item-id="task:${first.taskId}"]`)).toContainText("finished");
  const later = await control(request, { op: "launchWorker", conversationId, childId: first.childId });
  expect(later.childId).toBe(first.childId);
  await openChatWorkers(page);
  await expect(page.locator(`[data-background-task="${later.taskId}"]`)).toBeVisible();
  for (const group of await page.locator("#chat-items details.chat-activity-group:not([open]) > summary").all()) await group.click();
  const report = page.locator(`[data-chat-item-id="task:${first.taskId}"]`);
  await report.locator("> summary").click();
  await report.getByRole("button", { name: "Open transcript" }).click();
  await expect(page.locator("#chat-drilldown-task")).toContainText("finished");
  await expect(page.locator("#chat-drilldown-task")).not.toContainText("Earlier worker report");
  await expect(page.locator("#chat-drilldown-task [data-stop-task]")).toHaveCount(0);
  await expect(page.locator("#chat-conversation-select")).toHaveValue(conversationId);
  await page.locator("#chat-drilldown-task").getByRole("button", { name: "View worker result" }).click();
  await expect(page.locator("#chat-drilldown")).toBeHidden();
  await expect(report).toContainText("Earlier worker report");
});

test("narrow keyboard worker updates do not steal draft focus without a manual Continue control", async ({ page, request, browserName }) => {
  // Desktop below 900px intentionally yields Chat to Preview; exercise a
  // narrow split panel above that existing layout guard instead.
  await page.setViewportSize({ width: 1100, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  const conversationId = await boot(page, request);
  const worker = await control(request, { op: "launchWorker", conversationId, background: false });
  await openChatWorkers(page);
  await page.locator("#chat-input").fill("Keyboard draft stays here");
  const proceed = page.getByRole("button", { name: "Continue while workers run", exact: true });
  await expect(proceed).toHaveCount(0);
  await page.locator("#chat-input").focus();
  expect((await backgroundViaAPI(page, conversationId)).status).toBe(200);
  await expect(page.locator("#chat-input")).toHaveValue("Keyboard draft stays here");
  const row = activeTask(page, worker.taskId);
  await expect(row).toBeVisible();
  const inspect = (await row.locator("[data-inspect-task]").boundingBox())!;
  const stop = (await row.locator("[data-stop-task]").boundingBox())!;
  expect(inspect.height).toBeGreaterThanOrEqual(44);
  expect(stop.height).toBeGreaterThanOrEqual(28); // Approved desktop density; touch remains 44px.
  expect(stop.x - inspect.x - inspect.width).toBeGreaterThanOrEqual(8);
  await row.locator("[data-inspect-task]").focus();
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(row.locator("[data-stop-task]")).toBeFocused();
  expect(await row.locator("[data-stop-task]").evaluate(element => getComputedStyle(element).outlineStyle)).not.toBe("none");
  await page.locator("#chat-input").focus();
  await control(request, { op: "settleWorker", childId: worker.childId, text: "Keyboard result" });
  await expect(row).toHaveCount(0);
  await expect(page.locator("#chat-input")).toBeFocused();
  await expect(page.locator("#chat-input")).toHaveValue("Keyboard draft stays here");
  expect((await control(request, { op: "state" })).calls.filter((call: string) => call.startsWith("POST ") && call.includes("/background"))).toHaveLength(1);
});

test("provider reconnect recovers a missed pending result while another parent is selected", async ({ page, request }) => {
  const conversationId = await boot(page, request);
  const worker = await control(request, { op: "launchWorker", conversationId });
  await control(request, { op: "finish", conversationId });
  await openChatWorkers(page);
  await expect(page.locator(`[data-background-task="${worker.taskId}"]`)).toBeVisible();
  await page.getByRole("button", { name: "New conversation" }).click();
  await expect(page.locator("#chat-conversation-select")).not.toHaveValue(conversationId);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await control(request, { op: "pauseEvents" });
  expect((await control(request, { op: "state" })).eventSubscribers).toBe(0);
  await control(request, { op: "settleWorker", childId: worker.childId, text: "Missed completion recovered" });
  await control(request, { op: "reconnectEvents" });
  await expect.poll(async () => (await control(request, { op: "state" })).eventSubscribers).toBe(1);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.locator("#chat-conversation-select").selectOption(conversationId);
  const result = page.locator(`[data-chat-item-id="task:${worker.taskId}"]`);
  await expect(result).toContainText("finished");
  await expect(page.locator(liveWorkerInspections)).toHaveCount(0);
  for (const group of await page.locator("#chat-items details.chat-activity-group:not([open]) > summary").all()) await group.click();
  await result.locator("> summary").click();
  await expect(result).toContainText("Missed completion recovered");
  await result.getByRole("button", { name: "Open transcript" }).click();
  await expect(page.locator("#chat-drilldown-items")).toContainText("Missed completion recovered");
  await expect(page.locator("#chat-conversation-select")).toHaveValue(conversationId);
  const state = await control(request, { op: "state" });
  expect(state.calls.filter((call: string) => call.startsWith("POST ") && /\/(background|interrupt)/.test(call))).toEqual([]);
});

test("an oldest-page launch survives return and a terminal result racing the browser snapshot", async ({ page, request }) => {
  const conversationId = await boot(page, request);
  const worker = await control(request, { op: "launchWorker", conversationId });
  await control(request, { op: "appendHistory", conversationId, count: 60 });
  await control(request, { op: "finish", conversationId });
  await page.locator("#chat-input").fill("Draft on paged parent");
  await page.getByRole("button", { name: "New conversation" }).click();
  await expect(page.locator("#chat-conversation-select")).not.toHaveValue(conversationId);
  let release!: () => void;
  let captured!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const reading = new Promise<void>(resolve => { captured = resolve; });
  await page.route(`**/api/chat/conversations/${encodeURIComponent(conversationId)}?*`, async route => {
    const response = await route.fetch(); captured(); await gate; await route.fulfill({ response });
  }, { times: 1 });
  await page.locator("#chat-conversation-select").selectOption(conversationId);
  await reading;
  await control(request, { op: "settleWorker", childId: worker.childId, text: "Result won the stale snapshot" });
  release();
  await expect(page.locator(`[data-chat-item-id="task:${worker.taskId}"]`)).toContainText("finished");
  await expect(page.locator(liveWorkerInspections)).toHaveCount(0);
  await expect(page.locator("#chat-input")).toHaveValue("Draft on paged parent");
  await page.locator("#chat-load-older").click();
  await expect(page.locator(`[data-chat-item-id="task:${worker.taskId}"]`)).toHaveCount(1);
  await expect(page.locator(`[data-chat-item-id="task:${worker.taskId}"]`)).toContainText("finished");
});

test("keyboard child inspection retries the exact hidden child and returns focus without losing the parent draft", async ({ page, request }) => {
  const conversationId = await boot(page, request);
  const worker = await control(request, { op: "launchWorker", conversationId });
  await openChatWorkers(page);
  await page.locator("#chat-input").fill("Preserved reading draft");
  const inspect = page.locator(`[data-background-task="${worker.taskId}"] [data-inspect-task]`);
  await expect(inspect).toBeVisible();
  expect(await page.locator("#chat-conversation-select option").evaluateAll(options => options.map(option => (option as HTMLOptionElement).value))).not.toContain(`opencode:${worker.childId}`);
  const childURL = `**/api/chat/conversations/${encodeURIComponent(`opencode:${worker.childId}`)}?*`;
  await page.route(childURL, route => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Temporary fixture read failure" }) }), { times: 1 });
  await inspect.focus();
  await inspect.press("Enter");
  const retry = page.locator("#chat-drilldown").getByRole("button", { name: /Retry/ });
  await expect(retry).toBeVisible();
  await expect(page.locator("#chat-conversation-select")).toHaveValue(conversationId);
  await retry.click();
  await expect(page.locator("#chat-drilldown-items")).toContainText("Check fixture");
  await page.keyboard.press("Escape");
  await expect(page.locator("#chat-drilldown")).toBeHidden();
  await expect(inspect).toBeFocused();
  await expect(page.locator("#chat-input")).toHaveValue("Preserved reading draft");
  await inspect.press("Enter");
  await expect(page.locator("#chat-drilldown-items")).toContainText("Check fixture");
  await page.keyboard.press("Escape");
  await expect(inspect).toBeFocused();
});

for (const engine of ["chromium", "webkit"] as const) test.describe(`worker controls on ${engine} touch`, () => {
  test.use({ page: async ({ launchBrowser, baseURL }, use) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, reducedMotion: "reduce" });
    await use(page); await browser.close();
  } });
  test("settlement during shell confirmation restores the surviving inspection action", async ({ page, request }, testInfo) => {
    await settleDuringShellConfirmation(page, request);
    await captureScreenshot(page, testInfo, `review-shell-confirmation-focus-${engine}`);
  });
  test("background API updates preserve touch composing without a Continue control", async ({ page, request }, testInfo) => {
    const conversationId = await boot(page, request);
    await control(request, { op: "launchWorker", conversationId, background: false });
    const input = page.locator("#chat-input");
    await input.fill("Keep this composing draft");
    await input.focus();
    const proceed = page.getByRole("button", { name: "Continue while workers run", exact: true });
    await expect(input).toBeFocused();
    await expect(proceed).toHaveCount(0);
    expect((await backgroundViaAPI(page, conversationId)).status).toBe(200);
    await expect.poll(async () => (await control(request, { op: "state" })).calls.filter((call: string) => call.startsWith("POST ") && call.includes("/background")).length).toBe(1);
    await expect(page.locator("#chat-compact-workers-items [data-inspect-task]")).toHaveCount(1);
    await expect(input).toHaveValue("Keep this composing draft");
    await expect(input).toBeFocused();
    await captureScreenshot(page, testInfo, `review-continue-first-touch-${engine}`);
  });
  test("touch work stays collapsed across conversations before and after detachment", async ({ page, request }, testInfo) => {
    const firstId = await boot(page, request);
    const firstWorker = await control(request, { op: "launchWorker", conversationId: firstId, background: false });
    const track = page.locator("#chat-compact-workers");
    await expect(track).not.toHaveAttribute("open");
    // No disclosure interaction: B must not inherit an automatic expansion.
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    await expect(page.locator("#chat-conversation-select")).not.toHaveValue(firstId);
    const secondId = await page.locator("#chat-conversation-select").inputValue();
    await page.locator("#chat-input").fill("Start conversation B work");
    const prompted = page.waitForResponse(response => response.url().endsWith("/prompts"));
    await page.locator("#chat-send").tap();
    expect((await prompted).ok()).toBe(true);
    await control(request, { op: "launchWorker", conversationId: secondId, background: false });
    await expect(track).not.toHaveAttribute("open");
    expect((await backgroundViaAPI(page, secondId)).status).toBe(200);
    await expect(page.locator("#chat-compact-workers-items [data-inspect-task]")).toHaveCount(1);
    await expect(track).not.toHaveAttribute("open");
    const state = await control(request, { op: "state" });
    expect(state.calls.filter((call: string) => call.startsWith("POST ") && call.includes("/background"))).toEqual([`POST /api/session/${secondId.replace(/^opencode:/, "")}/background`]);
    expect(state.sessions[firstWorker.childId].running).toBe(true);
    await captureScreenshot(page, testInfo, `rereview-conversation-switch-${engine}`);
  });
  for (const deliberate of [false, true]) test(`touch detachment ${deliberate ? "preserves deliberate expansion" : "never expands collapsed workers"}`, async ({ page, request }, testInfo) => {
    const conversationId = await boot(page, request);
    await control(request, { op: "launchWorker", conversationId, background: false });
    const track = page.locator("#chat-compact-workers");
    await expect(track).not.toHaveAttribute("open");
    if (deliberate) {
      await page.locator("#chat-stop").focus();
      await track.locator(":scope > summary").tap();
      await expect(track).toHaveAttribute("open");
    }
    expect((await backgroundViaAPI(page, conversationId)).status).toBe(200);
    await expect(page.locator("#chat-compact-workers-items [data-inspect-task]")).toHaveCount(1);
    if (deliberate) await expect(track).toHaveAttribute("open");
    else await expect(track).not.toHaveAttribute("open");
    await captureScreenshot(page, testInfo, `review-detached-${deliberate ? "deliberate" : "automatic"}-${engine}`);
  });
  for (const theme of ["light", "dark"] as const) test(`inspect and Stop have separate targets; settlement keeps the child open (${theme})`, async ({ page, request }, testInfo) => {
    await page.emulateMedia({ colorScheme: theme });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    page.on("response", response => { if (response.status() >= 400 && response.url().includes("/api/chat/")) errors.push(`${response.status()} ${new URL(response.url()).pathname}`); });
    const conversationId = await boot(page, request);
    const worker = await control(request, { op: "launchWorker", conversationId });
    const sibling = await control(request, { op: "launchWorker", conversationId });
    await revealTouchWorkers(page);
    const row = page.locator(`[data-background-task="${worker.taskId}"]`);
    const inspect = row.locator("[data-inspect-task]");
    const stop = row.locator("[data-stop-task]");
    const nextStop = page.locator(`[data-background-task="${sibling.taskId}"] [data-stop-task]`);
    await expect(nextStop).toBeVisible();
    await expect(inspect).toBeVisible();
    const a = (await inspect.boundingBox())!;
    const b = (await stop.boundingBox())!;
    const c = (await nextStop.boundingBox())!;
    expect(c.y - (b.y + b.height)).toBeGreaterThanOrEqual(8);
    for (const box of [a, b]) expect(box.width).toBeGreaterThanOrEqual(44);
    expect(a.height).toBeLessThanOrEqual(48); // Active title and metadata use two lines.
    expect(a.height).toBeGreaterThanOrEqual(40);
    expect(b.height).toBeGreaterThanOrEqual(44); // Worker mutation remains independently safe.
    expect(b.x - (a.x + a.width)).toBeGreaterThanOrEqual(8);
    await expect(page.locator("#chat-compact-workers")).toHaveAttribute("open");
    await captureScreenshot(page, testInfo, `audit-background-${engine}-touch-${theme}-running`);
    await expect(page.locator("#chat-composer-status-live")).toHaveAttribute("aria-live", "polite");
    await page.touchscreen.tap(a.x + a.width + 4, a.y + a.height / 2);
    expect((await control(request, { op: "state" })).calls.some((call: string) => call.startsWith("POST ") && call.includes("/interrupt"))).toBe(false);
    // Native fat-finger adjustment can choose the harmless inspection
    // target in an 8px gap. It must never choose the destructive Stop.
    if (await page.locator("#chat-drilldown").isVisible()) await page.keyboard.press("Escape");
    await expect(page.locator("#chat-drilldown")).toBeHidden();
    // Hardware-keyboard Stop keeps focus on the same worker's surviving
    // inspection action, never a disabled control or the document body.
    await stop.focus();
    await page.keyboard.press("Enter");
    await expect(stop).toBeDisabled();
    await expect(inspect).toBeFocused();
    // Model the reduced visual viewport of an onscreen keyboard. This checks
    // reachability, not a claim of real iOS/Android keyboard validation.
    await page.locator("#chat-input").focus();
    await page.setViewportSize({ width: 390, height: 520 });
    await inspect.scrollIntoViewIfNeeded();
    const reachable = (await inspect.boundingBox())!;
    expect(reachable.y).toBeGreaterThanOrEqual(0);
    expect(reachable.y + reachable.height).toBeLessThanOrEqual(520);
    await inspect.tap();
    await expect(page.locator("#chat-drilldown-items")).toContainText("Check fixture");
    await page.setViewportSize({ width: 390, height: 844 });
    await control(request, { op: "settleWorker", childId: worker.childId, text: "Touch fixture complete" });
    await expect(page.locator("#chat-drilldown-task")).toContainText("finished");
    await captureScreenshot(page, testInfo, `audit-background-${engine}-touch-${theme}-settled`);
    // The unchanged generic usage probe asks this no-usage-capability fixture
    // once and receives its documented unsupported response. No other page,
    // console or chat-network error is accepted.
    expect(errors.sort()).toEqual([
      "409 /api/chat/usage",
      "Failed to load resource: the server responded with a status of 409 (Conflict)",
    ].sort());
  });
});
