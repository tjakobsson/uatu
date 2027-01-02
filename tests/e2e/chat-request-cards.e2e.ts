import type { APIRequestContext, Page } from "@playwright/test";

import { openChatPanel } from "./chat-helpers";
import { expect, test } from "./fixtures";
import { captureScreenshot } from "./evidence";

const prompt = { id: "message:u", type: "user_message", createdAt: 1, text: "Publish it" };
const permission = { id: "permission:p1", type: "permission", requestId: "p1", createdAt: 2, status: "pending", action: "bash", resources: ["git push origin docs/release-train --force-with-lease=docs/release-train:0123456789abcdef"] };
const question = { id: "question:q1", type: "question", requestId: "q1", createdAt: 3, status: "pending", questions: [
  { header: "Cadence", prompt: "How often should releases go out?", multiple: false, allowFreeForm: true, options: [{ label: "Weekly", description: "Every Monday" }, { label: "Monthly", description: "" }] },
] };

async function boot(page: Page, request: APIRequestContext, items: unknown[]): Promise<void> {
  await request.post("/__e2e/reset");
  const seeded = await request.post("/__e2e/chat", { data: { action: "seed", title: "Cards", items } });
  expect(seeded.ok()).toBe(true);
  const token = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await page.goto(`/?t=${encodeURIComponent(token.token)}`);
  if (await page.locator("html").getAttribute("data-ui-mode") === "touch") await page.locator("#touch-tab-chat").tap();
  else await openChatPanel(page);
  await expect(page.locator("#chat-items .chat-request").first()).toBeVisible();
}

test("answering moves focus to the next request, then back to the message field", async ({ page, request }, testInfo) => {
  await boot(page, request, [prompt, permission, question]);
  await captureScreenshot(page, testInfo, "chat-request-cards");
  const allow = page.getByRole("button", { name: "Allow once" });
  const command = page.locator(".chat-request-resources code");
  const gap = await command.evaluate((element, button) => (button as HTMLElement).getBoundingClientRect().top - element.getBoundingClientRect().bottom, await allow.elementHandle());
  expect(gap).toBeGreaterThanOrEqual(8);
  expect(await command.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await allow.focus();
  await page.keyboard.press("Enter");
  const card = page.locator('[data-chat-item-id="question:q1"]');
  await expect(card.locator(":scope > summary")).toBeFocused();

  // Answer is unavailable and says what it waits for. Pressed anyway, it says
  // so at the options and puts focus there.
  const answer = card.getByRole("button", { name: "Answer" });
  await expect(answer).toBeDisabled();
  await expect(answer).toHaveAccessibleDescription("Choose or type an answer");
  await answer.focus();
  await page.keyboard.press("Enter");
  await expect(card.locator("[data-question-missing]")).toHaveText("This question needs an answer.");
  const first = card.locator("input").first();
  await expect(first).toBeFocused();
  await captureScreenshot(page, testInfo, "chat-question-missing");
  await page.keyboard.press("Space");
  await expect(card.locator("[data-question-missing]")).toHaveCount(0);
  await expect(answer).toBeEnabled();
  await expect(card.locator("[data-question-needs]")).toBeHidden();
  await card.getByRole("button", { name: "Answer" }).focus();
  await page.keyboard.press("Enter");
  await expect(card.locator(":scope > summary")).toContainText("Answered: Weekly");
  await expect(page.locator("#chat-input")).toBeFocused();
});

test("a refused answer gives the button its focus back", async ({ page, request }) => {
  await boot(page, request, [prompt, permission]);
  await page.route("**/permissions/**", route => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "refused" }) }));
  const allow = page.getByRole("button", { name: "Allow once" });
  await allow.focus();
  const answered = page.waitForResponse("**/permissions/**");
  await page.keyboard.press("Enter");
  await answered;
  await expect(allow).toBeEnabled();
  await expect(allow).toBeFocused();
});

test("an answered permission keeps its command and opens from its row", async ({ page, request }, testInfo) => {
  await boot(page, request, [prompt, permission]);
  await page.getByRole("button", { name: "Allow once" }).click();
  const summary = page.locator('[data-chat-item-id="permission:p1"] > summary');
  await expect(summary).toContainText("Allowed once");
  for (const width of [1440, 800]) {
    await page.setViewportSize({ width, height: 800 });
    const subject = summary.locator(".chat-request-subject");
    await expect(subject).toContainText("git push origin docs/release-train");
    // Cut to the row, with enough left to recognise the command by.
    expect(await subject.evaluate(element => element.getBoundingClientRect().width)).toBeGreaterThan(110);
    expect(await summary.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    await captureScreenshot(page, testInfo, `chat-answered-permission-${width}`);
  }
  const arrow = () => summary.evaluate(element => getComputedStyle(element, "::before").content);
  expect(await arrow()).toContain("▸");
  await summary.click();
  expect(await arrow()).toContain("▾");
  await expect(page.locator(".chat-request-resources")).toBeVisible();
});

test("the transcript has a short name, and Wrap and Copy have a row above the code of every block", async ({ page, request }) => {
  const line = `const line = "${"a long first line ".repeat(8)}";`;
  await boot(page, request, [prompt, { id: "part:a", type: "assistant_message", createdAt: 2, completedAt: 3, markdown: `\`\`\`ts\n${line}\n\`\`\`\n\n\`\`\`ts\nshort();\nconst b = 1;\n\`\`\`` }, permission]);
  await expect(page.locator("#chat-timeline")).toHaveAccessibleName("Conversation messages");
  const corner = (index: number) => page.locator(".chat-assistant-content pre").nth(index).evaluate(pre => {
    const wrap = pre.querySelector(".chat-code-wrap")!.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(pre.querySelector("code")!);
    const top = range.getClientRects()[0]!.top;
    return top - wrap.bottom;
  });
  for (const width of [1440, 1100, 800]) {
    await page.setViewportSize({ width, height: 900 });
    for (const index of [0, 1]) expect(await corner(index)).toBeGreaterThanOrEqual(0);
  }

  const first = page.locator(".chat-assistant-content pre").first();
  const overflow = () => first.locator("code").evaluate(code => code.scrollWidth - code.clientWidth);
  // Lines wrap until the reader says otherwise: once, for every block, and
  // the page remembers it.
  const wraps = page.locator(".chat-code-wrap");
  const pressed = () => wraps.evaluateAll(buttons => buttons.map(button => button.getAttribute("aria-pressed")));
  expect(await pressed()).toEqual(["true", "true"]);
  expect(await overflow()).toBe(0);
  // Its colour is the only sign that it is on, so the pointer leaves it.
  const colour = () => first.locator(".chat-code-wrap").evaluate(button => getComputedStyle(button).color);
  const on = await colour();
  await first.locator(".chat-code-wrap").hover();
  await page.waitForTimeout(250);
  expect(await colour()).toBe(on);
  const top = async () => (await wraps.nth(1).boundingBox())!.y;
  await wraps.nth(1).scrollIntoViewIfNeeded();
  await wraps.nth(1).click();
  expect(await pressed()).toEqual(["false", "false"]);
  expect(await overflow()).toBeGreaterThan(0);
  expect(await top()).toBeGreaterThan(0);
  await page.reload();
  await openChatPanel(page);
  await expect.poll(pressed).toEqual(["false", "false"]);
  await wraps.first().click();
  expect(await overflow()).toBe(0);
});

test("a code block takes its final height as its lines arrive, before the reply ends", async ({ page, request }) => {
  await boot(page, request, [prompt, permission]);
  const conversationId = await page.locator("#chat-conversation-select").inputValue();
  const control = async (data: Record<string, unknown>) => expect((await request.post("/__e2e/chat", { data })).ok()).toBe(true);
  await control({ action: "status", conversationId, status: "running" });
  await control({ action: "item", conversationId, item: { id: "part:s", type: "assistant_message", createdAt: 4, markdown: "```ts\nexport" } });
  const pre = page.locator('[data-chat-item-id="part:s"] pre');
  const height = () => pre.evaluate(element => element.getBoundingClientRect().height);
  await expect(pre).toBeVisible();
  const opened = await height();
  await control({ action: "delta", conversationId, itemId: "part:s", delta: " const limit = retry();" });
  await expect(pre).toContainText("retry();");
  expect(await height()).toBe(opened);
  await control({ action: "delta", conversationId, itemId: "part:s", delta: `\nexport const longer = "${"words that go on ".repeat(12)}";\n\`\`\`\n\n| Check | Result |\n| --- | --- |\n| Types | Passed |` });
  const reply = page.locator('[data-chat-item-id="part:s"]');
  await expect(reply.locator("table")).toBeVisible();
  const streamed = await reply.evaluate(element => element.getBoundingClientRect().height);
  await control({ action: "status", conversationId, status: "completed" });
  await expect(reply.locator(".chat-code-wrap")).toBeVisible();
  expect(await reply.evaluate(element => element.getBoundingClientRect().height)).toBe(streamed);
});

test("a new conversation's opening line follows a change of model", async ({ page, request }) => {
  await boot(page, request, [prompt, permission]);
  await page.locator("#chat-new-conversation").click();
  const line = page.locator("#chat-state");
  await expect(line).toContainText("Started new conversation");
  await page.locator("#chat-configuration-trigger").click();
  const model = page.locator('.chat-configuration-model[aria-pressed="false"]').last();
  const name = await model.locator(".chat-configuration-model-name").textContent();
  await model.click();
  await expect(line).toContainText(name!);
  await expect(line).not.toContainText("chosen by");
});

test.describe("touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("a request's card, its rows and the code's Copy button are finger sized", async ({ page, request }) => {
    await boot(page, request, [prompt,
      { id: "tool:t", type: "tool", name: "bash", status: "completed", createdAt: 2, input: JSON.stringify({ command: "bun test" }), output: "ok" },
      { id: "part:a", type: "assistant_message", createdAt: 2, completedAt: 3, markdown: "```ts\nconst a = 1;\n```" }, permission]);
    for (const selector of [".chat-activity > summary", ".chat-code-copy"]) {
      const height = await page.locator(selector).first().evaluate(element => element.getBoundingClientRect().height);
      expect(height).toBeGreaterThanOrEqual(selector === ".chat-code-copy" ? 40 : 44);
    }
    const boxes = await Promise.all(["Allow once", "Reject", "Allow always"].map(name => page.getByRole("button", { name }).boundingBox()));
    for (const box of boxes) expect(box!.height).toBeGreaterThanOrEqual(44);
    // The lasting choice stands apart from the two that settle this request.
    const [once, reject, always] = boxes.map(box => box!);
    expect(always!.y > reject!.y ? 100 : always!.x - (reject!.x + reject!.width)).toBeGreaterThan(2 * (reject!.x - (once!.x + once!.width)));
    await page.getByRole("button", { name: "Allow once" }).tap();
    await expect(page.locator("#chat-timeline")).toBeFocused();
  });

  test("a code block's controls have a row above its first line, and a waiting card is amber", async ({ page, request }) => {
    await boot(page, request, [prompt,
      { id: "part:a", type: "assistant_message", createdAt: 2, completedAt: 3, markdown: `\`\`\`ts\nconst first = "${"long ".repeat(30)}";\nsecond();\n\`\`\`` }, permission]);
    const placed = await page.locator(".chat-assistant-content pre").first().evaluate(pre => {
      pre.scrollIntoView({ block: "center" });
      const range = document.createRange();
      range.selectNodeContents(pre.querySelector("code")!);
      const line = range.getClientRects()[0]!, controls = [...pre.querySelectorAll(".chat-code-wrap, .chat-code-copy")].map(control => control.getBoundingClientRect());
      const box = pre.getBoundingClientRect();
      return {
        heights: controls.map(control => control.height),
        gap: line.top - Math.max(...controls.map(control => control.bottom)),
        // Under each control's column, on the first line's text.
        hits: controls.map(control => !!document.elementFromPoint(Math.min(control.left + control.width / 2, box.right - 4), line.top + 2)?.closest("code")),
      };
    });
    for (const height of placed.heights) expect(height).toBeGreaterThanOrEqual(44);
    expect(placed.gap).toBeGreaterThanOrEqual(0);
    expect(placed.hits).toEqual([true, true]);

    const amber = await page.evaluate(() => {
      const probe = document.body.appendChild(document.createElement("i"));
      probe.style.color = "var(--attention)";
      const colour = getComputedStyle(probe).color;
      probe.remove();
      return colour;
    });
    await expect(page.locator(".chat-request").first()).toHaveCSS("border-top-color", amber);
  });

  test("the request pill does not flash when Chat comes back", async ({ page, request }) => {
    await boot(page, request, [prompt, permission]);
    const pill = page.locator("#chat-requests-jump");
    await expect(pill).toBeHidden();
    await pill.evaluate(element => {
      const seen = (window as unknown as { pillShown: number }); seen.pillShown = 0;
      new MutationObserver(() => { if (!(element as HTMLElement).hidden) seen.pillShown++; }).observe(element, { attributes: true, attributeFilter: ["hidden"] });
    });
    for (let round = 0; round < 3; round++) {
      await page.locator("#touch-tab-files").tap();
      await page.locator("#touch-tab-chat").tap();
      await expect(page.getByRole("button", { name: "Allow once" })).toBeVisible();
    }
    // Longer than the pill waits before it shows.
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => (window as unknown as { pillShown: number }).pillShown)).toBe(0);
  });
});

test("arrow keys pass \"Type your own answer\"; typing, Enter and a click go into its field", async ({ page, request }, testInfo) => {
  await boot(page, request, [prompt, question]);
  const card = page.locator('[data-chat-item-id="question:q1"]');
  const weekly = card.getByRole("radio", { name: /Weekly/ }), monthly = card.getByRole("radio", { name: /Monthly/ });
  const own = card.getByRole("radio", { name: "Type your own answer" });
  const field = card.locator("[data-question-custom-input]");
  await weekly.focus();
  await page.keyboard.press("Space");
  await page.keyboard.press("ArrowDown");
  await expect(monthly).toBeFocused();
  await page.keyboard.press("ArrowDown");
  // Chosen, its field shown, and the reader still in the group.
  await expect(own).toBeChecked();
  await expect(field).toBeVisible();
  await expect(own).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(weekly).toBeFocused();
  await expect(weekly).toBeChecked();
  await page.keyboard.press("ArrowUp");
  await expect(own).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(field).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(own).toBeFocused();
  // The first character typed is the answer's.
  await page.keyboard.type("Each quarter");
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("Each quarter");

  // Enter on the choice goes there too; on the empty field it says what is missing.
  await field.fill("");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  await expect(field).toBeFocused();
  await expect(card.locator("[data-question-missing]")).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(card.locator("[data-question-missing]")).toHaveText("Type your answer.");
  await expect(field).toBeFocused();
  await expect(field).toHaveAttribute("aria-invalid", "true");
  await expect(field).toHaveAccessibleDescription("Type your answer.");
  await captureScreenshot(page, testInfo, "chat-question-field-missing");
  await page.keyboard.type("Quarterly");
  await expect(card.locator("[data-question-missing]")).toHaveCount(0);
  await expect(field).not.toHaveAttribute("aria-invalid");

  await monthly.click();
  await own.click();
  await expect(field).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(card.locator(":scope > summary")).toContainText("Answered: Quarterly");
});

test("a question is declined, a permission rejected", async ({ page, request }) => {
  await boot(page, request, [prompt, question]);
  const card = page.locator('[data-chat-item-id="question:q1"]');
  await expect(card.getByRole("button", { name: "Reject" })).toHaveCount(0);
  await card.getByRole("button", { name: "Decline" }).click();
  await expect(card.locator(".chat-request-trace")).toHaveText("Declined");
});
