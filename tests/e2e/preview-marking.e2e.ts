// Marking the rendered preview for chat (add-html-view-and-agent-render,
// tasks 5.3 and 5.4): "Add to chat" beside a text selection and the element
// picker, in rendered Markdown, AsciiDoc and HTML, at desktop and touch
// sizes. Each adds one quote to the selected conversation's draft while the
// preview stays in front; with no conversation, the agent menu for a new one
// opens first. The picker keeps the page's own click handlers from running.

import type { APIRequestContext, Page } from "@playwright/test";

import { openChatPanel } from "./chat-helpers";
import { captureScreenshot } from "./evidence";
import { expect, standardBeforeEach, test } from "./fixtures";
import { openTreeFile } from "./tree-helpers";

const MD = "marking/notes.md";
const ADOC = "marking/guide.adoc";
const HTML = "marking/page.html";

// Line numbers matter: quotes name them.
const MD_TEXT = `# Marking notes

First paragraph line one
continues on line four.

Second paragraph.
`;

const ADOC_TEXT = `= Guide

== Setup

Install the tool first.
`;

// The page's own click handler on the heading records clicks; picking must
// not run it.
const HTML_TEXT = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Marking page</title></head>
<body>
<main>
<section class="pricing">
<h2 id="plans">Choose your plan</h2>
<p id="lede">Plans for every team.</p>
</section>
</main>
<p id="clicks">0</p>
<p><a id="details" href="details.html">Details</a></p>
<script>
document.getElementById("plans").addEventListener("click", () => {
  const clicks = document.getElementById("clicks");
  clicks.textContent = String(Number(clicks.textContent) + 1);
});
</script>
</body>
</html>
`;

// Reached by following a link inside the frame: quotes name this file.
const DETAILS = "marking/details.html";
const DETAILS_TEXT = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Details</title></head>
<body>
<h2 id="detail-head">Plan details</h2>
<p id="detail-text">Details of every plan.</p>
</body>
</html>
`;

const FIXTURES = { [MD]: MD_TEXT, [ADOC]: ADOC_TEXT, [HTML]: HTML_TEXT, [DETAILS]: DETAILS_TEXT };

const SIZES = [
  { name: "desktop", use: { viewport: { width: 1280, height: 900 }, hasTouch: false, isMobile: false } },
  { name: "touch", use: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } },
] as const;

async function control(request: APIRequestContext, body: Record<string, unknown>): Promise<unknown> {
  const response = await request.post("/__e2e/chat", { data: body });
  expect(response.ok()).toBe(true);
  return response.json();
}

// The chat and the frame-token mint take the workspace credential, which the
// Hub proxy brokers in production; the direct-child harness has no Hub, so
// the page promotes the session token to its cookie itself (as
// html-preview.e2e.ts does). Every test reloads afterwards, so the chat
// starts with it.
async function brokerWorkspaceCookie(page: Page, request: APIRequestContext): Promise<void> {
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  expect(await page.evaluate(async token => (await fetch("/api/auth", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }),
  })).ok, token)).toBe(true);
}

async function isTouch(page: Page): Promise<boolean> {
  return (await page.locator("html").getAttribute("data-ui-mode")) === "touch";
}

// Opens a file from the tree and lands on the preview, in either UI mode.
async function openFile(page: Page, path: string): Promise<void> {
  const touch = await isTouch(page);
  if (touch && (await page.locator("html").getAttribute("data-active-tab")) !== "files") await page.locator("#touch-tab-files").click();
  await openTreeFile(page, path);
  if (touch) {
    if ((await page.locator("html").getAttribute("data-active-tab")) !== "preview") await page.locator("#touch-tab-preview").click();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
  }
  await expect(page.locator("#preview-path")).toHaveText(path);
}

// Taps on touch, clicks on desktop.
async function press(page: Page, locator: ReturnType<Page["locator"]>): Promise<void> {
  if (await isTouch(page)) await locator.tap();
  else await locator.click();
}

// A seeded conversation, selected after a reload (the chat selects the
// newest), with `draft` typed into its composer.
async function selectSeededConversation(page: Page, request: APIRequestContext, draft: string): Promise<void> {
  await control(request, { action: "seed", title: "Marking", items: [] });
  await page.reload();
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  const touch = await isTouch(page);
  if (touch) await page.locator("#touch-tab-chat").click();
  else await openChatPanel(page);
  const input = page.locator("#chat-input");
  await expect(input).toBeEditable();
  await input.fill(draft);
  // The touch composer hides the tab bar while it has the focus.
  await input.blur();
  if (touch) await page.locator("#touch-tab-preview").click();
  else await page.locator("#chat-collapse").click();
}

// Selects `selector`'s text in this page (`frameSelector` absent) or in the
// preview frame.
async function selectText(page: Page, selector: string, inFrame = false): Promise<void> {
  const locator = inFrame ? page.frameLocator("#preview > iframe.uatu-html-frame").locator(selector) : page.locator(selector);
  await locator.evaluate(element => {
    const range = element.ownerDocument.createRange();
    range.selectNodeContents(element);
    const selection = element.ownerDocument.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
}

const draft = (page: Page) => page.locator("#chat-input");
const addButton = (page: Page) => page.locator("#preview-add-to-chat");
const confirmation = (page: Page) => page.locator("#preview-quote-confirmation");
const pickToggle = (page: Page) => page.locator("#preview-pick-toggle");
const frame = (page: Page) => page.frameLocator("#preview > iframe.uatu-html-frame");

async function conversationCount(request: APIRequestContext): Promise<number> {
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  const body = await request.get(`/api/chat/conversations?t=${encodeURIComponent(token)}`).then(response => response.json()) as { conversations: unknown[] };
  return body.conversations.length;
}

// The selection's text is the rendered text: the source line break is a space.
const MD_SELECTION_QUOTE = "In `marking/notes.md` lines 3–4 (`p`):\n> First paragraph line one continues on line four.";

for (const size of SIZES) {
  test.describe(`preview marking at ${size.name} size`, () => {
    test.use(size.use);

    test.beforeEach(async ({ page, request }) => {
      await standardBeforeEach(page, request, { extras: FIXTURES });
      await brokerWorkspaceCookie(page, request);
    });

    test.afterEach(async ({ request }) => {
      await request.post("/__e2e/reset");
    });

    test("Add to chat quotes a Markdown selection into the selected conversation's draft and offers to open Chat", async ({ page, request }, testInfo) => {
      await selectSeededConversation(page, request, "Please review:");
      await openFile(page, MD);
      const touch = await isTouch(page);

      const paragraph = page.locator("#preview p", { hasText: "First paragraph" });
      if (touch) await selectText(page, "#preview p:first-of-type");
      else await paragraph.click({ clickCount: 3 });
      await expect(addButton(page)).toBeVisible();
      // Placed beside the selection.
      const buttonBox = (await addButton(page).boundingBox())!;
      const paragraphBox = (await paragraph.boundingBox())!;
      expect(Math.abs(buttonBox.y - (paragraphBox.y + paragraphBox.height))).toBeLessThan(80);
      await captureScreenshot(page, testInfo, `preview-marking-add-to-chat-${size.name}`);

      await press(page, addButton(page));
      await expect(confirmation(page)).toBeVisible();
      await expect(addButton(page)).toBeHidden();
      await expect(draft(page)).toHaveValue(`Please review:\n\n${MD_SELECTION_QUOTE}\n\n`);
      // The preview stays in front.
      if (touch) await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
      else await expect(page.locator("html")).toHaveAttribute("data-chat-panel", "collapsed");
      await expect(page.locator("#preview p", { hasText: "First paragraph" })).toBeVisible();
      // The selection was consumed, so the action does not offer itself again.
      expect(await page.evaluate(() => document.getSelection()?.isCollapsed ?? true)).toBe(true);
      await expect(addButton(page)).toBeHidden();
      await captureScreenshot(page, testInfo, `preview-marking-confirmation-${size.name}`);

      const open = confirmation(page).getByRole("button", { name: touch ? "Show Chat" : "Open chat" });
      await press(page, open);
      if (touch) await expect(page.locator("html")).toHaveAttribute("data-active-tab", "chat");
      else await expect(page.locator("html")).toHaveAttribute("data-chat-panel", "open");
      await expect(draft(page)).toBeVisible();
      // The caret is after the quote, ready for a note.
      expect(await draft(page).evaluate((input: HTMLTextAreaElement) => [input.selectionStart, input.value.length])).toEqual([
        `Please review:\n\n${MD_SELECTION_QUOTE}\n\n`.length, `Please review:\n\n${MD_SELECTION_QUOTE}\n\n`.length,
      ]);
    });

    test("Add to chat quotes a selection in rendered HTML through the frame bridge", async ({ page, request }) => {
      await selectSeededConversation(page, request, "");
      await openFile(page, HTML);
      await expect(frame(page).locator("#plans")).toBeVisible();

      await selectText(page, "#lede", true);
      await expect(addButton(page)).toBeVisible();
      // Positioned from the bridge's report, over the frame.
      const frameBox = (await page.locator("#preview > iframe.uatu-html-frame").boundingBox())!;
      const buttonBox = (await addButton(page).boundingBox())!;
      expect(buttonBox.y).toBeGreaterThan(frameBox.y);
      expect(buttonBox.y).toBeLessThan(frameBox.y + 200);

      await press(page, addButton(page));
      await expect(confirmation(page)).toBeVisible();
      await expect(draft(page)).toHaveValue("In `marking/page.html` line 8 (`p#lede`):\n> Plans for every team.\n\n");
    });

    test("after following a link inside the frame, quotes name the page now shown", async ({ page, request }) => {
      await selectSeededConversation(page, request, "");
      await openFile(page, HTML);
      await press(page, frame(page).locator("#details"));
      await expect(frame(page).locator("#detail-text")).toBeVisible();
      // The sidebar still selects the page the preview opened.
      await expect(page.locator("#preview-path")).toHaveText(HTML);

      await selectText(page, "#detail-text", true);
      await press(page, addButton(page));
      await expect(confirmation(page)).toBeVisible();
      await expect(draft(page)).toHaveValue("In `marking/details.html` line 6 (`p#detail-text`):\n> Details of every plan.\n\n");

      await press(page, pickToggle(page));
      await expect(frame(page).locator("uatu-picker-overlay")).toHaveCount(1);
      const head = frame(page).locator("#detail-head");
      if (await isTouch(page)) {
        await head.tap();
        await page.locator("#preview-pick-confirm").getByRole("button", { name: "Add to chat" }).tap();
      } else {
        await head.hover();
        await head.click();
      }
      await expect(draft(page)).toHaveValue(/In `marking\/details\.html` line 5 \(`h2#detail-head`\):\n> Plan details\n\n$/);
    });

    test("with no conversation, Add to chat opens the agent menu; dismissing adds nothing, choosing creates the conversation with the quote", async ({ page, request }, testInfo) => {
      await control(request, { action: "agents", count: 2 });
      await page.reload();
      await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
      await openFile(page, MD);
      const touch = await isTouch(page);
      expect(await conversationCount(request)).toBe(0);

      await selectText(page, "#preview p:first-of-type");
      await press(page, addButton(page));
      const menu = page.locator("#chat-agent-menu");
      await expect(menu).toBeVisible();
      // The default (last used, else first) agent is preselected.
      await expect(menu.locator(".chat-agent-menu__item.is-default")).toBeFocused();
      await captureScreenshot(page, testInfo, `preview-marking-agent-menu-${size.name}`);

      // Dismissed: nothing is created or added.
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
      await expect(confirmation(page)).toBeHidden();
      expect(await conversationCount(request)).toBe(0);
      await expect(draft(page)).toHaveValue("");

      await selectText(page, "#preview p:first-of-type");
      await press(page, addButton(page));
      await expect(menu).toBeVisible();
      await press(page, menu.getByRole("menuitem", { name: /Claude Code/ }));
      await expect(confirmation(page)).toBeVisible();
      await expect.poll(() => conversationCount(request)).toBe(1);
      await expect(draft(page)).toHaveValue(`${MD_SELECTION_QUOTE}\n\n`);
      if (touch) await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
      await expect(page.locator("#preview-path")).toHaveText(MD);
    });

    test("the element picker quotes a Markdown element without running the page's click handlers; Escape cancels", async ({ page, request }, testInfo) => {
      await selectSeededConversation(page, request, "");
      await openFile(page, MD);
      const touch = await isTouch(page);
      const heading = page.locator("#preview h1", { hasText: "Marking notes" });
      await heading.evaluate(element => {
        (window as unknown as { __headingClicks: number }).__headingClicks = 0;
        element.addEventListener("click", () => { (window as unknown as { __headingClicks: number }).__headingClicks += 1; });
      });

      // Escape cancels without adding anything.
      await press(page, pickToggle(page));
      await expect(pickToggle(page)).toHaveAttribute("aria-pressed", "true");
      await page.keyboard.press("Escape");
      await expect(pickToggle(page)).toHaveAttribute("aria-pressed", "false");
      await expect(page.locator("uatu-picker-overlay")).toHaveCount(0);
      await expect(draft(page)).toHaveValue("");

      await press(page, pickToggle(page));
      if (touch) {
        await heading.tap();
        const bar = page.locator("#preview-pick-confirm");
        await expect(bar).toBeVisible();
        await expect(bar.locator(".preview-pick-confirm__label")).toHaveText("h1");
        await expect(page.locator("uatu-picker-overlay .label")).toHaveText("h1");
        await captureScreenshot(page, testInfo, `preview-marking-picker-confirm-${size.name}`);
        await bar.getByRole("button", { name: "Add to chat" }).tap();
      } else {
        await heading.hover();
        await expect(page.locator("uatu-picker-overlay .label")).toHaveText("h1");
        await captureScreenshot(page, testInfo, `preview-marking-picker-hover-${size.name}`);
        await heading.click();
      }
      await expect(pickToggle(page)).toHaveAttribute("aria-pressed", "false");
      await expect(draft(page)).toHaveValue("In `marking/notes.md` line 1 (`h1`):\n> Marking notes\n\n");
      expect(await page.evaluate(() => (window as unknown as { __headingClicks: number }).__headingClicks)).toBe(0);
      // Picking is over: the page's handler runs again.
      await press(page, heading);
      expect(await page.evaluate(() => (window as unknown as { __headingClicks: number }).__headingClicks)).toBe(1);
    });

    test("the element picker quotes an AsciiDoc block with its lines", async ({ page, request }) => {
      await selectSeededConversation(page, request, "");
      await openFile(page, ADOC);
      const paragraph = page.locator("#preview p", { hasText: "Install the tool first." });
      await expect(paragraph).toBeVisible();
      await press(page, pickToggle(page));
      if (await isTouch(page)) {
        await paragraph.tap();
        await page.locator("#preview-pick-confirm").getByRole("button", { name: "Add to chat" }).tap();
      } else {
        await paragraph.click();
      }
      await expect(draft(page)).toHaveValue(/^In `marking\/guide\.adoc` lines? 5(–\d+)? \(`[^`]*p`\):\n> Install the tool first\.\n\n$/);
    });

    test("the element picker quotes an HTML element through the bridge, and the page's click handler does not run", async ({ page, request }, testInfo) => {
      await selectSeededConversation(page, request, "Fix this:");
      await openFile(page, HTML);
      const plans = frame(page).locator("#plans");
      await expect(plans).toBeVisible();
      const touch = await isTouch(page);

      // Escape cancels in the page too.
      await press(page, pickToggle(page));
      await expect(pickToggle(page)).toHaveAttribute("aria-pressed", "true");
      await expect(frame(page).locator("uatu-picker-overlay")).toHaveCount(1);
      await page.keyboard.press("Escape");
      await expect(pickToggle(page)).toHaveAttribute("aria-pressed", "false");
      await expect(frame(page).locator("uatu-picker-overlay")).toHaveCount(0);

      await press(page, pickToggle(page));
      await expect(frame(page).locator("uatu-picker-overlay")).toHaveCount(1);
      if (touch) {
        await plans.tap();
        await expect(frame(page).locator("uatu-picker-overlay .label")).toHaveText("h2#plans");
        const bar = page.locator("#preview-pick-confirm");
        await expect(bar.locator(".preview-pick-confirm__label")).toHaveText("h2#plans");
        await captureScreenshot(page, testInfo, `preview-marking-html-picker-confirm-${size.name}`);
        await bar.getByRole("button", { name: "Add to chat" }).tap();
      } else {
        await plans.hover();
        await expect(frame(page).locator("uatu-picker-overlay .label")).toHaveText("h2#plans");
        await captureScreenshot(page, testInfo, `preview-marking-html-picker-hover-${size.name}`);
        await plans.click();
      }
      await expect(draft(page)).toHaveValue("Fix this:\n\nIn `marking/page.html` line 7 (`h2#plans`):\n> Choose your plan\n\n");
      await expect(pickToggle(page)).toHaveAttribute("aria-pressed", "false");
      await expect(frame(page).locator("uatu-picker-overlay")).toHaveCount(0);
      await expect(frame(page).locator("#clicks")).toHaveText("0");
      // Picking is over: the page's handler runs again.
      await press(page, plans);
      await expect(frame(page).locator("#clicks")).toHaveText("1");
    });
  });
}
