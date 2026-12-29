import type { APIRequestContext, Page } from "@playwright/test";

import { openChatPanel } from "./chat-helpers";
import { expect, test } from "./fixtures";
import { captureScreenshot } from "./evidence";

async function control(request: APIRequestContext, body: Record<string, unknown>): Promise<any> {
  const response = await request.post("/__e2e/chat", { data: body });
  expect(response.ok()).toBe(true);
  return response.json();
}

async function running(page: Page, request: APIRequestContext, capabilities?: string[]): Promise<string> {
  await request.post("/__e2e/reset");
  if (capabilities) await control(request, { action: "declareOnly", capabilities });
  const id = (await control(request, { action: "seed", title: "Stop", items: [
    { id: "message:u", type: "user_message", createdAt: 1, text: "Run the suite" },
    { id: "tool:t", type: "tool", name: "bash", status: "running", createdAt: 2, input: JSON.stringify({ command: "bun test" }) },
    { id: "part:a", type: "assistant_message", createdAt: 3, markdown: "I have started" },
  ] })).conversation.id as string;
  await control(request, { action: "status", conversationId: id, status: "running" });
  const token = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await page.goto(`/?t=${encodeURIComponent(token.token)}`);
  if (await page.locator("html").getAttribute("data-ui-mode") === "touch") await page.locator("#touch-tab-chat").tap();
  else await openChatPanel(page);
  await expect(page.locator("#chat-stop")).toBeEnabled();
  return id;
}

test("a stopped reply keeps its marker, its tool reads stopped, and the composer does not show success", async ({ page, request }, testInfo) => {
  const id = await running(page, request);
  const stop = page.locator("#chat-stop");
  await stop.focus();
  await page.keyboard.press("Enter");
  // The Stop that goes would drop focus: the message field takes it.
  await expect(page.locator("#chat-input")).toBeFocused();
  const marker = page.locator("#chat-items .chat-turn-status");
  await expect(marker).toHaveText("Stopped");
  await expect(page.locator("#chat-composer-status")).toHaveAttribute("data-state", "stopped");
  await expect(page.locator("#chat-composer-status")).toBeHidden();
  const tool = page.locator('[data-chat-item-id="tool:t"]');
  await expect(tool.locator(".chat-activity-status")).toHaveText("stopped");
  await captureScreenshot(page, testInfo, "chat-stopped-reply");

  // The next turn leaves the marker where the stopped reply ended.
  await page.keyboard.type("Carry on");
  await page.keyboard.press("Enter");
  await expect(page.locator("#chat-items")).toContainText("Carry on");
  await expect(marker).toHaveCount(1);
  const order = await page.locator("#chat-items").evaluate(element => element.textContent ?? "");
  expect(order.indexOf("Stopped")).toBeGreaterThan(order.indexOf("I have started"));
  expect(order.indexOf("Stopped")).toBeLessThan(order.indexOf("Carry on"));

  await control(request, { action: "status", conversationId: id, status: "completed" });
  await page.reload();
  await openChatPanel(page);
  await expect(marker).toHaveText("Stopped");
});

test("a worker that a stop left running says that it still works", async ({ page, request }) => {
  const id = await running(page, request);
  const task = { id: "bg:1", type: "background_task", taskId: "1", taskType: "agent", status: "running", description: "Check contrast", createdAt: 4 };
  await control(request, { action: "item", conversationId: id, item: task });
  const label = page.locator("#chat-compact-workers-label"), summary = page.locator("#chat-compact-workers > summary");
  await expect(label).toHaveText("1 working");
  await page.locator("#chat-stop").click();
  await expect(page.locator("#chat-items .chat-turn-status")).toHaveText("Stopped");
  await expect(label).toHaveText("1 still working");
  await expect(summary).toHaveAccessibleName(/Stop ended the reply, not its workers/);
  await control(request, { action: "item", conversationId: id, item: { ...task, status: "completed" } });
  await expect(label).toHaveText("1 finished");
  await expect(summary).toHaveAttribute("title", "");
});

test("what a worker wakes after the stop is shown live, below the marker", async ({ page, request }) => {
  const id = await running(page, request);
  await page.locator("#chat-stop").click();
  const items = page.locator("#chat-items"), marker = items.locator(".chat-turn-status");
  await expect(marker).toHaveText("Stopped");
  await control(request, { action: "status", conversationId: id, status: "running" });
  await control(request, { action: "item", conversationId: id, item: { id: "tool:late", type: "tool", name: "bash", status: "running", createdAt: 5, input: JSON.stringify({ command: "bun lint" }) } });
  const late = page.locator('[data-chat-item-id="tool:late"]');
  await expect(late.locator(".chat-activity-status")).toHaveText("running");
  await expect(page.locator('[data-chat-item-id="tool:t"] .chat-activity-status')).toHaveText("stopped");
  await control(request, { action: "item", conversationId: id, item: { id: "part:late", type: "assistant_message", createdAt: 6, markdown: "The worker is done" } });
  await control(request, { action: "status", conversationId: id, status: "completed" });
  for (const reloaded of [false, true]) {
    if (reloaded) { await page.reload(); await openChatPanel(page); }
    await expect(items).toContainText("The worker is done");
    await expect(marker).toHaveCount(1);
    const order = await items.evaluate(element => element.textContent ?? "");
    expect(order.indexOf("Stopped")).toBeGreaterThan(order.indexOf("I have started"));
    expect(order.indexOf("Stopped")).toBeLessThan(order.indexOf("The worker is done"));
    await expect(page.locator("#chat-composer-status")).not.toHaveAttribute("data-state", "stopped");
  }
});

test("the button and the hint name what the message will do", async ({ page, request }) => {
  const id = await running(page, request, ["models"]);
  const send = page.locator("#chat-send"), hint = page.locator("#chat-keyboard-hint");
  await expect(send).toHaveText("Queue");
  await expect(hint).toHaveText("Enter: queue · Shift+Enter: new line");
  const before = await send.boundingBox();
  await control(request, { action: "status", conversationId: id, status: "completed" });
  await expect(send).toHaveText("Send");
  await expect(hint).toHaveText("Enter: send · Shift+Enter: new line");
  expect(await send.boundingBox()).toEqual(before);

  await running(page, request, ["models", "steering"]);
  await expect(send).toHaveText("Steer");
  await expect(send).toHaveAccessibleName(/steer/);
  await expect(hint).toHaveText("Enter: steer · Alt+Enter: queue");
});

test("Stop shows only for a turn that runs, and never moves Send under a press", async ({ page, request }) => {
  for (const width of [1440, 1024, 800]) {
    await page.setViewportSize({ width, height: 800 });
    const id = await running(page, request);
    const stop = page.locator("#chat-stop"), send = page.locator("#chat-send"), hint = page.locator("#chat-keyboard-hint");
    const before = (await send.boundingBox())!;
    await expect(hint).toBeVisible();
    // The turn ends under a press on Stop: it stays until the release.
    const box = (await stop.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await control(request, { action: "status", conversationId: id, status: "completed" });
    await expect(send).toHaveText("Send");
    expect(await stop.boundingBox()).toEqual(box);
    await page.mouse.move(box.x + box.width / 2, box.y - 200);
    await page.mouse.up();
    await expect(stop).toBeHidden();
    expect(await send.boundingBox()).toEqual(before);
    await expect(hint).toBeVisible();
    expect((await page.locator("#chat-composer").boundingBox())!.height, `idle at ${width}`).toBeLessThanOrEqual(140);
    expect(await page.locator("#chat-composer").evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  }
});

test("a conversation stops reading Working in the chooser after its stop", async ({ page, request }) => {
  await request.post("/__e2e/reset");
  await control(request, { action: "seed", title: "Elsewhere", items: [{ id: "message:e", type: "user_message", createdAt: 1, text: "Other" }] });
  const other = await page.request.post("/__e2e/chat", { data: { action: "seed", title: "Elsewhere too", items: [] } }).then(response => response.json()).then(value => value.conversation.id as string);
  const id = (await control(request, { action: "seed", title: "The long run", items: [{ id: "message:u", type: "user_message", createdAt: 5, text: "Run the suite" }] })).conversation.id as string;
  await control(request, { action: "status", conversationId: id, status: "running" });
  const token = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await page.goto(`/?t=${encodeURIComponent(token.token)}`);
  await openChatPanel(page);
  const select = page.locator("#chat-conversation-select");
  await select.selectOption(id);
  await expect(page.locator("#chat-stop")).toBeEnabled();
  await page.locator("#chat-stop").click();
  await expect(page.locator("#chat-composer-status")).toHaveAttribute("data-state", "stopped");
  await select.selectOption(other);
  await expect(page.locator("#chat-items")).not.toContainText("Run the suite");
  await expect(page.locator(`#chat-conversation-select option[value="${id}"]`)).not.toHaveText(/Working/);
});

test("a stopped reply leaves no empty place beside Send, also after a reload", async ({ page, request }) => {
  await running(page, request);
  await page.locator("#chat-stop").click();
  for (const reloaded of [false, true]) {
    if (reloaded) { await page.reload(); await openChatPanel(page); }
    await expect(page.locator("#chat-items .chat-turn-status")).toHaveText("Stopped");
    await expect(page.locator("#chat-stop")).toBeHidden();
    const [picker, send] = [(await page.locator("#chat-configuration-trigger").boundingBox())!, (await page.locator("#chat-send").boundingBox())!];
    expect(send.x - picker.x - picker.width).toBeLessThanOrEqual(8.5);
  }
});

test.describe("touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("stopping leaves focus on the transcript, not on the page or in the keyboard's field", async ({ page, request }) => {
    await running(page, request);
    await page.locator("#chat-stop").tap();
    await expect(page.locator("#chat-items .chat-turn-status")).toHaveText("Stopped");
    await expect(page.locator("#chat-timeline")).toBeFocused();
  });

  test("a hardware keyboard shows the keys, a software keyboard does not", async ({ page, request }) => {
    await running(page, request, ["models", "steering"]);
    const hint = page.locator("#chat-keyboard-hint");
    for (const width of [390, 800, 1024]) {
      await page.setViewportSize({ width, height: 844 });
      if (width === 390) await expect(hint).toBeHidden();
      await page.locator("#chat-input").tap();
      await page.locator("#chat-input").press("a");
      await expect(hint).toBeVisible();
      await expect(hint).toHaveText("Ctrl+Enter: steer · Alt+Enter: queue · Enter: new line");
      const [line, composer] = [(await hint.boundingBox())!, (await page.locator("#chat-composer").boundingBox())!];
      expect(line.height, "one line").toBeLessThan(24);
      expect(line.x + line.width).toBeLessThanOrEqual(composer.x + composer.width);
    }
    // Read at once: the viewport controller, which sees no keyboard, takes the state back.
    expect(await hint.evaluate(element => {
      document.documentElement.setAttribute("data-chat-keyboard", "");
      return getComputedStyle(element).display;
    })).toBe("none");
  });
});
