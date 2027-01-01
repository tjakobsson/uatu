import type { APIRequestContext, Locator, Page } from "@playwright/test";

import { openChatPanel } from "./chat-helpers";
import { expect, test } from "./fixtures";

const title = "Review the cache policy";
const turns = [
  { agent: "opencode", name: "OpenCode", prompt: "Choose a cache key", reply: "Use the branch name" },
  { agent: "claude", name: "Claude Code", prompt: "Review that choice", reply: "Include the repository" },
  { agent: "antigravity", name: "Antigravity", prompt: "Check for collisions", reply: "Escape the separator" },
  { agent: "opencode", name: "OpenCode", prompt: "Apply both suggestions", reply: "Updated the key" },
];

async function control(request: APIRequestContext, data: Record<string, unknown>) {
  const response = await request.post("/__e2e/chat", { data });
  expect(response.ok()).toBe(true);
  return response.json();
}

function prompts(request: APIRequestContext, agent: string): Promise<{ conversationId: string; text: string }[]> {
  return control(request, { action: "switchPrompts", agent });
}

const picker = (page: Page) => page.getByRole("button", { name: /^Switch agent\. Active:/ });

async function expectConversation(page: Page, id: string, name: string) {
  const select = page.locator("#chat-conversation-select");
  await expect(select).toHaveValue(id);
  const row = select.locator("option:not([data-chat-inventory-placeholder])");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(`${title} · ${name}`);
  await expect(picker(page)).toHaveText(name);
}

async function expectTimeline(page: Page, count: number) {
  // Assert order across agents as well as exact prompt text: no envelopes,
  // replay duplicates or repeats of OpenCode's first turn on return.
  const rows = page.locator('#chat-items :is(.chat-user-message:not(.is-pending) > div:first-child, .chat-assistant-content, [data-notice-code="agent-switch"])');
  await expect(rows).toHaveText(turns.slice(0, count).flatMap(({ name, prompt, reply }, index) =>
    index ? [new RegExp(name), prompt, reply] : [prompt, reply]));
}

for (const touch of [false, true]) test.describe(`switch agent on ${touch ? "touch" : "desktop"}`, () => {
  test.use({ hasTouch: touch, isMobile: touch, viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 960 } });
  const activate = (control: Locator) => touch ? control.tap() : control.click();

  async function open(page: Page, url?: string) {
    if (url) await page.goto(url);
    else await page.reload();
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    if (touch) await page.locator("#touch-tab-chat").tap();
    else await openChatPanel(page);
  }

  async function boot(page: Page, request: APIRequestContext) {
    expect((await request.post("/__e2e/reset")).ok()).toBe(true);
    await control(request, { action: "switchAgents" });
    const { conversation: { id } } = await control(request, { action: "seed", title, items: [] });
    const { token } = await request.get("/__e2e/terminal-token").then(response => response.json());
    const url = `/?t=${encodeURIComponent(token)}`;
    await open(page, url);
    await expectConversation(page, id, "OpenCode");
    return { id: id as string, url };
  }

  async function stage(page: Page, turn: typeof turns[number]) {
    await activate(picker(page));
    await activate(page.locator(`#chat-agent-menu [data-agent-id="${turn.agent}"]`));
    await expect(page.locator("#chat-switch-message")).toContainText(`shares conversation context with ${turn.name}`);
    await expect(page.locator("#chat-input")).toHaveValue(turn.prompt);
  }

  test("one conversation hands off to Claude Code, Antigravity and back to the original OpenCode session", async ({ page, request, browser, baseURL }) => {
    const { id, url } = await boot(page, request);
    // Independent storage: a second client cannot reconstruct links from
    // the sender's saved selection or other browser state.
    const other = await browser.newPage({ baseURL });
    try {
      for (const [index, turn] of turns.entries()) {
        await page.locator("#chat-input").fill(turn.prompt);
        if (index) {
          await stage(page, turn);
          await expectConversation(page, id, turns[index - 1]!.name);
        }
        const response = page.waitForResponse(r => r.request().method() === "POST" && new URL(r.url()).pathname.endsWith("/prompts"));
        await activate(page.locator("#chat-send"));
        const accepted = await response;
        expect(accepted.ok(), `${turn.name}: ${accepted.status()} ${await accepted.text()}`).toBe(true);
        expect(decodeURIComponent(new URL(accepted.url()).pathname)).toBe(`/api/chat/conversations/${id}/prompts`);
        if (index) expect(accepted.request().postDataJSON()).toMatchObject({ targetAgentId: turn.agent, switchRevision: index - 1 });
        else expect(accepted.request().postDataJSON()).toMatchObject({ switchRevision: 0 });
        const deliveries = await prompts(request, turn.agent);
        const native = deliveries.at(-1)!;
        expect(deliveries).toHaveLength(index === 3 ? 2 : 1);
        expect(native.text).toContain(turn.prompt);
        for (const previous of turns.slice(0, index)) {
          for (const fact of [previous.prompt, previous.reply]) {
            expect(native.text.split(fact).length - 1, fact).toBe(previous.agent === turn.agent ? 0 : 1);
          }
        }
        const { conversationId } = native;
        expect(conversationId.startsWith(`${turn.agent}:`)).toBe(true);
        if (turn.agent === "opencode") expect(conversationId).toBe(id);
        await control(request, { action: "item", conversationId,
          item: { id: `reply-${index}`, type: "assistant_message", createdAt: Date.now(), markdown: turn.reply } });
        await control(request, { action: "status", conversationId, status: "idle" });
        await expectConversation(page, id, turn.name);
        await expectTimeline(page, index + 1);
        await expect(page.locator("#chat-stop")).toBeDisabled();
        if (index === 1) await open(other, url);
        if (index >= 1) {
          await expectConversation(other, id, turn.name);
          await expectTimeline(other, index + 1);
        }
        if (index === 1 || index === 3) {
          await open(page);
          await expectConversation(page, id, turn.name);
          await expectTimeline(page, index + 1);
        }
      }
      for (const { agent } of turns.slice(0, 3)) {
        expect(await prompts(request, agent)).toHaveLength(turns.filter(turn => turn.agent === agent).length);
      }
    } finally {
      await other.close();
    }
  });

  test("a switch in another tab requires confirmation before sending a private draft", async ({ page, request, context }) => {
    const { id, url } = await boot(page, request);
    const other = await context.newPage();
    await open(other, url);
    await expectConversation(other, id, "OpenCode");
    const draft = "Keep this private until confirmed";
    const input = page.locator("#chat-input");
    await input.fill(draft);
    await other.bringToFront();
    const turn = turns[1]!;
    await other.locator("#chat-input").fill(turn.prompt);
    if (touch) await stage(other, turn);
    else {
      const trigger = picker(other);
      const active = other.getByRole("menuitem", { name: /OpenCode/ });
      await trigger.press("Enter");
      await expect(active).toBeFocused();
      await other.keyboard.press("Escape");
      await expect(trigger).toBeFocused();
      await other.keyboard.press("Space");
      await expect(active).toBeFocused();
      await other.keyboard.press("ArrowDown");
      await expect(other.getByRole("menuitem", { name: turn.name })).toBeFocused();
      await other.keyboard.press("Enter");
      await expect(trigger).toBeFocused();
      await expect(other.locator("#chat-switch-message")).toContainText(turn.name);
    }
    await activate(other.locator("#chat-send"));
    await expectConversation(other, id, turn.name);
    const delivery = (await prompts(request, turn.agent))[0]!;
    expect(delivery.text).toContain(turn.prompt);
    await page.bringToFront();
    await expectConversation(page, id, turn.name);
    await expect(page.locator("#chat-stop")).toBeEnabled();
    await control(request, { action: "status", conversationId: delivery.conversationId, status: "idle" });
    await expect(page.locator("#chat-stop")).toBeDisabled();
    await expect(input).toHaveValue(draft);
    const send = page.locator("#chat-send");
    await expect(send).toBeDisabled();
    if (!touch) await input.press("Enter");
    const confirm = page.getByRole("button", { name: `Use ${turn.name}` });
    if (touch) {
      // Blurring the input on mousedown moves this button out from under
      // the finger before click. One tap with the composer focused must work.
      await expect(input).toBeFocused();
      await confirm.tap();
    } else await confirm.press("Enter");
    await expect(confirm).toBeHidden();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(draft);
    await expect(send).toBeEnabled();
    expect(await prompts(request, turn.agent)).toEqual([delivery]);
    if (touch) await send.tap();
    else await input.press("Enter");
    await expect.poll(() => prompts(request, turn.agent)).toEqual([
      delivery, { conversationId: delivery.conversationId, text: draft },
    ]);
    expect(await prompts(request, "opencode")).toEqual([]);
  });

  test("work arriving after selection blocks the switch without scheduling it", async ({ page, request }) => {
    const { id } = await boot(page, request);
    const turn = turns[2]!;
    const input = page.locator("#chat-input");
    await input.fill(turn.prompt);
    await stage(page, turn);
    await control(request, { action: "status", conversationId: id, status: "running" });
    await expect(page.locator("#chat-stop")).toBeEnabled();
    await activate(page.locator("#chat-send"));
    await expect(page.locator("#chat-composer-error")).toContainText(/wait for work to finish/i);
    await expect(input).toHaveValue(turn.prompt);
    await control(request, { action: "status", conversationId: id, status: "idle" });
    await expect(page.locator("#chat-stop")).toBeDisabled();
    await activate(page.locator("#chat-switch-cancel"));
    await expectConversation(page, id, "OpenCode");
    await expect(input).toHaveValue(turn.prompt);
    for (const { agent } of turns.slice(0, 3)) expect(await prompts(request, agent)).toEqual([]);
  });

  test("a refused login explains recovery and keeps the draft without a fallback send", async ({ page, request }) => {
    const { id } = await boot(page, request);
    const turn = turns[2]!;
    const input = page.locator("#chat-input");
    await input.fill(turn.prompt);
    await stage(page, turn);
    await control(request, { action: "refuseCreationForLogin", agent: turn.agent });
    await activate(page.locator("#chat-send"));
    await expect(page.locator("#chat-composer-error")).toContainText(/log in|sign in|not logged in/i);
    await activate(page.locator("#chat-switch-cancel"));
    await expectConversation(page, id, "OpenCode");
    await expect(input).toHaveValue(turn.prompt);
    await expect(page.locator("#chat-items .chat-user-message")).toHaveCount(0);
    for (const { agent } of turns.slice(0, 3)) expect(await prompts(request, agent)).toEqual([]);
  });
});
