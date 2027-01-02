import type { APIRequestContext, Locator, Page } from "@playwright/test";

import { openChatPanel } from "./chat-helpers";
import { captureScreenshot } from "./evidence";
import { expect, test } from "./fixtures";

const at = (index: number) => Date.UTC(2026, 8, 20, 10, index);
const exchanges = (count: number) => Array.from({ length: count }, (_, index) => [
  { id: `message:u${index}`, type: "user_message", createdAt: at(index), text: `Question ${index}` },
  { id: `part:a${index}`, type: "assistant_message", createdAt: at(index), completedAt: at(index), markdown: `Answer ${index}. ${"More of the answer. ".repeat(30)}` },
]).flat();
const worker = { id: "bg:1", type: "background_task", taskId: "1", taskType: "agent", status: "running", description: "Check contrast in dark mode", createdAt: at(40) };

async function control(request: APIRequestContext, data: Record<string, unknown>) {
  const response = await request.post("/__e2e/chat", { data });
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

async function boot(page: Page, request: APIRequestContext, items: unknown[], title = "Validate the gateway configuration", agent?: string): Promise<string> {
  await request.post("/__e2e/reset");
  if (agent) await control(request, { action: "agents", count: 2 });
  const { conversation } = await control(request, { action: "seed", title, items, ...(agent ? { agent } : {}) }) as { conversation: { id: string } };
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await page.goto(`/?t=${encodeURIComponent(token)}`);
  if (await page.locator("html").getAttribute("data-ui-mode") === "touch") await page.locator("#touch-tab-chat").click();
  else await openChatPanel(page);
  await expect(page.locator("#chat-conversation-select")).toHaveValue(conversation.id);
  if (items.length) await expect(page.locator("#chat-items article").first()).toBeAttached();
  return conversation.id;
}

/** A running turn, a worker and a held message. */
async function busy(page: Page, request: APIRequestContext): Promise<string> {
  const conversationId = await boot(page, request, [...exchanges(4), worker], "Busy", "claude");
  await page.locator("#chat-input").fill("Start");
  await page.keyboard.press("Enter");
  await expect(page.locator("#chat-stop")).toBeVisible();
  await page.locator("#chat-input").fill("And then the release notes");
  await page.keyboard.press("Alt+Enter");
  await expect(page.locator(".chat-queued-message")).toHaveCount(1);
  return conversationId;
}

const box = async (locator: Locator) => (await locator.boundingBox())!;
const heightOf = async (page: Page, selector: string) => (await box(page.locator(selector))).height;

// 420px is chatUsefulHeight() at the usual text size (src/chat/surface.ts).
for (const size of [{ width: 800, height: 420 }, { width: 1024, height: 420 }]) {
  test(`at its smallest useful height Chat keeps 180px of transcript beside running work: ${size.width}`, async ({ page, request }, testInfo) => {
    await page.setViewportSize({ width: size.width, height: 900 });
    await busy(page, request);
    const workers = page.locator("#chat-compact-workers");
    const pending = page.locator("[data-pending-toggle]");
    await expect(workers).toHaveAttribute("open");
    await expect(pending).toHaveAttribute("aria-expanded", "true");

    await page.setViewportSize(size);
    await expect(workers).not.toHaveAttribute("open");
    await expect(pending).toHaveAttribute("aria-expanded", "false");
    await expect.poll(() => heightOf(page, ".chat-transcript-area")).toBeGreaterThanOrEqual(180);
    for (const id of ["#chat-stop", "#chat-send", "#chat-input"]) {
      const { y, height } = await box(page.locator(id));
      expect(y + height).toBeLessThanOrEqual(size.height);
    }
    await captureScreenshot(page, testInfo, `chat-short-${size.width}`);

    // What the reader opens stays open, and leaves with the room.
    await workers.locator("summary").click();
    await expect(workers).toHaveAttribute("open");
    await control(request, { action: "item", conversationId: await page.locator("#chat-conversation-select").inputValue(), item: { ...worker, progress: "Reading" } });
    await expect(workers).toHaveAttribute("open");
    await page.setViewportSize({ width: size.width, height: 900 });
    await expect(workers).toHaveAttribute("open");
    await expect(pending).toHaveAttribute("aria-expanded", "true");
  });
}

test("a queued message's actions keep to one row in a narrow panel", async ({ page, request }) => {
  await page.setViewportSize({ width: 800, height: 900 });
  await busy(page, request);
  const actions = page.locator(".chat-queued-message .chat-queued-action:visible");
  const tops = await actions.evaluateAll(all => all.map(button => Math.round(button.getBoundingClientRect().top)));
  expect(tops.length).toBeGreaterThan(1);
  expect(new Set(tops).size).toBe(1);
});

test("in a short panel wide enough the field and the actions share a row until the draft needs more", async ({ page, request }) => {
  await page.setViewportSize({ width: 1700, height: 520 });
  await boot(page, request, exchanges(4));
  const input = page.locator("#chat-input");
  const send = page.locator("#chat-send");
  const middle = async (locator: Locator) => { const { y, height } = await box(locator); return y + height / 2; };
  await expect.poll(async () => Math.abs(await middle(input) - await middle(send))).toBeLessThanOrEqual(2);
  expect(await heightOf(page, "#chat-composer")).toBeLessThanOrEqual(56);
  const sendAt = await box(send);

  await input.click();
  await page.keyboard.type("A question that goes on for longer than the short field beside the buttons has room for");
  await expect.poll(async () => { const field = await box(input); return field.y + field.height <= (await box(send)).y; }).toBe(true);
  // Send stays where it is, and the rows do not come and go while typing.
  expect((await box(send)).x).toBeCloseTo(sendAt.x, 0);
  for (let index = 0; index < 75; index++) await page.keyboard.press("Backspace");
  expect((await box(input)).y).toBeLessThan((await box(send)).y - 10);
  await input.fill("");
  await expect.poll(async () => Math.abs(await middle(input) - await middle(send))).toBeLessThanOrEqual(2);
});

test("a short panel shares one row only where the field keeps a usable width", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 520 });
  await boot(page, request, exchanges(2));
  let oneRow = 0;
  for (const fraction of [0.3, 0.36, 0.42, 0.5, 0.6]) {
    await page.evaluate(value => document.documentElement.style.setProperty("--chat-fraction", String(value)), fraction);
    const field = await box(page.locator("#chat-input")), send = await box(page.locator("#chat-send"));
    expect(field.width, String(fraction)).toBeGreaterThanOrEqual(238);
    if (send.y < field.y + field.height) oneRow += 1;
  }
  expect(oneRow).toBeGreaterThan(0);
  expect(oneRow).toBeLessThan(5);
});

test("where Chat covers Preview, Back from a file opened in Chat returns to the conversation and its place", async ({ page, request }) => {
  await page.setViewportSize({ width: 720, height: 700 });
  const items = exchanges(12);
  Object.assign(items[9]!, { markdown: "It is described in `guides/setup.md`." });
  await boot(page, request, items);
  const html = page.locator("html"), timeline = page.locator("#chat-timeline");
  await expect(html).toHaveAttribute("data-chat-overlay", "");
  const file = page.locator("#chat-items").getByRole("button", { name: /guides\/setup\.md/ });
  await file.evaluate(element => element.scrollIntoView({ block: "center" }));
  await page.waitForTimeout(400);
  const place = async () => Math.round((await box(file)).y);
  const before = await place();
  await file.click();
  await expect(html).toHaveAttribute("data-chat-panel", "collapsed");
  await expect(page.locator("#preview-path")).toHaveText("guides/setup.md");
  await page.goBack();
  await expect(html).toHaveAttribute("data-chat-overlay", "");
  await expect(page.locator("#chat-surface")).toBeFocused();
  await expect.poll(async () => Math.abs(await place() - before)).toBeLessThanOrEqual(2);
  await expect(timeline).toBeVisible();
  await page.goForward();
  await expect(html).toHaveAttribute("data-chat-panel", "collapsed");
  await expect(page.locator("#preview-path")).toHaveText("guides/setup.md");
});

test("the find bar has room of its own, and a match is clear of the day, the bar and Latest", async ({ page, request }, testInfo) => {
  await page.setViewportSize({ width: 1024, height: 520 });
  await boot(page, request, exchanges(12));
  await page.locator("#chat-items").getByText("Question 11").click();
  await page.keyboard.press("ControlOrMeta+f");
  const query = page.locator("#chat-find-slot .find-query");
  await expect(query).toBeVisible();
  await query.fill("Question");
  const transcript = page.locator(".chat-transcript-area");
  const bar = page.locator("#chat-find-slot .find-bar-inner");
  /** Whether anything lies over the current match, or cuts it off. */
  const shown = () => page.evaluate(() => {
    const range = [...(CSS as unknown as { highlights: Map<string, Set<Range>> }).highlights.entries()].find(([name]) => /current/.test(name))?.[1];
    const match = range && [...range][0]?.getBoundingClientRect();
    if (!match) return "no match";
    const timeline = document.querySelector("#chat-timeline")!;
    const day = document.querySelector(".chat-day-separator")?.getBoundingClientRect();
    if (day && match.top < day.bottom && match.bottom > day.top) return "under the day";
    const hit = [match.top + 1, match.bottom - 1].map(y => document.elementFromPoint(match.left + match.width / 2, y));
    return hit.every(element => element && timeline.contains(element)) ? "clear" : hit.map(element => element?.className).join();
  });
  for (let index = 0; index < 13; index++) {
    await expect.poll(shown, `match ${index}`).toBe("clear");
    await page.keyboard.press("Enter");
  }
  const strip = await box(bar);
  expect(strip.y + strip.height).toBeLessThanOrEqual((await box(transcript)).y + 1);
  await captureScreenshot(page, testInfo, "chat-find-strip");
  await page.keyboard.press("Escape");
  await expect(bar).toBeHidden();
  const header = await box(page.locator(".chat-header"));
  await expect.poll(async () => (await box(transcript)).y).toBeCloseTo(header.y + header.height, 0);
});

test("a dozen prompt dots in a short transcript keep their size, scroll, and are one Tab stop", async ({ page, request }) => {
  await page.setViewportSize({ width: 1024, height: 420 });
  await boot(page, request, exchanges(12));
  const rail = page.locator("#chat-prompt-rail");
  const dots = rail.locator(".chat-prompt-dot");
  await expect(dots).toHaveCount(12);
  const visible = () => rail.evaluate(element => {
    const own = element.getBoundingClientRect();
    const area = document.querySelector(".chat-transcript-area")!.getBoundingClientRect();
    return [...element.querySelectorAll<HTMLElement>(".chat-prompt-dot")].map(dot => ({ dot, rect: dot.getBoundingClientRect() }))
      .filter(({ rect }) => rect.top >= own.top - 1 && rect.bottom <= own.bottom + 1)
      .map(({ dot, rect }) => ({
        height: rect.height, name: dot.getAttribute("aria-label"), active: dot.classList.contains("is-active"),
        inside: rect.top >= area.top && rect.bottom <= area.bottom,
        hit: dot.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)),
      }));
  });
  await expect.poll(async () => (await visible()).some(dot => dot.active)).toBe(true);
  const shown = await visible();
  expect(shown.length).toBeGreaterThan(2);
  expect(shown.length).toBeLessThan(12);
  for (const dot of shown) expect(dot).toMatchObject({ height: 24, inside: true, hit: true });

  await expect(rail.locator('[tabindex="0"]')).toHaveCount(1);
  await rail.locator('[tabindex="0"]').focus();
  await page.keyboard.press("Home");
  await expect(dots.first()).toBeFocused();
  await expect(page.locator("#chat-prompt-rail-label")).toContainText("Question 0");
  expect((await visible())[0]!.name).toBe("Jump to: Question 0");
  await page.keyboard.press("ArrowDown");
  await expect(dots.nth(1)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("#chat-items").getByText("Question 1", { exact: true })).toBeInViewport();
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => !!document.activeElement?.closest("#chat-prompt-rail"))).toBe(false);
});

test("the keyboard passes the transcript in both directions", async ({ page, request }) => {
  await boot(page, request, exchanges(8));
  await page.locator("#chat-input").focus();
  await page.keyboard.press("Shift+Tab");
  const back = page.getByRole("button", { name: "Back to the conversation selector" });
  await expect(back).toBeFocused();
  expect((await box(back)).height).toBeGreaterThan(24);
  await page.keyboard.press("Enter");
  await expect(page.locator("#chat-conversation-select")).toBeFocused();

  const forward = page.getByRole("button", { name: "Skip to the message field" });
  for (let index = 0; index < 8 && !await forward.evaluate(element => element === document.activeElement); index++) await page.keyboard.press("Tab");
  await expect(forward).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("#chat-input")).toBeFocused();
});

const TITLE = "Validate the gateway configuration before start";
for (const [name, width, height, font] of [["1440px", 1440, 900, 16], ["800px", 800, 700, 16], ["800px at 200% text", 800, 700, 32]] as const) {
  test(`the conversation's title has the panel's width: ${name}`, async ({ page, request }, testInfo) => {
    await page.setViewportSize({ width, height });
    await boot(page, request, exchanges(2), TITLE);
    await page.evaluate(size => { document.documentElement.style.fontSize = `${size}px`; }, font);
    const header = await box(page.locator(".chat-header"));
    const select = await box(page.locator("#chat-conversation-select"));
    expect(select.width).toBeGreaterThan(header.width - 5 * font);
    for (const id of ["#chat-rename-conversation", "#chat-new-conversation", "#chat-collapse"]) {
      const button = await box(page.locator(id));
      expect(button.y + button.height).toBeLessThanOrEqual(select.y + 1);
      expect(button.x + button.width).toBeLessThanOrEqual(header.x + header.width);
    }
    await captureScreenshot(page, testInfo, `chat-title-${width}-${font}`);
  });
}

test("a subagent's transcript covers all of the parent's", async ({ page, request }) => {
  await boot(page, request, exchanges(2));
  await page.locator("#chat-drilldown").evaluate(element => { (element as HTMLElement).hidden = false; });
  expect((await box(page.locator("#chat-drilldown"))).y).toBeCloseTo((await box(page.locator(".chat-transcript-area"))).y, 0);
});

test.describe("touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("what waits stands on the workspace's line, and the title has the row", async ({ page, request }) => {
    await request.post("/__e2e/reset");
    const shown = await boot(page, request, exchanges(1), TITLE);
    await control(request, { action: "seed", title: "Release cadence", items: [{ id: "permission:p", type: "permission", requestId: "p", createdAt: at(1), status: "pending", action: "bash", resources: ["git push"] }] });
    const waiting = page.locator("#chat-conversation-waiting");
    await expect(waiting).toHaveText(/1\s*waiting/);
    await expect(page.locator("#chat-conversation-select")).toHaveValue(shown);
    const select = await box(page.locator("#chat-conversation-select"));
    expect(select.width).toBeGreaterThan(250);
    expect((await box(waiting)).y).toBeLessThan(select.y);
    // Its target is a finger's, and stops short of the picker.
    const reach = await waiting.evaluate(element => {
      const { left, width } = element.getBoundingClientRect();
      let count = 0;
      for (let y = 0; y < 80; y++) if (element.contains(document.elementFromPoint(left + width / 2, y))) count++;
      return count;
    });
    expect(reach).toBeGreaterThanOrEqual(36);
    await waiting.tap();
    await expect(page.locator('[data-chat-item-id="permission:p"]')).toBeInViewport();
  });

  test("file names on neighbouring list lines each have 28px of their own", async ({ page, request }) => {
    await boot(page, request, [{ id: "message:u", type: "user_message", createdAt: at(0), text: "Which files?" },
      { id: "part:a", type: "assistant_message", createdAt: at(0), completedAt: at(0), markdown: "These:\n\n- `README.md`\n- `diagram.md`\n- `guides/setup.md`\n" }]);
    const names = page.locator("#chat-items .chat-inline-file-ref");
    await expect(names).not.toHaveCount(0);
    const reach = await names.evaluateAll(all => all.map(name => {
      const { left, width, top } = name.getBoundingClientRect();
      let count = 0;
      for (let y = top - 30; y < top + 60; y++) if (name.contains(document.elementFromPoint(left + width / 2, y))) count++;
      return count;
    }));
    for (const height of reach) expect(height).toBeGreaterThanOrEqual(28);
  });
});

for (const colorScheme of ["light", "dark"] as const) test(`the model list says that it goes on: ${colorScheme}`, async ({ page, request }, testInfo) => {
  await page.emulateMedia({ colorScheme });
  await page.setViewportSize({ width: 1100, height: 420 });
  await boot(page, request, []);
  const trigger = page.locator("#chat-configuration-trigger");
  await expect(trigger).toHaveAttribute("data-auto-model", "");
  expect(await trigger.locator(".chat-configuration-summary").evaluate(element => [getComputedStyle(element, "::before").content, element.textContent])).toEqual(['"Model: "', "Auto"]);
  await trigger.click();
  const list = page.locator("#chat-configuration-models");
  await expect(list).toHaveAttribute("data-overflow-below", "");
  await expect(list).toHaveCSS("mask-image", /linear-gradient/);
  await captureScreenshot(page, testInfo, `chat-model-list-${colorScheme}`);
  await list.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect(list).not.toHaveAttribute("data-overflow-below");
});
