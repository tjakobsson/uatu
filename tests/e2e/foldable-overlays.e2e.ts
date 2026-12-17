// What opens over a touch surface stays inside the usable area
// (touch-navigation, "Overlays clear a side inset"): one check per overlay on
// an iPhone Duo's cover display, whose status column takes 112 px of the
// right edge, and on its inner display in portrait, whose status area is a
// band along the top that sheets, dialogs and notices keep whole.
//
// The chat configuration sheet and the find bar are in
// foldable-layout.e2e.ts, the workspace switcher, the worktree dialog and the
// attention notices in foldable-layout-hub.e2e.ts.

import type { APIRequestContext, Page } from "@playwright/test";

import { log, openShellRow, shell } from "./chat-shell-helpers";
import { captureScreenshot } from "./evidence";
import { expect, test } from "./fixtures";
import { DUO, edgesOf, onDisplay, underInsets, usableArea, pageScrollTop, scrollPageTo, type Display } from "./foldable-helpers";
import { checkerboardPng, expectViewerOpen, tapDiagramOpen } from "./media-viewer-helpers";
import { waitForTerminalReady } from "./terminal-helpers";
import { treeRow } from "./tree-helpers";

const LONG = `# Long\n\n${Array.from({ length: 60 }, (_, index) => `## Section ${index} with a heading long enough to reach the right edge of a narrow panel\n\nLine ${index} of a paragraph that is long enough to reach the right edge of the page on the widest display.`).join("\n\n")}\n`;

type Boot = {
  /** Chat on the OpenCode 2.x fake, which answers a side question and runs workers. */
  workers?: boolean;
  /** A finished shell command with wide output in the seeded conversation. */
  shellOutput?: boolean;
};

async function boot(page: Page, request: APIRequestContext, display: Display, options: Boot = {}): Promise<void> {
  await request.post("/__e2e/reset", { data: { follow: false, extras: { "long.md": LONG } } });
  const chat = options.workers
    ? await request.post("/__e2e/chat", { data: { action: "agents", stack: "opencode-v2", backgroundPreview: true } })
    : await request.post("/__e2e/chat", { data: { action: "seed", title: "Overlays", items: [
      { id: "message:first", type: "user_message", createdAt: 1, text: "A conversation" },
      ...(options.shellOutput ? [shell("command", log(60, true), "completed")] : []),
    ], older: [] } });
  expect(chat.ok()).toBe(true);
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await onDisplay(page, display);
  await page.goto(`/?t=${encodeURIComponent(token)}`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
}

/** Chat in front with a conversation of its own, on the OpenCode 2.x fake. */
async function newConversation(page: Page): Promise<string> {
  await page.locator("#touch-tab-chat").click();
  // A press while the chat is still loading starts nothing.
  await expect(page.locator("#chat-state")).not.toContainText("Loading chat");
  await page.getByRole("button", { name: "New conversation", exact: true }).click();
  await expect(page.locator("#chat-conversation-select")).not.toHaveValue("");
  return page.locator("#chat-conversation-select").inputValue();
}

/** The box of the first element `selector` matches. */
const box = (page: Page, selector: string) => page.locator(selector).first().evaluate(element => {
  const rect = element.getBoundingClientRect();
  return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
});

/** Each of `selectors` is shown and its whole box is inside the usable area. */
async function expectInside(page: Page, display: Display, selectors: string[]): Promise<void> {
  const area = usableArea(display);
  for (const selector of selectors) {
    await expect(page.locator(selector).first(), selector).toBeVisible();
    const rect = await box(page, selector);
    expect(rect.left, `${selector} left`).toBeGreaterThanOrEqual(area.left - 0.5);
    expect(rect.top, `${selector} top`).toBeGreaterThanOrEqual(area.top - 0.5);
    expect(rect.right, `${selector} right`).toBeLessThanOrEqual(area.right + 0.5);
    expect(rect.bottom, `${selector} bottom`).toBeLessThanOrEqual(area.bottom + 0.5);
  }
}

/** What is under an inset while an overlay that covers the screen is open. It keeps the whole
 *  top inset. A popover or a notice leaves the surface showing, which may use the band beside a
 *  status cluster: those are checked with `expectInside` and the surface's own rule. */
const clear = (page: Page, display: Display) => underInsets(page, display, undefined, { overlay: true });

test.use({ hasTouch: true, isMobile: true });

test.describe("overlays beside a rail in a left inset", () => {
  // The cover display in landscape, turned so the status column is on the left.
  const display: Display = { ...DUO.foldedLandscape, points: { top: 0, right: 0, bottom: 34, left: 84 } };

  test("the shell output window starts at the rail and pads for no inset there", async ({ page, request }) => {
    expect(edgesOf(display).tabBar).toBe("rail-left");
    await boot(page, request, display, { shellOutput: true });
    await expect(page.locator("html")).toHaveAttribute("data-tab-bar", "rail-left");
    await page.locator("#touch-tab-chat").click();
    await openShellRow(page.locator("#chat-timeline"), "shell:a");
    await page.locator('.chat-shell-output[data-shell-item-id="shell:a"]').getByRole("button", { name: "Pop out", exact: true }).tap();
    const output = page.getByRole("region", { name: "Shell output window" });
    await expect(output).toHaveClass(/is-full-area/);
    const shown = await box(page, ".chat-shell-window");
    const tabs = await box(page, "#touch-tab-bar");
    // Beside the rail, not over it.
    expect(shown.left).toBeGreaterThanOrEqual(tabs.right - 0.5);
    // The inset is the rail's: the output starts at the window's own edge.
    expect((await box(page, ".chat-shell-window .chat-shell-viewport")).left).toBeLessThanOrEqual(shown.left + 24);
    await expectInside(page, display, [".chat-shell-window-title", ".chat-shell-window-header button:last-child", ".chat-shell-window .chat-shell-viewport"]);
  });
});

test.describe("overlays beside a rail in a right inset: iPhone Duo, folded", () => {
  const display = DUO.folded;

  test("the terminal's session sheet keeps Kill beside the rail, not behind it", async ({ page, request }, testInfo) => {
    expect(edgesOf(display).tabBar).toBe("rail-right");
    await boot(page, request, display);
    await page.locator("#touch-tab-terminal").click();
    await waitForTerminalReady(page);
    await page.locator("#terminal-keybar .terminal-keybar-switch").click();
    await expect(page.locator("#terminal-switcher")).toBeVisible();
    const kill = page.locator(".terminal-switcher-kill").first();
    await expect(kill).toBeVisible();
    const tabs = await box(page, "#touch-tab-bar");
    expect((await box(page, ".terminal-switcher-kill")).right).toBeLessThanOrEqual(tabs.left + 0.5);
    // What a tap on it reaches is the button, not a tab.
    expect(await kill.evaluate(button => {
      const rect = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
    })).toBe(true);
    await expectInside(page, display, [".terminal-switcher-heading", ".terminal-switcher-select", ".terminal-switcher-kill"]);
    await captureScreenshot(page, testInfo, "overlay-folded-terminal-sessions");
  });
});

for (const name of ["folded", "unfoldedPortrait"] as const) {
  const display = DUO[name];

  test.describe(`overlays on an iPhone Duo, ${name}`, () => {
    test("the image viewer keeps its caption and its controls inside the usable area", async ({ page, request }, testInfo) => {
      await boot(page, request, display);
      await page.locator("#touch-tab-chat").click();
      await expect(page.locator("#chat-send")).toBeVisible();
      const uploaded = page.waitForResponse(response => response.url().includes("/attachments") && response.request().method() === "POST");
      // Wider than the screen, so the fitted image reaches as far as the viewer lets it.
      await page.locator("#chat-attach-input").setInputFiles({ name: "a screenshot with a long name that the caption shows in full.png", mimeType: "image/png", buffer: checkerboardPng(1600, 400) });
      expect((await uploaded).status()).toBe(201);
      await page.locator("#chat-attachments .chat-attachment-view").click();
      await expectViewerOpen(page);
      // The image may run under an inset. What is read and pressed may not.
      await expectInside(page, display, [".media-viewer-caption", ".media-viewer-toolbar", ".media-viewer-close"]);
      expect(await clear(page, display)).toEqual([]);
      // The chrome is laid out in screen points and so are its margins: centred
      // in the usable area, 0.75rem of points under its top and 1rem above its
      // bottom. An inset counted in CSS pixels pushes it a third further in.
      const area = usableArea(display);
      const toolbar = await box(page, ".media-viewer-toolbar");
      const caption = await box(page, ".media-viewer-caption");
      expect(Math.abs((toolbar.left + toolbar.right) / 2 - (area.left + area.right) / 2), "toolbar centre").toBeLessThanOrEqual(1);
      expect(Math.abs((caption.left + caption.right) / 2 - (area.left + area.right) / 2), "caption centre").toBeLessThanOrEqual(1);
      expect(Math.abs(caption.top - (area.top + 12 / display.rest)), "caption top").toBeLessThanOrEqual(1);
      expect(Math.abs(toolbar.bottom - (area.bottom - 16 / display.rest)), "toolbar bottom").toBeLessThanOrEqual(1);
      await captureScreenshot(page, testInfo, `overlay-${name}-image-viewer`);
    });

    test("the diagram viewer keeps its controls inside the usable area", async ({ page, request }, testInfo) => {
      await boot(page, request, display);
      await page.locator("#touch-tab-files").click();
      await treeRow(page, "diagram.md").click();
      await expect(page.locator("#preview-path")).toHaveText("diagram.md");
      await page.locator("#touch-tab-preview").click();
      await tapDiagramOpen(page);
      await expectInside(page, display, [".media-viewer-toolbar", ".media-viewer-close"]);
      expect(await clear(page, display)).toEqual([]);
      await captureScreenshot(page, testInfo, `overlay-${name}-diagram-viewer`);
    });

    test("the side answer keeps its text and its close control inside the usable area", async ({ page, request }, testInfo) => {
      await boot(page, request, display, { workers: true });
      await newConversation(page);
      await page.route("**/aside", route => route.fulfill({ json: { text: `# Side answer\n\n${"A paragraph of the answer that is long enough to wrap at the right edge of the reader on any display.\n\n".repeat(30)}` } }));
      await page.locator("#chat-input").fill("/btw Summarize it");
      await page.locator("#chat-send").tap();
      const ready = page.locator("#chat-aside-ready");
      await expect(ready).toHaveText("Side answer ready");
      await page.locator("#chat-input").blur();
      await ready.tap();
      await expect(page.locator("#chat-aside-dialog")).toBeVisible();
      await expectInside(page, display, ["#chat-aside-dialog", "#chat-aside-close"]);
      expect(await clear(page, display)).toEqual([]);
      await captureScreenshot(page, testInfo, `overlay-${name}-side-answer`);
    });

    test("the action confirmation keeps its text and its buttons inside the usable area", async ({ page, request }, testInfo) => {
      await boot(page, request, display, { workers: true });
      const conversationId = await newConversation(page);
      await page.locator("#chat-input").fill("Start parent");
      const accepted = page.waitForResponse(response => response.url().endsWith("/prompts"));
      await page.locator("#chat-send").tap();
      expect((await accepted).ok()).toBe(true);
      // A blocking worker and a detached one: Stop then stops the parent only, and asks first.
      for (const background of [false, true]) {
        expect((await request.post("/__e2e/chat", { data: { action: "opencode", op: "launchWorker", conversationId, background } })).ok()).toBe(true);
      }
      await page.getByRole("button", { name: "Stop parent", exact: true }).tap();
      const dialog = page.getByRole("dialog", { name: "Stop parent?", exact: true });
      await expect(dialog).toBeVisible();
      await expectInside(page, display, ["#chat-action-confirm", "#chat-action-confirm-accept"]);
      expect(await clear(page, display)).toEqual([]);
      await captureScreenshot(page, testInfo, `overlay-${name}-action-confirmation`);
      await dialog.getByRole("button", { name: "Cancel", exact: true }).tap();
      await expect(dialog).toBeHidden();
    });

    test("the shell output window keeps its text and Return to chat inside the usable area, and leaves the tabs showing", async ({ page, request }, testInfo) => {
      await boot(page, request, display, { shellOutput: true });
      await page.locator("#touch-tab-chat").click();
      await openShellRow(page.locator("#chat-timeline"), "shell:a");
      await page.locator('.chat-shell-output[data-shell-item-id="shell:a"]').getByRole("button", { name: "Pop out", exact: true }).tap();
      const output = page.getByRole("region", { name: "Shell output window" });
      // Touch mode gives the output the whole area the tabs leave.
      await expect(output).toHaveClass(/is-full-area/);
      await expect(output.getByRole("button", { name: "Return to chat" })).toBeFocused();
      const bar = edgesOf(display).tabBar;
      await expect(page.locator("html")).toHaveAttribute("data-tab-bar", bar);
      const shown = await box(page, ".chat-shell-window");
      const tabs = await box(page, "#touch-tab-bar");
      if (bar === "bottom") expect(shown.bottom).toBeLessThanOrEqual(tabs.top + 0.5);
      // Beside a rail, not over it.
      else {
        expect(shown.right).toBeLessThanOrEqual(tabs.left + 0.5);
        // And it does not pad for the inset the rail is in: the output runs to the window's edge.
        expect((await box(page, ".chat-shell-window .chat-shell-viewport")).right).toBeGreaterThanOrEqual(shown.right - 24);
      }
      // Every tab is still the element under its own middle.
      const buttons = page.locator("#touch-tab-files, #touch-tab-preview, #touch-tab-chat, #touch-tab-terminal");
      await expect(buttons).toHaveCount(4);
      const covered = await buttons.evaluateAll(tabs => tabs.filter(tab => {
        const box = tab.getBoundingClientRect();
        return !(box.width > 0 && tab.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)));
      }).map(tab => tab.id));
      expect(covered).toEqual([]);
      // The window's own box runs under the insets and pads for them: what is read and pressed is inside.
      await expectInside(page, display, [".chat-shell-window-title", ".chat-shell-window-header button:last-child", ".chat-shell-window .chat-shell-viewport"]);
      expect(await clear(page, display)).toEqual([]);
      await captureScreenshot(page, testInfo, `overlay-${name}-shell-output`);
    });

    test("the Files options popover keeps its controls inside the usable area", async ({ page, request }, testInfo) => {
      await boot(page, request, display);
      await page.locator("#touch-tab-files").click();
      await expect(page.locator(".sidebar")).toBeVisible();
      await page.getByRole("button", { name: "Files options", exact: true }).click();
      await expect(page.getByRole("checkbox", { name: "Show ignored files" })).toBeVisible();
      // The popover is placed under its button once it has opened.
      const trigger = await box(page, ".files-options-trigger");
      await expect.poll(async () => (await box(page, ".files-options-content")).top).toBeGreaterThanOrEqual(trigger.bottom);
      await expectInside(page, display, [".files-options-content"]);
      expect(await underInsets(page, display)).toEqual([]);
      await captureScreenshot(page, testInfo, `overlay-${name}-files-options`);
    });

    test("the outline keeps its filter and its headings inside the usable area", async ({ page, request }, testInfo) => {
      await boot(page, request, display);
      await page.locator("#touch-tab-files").click();
      await treeRow(page, "long.md").click();
      await expect(page.locator("#preview-title")).toHaveText("Long");
      await page.locator("#touch-tab-preview").click();
      await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
      await page.locator("#outline-toggle").click();
      await expect(page.locator(".uatu-outline")).toBeVisible();
      await expectInside(page, display, [".uatu-outline-head button", ".uatu-outline-filter", ".uatu-outline-link", ".uatu-outline-list"]);
      if (name === "folded") {
        // A sheet over the document: as wide as the room between the insets,
        // with no second inset inside it, and down to the bottom safe edge.
        // The rail beside it is a column of tabs, not a strip to end above.
        await expect(page.locator(".uatu-outline")).toHaveAttribute("data-presentation", "sheet");
        const area = usableArea(display);
        const sheet = await box(page, ".uatu-outline");
        expect(sheet.left).toBeCloseTo(area.left, 0);
        expect(sheet.right).toBeCloseTo(area.right, 0);
        expect(sheet.bottom).toBeCloseTo(area.bottom, 0);
        expect((await box(page, ".uatu-outline-head")).right).toBeCloseTo(area.right, 0);
      }
      // The outline leaves Preview's header showing, which may sit in the
      // band beside a status cluster. Under a rail the page behind the sheet
      // scrolls as a whole and runs on under the bottom inset, where the
      // sheet paints its colour over it: the bottom is checked on the
      // sheet's own list above.
      expect(await underInsets(page, display, edgesOf(display).tabBar === "bottom" ? undefined : ["top", "right", "left"])).toEqual([]);
      await captureScreenshot(page, testInfo, `overlay-${name}-outline`);
    });

    test("the stale-client notice keeps its message and Reload inside the usable area", async ({ page, request }, testInfo) => {
      await boot(page, request, display);
      await page.locator("#touch-tab-chat").click();
      await expect(page.locator("#chat-send")).toBeVisible();
      // The notice as shell/freshness.ts builds it. A build mismatch cannot be
      // staged here: the server's next state payload reports the same build as
      // the page and takes the notice down again.
      await page.evaluate(() => {
        const notice = document.createElement("div");
        notice.id = "stale-client-notice";
        notice.className = "stale-client-notice";
        notice.setAttribute("role", "alert");
        const message = document.createElement("span");
        message.className = "stale-client-notice-message";
        message.textContent = "This page is running a different build than the server (0.0.0-e2e+abcdef0). Reload to update.";
        const action = document.createElement("button");
        action.type = "button";
        action.className = "stale-client-notice-action";
        action.textContent = "Reload";
        notice.append(message, action);
        document.body.appendChild(notice);
      });
      await expectInside(page, display, [".stale-client-notice-message", ".stale-client-notice-action"]);
      expect(await underInsets(page, display)).toEqual([]);
      // Beside a rail, not over it: every tab is still the element under its own middle.
      if (await page.locator("html").getAttribute("data-tab-bar") !== "bottom") {
        const covered = await page.locator("#touch-tab-bar button").evaluateAll(tabs => tabs.filter(tab => {
          const box = tab.getBoundingClientRect();
          return box.width > 0 && !tab.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
        }).map(tab => tab.id));
        expect(covered).toEqual([]);
      }
      await captureScreenshot(page, testInfo, `overlay-${name}-stale-client-notice`);
    });

    test("the terminal transcript keeps its text and Done inside the usable area", async ({ page, request }, testInfo) => {
      await boot(page, request, display);
      await page.locator("#touch-tab-terminal").click();
      const host = await waitForTerminalReady(page);
      await page.evaluate(() => {
        document.querySelector<HTMLTextAreaElement>(".terminal-pane-host .xterm-helper-textarea")?.focus();
      });
      // Lines past the end of the screen and one wider than it.
      await page.keyboard.type("seq 1 80; printf '%0500d\\n' 0; printf 'overlay-%s-ready\\n' sheet");
      await page.keyboard.press("Enter");
      await expect.poll(() => host.locator(".xterm").textContent()).toContain("overlay-sheet-ready");
      await page.getByRole("button", { name: "Select terminal text" }).click();
      const transcript = page.locator("body > .terminal-transcript");
      await expect(transcript).toBeVisible();
      // The transcript is a page of its own and opens scrolled to its end.
      await expect.poll(() => page.evaluate(() => {
        // The body scrolls in an installed app, the window anywhere else.
        const own = (element: Element) => getComputedStyle(element).overflowY !== "visible";
        const scroller = own(document.documentElement) && own(document.body) ? document.body : document.documentElement;
        return scroller.scrollHeight > scroller.clientHeight && Math.abs(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop) <= 2;
      })).toBe(true);
      await expectInside(page, display, [".terminal-transcript-return"]);
      expect(await clear(page, display), "at its end").toEqual([]);
      // Done's footer is fixed over the end of the page: the last line stops
      // above it, under a bar and beside a rail alike.
      const end = await page.evaluate(() => {
        const lines = document.querySelectorAll(".terminal-transcript-line");
        return {
          lastLine: lines[lines.length - 1]!.getBoundingClientRect().bottom,
          footer: document.querySelector(".terminal-transcript-nav")!.getBoundingClientRect().top,
        };
      });
      expect(end.lastLine).toBeLessThanOrEqual(end.footer + 0.5);
      await captureScreenshot(page, testInfo, `overlay-${name}-terminal-transcript`);
      // At its start the header is at the top, and the text runs on under
      // the bottom inset as any page's does.
      await scrollPageTo(page, 0);
      await expect.poll(() => pageScrollTop(page)).toBe(0);
      // In an installed app that was the body: the window has not moved.
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      expect(await underInsets(page, display, ["top", "right", "left"], { overlay: true }), "at its start").toEqual([]);
    });
  });
}

// In a split the Chat pane clears no inset on the side Preview has (the top
// when stacked, the status column side by side). A dialog opened from Chat is
// laid out on the screen all the same, and keeps the screen's insets.
for (const name of ["unfoldedPortrait", "unfoldedLandscape"] as const) {
  const display = DUO[name];
  const arrangement = name === "unfoldedPortrait" ? "stacked" : "side";

  test.describe(`iPhone Duo, ${name}, in a ${arrangement} split`, () => {
    /** Chat in front beside Preview. Before the conversation starts: a focused input hides the tab bar. */
    const split = async (page: Page) => {
      await page.locator("#touch-tab-chat").click();
      if (arrangement === "stacked") await page.locator("#split-toggle").click();
      await expect(page.locator("html")).toHaveAttribute("data-split", arrangement);
    };

    test("the side answer keeps its text and its close control inside the usable area", async ({ page, request }) => {
      await boot(page, request, display, { workers: true });
      await split(page);
      await newConversation(page);
      await page.route("**/aside", route => route.fulfill({ json: { text: `# Side answer\n\n${"A paragraph of the answer that is long enough to wrap at the right edge of the reader on any display.\n\n".repeat(30)}` } }));
      await page.locator("#chat-input").fill("/btw Summarize it");
      await page.locator("#chat-send").tap();
      const ready = page.locator("#chat-aside-ready");
      await expect(ready).toHaveText("Side answer ready");
      await page.locator("#chat-input").blur();
      await ready.tap();
      await expect(page.locator("#chat-aside-dialog")).toBeVisible();
      await expectInside(page, display, ["#chat-aside-dialog", "#chat-aside-close"]);
      // Centred between the side insets.
      const [reader, area] = [await box(page, "#chat-aside-dialog"), usableArea(display)];
      expect((reader.left + reader.right) / 2).toBeCloseTo((area.left + area.right) / 2, 0);
      expect(await clear(page, display)).toEqual([]);
    });

    test("the action confirmation keeps its text and its buttons inside the usable area", async ({ page, request }) => {
      await boot(page, request, display, { workers: true });
      await split(page);
      const conversationId = await newConversation(page);
      await page.locator("#chat-input").fill("Start parent");
      const accepted = page.waitForResponse(response => response.url().endsWith("/prompts"));
      await page.locator("#chat-send").tap();
      expect((await accepted).ok()).toBe(true);
      for (const background of [false, true]) {
        expect((await request.post("/__e2e/chat", { data: { action: "opencode", op: "launchWorker", conversationId, background } })).ok()).toBe(true);
      }
      await page.getByRole("button", { name: "Stop parent", exact: true }).tap();
      const dialog = page.getByRole("dialog", { name: "Stop parent?", exact: true });
      await expect(dialog).toBeVisible();
      await expectInside(page, display, ["#chat-action-confirm", "#chat-action-confirm-accept"]);
      // Centred in the usable area, not in the screen.
      const [confirm, area] = [await box(page, "#chat-action-confirm"), usableArea(display)];
      expect((confirm.left + confirm.right) / 2).toBeCloseTo((area.left + area.right) / 2, 0);
      expect((confirm.top + confirm.bottom) / 2).toBeCloseTo((area.top + area.bottom) / 2, 0);
      expect(await clear(page, display)).toEqual([]);
    });
  });
}
