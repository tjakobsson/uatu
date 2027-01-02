// The app shell as a whole: what a window of any width shows when Chat, the
// sidebar and the terminal ask for room, and what the keyboard can reach and
// see. Each surface's own behaviour lives in its own file.

import type { APIRequestContext, Locator, Page } from "@playwright/test";

import { openChatPanel } from "./chat-helpers";
import { expect, test } from "./fixtures";
import { authorizeTerminal, waitForTerminalReady } from "./terminal-helpers";
import { treeRow } from "./tree-helpers";

// Whether this machine can run a terminal, as of the last boot.
let terminal = false;

async function boot(page: Page, request: APIRequestContext): Promise<void> {
  await request.post("/__e2e/reset");
  terminal = await authorizeTerminal(page, request);
  if (!terminal) await page.goto("/");
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
}

async function openConversation(page: Page, request: APIRequestContext): Promise<void> {
  await request.post("/__e2e/chat", { data: { action: "seed", title: "Panel sizes", items: [] } });
  await openChatPanel(page);
  await expect(page.locator("#chat-composer")).toBeVisible();
}

async function box(locator: Locator) {
  const rect = await locator.boundingBox();
  if (!rect) throw new Error("no box");
  return rect;
}

function stored(page: Page, suffix: string): Promise<string | null> {
  return page.evaluate(end => {
    const key = Object.keys(localStorage).find(candidate => candidate.endsWith(end));
    return key ? localStorage.getItem(key) : null;
  }, suffix);
}

const html = (page: Page) => page.locator("html");
const sidebar = (page: Page) => page.locator(".sidebar");

test.describe("desktop", () => {
  test.beforeEach(async ({ page, request }) => boot(page, request));

  test("Open Chat always shows Chat: beside a yielding sidebar at 1024, over Preview at 640", async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await expect(sidebar(page)).toBeVisible();
    await page.locator("#chat-expand").click();
    await expect(page.locator("#chat-timeline")).toBeVisible();
    await expect(sidebar(page)).toBeHidden();
    expect((await box(page.locator(".preview-shell"))).width).toBeGreaterThanOrEqual(360);
    // The sidebar only yields: its stored choice stands, and Chat gives the
    // room back.
    expect(await stored(page, "uatu:sidebar-collapsed")).toBeNull();
    await page.locator("#chat-collapse").click();
    await expect(sidebar(page)).toBeVisible();
    await expect(page.locator("#chat-expand")).toBeFocused();

    // Asking for the sidebar again is honoured, and so is a wide window.
    await page.locator("#chat-expand").click();
    await expect(sidebar(page)).toBeHidden();
    await page.locator("#sidebar-expand").click();
    await expect(sidebar(page)).toBeVisible();
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(sidebar(page)).toBeVisible();
    await expect(html(page)).toHaveAttribute("data-chat-panel", "open");

    // No room for a split: Chat covers Preview until it is closed or a file
    // is opened, and the wide window's choice is not touched.
    await page.locator("#chat-collapse").click();
    await page.setViewportSize({ width: 640, height: 800 });
    // An open outline goes with the Preview it belongs to.
    await page.locator("#outline-toggle").click();
    await expect(page.locator(".uatu-outline")).toBeVisible();
    await page.locator("#chat-expand").click();
    await expect(html(page)).toHaveAttribute("data-chat-overlay", "");
    await expect(page.locator(".uatu-outline")).toBeHidden();
    await expect(page.locator("#chat-timeline")).toBeVisible();
    await expect(page.locator(".preview-shell")).toBeHidden();
    expect(JSON.parse((await stored(page, "uatu:chat-panel"))!).open).toBe(false);
    await page.locator("#sidebar-expand").click();
    await treeRow(page, "guides/").click();
    await treeRow(page, "guides/setup.md").click();
    await expect(page.locator(".preview-shell")).toBeVisible();
    await expect(html(page)).toHaveAttribute("data-chat-panel", "collapsed");
  });

  test("with the terminal docked right at 1440, the sidebar yields so Preview and Chat stay readable", async ({ page }) => {
    test.skip(!terminal, "terminal backend unavailable");
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator("#terminal-toggle").click();
    await waitForTerminalReady(page);
    await page.locator("#terminal-dock-toggle").click();
    await expect(page.locator("#terminal-panel")).toHaveAttribute("data-dock", "right");
    await page.locator("#chat-expand").click();
    await expect(page.locator("#chat-timeline")).toBeVisible();
    await expect(sidebar(page)).toBeHidden();
    expect((await box(page.locator(".preview-shell"))).width).toBeGreaterThan(420);
    await page.locator("#terminal-toggle, #rail-terminal-toggle").filter({ visible: true }).click();
    await expect(page.locator("#terminal-panel")).toBeHidden();
    await expect(sidebar(page)).toBeVisible();
  });

  test("at 800 Preview fills the height, and the sidebar is a drawer that a file, Escape or a press outside closes", async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 900 });
    await expect(sidebar(page)).toBeHidden();
    await expect.poll(async () => (await box(page.locator(".preview-shell"))).height).toBe(900);
    const preview = await box(page.locator(".preview-shell"));
    expect(preview.y).toBe(0);

    const expand = page.locator("#sidebar-expand");
    await expand.click();
    await expect(sidebar(page)).toBeVisible();
    await expect(page.locator("#sidebar-collapse")).toBeFocused();
    // Over the page, which does not move.
    expect(await box(page.locator(".preview-shell"))).toEqual(preview);
    await page.keyboard.press("Escape");
    await expect(sidebar(page)).toBeHidden();
    await expect(expand).toBeFocused();

    await expand.click();
    await page.mouse.click(780, 500);
    await expect(sidebar(page)).toBeHidden();

    await expand.click();
    await treeRow(page, "guides/").click();
    await expect(sidebar(page)).toBeVisible();
    await treeRow(page, "guides/setup.md").click();
    await expect(sidebar(page)).toBeHidden();
    await expect(page.locator("#preview-path")).toHaveText("guides/setup.md");

    // Nothing here is a choice about the wide window.
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(sidebar(page)).toBeVisible();
  });

  test("every divider is a separator with a value, moved by the arrow keys and pressed within 12px", async ({ page }) => {
    test.skip(!terminal, "terminal backend unavailable");
    await page.setViewportSize({ width: 1440, height: 1000 });
    await openChatPanel(page);
    await page.locator("#terminal-toggle").click();
    await waitForTerminalReady(page);
    await page.locator("#terminal-split").click();
    await waitForTerminalReady(page, 1);
    const dividers: [string, string, string, string][] = [
      ["#sidebar-resizer", "ArrowRight", "vertical", ".sidebar"],
      ['[data-pane-resizer="change-overview"]', "ArrowDown", "horizontal", '.sidebar-pane[data-pane-id="change-overview"]'],
      ["#chat-resizer", "ArrowLeft", "vertical", "#chat-surface"],
      ["#terminal-resizer", "ArrowUp", "horizontal", "#terminal-panel"],
      [".terminal-pane-resizer", "ArrowRight", "vertical", ".terminal-pane >> nth=0"],
    ];
    for (const [selector, grow, orientation, panel] of dividers) {
      const divider = page.locator(selector);
      await expect(divider, selector).toHaveRole("separator");
      await expect(divider, selector).toHaveAttribute("aria-orientation", orientation);
      const size = async () => {
        const rect = await box(page.locator(panel));
        return Math.round(orientation === "vertical" ? rect.width : rect.height);
      };
      const before = await size();
      await divider.focus();
      await expect(divider, selector).toHaveAttribute("aria-valuenow", String(before));
      await page.keyboard.press(grow);
      await expect.poll(size, { message: selector }).toBe(before + 16);
      await expect(divider, selector).toHaveAttribute("aria-valuenow", String(before + 16));
      const [min, max] = await divider.evaluate(el => [Number(el.getAttribute("aria-valuemin")), Number(el.getAttribute("aria-valuemax"))]);
      expect(min, selector).toBeLessThanOrEqual(before);
      expect(max, selector).toBeGreaterThanOrEqual(before + 16);
      await page.keyboard.press("Home");
      await expect.poll(size, { message: selector }).toBeLessThanOrEqual(min! + 1);

      // The width across the line that a press reaches.
      const reach = await divider.evaluate((el, vertical) => {
        const rect = el.getBoundingClientRect();
        // Off centre, clear of the floating controls near a panel's top.
        const along = vertical ? rect.top + rect.height * 0.7 : rect.left + rect.width * 0.6;
        let count = 0;
        for (let offset = -16; offset <= 16; offset += 1) {
          const across = (vertical ? rect.left : rect.top) + offset + 0.5;
          if (document.elementFromPoint(vertical ? across : along, vertical ? along : across) === el) count += 1;
        }
        return count;
      }, orientation === "vertical");
      expect(reach, selector).toBeGreaterThanOrEqual(12);
    }
    const width = await stored(page, "uatu:sidebar-width");
    await page.reload();
    await expect.poll(async () => Math.round((await box(sidebar(page))).width)).toBe(Number(width));
  });

  test("the terminal never covers Chat's composer: dragged, restored, or in a shrunk window", async ({ page, request }) => {
    test.skip(!terminal, "terminal backend unavailable");
    await page.setViewportSize({ width: 800, height: 700 });
    await openConversation(page, request);
    await page.locator("#chat-input").fill("Verify status");
    await page.locator("#rail-terminal-toggle").click();
    await waitForTerminalReady(page);
    const panel = page.locator("#terminal-panel");
    const composerClear = async () => {
      const [composer, transcript, terminal] = [await box(page.locator("#chat-composer")), await box(page.locator(".chat-transcript-area")), await box(panel)];
      expect(composer.y + composer.height).toBeLessThanOrEqual(terminal.y + 1);
      expect(transcript.height).toBeGreaterThanOrEqual(90);
      await page.locator("#chat-send").click({ trial: true });
    };
    const line = await box(page.locator("#terminal-resizer"));
    await page.mouse.move(line.x + line.width / 2, line.y + 2);
    await page.mouse.down();
    await page.mouse.move(line.x + line.width / 2, 5, { steps: 6 });
    await page.mouse.up();
    await composerClear();
    const dragged = (await box(panel)).height;
    expect(dragged).toBeGreaterThan(200);

    // A larger size kept from a larger window is fitted, and comes back.
    await page.setViewportSize({ width: 800, height: 620 });
    await expect.poll(async () => (await box(panel)).height).toBeLessThan(dragged);
    await composerClear();
    await page.setViewportSize({ width: 800, height: 700 });
    await expect.poll(async () => Math.abs((await box(panel)).height - dragged)).toBeLessThanOrEqual(1);

    // The keyboard stops at the same limit.
    await page.locator("#terminal-resizer").focus();
    await page.keyboard.press("End");
    await composerClear();

    // A draft that grows takes its room from the terminal.
    await page.locator("#chat-input").fill("one\ntwo\nthree\nfour\nfive\nsix");
    await composerClear();
  });

  test("where the terminal and Chat do not both fit, the window shows the one the user chose", async ({ page, request }) => {
    test.skip(!terminal, "terminal backend unavailable");
    await page.setViewportSize({ width: 800, height: 700 });
    await openConversation(page, request);
    await page.locator("#rail-terminal-toggle").click();
    await waitForTerminalReady(page);
    const panel = page.locator("#terminal-panel");
    await page.locator("#chat-input").click();
    await page.setViewportSize({ width: 800, height: 430 });
    await expect(panel).toHaveAttribute("data-display", "minimized");
    await page.locator("#chat-input").fill("still here");
    await page.locator("#chat-send").click({ trial: true });

    await page.getByRole("button", { name: "Restore terminal" }).click();
    await expect(panel).toHaveAttribute("data-display", "fullscreen");
    // Escape is the shell's here, so the button does not promise it.
    await expect(page.getByRole("button", { name: "Exit fullscreen" })).toHaveAttribute("title", "Exit fullscreen");
    await page.getByRole("button", { name: "Exit fullscreen" }).click();
    await expect(panel).toHaveAttribute("data-display", "minimized");
    await expect(page.locator("#chat-input")).toHaveValue("still here");

    // Entering fullscreen and minimizing choose what this window shows, too.
    await page.getByRole("button", { name: "Enter fullscreen" }).click();
    await expect(panel).toHaveAttribute("data-display", "fullscreen");
    await page.getByRole("button", { name: "Minimize terminal" }).click();
    await expect(panel).toHaveAttribute("data-display", "minimized");
    expect(JSON.parse((await stored(page, "uatu:terminal-state"))!).displayMode).toBe("normal");

    await page.keyboard.press("Control+`");
    await expect(panel).toHaveAttribute("data-display", "fullscreen");
    // Room again: the panel is docked as before, and stays so for a reload.
    await page.setViewportSize({ width: 800, height: 700 });
    await expect(panel).toHaveAttribute("data-display", "normal");
    expect(JSON.parse((await stored(page, "uatu:terminal-state"))!).displayMode).toBe("normal");
  });

  // Chat's useful height, chatUsefulHeight() in src/chat/surface.ts, at 16px and at 20px text.
  for (const [width, height, text, floor] of [[1024, 768, 16, 420], [800, 700, 16, 420], [1024, 768, 20, 480], [800, 700, 20, 480]] as const) {
    test(`at ${width}x${height} with ${text}px text a docked terminal leaves Chat ${floor}px, and a size kept from a larger window is not changed`, async ({ page, request }) => {
      await page.setViewportSize({ width: 1440, height: 1100 });
      await openConversation(page, request);
      await page.addStyleTag({ content: `:root { font-size: ${text}px; }` });
      await page.locator("#terminal-toggle, #rail-terminal-toggle").filter({ visible: true }).click();
      await waitForTerminalReady(page);
      const panel = page.locator("#terminal-panel");
      const chatHeight = async () => (await box(page.locator("#chat-surface"))).height;
      const transcriptHeight = async () => (await box(page.locator(".chat-transcript-area"))).height;
      const storedHeight = async () => JSON.parse((await stored(page, "uatu:terminal-state"))!).bottomHeight as number;

      // The size the terminal opens with.
      await page.setViewportSize({ width, height });
      await expect.poll(chatHeight).toBeGreaterThanOrEqual(floor - 1);
      await expect.poll(transcriptHeight).toBeGreaterThanOrEqual(180);
      await page.setViewportSize({ width: 1440, height: 1100 });
      await expect.poll(chatHeight).toBeGreaterThan(height);

      await page.locator("#terminal-resizer").focus();
      await page.keyboard.press("End");
      const chosen = await storedHeight();
      expect(chosen).toBeGreaterThan(500);
      expect(await chatHeight()).toBeGreaterThanOrEqual(floor - 1);

      await page.setViewportSize({ width, height });
      await expect.poll(async () => (await box(panel)).height).toBeLessThan(chosen);
      await expect.poll(chatHeight).toBeGreaterThanOrEqual(floor - 1);
      await expect.poll(transcriptHeight).toBeGreaterThanOrEqual(180);
      expect(await storedHeight()).toBe(chosen);

      // Room again: the size is back. Dragged as far as it goes in the small
      // window, the terminal stops at the same place.
      await page.setViewportSize({ width: 1440, height: 1100 });
      await expect.poll(async () => Math.abs((await box(panel)).height - chosen)).toBeLessThanOrEqual(1);
      await page.setViewportSize({ width, height });
      await expect.poll(async () => (await box(panel)).height).toBeLessThan(chosen);
      const line = await box(page.locator("#terminal-resizer"));
      await page.mouse.move(line.x + line.width / 2, line.y + 2);
      await page.mouse.down();
      await page.mouse.move(line.x + line.width / 2, 5, { steps: 6 });
      await page.mouse.up();
      expect(await chatHeight()).toBeGreaterThanOrEqual(floor - 1);
      expect(await transcriptHeight()).toBeGreaterThanOrEqual(180);
      // Send takes a press only with something to send.
      await page.locator("#chat-input").fill("Verify status");
      await page.locator("#chat-send").click({ trial: true });
    });
  }

  test("a Chat covered by the terminal does not look open, and one press shows it with focus", async ({ page, request }) => {
    test.skip(!terminal, "terminal backend unavailable");
    await page.setViewportSize({ width: 640, height: 700 });
    await openConversation(page, request);
    await page.locator("#rail-terminal-toggle").click();
    await waitForTerminalReady(page);
    await page.setViewportSize({ width: 640, height: 430 });
    const panel = page.locator("#terminal-panel");
    const terminalToggle = page.locator("#rail-terminal-toggle");
    const chatToggle = page.locator("#rail-chat-toggle");
    if (await panel.getAttribute("data-display") !== "fullscreen") await terminalToggle.click();
    await expect(panel).toHaveAttribute("data-display", "fullscreen");
    await expect(terminalToggle).toHaveAttribute("aria-pressed", "true");
    await expect(chatToggle).toHaveAttribute("aria-pressed", "false");

    await chatToggle.click();
    await expect(page.locator("#chat-composer")).toBeVisible();
    await expect(chatToggle).toHaveAttribute("aria-pressed", "true");
    await expect(html(page)).toHaveAttribute("data-chat-panel", "open");
    await expect.poll(() => page.evaluate(() => document.querySelector("#chat-surface")!.contains(document.activeElement))).toBe(true);
    await page.locator("#chat-input").fill("Verify status");
    await page.locator("#chat-send").click({ trial: true });

    // A second press closes the Chat that is shown, as ever.
    await chatToggle.click();
    await expect(html(page)).toHaveAttribute("data-chat-panel", "collapsed");
  });

  test("Escape closes the drawer over a fullscreen terminal, and the terminal keeps its size", async ({ page }) => {
    test.skip(!terminal, "terminal backend unavailable");
    await page.setViewportSize({ width: 800, height: 900 });
    await page.locator("#rail-terminal-toggle").click();
    await waitForTerminalReady(page);
    const panel = page.locator("#terminal-panel");
    await page.locator("#terminal-fullscreen").click();
    await expect(panel).toHaveAttribute("data-display", "fullscreen");
    await page.locator("#sidebar-expand").click();
    await expect(sidebar(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sidebar(page)).toBeHidden();
    await expect(panel).toHaveAttribute("data-display", "fullscreen");
    await page.keyboard.press("Escape");
    await expect(panel).toHaveAttribute("data-display", "normal");
  });

  test("Escape stays the shell's where a short window gave the terminal the work area", async ({ page, request }) => {
    test.skip(!terminal, "terminal backend unavailable");
    await page.setViewportSize({ width: 640, height: 700 });
    await openConversation(page, request);
    await page.locator("#rail-terminal-toggle").click();
    await waitForTerminalReady(page);
    await page.setViewportSize({ width: 640, height: 430 });
    const panel = page.locator("#terminal-panel");
    if (await panel.getAttribute("data-display") !== "fullscreen") await page.locator("#rail-terminal-toggle").click();
    await expect(panel).toHaveAttribute("data-display", "fullscreen");
    await page.locator(".xterm-helper-textarea").first().focus();
    // The shell prints the byte it reads, whichever shell it is.
    await page.keyboard.type("stty raw -echo; printf 'wait%s' ing; k=$(dd bs=1 count=1 2>/dev/null | od -An -tx1); stty sane; echo key-$k");
    await page.keyboard.press("Enter");
    const screen = page.locator("#terminal-panel .xterm").first();
    await expect(screen).toContainText("waiting");
    await page.keyboard.press("Escape");
    await expect(screen).toContainText(/key-\s*1b/);
    await expect(panel).toHaveAttribute("data-display", "fullscreen");
  });

  test("a minimized terminal leaves a window too short for it and Chat's composer, and its buttons bring it back", async ({ page, request }) => {
    test.skip(!terminal, "terminal backend unavailable");
    await page.setViewportSize({ width: 640, height: 700 });
    await openConversation(page, request);
    await page.locator("#rail-terminal-toggle").click();
    await waitForTerminalReady(page);
    const panel = page.locator("#terminal-panel");
    await page.locator("#terminal-minimize").click();
    await page.locator("#chat-input").fill("still here");
    const whole = async () => {
      const height = page.viewportSize()!.height;
      const send = await box(page.locator("#chat-send"));
      const limit = await panel.isVisible() ? (await box(panel)).y : height;
      expect(send.y + send.height).toBeLessThanOrEqual(limit);
      await page.locator("#chat-send").click({ trial: true });
    };
    // Each step down keeps Send whole: the transcript gives way, then the strip.
    for (const height of [600, 520, 460, 420, 380, 350, 300, 250]) {
      await page.setViewportSize({ width: 640, height });
      await expect(whole).toPass({ timeout: 10_000 });
    }
    await expect(panel).toBeHidden();
    const toggle = page.locator("#rail-terminal-toggle");
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await toggle.click();
    await expect(panel).toHaveAttribute("data-display", "fullscreen");
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await page.setViewportSize({ width: 640, height: 700 });
    await expect(panel).toBeVisible();
    await expect(page.locator("#chat-input")).toHaveValue("still here");
  });

  test("the rail leads with Files and Search, and every button has a name, a tooltip and a label", async ({ page }) => {
    await page.locator("#sidebar-collapse").click();
    const buttons = page.locator(".sidebar-rail .rail-button").filter({ visible: true });
    expect(await buttons.evaluateAll(nodes => nodes.map(node => node.id))).toEqual(["sidebar-expand", "rail-connection", "rail-files", "rail-search", "rail-follow-toggle", "rail-terminal-toggle", "rail-chat-toggle"]);
    for (const button of (await buttons.all()).slice(1)) {
      await expect(button).toHaveAttribute("title", /\w/);
      await expect(button).toHaveAccessibleName(/\w/);
      // The connection's dot needs no word; its tooltip has them.
      if (await button.getAttribute("id") === "rail-connection") continue;
      const [outer, label] = [await box(button), await box(button.locator(".rail-label"))];
      expect(label.x).toBeGreaterThanOrEqual(outer.x);
      expect(label.x + label.width).toBeLessThanOrEqual(outer.x + outer.width);
    }

    await page.getByRole("button", { name: "Search in files", exact: true }).click();
    await expect(sidebar(page)).toBeVisible();
    await expect(page.locator("#search-query")).toBeFocused();
    await page.locator("#sidebar-collapse").click();
    await page.getByRole("button", { name: "Show files", exact: true }).click();
    await expect(sidebar(page)).toBeVisible();
    await expect(page.locator("#files-query")).toBeFocused();

    // A phone-sized window keeps its width: icons alone, in a drawer's rail.
    await page.setViewportSize({ width: 390, height: 700 });
    await expect(page.locator(".rail-label").first()).toBeHidden();
    expect((await box(page.locator(".sidebar-rail"))).width).toBeLessThanOrEqual(36);
    await page.getByRole("button", { name: "Show files", exact: true }).click();
    await expect(page.locator("#files-query")).toBeFocused();
  });

  test("every divider is itself 12px to press, and its line keeps its place in the layout", async ({ page, request }) => {
    test.skip(!terminal, "terminal backend unavailable");
    await page.setViewportSize({ width: 1440, height: 900 });
    await openConversation(page, request);
    await page.locator("#terminal-toggle").click();
    await waitForTerminalReady(page);
    for (const [selector, side] of [["#sidebar-resizer", "width"], ["#chat-resizer", "width"], ["#terminal-resizer", "height"], ['[data-pane-resizer="change-overview"]', "height"]] as const) {
      expect((await box(page.locator(selector)))[side], selector).toBeGreaterThanOrEqual(12);
    }
    const [work, panel, bar] = [await box(page.locator(".work-row")), await box(page.locator("#terminal-panel")), await box(sidebar(page))];
    expect(panel.y - (work.y + work.height)).toBeCloseTo(4, 0);
    expect(work.x - (bar.x + bar.width)).toBeCloseTo(6, 0);
    expect((await box(page.locator("#panels-toggle"))).height).toBeGreaterThanOrEqual(28);

    // Held by its far edge, the divider does not jump to the pointer.
    const divider = await box(page.locator("#sidebar-resizer"));
    await page.mouse.move(divider.x + 11, 400);
    await page.mouse.down();
    await page.mouse.move(divider.x + 51, 400, { steps: 4 });
    await page.mouse.up();
    expect((await box(sidebar(page))).width).toBeCloseTo(bar.width + 40, 0);
  });

  test("skip links are the first Tab stops, shown on focus, and lead to each surface", async ({ page }) => {
    test.skip(!terminal, "terminal backend unavailable");
    const links = page.locator(".skip-links");
    const focusLink = async (name: string) => {
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      const link = page.getByRole("button", { name, exact: true });
      await link.focus();
      expect((await box(links)).width).toBeGreaterThan(200);
      await page.keyboard.press("Enter");
    };
    await page.reload();
    expect((await box(links)).width).toBeLessThanOrEqual(3);
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Skip to Files", exact: true })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Skip to Preview", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator(".preview-shell")).toBeFocused();
    await page.locator("#sidebar-collapse").click();
    await focusLink("Skip to Files");
    await expect(page.locator("#files-query")).toBeFocused();
    await focusLink("Skip to Chat");
    await expect(html(page)).toHaveAttribute("data-chat-panel", "open");
    await expect.poll(() => page.evaluate(() => document.querySelector("#chat-surface")!.contains(document.activeElement))).toBe(true);
    await focusLink("Skip to Terminal");
    await waitForTerminalReady(page);
    await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  });

  test("Chat and the terminal come out from under an open sidebar drawer", async ({ page }) => {
    test.skip(!terminal, "terminal backend unavailable");
    await page.setViewportSize({ width: 800, height: 900 });
    const drawer = page.locator(".app-shell.is-sidebar-drawer-open");
    const openDrawer = async () => {
      await page.locator("#sidebar-expand").click();
      await expect(drawer).toHaveCount(1);
    };
    const skipTo = async (name: string) => {
      await page.getByRole("button", { name, exact: true }).focus();
      await page.keyboard.press("Enter");
      await expect(drawer).toHaveCount(0);
    };
    await openDrawer();
    await skipTo("Skip to Chat");
    await expect.poll(() => page.evaluate(() => document.querySelector("#chat-surface")!.contains(document.activeElement))).toBe(true);
    await page.locator("#chat-collapse").click();

    await openDrawer();
    await page.locator("#terminal-toggle").click();
    await expect(drawer).toHaveCount(0);
    await waitForTerminalReady(page);
    await expect(page.locator(".xterm-helper-textarea")).toBeFocused();

    // One that shows already.
    await openDrawer();
    await skipTo("Skip to Terminal");
    await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  });

  test("keyboard focus has one ring, in documents too, and controls use the interface font", async ({ page }) => {
    await page.goto("/links-demo.md");
    await openChatPanel(page);
    await page.locator("#preview a[href]").first().waitFor();
    const rings = new Set<string>();
    for (const selector of ["#sidebar-collapse", "#follow-toggle", "#view-source", "#preview a[href]", "#chat-collapse"]) {
      await page.locator(selector).first().focus();
      await page.keyboard.press("Shift");
      rings.add(await page.locator(selector).first().evaluate(el => {
        const style = getComputedStyle(el);
        return [style.outlineStyle, style.outlineWidth, style.outlineColor, style.outlineOffset].join(" ");
      }));
    }
    expect([...rings]).toHaveLength(1);
    expect([...rings][0]).toMatch(/^solid 2px .* 2px$/);
    const fonts = await page.evaluate(() => {
      const face = getComputedStyle(document.body).fontFamily;
      return [...document.querySelectorAll("button, input, select, textarea")]
        .filter(el => {
          const family = getComputedStyle(el).fontFamily;
          return family !== face && !/mono/i.test(family) && !el.closest(".markdown-body");
        })
        .map(el => `${el.tagName}#${el.id}.${el.className}: ${getComputedStyle(el).fontFamily}`);
    });
    expect(fonts).toEqual([]);
  });

  test("a short window's docked terminal leaves the document a readable piece, and its stored height comes back", async ({ page }) => {
    test.skip(!terminal, "terminal backend unavailable");
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.keyboard.press("Control+`");
    await waitForTerminalReady(page);
    const panel = page.locator("#terminal-panel");
    const resizer = page.locator("#terminal-resizer");
    await resizer.focus();
    await page.keyboard.press("ArrowUp");
    const chosen = (await box(panel)).height;
    await page.setViewportSize({ width: 720, height: 450 });
    const document = async () => (await box(panel)).y - await page.locator(".preview-header").evaluate(header => header.getBoundingClientRect().bottom);
    await expect.poll(document).toBeGreaterThan(165);
    expect((await box(panel)).height).toBeGreaterThanOrEqual(120);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect.poll(async () => (await box(panel)).height).toBe(chosen);
  });

  test("Ctrl+` brings a minimized terminal back with the cursor in it; one pane has one close button", async ({ page }) => {
    test.skip(!terminal, "terminal backend unavailable");
    await page.keyboard.press("Control+`");
    await waitForTerminalReady(page);
    const paneClose = page.locator(".terminal-pane-close");
    await expect(paneClose).toBeHidden();
    for (const control of await page.locator(".terminal-panel-controls button").filter({ visible: true }).all()) {
      const size = await box(control);
      expect(Math.min(size.width, size.height)).toBeGreaterThanOrEqual(24);
    }
    const toggle = page.locator("#terminal-toggle");
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await page.locator("#terminal-minimize").click();
    await expect(page.locator("#terminal-panel")).toHaveAttribute("data-display", "minimized");
    // Running, but not open: no pressed look, a dot and the tooltip instead.
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await expect(toggle).toHaveAttribute("data-running", "");
    await expect(toggle).toHaveAttribute("title", /^Restore the running terminal \(/);
    await page.keyboard.press("Control+`");
    await expect(page.locator("#terminal-panel")).toHaveAttribute("data-display", "normal");
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(toggle).not.toHaveAttribute("data-running");
    await expect(toggle).toHaveAttribute("title", /^Toggle terminal panel \(/);
    await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
    await page.keyboard.press("Control+`");
    await expect(page.locator("#terminal-panel")).toBeHidden();

    await page.keyboard.press("Control+`");
    await waitForTerminalReady(page);
    await page.locator("#terminal-split").click();
    await waitForTerminalReady(page, 1);
    await expect(page.locator('.terminal-pane[data-active] .terminal-pane-close')).toBeVisible();
  });
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test.beforeEach(async ({ page, request }) => boot(page, request));

  test("the tab bar stays while a message is written without a software keyboard", async ({ page }) => {
    const bar = page.locator("#touch-tab-bar");
    await page.locator("#touch-tab-chat").tap();
    await page.getByRole("button", { name: "New conversation", exact: true }).tap();
    const input = page.locator("#chat-input");
    await expect(input).toBeEnabled();
    await input.tap();
    await expect(input).toBeFocused();
    await expect(bar).toBeVisible();
    await input.fill("Say hello");
    await page.locator("#chat-send").tap();
    await expect(bar).toBeVisible();
    await expect(input).toBeFocused();
    await page.keyboard.type("more");
    await expect(bar).toBeVisible();
    await page.locator("#chat-configuration-trigger").tap();
    await expect(page.locator("#chat-configuration-dialog")).toBeVisible();
    await page.locator("#chat-configuration-done").tap();
    await expect(page.locator("#chat-configuration-dialog")).toBeHidden();
    await expect(bar).toBeVisible();
  });

  test("Files spells out Follow, Panes and Desktop where they fit", async ({ page }) => {
    await page.locator("#touch-tab-files").tap();
    const follow = page.locator("#follow-toggle");
    const shownLabel = () => follow.locator(".follow-switch-label").evaluate(label => getComputedStyle(label).fontSize !== "0px");
    const headerLabels = page.locator(".panels-toggle-label, .ui-mode-toggle-label");
    // On a phone the words stand small under the icons, whole.
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      // At 320 Follow has a row of its own, and so its whole label.
      expect(await shownLabel()).toBe(width === 320);
      await expect(headerLabels.filter({ visible: true })).toHaveText(["Panes", "Desktop"]);
      expect(await headerLabels.evaluateAll(labels => labels.every(label => label.scrollWidth <= label.clientWidth + 1 && parseFloat(getComputedStyle(label).fontSize) >= 11))).toBe(true);
    }
    // One row at each width: Follow is the last to say more.
    for (const [width, height, whole] of [[621, 904, false], [820, 1180, true]] as const) {
      await page.setViewportSize({ width, height });
      expect(await shownLabel()).toBe(whole);
      expect((await box(page.locator(".sidebar-top"))).height).toBeLessThanOrEqual(48);
      await expect(headerLabels.filter({ visible: true })).toHaveText(["Panes", "Desktop"]);
      const [outer, label] = [await box(follow), await box(follow.locator(".follow-switch-label"))];
      expect(label.x + label.width).toBeLessThanOrEqual(outer.x + outer.width);
    }
  });

  test("tab labels are at least 11px and fit at 320", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    const labels = await page.locator(".touch-tab-label").filter({ visible: true }).evaluateAll(nodes => nodes.map(node => {
      const label = node.getBoundingClientRect();
      const tab = node.closest("button")!.getBoundingClientRect();
      return { size: parseFloat(getComputedStyle(node).fontSize), inside: label.left >= tab.left && label.right <= tab.right };
    }));
    expect(labels.length).toBeGreaterThanOrEqual(4);
    for (const label of labels) {
      expect(label.size).toBeGreaterThanOrEqual(11);
      expect(label.inside).toBe(true);
    }
  });

  test("a document's address shows Preview; a reload and the workspace's root keep the last tab", async ({ page, context }) => {
    await page.locator("#touch-tab-chat").tap();
    await page.reload();
    await expect(html(page)).toHaveAttribute("data-active-tab", "chat");
    const linked = await context.newPage();
    await linked.goto("/guides/setup.md");
    await expect(html(linked)).toHaveAttribute("data-active-tab", "preview");
    await expect(linked.locator("#preview-path")).toHaveText("guides/setup.md");
    await linked.reload();
    await expect(html(linked)).toHaveAttribute("data-active-tab", "preview");
    await linked.locator("#touch-tab-files").tap();
    await linked.reload();
    await expect(html(linked)).toHaveAttribute("data-active-tab", "files");
    await linked.goto("/");
    await expect(html(linked)).toHaveAttribute("data-active-tab", "files");
  });

  test("Skip to Terminal returns focus to the active terminal tab", async ({ page }) => {
    test.skip(!terminal, "terminal backend unavailable");
    await page.locator("#touch-tab-terminal").tap();
    await waitForTerminalReady(page);
    const skip = page.getByRole("button", { name: "Skip to Terminal", exact: true });
    await skip.focus();
    await expect(skip).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator(".terminal-pane[data-active] .xterm-helper-textarea")).toBeFocused();
  });

  test("the terminal's header has 44px controls and no way out of a fullscreen it cannot leave", async ({ page }) => {
    test.skip(!terminal, "terminal backend unavailable");
    await page.locator("#touch-tab-terminal").tap();
    await waitForTerminalReady(page);
    await expect(page.locator("#terminal-fullscreen")).toBeHidden();
    const controls = await page.locator(".terminal-panel-controls button").filter({ visible: true }).all();
    expect(controls).toHaveLength(3);
    for (const control of controls) {
      const size = await box(control);
      expect(Math.min(size.width, size.height)).toBeGreaterThanOrEqual(44);
    }
  });

  test("the terminal's arrow keys are in the first view, and a cue leads to the keys after them", async ({ page }) => {
    test.skip(!terminal, "terminal backend unavailable");
    await page.locator("#touch-tab-terminal").tap();
    await waitForTerminalReady(page);
    for (const name of ["Arrow up", "Arrow down", "Arrow left", "Arrow right"]) {
      await expect(page.locator(".terminal-keybar").getByRole("button", { name, exact: true })).toBeInViewport({ ratio: 1 });
    }
    const more = page.getByRole("button", { name: "Show more keys", exact: true });
    await expect(more).toBeVisible();
    // The cue has a place of its own beside the keys, never over one.
    const [keys, cue] = [await box(page.locator(".terminal-keybar-keys")), await box(more)];
    expect(cue.x).toBeGreaterThanOrEqual(keys.x + keys.width);
    expect(cue.width).toBeGreaterThanOrEqual(44);
    // The row belongs to the terminal: dark, though the app is light.
    await expect(page.locator("#terminal-keybar")).toHaveCSS("background-color", "rgb(11, 18, 32)");
    await expect.poll(async () => {
      if (await more.isVisible()) await more.tap();
      return more.isVisible();
    }).toBe(false);
    // Whole but for the fraction of a pixel a scroll position rounds away.
    await expect(page.locator(".terminal-keybar-key").last()).toBeInViewport({ ratio: 0.98 });
    await page.getByRole("button", { name: "Show first keys", exact: true }).tap();
    await expect(more).toBeVisible();
    await expect(page.locator(".terminal-keybar").getByRole("button", { name: "Escape", exact: true })).toBeInViewport({ ratio: 1 });
  });
});
