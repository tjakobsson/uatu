// Following a reply: a reader at the end stays there while a reply streams,
// through everything a send does to the layout, and "Latest" says when the
// transcript is not at its end.

import type { APIRequestContext, Page } from "@playwright/test";

import { openChatPanel } from "./chat-helpers";
import { emulateDuoDevice } from "./duo-device";
import { captureScreenshot } from "./evidence";
import { expect, test } from "./fixtures";
import { DUO } from "./foldable-helpers";

const control = async (request: APIRequestContext, data: Record<string, unknown>) => {
  const response = await request.post("/__e2e/chat", { data });
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
};
const paragraph = "The gateway reads its configuration first, and says what is missing before it takes a request. ";
const history = (count: number) => Array.from({ length: count }, (_, index) => [
  { id: `message:u${index}`, type: "user_message", createdAt: 2 * index + 1, text: `Question ${index}` },
  { id: `part:a${index}`, type: "assistant_message", createdAt: 2 * index + 2, completedAt: 2 * index + 2, markdown: paragraph.repeat(4) },
]).flat();

async function boot(page: Page, request: APIRequestContext, items: unknown[]): Promise<string> {
  await request.post("/__e2e/reset");
  const seeded = await control(request, { action: "seed", title: "Following", items }) as { conversation: { id: string } };
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  // A sent message eases into place, and that is where following was lost.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto(`/?t=${encodeURIComponent(token)}`);
  if (await page.locator("html").getAttribute("data-ui-mode") === "touch") await page.locator("#touch-tab-chat").tap();
  else await openChatPanel(page);
  await expect(page.locator("#chat-conversation-select")).toHaveValue(seeded.conversation.id);
  await expect(page.locator("#chat-items article").first()).toBeAttached();
  return seeded.conversation.id;
}

const fromEnd = (page: Page) => page.locator("#chat-timeline").evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop);

async function followsAReply(page: Page, request: APIRequestContext): Promise<void> {
  const touch = await page.locator("html").getAttribute("data-ui-mode") === "touch";
  const conversationId = await page.locator("#chat-conversation-select").inputValue();
  const press = (selector: string) => touch ? page.locator(selector).tap() : page.locator(selector).click();
  await expect.poll(() => fromEnd(page)).toBeLessThanOrEqual(2);
  for (let turn = 0; turn < 2; turn++) {
    await press("#chat-input");
    await page.keyboard.type(`Explain part ${turn} at length`);
    await press("#chat-send");
    await expect(page.locator("#chat-items")).toContainText(`Explain part ${turn} at length`);
    const id = `part:reply${turn}`, started = 100 + turn * 10;
    await control(request, { action: "item", conversationId, item: { id, type: "assistant_message", createdAt: started, markdown: "It starts. " } });
    for (let delta = 0; delta < 24; delta++) await control(request, { action: "delta", conversationId, itemId: id, delta: delta % 4 === 3 ? "\n\n" : paragraph });
    const reply = page.locator(`[data-chat-item-id="${id}"]`);
    await expect.poll(() => reply.evaluate(element => element.textContent!.length)).toBeGreaterThan(1600);
    // A reply that ended up below the view would leave the whole of it here.
    await expect.poll(() => fromEnd(page)).toBeLessThanOrEqual(2);
    await expect(page.locator("#chat-latest")).toBeHidden();
    await control(request, { action: "status", conversationId, status: "idle" });
    await expect(page.locator("#chat-stop")).toBeDisabled();
    await expect.poll(() => fromEnd(page)).toBeLessThanOrEqual(2);
  }
}

test("a sent message is followed by its whole reply on a desktop", async ({ page, request }) => {
  await boot(page, request, history(6));
  await followsAReply(page, request);
});

test("Latest shows whenever the transcript is not at its end, covers no text, and is stronger for unseen content", async ({ page, request }, testInfo) => {
  const conversationId = await boot(page, request, history(8));
  const latest = page.locator("#chat-latest"), timeline = page.locator("#chat-timeline");
  await expect(latest).toBeHidden();
  await timeline.hover();
  await page.mouse.wheel(0, -500);
  await expect(latest).toBeVisible();
  // Its strip comes up without moving what is read, and a wheel turned on it
  // scrolls on: it may come up under the pointer.
  const reply = () => page.locator('[data-chat-item-id="part:a0"]').evaluate(element => element.getBoundingClientRect().top);
  const strip = (await latest.boundingBox())!, left = (await timeline.boundingBox())!.x + 40;
  await page.waitForTimeout(300);
  const placed = await reply();
  await page.mouse.move(left, strip.y + strip.height / 2);
  await page.mouse.wheel(0, -60);
  await expect.poll(async () => Math.round(await reply() - placed)).toBe(60);
  await expect(latest).not.toHaveAttribute("data-unseen");
  await captureScreenshot(page, testInfo, "chat-latest");
  // A strip of its own, as wide as the transcript: no text shows or takes a
  // press beside the button, and the transcript goes on above it.
  const around = await latest.evaluate(button => {
    const box = button.getBoundingClientRect(), area = button.parentElement!.getBoundingClientRect();
    const y = box.top + box.height / 2;
    return {
      beside: document.elementFromPoint(area.left + 40, y)!.closest("#chat-timeline") !== null,
      above: document.elementFromPoint(area.left + 40, box.top - 12)!.closest("#chat-timeline") !== null,
      painted: getComputedStyle(button).backgroundColor,
      slim: parseFloat(getComputedStyle(button.parentElement!, "::after").height) <= 40,
      middle: Math.abs(box.left + box.right - area.left - area.right) < 4 && area.bottom - box.bottom < 16,
    };
  });
  expect(around).toEqual({ beside: false, above: true, painted: expect.stringMatching(/^rgb\(/), slim: true, middle: true });
  const rest = await latest.evaluate(element => getComputedStyle(element).backgroundColor);

  // The reading position comes back with a reload, and so does the way on.
  const reading = await fromEnd(page);
  await page.reload();
  await expect.poll(async () => Math.abs(await fromEnd(page) - reading)).toBeLessThan(60);
  await expect(latest).toBeVisible();

  await control(request, { action: "item", conversationId, item: { id: "part:late", type: "assistant_message", createdAt: 90, markdown: "Arrived below." } });
  await expect(latest).toHaveAttribute("data-unseen", "");
  await expect(latest).toHaveAccessibleName("Jump to latest messages: there is something new");
  // While the reply runs it says that instead, with a dot, and stays where it is.
  const place = (await latest.boundingBox())!;
  await control(request, { action: "status", conversationId, status: "running" });
  await expect(latest).toHaveAccessibleName("Jump to latest messages: the reply is still being written");
  expect(await latest.evaluate(element => getComputedStyle(element, "::before").width)).not.toBe("auto");
  const running = (await latest.boundingBox())!;
  expect(Math.abs(running.x + running.width / 2 - place.x - place.width / 2)).toBeLessThan(1);
  expect(running.y).toBe(place.y);
  await control(request, { action: "status", conversationId, status: "idle" });
  await expect(latest).toHaveAccessibleName("Jump to latest messages: there is something new");
  expect(await latest.evaluate(element => getComputedStyle(element).backgroundColor)).not.toBe(rest);
  await latest.click();
  await expect.poll(() => fromEnd(page)).toBeLessThanOrEqual(2);
  await expect(latest).toBeHidden();
});

test("the prompt rail's width is there from the first message, and its label waits for the pointer to move", async ({ page, request }) => {
  await boot(page, request, history(1));
  const width = () => page.locator('[data-chat-item-id="part:a0"]').evaluate(element => element.getBoundingClientRect().width);
  const before = await width();
  const conversationId = await page.locator("#chat-conversation-select").inputValue();
  for (const item of history(5).slice(2)) await control(request, { action: "item", conversationId, item });
  const dots = page.locator("#chat-prompt-rail button");
  await expect(dots).toHaveCount(5);
  expect(await width()).toBe(before);

  // Opened under a resting pointer: the dot below it says nothing yet.
  const dot = (await dots.nth(2).boundingBox())!;
  const middle = { x: dot.x + dot.width / 2, y: dot.y + dot.height / 2 };
  await page.locator("#chat-collapse").click();
  const strip = (await page.locator("#chat-expand").boundingBox())!;
  expect(middle.x).toBeGreaterThan(strip.x);
  await page.mouse.move(middle.x, middle.y);
  await page.mouse.down();
  await page.mouse.up();
  await expect(dots.nth(2)).toBeVisible();
  const label = page.locator(".chat-prompt-rail-label");
  await page.waitForTimeout(300);
  await expect(label).toBeHidden();
  await page.mouse.move(middle.x + 1, middle.y + 1);
  await expect(label).toBeVisible();
});

test.describe("touch", () => {
  test.use({ hasTouch: true, isMobile: true });

  test("a tapped dot is named after the finger has left it", async ({ page, request }) => {
    await page.setViewportSize(DUO.folded.viewport);
    await emulateDuoDevice(page);
    await boot(page, request, history(5));
    const dot = page.locator("#chat-prompt-rail button").nth(1);
    const box = (await dot.boundingBox())!;
    // 36 points on the glass.
    expect(Math.min(box.width, box.height) * DUO.folded.rest).toBeGreaterThanOrEqual(35.9);
    await page.touchscreen.tap(box.x + 3, box.y + box.height / 2);
    const label = page.locator(".chat-prompt-rail-label");
    await expect(label).toHaveText(/^Jump to your message/);
    await expect(label).toBeVisible();
    await page.touchscreen.tap(100, 300);
    await expect(label).toBeHidden();
  });

  const displays = { ...DUO, phone: { viewport: { width: 390, height: 844 } }, "phone on its side": { viewport: { width: 844, height: 390 } } };
  for (const [name, display] of Object.entries(displays)) {
    test(`a sent message is followed by its whole reply: ${name}`, async ({ page, request }) => {
      await page.setViewportSize(display.viewport);
      if (name in DUO) await emulateDuoDevice(page);
      await boot(page, request, history(6));
      await followsAReply(page, request);
    });
  }
});
