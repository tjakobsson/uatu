import type { APIRequestContext, Locator, Page, TestInfo } from "@playwright/test";
import type { ConversationSnapshot } from "../../src/chat/types";
import type { OpenCodeV2FakeSessionState } from "./opencode-v2-fake";
import { expect, test as base } from "./fixtures";
import { attachPageDiagnosticsOnFailure, withEngineBrowsers } from "./page-diagnostics";
import { evidencePath, evidenceRequested, recordEvidence, saveEvidence } from "./evidence";
import { openChatPanel, openChatWorkers } from "./chat-helpers";
import { expectWorkControlVisible, expectWorkTranscriptBudget } from "./work-panel-assertions";

const test = withEngineBrowsers(base);
attachPageDiagnosticsOnFailure(test);

async function captureScreenshot(page: Page, testInfo: TestInfo, name: string) {
  if (!evidenceRequested()) return;
  await page.evaluate(() => document.fonts.ready);
  const target = evidencePath(testInfo, `${name}.png`);
  await page.screenshot({ path: target, animations: "disabled", caret: "hide" });
  await recordEvidence(testInfo, target);
}

async function control(request: APIRequestContext, body: Record<string, unknown>) {
  const response = await request.post("/__e2e/chat", { data: { action: "opencode", ...body } });
  expect(response.ok()).toBe(true);
  return response.json();
}

async function fakeViewport(page: Page) {
  await page.addInitScript(size => {
    const viewport = Object.assign(new EventTarget(), { height: size.height, width: size.width, offsetTop: 0, offsetLeft: 0, scale: 1, pageTop: 0 });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
  }, page.viewportSize()!);
}

async function visualHeight(page: Page, height: number) {
  await page.evaluate(height => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, "height", { configurable: true, value: height });
    Object.defineProperty(viewport, "width", { configurable: true, value: innerWidth });
    viewport.dispatchEvent(new Event("resize"));
  }, height);
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect.poll(() => page.locator("#chat-surface").evaluate(element => parseFloat(element.style.getPropertyValue("--chat-visual-height"))))
    .toBeLessThanOrEqual(height);
}

async function safeAreas(page: Page, insets: { top: number; bottom: number; left: number; right: number }) {
  await page.route("**/*", async route => {
    if (!["stylesheet", "script", "document"].includes(route.request().resourceType())) return route.fallback();
    const response = await route.fetch();
    if (!/css|javascript|html/.test(response.headers()["content-type"] ?? "")) return route.fulfill({ response });
    const body = (await response.text()).replace(/env\(\s*safe-area-inset-(top|right|bottom|left)\s*(,[^()]*(\([^()]*\))?[^()]*)?\)/g, (_match, edge: keyof typeof insets) => `${insets[edge]}px`);
    await route.fulfill({ response, body });
  });
}

async function boot(page: Page, request: APIRequestContext) {
  await request.post("/__e2e/reset");
  await request.post("/__e2e/chat", { data: { action: "agents", stack: "opencode-v2", backgroundPreview: true } });
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json());
  await page.goto(`/?t=${encodeURIComponent(token)}`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  if (await page.locator("html").getAttribute("data-ui-mode") === "touch") await page.locator("#touch-tab-chat").tap();
  else await openChatPanel(page);
  await expect(page.locator("#chat-state")).not.toContainText("Loading chat");
  await page.getByRole("button", { name: "New conversation", exact: true }).click();
  await expect(page.locator("#chat-conversation-select")).not.toHaveValue("");
  return page.locator("#chat-conversation-select").inputValue();
}

async function submit(page: Page, text: string, delivery: "steer" | "queue" = "steer") {
  const touch = await page.locator("html").getAttribute("data-ui-mode") === "touch";
  const activate = async (selector: string) => touch ? page.locator(selector).tap() : page.locator(selector).click();
  await page.locator("#chat-input").fill(text);
  // The composer drops a submission while it still settles the previous
  // acceptance, which can outlast the network response this helper awaited.
  // A tap waits for Send to be enabled; the keyboard path must wait too.
  await expect(page.locator("#chat-send")).toBeEnabled();
  const accepted = page.waitForResponse(response => response.url().endsWith("/prompts"));
  if (delivery === "queue") {
    await page.locator("#chat-input").press("Alt+Enter");
  } else await activate("#chat-send");
  expect((await accepted).ok()).toBe(true);
  await expect(page.locator("#chat-input")).toHaveValue("");
}

async function loaded(page: Page, request: APIRequestContext, { workersBeforeFinalTurn = false } = {}) {
  const id = await boot(page, request);
  const launchWorkers = async () => {
    await control(request, { op: "launchWorker", conversationId: id, background: false });
    await control(request, { op: "launchWorker", conversationId: id });
    await expect(page.locator("#chat-compact-workers-items [data-worker-item]")).toHaveCount(2);
  };
  for (let index = 1; index <= 3; index++) {
    await submit(page, `Question ${index}`);
    // This opt-in keeps the launches on the retained side of a later Revert.
    if (workersBeforeFinalTurn && index === 3) await launchWorkers();
    await control(request, { op: "finish", conversationId: id, text: `Answer ${index}. ${"Readable conversation content. ".repeat(12)}` });
    await expect(page.locator("#chat-items")).toContainText(`Answer ${index}.`);
  }
  await submit(page, "Start the work");
  await submit(page, "Steer one");
  await submit(page, "Steer two");
  await submit(page, "Queued work", "queue");
  await expect(page.locator(".chat-queued-message")).toHaveCount(3);
  if (!workersBeforeFinalTurn) await launchWorkers();
  return id;
}

/** A turn runs in the seeded conversation, so the composer also holds Stop:
 *  its fullest row. */
async function turnRuns(page: Page, request: APIRequestContext) {
  const conversationId = await page.locator("#chat-conversation-select").inputValue();
  expect((await request.post("/__e2e/chat", { data: { action: "status", conversationId, status: "running" } })).ok()).toBe(true);
  await expect(page.locator("#chat-stop")).toBeVisible();
}

async function containedControls(page: Page, height: number, { idle = false } = {}) {
  if (idle) await expect(page.locator("#chat-stop")).toBeHidden();
  await expect.poll(() => page.locator(".chat-header").evaluate(element => element.getBoundingClientRect().top)).toBeGreaterThanOrEqual(0);
  const touch = await page.locator("html").getAttribute("data-ui-mode") === "touch";
  for (const id of [...(touch ? ["chat-configuration-trigger"] : []), "chat-send", ...(idle ? [] : ["chat-stop"])]) {
    const control = page.locator(`#${id}`);
    await expect(control).toBeVisible();
    await expect.poll(() => control.evaluate(element => element.getBoundingClientRect().bottom)).toBeLessThanOrEqual(height);
    const box = (await control.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(touch ? 44 : 32);
    expect(await control.evaluate(element => { const b = element.getBoundingClientRect(); const hit = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2); return hit === element || element.contains(hit); })).toBe(true);
  }
  expect(await page.locator("#chat-surface").evaluate(element => element.scrollTop)).toBe(0);
}

async function workControlExposure(control: Locator) {
  return control.evaluate(node => {
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    const ring = node.matches(":focus-visible") && style.outlineStyle !== "none"
      ? Math.max(0, parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset)) : 0;
    let top = 0, bottom = innerHeight, left = 0, right = innerWidth;
    const clips: unknown[] = [];
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      const css = getComputedStyle(parent);
      if (!/(auto|scroll|hidden|clip)/.test(`${css.overflowX} ${css.overflowY}`)) continue;
      const rect = parent.getBoundingClientRect();
      clips.push({ id: parent.id, className: parent.className, top: rect.top, bottom: rect.bottom, client: parent.clientHeight, scroll: parent.scrollTop });
      top = Math.max(top, rect.top + parent.clientTop); bottom = Math.min(bottom, rect.top + parent.clientTop + parent.clientHeight);
      left = Math.max(left, rect.left + parent.clientLeft); right = Math.min(right, rect.left + parent.clientLeft + parent.clientWidth);
    }
    return { height: box.height, ring, focusVisible: node.matches(":focus-visible"), top: box.top - ring - top, bottom: bottom - box.bottom - ring, left: box.left - ring - left, right: right - box.right - ring, clips };
  });
}

for (const engine of ["chromium", "webkit"] as const) for (const scene of [
  { mode: "desktop", touch: false, width: 1280 },
  { mode: "touch", touch: true, width: 390 },
  { mode: "desktop", touch: true, width: 1024 },
] as const) test.describe(`disclosure policy ${engine} ${scene.mode} ${scene.touch ? "coarse" : "fine"}`, () => {
  test.use({ page: async ({ launchBrowser, baseURL }, use) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, viewport: { width: scene.width, height: 900 }, hasTouch: scene.touch, isMobile: scene.touch, reducedMotion: "reduce" });
    await page.addInitScript(mode => {
      localStorage.setItem("uatu:presentation:v1:%2F:uatu:ui-mode", mode);
      localStorage.setItem("uatu:presentation:v1:%2F:uatu:chat-panel", JSON.stringify({ open: true, fraction: 0.8 }));
    }, scene.mode);
    // A 1024px desktop split needs the existing collapsed sidebar to fit its
    // 340px Chat + 360px Preview minima. This is not a disclosure-policy gate.
    if (scene.mode === "desktop" && scene.touch) await page.addInitScript(() => localStorage.setItem("uatu:presentation:v1:%2F:uatu:sidebar-collapsed", "1"));
    await use(page); await browser.close();
  } });
  test("native pointer and keyboard choices survive live work; new desktop batches reopen", async ({ page, request }, info) => {
    const id = await boot(page, request);
    await submit(page, "Start disclosure policy work");
    const worker = await control(request, { op: "launchWorker", conversationId: id });
    const workers = page.locator("#chat-compact-workers");
    const header = workers.locator(":scope > summary");
    const pending = page.locator("[data-pending-toggle]");
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", scene.mode);
    await expect(workers.locator("[data-worker-id]")).toHaveCount(1);
    if (scene.mode === "desktop") await expect(workers).toHaveAttribute("open");
    else { await expect(workers).not.toHaveAttribute("open"); await header.tap(); }
    // Delay only notification of the next native toggle, not its native click
    // or DOM default. A stream paint must observe that click before writing open.
    await workers.evaluate(node => node.addEventListener("toggle", event => event.stopImmediatePropagation(), { capture: true, once: true }));
    if (scene.touch) await header.tap(); else await header.click();
    await expect(workers).not.toHaveAttribute("open");
    const sibling = await control(request, { op: "launchWorker", conversationId: id });
    await expect(workers.locator("[data-worker-id]")).toHaveCount(2);
    await expect(workers).not.toHaveAttribute("open");
    await header.press("Enter");
    await expect(workers).toHaveAttribute("open");
    await header.press("Space");
    await expect(workers).not.toHaveAttribute("open");
    const third = await control(request, { op: "launchWorker", conversationId: id });
    await expect(workers.locator("[data-worker-id]")).toHaveCount(3);
    await expect(workers).not.toHaveAttribute("open");

    await submit(page, "Pending first", "queue");
    await expect(pending).toHaveAttribute("aria-expanded", String(scene.mode === "desktop"));
    if (scene.mode === "desktop") await pending.click();
    await submit(page, "Pending second", "queue");
    await expect(pending).toHaveAttribute("aria-expanded", "false");
    await page.locator("#chat-input").fill("Retain composing focus and draft");
    await page.locator("#chat-input").focus();
    const top = await page.locator("#chat-timeline").evaluate(node => node.scrollTop);
    for (const child of [worker, sibling, third]) await control(request, { op: "settleWorker", childId: child.childId });
    await expect(page.locator("#chat-compact-workers-label")).toHaveText("3 finished");
    await expect(workers).not.toHaveAttribute("open");
    await expect(page.locator("#chat-input")).toBeFocused();
    expect(await page.locator("#chat-timeline").evaluate(node => node.scrollTop)).toBe(top);
    await captureScreenshot(page, info, `disclosure-${engine}-${scene.mode}-${scene.touch}-collapsed`);
    const next = await control(request, { op: "launchWorker", conversationId: id });
    await expect(page.locator("#chat-compact-workers-label")).toHaveText("1 working · 3 finished");
    if (scene.mode === "desktop") await expect(workers).toHaveAttribute("open");
    else { await expect(workers).not.toHaveAttribute("open"); await header.tap(); }
    await page.locator("#chat-input").focus();
    await control(request, { op: "settleWorker", childId: next.childId });
    await expect(page.locator("#chat-compact-workers-label")).toHaveText("4 finished");
    await expect(workers).toHaveAttribute("open"); // settlement never forces it closed
    await expect(page.locator("#chat-input")).toHaveValue("Retain composing focus and draft");
    await expect(page.locator("#chat-input")).toBeFocused();
    await expect(pending).toHaveAttribute("aria-expanded", "false");
    await captureScreenshot(page, info, `disclosure-${engine}-${scene.mode}-${scene.touch}-settled-open`);
    if (scene.mode === "desktop" && scene.touch) {
      await page.getByRole("button", { name: "Switch to touch layout", exact: true }).tap();
      await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
      await page.locator("#touch-tab-chat").tap();
      await expect(workers).not.toHaveAttribute("open"); // desktop auto-open is not a touch choice
      await expect(pending).toHaveAttribute("aria-expanded", "false");
      await header.tap(); await pending.tap();
      await expect(workers).toHaveAttribute("open");
      await expect(pending).toHaveAttribute("aria-expanded", "true");
      await page.locator("#touch-tab-files").tap();
      await page.getByRole("button", { name: "Switch to desktop layout", exact: true }).tap();
      await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
      await expect(workers).toHaveAttribute("open");
      await expect(pending).toHaveAttribute("aria-expanded", "false"); // touch's explicit open stays touch-local
    }
    await page.reload();
    if (scene.mode === "touch") await page.locator("#touch-tab-chat").tap(); else await openChatPanel(page);
    await expect(page.locator("#chat-compact-workers-label")).toHaveText("4 finished");
    await expect(workers).not.toHaveAttribute("open"); // hydration of history alone is not new active work
    await expect(pending).toHaveAttribute("aria-expanded", String(scene.mode === "desktop"));
  });
});

for (const engine of ["chromium", "webkit"] as const) test.describe(`mobile layout ${engine}`, () => {
  for (const scene of [{ width: 390, height: 844, visual: 380 }, { width: 844, height: 390, visual: 230 }]) test(`uncertain feedback preserves draft width and inline picker ${scene.width}`, async ({ page, request }, testInfo) => {
    const id = await loaded(page, request);
    await page.route("**/prompts", async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), automaticBackground: "unknown" } });
    });
    await submit(page, "Steer with uncertain background outcome");
    await page.unroute("**/prompts");
    await page.locator("#chat-input").fill("Keep this editable draft");
    await page.setViewportSize({ width: scene.width, height: scene.height });
    await page.locator("#chat-input").focus();
    await visualHeight(page, scene.visual);
    const warning = page.locator("#chat-action-feedback");
    await expect(warning).toContainText("automatic backgrounding still unconfirmed");
    await expect(warning).toContainText("Steer with uncertain background outcome");
    await expect(warning).toBeVisible();
    expect((await page.locator("#chat-input").boundingBox())!.width).toBeGreaterThanOrEqual(140);
    await containedControls(page, scene.visual);
    await expectWorkTranscriptBudget(page, scene.visual);
    if (scene.visual === 230) {
      // Both closed headers (30 + 30), their 8px gap and 4px bottom padding
      // and the composer leave the remainder. The conversation header is not
      // in the sum: with this little left for the transcript it yields while
      // the keyboard is up. The composer's input keeps its two-line minimum.
      // Two lines fit here (closed cards, 100% text): no fallback, and the
      // input is two whole lines tall, not just its current min-height.
      await expect(page.locator("#chat-surface")).not.toHaveAttribute("data-chat-input-one-line");
      const input = await page.locator("#chat-input").evaluate(element => {
        const css = getComputedStyle(element);
        return { height: element.getBoundingClientRect().height, twoLines: 2 * parseFloat(css.lineHeight) + parseFloat(css.paddingTop) + parseFloat(css.paddingBottom) };
      });
      expect(input.height, JSON.stringify(input)).toBeGreaterThanOrEqual(input.twoLines - 0.5);
      const composer = await page.locator("#chat-composer").evaluate(element => element.getBoundingClientRect().height);
      await expect.poll(() => page.locator("#chat-timeline").evaluate(element => element.clientHeight)).toBeCloseTo(230 - 72 - composer, -0.5);
      await expect(page.locator("html")).toHaveAttribute("data-chat-typing-room", "");
      await expect(page.locator(".chat-header")).toBeHidden();
      await expectWorkControlVisible(page.locator("#chat-compact-workers > summary"));
      await expectWorkControlVisible(page.locator("[data-pending-toggle]"));
    }
    await page.locator("#chat-configuration-trigger").tap();
    await expect(page.locator("#chat-configuration-dialog")).toBeVisible();
    await expect(page.locator("#chat-attach")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("#chat-input")).toHaveValue("Keep this editable draft");
    await captureScreenshot(page, testInfo, `mobile-${engine}-unknown-${scene.width}`);
    await control(request, { op: "finish", conversationId: id });
    await expect(warning).toContainText("automatic backgrounding still unconfirmed");
    await expect(warning).toContainText("Steer with uncertain background outcome");
  });

  test("compact disclosures retain deliberate state and leave safety outside the collapse", async ({ page, request }, testInfo) => {
    const id = await loaded(page, request);
    const pending = page.locator("[data-pending-toggle]");
    const workers = page.locator("#chat-compact-workers");
    await expect(pending).toHaveText("2 steers · 1 queued");
    await expect(pending).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator("#chat-queue-items")).toBeHidden();
    await expect(workers).not.toHaveAttribute("open");
    await expect(page.locator("#chat-compact-workers-label")).toHaveText("2 working");
    await pending.tap();
    await workers.locator(":scope > summary").tap();
    await expect(page.locator("#chat-queue-items")).toBeVisible();
    await expect(workers).toHaveAttribute("open");
    await page.getByRole("button", { name: "New conversation", exact: true }).tap();
    await expect(page.locator("#chat-conversation-select")).not.toHaveValue(id);
    await page.locator("#chat-conversation-select").selectOption(id);
    await expect(pending).toHaveAttribute("aria-expanded", "true");
    await expect(workers).toHaveAttribute("open");
    await pending.tap();
    await workers.locator(":scope > summary").tap();
    const reverted = page.waitForResponse(response => response.url().endsWith("/revert"));
    await page.locator("#chat-items").getByRole("button", { name: "Revert message", exact: true }).last().tap();
    expect((await reverted).ok()).toBe(true);
    await expect(page.locator("#chat-queue-items")).toBeHidden();
    await expect(page.locator("#chat-queue-note")).toContainText("delivered together with your replacement");
    await expect(page.getByRole("button", { name: "Send 2 paused steers now", exact: true })).toBeVisible();
    await captureScreenshot(page, testInfo, `mobile-${engine}-compact-disclosures`);
  });

  test("inline picker owns one layer, consumes outside taps and restores its real invoker", async ({ page, request }) => {
    await loaded(page, request);
    const options = page.locator("#chat-configuration-trigger");
    const menu = page.locator("#chat-configuration-dialog");
    await expect(page.locator("#chat-options-toggle, #chat-options-menu")).toHaveCount(0);
    await page.locator("#chat-input").fill("Keep this draft");
    await page.locator("#chat-input").focus();
    await options.tap();
    await expect(menu).toBeVisible();
    await expect(options).toHaveAttribute("aria-expanded", "true");
    const mutations: string[] = [];
    page.on("request", request => { if (request.method() === "POST" && /\/(prompts|cancel)$/.test(request.url())) mutations.push(request.url()); });
    // The picker is a bottom sheet, unlike the removed floating Options box.
    // Its real outside region is above the sheet, not over the covered Send.
    const sheet = (await page.locator(".chat-configuration-sheet").boundingBox())!;
    expect(sheet.y).toBeGreaterThan(8);
    await page.touchscreen.tap(8, 8);
    await expect(menu).toBeHidden();
    expect(mutations).toEqual([]);
    await expect(page.locator("#chat-input")).toHaveValue("Keep this draft");
    await options.tap();
    await expect(menu).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("#chat-configuration-dialog")).toBeHidden();
    await expect(page.locator("#chat-input")).toBeFocused();
    // Touch preserves composing focus; keyboard activation owns the real pill.
    await options.focus();
    await options.press("Enter");
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(options).toBeFocused();
  });

  for (const enlarged of [false, true]) test(`expanded compact dock and picker retain target and visual bounds${enlarged ? " with enlarged text" : ""}`, async ({ page, request }, testInfo) => {
    await loaded(page, request);
    await page.locator("#chat-input").blur();
    if (enlarged) await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
    await page.locator("[data-pending-toggle]").tap();
    await page.locator("#chat-compact-workers > summary").tap();
    await expect(page.locator("#chat-queue-items")).toBeVisible();
    const scale = enlarged ? 2 : 1;
    await expect(page.locator(".chat-worker-name").first()).toHaveCSS("font-size", `${14 * scale}px`);
    await expect(page.locator(".chat-worker-model").first()).toHaveCSS("font-size", `${11 * scale}px`);
    const dock = await page.locator("#chat-work-dock").boundingBox();
    await saveEvidence(testInfo, `compact-${engine}-${enlarged ? "enlarged" : "standard"}-bounds.json`, JSON.stringify(await page.evaluate(() => Object.fromEntries(["chat-surface", "chat-composer", "chat-work-dock", "chat-configuration-trigger", "chat-send", "chat-stop"].map(id => {
      const node = document.getElementById(id)!;
      const rect = node.getBoundingClientRect(); const style = getComputedStyle(node);
      return [id, { x: rect.x, y: rect.y, width: rect.width, height: rect.height, maxHeight: style.maxHeight, minHeight: style.minHeight, available: style.getPropertyValue("--chat-work-available") }];
    }))), null, 2));
    await captureScreenshot(page, testInfo, `compact-${engine}-${enlarged ? "enlarged" : "standard"}-expanded`);
    const capacity = await page.locator("#chat-work-dock").evaluate(n => parseFloat(n.style.getPropertyValue("--chat-work-expanded-capacity")));
    expect(dock!.height).toBeLessThanOrEqual(capacity + 1);
    expect(await page.locator(".chat-transcript-area").evaluate(n => n.clientHeight)).toBeGreaterThanOrEqual(32);
    for (const id of ["chat-configuration-trigger", "chat-send", "chat-stop"]) {
      const target = page.locator(`#${id}`);
      const box = (await target.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(44); expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(390);
      expect(box.y + box.height).toBeLessThanOrEqual(844);
    }
    await page.locator("#chat-configuration-trigger").tap();
    const menu = (await page.locator("#chat-configuration-dialog").boundingBox())!;
    expect(menu.y).toBeGreaterThanOrEqual(0); expect(menu.y + menu.height).toBeLessThanOrEqual(844);
    expect(menu.x).toBeGreaterThanOrEqual(0); expect(menu.x + menu.width).toBeLessThanOrEqual(390);
    await page.locator("#chat-configuration-done").scrollIntoViewIfNeeded();
    const settings = (await page.locator("#chat-configuration-done").boundingBox())!;
    expect(settings.width).toBeGreaterThanOrEqual(44); expect(settings.height).toBeGreaterThanOrEqual(44);
    await captureScreenshot(page, testInfo, `compact-${engine}-${enlarged ? "enlarged" : "standard"}-picker`);
  });
  test.use({ page: async ({ launchBrowser, baseURL }, use) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, reducedMotion: "reduce" });
    await fakeViewport(page);
    await use(page);
    await browser.close();
  } });

  test("outside picker touch dismisses without activating Revert", async ({ page, request }, testInfo) => {
    await boot(page, request);
    await submit(page, "Start the work");
    await page.locator("#chat-input").fill("Private draft");
    const mutations: string[] = [];
    page.on("request", request => { if (request.method() === "POST" && /\/(revert|undo|prompts)$/.test(request.url())) mutations.push(new URL(request.url()).pathname); });
    await page.locator("#chat-configuration-trigger").tap();
    await expect(page.locator("#chat-configuration-dialog")).toBeVisible();
    const revert = (await page.locator("#chat-items").getByRole("button", { name: "Revert message", exact: true }).boundingBox())!;
    await page.touchscreen.tap(revert.x + revert.width / 2, revert.y + revert.height / 2);
    await expect(page.locator("#chat-configuration-dialog")).toBeHidden();
    expect(mutations).toEqual([]);
    await expect(page.locator("#chat-input")).toHaveValue("Private draft");
    await expect(page.locator("#chat-items")).toContainText("Start the work");
    await captureScreenshot(page, testInfo, `mobile-${engine}-outside-dismiss`);
  });

  for (const size of [{ width: 844, height: 390 }, { width: 667, height: 375 }]) test(`landscape hard limit ${size.width}x${size.height}`, async ({ page, request }, testInfo) => {
    await loaded(page, request);
    await page.locator("#chat-input").blur();
    await page.setViewportSize(size);
    await visualHeight(page, size.height);
    await containedControls(page, size.height);
    await captureScreenshot(page, testInfo, `mobile-${engine}-landscape-${size.width}`);
  });

  for (const height of [450, 380]) test(`portrait keyboard hard limit ${height}`, async ({ page, request }, testInfo) => {
    await loaded(page, request);
    await page.locator("#chat-input").focus();
    await visualHeight(page, height);
    await containedControls(page, height);
    await captureScreenshot(page, testInfo, `mobile-${engine}-keyboard-${height}`);
  });

  test("keyboard keeps paused batch counts and replacement warning readable", async ({ page, request }, testInfo) => {
    await loaded(page, request);
    const reverted = page.waitForResponse(response => response.url().endsWith("/revert"));
    await page.locator("#chat-items").getByRole("button", { name: "Revert message", exact: true }).last().tap();
    expect((await reverted).ok()).toBe(true);
    await expect(page.locator("#chat-queue-note")).toContainText("delivered together with your replacement");
    await visualHeight(page, 380);
    await expect(page.locator("#chat-queue")).toBeVisible();
    await expect(page.locator(".chat-queue-header")).toContainText("2 steers · 1 queued");
    const batch = page.getByRole("button", { name: "Send 2 paused steers now", exact: true });
    await expect(batch).toBeVisible();
    for (const selector of ["#chat-queue-note", ".chat-queue-header"]) {
      await expect.poll(() => page.locator(selector).evaluate(element => element.getBoundingClientRect().top)).toBeGreaterThanOrEqual(0);
      await expect.poll(() => page.locator(selector).evaluate(element => element.getBoundingClientRect().bottom)).toBeLessThanOrEqual(380);
    }
    expect((await batch.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await captureScreenshot(page, testInfo, `mobile-${engine}-replacement-keyboard`);
  });

  test("editing a dock entry keeps pending counts visible while typing", async ({ page, request }, testInfo) => {
    await loaded(page, request);
    await page.locator("[data-pending-toggle]").tap();
    await page.locator('[data-delivery="queue"] [data-queue-edit]').tap();
    await expect(page.locator("#chat-input")).toHaveValue("Queued work");
    await expect(page.locator("#chat-input")).toBeFocused();
    await visualHeight(page, 380);
    await expect(page.locator("#chat-queue")).toBeVisible();
    await expect(page.locator(".chat-queue-header")).toContainText("2 steers");
    await containedControls(page, 380);
    await captureScreenshot(page, testInfo, `mobile-${engine}-edit-keyboard`);
  });

  for (const scene of [
    { width: 390, height: 844, visual: 380 },
    { width: 390, height: 844, visual: 450 },
    { width: 844, height: 390, visual: 390 },
    { width: 844, height: 390, visual: 230 },
    { width: 768, height: 1024, visual: 700 },
    { width: 1024, height: 768, visual: 500 },
  ]) for (const expanded of [false, true]) test(`conversation budget ${scene.width}x${scene.height} visual ${scene.visual}${expanded ? " expanded" : " collapsed"}`, async ({ page, request }, testInfo) => {
    await safeAreas(page, scene.width === 390 ? { top: 47, bottom: 34, left: 0, right: 0 } : scene.width === 844 ? { top: 0, bottom: 21, left: 47, right: 47 } : { top: 24, bottom: 20, left: 0, right: 0 });
    await loaded(page, request);
    if (expanded) {
      await page.locator("#chat-input").blur();
      await page.locator("[data-pending-toggle]").tap();
      await page.locator("#chat-compact-workers > summary").tap();
    }
    await page.setViewportSize({ width: scene.width, height: scene.height });
    if (scene.visual < scene.height) await page.locator("#chat-input").focus();
    else await page.locator("#chat-input").blur();
    await visualHeight(page, scene.visual);
    await containedControls(page, scene.visual);
    await expect(page.locator("[data-pending-toggle]")).toHaveAttribute("aria-expanded", String(expanded));
    if (expanded) await expect(page.locator("#chat-compact-workers")).toHaveAttribute("open");
    else await expect(page.locator("#chat-compact-workers")).not.toHaveAttribute("open");
    await saveEvidence(testInfo, `budget-${engine}-${scene.width}-${scene.visual}-${expanded}.json`, JSON.stringify(await page.evaluate(() => Object.fromEntries(["chat-surface", "chat-composer", "chat-work-dock", "chat-compact-workers", "chat-queue", "chat-timeline"].map(id => {
      const node = document.getElementById(id)!; const box = node.getBoundingClientRect();
      return [id, { top: box.top, height: box.height, bottom: box.bottom, maxHeight: getComputedStyle(node).maxHeight }];
    }))), null, 2));
    // Independent pinned headers and whole actions take precedence only when
    // the normal reading share is physically infeasible. Derive that minimum
    // from real controls, not the implementation's budget custom properties.
    const requiredWork = await page.locator("#chat-work-dock").evaluate(dock => {
      const workers = dock.querySelector<HTMLDetailsElement>("#chat-compact-workers")!;
      const queue = dock.querySelector<HTMLElement>("#chat-queue")!;
      const header = (card: Element, selector: string) => card.querySelector(selector)!.getBoundingClientRect().height + 2;
      const workerBody = workers.open ? Math.min(48, workers.querySelector<HTMLElement>("#chat-compact-workers-items")!.scrollHeight) : 0;
      const content = queue.querySelector<HTMLElement>(".chat-queue-content")!;
      const action = Math.max(32, ...[...content.querySelectorAll(".chat-queued-action")].map(button => button.getBoundingClientRect().height));
      return header(workers, "summary") + workerBody + header(queue, ".chat-queue-header") + Math.min(content.scrollHeight, action + 8) + 12;
    });
    const reading = await page.locator("#chat-surface").evaluate(element => {
      const dock = document.querySelector("#chat-work-dock")!.getBoundingClientRect().height;
      const transcript = document.querySelector(".chat-transcript-area")!.getBoundingClientRect().height;
      return { height: element.clientHeight, fixed: element.clientHeight - dock - transcript };
    });
    const remaining = Math.max(0, reading.height - reading.fixed);
    const reserve = expanded ? Math.min(remaining, 96, Math.max(32, remaining * .2), Math.max(Math.min(16, remaining * .1), remaining - requiredWork)) : scene.visual * (scene.width === 390 || scene.width === 844 ? .4 : .35);
    await expect.poll(() => page.locator("#chat-timeline").evaluate(element => element.clientHeight)).toBeGreaterThanOrEqual(Math.min(reserve, Math.max(0, remaining - requiredWork)) - 1);
    const metrics = await page.locator("#chat-surface").evaluate(element => ({ surface: element.clientHeight, scrollTop: element.scrollTop, dock: document.querySelector("#chat-work-dock")!.getBoundingClientRect().height, overlay: getComputedStyle(document.querySelector("#chat-work-dock")!).position === "absolute", timeline: document.querySelector("#chat-timeline")!.getBoundingClientRect().height }));
    const hardwareEditing = await page.locator("html").evaluate(node => node.hasAttribute("data-chat-editing") && !node.hasAttribute("data-chat-keyboard"));
    const cap = hardwareEditing ? 0.24 : scene.width >= 768 ? 0.25 : 0.35;
    expect(metrics.overlay).toBe(false);
    expect(metrics.dock).toBeLessThanOrEqual(Math.max(expanded ? remaining - reserve : scene.visual * cap, requiredWork) + 1);
    const dock = (await page.locator("#chat-work-dock").boundingBox())!;
    const transcript = (await page.locator(".chat-transcript-area").boundingBox())!;
    expect(dock.y).toBeGreaterThanOrEqual(transcript.y + transcript.height - 1);
    if (expanded) {
      const stop = page.locator("#chat-compact-workers [data-stop-task]").first();
      await stop.scrollIntoViewIfNeeded();
      await stop.focus();
      const exposure = await workControlExposure(stop);
      expect(exposure.height).toBeGreaterThanOrEqual(44);
      expect(exposure.top).toBeGreaterThanOrEqual(-1);
      expect(exposure.bottom).toBeGreaterThanOrEqual(-1);
      expect(await stop.evaluate(node => { const box = node.getBoundingClientRect(); return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)); })).toBe(true);
      await captureScreenshot(page, testInfo, `mobile-${engine}-${scene.width}-${scene.visual}-bottom-workers`);
    }
    await saveEvidence(testInfo, `mobile-${engine}-${scene.width}-${scene.visual}.json`, JSON.stringify(metrics, null, 2));
    await page.locator("#chat-configuration-trigger").tap();
    {
      const options = (await page.locator("#chat-configuration-dialog").boundingBox())!;
      expect(options.y).toBeGreaterThanOrEqual(0);
      expect(options.y + options.height).toBeLessThanOrEqual(scene.visual);
      expect(options.x).toBeGreaterThanOrEqual(0);
      expect(options.x + options.width).toBeLessThanOrEqual(scene.width);
      await captureScreenshot(page, testInfo, `mobile-${engine}-${scene.width}-${scene.visual}-picker`);
    }
    await page.keyboard.press("Escape");
  });

  test("landscape keyboard shares space with the replacement warning and paused batch", async ({ page, request }, testInfo) => {
    await safeAreas(page, { top: 0, bottom: 21, left: 47, right: 47 });
    const id = await loaded(page, request, { workersBeforeFinalTurn: true });
    const nativeMessages = async (): Promise<OpenCodeV2FakeSessionState["messages"]> => {
      const state = await control(request, { op: "state" });
      return state.sessions[id.replace(/^opencode:/, "")].messages;
    };
    const snapshot = async (): Promise<ConversationSnapshot> => {
      const response = await page.request.get(`/api/chat/conversations/${encodeURIComponent(id)}`);
      expect(response.ok()).toBe(true);
      return response.json();
    };
    const stored = await nativeMessages();
    const boundary = stored.findIndex(message => message.type === "user" && message.text === "Start the work");
    const thirdQuestion = stored.findIndex(message => message.type === "user" && message.text === "Question 3");
    // Question 3 is followed by exactly two launch records and its final answer,
    // all before the final user turn. Read native storage, not injected DOM.
    expect(thirdQuestion).toBeGreaterThanOrEqual(0);
    expect(boundary - thirdQuestion).toBe(4);
    const launches = stored.slice(thirdQuestion + 1, boundary - 1);
    expect(launches.map(message => message.type)).toEqual(["assistant", "assistant"]);
    const before = await snapshot();
    const tools = before.items.filter(item => item.type === "tool" && item.name === "subagent");
    expect(tools).toHaveLength(2);
    const reverted = page.waitForResponse(response => response.url().endsWith("/revert"));
    await page.locator("#chat-items").getByRole("button", { name: "Revert message", exact: true }).last().tap();
    expect((await reverted).ok()).toBe(true);
    const after = await snapshot();
    const boundaryId = `message:${stored[boundary]!.id}`;
    expect(after.reversibleHistory?.revertedMessages.map(message => message.id)).toEqual([boundaryId]);
    expect(after.items.some(item => item.id === boundaryId)).toBe(false);
    expect(after.items.filter(item => item.type === "tool" && item.name === "subagent").map(item => item.id)).toEqual(tools.map(item => item.id));
    const retained = (await nativeMessages()).slice(0, boundary);
    expect(retained).toEqual(stored.slice(0, boundary));
    await expect(page.locator("#chat-compact-workers-items [data-worker-item]")).toHaveCount(2);
    await saveEvidence(testInfo, `landscape-${engine}-retained-launches.json`, JSON.stringify({ stored, boundaryId, launches, retained, tools, activeItemIds: after.items.map(item => item.id), reversibleHistory: after.reversibleHistory }, null, 2));
    await page.setViewportSize({ width: 844, height: 390 });
    await visualHeight(page, 230);
    await containedControls(page, 230, { idle: true });
    await expect(page.locator("#chat-queue-note")).toBeVisible();
    const batch = page.getByRole("button", { name: "Send 2 paused steers now", exact: true });
    expect((await batch.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await expectWorkTranscriptBudget(page, 230);
    await expectWorkControlVisible(page.locator("#chat-compact-workers > summary"));
    await expectWorkControlVisible(page.locator("[data-pending-toggle]"));
    await batch.focus();
    await expectWorkControlVisible(batch);
    await containedControls(page, 230, { idle: true });
    await captureScreenshot(page, testInfo, `mobile-${engine}-landscape-replacement-230`);
  });

  for (const width of [667, 844]) for (const activation of ["click", "tap", "keyboard"] as const) test(`landscape Revert ${activation} activates once at ${width}px`, async ({ page, request }) => {
    await safeAreas(page, { top: 0, bottom: 21, left: width === 844 ? 47 : 0, right: width === 844 ? 47 : 0 });
    await loaded(page, request);
    await page.setViewportSize({ width, height: width === 844 ? 390 : 375 });
    await visualHeight(page, width === 844 ? 390 : 375);
    await page.locator("#chat-input").fill("Private landscape draft");
    const responses: number[] = [];
    page.on("response", response => { if (response.url().endsWith("/revert")) responses.push(response.status()); });
    const revert = page.locator("#chat-items").getByRole("button", { name: "Revert message", exact: true }).last();
    if (activation === "keyboard") { await revert.focus(); await page.keyboard.press("Enter"); }
    else await revert[activation]();
    await expect.poll(() => responses).toEqual([200]);
    await expect(page.locator("#chat-queue-note")).toContainText("delivered together with your replacement");
    // History Revert restores the selected message as the replacement;
    // unlike queue Edit, it does not concatenate the prior composer text.
    await expect(page.locator("#chat-input")).toHaveValue("Start the work");
  });

  test("hardware-keyboard editing reserves bottom safe area without doubling software-keyboard inset", async ({ page, request }, testInfo) => {
    await safeAreas(page, { top: 47, bottom: 34, left: 0, right: 0 });
    await boot(page, request);
    await page.locator("#chat-input").fill("Hardware keyboard draft");
    await expect(page.locator("html")).not.toHaveAttribute("data-chat-keyboard");
    // The whole composer stands above the inset, its border with it.
    const composer = (await page.locator("#chat-composer").boundingBox())!;
    expect(composer.y + composer.height).toBeLessThanOrEqual(844 - 34 + 0.5);
    expect((await page.locator("#chat-send").boundingBox())!.y + 44).toBeLessThanOrEqual(844 - 34);
    await captureScreenshot(page, testInfo, `mobile-${engine}-hardware-safe-area`);
    await visualHeight(page, 450);
    expect(await page.locator("#chat-composer").evaluate(element => { const style = getComputedStyle(element); return parseFloat(style.paddingBottom) + parseFloat(style.marginBottom); })).toBeLessThan(10);
    await containedControls(page, 450, { idle: true });
    await captureScreenshot(page, testInfo, `mobile-${engine}-safe-hardware-to-software`);
  });

  test("loaded hardware-keyboard portrait retains forty percent conversation", async ({ page, request }, testInfo) => {
    await safeAreas(page, { top: 47, bottom: 34, left: 0, right: 0 });
    await loaded(page, request);
    await page.locator("#chat-input").fill("Hardware keyboard draft");
    await expect(page.locator("html")).not.toHaveAttribute("data-chat-keyboard");
    await expect.poll(() => page.locator("#chat-timeline").evaluate(element => element.clientHeight)).toBeGreaterThanOrEqual(844 * 0.4);
    await containedControls(page, 844 - 34);
    const metrics = await page.locator("#chat-surface").evaluate(element => ({ surface: element.clientHeight, transcript: document.querySelector("#chat-timeline")!.clientHeight, dock: document.querySelector("#chat-work-dock")!.getBoundingClientRect().height, composer: document.querySelector("#chat-composer")!.getBoundingClientRect().height }));
    await saveEvidence(testInfo, `review-${engine}-hardware-budget.json`, JSON.stringify(metrics, null, 2));
    await captureScreenshot(page, testInfo, `review-${engine}-hardware-budget`);
  });

  test.describe("short desktop", () => {
    test.use({ page: async ({ launchBrowser, baseURL }, use) => {
      const browser = await launchBrowser(engine);
      const page = await browser.newPage({ baseURL, viewport: { width: 1280, height: 720 }, reducedMotion: "reduce" });
      await use(page);
      await browser.close();
    } });
    for (const height of [600, 480]) test(`pending dock preserves Send and Stop at 1280x${height}`, async ({ page, request }, testInfo) => {
      await boot(page, request);
      await submit(page, "Start desktop work");
      for (let index = 0; index < 6; index++) await submit(page, `${index}: ${"Long pending message. ".repeat(18)}`, "queue");
      await expect(page.locator("[data-pending-toggle]")).toHaveAttribute("aria-expanded", "true");
      await page.locator("[data-pending-toggle]").click(); // explicit closed-card budget fixture
      await page.setViewportSize({ width: 1280, height });
      await containedControls(page, height);
      const metrics = await page.locator("#chat-surface").evaluate(element => ({ surface: element.clientHeight, dock: document.querySelector("#chat-queue")!.clientHeight, transcript: document.querySelector("#chat-timeline")!.clientHeight }));
      expect(metrics.dock).toBeLessThanOrEqual(metrics.surface * 0.4 + 1);
      await saveEvidence(testInfo, `review-${engine}-desktop-${height}.json`, JSON.stringify(metrics, null, 2));
      await captureScreenshot(page, testInfo, `review-${engine}-desktop-${height}`);
    });
    test("desktop work uses an explicit sheet when a full inline action cannot fit", async ({ page, request }, testInfo) => {
      const id = await boot(page, request);
      await submit(page, "Start desktop work");
      await page.route("**/prompts", async route => {
        const response = await route.fetch();
        await route.fulfill({ response, json: { ...await response.json(), automaticBackground: "unknown" } });
      });
      await submit(page, "One pending steer");
      await page.unroute("**/prompts");
      await control(request, { op: "launchWorker", conversationId: id });
      await expect(page.locator("#chat-compact-workers")).toHaveAttribute("open");
      await page.locator("#chat-compact-workers > summary").click();
      await expect(page.locator("[data-pending-toggle]")).toHaveAttribute("aria-expanded", "true");
      await page.locator("[data-pending-toggle]").click();
      await page.locator("#chat-input").fill("Keep the draft and warning");
      // A short panel folds its chrome first: both cards keep their headers in place.
      await page.setViewportSize({ width: 1280, height: 480 });
      const toggle = page.locator("#chat-work-toggle");
      await expect(page.locator("#chat-compact-workers > summary")).toBeInViewport({ ratio: 1 });
      await expect(toggle).toBeHidden();
      await page.setViewportSize({ width: 1280, height: 400 });
      await expect(toggle).toBeVisible();
      expect((await toggle.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      expect(await page.locator("#chat-timeline").evaluate(node => node.clientHeight)).toBeGreaterThanOrEqual(168);
      expect((await page.locator("#chat-composer").boundingBox())!.y + (await page.locator("#chat-composer").boundingBox())!.height).toBeLessThanOrEqual(400);
      await expect(page.locator("#chat-action-feedback")).toContainText("automatic backgrounding still unconfirmed");
      await expect(page.locator("#chat-action-feedback")).toContainText("One pending steer");
      await toggle.focus();
      await page.keyboard.press("Enter");
      await expect(page.locator("#chat-work-close")).toBeFocused();
      await openChatWorkers(page);
      const stop = page.locator("#chat-compact-workers [data-stop-task]").first();
      await stop.scrollIntoViewIfNeeded();
      await stop.focus();
      // Opening the native disclosure used a pointer; establish keyboard
      // modality before asserting its focus-visible ring.
      await page.keyboard.press(engine === "webkit" ? "Alt+Shift+Tab" : "Shift+Tab");
      await page.keyboard.press(engine === "webkit" ? "Alt+Tab" : "Tab");
      await expect(stop).toBeFocused();
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      const exposure = await workControlExposure(stop);
      expect(exposure.height).toBeGreaterThanOrEqual(28);
      expect(exposure.focusVisible).toBe(true);
      expect(exposure.ring).toBeGreaterThan(0);
      for (const gap of [exposure.top, exposure.bottom, exposure.left, exposure.right]) expect(gap).toBeGreaterThanOrEqual(0);
      await saveEvidence(testInfo, `sheet-exposure-${engine}.json`, JSON.stringify(exposure, null, 2));
      await captureScreenshot(page, testInfo, `desktop-${engine}-work-sheet`);
      await page.locator("#chat-configuration-trigger").click();
      await expect(page.locator("#chat-configuration-dialog")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.locator("#chat-configuration-dialog")).toBeHidden();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await stop.focus();
      await page.keyboard.press("Escape");
      await expect(toggle).toBeFocused();
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(page.locator("#chat-input")).toHaveValue("Keep the draft and warning");
      await captureScreenshot(page, testInfo, `desktop-${engine}-work-sheet-closed`);
    });
    test("live workers and pending steer share the short desktop budget", async ({ page, request }, testInfo) => {
      // Canonical provider roundtrips, three viewport/focus/screenshot passes,
      // and replacement-warning stability share this functional workload budget.
      test.slow();
      const id = await boot(page, request);
      for (let index = 1; index <= 3; index++) {
        await submit(page, `Historical question ${index}`);
        await control(request, { op: "finish", conversationId: id, text: `Historical answer ${index}. ${"Readable conversation content. ".repeat(12)}` });
        await expect(page.locator("#chat-items")).toContainText(`Historical answer ${index}.`);
      }
      await submit(page, "Start desktop work");
      await submit(page, "One pending steer");
      await control(request, { op: "launchWorker", conversationId: id });
      await expect(page.locator("#chat-compact-workers")).toHaveAttribute("open");
      await expect(page.locator(".chat-queued-message")).toHaveCount(1);
      await page.locator("#chat-input").fill("Keep this desktop draft");
      for (const height of [844, 600, 480]) {
        await page.setViewportSize({ width: 1280, height });
        const surface = page.locator("#chat-surface");
        await expect.poll(() => surface.evaluate(node => node.clientHeight)).toBe(height);
        await saveEvidence(testInfo, `desktop-allocation-${height}.json`, JSON.stringify(await surface.evaluate(node => ({ root: document.documentElement.dataset, style: node.getAttribute("style"), children: [...node.children].map(n => ({ id: n.id || n.className, style: n.getAttribute("style"), box: n.getBoundingClientRect().toJSON(), min: getComputedStyle(n).minHeight, position: getComputedStyle(n).position })) })), null, 2));
        // The panel is measured by the desktop shell, not a viewport guess.
        await expect.poll(() => surface.evaluate(node => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(1);
        for (const id of ["chat-send", "chat-stop"]) {
          const control = page.locator(`#${id}`);
          const box = (await control.boundingBox())!;
          expect(box.y).toBeGreaterThanOrEqual(0);
          expect(box.y + box.height).toBeLessThanOrEqual(height);
          expect(await control.evaluate(node => { const rect = node.getBoundingClientRect(); const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2); return hit === node || node.contains(hit); })).toBe(true);
        }
        // A short panel shows them as their one-line headers until asked.
        if (height === 480) {
          await expect(page.locator("#chat-compact-workers")).not.toHaveAttribute("open");
          await openChatWorkers(page);
          await page.locator("#chat-input").focus();
        }
        // Expanded desktop balances remaining space (200–420px), yielding
        // only to measured work minima, not a share of the whole viewport.
        await expect.poll(() => page.locator("#chat-surface").evaluate(n => {
          const reading = parseFloat(n.style.getPropertyValue("--chat-expanded-reading"));
          const area = n.querySelector<HTMLElement>(".chat-transcript-area")!;
          return reading > 0 && reading <= 420 && area.clientHeight >= reading - 1;
        })).toBe(true);
        await expect(page.locator("#chat-input")).toBeFocused();
        await expect(page.locator("#chat-input")).toHaveValue("Keep this desktop draft");
        await expect(page.locator("#chat-compact-workers")).toHaveAttribute("open");
        await saveEvidence(testInfo, `combined-${engine}-${height}.json`, JSON.stringify(await surface.evaluate(node => ({ panel: node.clientHeight, scroll: node.scrollHeight, transcript: document.querySelector("#chat-timeline")!.clientHeight, dock: document.querySelector("#chat-work-dock")!.getBoundingClientRect().height, composerBottom: document.querySelector("#chat-composer")!.getBoundingClientRect().bottom })), null, 2));
        await captureScreenshot(page, testInfo, `combined-${engine}-desktop-${height}`);
        // The bounded card retains the existing explicit work fallback.
        const workToggle = page.locator("#chat-work-toggle");
        if (await workToggle.isVisible()) await workToggle.click();
        const stop = page.locator("#chat-compact-workers [data-stop-task]").first();
        await stop.scrollIntoViewIfNeeded();
        await stop.focus();
        // macOS WebKit's full-control keyboard traversal uses Option+Tab.
        await page.keyboard.press(engine === "webkit" ? "Alt+Shift+Tab" : "Shift+Tab");
        await page.keyboard.press(engine === "webkit" ? "Alt+Tab" : "Tab");
        await expect(stop).toBeFocused();
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        const exposure = await workControlExposure(stop);
        await saveEvidence(testInfo, `worker-exposure-${engine}-${height}.json`, JSON.stringify(exposure, null, 2));
        expect(exposure.height).toBeGreaterThanOrEqual(28);
        expect(exposure.focusVisible).toBe(true);
        expect(exposure.ring).toBeGreaterThan(0);
        for (const gap of [exposure.top, exposure.bottom, exposure.left, exposure.right]) expect(gap).toBeGreaterThanOrEqual(0);
        await captureScreenshot(page, testInfo, `worker-exposure-${engine}-${height}`);
        if (await page.locator("#chat-work-close").isVisible()) await page.locator("#chat-work-close").click();
        await page.locator("#chat-input").focus();
      }
      await page.locator("#chat-work-dock").evaluate(node => { node.scrollTop = 0; });
      await page.setViewportSize({ width: 1280, height: 340 });
      // At 340px the yielded reading remainder cannot contain an action and
      // its scroll insets. Work must use its explicit sheet, leaving Revert
      // in the parent's real reading band after that sheet has been closed.
      await expect(page.locator("#chat-work-toggle")).toBeVisible();
      await expect(page.locator("#chat-work-toggle")).toHaveAttribute("aria-expanded", "false");
      await page.locator("#chat-items").getByRole("button", { name: "Revert message", exact: true }).last().click();
      const warning = page.locator("#chat-queue-note .chat-queue-replacement");
      await expect(warning).toContainText("delivered together with your replacement");
      await warning.scrollIntoViewIfNeeded();
      await saveEvidence(testInfo, `combined-warning-${engine}.json`, JSON.stringify(await page.evaluate(() => ({ root: document.documentElement.getAttributeNames().map(name => [name, document.documentElement.getAttribute(name)]), nodes: Object.fromEntries(["chat-work-dock", "chat-compact-workers", "chat-reverted", "chat-queue", "chat-queue-content", "chat-queue-note", "chat-composer"].map(id => { const node = document.getElementById(id)!; const box = node.getBoundingClientRect(); return [id, { top: box.top, bottom: box.bottom, clientHeight: node.clientHeight, scrollHeight: node.scrollHeight, scrollTop: node.scrollTop, style: node.getAttribute("style"), display: getComputedStyle(node).display, min: getComputedStyle(node).minHeight, max: getComputedStyle(node).maxHeight }]; })) })), null, 2));
      await expect(warning).toBeInViewport({ ratio: 1 });
      await expect(page.locator("#chat-input")).toHaveValue("Start desktop work");
      await captureScreenshot(page, testInfo, `combined-${engine}-desktop-replacement-warning`);
      const warningProbe = await warning.evaluateHandle(node => {
        const note = node.parentElement!;
        const records: { target: string; removed: string[]; added: string[] }[] = [];
        const observer = new MutationObserver(mutations => {
          for (const mutation of mutations) records.push({
            target: (mutation.target as HTMLElement).id || (mutation.target as HTMLElement).className,
            removed: [...mutation.removedNodes].map(n => n.nodeName + ":" + n.textContent),
            added: [...mutation.addedNodes].map(n => n.nodeName + ":" + n.textContent),
          });
        });
        observer.observe(note.parentElement!, { childList: true, subtree: true });
        return { node, note, html: note.innerHTML, text: node.textContent, records, observer };
      });
      await page.locator("#chat-work-dock").evaluate(node => { node.scrollTop = 0; });
      await control(request, { op: "launchWorker", conversationId: id });
      await expect(page.locator("#chat-compact-workers-items [data-worker-id]")).toHaveCount(2);
      const warningStability = await warningProbe.evaluate(probe => {
        probe.observer.disconnect();
        return { sameNode: probe.node === document.querySelector("#chat-queue-note .chat-queue-replacement"), connected: probe.node.isConnected, sameNote: probe.note === document.querySelector("#chat-queue-note"), beforeHTML: probe.html, afterHTML: probe.note.innerHTML, beforeText: probe.text, afterText: document.querySelector("#chat-queue-note .chat-queue-replacement")?.textContent, records: probe.records };
      });
      await saveEvidence(testInfo, `warning-stability-${engine}.json`, JSON.stringify(warningStability, null, 2));
      expect(warningStability.sameNode).toBe(true);
      expect(warningStability.connected).toBe(true);
      expect(warningStability.sameNote).toBe(true);
      expect(warningStability.afterHTML).toBe(warningStability.beforeHTML);
      expect(warningStability.records.filter(record => record.target === "chat-queue-note")).toEqual([]);
      await warningProbe.dispose();
      expect(await page.locator("#chat-work-dock").evaluate(node => node.scrollTop)).toBe(0);
      // Updates preserve deliberate top scrolling. The warning stays
      // reachable below the intact card, rather than interleaved with rows.
      await warning.scrollIntoViewIfNeeded();
      await expect(warning).toBeInViewport();
    });
  });

  test("plain touch Enter inserts a newline both idle and busy; explicit modifier sends", async ({ page, request }) => {
    await boot(page, request);
    const input = page.locator("#chat-input");
    await input.fill("Idle line");
    await input.press("Enter");
    await expect(input).toHaveValue("Idle line\n");
    await submit(page, "Start work");
    const prompts: string[] = [];
    page.on("request", request => { if (request.url().endsWith("/prompts")) prompts.push(request.postData() ?? ""); });
    await input.fill("Busy line");
    await input.press("Enter");
    await expect(input).toHaveValue("Busy line\n");
    expect(prompts).toEqual([]);
    await expect(page.locator("#chat-send-help")).toContainText("Ctrl+Enter: Steer");
    const accepted = page.waitForResponse(response => response.url().endsWith("/prompts"));
    await input.press("Control+Enter");
    expect((await accepted).ok()).toBe(true);
    await expect(input).toHaveValue("");
  });

  test("parent Stop explains its scope in the app before touch cancellation", async ({ page, request }, testInfo) => {
    const id = await boot(page, request);
    await submit(page, "Start parent");
    await control(request, { op: "launchWorker", conversationId: id, background: false });
    const detached = await control(request, { op: "launchWorker", conversationId: id });
    const stop = page.getByRole("button", { name: "Stop parent", exact: true });
    await stop.tap();
    const dialog = page.getByRole("dialog", { name: "Stop parent?", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("Detached workers continue");
    await expect(dialog).toContainText("still-blocking");
    await captureScreenshot(page, testInfo, `mobile-${engine}-parent-stop-scope`);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    expect((await control(request, { op: "state" })).calls.filter((call: string) => call.includes("/interrupt"))).toEqual([]);
    await stop.tap();
    const cancelled = page.waitForResponse(response => response.url().endsWith("/cancel"));
    await dialog.getByRole("button", { name: "Stop parent", exact: true }).click();
    expect((await cancelled).ok()).toBe(true);
    expect((await control(request, { op: "state" })).sessions[detached.childId].running).toBe(true);
  });

  test("dock scrolling contains overscroll instead of chaining to the transcript", async ({ page, request }) => {
    await loaded(page, request);
    expect(await page.locator("#chat-queue").evaluate(element => getComputedStyle(element).overscrollBehaviorY)).toBe("contain");
    expect(await page.locator("#chat-work-dock").evaluate(element => getComputedStyle(element).overscrollBehaviorY)).toBe("contain");
  });

  test("historical workers do not label or confirm a parent-only Stop", async ({ page, request }) => {
    const id = await boot(page, request);
    await submit(page, "Current work");
    const worker = await control(request, { op: "launchWorker", conversationId: id });
    await expect(page.locator("#chat-stop")).toHaveText("Stop parent");
    await control(request, { op: "settleWorker", childId: worker.childId });
    await expect(page.locator("#chat-stop")).toHaveText("Stop");
    await expect(page.locator("#chat-stop")).toHaveAttribute("aria-label", "Stop response");
    const cancelled = page.waitForResponse(response => response.url().endsWith("/cancel"));
    await page.locator("#chat-stop").tap();
    await expect(page.locator("#chat-action-confirm")).not.toBeVisible();
    expect((await cancelled).ok()).toBe(true);
  });

  test("dock growth animates its bounded height and respects reduced motion", async ({ page, request }) => {
    const id = await boot(page, request);
    await submit(page, "Current work");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await expect.poll(() => page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches)).toBe(false);
    const growing = page.evaluate(() => new Promise<void>(resolve => {
      const dock = document.querySelector("#chat-work-dock")!;
      const observer = new ResizeObserver(() => {
        if (dock.getAnimations().some(animation => animation.playState === "running")) {
          observer.disconnect();
          resolve();
        }
      });
      observer.observe(dock);
    }));
    await control(request, { op: "launchWorker", conversationId: id });
    await expect(page.locator("#chat-compact-workers-items [data-inspect-task]")).toHaveCount(1);
    await growing;
    await page.locator("#chat-work-dock").evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect.poll(() => page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches)).toBe(true);
    await control(request, { op: "launchWorker", conversationId: id });
    await expect(page.locator("#chat-compact-workers-items [data-inspect-task]")).toHaveCount(2);
    expect(await page.locator("#chat-work-dock").evaluate(element => element.getAnimations().length)).toBe(0);
  });

  for (const motion of ["reduce", "no-preference"] as const) test(`dock growth preserves a real reading anchor and keeps deliberate bottom pinning (${motion})`, async ({ page, request }, testInfo) => {
    await page.emulateMedia({ reducedMotion: motion });
    const id = await boot(page, request);
    for (let index = 1; index <= 4; index++) {
      await submit(page, `History prompt ${index}`);
      await control(request, { op: "finish", conversationId: id, text: `History answer ${index}. ${"Readable history sentence. ".repeat(25)}` });
      await expect(page.locator("#chat-items")).toContainText(`History answer ${index}.`);
    }
    await submit(page, "Current work");
    const timeline = page.locator("#chat-timeline");
    await expect.poll(() => timeline.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeLessThanOrEqual(2);
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const anchor = page.locator("#chat-items .chat-user-message").nth(1);
    await anchor.evaluate(element => { const timeline = document.querySelector<HTMLElement>("#chat-timeline")!; timeline.scrollTop += element.getBoundingClientRect().top - timeline.getBoundingClientRect().top - 40; });
    const offset = () => anchor.evaluate(element => element.getBoundingClientRect().top - document.querySelector("#chat-timeline")!.getBoundingClientRect().top);
    await expect.poll(offset).toBeGreaterThanOrEqual(35);
    const before = await offset();
    // A remote worker update grows chrome while the reader remains paused.
    await control(request, { op: "launchWorker", conversationId: id });
    await expect(page.locator("#chat-compact-workers-items [data-inspect-task]")).toHaveCount(1);
    await expect.poll(offset).toBeCloseTo(before, 0);
    const afterGrowth = await offset();
    await timeline.evaluate(element => {
      const trace: unknown[] = [];
      (window as any).__dockScrollTrace = trace;
      const sample = (event: string) => trace.push({ event, time: performance.now(), top: element.scrollTop, client: element.clientHeight, total: element.scrollHeight, dock: document.querySelector("#chat-work-dock")!.getBoundingClientRect().height });
      element.addEventListener("scroll", () => sample("scroll"));
      new ResizeObserver(() => sample("resize")).observe(element);
      sample("before-pin");
    });
    await timeline.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await submit(page, "Next steer while pinned");
    await expect(page.locator(".chat-queued-message")).toHaveCount(1);
    try {
      await expect.poll(() => timeline.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeLessThanOrEqual(2);
    } finally {
      await saveEvidence(testInfo, `mobile-${engine}-scroll-trace-${motion}.json`, JSON.stringify(await page.evaluate(() => (window as any).__dockScrollTrace), null, 2));
    }
    await saveEvidence(testInfo, `mobile-${engine}-reading-anchor-${motion}.json`, JSON.stringify({ before, afterGrowth, bottomDistance: await timeline.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop) }, null, 2));
    await captureScreenshot(page, testInfo, `review-${engine}-bottom-pinned-${motion}`);
  });

  test("touch work controls have readable text, targets, and native-highlight-free feedback", async ({ page, request }) => {
    const conversationId = await loaded(page, request);
    const finished = await control(request, { op: "launchWorker", conversationId });
    await control(request, { op: "settleWorker", childId: finished.childId, workerState: "completed" });
    for (const selector of [".chat-task-stop", ".chat-queued-action"]) {
      const control = page.locator(selector).first();
      expect(await control.evaluate(element => getComputedStyle(element).getPropertyValue("-webkit-tap-highlight-color"))).toMatch(/rgba\(0, 0, 0, 0\)|transparent/);
    }
    expect(await page.locator(".chat-task-stop").first().evaluate(element => parseFloat(getComputedStyle(element).fontSize))).toBeGreaterThanOrEqual(13);
    expect(await page.locator("#chat-conversation-select").evaluate(element => parseFloat(getComputedStyle(element).fontSize))).toBeGreaterThanOrEqual(16);
    await page.locator("#chat-compact-workers > summary").tap();
    const open = page.locator(".chat-worker-row:has(.chat-task-stop) .chat-worker-inspect").first();
    // Active actionable rows use title + metadata within the Stop footprint.
    expect((await open.boundingBox())!.height).toBeGreaterThanOrEqual(40);
    expect((await open.boundingBox())!.height).toBeLessThanOrEqual(48);
    // Foreground active workers may have no Stop; density follows lifecycle,
    // not the availability of that action.
    const dense = page.locator('.chat-worker-row[data-state="completed"] .chat-worker-inspect').first();
    expect((await dense.boundingBox())!.height).toBeGreaterThanOrEqual(26);
    expect((await dense.boundingBox())!.height).toBeLessThanOrEqual(28);
    expect((await page.locator(".chat-worker-row .chat-task-stop").first().boundingBox())!.height).toBeGreaterThanOrEqual(44);
  });

  test("expanded workers leave Stop clear of the prompt rail", async ({ page, request }) => {
    await loaded(page, request);
    await expect(page.locator("#chat-prompt-rail")).toBeVisible();
    await page.locator("#chat-compact-workers > summary").tap();
    await expect(page.locator("#chat-compact-workers")).toHaveAttribute("open", "");
    await expect(page.locator("#chat-prompt-rail")).toBeHidden();
    const stop = page.locator("#chat-compact-workers .chat-task-stop").first();
    expect(await stop.evaluate(element => { const box = element.getBoundingClientRect(); return element.contains(document.elementFromPoint(box.right - 2, box.y + box.height / 2)); })).toBe(true);
  });

  test("320px dark layout wraps pending text and keeps the picker inside the keyboard band", async ({ page, request }, testInfo) => {
    await loaded(page, request);
    await submit(page, "LongPending".repeat(24), "queue");
    await page.emulateMedia({ colorScheme: "dark" });
    await page.setViewportSize({ width: 320, height: 568 });
    await visualHeight(page, 568);
    await page.locator("#chat-input").blur();
    await expect.poll(() => page.locator("#chat-surface").evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    await captureScreenshot(page, testInfo, `mobile-${engine}-320-dark-wrap`);
    await page.locator("#chat-input").focus();
    await visualHeight(page, 380);
    await containedControls(page, 380);
    await page.locator("#chat-configuration-trigger").tap();
    for (const choice of [page.locator("#chat-configuration-dialog")]) {
      const box = (await choice.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(320);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(380);
    }
    await captureScreenshot(page, testInfo, `mobile-${engine}-320-dark-keyboard-picker`);
  });
});

/** The composer's own geometry: the space below its last painted row, against
 *  its normal (top) padding, and where its bottom edge lands. */
async function composerGap(page: Page) {
  return page.locator("#chat-composer").evaluate(composer => {
    const style = getComputedStyle(composer);
    const box = composer.getBoundingClientRect();
    const rows = [...composer.querySelectorAll<HTMLElement>(":scope > *, :scope > .chat-composer-actions > *")].filter(node => {
      const css = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      return css.display !== "contents" && css.position !== "absolute" && css.position !== "fixed" && rect.height > 0 && rect.width > 1;
    });
    const last = Math.max(...rows.map(node => node.getBoundingClientRect().bottom));
    const inner = box.bottom - parseFloat(style.borderBottomWidth);
    return {
      gap: inner - last,
      padding: parseFloat(style.paddingTop),
      paddingBottom: parseFloat(style.paddingBottom),
      bottom: box.bottom,
      rows: rows.map(node => ({ id: node.id || node.className, bottom: node.getBoundingClientRect().bottom })),
      attributes: ["data-chat-keyboard", "data-chat-editing", "data-chat-compact", "data-chat-short"].filter(name => document.documentElement.hasAttribute(name)),
    };
  });
}

async function panViewport(page: Page, geometry: { height: number; offsetTop: number }) {
  await page.evaluate(next => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, "height", { configurable: true, value: next.height });
    Object.defineProperty(viewport, "offsetTop", { configurable: true, value: next.offsetTop });
    viewport.dispatchEvent(new Event("resize"));
    viewport.dispatchEvent(new Event("scroll"));
  }, geometry);
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.locator("#chat-surface")).toHaveCSS("--chat-visual-top", `${geometry.offsetTop}px`);
}

/** A seeded touch conversation; `chips` adds a plan-usage report so the
 *  composer's usage chip is present. */
async function bootComposer(page: Page, request: APIRequestContext, { chips = false, capabilities, fullPlan = false, week, planOverride }: { chips?: boolean; capabilities?: string[]; fullPlan?: boolean; week?: number; planOverride?: Record<string, unknown> } = {}) {
  await request.post("/__e2e/reset");
  if (capabilities) expect((await request.post("/__e2e/chat", { data: { action: "declareOnly", capabilities } })).ok()).toBe(true);
  const resetsAt = Date.now() + 3_600_000;
  // A full report: five windows plus extra usage, the readout at its tallest.
  const plan = fullPlan ? {
    fiveHour: { utilization: 9, resetsAt }, sevenDay: { utilization: 25, resetsAt }, sevenDayOpus: { utilization: 40, resetsAt },
    sevenDaySonnet: { utilization: 12, resetsAt }, sevenDayOauthApps: { utilization: 3, resetsAt },
    extraUsage: { enabled: true, usedCredits: 12, monthlyLimit: 100, utilization: 12, currency: "USD" },
  } : planOverride ?? { fiveHour: { utilization: 9, resetsAt }, sevenDay: { utilization: week ?? 25, resetsAt } };
  chips ||= week !== undefined || planOverride !== undefined;
  const items = chips || fullPlan ? [
    { id: "message:u1", type: "user_message", createdAt: 1, text: "Keep going" },
    { id: "context:report:1", type: "context_report", createdAt: 2, total: 24_000, max: 200_000, plan },
  ] : [];
  const seeded = await request.post("/__e2e/chat", { data: { action: "seed", title: "Touch composer", items } });
  expect(seeded.ok()).toBe(true);
  const { conversation } = await seeded.json();
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json());
  await page.goto(`/?t=${encodeURIComponent(token)}`);
  await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
  await page.locator("#touch-tab-chat").tap();
  await expect(page.locator("#chat-conversation-select")).toHaveValue(conversation.id);
  // The chooser names the conversation before its snapshot arrives, and the
  // input stays disabled until then: a focus() on it is silently dropped, so
  // callers that focus or type next need the opened conversation.
  await expect(page.locator("#chat-input")).toBeEnabled();
  await expect(page.locator("#chat-send")).toHaveText("Send");
  if (chips || fullPlan) await expect(page.locator("#chat-plan-usage-summary")).toContainText(`Session 9% · Week ${planOverride ? 25 : week ?? 25}%`);
  return conversation.id as string;
}

/** Leaves the composer with the keyboard closed and editing ended. */
async function blurComposer(page: Page) {
  await expect.poll(async () => {
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    return page.locator("html").evaluate(node => node.hasAttribute("data-chat-editing"));
  }).toBe(false);
}

// 1x1 PNG: real enough for the upload route's byte sniff.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

async function stageImages(page: Page, count: number, name = (index: number) => `shot-${index}.png`) {
  for (let index = 1; index <= count; index++) {
    const uploaded = page.waitForResponse(response => response.url().includes("/attachments") && response.request().method() === "POST");
    await page.locator("#chat-attach-input").setInputFiles({ name: name(index), mimeType: "image/png", buffer: PNG });
    expect((await uploaded).status()).toBe(201);
  }
  await expect(page.locator("#chat-attachments .chat-attachment")).toHaveCount(count);
}

type Box = { top: number; bottom: number; left: number; right: number; width: number; height: number };

/** Painted boxes of the composer's parts, plus the input's sizing. */
async function composerLayout(page: Page) {
  return page.evaluate(() => {
    const box = (selector: string): Box | null => {
      const node = document.querySelector(selector);
      if (!node || node.getClientRects().length === 0) return null;
      const { top, bottom, left, right, width, height } = node.getBoundingClientRect();
      return { top, bottom, left, right, width, height };
    };
    const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
    const style = getComputedStyle(input);
    return {
      composer: box("#chat-composer")!, input: box("#chat-input")!, actions: box(".chat-composer-actions")!,
      strip: box("#chat-attachments"), count: box("#chat-attachment-count"), usage: box("#chat-plan-usage-summary"),
      attach: box("#chat-attach"), trigger: box("#chat-configuration-trigger"), send: box("#chat-send")!, stop: box("#chat-stop")!,
      lineHeight: parseFloat(style.lineHeight), paddingBlock: parseFloat(style.paddingTop) + parseFloat(style.paddingBottom),
      minHeight: parseFloat(style.minHeight), maxHeight: parseFloat(style.maxHeight),
      scrollHeight: input.scrollHeight, clientHeight: input.clientHeight, scrollTop: input.scrollTop,
      visualHeight: parseFloat(getComputedStyle(document.querySelector("#chat-surface")!).getPropertyValue("--chat-visual-height")),
      inputMax: parseFloat(getComputedStyle(document.querySelector("#chat-surface")!).getPropertyValue("--chat-input-max")),
    };
  });
}

/** The touch usage indicator as painted: its words, colour and band. */
async function usagePill(page: Page) {
  return page.locator("#chat-plan-usage-summary").evaluate(node => {
    const summary = node as HTMLElement;
    return { name: summary.dataset.pillName ?? "", value: summary.dataset.pillValue ?? "", text: getComputedStyle(node, "::before").content,
      valueColour: getComputedStyle(node).color, band: node.parentElement!.getAttribute("data-band"),
      inHeader: Boolean(node.closest(".chat-header .chat-identity")), inComposer: Boolean(node.closest(".chat-composer-actions")) };
  });
}

/** The indicator at the right end of the workspace line: the line keeps its
 *  height, the label truncates first, and its hit area (the summary and its
 *  invisible extension) stays off the picker row's controls. */
async function headerUsageGeometry(page: Page) {
  return page.evaluate(() => {
    const box = (node: Element | null) => { if (!node || !node.getClientRects().length) return null; const { top, bottom, left, right, width, height } = node.getBoundingClientRect(); return { top, bottom, left, right, width, height }; };
    const summary = document.querySelector("#chat-plan-usage-summary")!;
    const rect = summary.getBoundingClientRect();
    const hit = getComputedStyle(summary, "::after");
    const area = { top: rect.top - parseFloat(hit.top) * -1, bottom: rect.bottom + parseFloat(hit.bottom) * -1, left: rect.left - parseFloat(hit.left) * -1, right: rect.right + parseFloat(hit.right) * -1 };
    const controls = ["#chat-conversation-select", "#chat-rename-conversation", "#chat-new-conversation"].map(selector => box(document.querySelector(selector))).filter(Boolean);
    return { identity: box(document.querySelector(".chat-header .chat-identity"))!, eyebrow: box(document.querySelector("#chat-context"))!, summary: box(summary)!, area, controls: controls as NonNullable<ReturnType<typeof box>>[],
      header: box(document.querySelector(".chat-header"))!, actionChildren: [...document.querySelectorAll(".chat-composer-actions > *")].filter(node => node.getClientRects().length && getComputedStyle(node).position !== "absolute").map(node => node.id || node.className) };
  });
}

function expectHeaderUsage(geometry: Awaited<ReturnType<typeof headerUsageGeometry>>) {
  const { identity, eyebrow, summary, area, controls } = geometry;
  const at = JSON.stringify(geometry);
  expect(Math.abs(summary.right - identity.right), at).toBeLessThanOrEqual(1);
  expect(summary.top, at).toBeGreaterThanOrEqual(identity.top - 0.5);
  expect(summary.bottom, at).toBeLessThanOrEqual(identity.bottom + 0.5);
  expect(eyebrow.right, at).toBeLessThanOrEqual(summary.left + 0.5);
  for (const control of controls) expect(area.bottom, at).toBeLessThanOrEqual(control.top + 0.5);
  expect(area.top, at).toBeGreaterThanOrEqual(geometry.header.top - 0.5);
}

const resolvedColour = (page: Page, token: string) => page.evaluate(token => { const probe = document.createElement("span"); probe.style.color = token; document.body.append(probe); const value = getComputedStyle(probe).color; probe.remove(); return value; }, token);

/** The caret line against the input's visible box, measured independently
 *  with a mirror of the textarea's wrapping. */
async function caretVisibility(page: Page) {
  return page.locator("#chat-input").evaluate((input: HTMLTextAreaElement) => {
    const css = getComputedStyle(input);
    const mirror = document.createElement("div");
    for (const property of ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "fontFamily", "fontSize", "fontWeight", "letterSpacing", "lineHeight", "wordSpacing"] as const) mirror.style[property] = css[property];
    // Wrap at the content box the textarea really has: clientWidth excludes
    // a scrollbar gutter where the platform draws one.
    Object.assign(mirror.style, { position: "absolute", visibility: "hidden", top: "0", left: "-9999px", whiteSpace: "pre-wrap", overflowWrap: "break-word", boxSizing: "content-box", border: "0",
      width: `${input.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight)}px` });
    // The unchanged text, no marker. The caret's line is found by counting
    // the line boxes of the text up to and including the character after
    // the caret (the caret sits before it, on its line); at the end of the
    // text, or before a newline, it stays on the last character's line, and
    // just after a newline it starts the next line.
    const offset = input.selectionDirection === "backward" ? input.selectionStart : input.selectionEnd;
    const value = input.value;
    const text = document.createTextNode(value);
    mirror.append(text);
    document.body.append(mirror);
    const line = parseFloat(css.lineHeight);
    const padTop = parseFloat(css.paddingTop);
    const mirrorTop = mirror.getBoundingClientRect().top;
    const lineOf = (top: number) => Math.round((top - mirrorTop - padTop) / line);
    let index = 0;
    if (offset < value.length && value[offset] !== "\n") {
      const range = document.createRange(); range.setStart(text, 0); range.setEnd(text, offset + 1);
      const rects = [...range.getClientRects()].filter(rect => rect.width > 0 || rect.height > 0);
      index = lineOf(rects[rects.length - 1]!.top);
    } else if (offset > 0) {
      const range = document.createRange(); range.setStart(text, offset - 1); range.setEnd(text, offset);
      const rects = [...range.getClientRects()];
      index = lineOf(rects[0]!.top) + (value[offset - 1] === "\n" ? 1 : 0);
    }
    const top = padTop + index * line; // includes the top padding, as the textarea's scroll does
    mirror.remove();
    const box = input.getBoundingClientRect();
    const caretTop = box.top + parseFloat(css.borderTopWidth) + top - input.scrollTop;
    return { caretTop, caretBottom: caretTop + line, boxTop: box.top, boxBottom: box.bottom, scrollTop: input.scrollTop, max: input.scrollHeight - input.clientHeight, focused: document.activeElement === input };
  });
}

const TWELVE_LINES = Array.from({ length: 12 }, (_, index) => `Line ${index + 1}`).join("\n");

const centre = (box: Box) => box.top + box.height / 2;
const LONG_DRAFT = Array.from({ length: 12 }, (_, index) => `Paragraph ${index + 1}: ${"a long pasted draft line ".repeat(4)}`).join("\n\n");

for (const engine of ["chromium", "webkit"] as const) test.describe(`touch composer ${engine}`, () => {
  test.use({ page: async ({ launchBrowser, baseURL }, use) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, reducedMotion: "reduce" });
    await fakeViewport(page);
    await use(page);
    await browser.close();
  } });

  for (const chips of [false, true]) for (const variant of ["keyboard closed", "keyboard shrinking", "keyboard panning"] as const) test(`no empty space below the composer: ${variant}${chips ? " with usage chips" : ""}`, async ({ page, request }, testInfo) => {
    await safeAreas(page, { top: 47, bottom: 34, left: 0, right: 0 });
    await bootComposer(page, request, { chips });
    const input = page.locator("#chat-input");
    await expect(input).toHaveValue("");
    let band = 844;
    if (variant === "keyboard closed") await blurComposer(page);
    else {
      await input.focus();
      await expect(page.locator("html")).toHaveAttribute("data-chat-editing", "");
      if (variant === "keyboard shrinking") { band = 450; await visualHeight(page, band); }
      else { band = 266 + 508; await panViewport(page, { height: 508, offsetTop: 266 }); }
      await expect(page.locator("html")).toHaveAttribute("data-chat-keyboard", "");
    }
    const measured = await composerGap(page);
    await saveEvidence(testInfo, `composer-gap-${engine}-${variant.replace(/ /g, "-")}${chips ? "-chips" : ""}.json`, JSON.stringify(measured, null, 2));
    // Against the bottom padding, the edge the empty space would show at.
    expect(measured.gap, JSON.stringify(measured)).toBeLessThanOrEqual(measured.paddingBottom + 1);
    if (variant !== "keyboard closed") expect(Math.abs(measured.bottom - band), JSON.stringify(measured)).toBeLessThanOrEqual(1);
  });
  test("hardware-keyboard editing keeps the tab bar, the composer on its edge", async ({ page, request }) => {
    await safeAreas(page, { top: 47, bottom: 34, left: 0, right: 0 });
    await bootComposer(page, request);
    await page.locator("#chat-input").focus();
    await expect(page.locator("html")).toHaveAttribute("data-chat-editing", "");
    await expect(page.locator("html")).not.toHaveAttribute("data-chat-keyboard");
    await expect(page.locator("#touch-tab-bar")).toBeVisible();
    const measured = await composerGap(page);
    expect(Math.abs(measured.gap - measured.padding), JSON.stringify(measured)).toBeLessThanOrEqual(1);
    const bar = (await page.locator("#touch-tab-bar").boundingBox())!;
    expect(Math.abs(measured.bottom - bar.y), JSON.stringify(measured)).toBeLessThanOrEqual(1);
    expect(bar.y + bar.height).toBeCloseTo(844, 0);
  });

  for (const size of [{ width: 390, height: 844 }, { width: 320, height: 568 }]) test(`an empty draft shows two lines at ${size.width}x${size.height}`, async ({ page, request }, testInfo) => {
    await page.setViewportSize(size);
    await bootComposer(page, request);
    await visualHeight(page, size.height);
    await blurComposer(page);
    const layout = await composerLayout(page);
    const twoLines = 2 * layout.lineHeight + layout.paddingBlock;
    expect(layout.input.height, JSON.stringify(layout)).toBeGreaterThanOrEqual(twoLines - 0.5);
    expect(layout.input.height, JSON.stringify(layout)).toBeLessThanOrEqual(twoLines + 1);
    await captureScreenshot(page, testInfo, `composer-${engine}-empty-${size.width}`);
  });

  test("a long draft grows to its cap in the keyboard band, scrolls inside, and re-clamps when the keyboard dismisses", async ({ page, request }, testInfo) => {
    await safeAreas(page, { top: 47, bottom: 34, left: 0, right: 0 });
    const id = await bootComposer(page, request);
    await control(request, { action: "status", conversationId: id, status: "running" });
    await expect(page.locator("#chat-stop")).toBeEnabled();
    const input = page.locator("#chat-input");
    await input.focus();
    await visualHeight(page, 380);
    await expect(page.locator("html")).toHaveAttribute("data-chat-compact", "");
    await input.fill(LONG_DRAFT);
    await input.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(element.value.length, element.value.length));
    await page.keyboard.type(" end");
    const draft = await input.inputValue();
    // The cap: 40% of the band (152), or less where the whole composer
    // would pass half the band (190 less its other parts).
    const expectedCap = async () => { const layout = await composerLayout(page); return Math.min(152, Math.round(380 * 0.5 - (layout.composer.height - layout.input.height))); };
    await expect.poll(async () => (await composerLayout(page)).input.height - await expectedCap()).toBeCloseTo(0, 0);
    const open = await composerLayout(page);
    await saveEvidence(testInfo, `composer-cap-${engine}-keyboard.json`, JSON.stringify(open, null, 2));
    expect(open.inputMax).toBe(await expectedCap());
    expect(open.composer.height).toBeLessThanOrEqual(380 * 0.5 + 1);
    expect(open.scrollHeight).toBeGreaterThan(open.clientHeight);
    // The caret line, at the end of the draft, is scrolled into view.
    expect(open.scrollTop + open.clientHeight).toBeGreaterThanOrEqual(open.scrollHeight - 2 * open.lineHeight);
    for (const control of [open.input, open.send, open.stop]) { expect(control.top).toBeGreaterThanOrEqual(0); expect(control.bottom).toBeLessThanOrEqual(380); }
    expect(open.send.height).toBeGreaterThanOrEqual(44);
    await captureScreenshot(page, testInfo, `composer-${engine}-long-draft-keyboard`);
    await blurComposer(page);
    await visualHeight(page, 844);
    await expect(page.locator("html")).not.toHaveAttribute("data-chat-keyboard");
    const closed = await composerLayout(page);
    expect(closed.inputMax).toBeCloseTo(closed.visualHeight * 0.4, 0);
    await expect.poll(async () => (await composerLayout(page)).input.height).toBeCloseTo(closed.inputMax, 0);
    expect((await composerLayout(page)).scrollHeight).toBeGreaterThan(closed.inputMax);
    await expect(input).toHaveValue(draft);
    await captureScreenshot(page, testInfo, `composer-${engine}-long-draft-closed`);
  });

  for (const size of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) test(`staged images sit directly above the input with the keyboard closed at ${size.width}x${size.height}`, async ({ page, request }, testInfo) => {
    await page.setViewportSize(size);
    await bootComposer(page, request);
    await visualHeight(page, size.height);
    await stageImages(page, 2);
    await blurComposer(page);
    const layout = await composerLayout(page);
    await saveEvidence(testInfo, `composer-attachments-${engine}-${size.width}.json`, JSON.stringify(layout, null, 2));
    expect(layout.strip, JSON.stringify(layout)).not.toBeNull();
    expect(layout.count).toBeNull();
    expect(layout.strip!.bottom).toBeLessThanOrEqual(layout.input.top + 0.5);
    // Nothing between the thumbnails and the input but the strip's own spacing.
    expect(layout.input.top - layout.strip!.bottom).toBeLessThanOrEqual(12);
    expect(layout.actions.top).toBeGreaterThanOrEqual(layout.strip!.bottom);
    await captureScreenshot(page, testInfo, `composer-${engine}-attachments-${size.width}`);
  });

  test("compact state shows an image count above the input; tapping it ends editing and the strip returns", async ({ page, request }, testInfo) => {
    await bootComposer(page, request);
    await stageImages(page, 2);
    const input = page.locator("#chat-input");
    await input.fill("Draft with images");
    await turnRuns(page, request);
    await input.focus();
    await visualHeight(page, 450);
    await expect(page.locator("html")).toHaveAttribute("data-chat-compact", "");
    const count = page.getByRole("button", { name: "2 images", exact: true });
    await expect(count).toBeVisible();
    await expect(page.locator("#chat-attachments")).toBeHidden();
    const layout = await composerLayout(page);
    await saveEvidence(testInfo, `composer-count-${engine}.json`, JSON.stringify(layout, null, 2));
    expect(layout.count!.width).toBeGreaterThanOrEqual(44);
    expect(layout.count!.height).toBeGreaterThanOrEqual(44);
    expect(layout.count!.bottom).toBeLessThanOrEqual(layout.input.top + 0.5);
    expect(await count.evaluate(node => { const box = node.getBoundingClientRect(); return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === node; })).toBe(true);
    for (const control of [layout.input, layout.send, layout.stop]) expect(control.bottom).toBeLessThanOrEqual(450);
    await captureScreenshot(page, testInfo, `composer-${engine}-attachment-count`);
    await count.tap();
    await expect(input).not.toBeFocused();
    await expect(page.locator("html")).not.toHaveAttribute("data-chat-editing");
    // The platform closes the keyboard once the input lets go of focus.
    await visualHeight(page, 844);
    await expect(page.locator("html")).not.toHaveAttribute("data-chat-compact");
    await expect(count).toBeHidden();
    // Focus is not left on the now hidden count.
    expect(await page.evaluate(() => { const active = document.activeElement; return active === document.body || Boolean(active && active.getClientRects().length); })).toBe(true);
    await expect(page.locator("#chat-attachments .chat-attachment")).toHaveCount(2);
    const after = await composerLayout(page);
    expect(after.strip!.bottom).toBeLessThanOrEqual(after.input.top + 0.5);
    await expect(input).toHaveValue("Draft with images");
  });

  test("the caret line stays visible when the keyboard opens and the input shrinks", async ({ page, request }) => {
    await bootComposer(page, request);
    const input = page.locator("#chat-input");
    await input.fill(TWELVE_LINES);
    await input.focus();
    await input.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(element.value.length, element.value.length));
    // Twelve lines fit with no keyboard (hardware keyboard / closed state).
    const before = await caretVisibility(page);
    expect(before.max, JSON.stringify(before)).toBeLessThanOrEqual(1);
    await visualHeight(page, 380);
    await expect(page.locator("html")).toHaveAttribute("data-chat-keyboard", "");
    await expect.poll(async () => { const caret = await caretVisibility(page); return caret.max > 0 && caret.caretTop >= caret.boxTop - 0.5 && caret.caretBottom <= caret.boxBottom + 0.5; }).toBe(true);
    // The caret elsewhere: only enough scroll to show its line, not the end.
    await input.evaluate((element: HTMLTextAreaElement) => { element.setSelectionRange(0, 0); element.scrollTop = 0; });
    await visualHeight(page, 844);
    await visualHeight(page, 380);
    const top = await caretVisibility(page);
    expect(top.scrollTop, JSON.stringify(top)).toBe(0);
  });

  test("the caret line stays visible when the image count appears under a long draft", async ({ page, request }) => {
    await bootComposer(page, request);
    const input = page.locator("#chat-input");
    await input.fill(LONG_DRAFT);
    await input.focus();
    await visualHeight(page, 460);
    await input.evaluate((element: HTMLTextAreaElement) => { element.setSelectionRange(element.value.length, element.value.length); element.scrollTop = element.scrollHeight; });
    await expect.poll(async () => { const caret = await caretVisibility(page); return caret.caretBottom <= caret.boxBottom + 0.5; }).toBe(true);
    await stageImages(page, 2);
    await expect(page.getByRole("button", { name: "2 images", exact: true })).toBeVisible();
    await input.focus();
    await expect.poll(async () => { const caret = await caretVisibility(page); return caret.caretTop >= caret.boxTop - 0.5 && caret.caretBottom <= caret.boxBottom + 0.5; }).toBe(true);
  });

  test("a caret inside a word that wraps to the next line is revealed on that line", async ({ page, request }) => {
    await bootComposer(page, request);
    const input = page.locator("#chat-input");
    // Eleven short lines, then a short word and a long one that cannot fit
    // after it, so the long word wraps whole onto the next line.
    const lines = Array.from({ length: 11 }, (_, index) => `Line ${index + 1}`);
    const last = `aaaaaaaaaaaaaaaa ${"b".repeat(30)}`;
    await input.fill([...lines, last].join("\n"));
    await input.focus();
    // The caret three letters into the long word.
    await input.evaluate((element: HTMLTextAreaElement, at) => element.setSelectionRange(at, at), [...lines, ""].join("\n").length + 17 + 3);
    await visualHeight(page, 380);
    await expect(page.locator("html")).toHaveAttribute("data-chat-keyboard", "");
    await expect.poll(async () => { const caret = await caretVisibility(page); return caret.max > 0 && caret.caretTop >= caret.boxTop - 0.5 && caret.caretBottom <= caret.boxBottom + 0.5; }).toBe(true);
  });

  test("under the one-line fallback a refit does not scroll away from a caret inside a wrapped word", async ({ page, request }) => {
    await bootComposer(page, request);
    await page.setViewportSize({ width: 844, height: 390 });
    await visualHeight(page, 390);
    const input = page.locator("#chat-input");
    const before = ["First line", "Second line", "Third line"].join("\n");
    const last = `aaaaaaaaaaaaaaaa ${"b".repeat(30)}`;
    await input.fill(`${before}\n${last}`);
    await input.focus();
    // A keyboard band so short that only one line of input fits.
    await visualHeight(page, 70);
    await expect(page.locator("#chat-surface")).toHaveAttribute("data-chat-input-one-line", "");
    // The caret three letters into the long word, which wraps whole onto the
    // next line; scroll so that line is the one showing.
    await input.evaluate((element: HTMLTextAreaElement, at) => element.setSelectionRange(at, at), before.length + 1 + 17 + 3);
    const shown = await caretVisibility(page);
    await input.evaluate((element: HTMLTextAreaElement, delta) => { element.scrollTop += delta; }, shown.caretTop - shown.boxTop - 6);
    await expect.poll(async () => { const caret = await caretVisibility(page); return caret.caretTop >= caret.boxTop - 0.5 && caret.caretBottom <= caret.boxBottom + 0.5; }).toBe(true);
    // A width-only refit: the image count joins the row and narrows the input.
    await stageImages(page, 1);
    await expect(input).toBeFocused();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const after = await caretVisibility(page);
    expect(after.caretTop, JSON.stringify(after)).toBeGreaterThanOrEqual(after.boxTop - 0.5);
    expect(after.caretBottom, JSON.stringify(after)).toBeLessThanOrEqual(after.boxBottom + 0.5);
  });

  for (const into of [0, 3]) test(`a caret ${into ? "inside" : "at the start of"} a wrapped word is revealed on its line under a shrink and under the one-line fallback`, async ({ page, request }) => {
    await bootComposer(page, request);
    const input = page.locator("#chat-input");
    const lines = Array.from({ length: 11 }, (_, index) => `Line ${index + 1}`);
    const last = `aaaaaaaaaaaaaaaa ${"b".repeat(30)}`;
    await input.fill([...lines, last].join("\n"));
    await input.focus();
    const at = [...lines, ""].join("\n").length + 17 + into;
    await input.evaluate((element: HTMLTextAreaElement, offset) => element.setSelectionRange(offset, offset), at);
    await visualHeight(page, 380);
    await expect(page.locator("html")).toHaveAttribute("data-chat-keyboard", "");
    await expect.poll(async () => { const caret = await caretVisibility(page); return caret.max > 0 && caret.caretTop >= caret.boxTop - 0.5 && caret.caretBottom <= caret.boxBottom + 0.5; }).toBe(true);
    // One-line fallback in short landscape, the caret's line showing; a
    // width-only refit must not scroll away from it.
    await page.setViewportSize({ width: 844, height: 390 });
    await visualHeight(page, 390);
    await input.focus();
    await visualHeight(page, 70);
    await expect(page.locator("#chat-surface")).toHaveAttribute("data-chat-input-one-line", "");
    await input.evaluate((element: HTMLTextAreaElement, offset) => element.setSelectionRange(offset, offset), at);
    const shown = await caretVisibility(page);
    await input.evaluate((element: HTMLTextAreaElement, delta) => { element.scrollTop += delta; }, shown.caretTop - shown.boxTop - 6);
    await expect.poll(async () => { const caret = await caretVisibility(page); return caret.caretTop >= caret.boxTop - 0.5 && caret.caretBottom <= caret.boxBottom + 0.5; }).toBe(true);
    await stageImages(page, 1);
    await expect(input).toBeFocused();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const after = await caretVisibility(page);
    expect(after.caretTop, JSON.stringify(after)).toBeGreaterThanOrEqual(after.boxTop - 0.5);
    expect(after.caretBottom, JSON.stringify(after)).toBeLessThanOrEqual(after.boxBottom + 0.5);
  });

  test("a backward selection keeps its active caret visible when the input shrinks", async ({ page, request }) => {
    await bootComposer(page, request);
    const input = page.locator("#chat-input");
    await input.fill(TWELVE_LINES);
    await input.focus();
    // Selected upwards from the end to the first line: the caret is at the top.
    await input.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(3, element.value.length, "backward"));
    await visualHeight(page, 380);
    await expect(page.locator("html")).toHaveAttribute("data-chat-keyboard", "");
    await expect.poll(async () => { const caret = await caretVisibility(page); return caret.max > 0 && caret.caretTop >= caret.boxTop - 0.5 && caret.caretBottom <= caret.boxBottom + 0.5; }).toBe(true);
  });

  test("short landscape with the keyboard open puts the image count on the action row", async ({ page, request }, testInfo) => {
    await bootComposer(page, request);
    await page.setViewportSize({ width: 844, height: 390 });
    await visualHeight(page, 390);
    await stageImages(page, 3);
    await turnRuns(page, request);
    await page.locator("#chat-input").focus();
    await visualHeight(page, 230);
    await expect(page.locator("html")).toHaveAttribute("data-chat-wide-short", "");
    await expect(page.getByRole("button", { name: "3 images", exact: true })).toBeVisible();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const layout = await composerLayout(page);
    await saveEvidence(testInfo, `composer-count-row-${engine}.json`, JSON.stringify(layout, null, 2));
    const count = layout.count!;
    // On the row shared by the input and the actions, before Attach.
    expect(count.top, JSON.stringify(layout)).toBeGreaterThanOrEqual(layout.input.top - 0.5);
    expect(count.right, JSON.stringify(layout)).toBeLessThanOrEqual(layout.attach!.left - 7.5);
    expect(count.left, JSON.stringify(layout)).toBeGreaterThanOrEqual(layout.input.right + 7.5);
    expect(count.height).toBeGreaterThanOrEqual(44);
    // No attachments row: the composer is that one row plus its padding.
    const row = Math.max(layout.input.height, layout.actions.height, count.height);
    expect(layout.composer.height, JSON.stringify(layout)).toBeLessThanOrEqual(row + 2 * 4 + 2 + 1);
    expect(await page.locator("#chat-composer").evaluate(node => getComputedStyle(node).paddingTop)).toBe("4px");
    await containedControls(page, 230);
    await captureScreenshot(page, testInfo, `composer-${engine}-count-row-230`);
  });

  /** Every composer control inside the composer, the band and the viewport,
   *  each a 44px target that receives its own tap. */
  async function expectComposerControlsInside(page: Page, band: number, width: number, ids: string[]) {
    const geometry = await page.evaluate(ids => {
      const composer = document.querySelector("#chat-composer")!.getBoundingClientRect();
      return { composer: composer.toJSON(), controls: ids.map(id => {
        const node = document.getElementById(id)!;
        const box = node.getBoundingClientRect();
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return { id, box: box.toJSON(), owned: Boolean(hit && node.contains(hit)) };
      }) };
    }, ids);
    const at = JSON.stringify(geometry);
    // Side by side, no control overlaps the next on its row.
    const row = geometry.controls.map(control => control.box).sort((a, b) => a.left - b.left);
    for (let index = 1; index < row.length; index++) {
      if (row[index]!.top < row[index - 1]!.bottom - 1 && row[index]!.bottom > row[index - 1]!.top + 1) expect(row[index]!.left, at).toBeGreaterThanOrEqual(row[index - 1]!.right - 0.5);
    }
    for (const { box, owned, id } of geometry.controls) {
      expect(box.left, `${id} ${at}`).toBeGreaterThanOrEqual(geometry.composer.left - 0.5);
      expect(box.right, `${id} ${at}`).toBeLessThanOrEqual(Math.min(geometry.composer.right, width) + 0.5);
      expect(box.bottom, `${id} ${at}`).toBeLessThanOrEqual(band + 0.5);
      expect(box.height, `${id} ${at}`).toBeGreaterThanOrEqual(44);
      expect(box.width, `${id} ${at}`).toBeGreaterThanOrEqual(44);
      expect(owned, `${id} ${at}`).toBe(true);
    }
  }

  for (const size of [{ width: 667, height: 375 }, { width: 844, height: 390 }]) test(`short landscape with the keyboard open, an image and an error keeps every control inside at ${size.width}x${size.height}`, async ({ page, request }, testInfo) => {
    await bootComposer(page, request);
    await page.setViewportSize(size);
    await visualHeight(page, size.height);
    await stageImages(page, 1);
    const input = page.locator("#chat-input");
    await turnRuns(page, request);
    await input.fill("A draft that will be refused");
    await page.route("**/prompts", route => route.fulfill({ status: 400, json: { error: "Refused by the agent" } }));
    const refused = page.waitForResponse(response => response.url().endsWith("/prompts") && response.status() === 400);
    await page.locator("#chat-send").tap();
    await refused;
    await input.focus();
    await visualHeight(page, 230);
    await expect(page.locator("html")).toHaveAttribute("data-chat-wide-short", "");
    await expect(page.locator("#chat-composer-error")).toBeVisible();
    await expect(page.getByRole("button", { name: "1 image", exact: true })).toBeVisible();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await captureScreenshot(page, testInfo, `composer-${engine}-landscape-error-count-${size.width}`);
    await expectComposerControlsInside(page, 230, size.width, ["chat-attachment-count", "chat-attach", "chat-configuration-trigger", "chat-send", "chat-stop"]);
  });

  test("a cross-day standing on the narrow action row at 568x320 keeps Stop inside", async ({ page, request }, testInfo) => {
    // The narrowest short band with the keyboard closed: the indicator is
    // hidden whenever the keyboard is open.
    await page.setViewportSize({ width: 568, height: 320 });
    const id = await bootComposer(page, request);
    await visualHeight(page, 320);
    const resetsAt = Date.now() + 2 * 86_400_000;
    const item = { id: "notice:rate-limit", type: "notice", createdAt: 3, level: "warning", message: "Approaching your 7-day rate limit (77% used).", code: "rate-limit-warning", resetsAt };
    expect((await request.post("/__e2e/chat", { data: { action: "item", conversationId: id, item } })).ok()).toBe(true);
    await expect(page.locator("#chat-plan-usage-summary")).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-chat-short", "");
    await expect(page.locator("html")).not.toHaveAttribute("data-chat-keyboard");
    await expect.poll(async () => (await usagePill(page)).inComposer).toBe(true);
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await turnRuns(page, request);
    await captureScreenshot(page, testInfo, `composer-${engine}-standing-row-568`);
    await expectComposerControlsInside(page, 320, 568, ["chat-attach", "chat-configuration-trigger", "chat-plan-usage-summary", "chat-send", "chat-stop"]);
    // The full words stay in the name.
    await expect(page.locator("#chat-plan-usage-summary")).toHaveAttribute("aria-label", /^Limit: Near rate limit · resets \S+ \d{1,2}:\d{2}$/);
  });

  test("the compact composer keeps a small block padding", async ({ page, request }) => {
    await bootComposer(page, request);
    await page.locator("#chat-input").focus();
    await visualHeight(page, 380);
    await expect(page.locator("html")).toHaveAttribute("data-chat-compact", "");
    const padding = await page.locator("#chat-composer").evaluate(node => [getComputedStyle(node).paddingTop, getComputedStyle(node).paddingBottom]);
    expect(padding).toEqual(["4px", "4px"]);
  });

  test("a 460px keyboard band collapses images and holds the composer to half the visible Chat", async ({ page, request }, testInfo) => {
    await bootComposer(page, request);
    await stageImages(page, 3);
    const input = page.locator("#chat-input");
    await turnRuns(page, request);
    await input.fill(LONG_DRAFT);
    // A refused send leaves the draft, the images and an error line.
    await page.route("**/prompts", route => route.fulfill({ status: 400, json: { error: "Refused by the agent" } }));
    const refused = page.waitForResponse(response => response.url().endsWith("/prompts") && response.status() === 400);
    await page.locator("#chat-send").tap();
    await refused;
    await expect(page.locator("#chat-composer-error")).toBeVisible();
    await expect(input).toHaveValue(LONG_DRAFT);
    await input.focus();
    // iPhone 13 portrait: the keyboard leaves about 460px, just over the
    // 450px compact line.
    await visualHeight(page, 460);
    await expect(page.locator("html")).toHaveAttribute("data-chat-keyboard", "");
    await expect(page.locator("html")).not.toHaveAttribute("data-chat-compact");
    await expect(page.getByRole("button", { name: "3 images", exact: true })).toBeVisible();
    await expect(page.locator("#chat-attachments")).toBeHidden();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const layout = await composerLayout(page);
    const timeline = await page.locator("#chat-timeline").evaluate(node => { const box = node.getBoundingClientRect(); return { top: box.top, bottom: box.bottom, height: box.height }; });
    await saveEvidence(testInfo, `composer-half-portrait-${engine}.json`, JSON.stringify({ layout, timeline }, null, 2));
    expect(layout.composer.height, JSON.stringify(layout)).toBeLessThanOrEqual(layout.visualHeight * 0.5 + 1);
    expect(timeline.height).toBeGreaterThan(40);
    expect(timeline.bottom).toBeLessThanOrEqual(layout.composer.top + 0.5);
    expect(layout.scrollHeight).toBeGreaterThan(layout.clientHeight);
    await containedControls(page, 460);
    await captureScreenshot(page, testInfo, `composer-${engine}-half-portrait-460`);
  });

  test("a phone in landscape with the keyboard open shows images as the count", async ({ page, request }) => {
    await bootComposer(page, request);
    await page.setViewportSize({ width: 844, height: 390 });
    await visualHeight(page, 390);
    await stageImages(page, 2);
    await page.locator("#chat-input").focus();
    // 844x390 with a 300px keyboard band. In phone landscape every keyboard
    // band is under the 450px compact line, so both rules agree here.
    await visualHeight(page, 300);
    await expect(page.locator("html")).toHaveAttribute("data-chat-keyboard", "");
    await expect(page.getByRole("button", { name: "2 images", exact: true })).toBeVisible();
    await expect(page.locator("#chat-attachments")).toBeHidden();
    const layout = await composerLayout(page);
    // On the input's row, before Attach (short landscape has no count row).
    expect(layout.count!.top).toBeGreaterThanOrEqual(layout.input.top - 0.5);
    expect(layout.count!.right).toBeLessThanOrEqual(layout.attach!.left - 7.5);
    expect(layout.composer.height).toBeLessThanOrEqual(layout.visualHeight * 0.5 + 1);
  });

  test("short landscape with the keyboard closed holds the composer to half the visible Chat", async ({ page, request }, testInfo) => {
    await bootComposer(page, request);
    await page.setViewportSize({ width: 844, height: 390 });
    await visualHeight(page, 390);
    await stageImages(page, 2);
    await page.locator("#chat-input").fill(Array.from({ length: 8 }, (_, index) => `Line ${index + 1} of a long landscape draft`).join("\n"));
    await blurComposer(page);
    await expect(page.locator("#chat-attachments")).toBeVisible();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const layout = await composerLayout(page);
    await saveEvidence(testInfo, `composer-half-landscape-${engine}.json`, JSON.stringify(layout, null, 2));
    expect(layout.composer.height, JSON.stringify(layout)).toBeLessThanOrEqual(layout.visualHeight * 0.5 + 1);
    expect(layout.input.height).toBeGreaterThanOrEqual(layout.minHeight - 0.5);
    await captureScreenshot(page, testInfo, `composer-${engine}-half-landscape`);
  });

  test("a tablet keyboard that leaves more than 450px keeps the full strip", async ({ page, request }, testInfo) => {
    await bootComposer(page, request, { chips: true });
    await page.setViewportSize({ width: 768, height: 1024 });
    await visualHeight(page, 1024);
    await stageImages(page, 2);
    await page.locator("#chat-input").focus();
    await visualHeight(page, 700);
    await expect(page.locator("html")).toHaveAttribute("data-chat-keyboard", "");
    await expect(page.locator("html")).not.toHaveAttribute("data-chat-compact");
    // Only phones collapse images whenever the keyboard is open.
    await expect(page.locator("#chat-attachments")).toBeVisible();
    await expect(page.locator("#chat-attachment-count")).toBeHidden();
    // Usage is hidden while the keyboard is open (no standing).
    await expect(page.locator("#chat-plan-usage-summary")).toBeHidden();
    const layout = await composerLayout(page);
    expect(layout.strip!.bottom).toBeLessThanOrEqual(layout.input.top + 0.5);
    await captureScreenshot(page, testInfo, `composer-${engine}-tablet-keyboard`);
  });

  for (const size of [{ width: 390, height: 844 }, { width: 320, height: 568 }]) test(`plan usage shows at the right end of the workspace line and opens the readout at ${size.width}x${size.height}`, async ({ page, request }, testInfo) => {
    await page.setViewportSize(size);
    // The line's height without any usage, for comparison.
    await bootComposer(page, request);
    await visualHeight(page, size.height);
    await blurComposer(page);
    const bare = await page.locator(".chat-header .chat-identity").evaluate(node => node.getBoundingClientRect().toJSON());
    await bootComposer(page, request, { week: 77 });
    await visualHeight(page, size.height);
    const input = page.locator("#chat-input");
    await input.fill("First line of a draft\nSecond line of a draft");
    await blurComposer(page);
    await turnRuns(page, request);
    const pill = await usagePill(page);
    const geometry = await headerUsageGeometry(page);
    await saveEvidence(testInfo, `header-usage-${engine}-${size.width}.json`, JSON.stringify({ pill, geometry, bare }, null, 2));
    await captureScreenshot(page, testInfo, `header-usage-${engine}-${size.width}`);
    expect(pill).toMatchObject({ name: "Week", value: "77%", band: "warning", inHeader: true });
    expect(pill.text).toMatch(/Week.*77%/);
    expectHeaderUsage(geometry);
    expect(geometry.identity.height).toBeLessThanOrEqual(bare.height + 0.5);
    // The picker row's controls still own their taps.
    for (const id of ["chat-conversation-select", "chat-new-conversation"]) {
      expect(await page.locator(`#${id}`).evaluate(node => { const box = node.getBoundingClientRect(); return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)); }), id).toBe(true);
    }
    // The action row: Attach, model pill, Send, Stop and no usage.
    const layout = await composerLayout(page);
    expect(geometry.actionChildren.some(name => /chat-composer-chips/.test(name))).toBe(false);
    const row = [layout.attach!, layout.trigger!, layout.send, layout.stop].sort((a, b) => a.left - b.left);
    for (const control of row) { expect(control.height).toBeGreaterThanOrEqual(44); expect(control.width).toBeGreaterThanOrEqual(44); }
    for (let index = 1; index < row.length; index++) expect(row[index]!.left - row[index - 1]!.right).toBeGreaterThanOrEqual(7.5);
    await expect(page.locator("#chat-plan-usage-summary")).toHaveAttribute("aria-label", "Plan usage: Week 77% · Session 9%");
    // Opening anchors the readout below the header line, heading reachable.
    await page.locator("#chat-plan-usage-summary").tap();
    await expect(page.locator("#chat-plan-readout")).toBeVisible();
    expect(await page.locator("#chat-plan-readout").evaluate(node => {
      const head = node.querySelector("#chat-plan-readout-head")!.getBoundingClientRect();
      const hit = document.elementFromPoint(head.x + 4, head.y + head.height / 2);
      const header = document.querySelector(".chat-header")!.getBoundingClientRect();
      const box = node.getBoundingClientRect();
      return Boolean(hit && node.querySelector("#chat-plan-readout-head")!.contains(hit)) && box.top >= header.bottom - 1 && box.bottom <= document.querySelector("#chat-surface")!.getBoundingClientRect().bottom + 0.5;
    })).toBe(true);
    await captureScreenshot(page, testInfo, `header-usage-${engine}-${size.width}-readout`);
    await page.locator("#chat-plan-usage-summary").tap();
    await expect(page.locator("#chat-plan-readout")).toBeHidden();
    // Hidden with the keyboard open (no standing).
    await input.focus();
    await visualHeight(page, size.height > 500 ? 460 : 300);
    await expect(page.locator("html")).toHaveAttribute("data-chat-keyboard", "");
    await expect(page.locator("#chat-plan-usage-summary")).toBeHidden();
  });

  test("short landscape hides the workspace line, so usage sits on the action row", async ({ page, request }, testInfo) => {
    await bootComposer(page, request, { week: 77 });
    await page.setViewportSize({ width: 844, height: 390 });
    await visualHeight(page, 390);
    await blurComposer(page);
    await expect(page.locator("html")).toHaveAttribute("data-chat-short", "");
    await expect.poll(async () => (await usagePill(page)).inComposer).toBe(true);
    await expect(page.locator("#chat-plan-usage-summary")).toBeVisible();
    await turnRuns(page, request);
    const layout = await composerLayout(page);
    await captureScreenshot(page, testInfo, `header-usage-${engine}-844-row`);
    const row = [layout.attach!, layout.trigger!, layout.usage!, layout.send, layout.stop].sort((a, b) => a.left - b.left);
    for (const control of row) { expect(control.height).toBeGreaterThanOrEqual(44); expect(control.width).toBeGreaterThanOrEqual(44); }
    for (let index = 1; index < row.length; index++) expect(row[index]!.left - row[index - 1]!.right).toBeGreaterThanOrEqual(7.5);
    await page.locator("#chat-plan-usage-summary").tap();
    await expect(page.locator("#chat-plan-readout")).toBeVisible();
    await page.locator("#chat-plan-usage-summary").tap();
    await expect(page.locator("#chat-plan-readout")).toBeHidden();
    // Back to portrait: the workspace line returns, and usage with it.
    await page.setViewportSize({ width: 390, height: 844 });
    await visualHeight(page, 844);
    await expect.poll(async () => (await usagePill(page)).inHeader).toBe(true);
  });

  test("the indicator is grey below 75%, amber from 75% and red from 90%, and absent with no plan", async ({ page, request }) => {
    for (const [week, band, token] of [[50, "normal", "var(--text-subtle)"], [80, "warning", "var(--warning, #b7791f)"], [95, "danger", "var(--danger, #cf4f57)"]] as const) {
      await bootComposer(page, request, { week });
      await blurComposer(page);
      const pill = await usagePill(page);
      expect(pill, String(week)).toMatchObject({ name: "Week", value: `${week}%`, band, inHeader: true });
      expect(pill.valueColour, String(week)).toBe(await resolvedColour(page, token));
    }
    await bootComposer(page, request);
    await expect(page.locator("#chat-plan-usage")).toBeHidden();
  });

  test("a conversation's cost without plan windows reads Cost and its amount", async ({ page, request }) => {
    const id = await bootComposer(page, request);
    // A priced usage carrier, as an agent without plan windows reports it.
    expect((await request.post("/__e2e/chat", { data: { action: "item", conversationId: id, item: { id: "usage:cost", type: "assistant_message", createdAt: 5, markdown: "",
      usage: { input: 10_000, output: 100, cacheRead: 0, cacheWrite: 0, costUsd: 1.5 }, model: { providerId: "openai", modelId: "gpt-5" }, agent: "build" } } })).ok()).toBe(true);
    await expect(page.locator("#chat-plan-usage-summary")).toBeVisible();
    await blurComposer(page);
    expect(await usagePill(page)).toMatchObject({ name: "Cost", value: "$1.50", band: "normal", inHeader: true });
    await expect(page.locator("#chat-plan-usage-summary")).toHaveAttribute("aria-label", /^Conversation cost: /);
  });

  test("the indicator's accessible name starts with what it shows, also under a rejection", async ({ page, request }) => {
    // Pin the clock to local 12:30 so the one-hour reset stays on the same day.
    // Fix Date only; Playwright leaves timers running normally.
    const now = await page.evaluate(() => {
      const date = new Date();
      date.setHours(12, 30, 0, 0);
      return date.getTime();
    });
    await page.clock.setFixedTime(now);
    const resetsAt = now + 3_600_000;
    const id = await bootComposer(page, request, { planOverride: { fiveHour: { utilization: 9, resetsAt }, sevenDay: { utilization: 25, resetsAt }, modelScoped: [{ label: "Fable", utilization: 83, resetsAt }] } });
    await blurComposer(page);
    const summary = page.locator("#chat-plan-usage-summary");
    expect(await usagePill(page)).toMatchObject({ name: "Fable", value: "83%", band: "warning" });
    await expect(summary).toHaveAttribute("aria-label", "Plan usage: Fable 83% · Session 9% · Week 25%");
    const item = { id: "notice:rate-limit", type: "notice", createdAt: 3, level: "error", message: "Rate limit reached for your 7-day window.", code: "rate-limit-rejected", resetsAt };
    expect((await request.post("/__e2e/chat", { data: { action: "item", conversationId: id, item } })).ok()).toBe(true);
    await expect(page.locator("#chat-plan-usage")).toHaveAttribute("data-band", "danger");
    expect(await usagePill(page)).toMatchObject({ name: "Fable", value: "83%" });
    await expect(summary).toHaveAttribute("aria-label", /^Plan usage: Fable 83% · Rate limited · resets \d{1,2}:\d{2}/);
  });

  for (const size of [{ width: 390, height: 844 }, { width: 320, height: 568 }]) test(`a standing resetting on another day shows its whole reset in the header at ${size.width}x${size.height}`, async ({ page, request }) => {
    await page.setViewportSize(size);
    const id = await bootComposer(page, request);
    await visualHeight(page, size.height);
    const resetsAt = Date.now() + 2 * 86_400_000;
    const item = { id: "notice:rate-limit", type: "notice", createdAt: 3, level: "warning", message: "Approaching your 7-day rate limit (77% used).", code: "rate-limit-warning", resetsAt };
    expect((await request.post("/__e2e/chat", { data: { action: "item", conversationId: id, item } })).ok()).toBe(true);
    await expect(page.locator("#chat-plan-usage-summary")).toBeVisible();
    await blurComposer(page);
    const pill = await usagePill(page);
    expect(pill.name).toBe("Limit");
    expect(pill.value).toMatch(/^\S+ \d{1,2}:\d{2}$/);
    // The summary is laid out at its whole text width (nothing clipped); the
    // workspace label gives way.
    const fit = await page.locator("#chat-plan-usage-summary").evaluate(node => {
      const css = getComputedStyle(node, "::before");
      const probe = document.createElement("span");
      probe.textContent = `${(node as HTMLElement).dataset.pillName} ${(node as HTMLElement).dataset.pillValue} \u25BE`;
      Object.assign(probe.style, { font: css.font, whiteSpace: "nowrap", position: "absolute", visibility: "hidden" });
      document.body.append(probe);
      const text = probe.getBoundingClientRect().width;
      probe.remove();
      return { text, box: node.getBoundingClientRect().width };
    });
    expect(fit.text, JSON.stringify(fit)).toBeLessThanOrEqual(fit.box + 0.5);
    expectHeaderUsage(await headerUsageGeometry(page));
    await expect(page.locator("#chat-plan-usage-summary")).toHaveAttribute("aria-label", /^Limit: Near rate limit · resets \S+ \d{1,2}:\d{2}$/);
  });

  for (const level of ["warning", "rejected"] as const) test(`a ${level} rate-limit standing reads Limit and its reset, and is hidden with the keyboard open`, async ({ page, request }, testInfo) => {
    const id = await bootComposer(page, request);
    await expect(page.locator("#chat-plan-usage")).toBeHidden();
    const resetsAt = Date.now() + 3_600_000;
    const item = level === "warning"
      ? { id: "notice:rate-limit", type: "notice", createdAt: 3, level: "warning", message: "Approaching your 7-day rate limit (77% used).", code: "rate-limit-warning", resetsAt }
      : { id: "notice:rate-limit", type: "notice", createdAt: 3, level: "error", message: "Rate limit reached for your 7-day window.", code: "rate-limit-rejected", resetsAt };
    expect((await request.post("/__e2e/chat", { data: { action: "item", conversationId: id, item } })).ok()).toBe(true);
    const summary = page.locator("#chat-plan-usage-summary");
    await expect(page.locator("#chat-plan-usage")).toHaveAttribute("data-band", level === "warning" ? "warning" : "danger");
    await expect(summary).toHaveAttribute("aria-label", level === "warning" ? /^Limit: Near rate limit · resets / : /^Limit: Rate limited · resets /);
    await blurComposer(page);
    const pill = await usagePill(page);
    expect(pill).toMatchObject({ name: "Limit", inHeader: true });
    expect(pill.value).toMatch(/\d{1,2}:\d{2}/);
    expect(pill.valueColour).toBe(await resolvedColour(page, level === "warning" ? "var(--warning, #b7791f)" : "var(--danger, #cf4f57)"));
    await captureScreenshot(page, testInfo, `header-usage-${engine}-standing-${level}`);
    await summary.tap();
    await expect(page.locator("#chat-plan-readout-standing")).toBeVisible();
    await expect(page.locator("#chat-plan-readout-standing")).toContainText("Resets");
    await summary.tap();
    await turnRuns(page, request);
    const input = page.locator("#chat-input");
    await input.focus();
    // With the keyboard open the band belongs to the draft: the standing is
    // hidden over the workspace line and in a short band alike.
    await visualHeight(page, 460);
    await expect(page.locator("html")).toHaveAttribute("data-chat-keyboard", "");
    await expect(page.locator("html")).not.toHaveAttribute("data-chat-short");
    await expect(summary).toBeHidden();
    await visualHeight(page, 380);
    await expect(page.locator("html")).toHaveAttribute("data-chat-short", "");
    await expect(summary).toBeHidden();
    await containedControls(page, 380);
    // Dismissed, it is back in the header.
    await blurComposer(page);
    await visualHeight(page, 844);
    await expect(summary).toBeVisible();
    expect(await usagePill(page)).toMatchObject({ inHeader: true });
  });

  test("a keyboard that shrinks the layout viewport with the visible one is still a keyboard", async ({ page, request }) => {
    const id = await bootComposer(page, request);
    const item = { id: "notice:rate-limit", type: "notice", createdAt: 3, level: "warning", message: "Approaching your 7-day rate limit (77% used).", code: "rate-limit-warning", resetsAt: Date.now() + 3_600_000 };
    expect((await request.post("/__e2e/chat", { data: { action: "item", conversationId: id, item } })).ok()).toBe(true);
    await expect(page.locator("#chat-plan-usage-summary")).toBeVisible();
    await page.locator("#chat-input").focus();
    // iOS can resize the layout viewport along with the visible band, so
    // innerHeight alone reports no keyboard.
    await page.setViewportSize({ width: 390, height: 420 });
    await visualHeight(page, 420);
    await expect(page.locator("html")).toHaveAttribute("data-chat-keyboard", "");
    await expect(page.locator("html")).toHaveAttribute("data-chat-compact", "");
    await expect(page.locator("#chat-plan-usage-summary")).toBeHidden();
    // No editing-without-keyboard safe-area padding under the actions.
    expect(await page.locator("#chat-composer").evaluate(node => getComputedStyle(node).paddingBottom)).toBe("4px");
  });

  /** Whether a point is painted by an element (or its descendant). */
  const hits = (page: Page, selector: string, point: (box: DOMRect) => [number, number]) => page.locator(selector).evaluate((node, source) => {
    const box = node.getBoundingClientRect();
    const [x, y] = new Function("box", `return (${source})(box)`)(box) as [number, number];
    const hit = document.elementFromPoint(x, y);
    return { owned: Boolean(hit && node.contains(hit)), hit: hit ? hit.id || hit.className : null };
  }, point.toString());

  for (const band of [844, 380]) test(`the usage pill leaves a Pending row's actions their own taps (${band === 844 ? "keyboard closed" : "380px band"})`, async ({ page, request }) => {
    await request.post("/__e2e/reset");
    // Steering gives the queued row its Steer action, directly above the composer.
    await request.post("/__e2e/chat", { data: { action: "declareOnly", capabilities: ["modes", "models", "commands", "questions", "permissions", "subagents", "variants", "context", "conversation-rename", "attachments", "steering"] } });
    const resetsAt = Date.now() + 3_600_000;
    const seeded = await (await request.post("/__e2e/chat", { data: { action: "seed", title: "Pending above composer", items: [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Start" },
      { id: "context:report:1", type: "context_report", createdAt: 2, total: 24_000, max: 200_000, plan: { fiveHour: { utilization: 9, resetsAt }, sevenDay: { utilization: 39, resetsAt } } },
    ] } })).json();
    const { token } = await request.get("/__e2e/terminal-token").then(response => response.json());
    await page.goto(`/?t=${encodeURIComponent(token)}`);
    await page.locator("#touch-tab-chat").tap();
    await expect(page.locator("#chat-conversation-select")).toHaveValue(seeded.conversation.id);
    await request.post("/__e2e/chat", { data: { action: "status", conversationId: seeded.conversation.id, status: "running" } });
    await expect(page.locator("#chat-stop")).toBeEnabled();
    const input = page.locator("#chat-input");
    await input.fill("Queued while the turn runs");
    const queued = page.waitForResponse(response => response.url().endsWith("/prompts"));
    await input.press("Alt+Enter");
    await queued;
    const toggle = page.locator("[data-pending-toggle]");
    if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.tap();
    await expect(page.locator("[data-queue-steer]")).toBeVisible();
    if (band === 380) { await input.focus(); await visualHeight(page, 380); } else await blurComposer(page);
    for (const selector of ["[data-queue-steer]", "[data-queue-edit]", "[data-queue-remove]"]) {
      expect(await hits(page, selector, box => [box.x + box.width / 2, box.y + box.height / 2]), selector).toMatchObject({ owned: true });
    }
    const mutations: string[] = [];
    page.on("request", sent => { if (sent.method() !== "GET") mutations.push(`${sent.method()} ${new URL(sent.url()).pathname}`); });
    const steer = (await page.locator("[data-queue-steer]").boundingBox())!;
    await page.touchscreen.tap(steer.x + steer.width / 2, steer.y + steer.height / 2);
    await expect.poll(() => mutations.length).toBeGreaterThan(0);
    await expect(page.locator("#chat-plan-readout")).toBeHidden();
  });

  for (const band of [844, 380]) test(`the usage pill leaves a worker's Stop its own tap (${band === 844 ? "keyboard closed" : "380px band"})`, async ({ page, request }) => {
    await request.post("/__e2e/reset");
    await request.post("/__e2e/chat", { data: { action: "agents", count: 2 } });
    const resetsAt = Date.now() + 3_600_000;
    const seeded = await (await request.post("/__e2e/chat", { data: { action: "seed", agent: "claude", title: "Worker above composer", items: [
      { id: "message:u1", type: "user_message", createdAt: 1, text: "Run it in the background" },
      { id: "context:report:1", type: "context_report", createdAt: 2, total: 24_000, max: 200_000, plan: { fiveHour: { utilization: 9, resetsAt }, sevenDay: { utilization: 39, resetsAt } } },
      { id: "task:b2f6", type: "background_task", createdAt: 3, taskId: "b2f6", description: "Sleep then report", taskType: "local_bash", toolUseId: "tool:bg", status: "running" },
    ] } })).json();
    const { token } = await request.get("/__e2e/terminal-token").then(response => response.json());
    await page.goto(`/?t=${encodeURIComponent(token)}`);
    await page.locator("#touch-tab-chat").tap();
    await page.locator("#chat-conversation-select").selectOption(seeded.conversation.id);
    await expect(page.locator("#chat-plan-usage-summary")).toBeVisible();
    await page.locator("#chat-compact-workers > summary").tap();
    const stop = page.locator("#chat-compact-workers [data-stop-task]").first();
    await expect(stop).toBeVisible();
    if (band === 380) { await page.locator("#chat-input").focus(); await visualHeight(page, 380); } else await blurComposer(page);
    expect(await hits(page, "#chat-compact-workers [data-stop-task]", box => [box.x + box.width / 2, box.y + box.height / 2])).toMatchObject({ owned: true });
    const mutations: string[] = [];
    page.on("request", sent => { if (sent.method() !== "GET") mutations.push(`${sent.method()} ${new URL(sent.url()).pathname}`); });
    const box = (await stop.boundingBox())!;
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await expect.poll(() => mutations.length).toBeGreaterThan(0);
    await expect(page.locator("#chat-plan-readout")).toBeHidden();
  });

  for (const band of [844, 380]) test(`the usage pill leaves the transcript's last line uncovered (${band === 844 ? "keyboard closed" : "380px band"})`, async ({ page, request }) => {
    const id = await bootComposer(page, request, { week: 39 });
    for (let index = 1; index <= 6; index++) {
      await request.post("/__e2e/chat", { data: { action: "item", conversationId: id, item: { id: `answer:${index}`, type: "assistant_message", createdAt: 10 + index, markdown: `Answer ${index}. ${"Readable conversation content. ".repeat(14)}` } } });
    }
    await expect(page.locator('[data-chat-item-id="answer:6"]')).toBeVisible();
    if (band === 380) { await page.locator("#chat-input").focus(); await visualHeight(page, 380); } else await blurComposer(page);
    await page.locator("#chat-timeline").evaluate(node => { node.scrollTop = node.scrollHeight; });
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    // The last painted line of the last answer, just above its bottom edge.
    const last = await page.locator('[data-chat-item-id="answer:6"]').evaluate(node => {
      const range = document.createRange(); range.selectNodeContents(node);
      const lines = [...range.getClientRects()].filter(rect => rect.height > 0);
      const line = lines[lines.length - 1]!;
      const hit = document.elementFromPoint(line.left + 4, line.top + line.height / 2);
      return { owned: Boolean(hit && node.contains(hit)), hit: hit ? hit.id || hit.className : null, y: line.top };
    });
    expect(last, JSON.stringify(last)).toMatchObject({ owned: true });
  });

  test("compact notices withhold hints and keep errors", async ({ page, request }, testInfo) => {
    await boot(page, request);
    await submit(page, "Start the work");
    const input = page.locator("#chat-input");
    const hint = page.locator("#chat-queue-discovery");
    await input.fill("Discover queue");
    await expect(hint).toBeVisible();
    await input.focus();
    await visualHeight(page, 380);
    await expect(page.locator("html")).toHaveAttribute("data-chat-compact", "");
    await expect(hint).toBeHidden();
    await expect(page.locator("#chat-composer-notices")).toBeHidden();
    await page.route("**/prompts", route => route.fulfill({ status: 400, json: { error: "Refused by the agent" } }));
    const refused = page.waitForResponse(response => response.url().endsWith("/prompts") && response.status() === 400);
    await page.locator("#chat-send").tap();
    await refused;
    const feedback = page.locator("#chat-composer-error, #chat-action-feedback").filter({ visible: true });
    await expect(feedback).toHaveCount(1);
    await expect(feedback).toContainText("Refused");
    expect((await feedback.boundingBox())!.y + (await feedback.boundingBox())!.height).toBeLessThanOrEqual(380);
    await expect(hint).toBeHidden();
    await captureScreenshot(page, testInfo, `composer-${engine}-compact-error`);
    await page.unroute("**/prompts");
    await blurComposer(page);
    await visualHeight(page, 844);
    await expect(page.locator("html")).not.toHaveAttribute("data-chat-compact");
    await expect(input).toHaveValue("Discover queue");
    await expect(hint).toBeVisible();
    await expect(feedback).toHaveCount(1);
  });

  test("an agent without attachments shares the composer layout", async ({ page, request }, testInfo) => {
    const measure = async (capabilities?: string[]) => {
      await bootComposer(page, request, { chips: true, capabilities });
      await visualHeight(page, 844);
      await blurComposer(page);
      const empty = await composerLayout(page);
      const gap = await composerGap(page);
      await page.locator("#chat-input").fill(LONG_DRAFT);
      const long = await composerLayout(page);
      await page.locator("#chat-input").fill("");
      return { empty, gap, long };
    };
    const withAttachments = await measure();
    expect(withAttachments.empty.attach).not.toBeNull();
    const without = await measure(["modes", "models", "commands", "questions", "permissions", "subagents", "variants", "context", "conversation-rename"]);
    await saveEvidence(testInfo, `composer-agents-${engine}.json`, JSON.stringify({ withAttachments, without }, null, 2));
    await expect(page.locator("#chat-attach")).toHaveCount(0);
    expect(without.empty.attach).toBeNull();
    expect(without.empty.strip).toBeNull();
    expect(without.empty.count).toBeNull();
    for (const key of ["minHeight", "maxHeight", "inputMax"] as const) expect(without.empty[key]).toBe(withAttachments.empty[key]);
    expect(without.empty.input.height).toBeCloseTo(withAttachments.empty.input.height, 0);
    expect(without.long.input.height).toBeCloseTo(withAttachments.long.input.height, 0);
    expect(without.gap.gap).toBeCloseTo(withAttachments.gap.gap, 0);
    // No empty slot above the input where a strip or count would be.
    expect(without.empty.input.top - without.empty.composer.top).toBeCloseTo(withAttachments.empty.input.top - withAttachments.empty.composer.top, 0);
    // The usage indicator sits in the header, above the composer, for both.
    for (const run of [withAttachments, without]) expect(run.empty.usage!.bottom).toBeLessThanOrEqual(run.empty.composer.top);
    expect(without.empty.actions.height).toBeCloseTo(withAttachments.empty.actions.height, 0);
  });
  test("a long draft refits to the new band after rotating while Chat is hidden", async ({ page, request }, testInfo) => {
    await bootComposer(page, request);
    const input = page.locator("#chat-input");
    await input.fill(LONG_DRAFT);
    await blurComposer(page);
    await expect.poll(async () => (await composerLayout(page)).input.height).toBeGreaterThan(200);
    await page.locator("#touch-tab-files").tap();
    await expect(page.locator("#chat-surface")).toBeHidden();
    await page.setViewportSize({ width: 844, height: 390 });
    await visualHeight(page, 390);
    await page.locator("#touch-tab-chat").tap();
    await expect(page.locator("#chat-surface")).toBeVisible();
    // A low screen shows one line of it until the field has focus.
    await expect.poll(async () => (await composerLayout(page)).input.height).toBe(44);
    await input.tap();
    await expect.poll(async () => {
      const layout = await composerLayout(page);
      return Math.abs(layout.input.height - Math.max(layout.minHeight, Math.round(layout.visualHeight * 0.4)));
    }).toBeLessThanOrEqual(1);
    const layout = await composerLayout(page);
    await saveEvidence(testInfo, `composer-hidden-rotate-${engine}.json`, JSON.stringify(layout, null, 2));
    expect(layout.inputMax).toBe(Math.round(layout.visualHeight * 0.4));
    expect(layout.scrollHeight).toBeGreaterThan(layout.clientHeight);
    await expect(input).toHaveValue(LONG_DRAFT);
  });

  test("under the one-line fallback a long draft cannot push the controls out of the band", async ({ page, request }, testInfo) => {
    await loaded(page, request);
    await page.locator("#chat-input").blur();
    await page.locator("[data-pending-toggle]").tap();
    await page.locator("#chat-compact-workers > summary").tap();
    await expect(page.locator("#chat-compact-workers")).toHaveAttribute("open", "");
    await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
    await page.setViewportSize({ width: 844, height: 390 });
    const input = page.locator("#chat-input");
    await input.focus();
    await visualHeight(page, 230);
    await expect(page.locator("#chat-surface")).toHaveAttribute("data-chat-input-one-line", "");
    await input.fill(Array.from({ length: 6 }, (_, index) => `Line ${index + 1}`).join("\n"));
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const layout = await composerLayout(page);
    await saveEvidence(testInfo, `composer-fallback-growth-${engine}.json`, JSON.stringify(layout, null, 2));
    expect(layout.scrollHeight).toBeGreaterThan(layout.clientHeight);
    for (const control of [layout.input, layout.send, layout.stop, layout.attach!, layout.trigger!]) expect(control.bottom, JSON.stringify(layout)).toBeLessThanOrEqual(230.5);
    await containedControls(page, 230);
    await captureScreenshot(page, testInfo, `composer-${engine}-fallback-long-draft`);
  });

  test("compact hides the device-only dismissal note", async ({ page, request }) => {
    await loaded(page, request);
    const note = page.locator("#chat-composer-notices .chat-worker-dismissal-notice");
    await blurComposer(page);
    await expect(note).toHaveText("Worker dismissals apply only on this device.");
    await expect(note).toBeVisible();
    await expect(note).not.toHaveAttribute("data-feedback");
    await page.locator("#chat-input").focus();
    await visualHeight(page, 380);
    await expect(page.locator("html")).toHaveAttribute("data-chat-compact", "");
    await expect(note).toBeHidden();
  });
  test("expanded cards and a compact image count keep Send in the keyboard band with a long draft", async ({ page, request }, testInfo) => {
    await loaded(page, request);
    await stageImages(page, 2);
    await page.locator("#chat-input").blur();
    await page.locator("[data-pending-toggle]").tap();
    await page.locator("#chat-compact-workers > summary").tap();
    await expect(page.locator("#chat-compact-workers")).toHaveAttribute("open", "");
    const input = page.locator("#chat-input");
    await input.fill(LONG_DRAFT);
    await input.focus();
    await visualHeight(page, 380);
    await expect(page.locator("html")).toHaveAttribute("data-chat-compact", "");
    await expect(page.getByRole("button", { name: "2 images", exact: true })).toBeVisible();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const layout = await composerLayout(page);
    const dock = await page.locator("#chat-work-dock").evaluate(node => ({ box: node.getBoundingClientRect().toJSON(), style: node.getAttribute("style"), cramped: node.hasAttribute("data-work-cramped"), min: getComputedStyle(node).minHeight, max: getComputedStyle(node).maxHeight, overflow: document.querySelector("#chat-surface")!.hasAttribute("data-work-overflow"), surfaceStyle: document.querySelector("#chat-surface")!.getAttribute("style") }));
    await saveEvidence(testInfo, `composer-cards-images-${engine}.json`, JSON.stringify({ layout, dock }, null, 2));
    expect(layout.composer.bottom, JSON.stringify(layout)).toBeLessThanOrEqual(380.5);
    expect(layout.scrollHeight).toBeGreaterThan(layout.clientHeight);
    await containedControls(page, 380);
    expect(await page.locator("#chat-surface").evaluate(node => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(1);
  });

  test("a notice that narrows the input in short landscape refits the draft", async ({ page, request }) => {
    await bootComposer(page, request);
    await page.setViewportSize({ width: 844, height: 390 });
    await visualHeight(page, 390);
    const input = page.locator("#chat-input");
    await input.fill("A draft that fits two lines at full width but wraps to a third line once a notice takes a column beside it in short landscape.");
    await expect.poll(async () => { const layout = await composerLayout(page); return layout.scrollHeight - layout.clientHeight; }).toBeLessThanOrEqual(1);
    const wide = (await composerLayout(page)).input.width;
    await page.route("**/prompts", route => route.fulfill({ status: 400, json: { error: "Refused by the agent" } }));
    const refused = page.waitForResponse(response => response.url().endsWith("/prompts") && response.status() === 400);
    await page.locator("#chat-send").tap();
    await refused;
    await expect(page.locator("#chat-composer-error")).toBeVisible();
    await expect.poll(async () => (await composerLayout(page)).input.width).toBeLessThan(wide - 50);
    await expect.poll(async () => { const layout = await composerLayout(page); return layout.scrollHeight - layout.clientHeight; }).toBeLessThanOrEqual(1);
  });

  test("a full usage readout stays inside the surface in short landscape", async ({ page, request }, testInfo) => {
    await bootComposer(page, request, { fullPlan: true });
    await page.setViewportSize({ width: 844, height: 390 });
    await visualHeight(page, 390);
    await stageImages(page, 2);
    await page.locator("#chat-input").fill(LONG_DRAFT);
    await blurComposer(page);
    await page.locator("#chat-plan-usage-summary").tap();
    const readout = page.locator("#chat-plan-readout");
    await expect(readout).toBeVisible();
    const geometry = await readout.evaluate(node => {
      const box = node.getBoundingClientRect();
      const surface = document.querySelector("#chat-surface")!.getBoundingClientRect();
      const head = node.querySelector("#chat-plan-readout-head")!.getBoundingClientRect();
      const hit = document.elementFromPoint(head.x + 4, head.y + head.height / 2);
      return { top: box.top, bottom: box.bottom, surfaceTop: surface.top, scroll: node.scrollHeight - node.clientHeight, headHit: Boolean(hit && node.querySelector("#chat-plan-readout-head")!.contains(hit)) };
    });
    await saveEvidence(testInfo, `composer-readout-${engine}.json`, JSON.stringify(geometry, null, 2));
    expect(geometry.top, JSON.stringify(geometry)).toBeGreaterThanOrEqual(geometry.surfaceTop - 0.5);
    expect(geometry.headHit, JSON.stringify(geometry)).toBe(true);
    expect(geometry.scroll).toBeGreaterThan(0);
    await captureScreenshot(page, testInfo, `composer-${engine}-readout-landscape`);
  });
  test("many staged images with long names stay one bounded row in short landscape at 200% text", async ({ page, request }, testInfo) => {
    await bootComposer(page, request);
    await page.setViewportSize({ width: 844, height: 390 });
    await visualHeight(page, 390);
    await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
    await stageImages(page, 4, index => `screenshot-of-the-long-running-build-failure-number-${index}-with-a-very-long-name.png`);
    await blurComposer(page);
    await expect(page.locator("html")).toHaveAttribute("data-chat-wide-short", "");
    await expect(page.locator("html")).not.toHaveAttribute("data-chat-compact");
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await turnRuns(page, request);
    const layout = await composerLayout(page);
    const strip = await page.locator("#chat-attachments").evaluate(node => ({ height: node.getBoundingClientRect().height, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth, overflowX: getComputedStyle(node).overflowX }));
    const surfaceBottom = await page.locator("#chat-surface").evaluate(node => node.getBoundingClientRect().bottom);
    await saveEvidence(testInfo, `composer-strip-landscape-${engine}.json`, JSON.stringify({ layout, strip, surfaceBottom }, null, 2));
    await captureScreenshot(page, testInfo, `composer-${engine}-strip-landscape-200`);
    for (const control of [layout.input, layout.send, layout.stop]) expect(control.bottom, JSON.stringify({ layout, strip, surfaceBottom })).toBeLessThanOrEqual(surfaceBottom + 0.5);
    expect(layout.strip!.bottom).toBeLessThanOrEqual(layout.input.top + 0.5);
    // One row that scrolls sideways, every remove control still reachable.
    expect(strip.scrollWidth).toBeGreaterThan(strip.clientWidth);
    const remove = page.getByRole("button", { name: /^Remove screenshot-of-the-long-running-build-failure-number-4/ });
    await remove.scrollIntoViewIfNeeded();
    expect(await remove.evaluate(node => { const box = node.getBoundingClientRect(); return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)); })).toBe(true);
  });
  test("a login notice that appears in the keyboard band re-caps a long draft", async ({ page, request }, testInfo) => {
    await bootComposer(page, request);
    // Staged images leave the input's row less room, so a new chrome row has
    // to come out of the input's cap.
    await stageImages(page, 2);
    const input = page.locator("#chat-input");
    await input.fill(LONG_DRAFT);
    await turnRuns(page, request);
    await input.focus();
    await visualHeight(page, 380);
    await expect(page.locator("html")).toHaveAttribute("data-chat-compact", "");
    await expect.poll(async () => (await composerLayout(page)).send.bottom).toBeLessThanOrEqual(380.5);
    const before = (await composerLayout(page)).inputMax;
    // A live login-status change: the notice shows above the composer
    // without resizing the composer, the dock or the surface.
    expect((await request.post("/__e2e/chat", { data: { action: "login", login: "missing" } })).ok()).toBe(true);
    const notice = page.locator("#chat-login-notice");
    await expect(notice).toBeVisible();
    await expect.poll(async () => (await composerLayout(page)).send.bottom).toBeLessThanOrEqual(380.5);
    const layout = await composerLayout(page);
    await saveEvidence(testInfo, `composer-login-notice-${engine}.json`, JSON.stringify({ layout, notice: await notice.boundingBox() }, null, 2));
    // Half the band usually binds here already; the cap never grows.
    expect(layout.inputMax).toBeLessThanOrEqual(before);
    await containedControls(page, 380);
    await expect(input).toHaveValue(LONG_DRAFT);
  });
});

for (const engine of ["chromium", "webkit"] as const) test.describe(`touch composer with a scrollbar gutter ${engine}`, () => {
  // A touch layout on a device with classic (non-overlay) scrollbars: the
  // textarea's wrapping room is its width less the scrollbar gutter.
  test.use({ page: async ({ launchBrowser, baseURL }, use) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, viewport: { width: 390, height: 844 }, hasTouch: true, reducedMotion: "reduce" });
    await page.addInitScript(() => localStorage.setItem("uatu:presentation:v1:%2F:uatu:ui-mode", "touch"));
    await fakeViewport(page);
    await use(page);
    await browser.close();
  } });

  test("the caret line is measured at the wrapping width the gutter leaves", async ({ page, request }) => {
    await request.post("/__e2e/reset");
    const { token } = await request.get("/__e2e/terminal-token").then(response => response.json());
    await page.goto(`/?t=${encodeURIComponent(token)}`);
    await page.locator("#touch-tab-chat").click();
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    await expect(page.locator("#chat-conversation-select")).not.toHaveValue("");
    await page.addStyleTag({ content: "#chat-input { scrollbar-gutter: stable; }" });
    const input = page.locator("#chat-input");
    await input.fill("a wrapping word ".repeat(160).trim());
    await input.focus();
    await input.evaluate((element: HTMLTextAreaElement) => { element.setSelectionRange(element.value.length, element.value.length); element.scrollTop = element.scrollHeight; });
    await visualHeight(page, 380);
    await expect(page.locator("html")).toHaveAttribute("data-chat-keyboard", "");
    await expect.poll(async () => { const caret = await caretVisibility(page); return caret.caretTop >= caret.boxTop - 0.5 && caret.caretBottom <= caret.boxBottom + 0.5; }).toBe(true);
  });
});

for (const engine of ["chromium", "webkit"] as const) test.describe(`touch to desktop composer ${engine}`, () => {
  test.use({ page: async ({ launchBrowser, baseURL }, use) => {
    const browser = await launchBrowser(engine);
    // A touch-capable laptop: the layout toggle is offered where touch is.
    const page = await browser.newPage({ baseURL, viewport: { width: 1280, height: 900 }, hasTouch: true, reducedMotion: "reduce" });
    await page.addInitScript(() => {
      localStorage.setItem("uatu:presentation:v1:%2F:uatu:ui-mode", "touch");
      localStorage.setItem("uatu:presentation:v1:%2F:uatu:chat-panel", JSON.stringify({ open: true, fraction: 0.6 }));
    });
    await use(page);
    await browser.close();
  } });

  test("switching to desktop refits a long touch draft to the 192px desktop cap", async ({ page, request }) => {
    await request.post("/__e2e/reset");
    const { token } = await request.get("/__e2e/terminal-token").then(response => response.json());
    await page.goto(`/?t=${encodeURIComponent(token)}`);
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
    await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
    await page.locator("#touch-tab-chat").click();
    await page.getByRole("button", { name: "New conversation", exact: true }).click();
    await expect(page.locator("#chat-conversation-select")).not.toHaveValue("");
    const input = page.locator("#chat-input");
    await input.fill(LONG_DRAFT);
    await expect.poll(() => input.evaluate(node => node.getBoundingClientRect().height)).toBeGreaterThan(192);
    await input.blur();
    await page.locator("#touch-tab-files").click();
    await page.getByRole("button", { name: "Switch to desktop layout", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    await expect(input).toBeVisible();
    await expect.poll(() => input.evaluate(node => node.getBoundingClientRect().height)).toBeCloseTo(192, 0);
    await expect(input).toHaveValue(LONG_DRAFT);
  });
});
