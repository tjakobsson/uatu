// The desktop chat panel itself (chat-side-panel change): the split's
// fraction persistence, collapse/reopen retention, the narrow-viewport
// guard, find-in-chat expansion, and the terminal-framing invariants.
// Conversation behavior inside the surface lives in chat.e2e.ts /
// chat-panels.e2e.ts; this file is about the panel as a layout citizen.

import type { APIRequestContext, Page } from "@playwright/test";

import { openChatConfiguration, openChatPanel } from "./chat-helpers";
import { expect, test } from "./fixtures";

const FIND = "ControlOrMeta+f";

async function boot(page: Page, request: APIRequestContext): Promise<void> {
  await request.post("/__e2e/reset");
  const token = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await page.goto(`/?t=${encodeURIComponent(token.token)}`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
}

function fractionOf(page: Page): Promise<number> {
  return page.evaluate(() => Number(document.documentElement.style.getPropertyValue("--chat-fraction")));
}

test.describe("desktop chat panel layout", () => {
  test.beforeEach(async ({ page, request }) => boot(page, request));

  test("boots collapsed to the strip, and Preview and Chat are co-visible once opened", async ({ page }) => {
    await expect(page.locator("html")).toHaveAttribute("data-chat-panel", "collapsed");
    await expect(page.locator("#chat-expand")).toBeVisible();
    await expect(page.locator("#chat-timeline")).toBeHidden();

    await openChatPanel(page);
    await expect(page.locator(".preview-shell")).toBeVisible();
    await expect(page.locator("#chat-timeline")).toBeVisible();
    // The retired segmented switch must not resurface.
    await expect(page.locator(".main-surface-switch")).toHaveCount(0);
  });

  test("the dragged split fraction survives collapse, reopen, and reload", async ({ page }) => {
    await openChatPanel(page);
    const row = await page.locator(".work-row").boundingBox();
    const divider = await page.locator("#chat-resizer").boundingBox();
    if (!row || !divider) throw new Error("split layout did not mount");
    const y = divider.y + divider.height / 2;
    await page.mouse.move(divider.x + 2, y);
    await page.mouse.down();
    await page.mouse.move(row.x + row.width * 0.5, y, { steps: 6 });
    await page.mouse.up();
    const dragged = await fractionOf(page);
    expect(dragged).toBeGreaterThan(0.45);

    await page.locator("#chat-collapse").click();
    await expect(page.locator("html")).toHaveAttribute("data-chat-panel", "collapsed");
    await page.locator("#chat-expand").click();
    await expect(page.locator("html")).toHaveAttribute("data-chat-panel", "open");
    expect(await fractionOf(page)).toBeCloseTo(dragged, 5);

    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-chat-panel", "open");
    expect(await fractionOf(page)).toBeCloseTo(dragged, 5);
  });

  test("a narrow viewport yields to Preview and restores the panel on growth", async ({ page }) => {
    await openChatPanel(page);
    await page.setViewportSize({ width: 700, height: 720 });
    await expect(page.locator("html")).toHaveAttribute("data-chat-panel", "collapsed");
    // The yield must not overwrite the preference: growing restores the panel.
    await page.setViewportSize({ width: 1280, height: 720 });
    await expect(page.locator("html")).toHaveAttribute("data-chat-panel", "open");
  });

  test("find over chat expands a collapsed panel", async ({ page }) => {
    await openChatPanel(page);
    // Claim the chat surface, then collapse from its own header — the claim
    // survives the collapse, so the next find targets chat.
    await page.locator("#chat-timeline").click();
    await page.locator("#chat-collapse").click();
    await expect(page.locator("html")).toHaveAttribute("data-chat-panel", "collapsed");

    await page.keyboard.press(FIND);
    await expect(page.locator("html")).toHaveAttribute("data-chat-panel", "open");
    // `#find-bar` is the zero-height sticky wrapper — never "visible" in its
    // own right; the query input is the visible part (same as find.e2e.ts).
    await expect(page.locator("#find-query")).toBeVisible();
    await expect(page.locator("#find-query")).toBeFocused();
    await expect(page.locator("#chat-find-slot #find-bar")).toHaveCount(1);
  });

  test("a drag of the divider resizes Chat once a frame and restyles nothing above it", async ({ page }) => {
    await openChatPanel(page);
    const work = await page.evaluate(async () => {
      const root = document.documentElement;
      const divider = document.getElementById("chat-resizer")!;
      const chat = document.getElementById("chat-surface")!;
      divider.setPointerCapture = () => {};
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      const x = divider.getBoundingClientRect().left;
      const pointer = (type: string, clientX: number) => divider.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, button: 0, clientX }));
      let steps = 0;
      document.addEventListener("uatu:before-surface-change", () => { steps++; });
      const observer = new MutationObserver(() => {});
      observer.observe(root, { attributes: true, attributeFilter: ["style", "data-chat-panel", "data-chat-overlay"] });
      const before = chat.getBoundingClientRect().width;
      await frame();
      pointer("pointerdown", x);
      for (let move = 1; move <= 50; move++) pointer("pointermove", x - move);
      const inOneFrame = steps;
      const rootWrites = observer.takeRecords().length;
      pointer("pointerup", x - 50);
      const after = chat.getBoundingClientRect().width;
      return { inOneFrame, rootWrites, moved: Math.abs(after - before - 50) < 10, inline: chat.style.width, resizing: document.body.classList.contains("is-resizing-chat") };
    });
    // Work, not time: 50 moves in one frame are one new width, and the width
    // every descendant inherits is written when the divider is let go.
    expect(work).toEqual({ inOneFrame: 1, rootWrites: 0, moved: true, inline: "", resizing: false });
  });

  test("shrinking the window leaves the strip alone in the collapsed panel", async ({ page }) => {
    await openChatPanel(page);
    for (const [width, height] of [[720, 450], [400, 350]] as const) {
      await page.setViewportSize({ width, height });
      // The second size finds the panel collapsed already, so that alone says
      // nothing: the page is read once it is laid out in the window it has now.
      await expect.poll(() => page.evaluate(() => {
        const box = document.getElementById("chat-surface")!.getBoundingClientRect();
        return document.documentElement.dataset.chatPanel === "collapsed" && Math.round(box.right) === innerWidth && box.bottom <= innerHeight;
      })).toBe(true);
      const shown = await page.evaluate(() => {
        const chat = document.getElementById("chat-surface")!;
        const box = chat.getBoundingClientRect();
        const strip = document.getElementById("chat-expand")!.getBoundingClientRect();
        return {
          visible: [...chat.children].filter(child => (child as HTMLElement).getClientRects().length > 0).map(child => child.id),
          fills: Math.abs(strip.height - box.height) <= 2,
          hits: [0.05, 0.5, 0.95].map(part => document.elementFromPoint(box.left + box.width / 2, box.top + box.height * part)?.closest("button")?.id),
        };
      });
      expect(shown).toEqual({ visible: ["chat-expand"], fills: true, hits: ["chat-expand", "chat-expand", "chat-expand"] });
    }
  });

  test("the terminal keeps its edges: bottom spans both surfaces, right keeps the right edge", async ({ page }) => {
    await openChatPanel(page);
    await page.keyboard.press("Control+`");
    const terminal = page.locator("#terminal-panel");
    await expect(terminal).toBeVisible();

    // Bottom dock: a full-width strip beneath the Preview|Chat pair.
    const bottomBoxes = await page.evaluate(() => {
      const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      return { chat: rect("#chat-surface"), terminal: rect("#terminal-panel"), row: rect(".work-row") };
    });
    expect(bottomBoxes.terminal.top).toBeGreaterThanOrEqual(bottomBoxes.row.bottom - 1);
    expect(bottomBoxes.terminal.right).toBeGreaterThan(bottomBoxes.chat.left);

    // Right dock: the terminal owns the rightmost pixels; Chat sits between
    // Preview and the terminal.
    await page.locator("#terminal-dock-toggle").click();
    await expect.poll(async () => (await page.evaluate(() => document.querySelector("#terminal-panel")?.getAttribute("data-dock")))).toBe("right");
    const rightBoxes = await page.evaluate(() => {
      const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      return { preview: rect(".preview-shell"), chat: rect("#chat-surface"), terminal: rect("#terminal-panel"), width: window.innerWidth };
    });
    expect(rightBoxes.terminal.right).toBeGreaterThanOrEqual(rightBoxes.width - 1);
    expect(rightBoxes.chat.left).toBeGreaterThanOrEqual(rightBoxes.preview.right);
    expect(rightBoxes.terminal.left).toBeGreaterThanOrEqual(rightBoxes.chat.right);
  });

  test("Escape in the rename form cancels it", async ({ page, request }) => {
    await request.post("/__e2e/chat", { data: { action: "seed", title: "Kept title", items: [] } });
    await page.reload();
    await openChatPanel(page);
    await page.locator("#chat-rename-conversation").click();
    await page.locator("#chat-rename-title").fill("Typed by accident");
    await page.keyboard.press("Escape");
    await expect(page.locator("#chat-rename-form")).toBeHidden();
    await expect(page.locator("#chat-rename-conversation")).toBeFocused();
    await expect(page.locator("#chat-conversation-select option:checked")).toContainText("Kept title");
    await page.locator("#chat-rename-conversation").click();
    await expect(page.locator("#chat-rename-title")).toHaveValue("Kept title");
  });

  test("a narrow panel keeps the agent's and the model's names, and leaves out the level before the mode", async ({ page, request }) => {
    await request.post("/__e2e/chat", { data: {
      action: "seed", title: "Narrow", items: [],
      configuration: { model: { providerId: "anthropic", modelId: "claude-sonnet" }, mode: "build", variant: "high" },
    } });
    await page.setViewportSize({ width: 800, height: 700 });
    await page.reload();
    await openChatPanel(page);
    await page.locator("#chat-input").fill("Start");
    await page.keyboard.press("Enter");
    await expect(page.locator("#chat-stop")).toBeVisible();
    const seen = await page.evaluate(() => {
      // What does not fit wraps to a line below the control's one, which it cuts off.
      const line = document.querySelector(".chat-configuration-line")!.getBoundingClientRect();
      const whole = (selector: string, within?: DOMRect) => {
        const element = document.querySelector<HTMLElement>(selector)!, box = element.getBoundingClientRect();
        return box.width > 0 && element.scrollWidth <= element.clientWidth + 1 && (!within || box.top < within.bottom - 1);
      };
      return { agent: whole(".chat-context-agent"), model: whole("#chat-configuration-summary", line), reasoning: whole("#chat-configuration-variant-summary", line) };
    });
    // The level goes whole or not at all: never its icon alone, nor its word cut.
    expect(seen).toEqual({ agent: true, model: true, reasoning: false });
    for (const busy of [true, false]) {
      for (const width of [1440, 1200, 1024, 960, 900, 850, 800]) {
        await page.setViewportSize({ width, height: 700 });
        const shown = await page.locator("#chat-configuration-variant-summary").evaluate(level => {
          const clip = level.closest(".chat-configuration-line")!.getBoundingClientRect();
          const visible = (element: Element | null) => {
            const box = element?.getBoundingClientRect();
            return !!box && box.width > 0 && box.bottom <= clip.bottom + 1 && box.top >= clip.top - 1;
          };
          return { icon: visible(level.parentElement!.querySelector("svg")), word: visible(level) && level.scrollWidth <= level.clientWidth + 1 };
        });
        expect(shown.icon && !shown.word, `${width} ${busy}`).toBe(false);
      }
      if (busy) await page.locator("#chat-stop").click();
      await expect(page.locator("#chat-stop")).toBeHidden();
    }
  });

  test("the composer rail keeps trailing geometry across widths and routine states", async ({ page, request }) => {
    await request.post("/__e2e/chat", { data: { action: "seed", title: "Rail geometry", items: [] } });
    await page.reload();
    await openChatPanel(page);
    await expect(page.locator("#chat-configuration-trigger")).toBeEnabled();
    const conversationId = await page.locator("#chat-conversation-select").inputValue();
    const measure = () => page.evaluate(() => {
      const rect = (selector: string) => {
        const value = document.querySelector(selector)!.getBoundingClientRect();
        return { top: value.top, bottom: value.bottom, left: value.left, right: value.right, width: value.width, height: value.height };
      };
      return { rail: rect(".chat-composer-actions"), trigger: rect("#chat-configuration-trigger"), status: rect("#chat-composer-status"), send: rect("#chat-send"), stop: rect("#chat-stop") };
    });

    // The rail has settled at a width once two consecutive measurements
    // agree (anything reacting to the resize has run and been laid out).
    type Geometry = Awaited<ReturnType<typeof measure>>;
    const settled = async (): Promise<Geometry> => {
      let previous = "";
      let latest!: Geometry;
      await expect.poll(async () => {
        latest = await measure();
        const current = JSON.stringify(latest);
        const stable = current === previous;
        previous = current;
        return stable;
      }).toBe(true);
      return latest;
    };

    for (const fraction of [0.28, 0.42, 0.6]) {
      await page.evaluate(value => document.documentElement.style.setProperty("--chat-fraction", String(value)), fraction);
      const ready = await settled();
      // At rest the row is the model and Send: nothing to stop or to report.
      const middle = (box: { top: number; height: number }) => box.top + box.height / 2;
      expect(middle(ready.trigger)).toBeCloseTo(middle(ready.send), 0);
      expect(ready.stop.width).toBe(0);
      expect(ready.send.right).toBeCloseTo(ready.rail.right, 0);
      for (const status of ["sending", "running", "failed", "idle"] as const) {
        await request.post("/__e2e/chat", { data: { action: "status", conversationId, status, ...(status === "failed" ? { message: "fixture failure" } : {}) } });
        await expect(page.locator("#chat-composer-status")).toHaveAttribute("aria-label", status === "running" ? "Working" : status === "idle" ? "Ready" : status[0]!.toUpperCase() + status.slice(1));
        const current = await measure();
        expect(current.send).toEqual(ready.send);
        expect(current.rail).toEqual(ready.rail);
        if (status !== "sending" && status !== "running") { expect(current.stop.width).toBe(0); continue; }
        // Stop stands beside Send. The state is on their row, or, where the
        // model needs its room, on the keys' line below.
        expect(middle(current.stop)).toBeCloseTo(middle(current.send), 0);
        if (current.status.top < current.send.bottom) expect(middle(current.status)).toBeCloseTo(middle(current.send), 0);
        expect(current.status.bottom).toBeLessThanOrEqual(current.rail.bottom + 0.5);
        expect(current.trigger.width).toBeGreaterThanOrEqual(120);
        expect(current.send.left - current.stop.right).toBeGreaterThanOrEqual(8);
        expect(current.stop.left).toBeGreaterThan(current.status.right);
      }
    }
    const withoutContext = await measure();
    await request.post("/__e2e/chat", { data: {
      action: "item", conversationId,
      item: { id: "usage:rail", type: "assistant_message", createdAt: 1, markdown: "", usage: { input: 50_000 }, model: { providerId: "anthropic", modelId: "claude-sonnet" } },
    } });
    await expect(page.locator("#chat-context-usage")).toBeVisible();
    const withContext = await measure();
    expect(withContext.send).toEqual(withoutContext.send);
    await expect(page.locator("#chat-composer-error")).toContainText("fixture failure");
  });

  test("wide Chat shows mode and reasoning while the shorter desktop picker stays in bounds", async ({ page, request }) => {
    await request.post("/__e2e/chat", { data: {
      action: "seed", title: "Picker geometry", items: [],
      configuration: { model: { providerId: "anthropic", modelId: "claude-sonnet" }, mode: "build", variant: "high" },
    } });
    await page.reload();
    await openChatPanel(page);
    await expect(page.locator("#chat-configuration-details")).toBeVisible();
    await expect(page.locator("#chat-configuration-mode-summary")).toHaveText("Build");
    await expect(page.locator("#chat-configuration-variant-value")).toHaveText("High");
    await expect(page.locator("#chat-configuration-variant-summary svg")).toBeVisible();
    await page.evaluate(() => document.documentElement.style.setProperty("--chat-fraction", "0.28"));
    // At this pane width the two-row composer gives the picker enough
    // actual width to retain both details; pane fraction alone is not a gate.
    await expect(page.locator("#chat-configuration-details")).toBeVisible();
    await expect(page.locator("#chat-configuration-mode-summary")).toHaveText("Build");
    await expect(page.locator("#chat-configuration-variant-value")).toHaveText("High");
    await page.evaluate(() => document.documentElement.style.setProperty("--chat-fraction", "0.45"));
    await expect(page.locator("#chat-configuration-details")).toBeVisible();
    await openChatConfiguration(page);
    await expect(page.locator("#chat-configuration-search")).toBeFocused();
    await expect(page.locator("#chat-configuration-dialog")).toHaveAttribute("data-presentation", "desktop");
    const bounds = await page.evaluate(() => {
      const surface = document.querySelector("#chat-surface")!.getBoundingClientRect();
      const dialog = document.querySelector("#chat-configuration-dialog")!.getBoundingClientRect();
      return { surface: { left: surface.left, right: surface.right, top: surface.top, bottom: surface.bottom }, dialog: { left: dialog.left, right: dialog.right, top: dialog.top, bottom: dialog.bottom } };
    });
    expect(bounds.dialog.left).toBeGreaterThanOrEqual(bounds.surface.left);
    expect(bounds.dialog.right).toBeLessThanOrEqual(bounds.surface.right);
    expect(bounds.dialog.top).toBeGreaterThanOrEqual(bounds.surface.top);
    expect(bounds.dialog.bottom).toBeLessThanOrEqual(bounds.surface.bottom);
    expect(bounds.dialog.bottom - bounds.dialog.top).toBeLessThanOrEqual(482);
    await page.keyboard.press("Escape");
    await expect(page.locator("#chat-configuration-dialog")).toBeHidden();
    await expect(page.locator("#chat-configuration-trigger")).toBeFocused();
  });
});
