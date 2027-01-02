// Review mode (add-html-view-and-agent-render, task 5.6), on a Hub-served
// workspace page at desktop and touch sizes: pinning comments to selections
// and picked elements (several marked elements pin one comment), sending them
// to the chat draft as quote attachments, one per comment, in document order
// (which clears them), only the shown file's comments being sent while other
// files' wait under a collapsed group, persistence across a reload, a second page refreshing after a removal, the outdated and
// missing-file flags (per quoted element), and the cap refusal.
// Review comments live in the Hub's store, so these specs go through a Hub.

import { promises as fs } from "node:fs";
import path from "node:path";

import type { Browser, BrowserContext, Page } from "@playwright/test";

import { captureScreenshot } from "./evidence";
import { DUO, onDisplay, type Display } from "./foldable-helpers";
import { childChatControl, expect, signIn, test, type HubE2EInfo, type HubE2EWorkspace } from "./hub-fixtures";
import { cdpTouchDrag } from "./touch-input-helpers";
import { expectTouchTarget } from "./touch-target-helpers";
import { openTreeFile } from "./tree-helpers";

test.use({ hubWorkspaces: ["review"] });

const DOC = "review/notes.md";
const DOC_TEXT = `# Review notes

First paragraph here.

Second paragraph here.

Third paragraph here.
`;

// A long file name, whose chip must still show its place and note.
const LONG_DOC = "review/quarterly-architecture-review-notes-final-draft.md";
const LONG_DOC_TEXT = `# Long

A paragraph in a long file.
`;

// A rendered HTML page, whose own script can take the frame out of the workspace.
const HTML_DOC = "review/page.html";
const HTML_DOC_TEXT = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Review page</title></head>
<body><h1 id="heading">Review page</h1><p>A paragraph on the page.</p></body></html>
`;

const SIZES = [
  { name: "desktop", options: { viewport: { width: 1280, height: 900 }, hasTouch: false, isMobile: false } },
  { name: "touch", options: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } },
] as const;

type Size = (typeof SIZES)[number];

async function signedInContext(browser: Browser, hub: HubE2EInfo, size: Size): Promise<BrowserContext> {
  const context = await browser.newContext(size.options);
  const page = await context.newPage();
  await signIn(page, hub);
  await page.close();
  return context;
}

const isTouch = async (page: Page) => (await page.locator("html").getAttribute("data-ui-mode")) === "touch";

async function press(page: Page, locator: ReturnType<Page["locator"]>, position?: { x: number; y: number }): Promise<void> {
  if (await isTouch(page)) await locator.tap({ position });
  else await locator.click({ position });
}

// A block's start: the review panel may lie over its middle.
const START = { x: 8, y: 8 };

// Opens the workspace page and the review fixture (or `doc`) in its preview.
async function openReviewDoc(context: BrowserContext, workspace: HubE2EWorkspace, doc = DOC): Promise<Page> {
  const page = await context.newPage();
  await page.goto(workspace.sessionUrl);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  const touch = await isTouch(page);
  if (touch) await page.locator("#touch-tab-files").click();
  // A narrow desktop window starts with the sidebar as a rail.
  else if (await page.locator("#sidebar-expand").isVisible()) await page.locator("#sidebar-expand").click();
  await openTreeFile(page, doc);
  if (touch && (await page.locator("html").getAttribute("data-active-tab")) !== "preview") await page.locator("#touch-tab-preview").click();
  await expect(page.locator("#preview-path")).toHaveText(doc);
  await expect(page.locator("#preview h1")).toHaveText(doc === DOC ? "Review notes" : "Long");
  return page;
}

const toggle = (page: Page) => page.locator("#preview-review-toggle");
const panel = (page: Page) => page.locator("#preview-review-panel");
const items = (page: Page) => panel(page).locator(".preview-review-item");
const item = (page: Page, quote: string) => items(page).filter({ has: page.locator(".preview-review-item__quote", { hasText: quote }) });

async function turnOnReview(page: Page): Promise<void> {
  await expect(toggle(page)).toBeVisible();
  await press(page, toggle(page));
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
  await expect(panel(page)).toBeVisible();
}

// Selects the paragraph holding `text`: a triple-click on desktop, a
// programmatic selection on touch (as preview-marking.e2e.ts does).
async function selectParagraph(page: Page, text: string): Promise<void> {
  const paragraph = page.locator("#preview p", { hasText: text });
  if (await isTouch(page)) {
    await paragraph.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      document.getSelection()!.removeAllRanges();
      document.getSelection()!.addRange(range);
    });
  } else {
    await paragraph.click({ clickCount: 3, position: { x: 8, y: 6 } });
  }
}

// Pins a comment on the paragraph holding `text` through "Add comment".
async function pinParagraph(page: Page, text: string, note: string): Promise<void> {
  await selectParagraph(page, text);
  const add = page.locator("#preview-add-to-chat");
  await expect(add).toHaveText("Add comment");
  await press(page, add);
  await writeNote(page, text, note);
}

// Pins the heading through the element picker.
async function pinHeading(page: Page, note: string): Promise<void> {
  await press(page, page.locator("#preview-pick-toggle"));
  const heading = page.locator("#preview h1");
  const bar = page.locator("#preview-pick-confirm");
  if (await isTouch(page)) await heading.tap({ position: { x: 8, y: 8 } });
  else await heading.click({ position: { x: 8, y: 8 } });
  await expect(bar.locator(".preview-pick-confirm__label")).toHaveText("h1");
  await press(page, bar.getByRole("button", { name: "Add comment" }));
  await writeNote(page, "Review notes", note);
}

// The chat draft's quote attachments: the quote each chip sends.
const stagedQuotes = (page: Page) => page.locator("#chat-attachments .chat-quote-chip")
  .evaluateAll(chips => chips.map(chip => chip.getAttribute("data-chat-quote")));

async function writeNote(page: Page, quote: string, note: string): Promise<void> {
  const field = item(page, quote).locator("textarea");
  await expect(field).toBeVisible();
  await press(page, field);
  await page.keyboard.type(note);
  await field.blur();
}

type StoredComment = { id: string; path: string; quote: string; note: string; elementPath?: string; lines?: { start: number; end: number }; moreAnchors?: { quote: string; elementPath?: string; lines?: { start: number; end: number } }[] };

// The workspace's comment list, named as its pages name it: by id and the
// folder the page was served for.
const commentsUrl = (workspace: HubE2EWorkspace) =>
  `/api/hub/review-comments?workspace=${encodeURIComponent(workspace.id)}&path=${encodeURIComponent(workspace.path)}`;

async function stored(page: Page, workspace: HubE2EWorkspace): Promise<StoredComment[]> {
  return page.evaluate(async url => {
    const response = await fetch(url, { cache: "no-store" });
    return ((await response.json()) as { comments: StoredComment[] }).comments;
  }, commentsUrl(workspace));
}

for (const size of SIZES) {
  test.describe(`review mode at ${size.name} size`, () => {
    test.beforeEach(async ({ hub }) => {
      const workspace = hub.workspaces[0]!;
      await fs.mkdir(path.join(workspace.path, "review"), { recursive: true });
      await fs.writeFile(path.join(workspace.path, DOC), DOC_TEXT);
      await fs.writeFile(path.join(workspace.path, LONG_DOC), LONG_DOC_TEXT);
    });

    test("a long file's comment chip shows the file, the place and \"with note\" in full targets", async ({ browser, hub }, testInfo) => {
      const workspace = hub.workspaces[0]!;
      await childChatControl(workspace, { action: "seed", title: "Review", items: [] });
      const context = await signedInContext(browser, hub, size);
      try {
        const page = await openReviewDoc(context, workspace, LONG_DOC);
        await turnOnReview(page);
        await pinParagraph(page, "A paragraph in a long file.", "Tighten this");
        await press(page, panel(page).getByRole("button", { name: "Send to chat" }));
        await expect.poll(() => stagedQuotes(page)).toEqual([`In \`${LONG_DOC}\` line 3 (\`p\`):\n> A paragraph in a long file.\n\nTighten this`]);
        await press(page, page.locator("#preview-quote-confirmation").getByRole("button", { name: (await isTouch(page)) ? "Show Chat" : "Open chat" }));

        const chip = page.locator("#chat-attachments").getByRole("button", { name: "Quote from quarterly-architecture-review-notes-final-draft.md, line 3 (p), with note", exact: true });
        await expect(chip).toBeVisible();
        // The file shortens in its middle, keeping its end; the place and the
        // note are shown whole, inside the chip.
        await expect(chip.locator(".chat-quote-chip-file")).toHaveText("quarterly-arch…inal-draft.md");
        await expect(chip.locator(".chat-quote-chip-place")).toHaveText("line 3 (p)");
        await expect(chip.locator(".chat-quote-chip-note")).toHaveText("· with note");
        const unclipped = await chip.evaluate(element => [".chat-quote-chip-file", ".chat-quote-chip-place", ".chat-quote-chip-note"].map(selector => {
          const part = element.querySelector<HTMLElement>(selector)!;
          const box = part.getBoundingClientRect();
          const outer = element.closest(".chat-quote-attachment")!.getBoundingClientRect();
          return part.scrollWidth <= part.clientWidth + 1 && box.right <= outer.right + 0.5 && box.left >= outer.left - 0.5;
        }));
        expect(unclipped).toEqual([true, true, true]);
        await expect(chip).toHaveAttribute("title", "Quote from review/quarterly-architecture-review-notes-final-draft.md, line 3 (p), with note");
        if (await isTouch(page)) {
          await expectTouchTarget(chip, "the quote chip");
          await expectTouchTarget(page.locator("#chat-attachments .chat-quote-attachment .chat-attachment-remove"), "the quote chip's remove control");
        }
        await captureScreenshot(page, testInfo, `review-mode-long-chip-${size.name}`);
      } finally {
        await context.close();
      }
    });

    test("pinned comments are sent to the draft as quote attachments in document order, then cleared", async ({ browser, hub }, testInfo) => {
      const workspace = hub.workspaces[0]!;
      await childChatControl(workspace, { action: "seed", title: "Review", items: [] });
      const context = await signedInContext(browser, hub, size);
      try {
        const page = await openReviewDoc(context, workspace);
        await turnOnReview(page);
        // Pinned out of document order.
        await pinParagraph(page, "Third paragraph here.", "Note three");
        await pinHeading(page, "Note one");
        await pinParagraph(page, "Second paragraph here.", "Note two");
        await expect(items(page)).toHaveCount(3);
        // Listed in document order.
        await expect(items(page).locator(".preview-review-item__quote")).toHaveText(["Review notes", "Second paragraph here.", "Third paragraph here."]);
        await expect(toggle(page).locator(".preview-review-count")).toHaveText("3");
        await expect.poll(async () => (await stored(page, workspace)).map(comment => comment.note).sort()).toEqual(["Note one", "Note three", "Note two"]);
        await captureScreenshot(page, testInfo, `review-mode-panel-${size.name}`);

        await press(page, panel(page).getByRole("button", { name: "Send to chat" }));
        // One quote attachment per comment, its note after its quote; the
        // typed draft stays empty.
        await expect.poll(() => stagedQuotes(page)).toEqual([
          "In `review/notes.md` line 1 (`h1`):\n> Review notes\n\nNote one",
          "In `review/notes.md` line 5 (`p`):\n> Second paragraph here.\n\nNote two",
          "In `review/notes.md` line 7 (`p`):\n> Third paragraph here.\n\nNote three",
        ]);
        await expect(page.locator("#chat-input")).toHaveValue("");
        await expect(items(page)).toHaveCount(0);
        await expect.poll(() => stored(page, workspace)).toEqual([]);
        await expect(page.locator("#preview-quote-confirmation")).toBeVisible();
        if (await isTouch(page)) await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");

        // In the chat, each chip names its place and opens its quote and note.
        await press(page, page.locator("#preview-quote-confirmation").getByRole("button", { name: (await isTouch(page)) ? "Show Chat" : "Open chat" }));
        const chip = page.locator("#chat-attachments").getByRole("button", { name: "Quote from notes.md, line 5 (p), with note", exact: true });
        await expect(chip).toBeVisible();
        await captureScreenshot(page, testInfo, `review-mode-sent-chips-${size.name}`);
        await press(page, chip);
        await expect(page.locator("#chat-quote-dialog-text")).toHaveText("In `review/notes.md` line 5 (`p`):\n> Second paragraph here.\n\nNote two");
        await press(page, page.locator("#chat-quote-dialog").getByRole("button", { name: "Close" }));
        await expect(page.locator("#chat-quote-dialog")).toBeHidden();
      } finally {
        await context.close();
      }
    });

    test("the panel lists the shown file's comments first and other files' under a collapsed group with Open; Send to chat sends only the shown file's", async ({ browser, hub }, testInfo) => {
      const workspace = hub.workspaces[0]!;
      await childChatControl(workspace, { action: "seed", title: "Review", items: [] });
      const context = await signedInContext(browser, hub, size);
      try {
        const page = await openReviewDoc(context, workspace);
        await turnOnReview(page);
        await pinParagraph(page, "Second paragraph here.", "Note two");
        // Flagged while its file is shown.
        await fs.writeFile(path.join(workspace.path, DOC), DOC_TEXT.replace("Second paragraph here.", "Second paragraph rewritten."));
        await expect(page.locator("#preview p", { hasText: "Second paragraph rewritten." })).toBeVisible();
        await expect(item(page, "Second paragraph here.").locator('[data-flag="outdated"]')).toBeVisible();

        // Another file shown: its comment first, the first file's collapsed below.
        const touch = await isTouch(page);
        if (touch) await page.locator("#touch-tab-files").click();
        await openTreeFile(page, LONG_DOC);
        if (touch && (await page.locator("html").getAttribute("data-active-tab")) !== "preview") await page.locator("#touch-tab-preview").click();
        await expect(page.locator("#preview h1")).toHaveText("Long");
        await expect(panel(page)).toBeVisible();
        await pinParagraph(page, "A paragraph in a long file.", "Long note");
        const groups = panel(page).locator(".preview-review-panel__list > .preview-review-group");
        await expect(groups).toHaveCount(1);
        await expect(groups.locator(".preview-review-group__path code")).toHaveText(LONG_DOC);
        await expect(groups.locator(".preview-review-item")).toHaveCount(1);
        const others = panel(page).locator(".preview-review-others");
        await expect(others.locator("summary")).toHaveText("Other files (1)");
        await expect(others).not.toHaveAttribute("open", "");
        const otherComment = item(page, "Second paragraph here.");
        await expect(otherComment).toBeHidden();
        await expect(toggle(page).locator(".preview-review-count")).toHaveText("2");
        await press(page, others.locator("summary"));
        await expect(otherComment).toBeVisible();
        await expect(others.locator(".preview-review-group__path code")).toHaveText(DOC);
        await expect(others).toContainText("checked for changes, and sent, while that file is open");
        // Not checked here: no outdated flag, though it was flagged before.
        await expect(otherComment.locator('[data-flag="outdated"]')).toBeHidden();
        const open = others.getByRole("button", { name: `Open ${DOC}` });
        if (touch) await expectTouchTarget(open, "the other file's Open button");
        await captureScreenshot(page, testInfo, `review-mode-other-files-${size.name}`);

        await press(page, panel(page).getByRole("button", { name: "Send to chat" }));
        await expect.poll(() => stagedQuotes(page)).toEqual([`In \`${LONG_DOC}\` line 3 (\`p\`):\n> A paragraph in a long file.\n\nLong note`]);
        await expect.poll(async () => (await stored(page, workspace)).map(comment => comment.path)).toEqual([DOC]);
        await expect(toggle(page).locator(".preview-review-count")).toHaveText("1");
        await expect(panel(page).locator(".preview-review-panel__list > .preview-review-group")).toHaveCount(0);
        await expect(panel(page).getByRole("button", { name: "Send to chat" })).toBeDisabled();

        // Open shows that file, whose comment is now listed first, checked and sent.
        await press(page, open);
        await expect(page.locator("#preview-path")).toHaveText(DOC);
        if (touch) await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
        await expect(panel(page).locator(".preview-review-others")).toHaveCount(0);
        await expect(panel(page).locator(".preview-review-panel__list > .preview-review-group .preview-review-group__path code")).toHaveText(DOC);
        await expect(item(page, "Second paragraph here.").locator('[data-flag="outdated"]')).toBeVisible();
        await press(page, panel(page).getByRole("button", { name: "Send to chat" }));
        await expect.poll(() => stagedQuotes(page)).toEqual([
          `In \`${LONG_DOC}\` line 3 (\`p\`):\n> A paragraph in a long file.\n\nLong note`,
          "In `review/notes.md` line 5 (`p`):\n> Second paragraph here.\n\nNote two",
        ]);
        await expect.poll(() => stored(page, workspace)).toEqual([]);
      } finally {
        await context.close();
      }
    });

    test("a rendered HTML page that leaves the workspace lists the opened file's comments under Other files, and Back lists them as shown again", async ({ browser, hub }) => {
      const workspace = hub.workspaces[0]!;
      await childChatControl(workspace, { action: "seed", title: "Review", items: [] });
      await fs.writeFile(path.join(workspace.path, HTML_DOC), HTML_DOC_TEXT);
      const context = await signedInContext(browser, hub, size);
      const externalOrigin = "https://review-external.example";
      await context.route(`${externalOrigin}/**`, route => route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>Outside</title><h1 id=\"outside\">Outside</h1>" }));
      try {
        const page = await context.newPage();
        await page.goto(workspace.sessionUrl);
        await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
        const touch = await isTouch(page);
        if (touch) await page.locator("#touch-tab-files").click();
        await openTreeFile(page, HTML_DOC);
        if (touch && (await page.locator("html").getAttribute("data-active-tab")) !== "preview") await page.locator("#touch-tab-preview").click();
        const frame = page.frameLocator("#preview > iframe.uatu-html-frame");
        await expect(frame.locator("#heading")).toBeVisible();
        await turnOnReview(page);
        await press(page, page.locator("#preview-pick-toggle"));
        await press(page, frame.locator("#heading"), START);
        await press(page, page.locator("#preview-pick-confirm").getByRole("button", { name: "Add comment" }));
        await writeNote(page, "Review page", "Page note");
        const shownGroup = panel(page).locator(".preview-review-panel__list > .preview-review-group");
        const send = panel(page).getByRole("button", { name: "Send to chat" });
        await expect(shownGroup.locator(".preview-review-group__path code")).toHaveText(HTML_DOC);
        await expect(send).toBeEnabled();

        // The page's own script leaves the workspace: no file is shown, so
        // the comment waits under Other files and nothing can be sent.
        await frame.locator("body").evaluate((_body, origin) => { location.href = `${origin}/landing.html`; }, externalOrigin);
        await expect(page.locator("#html-linked-notice")).toContainText("outside the workspace");
        await expect(shownGroup).toHaveCount(0);
        const others = panel(page).locator(".preview-review-others");
        await expect(others.locator("summary")).toHaveText("Other files (1)");
        await expect(others.locator(".preview-review-group__path code")).toHaveText(HTML_DOC);
        await expect(send).toBeDisabled();

        // Back shows the opened file again, with its comment.
        await press(page, page.locator("#html-linked-back"));
        await expect(frame.locator("#heading")).toBeVisible();
        await expect(shownGroup.locator(".preview-review-group__path code")).toHaveText(HTML_DOC);
        await expect(others).toHaveCount(0);
        await expect(send).toBeEnabled();
      } finally {
        await context.close();
      }
    });

    test("several marked elements pin one comment with an anchor for each, flagged and sent as one combined quote", async ({ browser, hub }, testInfo) => {
      const workspace = hub.workspaces[0]!;
      await childChatControl(workspace, { action: "seed", title: "Review", items: [] });
      const context = await signedInContext(browser, hub, size);
      try {
        const page = await openReviewDoc(context, workspace);
        await turnOnReview(page);
        await press(page, page.locator("#preview-pick-toggle"));
        const bar = page.locator("#preview-pick-confirm");
        // Marked out of document order.
        await press(page, page.locator("#preview p", { hasText: "Third paragraph here." }), START);
        await press(page, page.locator("#preview h1"), START);
        await expect(bar.locator(".preview-pick-confirm__label")).toHaveText("2 elements");
        await press(page, bar.getByRole("button", { name: "Add comment on 2" }));
        await expect(items(page)).toHaveCount(1);
        const comment = items(page).first();
        await expect(comment.locator(".preview-review-item__where")).toHaveText("2 elements");
        await expect(comment.locator(".preview-review-anchor__where")).toHaveText(["line 1 · h1", "line 7 · p"]);
        await expect(comment.locator(".preview-review-item__quote")).toHaveText(["Review notes", "Third paragraph here."]);
        await expect(toggle(page).locator(".preview-review-count")).toHaveText("1");
        await writeNote(page, "Review notes", "Align these");
        await expect.poll(() => stored(page, workspace)).toEqual([expect.objectContaining({
          quote: "Review notes", elementPath: "h1", lines: { start: 1, end: 1 }, note: "Align these",
          moreAnchors: [{ quote: "Third paragraph here.", elementPath: "p", lines: { start: 7, end: 7 } }],
        })]);
        await captureScreenshot(page, testInfo, `review-mode-several-elements-${size.name}`);

        // Only the changed element's quote is flagged.
        await fs.writeFile(path.join(workspace.path, DOC), DOC_TEXT.replace("Third paragraph here.", "Third paragraph rewritten."));
        await expect(page.locator("#preview p", { hasText: "Third paragraph rewritten." })).toBeVisible();
        await expect(comment.locator('[data-flag="outdated"]')).toBeVisible();
        await expect(comment.locator(".preview-review-anchor[data-outdated]")).toHaveCount(1);
        await expect(comment.locator(".preview-review-anchor[data-outdated] .preview-review-item__quote")).toHaveText("Third paragraph here.");

        await press(page, panel(page).getByRole("button", { name: "Send to chat" }));
        await expect.poll(() => stagedQuotes(page)).toEqual([[
          "In `review/notes.md`, 2 elements:",
          "Element `h1`, line 1:\n> Review notes",
          "Element `p`, line 7:\n> Third paragraph here.",
          "Align these",
        ].join("\n\n")]);
        await expect(items(page)).toHaveCount(0);
        await expect.poll(() => stored(page, workspace)).toEqual([]);
      } finally {
        await context.close();
      }
    });

    test("with no conversation, Send to chat offers the agents above the panel and writes without a conflict", async ({ browser, hub }, testInfo) => {
      const workspace = hub.workspaces[0]!;
      await childChatControl(workspace, { action: "agents", count: 2 });
      const context = await signedInContext(browser, hub, size);
      try {
        const page = await openReviewDoc(context, workspace);
        const conflicts: string[] = [];
        page.on("response", response => {
          if (response.status() === 409) conflicts.push(`${response.request().method()} ${response.url()}`);
        });
        await turnOnReview(page);
        await pinParagraph(page, "Second paragraph here.", "Note two");
        await expect.poll(async () => (await stored(page, workspace)).map(comment => comment.note)).toEqual(["Note two"]);

        await press(page, panel(page).getByRole("button", { name: "Send to chat" }));
        const menu = page.locator("#chat-agent-menu");
        await expect(menu).toBeVisible();
        await captureScreenshot(page, testInfo, `review-mode-agent-menu-${size.name}`);
        // A real click or tap: nothing (the review panel above all) may
        // intercept it.
        await press(page, menu.locator(".chat-agent-menu__item", { hasText: "Claude Code" }));
        await expect(menu).toHaveCount(0);
        await expect.poll(() => stagedQuotes(page)).toEqual(["In `review/notes.md` line 5 (`p`):\n> Second paragraph here.\n\nNote two"]);
        await expect(items(page)).toHaveCount(0);
        await expect.poll(() => stored(page, workspace)).toEqual([]);
        await expect(page.locator("#preview-quote-confirmation")).toBeVisible();
        expect(conflicts).toEqual([]);
      } finally {
        await context.close();
      }
    });

    test("comments survive a reload, and a second page refreshes after a removal", async ({ browser, hub }, testInfo) => {
      const workspace = hub.workspaces[0]!;
      const context = await signedInContext(browser, hub, size);
      try {
        const page = await openReviewDoc(context, workspace);
        await turnOnReview(page);
        await pinParagraph(page, "First paragraph here.", "Keep");
        await pinParagraph(page, "Second paragraph here.", "Drop");
        await expect.poll(async () => (await stored(page, workspace)).map(comment => comment.note).sort()).toEqual(["Drop", "Keep"]);

        await page.reload();
        await expect(page.locator("#preview-path")).toHaveText(DOC);
        await expect(toggle(page).locator(".preview-review-count")).toHaveText("2");
        await turnOnReview(page);
        await expect(items(page)).toHaveCount(2);
        await expect(item(page, "First paragraph here.").locator("textarea")).toHaveValue("Keep");

        const other = await openReviewDoc(context, workspace);
        await turnOnReview(other);
        await expect(items(other)).toHaveCount(2);

        await press(page, item(page, "Second paragraph here.").getByRole("button", { name: "Remove" }));
        await expect(items(page)).toHaveCount(1);
        // The other page hears the Hub's invalidation and re-reads, no reload.
        await expect(items(other)).toHaveCount(1);
        await expect(item(other, "First paragraph here.")).toBeVisible();
        await captureScreenshot(other, testInfo, `review-mode-second-page-${size.name}`);
      } finally {
        await context.close();
      }
    });

    test("a comment is flagged as possibly outdated after an edit, and as file missing after deletion", async ({ browser, hub }, testInfo) => {
      const workspace = hub.workspaces[0]!;
      const context = await signedInContext(browser, hub, size);
      try {
        const page = await openReviewDoc(context, workspace);
        await turnOnReview(page);
        await pinParagraph(page, "Second paragraph here.", "Reword");
        await pinParagraph(page, "Third paragraph here.", "Fine");
        const second = item(page, "Second paragraph here.");
        const third = item(page, "Third paragraph here.");
        await expect(second.locator('[data-flag="outdated"]')).toBeHidden();

        await fs.writeFile(path.join(workspace.path, DOC), DOC_TEXT.replace("Second paragraph here.", "Second paragraph rewritten."));
        await expect(page.locator("#preview p", { hasText: "Second paragraph rewritten." })).toBeVisible();
        await expect(second.locator('[data-flag="outdated"]')).toBeVisible();
        await expect(third.locator('[data-flag="outdated"]')).toBeHidden();
        // The original quote is kept.
        await expect(second.locator(".preview-review-item__quote")).toHaveText("Second paragraph here.");
        await captureScreenshot(page, testInfo, `review-mode-outdated-${size.name}`);

        await fs.rm(path.join(workspace.path, DOC));
        await expect(second.locator('[data-flag="missing"]')).toBeVisible();
        await expect(third.locator('[data-flag="missing"]')).toBeVisible();
        await expect(second.locator('[data-flag="outdated"]')).toBeHidden();
        // Still removable.
        await press(page, third.getByRole("button", { name: "Remove" }));
        await expect(items(page)).toHaveCount(1);
        await captureScreenshot(page, testInfo, `review-mode-missing-${size.name}`);
      } finally {
        await context.close();
      }
    });

    test("a review too large for one chat message is refused and kept", async ({ browser, hub }) => {
      const workspace = hub.workspaces[0]!;
      const context = await signedInContext(browser, hub, size);
      try {
        const page = await openReviewDoc(context, workspace);
        const status = await page.evaluate(async url => {
          const { revision } = await (await fetch(url)).json() as { revision: number };
          const comments = Array.from({ length: 20 }, (_, index) => ({ id: `big${index}`, path: "review/notes.md", quote: "q", note: "x".repeat(3900) }));
          return (await fetch(url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedRevision: revision, comments }) })).status;
        }, commentsUrl(workspace));
        expect(status).toBe(200);
        await expect(toggle(page).locator(".preview-review-count")).toHaveText("20");
        await turnOnReview(page);
        await press(page, panel(page).getByRole("button", { name: "Send to chat" }));
        await expect(panel(page).getByRole("alert")).toContainText("too large");
        await expect(page.locator("#chat-agent-menu")).toHaveCount(0);
        expect((await stored(page, workspace)).length).toBe(20);
        await expect.poll(() => stagedQuotes(page)).toEqual([]);
      } finally {
        await context.close();
      }
    });

    for (const action of ["reload", "close", "hidden", "pagehide"]) {
      test(`a focused note survives immediate ${action} before its save timer`, async ({ browser, hub }) => {
        const workspace = hub.workspaces[0]!;
        const context = await signedInContext(browser, hub, size);
        try {
          const page = await openReviewDoc(context, workspace);
          await turnOnReview(page);
          await pinParagraph(page, "First paragraph here.", "Before");
          await expect.poll(async () => (await stored(page, workspace))[0]?.note).toBe("Before");
          const field = items(page).locator("textarea");
          await field.fill("Just typed");
          if (action === "reload") await page.reload();
          else if (action === "close") await page.close({ runBeforeUnload: true });
          else {
            const keepalive = await page.evaluate(async action => {
              const original = window.fetch;
              const saves: boolean[] = [];
              window.fetch = (input, init) => {
                if (init?.method === "PUT" && String(input).includes("/api/hub/review-comments")) saves.push(init.keepalive === true);
                return original(input, init);
              };
              try {
                if (action === "hidden") {
                  Object.defineProperty(document, "hidden", { configurable: true, value: true });
                  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
                  document.dispatchEvent(new Event("visibilitychange"));
                } else window.dispatchEvent(new PageTransitionEvent("pagehide"));
                await Promise.resolve();
                return saves;
              } finally {
                window.fetch = original;
              }
            }, action);
            expect(keepalive).toEqual([true]);
          }
          // Read independently of the page's DOM and any local draft state.
          await expect.poll(async () => {
            const response = await context.request.get(new URL(commentsUrl(workspace), workspace.sessionUrl).href);
            return (await response.json()).comments[0]?.note;
          }).toBe("Just typed");
        } finally {
          await context.close();
        }
      });
    }

    test("a delayed older save does not undo a newer pagehide save", async ({ browser, hub }) => {
      const workspace = hub.workspaces[0]!;
      const context = await signedInContext(browser, hub, size);
      let release!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      try {
        const page = await openReviewDoc(context, workspace);
        await turnOnReview(page);
        await pinParagraph(page, "First paragraph here.", "Original");
        await expect.poll(async () => (await stored(page, workspace))[0]?.note).toBe("Original");
        let held = false;
        await page.route("**/api/hub/review-comments**", async route => {
          if (route.request().method() === "PUT" && !held) {
            held = true;
            await released;
          }
          await route.continue();
        });
        const field = item(page, "First paragraph here.").locator("textarea");
        await field.fill("Older");
        await field.blur();
        await expect.poll(() => held).toBe(true);
        await field.fill("Newest");
        const saved = page.waitForResponse(response => response.url().includes("/api/hub/review-comments")
          && response.request().method() === "PUT" && response.ok());
        await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
        await (await saved).finished();
        release();
        await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
        // A later edit must serialize after the delayed save and any retry.
        await pinParagraph(page, "Second paragraph here.", "Other");
        await expect.poll(async () => (await stored(page, workspace)).map(comment => comment.note)).toEqual(["Newest", "Other"]);
        await expect(field).toHaveValue("Newest");
        await expect(panel(page).getByRole("alert")).toBeHidden();
      } finally {
        release();
        await context.close();
      }
    });

    for (const save of ["blur", "pagehide"]) test(`sending immediately after typing clears the note even when its ${save} save is still pending`, async ({ browser, hub }) => {
      const workspace = hub.workspaces[0]!;
      await childChatControl(workspace, { action: "seed", title: "Review", items: [] });
      const context = await signedInContext(browser, hub, size);
      let release!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      try {
        const page = await openReviewDoc(context, workspace);
        await turnOnReview(page);
        await pinParagraph(page, "First paragraph here.", "Original");
        await expect.poll(async () => (await stored(page, workspace)).map(comment => comment.note)).toEqual(["Original"]);
        let held = false;
        await page.route("**/api/hub/review-comments**", async route => {
          if (route.request().method() === "PUT" && !held) {
            held = true;
            await released;
          }
          await route.continue();
        });
        const field = items(page).locator("textarea");
        await field.fill("Just typed");
        if (save === "pagehide") {
          await page.evaluate(() => {
            window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
            window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
          });
          await expect.poll(() => held).toBe(true);
        }
        const send = panel(page).getByRole("button", { name: "Send to chat" });
        await press(page, send);
        await expect.poll(() => held).toBe(true);
        release();
        await expect.poll(() => stagedQuotes(page)).toEqual([
          "In `review/notes.md` line 3 (`p`):\n> First paragraph here.\n\nJust typed",
        ]);
        await expect(items(page)).toHaveCount(0);
        await expect(send).toBeDisabled();
        await expect(panel(page).getByRole("alert")).toBeHidden();
        expect(await stored(page, workspace)).toEqual([]);
      } finally {
        release();
        await context.close();
      }
    });

    test("a comment edited on another device while sending is kept, not deleted", async ({ browser, hub }) => {
      const workspace = hub.workspaces[0]!;
      await childChatControl(workspace, { action: "agents", count: 2 });
      const context = await signedInContext(browser, hub, size);
      try {
        const page = await openReviewDoc(context, workspace);
        await turnOnReview(page);
        await pinParagraph(page, "First paragraph here.", "Old one");
        await pinParagraph(page, "Second paragraph here.", "Stays two");
        await expect.poll(async () => (await stored(page, workspace)).length).toBe(2);
        await press(page, panel(page).getByRole("button", { name: "Send to chat" }));
        const menu = page.locator("#chat-agent-menu");
        await expect(menu).toBeVisible();
        // Another device edits the first note while the agent is being chosen.
        await page.evaluate(async url => {
          const { revision, comments } = await (await fetch(url, { cache: "no-store" })).json() as { revision: number; comments: { note: string }[] };
          const edited = comments.map(comment => (comment.note === "Old one" ? { ...comment, note: "Edited elsewhere" } : comment));
          await fetch(url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedRevision: revision, comments: edited }) });
        }, commentsUrl(workspace));
        await press(page, menu.locator(".chat-agent-menu__item", { hasText: "Claude Code" }));
        await expect(panel(page).getByRole("alert")).toContainText("changed on another device");
        await expect.poll(async () => (await stored(page, workspace)).map(comment => comment.note)).toEqual(["Edited elsewhere"]);
      } finally {
        await context.close();
      }
    });

    test("a note edited while Send to chat creates the conversation is kept and saved", async ({ browser, hub }) => {
      const workspace = hub.workspaces[0]!;
      await childChatControl(workspace, { action: "agents", count: 2 });
      const context = await signedInContext(browser, hub, size);
      try {
        const page = await openReviewDoc(context, workspace);
        await turnOnReview(page);
        await pinParagraph(page, "First paragraph here.", "Old one");
        await pinParagraph(page, "Second paragraph here.", "Stays two");
        await expect.poll(async () => (await stored(page, workspace)).map(comment => comment.note).sort()).toEqual(["Old one", "Stays two"]);
        // Hold the new conversation's creation: the send waits on it.
        let release!: () => void;
        const released = new Promise<void>(resolve => { release = resolve; });
        let held!: () => void;
        const holding = new Promise<void>(resolve => { held = resolve; });
        await page.route(url => url.pathname.endsWith("/api/chat/conversations"), async route => {
          if (route.request().method() !== "POST") return route.continue();
          held();
          await released;
          await route.continue();
        });
        try {
          await press(page, panel(page).getByRole("button", { name: "Send to chat" }));
          const menu = page.locator("#chat-agent-menu");
          await expect(menu).toBeVisible();
          await press(page, menu.locator(".chat-agent-menu__item", { hasText: "Claude Code" }));
          await holding;
          // The user keeps editing the first note while the send is pending.
          const field = item(page, "First paragraph here.").locator("textarea");
          await press(page, field);
          await page.keyboard.press("End");
          await page.keyboard.type(", revised");
          release();
          await expect.poll(() => stagedQuotes(page)).toEqual([
            "In `review/notes.md` line 3 (`p`):\n> First paragraph here.\n\nOld one",
            "In `review/notes.md` line 5 (`p`):\n> Second paragraph here.\n\nStays two",
          ]);
          // The sent version is gone; the newer edit stays, and is saved.
          await expect(items(page)).toHaveCount(1);
          await expect(field).toHaveValue("Old one, revised");
          await field.blur();
          await expect.poll(async () => (await stored(page, workspace)).map(comment => comment.note)).toEqual(["Old one, revised"]);
          // Nothing claims another device changed it.
          await expect(panel(page).locator(".preview-review-panel__alert")).toBeHidden();
        } finally {
          release();
          await page.unrouteAll({ behavior: "ignoreErrors" });
        }
      } finally {
        await context.close();
      }
    });

    test("a note edited on two devices at once is not overwritten: the conflict is shown and the typed text kept", async ({ browser, hub }) => {
      const workspace = hub.workspaces[0]!;
      await childChatControl(workspace, { action: "seed", title: "Review", items: [] });
      const context = await signedInContext(browser, hub, size);
      try {
        const page = await openReviewDoc(context, workspace);
        await turnOnReview(page);
        await pinParagraph(page, "First paragraph here.", "Mine");
        await expect.poll(async () => (await stored(page, workspace)).map(comment => comment.note)).toEqual(["Mine"]);
        const field = item(page, "First paragraph here.").locator("textarea");
        // This device starts editing; meanwhile another device edits the same note.
        await press(page, field);
        await page.evaluate(async url => {
          const { revision, comments } = await (await fetch(url, { cache: "no-store" })).json() as { revision: number; comments: { note: string }[] };
          const edited = comments.map(comment => ({ ...comment, note: "Theirs" }));
          await fetch(url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedRevision: revision, comments: edited }) });
        }, commentsUrl(workspace));
        await field.press("End");
        await page.keyboard.type(" more");
        // A lifecycle flush must not overwrite the concurrent change,
        // whether this tab has already seen its live notification or not.
        await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
        await field.blur();
        await expect(panel(page).getByRole("alert")).toContainText("changed on another device");
        await expect(panel(page).getByRole("alert")).toContainText("Theirs");
        await expect(field).toHaveValue("Mine more");
        // Sending our text must not hide the conflict or remove their note.
        await press(page, panel(page).getByRole("button", { name: "Send to chat" }));
        await expect(page.locator("#preview-quote-confirmation")).toBeVisible();
        await expect.poll(() => stagedQuotes(page)).toEqual([
          "In `review/notes.md` line 3 (`p`):\n> First paragraph here.\n\nMine more",
        ]);
        await expect(panel(page).getByRole("alert")).toContainText("Theirs");
        await expect(panel(page).getByRole("alert")).toContainText("type in it again");
        await expect(field).toHaveValue("Mine more");
        expect((await stored(page, workspace)).map(comment => comment.note)).toEqual(["Theirs"]);
        // Editing again after seeing the conflict saves this device's text.
        await press(page, field);
        await field.press("End");
        await page.keyboard.type("!");
        await field.blur();
        await expect.poll(async () => (await stored(page, workspace)).map(comment => comment.note)).toEqual(["Mine more!"]);
      } finally {
        await context.close();
      }
    });

    test("a second note save queued behind this tab's slow first save is not reported as another device's edit", async ({ browser, hub }) => {
      const workspace = hub.workspaces[0]!;
      const context = await signedInContext(browser, hub, size);
      try {
        const page = await openReviewDoc(context, workspace);
        await turnOnReview(page);
        await pinParagraph(page, "First paragraph here.", "Mine");
        await expect.poll(async () => (await stored(page, workspace)).map(comment => comment.note)).toEqual(["Mine"]);
        // The next note save is slow to reach the Hub.
        let slowed = false;
        await page.route("**/api/hub/review-comments**", async route => {
          if (route.request().method() === "PUT" && !slowed) {
            slowed = true;
            await new Promise(resolve => setTimeout(resolve, 1_500));
          }
          await route.continue();
        });
        const field = item(page, "First paragraph here.").locator("textarea");
        await press(page, field);
        await field.press("End");
        await page.keyboard.type(" one");
        await field.blur();
        await expect.poll(() => slowed).toBe(true);
        // A second edit is saved while the first is still on its way.
        await press(page, field);
        await field.press("End");
        await page.keyboard.type(" two");
        await field.blur();
        await expect.poll(async () => (await stored(page, workspace)).map(comment => comment.note)).toEqual(["Mine one two"]);
        await expect(panel(page).getByRole("alert")).toBeHidden();
        await expect(field).toHaveValue("Mine one two");
      } finally {
        await context.close();
      }
    });

    test("turning review on while picking renames the picker and its bar; the touch controls are full targets", async ({ browser, hub }) => {
      const workspace = hub.workspaces[0]!;
      const context = await signedInContext(browser, hub, size);
      try {
        const page = await openReviewDoc(context, workspace);
        const pick = page.locator("#preview-pick-toggle");
        const add = page.locator("#preview-pick-confirm .preview-pick-confirm__add");
        await expect(pick).toHaveAttribute("aria-label", "Pick elements to add to chat");
        await press(page, pick);
        await expect(add).toHaveText("Add to chat");
        await turnOnReview(page);
        // Still picking: the toggle and the bar now name the comment.
        await expect(pick).toHaveAttribute("aria-pressed", "true");
        await expect(pick).toHaveAttribute("aria-label", "Pick elements to comment on");
        await expect(add).toHaveText("Add comment");
        if (await isTouch(page)) {
          for (const control of [pick, toggle(page), panel(page).getByRole("button", { name: "Close review" })]) {
            await expectTouchTarget(control, (await control.getAttribute("aria-label")) ?? "control");
          }
        }
        await press(page, panel(page).getByRole("button", { name: "Close review" }));
        await expect(pick).toHaveAttribute("aria-label", "Pick elements to add to chat");
        await expect(add).toHaveText("Add to chat");
      } finally {
        await context.close();
      }
    });

    test("pinning beyond the cap is refused with a message naming the limit", async ({ browser, hub }) => {
      const workspace = hub.workspaces[0]!;
      const context = await signedInContext(browser, hub, size);
      try {
        const page = await openReviewDoc(context, workspace);
        const status = await page.evaluate(async url => {
          const { revision } = await (await fetch(url)).json() as { revision: number };
          const comments = Array.from({ length: 200 }, (_, index) => ({ id: `c${index}`, path: "other.md", quote: "q", note: "" }));
          return (await fetch(url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedRevision: revision, comments }) })).status;
        }, commentsUrl(workspace));
        expect(status).toBe(200);
        await expect(toggle(page).locator(".preview-review-count")).toHaveText("200");
        await turnOnReview(page);
        await selectParagraph(page, "First paragraph here.");
        await press(page, page.locator("#preview-add-to-chat"));
        await expect(panel(page).getByRole("alert")).toContainText("at most 200 review comments");
        expect((await stored(page, workspace)).length).toBe(200);
      } finally {
        await context.close();
      }
    });
  });
}

// At touch size review mode's sheet lies over the bottom of Preview, where a
// box held at the bottom edge scrolls it: the preview scrolls, not the
// sheet's comment list under the finger.
test("at touch size, a box held at Preview's bottom edge over review mode's sheet scrolls the preview, not the comment list", async ({ browser, hub }) => {
  const workspace = hub.workspaces[0]!;
  const longDoc = "review/long.md";
  await fs.mkdir(path.join(workspace.path, "review"), { recursive: true });
  await fs.writeFile(path.join(workspace.path, longDoc), `# Long\n\n${Array.from({ length: 60 }, (_, index) => `Paragraph ${index + 1} of the long review.`).join("\n\n")}\n`);
  const context = await signedInContext(browser, hub, SIZES[1]);
  try {
    const page = await openReviewDoc(context, workspace, longDoc);
    const status = await page.evaluate(async ({ url, doc }) => {
      const { revision } = await (await fetch(url)).json() as { revision: number };
      const comments = Array.from({ length: 12 }, (_, index) => ({ id: `c${index}`, path: doc, quote: `Paragraph ${index + 1} of the long review.`, note: `Note ${index + 1}` }));
      return (await fetch(url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedRevision: revision, comments }) })).status;
    }, { url: commentsUrl(workspace), doc: longDoc });
    expect(status).toBe(200);
    await turnOnReview(page);
    await expect(items(page)).toHaveCount(12);
    const list = panel(page).locator(".preview-review-panel__list");
    expect(await list.evaluate(element => element.scrollHeight > element.clientHeight + 100)).toBe(true);
    const listTop = () => list.evaluate(element => element.scrollTop);
    const previewTop = () => page.evaluate(() => Math.max(document.scrollingElement?.scrollTop ?? 0, document.body.scrollTop, document.querySelector(".preview-shell")?.scrollTop ?? 0));
    expect(await previewTop()).toBe(0);

    await press(page, page.locator("#preview-pick-toggle"));
    await expect(page.locator("uatu-picker-overlay")).toHaveCount(1);
    // From the first paragraph shown clear of the header, the bar and the
    // sheet, into the bottom edge zone, over the sheet's comment list.
    const start = await page.locator("#preview p").evaluateAll(paragraphs => {
      for (const paragraph of paragraphs) {
        const rect = paragraph.getBoundingClientRect();
        const point = { x: rect.left + 4, y: rect.top + rect.height / 2 };
        if (document.elementFromPoint(point.x, point.y) === paragraph) return point;
      }
      return null;
    });
    expect(start).not.toBeNull();
    const listBox = (await list.boundingBox())!;
    await cdpTouchDrag(page, start!, { x: listBox.x + listBox.width / 2, y: listBox.y + listBox.height - 4 }, {
      longPress: page,
      atEnd: () => expect.poll(previewTop, { message: "the preview scrolls while the box is held at its bottom edge" }).toBeGreaterThan(200),
    });
    expect(await listTop()).toBe(0);
  } finally {
    await context.close();
  }
});

// A narrow desktop window stacks the sidebar over the preview and puts the
// review toggle near the window's left edge: the popover stays inside it.
test("in a narrow desktop window, the review popover stays inside the window", async ({ browser, hub }, testInfo) => {
  const workspace = hub.workspaces[0]!;
  await fs.mkdir(path.join(workspace.path, "review"), { recursive: true });
  await fs.writeFile(path.join(workspace.path, DOC), DOC_TEXT);
  const context = await signedInContext(browser, hub, { name: "desktop", options: { viewport: { width: 600, height: 900 }, hasTouch: false, isMobile: false } } as unknown as Size);
  try {
    const page = await openReviewDoc(context, workspace);
    await toggle(page).scrollIntoViewIfNeeded();
    await turnOnReview(page);
    const box = (await panel(page).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(8);
    expect(box.x + box.width).toBeLessThanOrEqual(600 - 8 + 0.5);
    expect(box.y + box.height).toBeLessThanOrEqual(900 - 8 + 0.5);
    await captureScreenshot(page, testInfo, "review-mode-panel-narrow-desktop");
  } finally {
    await context.close();
  }
});

// An unfolded iPhone Duo in landscape (foldable-helpers.ts): with Chat in
// front, Preview shows in a pane beside it, and review mode works there. Its
// sheet covers Preview's pane, not Chat, and what it sends lands in the
// Chat beside it.
test("in a touch split, review mode's sheet covers Preview's pane beside Chat and sends to it", async ({ browser, hub }, testInfo) => {
  const workspace = hub.workspaces[0]!;
  await fs.mkdir(path.join(workspace.path, "review"), { recursive: true });
  await fs.writeFile(path.join(workspace.path, DOC), DOC_TEXT);
  await childChatControl(workspace, { action: "seed", title: "Review", items: [] });
  const display = DUO.unfoldedLandscape;
  const context = await signedInContext(browser, hub, { name: "touch", options: { viewport: display.viewport, hasTouch: true, isMobile: true } } as unknown as Size);
  try {
    const page = await context.newPage();
    await onDisplay(page, display, { documents: true });
    await page.goto(workspace.sessionUrl);
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    await page.locator("#touch-tab-files").click();
    await openTreeFile(page, DOC);
    await page.locator("#touch-tab-chat").click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "side");
    await expect(page.locator("#preview h1")).toHaveText("Review notes");

    await turnOnReview(page);
    const shell = (await page.locator(".preview-shell").boundingBox())!;
    const sheet = (await panel(page).boundingBox())!;
    expect(sheet.x).toBeGreaterThanOrEqual(shell.x - 0.5);
    expect(sheet.x + sheet.width).toBeLessThanOrEqual(shell.x + shell.width + 0.5);
    expect(sheet.y + sheet.height).toBeCloseTo(shell.y + shell.height, 0);

    await pinParagraph(page, "Second paragraph here.", "In the pane");
    await press(page, panel(page).getByRole("button", { name: "Send to chat" }));
    await expect.poll(() => stagedQuotes(page)).toEqual([`In \`${DOC}\` line 5 (\`p\`):\n> Second paragraph here.\n\nIn the pane`]);
    await expect(page.locator("#chat-attachments .chat-quote-chip")).toBeVisible();
    await captureScreenshot(page, testInfo, "review-mode-touch-split");
  } finally {
    await context.close();
  }
});

// Unfolded in portrait, Preview's pane is a band stacked with Chat's, shorter
// than the sheet's usual share of the screen: the sheet is sized to the pane,
// with room above it for the picker's bar, so its header, Close and the bar
// all stay inside the pane.
// A 620-pixel-wide tablet stacks its split too, and there the bar puts its
// status on a row above its buttons: the room kept for it is the bar's own
// height, not a one-row estimate.
const STACKED_DISPLAYS = [
  { name: "an unfolded iPhone Duo", display: DUO.unfoldedPortrait, shot: "review-mode-touch-stacked-split" },
  { name: "a 620-pixel-wide tablet", display: { viewport: { width: 620, height: 900 }, points: { top: 24, right: 0, bottom: 20, left: 0 }, rest: 1 } as Display, shot: null },
] as const;

for (const { name, display, shot } of STACKED_DISPLAYS) test(`in a stacked touch split on ${name}, review mode's sheet and the picker's bar stay inside Preview's pane, below its header`, async ({ browser, hub }, testInfo) => {
  test.slow();
  const workspace = hub.workspaces[0]!;
  await fs.mkdir(path.join(workspace.path, "review"), { recursive: true });
  await fs.writeFile(path.join(workspace.path, DOC), DOC_TEXT);
  await childChatControl(workspace, { action: "seed", title: "Review", items: [] });
  const context = await signedInContext(browser, hub, { name: "touch", options: { viewport: display.viewport, hasTouch: true, isMobile: true } } as unknown as Size);
  try {
    const page = await context.newPage();
    await onDisplay(page, display, { documents: true });
    await page.goto(workspace.sessionUrl);
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    await page.locator("#touch-tab-files").click();
    await openTreeFile(page, DOC);
    await page.locator("#touch-tab-chat").click();
    const split = page.locator("#split-toggle");
    if ((await split.getAttribute("aria-pressed")) !== "true") await split.click();
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    await expect(page.locator("#preview h1")).toHaveText("Review notes");
    // Enough comments on the shown file to fill the sheet to its limit.
    const status = await page.evaluate(async ({ url, doc }) => {
      const { revision } = await (await fetch(url)).json() as { revision: number };
      const comments = Array.from({ length: 12 }, (_, index) => ({ id: `c${index}`, path: doc, quote: "First paragraph here.", lines: { start: 3, end: 3 }, elementPath: "p", note: `Note ${index + 1}` }));
      return (await fetch(url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedRevision: revision, comments }) })).status;
    }, { url: commentsUrl(workspace), doc: DOC });
    expect(status).toBe(200);
    await expect(toggle(page).locator(".preview-review-count")).toHaveText("12");

    await turnOnReview(page);
    const shell = (await page.locator(".preview-shell").boundingBox())!;
    // The pane's header, with the picker's toggle, stays clear of the sheet.
    const header = (await page.locator(".preview-header").boundingBox())!;
    expect((await panel(page).boundingBox())!.y, "the sheet starts below Preview's header").toBeGreaterThanOrEqual(header.y + header.height - 0.5);
    await press(page, page.locator("#preview-pick-toggle"));
    const bar = page.locator("#preview-pick-confirm");
    await expect(bar).toBeVisible();
    const inPane = async (locator: ReturnType<Page["locator"]>, name: string) => {
      const box = (await locator.boundingBox())!;
      expect(box.y, `${name} starts inside Preview's pane`).toBeGreaterThanOrEqual(shell.y - 0.5);
      expect(box.y + box.height, `${name} ends inside Preview's pane`).toBeLessThanOrEqual(shell.y + shell.height + 0.5);
      return box;
    };
    // The ResizeObserver repositions the sheet after the bar wraps.
    await expect.poll(() => page.evaluate(() => {
      const bar = document.querySelector("#preview-pick-confirm")!.getBoundingClientRect();
      const sheet = document.querySelector("#preview-review-panel")!.getBoundingClientRect();
      return bar.bottom - sheet.top;
    })).toBeLessThanOrEqual(0.5);
    const sheet = await inPane(panel(page), "the sheet");
    expect(sheet.y + sheet.height).toBeCloseTo(shell.y + shell.height, 0);
    await inPane(panel(page).locator(".preview-review-panel__header"), "the sheet's header");
    await inPane(panel(page).getByRole("button", { name: "Close review" }), "Close");
    const barBox = await inPane(bar, "the picker's bar");
    // Preview's header stays uncovered, with the picker's toggle in it.
    const headerNow = (await page.locator(".preview-header").boundingBox())!;
    expect(barBox.y, "the bar starts below Preview's header").toBeGreaterThanOrEqual(headerNow.y + headerNow.height - 0.5);
    if (shot) await captureScreenshot(page, testInfo, shot);

    await press(page, panel(page).getByRole("button", { name: "Close review" }));
    await expect(panel(page)).toBeHidden();
  } finally {
    await context.close();
  }
});
