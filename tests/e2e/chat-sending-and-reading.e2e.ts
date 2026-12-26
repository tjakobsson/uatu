import type { APIRequestContext, Page } from "@playwright/test";

import { chooseChatModel, openChatConfiguration, openChatPanel, openChatPending, openChatWorkers } from "./chat-helpers";
import { captureScreenshot } from "./evidence";
import { expect, test } from "./fixtures";
import { expectLineAtCut } from "./overflow-helpers";
import { treeRow } from "./tree-helpers";

const at = (index: number) => Date.UTC(2026, 8, 20, 10, index);
const exchange = (index: number) => [
  { id: `message:u${index}`, type: "user_message", createdAt: at(index), text: `Question ${index}` },
  { id: `part:a${index}`, type: "assistant_message", createdAt: at(index), completedAt: at(index), markdown: `Answer ${index}. ${"More of the answer. ".repeat(30)}` },
];
const exchanges = (count: number) => Array.from({ length: count }, (_, index) => exchange(index)).flat();

const control = async (request: APIRequestContext, data: Record<string, unknown>) => {
  const response = await request.post("/__e2e/chat", { data });
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
};

async function boot(page: Page, request: APIRequestContext, items: unknown[], extras: Record<string, string> = {}): Promise<string> {
  await request.post("/__e2e/reset", { data: { extras } });
  const seeded = await control(request, { action: "seed", title: "Reading", items }) as { conversation: { id: string } };
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await page.goto(`/?t=${encodeURIComponent(token)}`);
  if (await page.locator("html").getAttribute("data-ui-mode") === "touch") await page.locator("#touch-tab-chat").tap();
  else await openChatPanel(page);
  await expect(page.locator("#chat-conversation-select")).toHaveValue(seeded.conversation.id);
  if (items.length) await expect(page.locator("#chat-items article").first()).toBeAttached();
  return seeded.conversation.id;
}

const distanceFromEnd = (page: Page) => page.locator("#chat-timeline").evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop);

test("a message sent while reading back is shown, and content that arrives on its own moves nobody", async ({ page, request }) => {
  const conversationId = await boot(page, request, exchanges(12));
  const timeline = page.locator("#chat-timeline");
  await timeline.hover();
  await page.mouse.wheel(0, -1500);
  await expect.poll(() => distanceFromEnd(page)).toBeGreaterThan(1000);

  const reading = await timeline.evaluate(element => element.scrollTop);
  await control(request, { action: "item", conversationId, item: { id: "part:late", type: "assistant_message", createdAt: at(30), markdown: "Arrived on its own. ".repeat(40) } });
  await expect(page.locator("#chat-latest")).toHaveAttribute("data-unseen", "");
  expect(Math.abs(await timeline.evaluate(element => element.scrollTop) - reading)).toBeLessThanOrEqual(2);

  await page.locator("#chat-input").fill("Where did this go?");
  await page.keyboard.press("Enter");
  await expect(page.locator("#chat-items .chat-user-message").last()).toBeInViewport();
  await expect(page.locator("#chat-items .chat-user-message").last()).toContainText("Where did this go?");
  await expect.poll(() => distanceFromEnd(page)).toBeLessThanOrEqual(48);
});

test("a wheel over a subagent's Latest scrolls that transcript, not the conversation behind it", async ({ page, request }) => {
  await request.post("/__e2e/reset");
  const child = await control(request, { action: "seed", child: true, title: "Child", items: exchanges(12) }) as { conversation: { id: string } };
  const task = { id: "tool:t", type: "tool", name: "task", status: "completed", createdAt: at(40), input: JSON.stringify({ description: "Long child", subagent_type: "explore" }), childConversationId: child.conversation.id };
  await control(request, { action: "seed", title: "Parent", items: [...exchanges(12), task] });
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await page.goto(`/?t=${encodeURIComponent(token)}`);
  await openChatPanel(page);
  await openChatWorkers(page);
  await page.locator(".chat-worker-inspect").first().click();
  const timeline = page.locator("#chat-drilldown-timeline"), latest = page.locator("#chat-drilldown-latest"), parent = page.locator("#chat-timeline");
  await expect(timeline).toContainText("Answer 11");
  await timeline.hover();
  await page.mouse.wheel(0, -900);
  await expect(latest).toBeVisible();
  const before = await parent.evaluate(element => element.scrollTop);
  expect(before).toBeGreaterThan(0);
  const reading = await timeline.evaluate(element => element.scrollTop);
  await latest.hover();
  await page.mouse.wheel(0, -300);
  await expect.poll(() => timeline.evaluate(element => element.scrollTop)).toBeLessThan(reading);
  expect(await parent.evaluate(element => element.scrollTop)).toBe(before);
});

test("a message that waits in the dock leaves the reader where they are, and the button describes queueing", async ({ page, request }) => {
  const conversationId = await boot(page, request, exchanges(12));
  const send = page.locator("#chat-send");
  await page.locator("#chat-input").fill("Later, please");
  await expect(send).toHaveAccessibleDescription(/^Sends this message now\. In the message field, Enter sends\.$/);
  await control(request, { action: "status", conversationId, status: "running" });
  await expect(send).toHaveAccessibleName("Queue message");
  await expect(send).toHaveAccessibleDescription(/^Queues this message until the current turn ends\. .+ cannot be steered during a reply\. In the message field, Enter queues\.$/);

  const timeline = page.locator("#chat-timeline");
  await timeline.hover();
  await page.mouse.wheel(0, -1500);
  await expect.poll(() => distanceFromEnd(page)).toBeGreaterThan(1000);
  await page.locator("#chat-input").focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".chat-queued-message")).toContainText("Later, please");
  expect(await distanceFromEnd(page)).toBeGreaterThan(1000);
});

test("messages name their author, and a finished step names its command behind an arrow", async ({ page, request }) => {
  await boot(page, request, [...exchange(0), { id: "tool:t", type: "tool", name: "bash", status: "completed", createdAt: at(1), input: JSON.stringify({ command: "bun test src/chat" }), output: "ok" }]);
  await expect(page.getByRole("article", { name: /^You, \d\d:\d\d$/ })).toHaveText("Question 0");
  await expect(page.getByRole("article", { name: /^Fixture Agent, \d\d:\d\d$/ })).toContainText("Answer 0.");
  const summary = page.locator('[data-chat-item-id="tool:t"] > summary');
  await expect(summary).toContainText("bun test src/chat");
  const arrow = () => summary.evaluate(element => getComputedStyle(element, "::before").content);
  expect(await arrow()).toContain("▸");
  await summary.click();
  expect(await arrow()).toContain("▾");
});

test("a path in a reply's inline code opens that file in Preview", async ({ page, request }) => {
  await boot(page, request, [exchange(0)[0], { id: "part:a", type: "assistant_message", createdAt: at(1), completedAt: at(1), markdown: "Changed `guides/setup.md`, not `guides/missing.md` or `config.value`." }]);
  const reply = page.locator('[data-chat-item-id="part:a"]');
  await expect(reply.getByRole("button")).toHaveText(["guides/setup.md"]);
  await reply.getByRole("button", { name: "guides/setup.md" }).click();
  await expect(page.locator("#preview-path")).toHaveText("guides/setup.md");
  await expect(page.locator("html")).toHaveAttribute("data-chat-panel", "open");
});

test("a model and mode chosen before the first message survive a reload with the draft", async ({ page, request }) => {
  await boot(page, request, exchange(0));
  await page.locator("#chat-new-conversation").click();
  await expect(page.locator("#chat-state")).toContainText("Started new conversation");
  await chooseChatModel(page, "Claude Sonnet");
  await openChatConfiguration(page);
  await page.locator("#chat-configuration-mode").selectOption({ label: "Plan" });
  await page.locator("#chat-configuration-variant").selectOption({ label: "High" });
  await page.locator("#chat-configuration-done").click();
  await page.locator("#chat-input").fill("Not sent yet");
  const name = await page.locator("#chat-configuration-trigger").getAttribute("aria-label");
  expect(name).toMatch(/Claude Sonnet.*Plan.*High/);
  await page.reload();
  await openChatPanel(page);
  await expect(page.locator("#chat-input")).toHaveValue("Not sent yet");
  await expect(page.locator("#chat-configuration-trigger")).toHaveAttribute("aria-label", name!);
  const prompt = page.waitForRequest(candidate => candidate.url().endsWith("/prompts"));
  await page.locator("#chat-input").press("Enter");
  expect((await prompt).postDataJSON()).toMatchObject({ mode: "plan", variant: "high", model: { modelId: "claude-sonnet" } });
});

test("overflowing code says so, and its Copy button reads as in a document", async ({ page, request }, testInfo) => {
  await boot(page, request, [exchange(0)[0], { id: "part:a", type: "assistant_message", createdAt: at(1), completedAt: at(1), markdown: `\`\`\`ts\nconst line = "${"goes on and ".repeat(20)}";\n\`\`\`\n\n\`\`\`sh\nbun test\n\`\`\`` }]);
  const block = page.locator(".chat-assistant-content pre");
  await expect(block).toHaveCount(2);
  const code = block.first().locator("code");
  // Lines wrap at first; unwrapped, they run past the block.
  await block.first().getByRole("button", { name: "Wrap lines" }).click();
  expect(await code.evaluate(element => element.scrollWidth > element.clientWidth && element.scrollLeft === 0)).toBe(true);
  // The code fades at the edge it goes on past, and only there.
  const fade = () => code.evaluate(element => ["start", "end"].map(edge => Math.round(parseFloat(getComputedStyle(element).getPropertyValue(`--chat-code-fade-${edge}`)))));
  await expect.poll(fade).toEqual([0, 36]);
  await expectLineAtCut(page, code);
  await code.evaluate(element => { element.scrollLeft = 200; });
  await expect.poll(fade).toEqual([36, 36]);
  await code.evaluate(element => { element.scrollLeft = element.scrollWidth; });
  await expect.poll(fade).toEqual([36, 0]);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(fade).toEqual([36, 0]);
  expect(await block.last().locator("code").evaluate(element => parseFloat(getComputedStyle(element).getPropertyValue("--chat-code-fade-end")))).toBe(0);
  expect(await block.first().getByRole("button", { name: "Copy code block" }).evaluate(element => getComputedStyle(element, "::before").content)).toBe('"Copy"');
  // One line of code does not cost four lines of block.
  expect(await block.last().evaluate(element => element.getBoundingClientRect().height)).toBeLessThanOrEqual(76);
  await captureScreenshot(page, testInfo, "chat-code-overflow");
});

test("a queued message under edit has the field to itself, and the draft comes back after it is saved", async ({ page, request }) => {
  const conversationId = await boot(page, request, exchange(0));
  await control(request, { action: "status", conversationId, status: "running" });
  const input = page.locator("#chat-input"), held = page.locator("#chat-queue .is-held");
  await input.fill("Run the tests after that");
  await input.press("Enter");
  await expect(held).toHaveCount(1);
  await input.fill("Something else entirely");
  await openChatPending(page);
  await held.getByRole("button", { name: /^Edit/ }).click();
  await expect(input).toHaveValue("Run the tests after that");
  const kept = page.locator("#chat-kept-draft");
  await expect(kept).toBeVisible();
  // One way out beside Save: the draft is not swapped in while the edit is open.
  await expect(kept.getByRole("button")).toHaveText(["Cancel edit"]);
  await input.fill("Run all the tests after that");
  await input.press("Enter");
  await expect(held).toHaveCount(1);
  await expect(held).toContainText("Run all the tests after that");
  await expect(input).toHaveValue("Something else entirely");
  await expect(kept).toBeHidden();
});

test("a paused message says that the next one sends it first, and that is what happens", async ({ page, request }) => {
  await boot(page, request, exchange(0));
  const input = page.locator("#chat-input"), held = page.locator("#chat-queue .is-held");
  for (const text of ["Start", "Waiting"]) { await input.fill(text); await expect(page.locator("#chat-send")).toBeEnabled(); await input.press("Enter"); await expect(input).toHaveValue(""); }
  await expect(held).toHaveCount(1);
  await page.locator("#chat-stop").click();
  // Said once, for the whole queue.
  await expect(page.locator(".chat-pending-paused")).toHaveText("Your next message sends this first");
  await expect(page.locator("#chat-queue").getByText(/next message sends/)).toHaveCount(1);
  await input.fill("Fresh");
  await input.press("Enter");
  await expect(page.locator("#chat-items .chat-user-message").last()).toContainText("Waiting");
  await expect(held).toContainText("Fresh");
});

test("an empty conversation says what to ask, and an example fills the field without sending", async ({ page, request }) => {
  await boot(page, request, []);
  const empty = page.locator("#chat-empty"), input = page.locator("#chat-input");
  await expect(empty).toBeVisible();
  await expect(empty).toContainText("Ask Fixture Agent about this workspace");
  await expect(empty).toContainText("can read the files here");
  let prompts = 0;
  page.on("request", sent => { if (sent.url().endsWith("/prompts")) prompts++; });
  const example = empty.getByRole("button").first();
  const text = await example.textContent();
  await example.click();
  await expect(input).toHaveValue(text!.trim());
  await expect(input).toBeFocused();
  expect(prompts).toBe(0);
  await input.press("Enter");
  await expect(page.locator("#chat-items .chat-user-message")).toContainText(text!.trim());
  await expect(empty).toBeHidden();
});

test("the model picker keeps its place while the search narrows, and Enter takes the first match", async ({ page, request }) => {
  await boot(page, request, []);
  await openChatConfiguration(page);
  const dialog = page.locator("#chat-configuration-dialog"), search = page.locator("#chat-configuration-search");
  const top = async () => (await search.boundingBox())!.y;
  const before = await top();
  await search.pressSequentially("sonnet");
  expect(Math.abs(await top() - before)).toBeLessThanOrEqual(1);
  await search.press("Enter");
  const chosen = dialog.locator('.chat-configuration-model[aria-pressed="true"]');
  await expect(chosen).toContainText("Sonnet");
  await expect(chosen).toBeFocused();
  // Nothing has been sent, so the agent may still be left to choose.
  await search.fill("");
  const agent = dialog.locator(".chat-configuration-model").filter({ hasText: "Let Fixture Agent choose" });
  await agent.click();
  await expect(agent).toHaveAttribute("aria-pressed", "true");
  await expect(agent).toBeFocused();
});

test("a rail dot names its message on hover and focus", async ({ page, request }) => {
  await boot(page, request, exchanges(4));
  const dot = page.locator("#chat-prompt-rail button").first();
  await dot.hover();
  await expect(page.locator("#chat-prompt-rail-label")).toContainText("Question 0");
});

test("the prompt rail keeps to a short transcript", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 420 });
  await boot(page, request, exchanges(12));
  const rail = page.locator("#chat-prompt-rail");
  await expect(rail).toBeVisible();
  const outside = () => page.evaluate(() => {
    const area = document.querySelector(".chat-transcript-area")!.getBoundingClientRect();
    const rail = document.querySelector("#chat-prompt-rail")!.getBoundingClientRect();
    return [Math.max(0, Math.round(area.top - rail.top)), Math.max(0, Math.round(rail.bottom - area.bottom))];
  });
  await expect.poll(outside).toEqual([0, 0]);
  const input = (await page.locator("#chat-input").boundingBox())!;
  const hit = await page.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.id, [input.x + input.width - 4, input.y + 6]);
  expect(hit).toBe("chat-input");
});

for (const colorScheme of ["light", "dark"] as const) test(`filled buttons share one colour with readable text, at rest and under the pointer: ${colorScheme}`, async ({ page, request }) => {
  await page.emulateMedia({ colorScheme });
  await boot(page, request, [...exchange(0), { id: "permission:p", type: "permission", requestId: "p", createdAt: at(1), status: "pending", action: "bash", resources: ["git push"] }]);
  await page.locator("#chat-input").fill("Ready to send");
  const paint = (selector: string) => page.locator(selector).first().evaluate(element => {
    const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    const luminance = (color: string) => {
      canvas.fillStyle = color;
      canvas.fillRect(0, 0, 1, 1);
      const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data].map(value => value / 255).map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4) as [number, number, number];
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const style = getComputedStyle(element);
    return { fill: style.backgroundColor, contrast: (luminance(style.color) + 0.05) / (luminance(style.backgroundColor) + 0.05) };
  });
  const fills = new Set<string>();
  for (const selector of ["#chat-send", ".chat-request .chat-primary-button"]) {
    await expect(page.locator(selector).first()).toBeEnabled();
    fills.add((await paint(selector)).fill);
    expect((await paint(selector)).contrast, selector).toBeGreaterThanOrEqual(4.5);
    await page.locator(selector).first().hover();
    await page.waitForTimeout(250);
    expect((await paint(selector)).contrast, `${selector} under the pointer`).toBeGreaterThanOrEqual(4.5);
  }
  expect([...fills]).toHaveLength(1);
});

for (const hybrid of [false, true]) test(`a narrow Chat keeps model and mode readable, and effort where it fits (${hybrid ? "touch-first" : "mouse"} desktop)`, async ({ browser, baseURL, request }) => {
  const context = await browser.newContext({ baseURL, viewport: { width: 800, height: 700 }, hasTouch: hybrid });
  const page = await context.newPage();
  await page.addInitScript(() => localStorage.setItem("uatu:presentation:v1:%2F:uatu:ui-mode", "desktop"));
  await boot(page, request, exchange(0));
  await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
  expect(await page.evaluate(() => matchMedia("(pointer: fine) and (hover: hover)").matches)).toBe(!hybrid);
  await chooseChatModel(page, "Claude Sonnet");
  await openChatConfiguration(page);
  await page.locator("#chat-configuration-mode").selectOption({ label: "Build" });
  await page.locator("#chat-configuration-variant").selectOption({ label: "High" });
  await page.locator("#chat-configuration-done").click();
  const readable = async (selectors: string[]) => {
    for (const selector of selectors) {
      const part = page.locator(selector);
      await expect(part).toBeVisible();
      expect(await part.evaluate(element => element.scrollWidth <= element.clientWidth || getComputedStyle(element).display === "inline")).toBe(true);
    }
  };
  await readable(["#chat-configuration-summary", "#chat-configuration-mode-summary"]);
  // The mode follows the model's name directly; what is left over stands before the arrow.
  const mode = await page.locator("#chat-configuration-mode-summary").evaluate(element => {
    const box = element.getBoundingClientRect(), line = element.closest(".chat-configuration-line")!.getBoundingClientRect();
    return { gap: box.left - document.querySelector("#chat-configuration-summary")!.getBoundingClientRect().right, whole: box.width > 0 && box.top >= line.top - 1 && box.bottom <= line.bottom + 1 && box.right <= line.right + 1 };
  });
  expect(mode.whole).toBe(true);
  expect(mode.gap).toBeGreaterThanOrEqual(0);
  expect(mode.gap).toBeLessThan(12);
  const trigger = (await page.locator("#chat-configuration-trigger").boundingBox())!;
  const send = (await page.locator("#chat-send").boundingBox())!;
  // One row, which keeps the composer low.
  expect(Math.abs(send.y + send.height / 2 - trigger.y - trigger.height / 2)).toBeLessThan(2);
  await expect(page.locator("#chat-configuration-trigger")).toHaveAttribute("aria-label", /High/);
  await expect(page.locator("#chat-configuration-trigger")).toHaveAttribute("title", "Choose model, mode, and reasoning effort");
  await page.setViewportSize({ width: 1440, height: 900 });
  await readable(["#chat-configuration-summary", "#chat-configuration-mode-summary", "#chat-configuration-variant-value"]);
  await context.close();
});

test.describe("touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("a conversation without usage reports says nothing about context", async ({ page, request }) => {
    await boot(page, request, exchange(0));
    await expect(page.locator("#chat-inline-configuration")).toBeVisible();
    await expect(page.locator("#chat-inline-context")).toBeHidden();
    await expect(page.locator("#chat-composer")).not.toContainText("Context not reported");
  });

  test("file names in a reply are finger sized, and make no line taller", async ({ page, request }) => {
    const reply = (completedAt?: number) => ({ id: "part:a", type: "assistant_message", createdAt: at(1), completedAt, markdown: "- `guides/setup.md` loads first and then explains the rest of it\n- `README.md` comes next\n- `guides/setup.md` again, `README.md`\n- a plain line" });
    const conversationId = await boot(page, request, [exchange(0)[0], reply()]);
    const row = page.locator('[data-chat-item-id="part:a"]');
    const heights = () => row.locator("li").evaluateAll(all => all.map(element => Math.round(element.getBoundingClientRect().height * 10) / 10));
    await expect(row.locator("li")).toHaveCount(4);
    const streaming = await heights();
    await control(request, { action: "item", conversationId, item: reply(at(1)) });
    const names = row.getByRole("button");
    await expect(names).toHaveCount(4);
    expect(await heights()).toEqual(streaming);
    // A finger lands on a name from 13px above or below its middle, and each name owns its own letters.
    const hits = await names.evaluateAll(all => all.map(element => {
      const box = element.getBoundingClientRect(), x = box.left + box.width / 2, y = box.top + box.height / 2;
      return [-13, 0, 13].map(dy => element.contains(document.elementFromPoint(x, y + dy)));
    }));
    for (const hit of hits) expect(hit[1]).toBe(true);
    expect(hits[0]).toEqual([true, true, true]);
    // It is drawn that high, too, so what a finger may press is what the page reports.
    for (const height of await names.evaluateAll(all => all.map(element => element.getBoundingClientRect().height))) expect(height).toBeGreaterThanOrEqual(28);
  });

  test("Back from a file opened in Chat returns to the conversation, and Forward to the file", async ({ page, request }) => {
    await boot(page, request, [exchange(0)[0], { id: "part:a", type: "assistant_message", createdAt: at(1), completedAt: at(1), markdown: "See `guides/setup.md`." }]);
    const html = page.locator("html"), name = page.getByRole("button", { name: "guides/setup.md" });
    // The second round opens the document that is already shown.
    for (let round = 0; round < 2; round++) {
      await name.tap();
      await expect(html).toHaveAttribute("data-active-tab", "preview");
      await expect(page.locator("#preview-path")).toHaveText("guides/setup.md");
      await page.goBack();
      await expect(html).toHaveAttribute("data-active-tab", "chat");
      await expect(name).toBeVisible();
      await page.goForward();
      await expect(html).toHaveAttribute("data-active-tab", "preview");
      await expect(page.locator("#preview-path")).toHaveText("guides/setup.md");
      if (round === 0) await page.locator("#touch-tab-chat").tap();
    }
  });

  test("Back to Chat and Forward keep the place in both documents, though Chat hides them", async ({ page, request }) => {
    const long = (title: string) => `# ${title}\n\n${Array.from({ length: 60 }, (_, index) => `Paragraph ${index} of ${title}.`).join("\n\n")}\n`;
    await boot(page, request, [exchange(0)[0], { id: "part:a", type: "assistant_message", createdAt: at(1), completedAt: at(1), markdown: "See `long/second.md`." }], { "long/second.md": long("Second"), "first.md": long("First") });
    const path = page.locator("#preview-path"), preview = page.locator("#touch-tab-preview"), chat = page.locator("#touch-tab-chat");
    const top = () => page.evaluate(() => (document.scrollingElement ?? document.documentElement).scrollTop);
    const scrollTo = async (y: number) => {
      await page.evaluate(to => window.scrollTo({ top: to, behavior: "instant" }), y);
      await expect.poll(top).toBe(y);
    };
    await page.locator("#touch-tab-files").tap();
    await treeRow(page, "first.md").tap();
    await expect(path).toHaveText("first.md");
    await expect(page.locator("#preview")).toContainText("Paragraph 59 of First");
    await scrollTo(700);
    await chat.tap();
    await page.getByRole("button", { name: "long/second.md" }).tap();
    await expect(path).toHaveText("long/second.md");
    await expect(page.locator("#preview")).toContainText("Paragraph 59 of Second");
    await expect.poll(top).toBe(0);
    await scrollTo(400);
    await page.goBack();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "chat");
    await expect(page.locator("#preview")).toContainText("Paragraph 59 of First");
    await preview.tap();
    await expect.poll(async () => Math.abs(await top() - 700)).toBeLessThanOrEqual(2);
    await chat.tap();
    await page.goForward();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
    await expect(page.locator("#preview")).toContainText("Paragraph 59 of Second");
    await expect.poll(async () => Math.abs(await top() - 400)).toBeLessThanOrEqual(2);
    // The same for a file that is shown already, where only the surface changes.
    await chat.tap();
    await page.getByRole("button", { name: "long/second.md" }).tap();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
    await scrollTo(300);
    await page.goBack();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "chat");
    // A scroll to the top may lose to the place being kept, so it must not be asked for.
    await page.evaluate(() => {
      const original = Element.prototype.scrollTo;
      Element.prototype.scrollTo = function (this: Element, ...args: unknown[]) {
        const options = args[0] as ScrollToOptions | undefined;
        if (options?.top === 0 && options.behavior === "smooth") document.documentElement.dataset.e2eToTop = "";
        Reflect.apply(original, this, args);
      } as typeof original;
    });
    await page.goForward();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
    await expect.poll(async () => Math.abs(await top() - 300)).toBeLessThanOrEqual(2);
    await expect(page.locator("html")).not.toHaveAttribute("data-e2e-to-top");
  });
});

test.describe("touch on a tablet", () => {
  test.use({ viewport: { width: 820, height: 1180 }, hasTouch: true, isMobile: true });

  test("prose ends at about 80 characters in a wide Chat, and a table may be wider", async ({ page, request }) => {
    await page.setViewportSize({ width: 1024, height: 1366 });
    const wide = `| ${Array.from({ length: 9 }, (_, index) => `Column ${index} of the table`).join(" | ")} |`;
    await boot(page, request, [exchange(0)[0], { id: "part:w", type: "assistant_message", createdAt: at(1), completedAt: at(1), markdown: `${"An even line of plain words that goes on. ".repeat(12)}\n\n${wide}\n|${"---|".repeat(9)}\n${wide}` }]);
    const reply = page.locator('[data-chat-item-id="part:w"]');
    const longest = await reply.locator("p").first().evaluate(element => {
      const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode()!, range = document.createRange(), lines = new Map<number, number>();
      for (let index = 0; index < text.textContent!.length; index++) {
        range.setStart(text, index); range.setEnd(text, index + 1);
        const top = Math.round(range.getBoundingClientRect().top);
        lines.set(top, (lines.get(top) ?? 0) + 1);
      }
      return Math.max(...lines.values());
    });
    expect(longest).toBeGreaterThan(60);
    expect(longest).toBeLessThanOrEqual(88);
    const [prose, table] = await Promise.all([reply.locator("p").first(), reply.locator("table").first()].map(async part => (await part.boundingBox())!.width));
    expect(table!).toBeGreaterThan(prose!);
  });

  test("a conversation read at its end is at its end from the first frame of the split", async ({ page, request }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await boot(page, request, exchanges(12));
    await expect.poll(() => distanceFromEnd(page)).toBeLessThanOrEqual(2);
    // Read after each painted frame: an eased catch-up would show the gap.
    const gaps = await page.evaluate(async () => {
      const timeline = document.querySelector("#chat-timeline")!, before = timeline.clientHeight;
      const gap = () => Math.round(timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop);
      document.querySelector<HTMLElement>("#split-toggle")!.click();
      const seen: number[] = [];
      for (let frame = 0; frame < 30; frame++) {
        await new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve)));
        if (timeline.clientHeight !== before) seen.push(gap());
      }
      return seen;
    });
    expect(gaps.length).toBeGreaterThan(5);
    expect(Math.max(...gaps.slice(2))).toBeLessThanOrEqual(2);
  });
});
