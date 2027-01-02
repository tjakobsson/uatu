// Marking the rendered preview for chat (add-html-view-and-agent-render,
// tasks 5.3, 5.4 and 5.8): "Add to chat" beside a text selection and the
// element picker, in rendered Markdown, AsciiDoc and HTML, at desktop and
// touch sizes. Each attaches one quote to the selected conversation's draft
// (a chip beside the typed text, which stays as typed) while the preview
// stays in front; with no conversation, the agent menu for a new
// one opens first. The picker keeps the page's own click handlers from
// running; its clicks, taps and drawn boxes build up a set of elements that
// the confirm bar adds as one combined quote. While it is on, a one-finger
// drag still scrolls, by the picker rather than the browser (the picking area
// is `touch-action: none` on touch, so iOS Safari cannot take the touch for
// its own pan) with a fling after the lift; a finger draws a box after a long
// press, and a box dragged to the viewport's edge scrolls it.

import fs from "node:fs/promises";
import type { APIRequestContext, Page } from "@playwright/test";

import { openChatPanel } from "./chat-helpers";
import { captureScreenshot } from "./evidence";
import { workspacePath } from "./config";
import { expect, standardBeforeEach, test } from "./fixtures";
import { DUO, onDisplay, pageScrollTop, type Display } from "./foldable-helpers";
import { centreMiss, expectTouchTarget } from "./touch-target-helpers";
import { openTreeFile } from "./tree-helpers";

const MD = "marking/notes.md";
const ADOC = "marking/guide.adoc";
const HTML = "marking/page.html";

// Line numbers matter: quotes name them.
const MD_TEXT = `# Marking notes

First paragraph line one
continues on line four.

Second paragraph.

- Apple
- Banana

Closing line.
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

// For boxes drawn over rendered HTML: a list of two items between a heading
// and two paragraphs.
const BOX = "marking/box.html";
const BOX_TEXT = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Box</title></head>
<body>
<h1 id="title">Pricing</h1>
<ul id="tiers">
<li>Free</li>
<li>Team</li>
</ul>
<p id="note">Prices in euros.</p>
<p id="footer">Footer text.</p>
</body>
</html>
`;

// A box started in the middle of a paragraph: the paragraphs it covers by
// half or more are marked, the heading it only brushes is not.
const MID = "marking/mid.html";
const MID_TEXT = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Mid</title></head>
<body>
<h1 id="head">Heading</h1>
<p id="one">First paragraph, long enough to wrap over a few lines at a narrow width so that its middle is well away from its edges.</p>
<p id="two">Second paragraph, also long enough to wrap over a few lines at a narrow width so that a box can end inside it.</p>
<p id="three">Third paragraph that the box never reaches.</p>
</body>
</html>
`;

// Long enough to scroll at both sizes.
const LONG = "marking/long.md";
const LONG_TEXT = `# Long notes\n\n${Array.from({ length: 60 }, (_, index) => `Paragraph ${index + 1} of the long notes.`).join("\n\n")}\n`;

// The same in rendered HTML, scrolled inside the frame.
const LONG_HTML = "marking/long.html";
const LONG_HTML_TEXT = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Long</title></head>
<body>
${Array.from({ length: 60 }, (_, index) => `<p id="p${index + 1}">Paragraph ${index + 1} of the long page.</p>`).join("\n")}
</body>
</html>
`;

// Blocks taller than half the desktop viewport, for edge scrolling: the
// second starts below the first screen.
const TALL = "marking/tall.md";
const tallBlock = (name: string) => `\`\`\`text\n${Array.from({ length: 34 }, (_, index) => `block ${name} line ${index + 1}`).join("\n")}\n\`\`\``;
const TALL_TEXT = `# Tall notes\n\nStart here.\n\n${["one", "two", "three", "four"].map(tallBlock).join("\n\n")}\n`;
const TALL_HTML = "marking/tall.html";
const TALL_HTML_TEXT = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Tall</title></head>
<body>
<p id="start">Start here.</p>
${["one", "two", "three", "four"].map(name => `<div id="${name}" style="height: 900px; border: 1px solid #ccc">Block ${name}.</div>`).join("\n")}
</body>
</html>
`;

// The same page scrolling smoothly: a page's `scroll-behavior: smooth` must
// not slow or stop the picker's own scrolling.
const SMOOTH_HTML = "marking/smooth.html";
const SMOOTH_HTML_TEXT = TALL_HTML_TEXT.replace("<title>Tall</title>", "<title>Smooth</title><style>html { scroll-behavior: smooth; }</style>");

// A code block whose one line is far wider than any pane: its string
// token's highlight span reaches past Preview's side.
const WIDE = "marking/wide.md";
const WIDE_TEXT = `# Wide notes\n\nBefore the code.\n\n\`\`\`js\nconst wide = "${"wide token ".repeat(80)}";\n\`\`\`\n\nAfter the code.\n`;

// A list nested deep enough that its innermost item's element path is wider
// than a narrow Preview pane.
const DEEP = "marking/deep.md";
const DEEP_TEXT = `# Deep notes\n\n${Array.from({ length: 7 }, (_, depth) => `${"  ".repeat(depth)}- level ${depth + 1}`).join("\n")}\n`;

const FIXTURES = {
  [SMOOTH_HTML]: SMOOTH_HTML_TEXT, [WIDE]: WIDE_TEXT, [DEEP]: DEEP_TEXT,
  [MD]: MD_TEXT, [ADOC]: ADOC_TEXT, [HTML]: HTML_TEXT, [DETAILS]: DETAILS_TEXT, [BOX]: BOX_TEXT, [MID]: MID_TEXT, [LONG]: LONG_TEXT,
  [LONG_HTML]: LONG_HTML_TEXT, [TALL]: TALL_TEXT, [TALL_HTML]: TALL_HTML_TEXT,
};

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
// The draft's quote attachments: their chips, and the quote each one sends.
const quoteChips = (page: Page) => page.locator("#chat-attachments .chat-quote-chip");
const stagedQuotes = (page: Page) => quoteChips(page).evaluateAll(chips => chips.map(chip => chip.getAttribute("data-chat-quote")));
const addButton = (page: Page) => page.locator("#preview-add-to-chat");
const confirmation = (page: Page) => page.locator("#preview-quote-confirmation");
const pickToggle = (page: Page) => page.locator("#preview-pick-toggle");
const pickBar = (page: Page) => page.locator("#preview-pick-confirm");
const pickLabel = (page: Page) => pickBar(page).locator(".preview-pick-confirm__label");
const frame = (page: Page) => page.frameLocator("#preview > iframe.uatu-html-frame");

// Adds the marked set through the confirm bar.
async function addMarked(page: Page, name: string | RegExp = "Add to chat"): Promise<void> {
  await press(page, pickBar(page).getByRole("button", { name }));
}

type Point = { x: number; y: number };

// The picker's long-press mark, in this page or in the preview frame.
const pressMark = (page: Page, inFrame: boolean) => (inFrame ? frame(page) : page).locator("uatu-picker-overlay .press");

// One finger, with real touch input: `hold` waits for the picker's long-press
// mark before moving.
async function touchGesture(page: Page, from: Point, to: Point | null, options: { hold?: boolean; inFrame?: boolean } = {}): Promise<void> {
  const steps = 8;
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [from] });
    if (options.hold) await expect(pressMark(page, options.inFrame ?? false)).toBeVisible();
    if (to) {
      for (let step = 1; step <= steps; step++) {
        const point = { x: from.x + ((to.x - from.x) * step) / steps, y: from.y + ((to.y - from.y) * step) / steps };
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [point] });
      }
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await cdp.detach();
  }
}

// Draws a box from `from` to `to`: a mouse drag, or on touch a long press and
// then a one-finger drag.
async function drag(page: Page, from: Point, to: Point, inFrame = false): Promise<void> {
  if (await isTouch(page)) {
    await touchGesture(page, from, to, { hold: true, inFrame });
    return;
  }
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await page.mouse.up();
}

// How far the preview frame's page is scrolled.
const frameScroll = (page: Page) => frame(page).locator("body").evaluate(() => window.scrollY);

// Waits for a touch scroll's fling to end: a tap during one only stops it.
async function scrollSettled(read: () => Promise<number>): Promise<void> {
  let last = Number.NaN;
  await expect.poll(async () => {
    const now = await read();
    const settled = now === last;
    last = now;
    return settled;
  }, { intervals: [150] }).toBe(true);
}

// How far the preview is scrolled: the preview shell on desktop, the page in
// touch mode.
const previewScroll = (page: Page) => page.evaluate(() => (document.querySelector(".preview-shell")?.scrollTop ?? 0) + (document.scrollingElement?.scrollTop ?? 0));

// A one-finger flick while picking: the picker scrolls the content with the
// finger (`read` grows) and flings on after the lift.
async function pickingFlick(page: Page, from: Point, to: Point, read: () => Promise<number>): Promise<void> {
  const before = await read();
  await touchGesture(page, from, to);
  const atLift = await read();
  expect(atLift).toBeGreaterThan(before);
  await expect.poll(read, { message: "the scroll flings on after the lift" }).toBeGreaterThan(atLift);
  await scrollSettled(read);
}

// The rendered Markdown's picking area (the rendered pane, or the preview).
const markdownRoot = (page: Page) => page.locator("#preview > .preview-pane-rendered").or(page.locator("#preview:not(:has(> .preview-pane-rendered))"));

// The text of every user message the (only) conversation's agent received,
// as its own history keeps them.
async function receivedPrompts(request: APIRequestContext): Promise<string[]> {
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  const t = encodeURIComponent(token);
  const list = await request.get(`/api/chat/conversations?t=${t}`).then(response => response.json()) as { conversations: Array<{ id: string }> };
  const id = list.conversations[0]?.id;
  if (!id) return [];
  const snapshot = await request.get(`/api/chat/conversations/${encodeURIComponent(id)}?t=${t}`).then(response => response.json()) as { items: Array<{ type: string; text?: string }> };
  return snapshot.items.filter(item => item.type === "user_message").map(item => item.text ?? "");
}

// The chat in front: the Chat tab in touch mode, the open panel on desktop.
async function showChat(page: Page): Promise<void> {
  if (await isTouch(page)) {
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "chat");
  } else await openChatPanel(page);
}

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
      // A quote attachment; the typed text stays as typed.
      await expect.poll(() => stagedQuotes(page)).toEqual([MD_SELECTION_QUOTE]);
      await expect(draft(page)).toHaveValue("Please review:");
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
      // The chip names the file and the place.
      await expect(page.getByRole("button", { name: "Quote from notes.md, lines 3–4 (p)", exact: true })).toBeVisible();
    });

    test("Add to chat pressed right after the Markdown selection changed quotes and clears the selection shown now", async ({ page, request }) => {
      await selectSeededConversation(page, request, "Please review:");
      await openFile(page, MD);
      await selectText(page, "#preview p:first-of-type");
      await expect(addButton(page)).toBeVisible();
      // Another paragraph is selected and the button pressed at once, before
      // the debounced selection report has caught up.
      await page.evaluate(() => {
        const second = [...document.querySelectorAll("#preview p")].find(p => p.textContent?.includes("Second paragraph"))!;
        const range = document.createRange();
        range.selectNodeContents(second);
        const selection = document.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
        document.querySelector<HTMLButtonElement>("#preview-add-to-chat")!.click();
      });
      await expect.poll(() => stagedQuotes(page)).toEqual(["In `marking/notes.md` line 6 (`p`):\n> Second paragraph."]);
      expect(await page.evaluate(() => document.getSelection()?.isCollapsed ?? true)).toBe(true);
    });

    test("Add to chat quotes a selection in rendered HTML through the frame bridge", async ({ page, request }) => {
      await selectSeededConversation(page, request, "");
      await openFile(page, HTML);
      await expect(frame(page).locator("#plans")).toBeVisible();

      if (await isTouch(page)) await selectText(page, "#lede", true);
      else await frame(page).locator("#lede").click({ clickCount: 3 });
      await expect(addButton(page)).toBeVisible();
      // Positioned from the bridge's report, over the frame.
      const frameBox = (await page.locator("#preview > iframe.uatu-html-frame").boundingBox())!;
      const buttonBox = (await addButton(page).boundingBox())!;
      expect(buttonBox.y).toBeGreaterThan(frameBox.y);
      expect(buttonBox.y).toBeLessThan(frameBox.y + 200);

      await press(page, addButton(page));
      await expect(confirmation(page)).toBeVisible();
      await expect.poll(() => stagedQuotes(page)).toEqual(["In `marking/page.html` line 8 (`p#lede`):\n> Plans for every team."]);
      await expect(draft(page)).toHaveValue("");
      // The quoted selection no longer stays highlighted in the frame, and
      // the action does not offer itself again.
      await expect.poll(() => frame(page).locator("body").evaluate(() => document.getSelection()?.isCollapsed ?? true)).toBe(true);
      await page.waitForTimeout(400);
      await expect(addButton(page)).toBeHidden();
    });

    test("the confirmation offers to open the chat only while the chat is not in front", async ({ page, request }) => {
      await selectSeededConversation(page, request, "");
      const touch = await isTouch(page);
      if (!touch) await openChatPanel(page);
      await openFile(page, MD);
      await selectText(page, "#preview p:first-of-type");
      await press(page, addButton(page));
      await expect(confirmation(page)).toBeVisible();
      await expect(confirmation(page)).toContainText("Added to chat");
      await expect.poll(() => stagedQuotes(page)).toEqual([MD_SELECTION_QUOTE]);
      const action = confirmation(page).locator(".preview-quote-confirmation__action");
      if (touch) {
        // The Chat tab is behind the Preview: the way there is offered.
        await expect(action).toBeVisible();
        await expect(action).toHaveText("Show Chat");
      } else {
        // The chat panel is open beside the preview: no "Open chat".
        await expect(page.locator("html")).toHaveAttribute("data-chat-panel", "open");
        await expect(action).toBeHidden();
        await expect(quoteChips(page)).toBeVisible();
        // With the panel collapsed again, the next add offers it.
        await page.locator("#chat-collapse").click();
        await selectText(page, "#preview p:nth-of-type(2)");
        await press(page, addButton(page));
        await expect(action).toBeVisible();
        await expect(action).toHaveText("Open chat");
      }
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
      await expect.poll(() => stagedQuotes(page)).toEqual(["In `marking/details.html` line 6 (`p#detail-text`):\n> Details of every plan."]);

      await press(page, pickToggle(page));
      await expect(frame(page).locator("uatu-picker-overlay")).toHaveCount(1);
      await press(page, frame(page).locator("#detail-head"));
      await expect(pickLabel(page)).toHaveText("h2#detail-head");
      await addMarked(page);
      await expect.poll(() => stagedQuotes(page)).toEqual([
        "In `marking/details.html` line 6 (`p#detail-text`):\n> Details of every plan.",
        "In `marking/details.html` line 5 (`h2#detail-head`):\n> Plan details",
      ]);
    });

    test("while the chat loads, the first Add to chat opens the agent menu at once with a loading row that a press elsewhere keeps", async ({ page, request }, testInfo) => {
      await control(request, { action: "agents", count: 2 });
      // Hold the chat's agent list: the chat stays loading until released.
      let release!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      await page.route(url => url.pathname.endsWith("/api/chat/status"), async route => {
        await released;
        await route.continue();
      });
      try {
        await page.reload();
        await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
        await openFile(page, MD);
        const menu = page.locator("#chat-agent-menu");
        const loading = menu.locator(".chat-agent-menu__loading");

        // Cancel ends the wait and adds nothing.
        await selectText(page, "#preview p:first-of-type");
        await press(page, addButton(page));
        await expect(loading).toBeVisible({ timeout: 1_000 });
        await expect(loading).toContainText("Loading chat…");
        await expect(menu).toHaveAttribute("aria-busy", "true");
        if (await isTouch(page)) await expectTouchTarget(loading.getByRole("button", { name: "Cancel" }), "Cancel");
        await captureScreenshot(page, testInfo, `preview-marking-agent-menu-loading-${size.name}`);
        await press(page, loading.getByRole("button", { name: "Cancel" }));
        await expect(menu).toHaveCount(0);
        await expect(confirmation(page)).toBeHidden();

        // A press elsewhere while it loads keeps the waiting add.
        await selectText(page, "#preview p:first-of-type");
        await press(page, addButton(page));
        await expect(loading).toBeVisible({ timeout: 1_000 });
        await press(page, page.locator("#preview-title"));
        await page.waitForTimeout(300);
        await expect(loading).toBeVisible();

        // Loaded: the same menu fills in place with the agents.
        release();
        await expect(menu.locator(".chat-agent-menu__item.is-default")).toBeFocused();
        await expect(loading).toHaveCount(0);
        await expect(menu).not.toHaveAttribute("aria-busy", "true");
        await press(page, menu.getByRole("menuitem", { name: /Claude Code/ }));
        await expect(confirmation(page)).toBeVisible();
        await expect.poll(() => conversationCount(request)).toBe(1);
        await expect.poll(() => stagedQuotes(page)).toEqual([MD_SELECTION_QUOTE]);
      } finally {
        release();
        await page.unrouteAll({ behavior: "ignoreErrors" });
      }
    });

    test("near the bottom of Preview, the agent menu opens where it fits, while loading and once filled", async ({ page, request }) => {
      await control(request, { action: "agents", count: 2 });
      let release!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      await page.route(url => url.pathname.endsWith("/api/chat/status"), async route => {
        await released;
        await route.continue();
      });
      try {
        await page.reload();
        await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
        await openFile(page, LONG);
        const paragraph = page.locator("#preview p").nth(29);
        // The selection sits at the bottom of what Preview shows (above the
        // touch tab bar).
        const selectAtBottom = async () => {
          await paragraph.evaluate(element => {
            const tabBar = document.querySelector("#touch-tab-bar");
            const bar = tabBar && getComputedStyle(tabBar).display !== "none" ? tabBar.getBoundingClientRect().top : innerHeight;
            element.scrollIntoView({ block: "end" });
            const gap = bar - 8 - element.getBoundingClientRect().bottom;
            const scroller = document.querySelector(".preview-shell");
            if (scroller && scroller.scrollHeight > scroller.clientHeight) scroller.scrollBy(0, -gap);
            else document.scrollingElement?.scrollBy(0, -gap);
          });
          await selectText(page, "#preview p:nth-of-type(30)");
          await expect(addButton(page)).toBeVisible();
        };
        const menu = page.locator("#chat-agent-menu");
        const loading = menu.locator(".chat-agent-menu__loading");
        const cancel = loading.getByRole("button", { name: "Cancel" });

        await selectAtBottom();
        await press(page, addButton(page));
        await expect(loading).toBeVisible({ timeout: 1_000 });
        expect(await centreMiss(cancel)).toBeNull();
        await press(page, cancel);
        await expect(menu).toHaveCount(0);

        await selectAtBottom();
        await press(page, addButton(page));
        await expect(loading).toBeVisible({ timeout: 1_000 });
        release();
        const items = menu.getByRole("menuitem");
        await expect(items).toHaveCount(2);
        for (const item of await items.all()) expect(await centreMiss(item)).toBeNull();
        await page.keyboard.press("Escape");
        await expect(menu).toHaveCount(0);
      } finally {
        release();
        await page.unrouteAll({ behavior: "ignoreErrors" });
      }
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

      // Dismissed: nothing is created or added, and the selection is kept
      // for another try.
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
      await expect(confirmation(page)).toBeHidden();
      expect(await conversationCount(request)).toBe(0);
      await expect(quoteChips(page)).toHaveCount(0);
      expect(await page.evaluate(() => document.getSelection()?.toString().trim())).toBe("First paragraph line one continues on line four.");

      await selectText(page, "#preview p:first-of-type");
      await press(page, addButton(page));
      await expect(menu).toBeVisible();
      await press(page, menu.getByRole("menuitem", { name: /Claude Code/ }));
      await expect(confirmation(page)).toBeVisible();
      await expect.poll(() => conversationCount(request)).toBe(1);
      await expect.poll(() => stagedQuotes(page)).toEqual([MD_SELECTION_QUOTE]);
      await expect(draft(page)).toHaveValue("");
      if (touch) await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
      await expect(page.locator("#preview-path")).toHaveText(MD);
    });

    test("in rendered HTML, a dismissed agent menu keeps the frame's selection; a quote that is added clears it", async ({ page, request }) => {
      await control(request, { action: "agents", count: 2 });
      await page.reload();
      await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
      await openFile(page, HTML);
      await expect(frame(page).locator("#plans")).toBeVisible();
      const frameSelection = () => frame(page).locator("body").evaluate(() => document.getSelection()?.toString().trim() ?? "");

      await selectText(page, "#lede", true);
      await press(page, addButton(page));
      const menu = page.locator("#chat-agent-menu");
      await expect(menu).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
      await expect(quoteChips(page)).toHaveCount(0);
      // Nothing was added: the selection is still there.
      expect(await frameSelection()).toBe("Plans for every team.");

      await selectText(page, "#lede", true);
      await press(page, addButton(page));
      await expect(menu).toBeVisible();
      await press(page, menu.getByRole("menuitem", { name: /Claude Code/ }));
      await expect.poll(() => stagedQuotes(page)).toEqual(["In `marking/page.html` line 8 (`p#lede`):\n> Plans for every team."]);
      await expect.poll(frameSelection).toBe("");
    });

    test("in rendered HTML, text selected while a quote is being added stays selected once the quote is taken", async ({ page, request }) => {
      await control(request, { action: "agents", count: 2 });
      await page.reload();
      await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
      await openFile(page, HTML);
      await expect(frame(page).locator("#plans")).toBeVisible();
      const frameSelection = () => frame(page).locator("body").evaluate(() => document.getSelection()?.toString().trim() ?? "");

      await selectText(page, "#lede", true);
      await press(page, addButton(page));
      const menu = page.locator("#chat-agent-menu");
      await expect(menu).toBeVisible();
      // While the agent menu holds the add, the user selects other text. Its
      // report has not reached the host when the add completes (held back
      // here, as a slow report would be).
      await frame(page).locator("body").evaluate(() => {
        window.addEventListener("selectionchange", event => event.stopImmediatePropagation(), true);
      });
      await selectText(page, "#plans", true);
      await press(page, menu.getByRole("menuitem", { name: /Claude Code/ }));
      await expect.poll(() => stagedQuotes(page)).toEqual(["In `marking/page.html` line 8 (`p#lede`):\n> Plans for every team."]);
      // The quoted selection is gone; the newer one is not the host's to clear.
      await page.waitForTimeout(400);
      expect(await frameSelection()).toBe("Choose your plan");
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
      await expect(quoteChips(page)).toHaveCount(0);

      await press(page, pickToggle(page));
      // The confirm bar shows from the start, with nothing to add yet.
      await expect(pickBar(page)).toBeVisible();
      await expect(pickLabel(page)).toHaveText(touch ? "Tap, or long-press and drag a box" : "Click elements or drag a box");
      await expect(pickBar(page).getByRole("button", { name: "Add to chat" })).toBeDisabled();
      if (!touch) {
        await heading.hover();
        await expect(page.locator("uatu-picker-overlay .label")).toHaveText("h1");
        await captureScreenshot(page, testInfo, `preview-marking-picker-hover-${size.name}`);
      }
      await press(page, heading);
      // Marked, not added: picking goes on until the bar adds it.
      await expect(pickLabel(page)).toHaveText("h1");
      await expect(page.locator("uatu-picker-overlay .mark")).toHaveCount(1);
      await expect(pickToggle(page)).toHaveAttribute("aria-pressed", "true");
      await expect(quoteChips(page)).toHaveCount(0);
      if (touch) await expect(page.locator("uatu-picker-overlay .label")).toHaveText("h1");
      await captureScreenshot(page, testInfo, `preview-marking-picker-confirm-${size.name}`);
      await addMarked(page);
      await expect(pickToggle(page)).toHaveAttribute("aria-pressed", "false");
      await expect(pickBar(page)).toBeHidden();
      await expect.poll(() => stagedQuotes(page)).toEqual(["In `marking/notes.md` line 1 (`h1`):\n> Marking notes"]);
      expect(await page.evaluate(() => (window as unknown as { __headingClicks: number }).__headingClicks)).toBe(0);
      // Picking is over: the page's handler runs again.
      await press(page, heading);
      expect(await page.evaluate(() => (window as unknown as { __headingClicks: number }).__headingClicks)).toBe(1);
    });

    test("while picking, Escape in the chat composer stays the composer's; Escape in Preview ends picking", async ({ page, request }) => {
      await selectSeededConversation(page, request, "");
      const touch = await isTouch(page);
      for (const path of [MD, HTML]) {
        await openFile(page, path);
        if (path === HTML) await expect(frame(page).locator("#plans")).toBeVisible();
        await press(page, pickToggle(page));
        await expect(pickToggle(page)).toHaveAttribute("aria-pressed", "true");
        await press(page, path === HTML ? frame(page).locator("#plans") : page.locator("#preview h1"));
        await expect(pickLabel(page)).toHaveText(path === HTML ? /h2/ : /h1/);

        await showChat(page);
        const input = draft(page);
        await input.evaluate(element => {
          (window as unknown as { __composerEscapes: number }).__composerEscapes = 0;
          element.addEventListener("keydown", event => {
            if ((event as KeyboardEvent).key === "Escape") (window as unknown as { __composerEscapes: number }).__composerEscapes += 1;
          }, { once: true });
        });
        await input.focus();
        await page.keyboard.press("Escape");
        expect(await page.evaluate(() => (window as unknown as { __composerEscapes: number }).__composerEscapes)).toBe(1);
        await expect(pickToggle(page)).toHaveAttribute("aria-pressed", "true");

        // Back in Preview, with the focus there, Escape ends picking.
        await input.blur();
        if (touch) {
          // With the focus on the page itself while Chat is in front, the
          // Escape is not Preview's: picking and its marks stay.
          expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
          await page.keyboard.press("Escape");
          await page.locator("#touch-tab-preview").click();
          await expect(pickBar(page)).toBeVisible();
          await expect(pickToggle(page)).toHaveAttribute("aria-pressed", "true");
          await expect(pickLabel(page)).toHaveText(path === HTML ? /h2/ : /h1/);
        } else await page.locator("#chat-collapse").click();
        await pickToggle(page).focus();
        await page.keyboard.press("Escape");
        await expect(pickToggle(page)).toHaveAttribute("aria-pressed", "false");
        await expect(pickBar(page)).toBeHidden();
      }
    });

    test("the element picker quotes an AsciiDoc block with its lines", async ({ page, request }) => {
      await selectSeededConversation(page, request, "");
      await openFile(page, ADOC);
      const paragraph = page.locator("#preview p", { hasText: "Install the tool first." });
      await expect(paragraph).toBeVisible();
      await press(page, pickToggle(page));
      await press(page, paragraph);
      await addMarked(page);
      await expect.poll(() => stagedQuotes(page)).toEqual([expect.stringMatching(/^In `marking\/guide\.adoc` lines? 5(–\d+)? \(`[^`]*p`\):\n> Install the tool first\.$/)]);
    });

    test("a page outside the workspace ends picking and the selection action, and the picker returns with Back", async ({ page, request }) => {
      const externalOrigin = "https://marking-external.example";
      await page.route(`${externalOrigin}/**`, route => route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>Outside</title><h1>Outside</h1>" }));
      await selectSeededConversation(page, request, "");
      await openFile(page, HTML);
      await expect(frame(page).locator("#plans")).toBeVisible();
      // The page's own script leaves the workspace.
      const leave = () => frame(page).locator("body").evaluate((_body, origin) => { location.href = `${origin}/landing.html`; }, externalOrigin);

      // Picking with a mark: the bar and the picker end with the page.
      await press(page, pickToggle(page));
      await press(page, frame(page).locator("#plans"));
      await expect(pickLabel(page)).toHaveText("h2#plans");
      await leave();
      await expect(page.locator("#html-linked-notice")).toContainText("outside the workspace");
      await expect(pickBar(page)).toBeHidden();
      await expect(pickToggle(page)).toBeDisabled();

      // Back returns to the opened file, and the picker with it.
      await press(page, page.locator("#html-linked-back"));
      await expect(frame(page).locator("#plans")).toBeVisible();
      await expect(pickToggle(page)).toBeVisible();
      await expect(pickToggle(page)).toHaveAttribute("aria-pressed", "false");

      // A selection's Add to chat goes with the page too.
      await selectText(page, "#lede", true);
      await expect(addButton(page)).toBeVisible();
      await leave();
      await expect(page.locator("#html-linked-notice")).toContainText("outside the workspace");
      await expect(addButton(page)).toBeHidden();
      await expect(pickToggle(page)).toBeDisabled();
    });

    test("a page that leaves the workspace and comes straight back is not treated as outside it", async ({ page, request }) => {
      await selectSeededConversation(page, request, "");
      await openFile(page, HTML);
      await expect(frame(page).locator("#plans")).toBeVisible();
      await expect(pickToggle(page)).toBeVisible();
      // The page goes to a document without the bridge (a missing file's 404:
      // Chromium keeps a public origin from navigating back to loopback), and
      // as soon as that has loaded, back to the workspace page. Its load event
      // goes unmatched, and the workspace page's ready and load follow well
      // inside the 1 s the host waits for a ready.
      const inner = await page.locator("#preview > iframe.uatu-html-frame").elementHandle().then(handle => handle?.contentFrame());
      if (!inner) throw new Error("no preview frame");
      const back = await inner.evaluate(() => location.href);
      await inner.evaluate(() => { location.href = "missing-bounce.html"; });
      await inner.waitForURL(/missing-bounce\.html$/);
      await inner.waitForLoadState("load");
      await inner.evaluate(url => { location.replace(url); }, back);
      await expect(frame(page).locator("#plans")).toBeVisible();
      // Past the host's wait for a ready and its question to the page.
      await page.waitForTimeout(2_000);
      await expect(page.locator("#html-linked-notice")).toBeHidden();
      await expect(pickToggle(page)).toBeVisible();
      await press(page, pickToggle(page));
      await expect(pickToggle(page)).toHaveAttribute("aria-pressed", "true");
      await press(page, frame(page).locator("#plans"));
      await expect(pickLabel(page)).toHaveText("h2#plans");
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
      if (!touch) {
        await plans.hover();
        await expect(frame(page).locator("uatu-picker-overlay .label")).toHaveText("h2#plans");
        // The hint stays until the first mark; the hovered element's name is
        // the frame's own label.
        await expect(pickLabel(page)).toHaveText("Click elements or drag a box");
        await captureScreenshot(page, testInfo, `preview-marking-html-picker-hover-${size.name}`);
      }
      await press(page, plans);
      await expect(pickLabel(page)).toHaveText("h2#plans");
      await expect(frame(page).locator("uatu-picker-overlay .mark")).toHaveCount(1);
      await expect(frame(page).locator("#clicks")).toHaveText("0");
      if (touch) await expect(frame(page).locator("uatu-picker-overlay .label")).toHaveText("h2#plans");
      await captureScreenshot(page, testInfo, `preview-marking-html-picker-confirm-${size.name}`);
      await addMarked(page);
      await expect.poll(() => stagedQuotes(page)).toEqual(["In `marking/page.html` line 7 (`h2#plans`):\n> Choose your plan"]);
      await expect(draft(page)).toHaveValue("Fix this:");
      await expect(pickToggle(page)).toHaveAttribute("aria-pressed", "false");
      await expect(frame(page).locator("uatu-picker-overlay")).toHaveCount(0);
      await expect(frame(page).locator("#clicks")).toHaveText("0");
      // Picking is over: the page's handler runs again.
      await press(page, plans);
      await expect(frame(page).locator("#clicks")).toHaveText("1");
    });

    test("clicks and taps build up a set of Markdown elements; a marked one is removed again, and Add attaches one combined quote to the draft", async ({ page, request }, testInfo) => {
      await selectSeededConversation(page, request, "Check these:");
      await openFile(page, MD);
      const heading = page.locator("#preview h1", { hasText: "Marking notes" });
      const second = page.locator("#preview p", { hasText: "Second paragraph." });
      const closing = page.locator("#preview p", { hasText: "Closing line." });

      await press(page, pickToggle(page));
      // Marked out of document order.
      await press(page, closing);
      await press(page, heading);
      await press(page, second);
      await expect(pickLabel(page)).toHaveText("3 elements");
      await expect(page.locator("uatu-picker-overlay .mark")).toHaveCount(3);
      await expect(pickBar(page).getByRole("button", { name: "Add 3 to chat" })).toBeEnabled();
      // A tap on a marked element removes it.
      await press(page, closing);
      await expect(pickLabel(page)).toHaveText("2 elements");
      await expect(page.locator("uatu-picker-overlay .mark")).toHaveCount(2);
      await captureScreenshot(page, testInfo, `preview-marking-picker-set-${size.name}`);

      await addMarked(page, "Add 2 to chat");
      await expect(pickToggle(page)).toHaveAttribute("aria-pressed", "false");
      await expect(page.locator("uatu-picker-overlay")).toHaveCount(0);
      await expect(confirmation(page)).toBeVisible();
      // One quote, in document order, as one chip.
      await expect.poll(() => stagedQuotes(page)).toEqual([[
        "In `marking/notes.md`, 2 elements:",
        "Element `h1`, line 1:\n> Marking notes",
        "Element `p`, line 6:\n> Second paragraph.",
      ].join("\n\n")]);
      await expect(quoteChips(page)).toHaveAttribute("aria-label", "Quote from notes.md, 2 elements");
      await expect(draft(page)).toHaveValue("Check these:");
    });

    test("the confirm bar shows only while Preview is in front: another touch tab hides it, and Preview brings it back with the marks kept", async ({ page, request }) => {
      test.skip(size.name !== "touch", "only touch mode puts another surface in Preview's place");
      await selectSeededConversation(page, request, "");
      await openFile(page, MD);
      await press(page, pickToggle(page));
      await press(page, page.locator("#preview h1"));
      await expect(pickLabel(page)).toHaveText(/h1/);
      await page.locator("#touch-tab-chat").click();
      await expect(page.locator("html")).toHaveAttribute("data-active-tab", "chat");
      await expect(pickBar(page)).toBeHidden();
      await expect(page.locator("#chat-input")).toBeVisible();
      expect(await centreMiss(page.locator("#chat-input"))).toBeNull();
      await page.locator("#touch-tab-preview").click();
      await expect(pickBar(page)).toBeVisible();
      await expect(pickLabel(page)).toHaveText(/h1/);
      await expect(pickToggle(page)).toHaveAttribute("aria-pressed", "true");
    });

    test("a press in the Markdown preview while picking closes the open View menu", async ({ page, request }) => {
      test.skip(size.name !== "touch", "only a narrow Preview puts the View control in a menu");
      await selectSeededConversation(page, request, "");
      await openFile(page, MD);
      await press(page, pickToggle(page));
      await expect(pickToggle(page)).toHaveAttribute("aria-pressed", "true");
      await press(page, page.locator("#view-menu-button"));
      const menu = page.locator(".view-menu");
      await expect(menu).toBeVisible();
      // The picker keeps the press from the page's own listeners; the menu
      // still sees it as a press outside and closes, as it does elsewhere.
      await page.locator("#preview h1").tap({ position: { x: 8, y: 8 } });
      await expect(menu).toHaveCount(0);
      await expect(page.locator("#view-menu-button")).toHaveAttribute("aria-expanded", "false");
    });

    test("Clear empties the set and Cancel ends picking without adding anything", async ({ page, request }) => {
      await selectSeededConversation(page, request, "");
      await openFile(page, MD);
      await press(page, pickToggle(page));
      await press(page, page.locator("#preview h1"));
      await press(page, page.locator("#preview p", { hasText: "Second paragraph." }));
      await expect(pickLabel(page)).toHaveText("2 elements");
      await press(page, pickBar(page).getByRole("button", { name: "Clear" }));
      await expect(pickLabel(page)).toHaveText(/drag a box/);
      await expect(page.locator("uatu-picker-overlay .mark")).toHaveCount(0);
      // Nothing stays outlined or named on the last element pressed.
      await expect(page.locator("uatu-picker-overlay .box")).toBeHidden();
      await expect(page.locator("uatu-picker-overlay .label")).toBeHidden();
      await expect(pickBar(page).getByRole("button", { name: "Clear" })).toBeHidden();
      await expect(pickToggle(page)).toHaveAttribute("aria-pressed", "true");
      await press(page, page.locator("#preview h1"));
      await press(page, pickBar(page).getByRole("button", { name: "Cancel" }));
      await expect(pickToggle(page)).toHaveAttribute("aria-pressed", "false");
      await expect(pickBar(page)).toBeHidden();
      await expect(page.locator("uatu-picker-overlay")).toHaveCount(0);
      await expect(quoteChips(page)).toHaveCount(0);
    });

    test("in rendered HTML, Clear leaves no outline or element path on the last element pressed", async ({ page, request }) => {
      await selectSeededConversation(page, request, "");
      await openFile(page, HTML);
      const plans = frame(page).locator("#plans");
      await expect(plans).toBeVisible();
      await press(page, pickToggle(page));
      await expect(frame(page).locator("uatu-picker-overlay")).toHaveCount(1);
      await press(page, plans);
      await expect(pickLabel(page)).toHaveText("h2#plans");
      await expect(frame(page).locator("uatu-picker-overlay .box")).toBeVisible();
      await press(page, pickBar(page).getByRole("button", { name: "Clear" }));
      await expect(pickLabel(page)).toHaveText(/drag a box/);
      await expect(frame(page).locator("uatu-picker-overlay .mark")).toHaveCount(0);
      await expect(frame(page).locator("uatu-picker-overlay .box")).toBeHidden();
      await expect(frame(page).locator("uatu-picker-overlay .label")).toBeHidden();
    });

    test("the confirm bar shows its status in full, the element path stays on what it names, and the touch controls are full targets", async ({ page, request }, testInfo) => {
      await selectSeededConversation(page, request, "");
      await openFile(page, LONG_HTML);
      await expect(frame(page).locator("#p1")).toBeVisible();
      const touch = await isTouch(page);
      const unclipped = () => pickLabel(page).evaluate(element => element.scrollWidth <= element.clientWidth);
      if (touch) {
        for (const control of [pickToggle(page), page.locator("#preview-review-toggle"), page.locator("#html-external-toggle"), page.locator("#html-open-tab")]) {
          if (await control.isVisible()) await expectTouchTarget(control, (await control.getAttribute("aria-label")) ?? "control");
        }
      }
      await press(page, pickToggle(page));
      await expect(pickLabel(page)).toHaveText(/drag a box/);
      expect(await unclipped(), "the hint is not cut off").toBe(true);
      await press(page, frame(page).locator("#p2"));
      await press(page, frame(page).locator("#p3"));
      await expect(pickLabel(page)).toHaveText("2 elements");
      expect(await unclipped(), "the count is not cut off").toBe(true);
      if (touch) await expectTouchTarget(pickBar(page).getByRole("button", { name: "Add 2 to chat" }), "Add 2 to chat");
      await captureScreenshot(page, testInfo, `preview-marking-confirm-bar-${size.name}`);

      // The label of the tapped (or hovered) element sits inside the frame
      // and disappears once that element is scrolled away.
      const label = frame(page).locator("uatu-picker-overlay .label");
      if (!touch) await frame(page).locator("#p3").hover();
      await expect(label).toHaveText("p#p3");
      const frameWidth = (await page.locator("#preview > iframe.uatu-html-frame").boundingBox())!.width;
      const labelBox = (await label.boundingBox())!;
      const frameBox = (await page.locator("#preview > iframe.uatu-html-frame").boundingBox())!;
      expect(labelBox.x + labelBox.width).toBeLessThanOrEqual(frameBox.x + frameWidth + 0.5);
      await frame(page).locator("body").evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await expect(label).toBeHidden();

      // After a mouse box the highlight does not stay on the element hovered
      // before the drag.
      if (!touch) {
        await frame(page).locator("body").evaluate(() => window.scrollTo(0, 0));
        const p5 = (await frame(page).locator("#p5").boundingBox())!;
        const p6 = (await frame(page).locator("#p6").boundingBox())!;
        await frame(page).locator("#p5").hover();
        await drag(page, { x: frameBox.x + 2, y: p5.y - 2 }, { x: frameBox.x + frameBox.width - 4, y: p6.y + p6.height + 2 }, true);
        await expect(pickLabel(page)).toHaveText("4 elements");
        await expect(frame(page).locator("uatu-picker-overlay .box")).toBeHidden();
      }
    });

    test("a box drawn over Markdown marks the blocks it covers", async ({ page, request }, testInfo) => {
      await selectSeededConversation(page, request, "");
      await openFile(page, MD);
      const root = await markdownRoot(page).boundingBox();
      const second = await page.locator("#preview p", { hasText: "Second paragraph." }).boundingBox();
      const list = await page.locator("#preview ul").boundingBox();
      expect(root && second && list).toBeTruthy();

      await press(page, pickToggle(page));
      // From the gap above the second paragraph to just below the list, across
      // the whole width: the paragraph and the list, not the list's items.
      await drag(page, { x: root!.x + 2, y: second!.y - 3 }, { x: root!.x + root!.width - 2, y: list!.y + list!.height + 3 });
      await expect(pickLabel(page)).toHaveText("2 elements");
      await expect(page.locator("uatu-picker-overlay .mark")).toHaveCount(2);
      // The drag drew a box, it did not select text.
      expect(await page.evaluate(() => document.getSelection()?.isCollapsed ?? true)).toBe(true);
      await captureScreenshot(page, testInfo, `preview-marking-picker-box-${size.name}`);
      await addMarked(page, "Add 2 to chat");
      await expect.poll(() => stagedQuotes(page)).toEqual([[
        "In `marking/notes.md`, 2 elements:",
        "Element `p`, line 6:\n> Second paragraph.",
        "Element `ul`, lines 8–9:\n> Apple\n> Banana",
      ].join("\n\n")]);
    });

    test("a box started in the middle of a paragraph marks it and the blocks it covers by half, in Markdown", async ({ page, request }) => {
      await selectSeededConversation(page, request, "");
      await openFile(page, MD);
      const first = (await page.locator("#preview p", { hasText: "First paragraph" }).boundingBox())!;
      const second = (await page.locator("#preview p", { hasText: "Second paragraph." }).boundingBox())!;
      const list = (await page.locator("#preview ul").boundingBox())!;
      await press(page, pickToggle(page));
      // From the middle of the first paragraph (60% of it below the start),
      // inside its width, to 75% down the second: the two paragraphs.
      await drag(page, { x: first.x + first.width / 2, y: first.y + first.height * 0.4 }, { x: first.x + first.width / 2 + 10, y: second.y + second.height * 0.75 });
      await expect(pickLabel(page)).toHaveText("2 elements");
      await press(page, pickBar(page).getByRole("button", { name: "Clear" }));
      await expect(pickLabel(page)).toHaveText(/drag a box/);
      // The box ends below the list: both paragraphs and the whole list.
      await drag(page, { x: first.x + 20, y: first.y + first.height * 0.4 }, { x: first.x + 30, y: list.y + list.height + 2 });
      await expect(pickLabel(page)).toHaveText("3 elements");
      await addMarked(page, "Add 3 to chat");
      await expect.poll(async () => (await stagedQuotes(page))[0]).toContain("> First paragraph line one");
      expect((await stagedQuotes(page))[0]).toContain("Element `ul`");
    });

    test("a box started in the middle of a paragraph marks it and the blocks it covers by half, in rendered HTML", async ({ page, request }) => {
      await selectSeededConversation(page, request, "");
      await openFile(page, MID);
      await expect(frame(page).locator("#three")).toBeVisible();
      const one = (await frame(page).locator("#one").boundingBox())!;
      const two = (await frame(page).locator("#two").boundingBox())!;
      await press(page, pickToggle(page));
      await expect(frame(page).locator("uatu-picker-overlay")).toHaveCount(1);
      // From the middle of #one (60% of it below the start) to 75% down #two:
      // the heading above and the paragraph below are not reached.
      await drag(page, { x: one.x + one.width / 2, y: one.y + one.height * 0.4 }, { x: one.x + one.width / 2 + 10, y: two.y + two.height * 0.75 }, true);
      await expect(pickLabel(page)).toHaveText("2 elements");
      await addMarked(page, "Add 2 to chat");
      await expect.poll(async () => (await stagedQuotes(page))[0]).toContain("Element `p#one`");
      expect((await stagedQuotes(page))[0]).toContain("Element `p#two`");
      expect((await stagedQuotes(page))[0]).not.toContain("p#three");
      expect((await stagedQuotes(page))[0]).not.toContain("h1#head");
    });

    test("in rendered HTML, a box and taps build up the set inside the frame, and one combined quote is added", async ({ page, request }, testInfo) => {
      await selectSeededConversation(page, request, "");
      await openFile(page, BOX);
      const tiers = frame(page).locator("#tiers");
      await expect(tiers).toBeVisible();
      const frameBox = (await page.locator("#preview > iframe.uatu-html-frame").boundingBox())!;
      const list = (await tiers.boundingBox())!;
      const note = (await frame(page).locator("#note").boundingBox())!;

      await press(page, pickToggle(page));
      await expect(frame(page).locator("uatu-picker-overlay")).toHaveCount(1);
      await drag(page, { x: frameBox.x + 2, y: list.y - 3 }, { x: frameBox.x + frameBox.width - 4, y: note.y + note.height + 3 }, true);
      await expect(pickLabel(page)).toHaveText("2 elements");
      await expect(frame(page).locator("uatu-picker-overlay .mark")).toHaveCount(2);
      // A tap adds one more; a tap inside a marked element removes it.
      await press(page, frame(page).locator("#title"));
      await expect(pickLabel(page)).toHaveText("3 elements");
      await press(page, frame(page).locator("#tiers li", { hasText: "Team" }));
      await expect(pickLabel(page)).toHaveText("2 elements");
      await captureScreenshot(page, testInfo, `preview-marking-html-picker-set-${size.name}`);

      await addMarked(page, "Add 2 to chat");
      await expect(frame(page).locator("uatu-picker-overlay")).toHaveCount(0);
      await expect.poll(() => stagedQuotes(page)).toEqual([[
        "In `marking/box.html`, 2 elements:",
        "Element `h1#title`, line 5:\n> Pricing",
        "Element `p#note`, line 10:\n> Prices in euros.",
      ].join("\n\n")]);
    });

    test("while the picker is on, a one-finger drag or the wheel scrolls the preview and marks nothing; a tap still marks and stays marked across scrolling", async ({ page, request }) => {
      await selectSeededConversation(page, request, "");
      await openFile(page, LONG);
      const touch = await isTouch(page);
      const root = (await markdownRoot(page).boundingBox())!;
      const viewport = page.viewportSize()!;
      const x = root.x + root.width / 2;
      const top = Math.max(root.y, 0) + 40;
      const bottom = Math.min(root.y + root.height, viewport.height - (touch ? 220 : 40));
      // Scrolls down with one finger on touch, the wheel on desktop; while
      // picking, a finger's scroll flings on after the lift. With the picker
      // off, a finger scrolls back up (the flings may have reached the end).
      const scroll = async (picking: boolean) => {
        if (touch && picking) return pickingFlick(page, { x, y: bottom }, { x, y: top }, () => previewScroll(page));
        const before = await previewScroll(page);
        if (touch) {
          await touchGesture(page, { x, y: top }, { x, y: bottom });
          await expect.poll(() => previewScroll(page)).toBeLessThan(before);
        } else {
          await page.mouse.move(x, top);
          await page.mouse.wheel(0, 300);
          await expect.poll(() => previewScroll(page)).toBeGreaterThan(before);
        }
        await scrollSettled(() => previewScroll(page));
      };
      const touchAction = () => page.locator("#preview p", { hasText: /^Paragraph 3 of/ }).evaluate(element => getComputedStyle(element).touchAction);
      expect(await previewScroll(page)).toBe(0);
      const ownTouchAction = await touchAction();

      await press(page, pickToggle(page));
      // On touch input the browser does not pan the picking area; the picker
      // scrolls it.
      expect(await touchAction()).toBe(touch ? "none" : "manipulation");
      await scroll(true);
      await expect(pickLabel(page)).toHaveText(/drag a box/);
      await expect(page.locator("uatu-picker-overlay .mark")).toHaveCount(0);
      expect(await page.evaluate(() => document.getSelection()?.isCollapsed ?? true)).toBe(true);
      await press(page, page.locator("#preview p", { hasText: /^Paragraph 12 of/ }));
      await expect(pickLabel(page)).toHaveText("p");
      await scroll(true);
      await expect(pickLabel(page)).toHaveText("p");
      await expect(page.locator("uatu-picker-overlay .mark")).toHaveCount(1);

      // Turned off, the area's own touch-action is back and the browser scrolls.
      await press(page, pickToggle(page));
      await expect(pickToggle(page)).toHaveAttribute("aria-pressed", "false");
      expect(await touchAction()).toBe(ownTouchAction);
      await scroll(false);
      await expect(quoteChips(page)).toHaveCount(0);
    });

    test("while the picker is on, a one-finger drag scrolls a rendered HTML page in its frame and marks nothing; a tap still marks", async ({ page, request }) => {
      test.skip(size.name !== "touch", "touch input only");
      await selectSeededConversation(page, request, "");
      await openFile(page, LONG_HTML);
      await expect(frame(page).locator("#p1")).toBeVisible();
      const frameBox = (await page.locator("#preview > iframe.uatu-html-frame").boundingBox())!;
      const x = frameBox.x + frameBox.width / 2;
      // From above the confirm bar, which covers the frame's bottom.
      const from = { x, y: frameBox.y + frameBox.height - 160 };
      const to = { x, y: frameBox.y + 40 };
      const swipe = () => pickingFlick(page, from, to, () => frameScroll(page));
      const touchAction = () => frame(page).locator("#p3").evaluate(element => getComputedStyle(element).touchAction);
      const ownTouchAction = await touchAction();

      await press(page, pickToggle(page));
      await expect(frame(page).locator("uatu-picker-overlay")).toHaveCount(1);
      expect(await touchAction()).toBe("none");
      expect(await frame(page).locator("html").evaluate(element => getComputedStyle(element).touchAction)).toBe("none");
      await swipe();
      await expect(pickLabel(page)).toHaveText(/drag a box/);
      await expect(frame(page).locator("uatu-picker-overlay .mark")).toHaveCount(0);
      await press(page, frame(page).locator("#p14"));
      await expect(pickLabel(page)).toHaveText("p#p14");
      await swipe();
      await expect(pickLabel(page)).toHaveText("p#p14");
      await expect(frame(page).locator("uatu-picker-overlay .mark")).toHaveCount(1);

      // Turned off, the page's own touch-action is back and the browser
      // scrolls the frame (back up: the flings may have reached the end).
      await press(page, pickToggle(page));
      await expect(frame(page).locator("uatu-picker-overlay")).toHaveCount(0);
      expect(await touchAction()).toBe(ownTouchAction);
      const before = await frameScroll(page);
      expect(before).toBeGreaterThan(0);
      await touchGesture(page, to, from);
      await expect.poll(() => frameScroll(page)).toBeLessThan(before);
    });

    test("picking ended by a reloaded HTML page or by opening another file leaves no touch-action none behind", async ({ page, request }) => {
      test.skip(size.name !== "touch", "touch input only");
      await selectSeededConversation(page, request, "");
      await openFile(page, LONG_HTML);
      await expect(frame(page).locator("#p3")).toBeVisible();
      await press(page, pickToggle(page));
      await expect(frame(page).locator("uatu-picker-overlay")).toHaveCount(1);
      expect(await frame(page).locator("#p3").evaluate(element => getComputedStyle(element).touchAction)).toBe("none");

      // Edited on disk, the page reloads and picking ends.
      await fs.writeFile(workspacePath(LONG_HTML), LONG_HTML_TEXT.replace("Paragraph 3 of", "Edited paragraph 3 of"), "utf8");
      await expect(frame(page).locator("#p3")).toHaveText(/^Edited paragraph 3 of/);
      await expect(pickToggle(page)).toHaveAttribute("aria-pressed", "false");
      expect(await frame(page).locator("#p3").evaluate(element => getComputedStyle(element).touchAction)).not.toBe("none");

      // Opening another file while picking Markdown ends it, with the style gone.
      await openFile(page, LONG);
      const paragraph = page.locator("#preview p", { hasText: /^Paragraph 3 of/ });
      await press(page, pickToggle(page));
      expect(await paragraph.evaluate(element => getComputedStyle(element).touchAction)).toBe("none");
      await openFile(page, MD);
      await expect(pickToggle(page)).toHaveAttribute("aria-pressed", "false");
      await expect(page.locator("uatu-picker-overlay, style[data-uatu-picker], [data-uatu-picking]")).toHaveCount(0);
      expect(await page.locator("#preview p").first().evaluate(element => getComputedStyle(element).touchAction)).not.toBe("none");
    });

    for (const kind of ["Markdown", "HTML"] as const) {
      test(`in rendered ${kind}, a long press then a drag draws a box without scrolling; a long press released in place marks nothing`, async ({ page, request }, testInfo) => {
        test.skip(size.name !== "touch", "touch input only");
        const inFrame = kind === "HTML";
        await selectSeededConversation(page, request, "");
        await openFile(page, inFrame ? LONG_HTML : LONG);
        const scope = inFrame ? frame(page) : page;
        const paragraph = (n: number) => (inFrame ? frame(page).locator(`#p${n}`) : page.locator("#preview p", { hasText: new RegExp(`^Paragraph ${n} of`) }));
        await expect(paragraph(4)).toBeVisible();
        const area = (await (inFrame ? page.locator("#preview > iframe.uatu-html-frame") : markdownRoot(page)).boundingBox())!;
        const scrolled = () => (inFrame ? frameScroll(page) : previewScroll(page));
        const second = (await paragraph(2).boundingBox())!;
        const third = (await paragraph(3).boundingBox())!;
        const fourth = (await paragraph(4).boundingBox())!;

        await press(page, pickToggle(page));
        await expect(scope.locator("uatu-picker-overlay")).toHaveCount(1);
        // While picking, the picking area selects no text (nor, on iOS, opens
        // the long-press callout); turning the picker off restores it.
        expect(await paragraph(3).evaluate(element => getComputedStyle(element).userSelect)).toBe("none");

        // A long press released in place shows the mark and marks nothing.
        await touchGesture(page, { x: third.x + 20, y: third.y + third.height / 2 }, null, { hold: true, inFrame });
        await expect(pressMark(page, inFrame)).toBeHidden();
        await expect(pickLabel(page)).toHaveText(/drag a box/);
        await expect(scope.locator("uatu-picker-overlay .mark")).toHaveCount(0);

        // A long press and a drag across the full width, from the gap above
        // the second paragraph to below the fourth, marks the three.
        await drag(page, { x: area.x + 2, y: second.y - 3 }, { x: area.x + area.width - 4, y: fourth.y + fourth.height + 3 }, inFrame);
        await expect(pickLabel(page)).toHaveText("3 elements");
        await expect(scope.locator("uatu-picker-overlay .mark")).toHaveCount(3);
        expect(await scrolled()).toBe(0);
        await captureScreenshot(page, testInfo, `preview-marking-${kind.toLowerCase()}-long-press-box-${size.name}`);

        await press(page, pickToggle(page));
        await expect(scope.locator("uatu-picker-overlay")).toHaveCount(0);
        expect(await paragraph(3).evaluate(element => getComputedStyle(element).userSelect)).not.toBe("none");
      });
    }

    for (const smooth of [false, true]) test(`a box dragged to the bottom of the ${smooth ? "smoothly scrolling " : ""}Markdown preview scrolls it, and marks the blocks scrolled into view`, async ({ page, request }) => {
      test.skip(size.name !== "desktop", "mouse input only");
      await selectSeededConversation(page, request, "");
      await openFile(page, TALL);
      if (smooth) await page.addStyleTag({ content: ".preview-shell, .preview-pane-rendered { scroll-behavior: smooth; }" });
      const root = (await markdownRoot(page).boundingBox())!;
      const shell = (await page.locator(".preview-shell").boundingBox())!;
      const start = (await page.locator("#preview p", { hasText: "Start here." }).boundingBox())!;
      const blockTwo = (await page.locator("#preview pre", { hasText: "block two line 1" }).boundingBox())!;
      const edge = Math.min(shell.y + shell.height, page.viewportSize()!.height) - 4;
      // Block two starts below the first screen.
      expect(blockTwo.y).toBeGreaterThan(edge);

      await press(page, pickToggle(page));
      await page.mouse.move(root.x + 2, start.y - 3);
      await page.mouse.down();
      await page.mouse.move(root.x + root.width - 2, edge, { steps: 8 });
      // Held at the edge, the preview scrolls until block two is above the pointer.
      await expect.poll(() => previewScroll(page), { timeout: 10_000 }).toBeGreaterThan(blockTwo.y + blockTwo.height - edge + 20);
      await page.mouse.up();
      await expect(pickLabel(page)).toHaveText(/^\d+ elements$/);
      await addMarked(page, /^Add \d+ to chat$/);
      const [quote] = await stagedQuotes(page);
      expect(quote).toContain("> Start here.");
      expect(quote).toContain("> block one line 30");
      expect(quote).toContain("> block two line 30");
    });

    for (const [name, file] of [["a rendered HTML page", TALL_HTML], ["a smoothly scrolling HTML page", SMOOTH_HTML]] as const) test(`a box dragged to the bottom of ${name} scrolls its frame, and marks the blocks scrolled into view`, async ({ page, request }) => {
      test.skip(size.name !== "desktop", "mouse input only");
      await selectSeededConversation(page, request, "");
      await openFile(page, file);
      await expect(frame(page).locator("#start")).toBeVisible();
      const frameBox = (await page.locator("#preview > iframe.uatu-html-frame").boundingBox())!;
      const start = (await frame(page).locator("#start").boundingBox())!;
      const blockTwo = (await frame(page).locator("#two").boundingBox())!;
      const edge = frameBox.y + frameBox.height - 4;
      expect(blockTwo.y).toBeGreaterThan(edge);

      await press(page, pickToggle(page));
      await expect(frame(page).locator("uatu-picker-overlay")).toHaveCount(1);
      await page.mouse.move(frameBox.x + 2, start.y - 3);
      await page.mouse.down();
      await page.mouse.move(frameBox.x + frameBox.width - 4, edge, { steps: 8 });
      await expect.poll(() => frameScroll(page), { timeout: 10_000 }).toBeGreaterThan(blockTwo.y + blockTwo.height - edge + 20);
      await page.mouse.up();
      await expect(pickLabel(page)).toHaveText(/^\d+ elements$/);
      await addMarked(page, /^Add \d+ to chat$/);
      const [quote] = await stagedQuotes(page);
      expect(quote).toContain("Element `p#start`");
      expect(quote).toContain("Element `div#one`");
      expect(quote).toContain("Element `div#two`");
    });

    test("quote chips open their quote, are removed with ×, survive a reload, and are sent after the typed text, showing as chips in the timeline", async ({ page, request }, testInfo) => {
      await selectSeededConversation(page, request, "Please fix:");
      await openFile(page, MD);
      const touch = await isTouch(page);

      // A selection, a set of two elements, and another selection.
      await selectText(page, "#preview p:first-of-type");
      await press(page, addButton(page));
      await expect.poll(() => stagedQuotes(page)).toHaveLength(1);
      await press(page, pickToggle(page));
      await press(page, page.locator("#preview h1"));
      await press(page, page.locator("#preview p", { hasText: "Second paragraph." }));
      await addMarked(page, "Add 2 to chat");
      await expect.poll(() => stagedQuotes(page)).toHaveLength(2);
      await selectText(page, "#preview p:last-of-type");
      await press(page, addButton(page));
      const set = ["In `marking/notes.md`, 2 elements:", "Element `h1`, line 1:\n> Marking notes", "Element `p`, line 6:\n> Second paragraph."].join("\n\n");
      const closing = "In `marking/notes.md` line 11 (`p`):\n> Closing line.";
      await expect.poll(() => stagedQuotes(page)).toEqual([MD_SELECTION_QUOTE, set, closing]);

      // Kept with the draft: a reload brings the chips back.
      await expect.poll(() => page.evaluate(() => {
        const key = Object.keys(localStorage).find(candidate => candidate.endsWith(":uatu:chat-presentation"));
        return Object.values(JSON.parse((key && localStorage.getItem(key)) || "{}").quotes ?? {}).flat().length;
      })).toBe(3);
      await page.reload();
      await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
      await showChat(page);
      await expect.poll(() => stagedQuotes(page)).toEqual([MD_SELECTION_QUOTE, set, closing]);
      await expect(draft(page)).toHaveValue("Please fix:");
      await expect(page.locator("#chat-attachment-count")).toHaveText("3 quotes");
      const strip = page.locator("#chat-attachments");
      await expect(strip.getByRole("button", { name: "Quote from notes.md, lines 3–4 (p)", exact: true })).toBeVisible();
      await expect(strip.getByRole("button", { name: "Quote from notes.md, 2 elements", exact: true })).toBeVisible();
      await captureScreenshot(page, testInfo, `preview-marking-quote-chips-${size.name}`);

      // A chip opens its quote, read-only.
      await press(page, strip.getByRole("button", { name: "Quote from notes.md, 2 elements", exact: true }));
      const dialog = page.locator("#chat-quote-dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole("heading")).toHaveText("Quote from marking/notes.md, 2 elements");
      await expect(dialog.locator("#chat-quote-dialog-text")).toHaveText(set);
      await captureScreenshot(page, testInfo, `preview-marking-quote-dialog-${size.name}`);
      await press(page, dialog.getByRole("button", { name: "Close" }));
      await expect(dialog).toBeHidden();

      // × removes one.
      await press(page, strip.getByRole("button", { name: "Remove quote from notes.md, line 11 (p)" }));
      await expect.poll(() => stagedQuotes(page)).toEqual([MD_SELECTION_QUOTE, set]);
      await expect(page.locator("#chat-attachment-count")).toHaveText("2 quotes");

      // Sent: the agent receives the quotes after the typed text, in order,
      // each after its boundary line.
      await press(page, page.locator("#chat-send"));
      await expect.poll(() => receivedPrompts(request)).toEqual([`Please fix:\n\n<!-- uatu:quote -->\n${MD_SELECTION_QUOTE}\n\n<!-- uatu:quote -->\n${set}`]);
      await expect(quoteChips(page)).toHaveCount(0);
      await expect(draft(page)).toHaveValue("");

      // The timeline shows the typed text and the quotes as chips.
      const message = page.locator("#chat-timeline .chat-user-message").last();
      await expect(message.locator(":scope > div").first()).toHaveText("Please fix:");
      await expect(message).not.toContainText("Marking notes");
      const sentChips = message.locator(".chat-message-quotes").getByRole("button");
      await expect(sentChips).toHaveCount(2);
      await expect(sentChips.nth(0)).toHaveAccessibleName("Quote from notes.md, lines 3–4 (p)");
      await press(page, sentChips.nth(1));
      await expect(dialog.locator("#chat-quote-dialog-text")).toHaveText(set);
      await captureScreenshot(page, testInfo, `preview-marking-sent-quote-${size.name}`);
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();

      // Read back from the agent's history after a reload, it still shows chips.
      await page.reload();
      await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
      await showChat(page);
      await expect(page.locator("#chat-timeline .chat-user-message").last().locator(".chat-message-quotes").getByRole("button")).toHaveCount(2);
      await expect(quoteChips(page)).toHaveCount(0);
      if (touch) await expect(page.locator("html")).toHaveAttribute("data-active-tab", "chat");
    });
  });
}

// The iPhone Duo (foldable-helpers.ts) is an installed app, so in touch mode
// the body scrolls the page, not the window; unfolded in landscape, Preview
// shows in a phone-width pane beside Chat and scrolls inside it. The picker
// scrolls whichever it is, and its bar sits over Preview.
test.describe("preview marking on an iPhone Duo", () => {
  test.use({ hasTouch: true, isMobile: true });

  async function bootOn(page: Page, request: APIRequestContext, display: Display): Promise<void> {
    await request.post("/__e2e/reset", { data: { extras: FIXTURES } });
    await onDisplay(page, display);
    await page.goto("/");
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
    await brokerWorkspaceCookie(page, request);
  }

  const shellBox = async (page: Page) => (await page.locator(".preview-shell").boundingBox())!;

  async function expectOverPreview(page: Page, locator: ReturnType<Page["locator"]>): Promise<void> {
    const shell = await shellBox(page);
    const box = (await locator.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(shell.x - 0.5);
    expect(box.x + box.width).toBeLessThanOrEqual(shell.x + shell.width + 0.5);
    expect(box.y + box.height).toBeLessThanOrEqual(shell.y + shell.height + 0.5);
  }

  test.afterEach(async ({ request }) => {
    await request.post("/__e2e/reset");
  });

  test("folded, a finger's scroll while picking scrolls the page the body scrolls", async ({ page, request }) => {
    await bootOn(page, request, DUO.folded);
    await selectSeededConversation(page, request, "");
    await openFile(page, LONG);
    await expect(page.locator("html")).toHaveAttribute("data-installed", /.*/);
    const root = (await markdownRoot(page).boundingBox())!;
    const viewport = page.viewportSize()!;
    const x = root.x + root.width / 2;
    expect(await pageScrollTop(page)).toBe(0);

    await press(page, pickToggle(page));
    await expect(pickBar(page)).toBeVisible();
    await pickingFlick(page, { x, y: viewport.height - 260 }, { x, y: 220 }, () => pageScrollTop(page));
    await press(page, page.locator("#preview p", { hasText: /^Paragraph 20 of/ }));
    await expect(pickLabel(page)).toHaveText("p");
    // The bar keeps to Preview's width, clear of the rail in the side inset.
    const shell = await shellBox(page);
    const bar = (await pickBar(page).boundingBox())!;
    expect(bar.x).toBeGreaterThanOrEqual(shell.x - 0.5);
    expect(bar.x + bar.width).toBeLessThanOrEqual(shell.x + shell.width + 0.5);
  });

  test("unfolded, picking works in Preview's pane beside Chat: the View menu, the bar, the pane's scroll and the quote", async ({ page, request }, testInfo) => {
    await bootOn(page, request, DUO.unfoldedLandscape);
    await selectSeededConversation(page, request, "Beside:");
    await openFile(page, LONG);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    await expect(page.locator(".preview-shell")).toHaveAttribute("data-pane", "narrow");

    // A phone-width pane has the View menu where the View control was.
    await expect(page.locator("#view-control")).toBeHidden();
    await expect(page.locator("#wrap-control")).toBeHidden();
    const viewButton = page.locator("#view-menu-button");
    await expect(viewButton).toBeVisible();
    await expectOverPreview(page, viewButton);
    await viewButton.tap();
    const menu = page.locator(".view-menu");
    await expect(menu.getByRole("menuitemradio")).toHaveText(["Rendered", "Both", "Source", "Diff"].map(label => new RegExp(label)));
    await menu.getByRole("menuitemradio", { name: "Rendered" }).tap();
    await expect(menu).toHaveCount(0);

    await press(page, pickToggle(page));
    await expect(pickBar(page)).toBeVisible();
    await expectOverPreview(page, pickBar(page));
    await press(page, page.locator("#preview p", { hasText: /^Paragraph 2 of/ }));
    await expect(pickLabel(page)).toHaveText("p");

    // A finger's scroll moves the pane, not the page.
    const shell = await shellBox(page);
    const x = shell.x + shell.width / 2;
    const paneScroll = () => page.locator(".preview-shell").evaluate(element => element.scrollTop);
    await pickingFlick(page, { x, y: shell.y + shell.height - 200 }, { x, y: shell.y + 260 }, paneScroll);
    expect(await pageScrollTop(page)).toBe(0);
    await expect(pickLabel(page)).toHaveText("p");
    await captureScreenshot(page, testInfo, "preview-marking-touch-split");

    await addMarked(page);
    await expect.poll(() => stagedQuotes(page)).toEqual(["In `marking/long.md` line 5 (`p`):\n> Paragraph 2 of the long notes."]);
    await expect(confirmation(page)).toBeVisible();
    await expectOverPreview(page, confirmation(page));
    await expect(draft(page)).toHaveValue("Beside:");
  });

  test("unfolded in portrait, a mark scrolled past Preview's stacked pane is outlined only where Preview shows, and stays marked", async ({ page, request }) => {
    await bootOn(page, request, DUO.unfoldedPortrait);
    await openFile(page, LONG);
    await page.locator("#touch-tab-chat").click();
    const control = page.locator("#split-toggle");
    if ((await control.getAttribute("aria-pressed")) !== "true") await control.click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    const shell = await shellBox(page);
    const paneBottom = shell.y + shell.height;
    const scroller = page.locator(".preview-shell");
    const scrollShell = (top: number) => scroller.evaluate((element, y) => element.scrollTo({ top: y, behavior: "instant" }), top);
    await scrollShell(1500);

    // A paragraph in the pane's lower half, fully shown.
    const text = await page.locator("#preview p").evaluateAll((paragraphs, pane) => paragraphs.find(element => {
      const rect = element.getBoundingClientRect();
      return rect.top > pane.top + pane.height / 2 && rect.bottom < pane.top + pane.height - 20;
    })?.textContent ?? "", { top: shell.y, height: shell.height });
    expect(text).toMatch(/^Paragraph \d+ of/);
    const paragraph = page.locator("#preview p", { hasText: text });
    await press(page, pickToggle(page));
    await expect(pickBar(page)).toBeVisible();
    await press(page, paragraph);
    await expect(pickLabel(page)).toHaveText("p");
    const outline = page.locator("uatu-picker-overlay .mark");
    await expect(outline).toHaveCount(1);
    await expect(outline).toBeVisible();

    // Where the pane rests once picking has started.
    const start = await scroller.evaluate(element => element.scrollTop);
    expect(start).toBeGreaterThan(1000);
    const box = (await paragraph.boundingBox())!;
    // Scrolled so the paragraph straddles Preview's bottom edge: its outline
    // stops there, clear of the Chat pane below.
    await scrollShell(start - Math.round(paneBottom - box.y - box.height / 2));
    const straddling = (await paragraph.boundingBox())!;
    expect(straddling.y).toBeLessThan(paneBottom);
    expect(straddling.y + straddling.height).toBeGreaterThan(paneBottom);
    await expect.poll(async () => { const mark = await outline.boundingBox(); return mark ? mark.y + mark.height : Infinity; }).toBeLessThanOrEqual(paneBottom + 0.5);
    await expect(outline).toBeVisible();

    // Wholly below Preview: no outline, but the paragraph is still marked.
    await scrollShell(start - Math.round(paneBottom - box.y) - 100);
    expect((await paragraph.boundingBox())!.y).toBeGreaterThan(paneBottom);
    await expect(outline).toBeHidden();
    await expect(pickLabel(page)).toHaveText("p");
    await scrollShell(start);
    await expect(outline).toBeVisible();
    const back = (await outline.boundingBox())!;
    expect(Math.abs(back.y - box.y)).toBeLessThanOrEqual(1);
  });

  test("unfolded, a marked element wider than Preview's pane beside Chat is outlined only within the pane", async ({ page, request }) => {
    await bootOn(page, request, DUO.unfoldedLandscape);
    await openFile(page, WIDE);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    const shell = await shellBox(page);
    const token = page.locator("#preview pre code .hljs-string");
    const tokenBox = (await token.boundingBox())!;
    // Wider than the pane: it runs on under Chat.
    expect(tokenBox.x).toBeGreaterThan(shell.x);
    expect(tokenBox.x + tokenBox.width).toBeGreaterThan(shell.x + shell.width + 100);

    await press(page, pickToggle(page));
    await expect(pickBar(page)).toBeVisible();
    await page.touchscreen.tap(tokenBox.x + 20, tokenBox.y + tokenBox.height / 2);
    await expect(pickLabel(page)).toHaveText(/span\.hljs-string/);
    const outline = page.locator("uatu-picker-overlay .mark");
    await expect(outline).toHaveCount(1);
    await expect(outline).toBeVisible();
    const mark = (await outline.boundingBox())!;
    expect(mark.x).toBeGreaterThanOrEqual(shell.x - 0.5);
    expect(mark.x + mark.width).toBeLessThanOrEqual(shell.x + shell.width + 0.5);
    // The element's name label, when shown, stays over Preview too.
    const label = await page.locator("uatu-picker-overlay .label").boundingBox();
    if (label) {
      expect(label.x).toBeGreaterThanOrEqual(shell.x - 0.5);
      expect(label.x + label.width).toBeLessThanOrEqual(shell.x + shell.width + 0.5);
    }
  });

  test("on a tablet whose Preview pane beside Chat is narrower than an element's long name, the name label stays within the pane", async ({ page, request }) => {
    await bootOn(page, request, { viewport: { width: 760, height: 700 }, points: { top: 0, right: 0, bottom: 0, left: 0 }, rest: 1 });
    await openFile(page, DEEP);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    const shell = await shellBox(page);
    await press(page, pickToggle(page));
    await expect(pickBar(page)).toBeVisible();
    const deepest = page.locator("#preview li", { hasText: /^level 7$/ });
    const item = (await deepest.boundingBox())!;
    // The innermost item still starts inside the pane.
    expect(item.x + 10).toBeLessThan(shell.x + shell.width);
    await page.touchscreen.tap(item.x + 10, item.y + item.height / 2);
    const label = page.locator("uatu-picker-overlay .label");
    await expect(label).toBeVisible();
    await expect(label).toHaveText(/li > ul > li > ul > li/);
    const box = (await label.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(shell.x - 0.5);
    expect(box.x + box.width, "the label ends within Preview's pane").toBeLessThanOrEqual(shell.x + shell.width + 0.5);
  });

  test("unfolded in portrait, rendered HTML fills Preview's stacked pane, and the frame, not the pane, scrolls", async ({ page, request }) => {
    await bootOn(page, request, DUO.unfoldedPortrait);
    await openFile(page, LONG_HTML);
    await expect(frame(page).locator("#p1")).toBeVisible();
    await page.locator("#touch-tab-chat").click();
    const control = page.locator("#split-toggle");
    if ((await control.getAttribute("aria-pressed")) !== "true") await control.click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    const shell = await shellBox(page);
    const frameBox = (await page.locator("#preview > iframe.uatu-html-frame").boundingBox())!;
    expect(frameBox.y).toBeGreaterThanOrEqual(shell.y);
    expect(frameBox.y + frameBox.height).toBeLessThanOrEqual(shell.y + shell.height + 0.5);
    expect(frameBox.height).toBeGreaterThan(100);
    expect(await page.locator(".preview-shell").evaluate(element => element.scrollHeight - element.clientHeight)).toBeLessThanOrEqual(1);
  });
});
