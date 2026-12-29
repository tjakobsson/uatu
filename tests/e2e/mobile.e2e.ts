// Touch-mode coverage (touch-tab-navigation change): iPhone-shaped viewport
// with touch + mobile emulation so `(pointer: coarse)` matches and the UI
// boots into touch mode with the bottom tab bar. Covers the three tab
// surfaces and their switching semantics, the PTY-preserving terminal tab,
// the keybar, both size steppers, and the stacked preview header. The
// Chat's visualViewport integration is exercised in chat-touch.e2e.ts with a
// deterministic viewport shim; final behavior remains gated on real iOS.

import fs from "node:fs/promises";

import { expect, test } from "./fixtures";
import { normalizeFollowOff, standardBeforeEach, waitForPreviewToSettle } from "./fixtures";
import { expectMinimums, expectOthersUnchanged, measurePanes, startDrag, storedPaneHeights } from "./pane-stack-helpers";
import { treeRow } from "./tree-helpers";
import { centreMiss } from "./touch-target-helpers";
import { tapDiagramOpen, touchPointer, touchSequence, viewerControlsGeometry } from "./media-viewer-helpers";
import { workspacePath } from "./config";
import { removeTerminalGates, terminalGate, waitForTerminalReady } from "./terminal-helpers";
import {
  expectStageTransform,
  expectStageTransformDiffers,
  readStageScale,
  readStageTransform,
  transformsClose,
} from "./transform-helpers";
import { chooseLayout, chooseView } from "./view-helpers";

// iPhone 13 Pro portrait. hasTouch + isMobile make Chromium report a coarse
// pointer, which is what defaults the UI mode to touch.
test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

// Persisted UI state lives in presentation storage, which namespaces keys
// with `uatu:presentation:v1:<basePath>:` — resolve by suffix.
function readStoredValue(page: import("@playwright/test").Page, suffix: string): Promise<string | null> {
  return page.evaluate(s => {
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index)!;
      if (key.endsWith(s)) return window.localStorage.getItem(key);
    }
    return null;
  }, suffix);
}

// Touch-mode variant of the standard boot: the sidebar (tree, follow chip)
// is only visible inside the Files tab, so baseline assertions that touch
// it happen there before landing back on Preview.
async function touchBeforeEach(
  page: import("@playwright/test").Page,
  request: import("@playwright/test").APIRequestContext,
): Promise<void> {
  await request.post("/__e2e/reset");
  await page.goto("/");
  await page.evaluate(() => {
    try {
      window.localStorage.clear();
    } catch {
      // best-effort
    }
  });
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await expect(page.locator("#document-count")).toHaveAttribute("aria-label", "18 files");
  await waitForPreviewToSettle(page);
  await expect(page.locator("#preview-path")).toHaveText("README.md");
  // Normalize follow to off inside the Files tab (the chip lives in the
  // sidebar surface); see standardBeforeEach for why this is conditional.
  await page.locator("#touch-tab-files").click();
  await expect(treeRow(page, "README.md")).toBeVisible();

  await normalizeFollowOff(page);
  await page.locator("#touch-tab-preview").click();
  await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
  await page.waitForTimeout(75);
}

// Terminal-backed tests need the cookie flow from /?t=<token>; mirrors the
// SHARED_BEFORE in terminal.e2e.ts.
async function terminalBeforeEach(
  page: import("@playwright/test").Page,
  request: import("@playwright/test").APIRequestContext,
  context: import("@playwright/test").BrowserContext,
): Promise<void> {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await request.post("/__e2e/reset");
  const tokenResp = await request.get("/__e2e/terminal-token");
  const tokenBody = await tokenResp.json();
  if (!tokenBody.enabled) {
    test.skip(true, "terminal backend unavailable on this platform");
  }
  await page.goto(`/?t=${encodeURIComponent(tokenBody.token)}`);
  await page.evaluate(() => {
    try {
      window.sessionStorage.removeItem("uatu:terminal-visible");
      window.localStorage.clear();
    } catch {
      // best-effort
    }
  });
  await page
    .waitForFunction(
      () =>
        document.cookie.includes("uatu_term=") ||
        window.sessionStorage.getItem("uatu:terminal-token") !== null,
      undefined,
      { timeout: 5000 },
    )
    .catch(() => {
      // Cookie is HttpOnly so document.cookie won't see it — fall back.
    });
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
}

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
  await removeTerminalGates();
});

test.describe("touch tab navigation", () => {
  test.beforeEach(async ({ page, request }) => {
    await touchBeforeEach(page, request);
  });

  test("boot lands on Preview with the tab bar visible and no phone escape control", async ({ page }) => {
    await expect(page.locator("#touch-tab-bar")).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
    await expect(page.locator("#touch-tab-preview")).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#touch-tab-files")).toHaveAttribute("aria-selected", "false");
    await expect(page.locator(".preview-shell")).toBeVisible();
    // One surface at a time: the sidebar is not rendered on the Preview tab.
    await expect(page.locator(".sidebar")).toBeHidden();
    // The bar sits at the viewport's bottom edge.
    const barBox = await page.locator("#touch-tab-bar").boundingBox();
    expect(barBox?.width ?? 0).toBeGreaterThanOrEqual(389);
    expect((barBox?.y ?? 0) + (barBox?.height ?? 0)).toBeGreaterThanOrEqual(843);
    // The bar carries only the four surface tabs — no mode control.
    await expect(page.locator("#touch-tab-bar [role=tab]")).toHaveCount(4);
    // The workspace switcher's button is offered only in a Hub; this
    // harness is not one.
    await expect(page.locator("#touch-tab-bar button:visible")).toHaveCount(4);
    await expect(page.locator("#switcher-button")).toBeHidden();
    // Desktop-only chrome stays gone in touch mode.
    await expect(page.locator("#terminal-toggle")).toBeHidden();
  });

  test("one visually hidden h1 names the app on every tab, and the tab bar is a navigation landmark", async ({ page }) => {
    const nav = page.getByRole("navigation", { name: "App surfaces" });
    await expect(nav).toBeVisible();
    await expect(nav.getByRole("tablist", { name: "App surfaces" }).getByRole("tab")).toHaveText(["Files", "Preview", "Chat", "Terminal"]);
    for (const tab of ["files", "preview", "chat", "terminal"]) {
      await page.locator(`#touch-tab-${tab}`).click();
      await expect(page.locator("html")).toHaveAttribute("data-active-tab", tab);
      // The chrome's one h1 whatever the surface: the app's name, clipped to
      // a pixel, so the heading never comes and goes with the sidebar. (A
      // previewed document's own top heading renders as its h1 in #preview.)
      const heading = page.locator("h1:not(#preview h1)");
      await expect(heading).toHaveCount(1);
      await expect(heading).toHaveText("UatuCode");
      await expect(page.getByRole("heading", { level: 1, name: "UatuCode", exact: true })).toHaveCount(1);
      const box = await heading.evaluate(element => {
        const rect = element.getBoundingClientRect();
        return { width: rect.width, height: rect.height, clip: getComputedStyle(element).clip };
      });
      expect(box.width).toBeLessThanOrEqual(1);
      expect(box.height).toBeLessThanOrEqual(1);
      expect(box.clip).toBe("rect(0px, 0px, 0px, 0px)");
    }
    // The sidebar's wordmark shows the name but is not a heading.
    await page.locator("#touch-tab-files").click();
    await expect(page.locator(".brand-logo")).toBeVisible();
    await expect(page.getByRole("heading", { name: "UatuCode", exact: true })).toHaveCount(1);
  });

  test("tab switching swaps fullscreen surfaces", async ({ page }) => {
    await page.locator("#touch-tab-files").click();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "files");
    await expect(page.locator("#touch-tab-files")).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(".sidebar")).toBeVisible();
    await expect(page.locator(".preview-shell")).toBeHidden();
    // The Files surface fills the viewport above the bar.
    const sidebarBox = await page.locator(".sidebar").boundingBox();
    expect(sidebarBox?.width ?? 0).toBeGreaterThanOrEqual(389);
    expect(sidebarBox?.height ?? 0).toBeGreaterThan(700);
    // The tree gets real rows, not a one-row sliver.
    const treeBox = await page.locator("#tree").boundingBox();
    expect(treeBox?.height ?? 0).toBeGreaterThan(200);
    await expect(treeRow(page, "README.md")).toBeVisible();
    // The mode toggle lives in this surface's header, at any width.
    await expect(page.locator("#ui-mode-toggle")).toBeVisible();

    await page.locator("#touch-tab-preview").click();
    await expect(page.locator(".preview-shell")).toBeVisible();
    await expect(page.locator(".sidebar")).toBeHidden();
  });

  test("a document pick switches to Preview; directory taps and file events do not", async ({ page }) => {
    await page.locator("#touch-tab-files").click();
    await expect(treeRow(page, "guides/")).toBeVisible();

    // Directory expand keeps the Files tab active.
    await treeRow(page, "guides/").click();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "files");

    // A watched-file event (programmatic tree update) must not steal it.
    // The added sibling is the delivery receipt: once its row renders, the
    // client has applied the file events, so the check below is not a bet
    // on how long delivery takes.
    await fs.writeFile(workspacePath("guides", "setup.md"), "# Setup\n\nTouched while browsing.\n", "utf8");
    await fs.writeFile(workspacePath("guides", "touched.md"), "# Touched\n", "utf8");
    await expect(treeRow(page, "guides/touched.md")).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "files");
    await expect(page.locator(".sidebar")).toBeVisible();

    // Picking a document lands on the Preview tab showing that document.
    await treeRow(page, "diagram.md").click();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
    await waitForPreviewToSettle(page);
    await expect(page.locator("#preview-path")).toHaveText("diagram.md");
  });

  test("a search-result click lands on the Preview tab showing the document", async ({ page }) => {
    await page.locator("#touch-tab-files").click();
    await page.keyboard.press("ControlOrMeta+Shift+f");
    await expect(page.locator("#search-query")).toBeVisible();
    await page.locator("#search-query").fill("Save this file");
    await expect(page.locator(".search-hit")).toHaveCount(1, { timeout: 10_000 });

    // Opening a result is a Rule A navigation: the Preview surface comes
    // forward with the picked document — no manual tab switch needed.
    await page.locator(".search-hit").first().click();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
    await expect(page.locator(".preview-shell")).toBeVisible();
    await waitForPreviewToSettle(page);
    await expect(page.locator("#preview-path")).toHaveText("guides/setup.md");
  });

  test("tree state is continuous across tab switches", async ({ page }) => {
    await page.locator("#touch-tab-files").click();
    await treeRow(page, "guides/").click();
    await expect(treeRow(page, "guides/setup.md")).toBeVisible();

    await page.locator("#touch-tab-preview").click();
    await page.locator("#touch-tab-files").click();
    // Expansion survived the round-trip — same tree DOM, not a rebuild.
    await expect(treeRow(page, "guides/setup.md")).toBeVisible();
  });

  test("the pane stack is an accordion: a title tap expands one pane into the whole stack", async ({ page }) => {
    await page.locator("#touch-tab-files").click();
    await expect(treeRow(page, "README.md")).toBeVisible();
    const overviewPane = page.locator('[data-pane-id="change-overview"]');
    const filesPane = page.locator('[data-pane-id="files"]');
    const overviewTitle = page.locator('[data-pane-toggle="change-overview"]');
    const filesTitle = page.locator('[data-pane-toggle="files"]');
    const storedPanes = await readStoredValue(page, "uatu:sidebar-panes");

    // A fresh device expands Files; every other pane is a slim header row.
    await expect(filesTitle).toHaveAttribute("aria-expanded", "true");
    await expect(overviewTitle).toHaveAttribute("aria-expanded", "false");
    await expect(overviewTitle).toHaveAttribute("aria-controls", "change-overview");
    for (const header of await page.locator("[data-pane-id]:not([hidden]) > .pane-header").all()) {
      const height = (await header.boundingBox())!.height;
      expect(height).toBeGreaterThanOrEqual(44);
      expect(height).toBeLessThanOrEqual(48);
    }
    // The − / + button gives way to the title; the actions stay.
    await expect(overviewPane.getByRole("button", { name: "Collapse Change Overview" })).toBeHidden();

    // A tap anywhere on the header row except its actions toggles the pane.
    const header = (await overviewPane.locator(".pane-header").boundingBox())!;
    await page.touchscreen.tap(header.x + header.width * 0.6, header.y + header.height / 2);
    await expect(overviewTitle).toHaveAttribute("aria-expanded", "true");
    await expect(filesTitle).toHaveAttribute("aria-expanded", "false");
    await expect(filesPane).toHaveClass(/is-collapsed/);
    await expect(page.locator(".files-toolbar")).toBeHidden();
    // The expanded pane takes all the height the folded headers leave.
    await expect.poll(() => page.evaluate(() => {
      const stack = document.querySelector<HTMLElement>(".pane-stack")!.getBoundingClientRect().height;
      const used = [...document.querySelectorAll<HTMLElement>("[data-pane-id]:not([hidden])")]
        .reduce((sum, pane) => sum + pane.getBoundingClientRect().height, 0);
      return Math.abs(stack - used) <= 2;
    })).toBe(true);
    // Per device, kept apart from the desktop stack's layout.
    expect(await readStoredValue(page, "uatu:touch-expanded-pane")).toBe("change-overview");
    expect(await readStoredValue(page, "uatu:sidebar-panes")).toBe(storedPanes);

    await page.reload();
    await page.locator("#touch-tab-files").click();
    await expect(overviewTitle).toHaveAttribute("aria-expanded", "true");

    // Tapping the expanded title folds it; the keyboard works the same way.
    await overviewTitle.tap();
    await expect(overviewTitle).toHaveAttribute("aria-expanded", "false");
    await filesTitle.focus();
    await page.keyboard.press("Enter");
    await expect(filesTitle).toHaveAttribute("aria-expanded", "true");
    await expect(treeRow(page, "README.md")).toBeVisible();

    // Pane actions keep working beside the title.
    await overviewPane.getByRole("button", { name: "Hide Change Overview" }).tap();
    await expect(overviewPane).toBeHidden();
  });

  test("hiding the expanded pane expands the first one still shown, now and after a reload, so the Files tab is never all folded headers", async ({ page }) => {
    const filesPane = page.locator('[data-pane-id="files"]');
    const overviewTitle = page.locator('[data-pane-toggle="change-overview"]');
    const expanded = page.locator("[data-pane-toggle][aria-expanded='true']");
    await page.locator("#touch-tab-files").click();
    await expect(page.locator('[data-pane-toggle="files"]')).toHaveAttribute("aria-expanded", "true");

    // Files is the expanded pane; its × hides it. Change Overview, the first
    // pane still shown, takes the stack.
    await filesPane.getByRole("button", { name: "Hide Files" }).tap();
    await expect(filesPane).toBeHidden();
    await expect(overviewTitle).toHaveAttribute("aria-expanded", "true");
    await expect(expanded).toHaveCount(1);
    await expect(page.locator('[data-pane-id="change-overview"]')).not.toHaveClass(/is-collapsed/);

    // The stored choice still names Files (hidden on this device, as a
    // desktop layout can leave it): read at boot, the first shown pane expands.
    await page.reload();
    await page.locator("#touch-tab-files").click();
    await expect(filesPane).toBeHidden();
    await expect(overviewTitle).toHaveAttribute("aria-expanded", "true");
    await expect(expanded).toHaveCount(1);

    // Folding it on purpose still folds it.
    await overviewTitle.tap();
    await expect(overviewTitle).toHaveAttribute("aria-expanded", "false");
    await expect(expanded).toHaveCount(0);
  });

  test("a pane revealed in touch mode is the expanded one: Search by ⇧⌘F from another tab, a pane turned on in the panels menu", async ({ page }) => {
    const expanded = page.locator("[data-pane-toggle][aria-expanded='true']");
    const searchTitle = page.locator('[data-pane-toggle="search"]');
    const gitLogTitle = page.locator('[data-pane-toggle="git-log"]');
    await page.locator("#touch-tab-files").click();
    await expect(page.locator('[data-pane-toggle="files"]')).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator('[data-pane-id="search"]')).toBeHidden();

    // ⇧⌘F (an iPad's keyboard) from the Preview tab: the Files tab comes to
    // the front with Search shown and expanded, every other pane folded.
    await page.locator("#touch-tab-preview").click();
    await page.keyboard.press("ControlOrMeta+Shift+f");
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "files");
    await expect(searchTitle).toHaveAttribute("aria-expanded", "true");
    await expect(expanded).toHaveCount(1);
    await expect(page.locator("#search-query")).toBeFocused();

    // A pane turned on in the panels menu is expanded the same way.
    await page.locator("#panels-toggle").tap();
    await page.locator('#panels-menu label:has-text("Git Log") input').check();
    await page.locator("#panels-toggle").tap();
    await expect(page.locator('[data-pane-id="git-log"]')).toBeVisible();
    await expect(gitLogTitle).toHaveAttribute("aria-expanded", "true");
    await expect(searchTitle).toHaveAttribute("aria-expanded", "false");
    await expect(expanded).toHaveCount(1);
  });

  test("the Files header keeps its file count on touch", async ({ page }) => {
    await page.locator("#touch-tab-files").click();
    const count = page.locator('[data-pane-id="files"] .pane-header #document-count');
    await expect(count).toBeVisible();
    await expect(count).toHaveText(/^[1-9]\d*$/);
    await expect(count).toHaveAttribute("aria-label", /^[1-9]\d* files?$/);
    const fits = await count.evaluate(element => {
      const box = element.getBoundingClientRect();
      const header = element.closest(".pane-header")!.getBoundingClientRect();
      return element.scrollWidth <= element.clientWidth + 1 && box.left >= header.left && box.right <= header.right + 1;
    });
    expect(fits).toBe(true);
  });

  test("the Files tab keeps its height for the files: one slim row above the panes, and one search entry", async ({ page }) => {
    await page.locator("#touch-tab-files").click();
    const row = (await page.locator(".sidebar-top").boundingBox())!;
    expect(row.height).toBeLessThanOrEqual(48);
    for (const control of ["#panels-toggle", "#ui-mode-toggle", "#follow-toggle", "#sidebar-search"]) {
      const box = (await page.locator(control).boundingBox())!;
      expect(box.width, control).toBeGreaterThanOrEqual(44);
      expect(box.height, control).toBeGreaterThanOrEqual(44);
      expect(box.x + box.width, control).toBeLessThanOrEqual(390);
    }
    expect(await page.locator(".connection-label").evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    // From the tree's first row to the tab bar: most of the screen.
    const tree = (await page.locator("#tree").boundingBox())!;
    expect(tree.y).toBeLessThanOrEqual(200);
    const search = page.locator("#sidebar-search");
    await search.tap();
    await expect(page.locator("#search-query")).toBeFocused();
    await expect(search).toBeHidden();
    await page.locator('[data-pane-hide="search"]').tap();
    await expect(search).toBeVisible();
  });

  test("hiding Search opens Files again, and Undo covers no folded pane", async ({ page }) => {
    await page.locator("#touch-tab-files").click();
    for (const pane of ["Git Log", "Usage"]) {
      await page.locator("#panels-toggle").tap();
      await page.locator("#panels-menu").getByRole("checkbox", { name: pane }).check();
      await page.keyboard.press("Escape");
    }
    const toggle = (id: string) => page.locator(`[data-pane-toggle="${id}"]`);
    await toggle("files").tap();
    await page.locator("#sidebar-search").tap();
    await expect(toggle("search")).toHaveAttribute("aria-expanded", "true");
    await page.locator('[data-pane-hide="search"]').tap();
    await expect(toggle("files")).toHaveAttribute("aria-expanded", "true");
    expect(await readStoredValue(page, "uatu:touch-expanded-pane")).toBe("files");
    await expect(page.locator("#pane-undo")).toContainText("Search is hidden.");
    // A real tap: it fails where the notice takes it.
    await toggle("git-log").tap();
    await expect(toggle("git-log")).toHaveAttribute("aria-expanded", "true");
    await page.locator("#pane-undo").getByRole("button", { name: "Undo" }).tap();
    await expect(toggle("search")).toHaveAttribute("aria-expanded", "true");
    await page.locator('[data-pane-hide="search"]').tap();
    await expect(toggle("git-log")).toHaveAttribute("aria-expanded", "true");
  });

  test("the tabs are one Tab stop and name the surfaces they show; the live dot has room to pulse", async ({ page }) => {
    const tab = (name: string) => page.getByRole("tab", { name, exact: true });
    await tab("Files").tap();
    await expect(page.getByRole("tabpanel", { name: "Files" })).toBeVisible();
    await expect(page.getByRole("tabpanel")).toHaveCount(1);
    await tab("Files").focus();
    await page.keyboard.press("ArrowRight");
    await expect(tab("Preview")).toBeFocused();
    await expect(page.getByRole("tabpanel", { name: "Preview" })).toBeVisible();
    await expect(page.locator('#touch-tab-bar [role="tab"][tabindex="0"]')).toHaveCount(1);
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement?.getAttribute("role"))).not.toBe("tab");

    await tab("Files").tap();
    expect(await page.locator("#connection-state").evaluate(element => getComputedStyle(element).overflowX)).toBe("visible");
    await page.locator("#ui-mode-toggle").tap();
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    await expect(page.locator('[role="tabpanel"]')).toHaveCount(0);
  });

  test("Follow is one tap away beside Search in files", async ({ page }) => {
    await page.locator("#touch-tab-files").click();
    const chip = page.locator("#follow-toggle");
    await expect(chip).toBeVisible();
    await expect(chip).toHaveAccessibleName("Follow latest change");
    await expect(chip).toHaveAttribute("aria-pressed", "false");
    const [follow, search] = await Promise.all([chip.boundingBox(), page.locator("#sidebar-search").boundingBox()]);
    expect(follow!.height).toBeGreaterThanOrEqual(44);
    expect(Math.abs(follow!.y + follow!.height / 2 - search!.y - search!.height / 2)).toBeLessThanOrEqual(2);
    await chip.tap();
    await expect(chip).toHaveAttribute("aria-pressed", "true");
  });

  test("a long file name gives way to its age on a 320px phone, and the connection status is whole", async ({ page, request }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await request.post("/__e2e/reset", { data: { extras: { "a-very-long-name-for-an-asciidoc-cheatsheet.adoc": "= Long\n" } } });
    await page.goto("/");
    await page.locator("#touch-tab-files").click();
    const row = treeRow(page, "a-very-long-name-for-an-asciidoc-cheatsheet.adoc");
    const age = row.locator('[title*="ritten"]').first();
    await expect(age).toBeVisible();
    expect(await age.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    const [ageBox, rowBox] = await Promise.all([age.boundingBox(), row.boundingBox()]);
    expect(ageBox!.x + ageBox!.width).toBeLessThanOrEqual(rowBox!.x + rowBox!.width);
    expect(await page.locator(".connection-label").evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  });

  // A coarse-pointer device in desktop mode (an iPad) keeps the header
  // gestures: drag resizes the boundary above, double-tap toggles collapse.
  test("in desktop mode a pane header drags and double-taps", async ({ page }) => {
    await page.setViewportSize({ width: 1194, height: 834 });
    await page.locator("#touch-tab-files").click();
    await page.locator("#ui-mode-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    await expect(treeRow(page, "README.md")).toBeVisible();
    await expect(page.locator("[data-pane-toggle]")).toHaveCount(0);
    await expect(page.locator(".sidebar-mode-row")).toBeVisible();

    const overviewPane = page.locator('[data-pane-id="change-overview"]');
    const filesHeader = page.locator('[data-pane-id="files"] .pane-header');
    const startOverview = (await overviewPane.boundingBox())?.height ?? 0;
    expect(startOverview).toBeGreaterThan(60);

    // Drag the Files header downward: Change Overview grows, Files shrinks.
    // (It starts at its content's height, here the pane minimum.)
    const headerBox = await filesHeader.boundingBox();
    const startX = (headerBox?.x ?? 0) + 60;
    const startY = (headerBox?.y ?? 0) + (headerBox?.height ?? 0) / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX, startY + 100, { steps: 8 });
    await page.mouse.up();
    const endOverview = (await overviewPane.boundingBox())?.height ?? 0;
    expect(endOverview).toBeGreaterThan(startOverview + 40);
    const stored = JSON.parse((await readStoredValue(page, "uatu:sidebar-panes")) ?? "{}");
    expect(stored["change-overview"]?.height).toBeGreaterThan(startOverview + 40);

    // Double-tap collapses, persisted like the − button; again expands.
    const header = overviewPane.locator(".pane-header");
    await header.click({ position: { x: 60, y: 15 } });
    await page.waitForTimeout(450);
    await expect(overviewPane).not.toHaveClass(/is-collapsed/);
    await header.dblclick({ position: { x: 60, y: 15 } });
    await expect(overviewPane).toHaveClass(/is-collapsed/);
    expect(JSON.parse((await readStoredValue(page, "uatu:sidebar-panes")) ?? "{}")["change-overview"]?.collapsed).toBe(true);
    await header.dblclick({ position: { x: 60, y: 15 } });
    await expect(overviewPane).not.toHaveClass(/is-collapsed/);
  });

  test("in desktop mode after a shrink, a header drag moves only its boundary, stops at the minimum, and moves nothing without room", async ({ page }) => {
    await page.setViewportSize({ width: 1194, height: 1000 });
    await page.locator("#touch-tab-files").click();
    await page.locator("#ui-mode-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    await page.locator("#panels-toggle").click();
    await page.locator('#panels-menu label:has-text("Git Log") input').check();
    await page.locator("#panels-toggle").click();
    await expect(page.locator('[data-pane-id="git-log"]')).toBeVisible();
    // Files' header is the boundary under Change Overview: drag it down for
    // a taller Change Overview than the short window can give it.
    const filesHeader = page.locator('[data-pane-id="files"] .pane-header');
    await (await startDrag(page, filesHeader, 200)).release();
    await page.setViewportSize({ width: 1194, height: 800 });
    await expect.poll(async () => (await measurePanes(page))["change-overview"]!.height).toBeLessThan(250);
    const fitted = await measurePanes(page);

    let drag = await startDrag(page, filesHeader, 30);
    const during = await measurePanes(page);
    expect(during["change-overview"]!.height).toBeCloseTo(fitted["change-overview"]!.height + 30, -0.5);
    expect(during.files!.height).toBeCloseTo(fitted.files!.height - 30, -0.5);
    expectOthersUnchanged(fitted, during, ["change-overview", "files"]);
    await drag.release();
    expectOthersUnchanged(during, await measurePanes(page), []);

    drag = await startDrag(page, filesHeader, 1000);
    const pressed = await measurePanes(page);
    expect(pressed.files!.height).toBeCloseTo(pressed.files!.minimum, -0.5);
    expectOthersUnchanged(fitted, pressed, ["change-overview", "files"]);
    expectMinimums(pressed);
    await drag.release();
    expectOthersUnchanged(pressed, await measurePanes(page), []);

    // Too short for every minimum: each pane keeps its own and the stack scrolls.
    await page.setViewportSize({ width: 1194, height: 450 });
    await expect.poll(() => page.locator(".sidebar-body").evaluate(body => body.scrollHeight - body.clientHeight)).toBeGreaterThan(20);
    expectMinimums(await measurePanes(page));
    await filesHeader.scrollIntoViewIfNeeded();
    const squeezed = await measurePanes(page);
    const storedBefore = await storedPaneHeights(page);
    drag = await startDrag(page, filesHeader, -40);
    expectOthersUnchanged(squeezed, await measurePanes(page), []);
    await drag.release();
    expect(await storedPaneHeights(page)).toEqual(storedBefore);
  });

  test("the active tab persists across reload", async ({ page }) => {
    await page.locator("#touch-tab-files").click();
    await expect.poll(() => readStoredValue(page, "uatu:active-tab")).toBe("files");

    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "files");
    await expect(page.locator(".sidebar")).toBeVisible();
    await expect(treeRow(page, "README.md")).toBeVisible();
  });
});

test.describe("touch terminal tab", () => {
  test.beforeEach(async ({ page, request, context }) => {
    await terminalBeforeEach(page, request, context);
  });

  test("activating the Terminal tab lands in true fullscreen without touching the stored mode", async ({ page }) => {
    await page.locator("#touch-tab-terminal").click();
    const panel = page.locator("#terminal-panel");
    await expect(panel).toHaveAttribute("data-display", "fullscreen");
    await expect(page.locator(".terminal-pane-host .xterm").first()).toBeVisible({ timeout: 5000 });

    // Whole viewport above the tab bar: no sidebar or preview reachable.
    const box = await panel.boundingBox();
    const barBox = await page.locator("#touch-tab-bar").boundingBox();
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(389);
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(700);
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual((barBox?.y ?? 0) + 1);
    await expect(page.locator(".preview-shell")).toBeHidden();
    await expect
      .poll(async () => page.evaluate(() => getComputedStyle(document.body).overflow))
      .toBe("hidden");

    // Geometry controls (and minimize — tabs supersede it) are hidden.
    await expect(page.locator("#terminal-split")).toBeHidden();
    await expect(page.locator("#terminal-dock-toggle")).toBeHidden();
    await expect(page.locator("#terminal-minimize")).toBeHidden();

    // The stored preference is untouched by the promotion.
    await expect
      .poll(async () => JSON.parse((await readStoredValue(page, "uatu:terminal-state")) ?? "{}").displayMode)
      .toBe("normal");
  });

  test("the terminal survives tab round-trips with its PTY attached and output intact", async ({ page }) => {
    await page.locator("#touch-tab-terminal").click();
    await waitForTerminalReady(page);

    // Touch emulation doesn't reliably deliver the show-path's deferred
    // focus; land it explicitly before typing (same recipe as terminal.e2e).
    await page.evaluate(() => {
      document.querySelector<HTMLTextAreaElement>(".terminal-pane-host .xterm-helper-textarea")?.focus();
    });
    await page.keyboard.type('echo "tab-roundtrip-$((6*7))"');
    await page.keyboard.press("Enter");
    await expect.poll(async () => {
      const rows = await page.locator(".terminal-pane-host .xterm-rows > div").allTextContents();
      return rows.some(text => text.includes("tab-roundtrip-42"));
    }, { timeout: 5000 }).toBe(true);

    // Switch away: the surface hides, the panel is NOT torn down (no hidden
    // attribute — minimize semantics), the PTY stays attached.
    await page.locator("#touch-tab-preview").click();
    await expect(page.locator("#terminal-panel")).not.toBeVisible();
    await expect(page.locator("#terminal-panel")).not.toHaveAttribute("hidden", "");
    await expect(page.locator(".terminal-pane")).toHaveCount(1);

    // Return: same session, accumulated output visible, no auth form.
    await page.locator("#touch-tab-terminal").click();
    await expect(page.locator("#terminal-panel")).toHaveAttribute("data-display", "fullscreen");
    await expect(page.locator(".terminal-auth")).toHaveCount(0);
    await expect.poll(async () => {
      const rows = await page.locator(".terminal-pane-host .xterm-rows > div").allTextContents();
      return rows.some(text => text.includes("tab-roundtrip-42"));
    }, { timeout: 5000 }).toBe(true);
  });

  test("leaving the terminal with Escape routes to the Preview tab, never a minimized strip", async ({ page }) => {
    await page.locator("#touch-tab-terminal").click();
    await expect(page.locator(".terminal-pane-host .xterm").first()).toBeVisible({ timeout: 5000 });

    // The tab bar is the way out; a hardware keyboard has Escape too.
    await page.keyboard.press("Escape");
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
    // No strip: the panel is simply not rendered on the Preview tab.
    await expect(page.locator("#terminal-panel")).not.toBeVisible();
    await expect(page.locator(".terminal-panel-header")).not.toBeVisible();

    // The PTY survived; the tab is the return affordance.
    await page.locator("#touch-tab-terminal").click();
    await expect(page.locator("#terminal-panel")).toHaveAttribute("data-display", "fullscreen");
    await expect(page.locator(".terminal-auth")).toHaveCount(0);
  });

  test("PTY output while another tab is active badges the Terminal tab", async ({ page }) => {
    await page.locator("#touch-tab-terminal").click();
    const host = await waitForTerminalReady(page);

    // Kick off gated output, then leave before it is released. The armed
    // line is printed after the command's own echo, so once it shows, the
    // shell is silent until the gate opens.
    const gate = await terminalGate();
    await page.evaluate(() => {
      document.querySelector<HTMLTextAreaElement>(".terminal-pane-host .xterm-helper-textarea")?.focus();
    });
    await page.keyboard.type(`printf 'badge-%s\\n' armed; ${gate.shellWait}; printf 'badge-%s\\n' ping`);
    await page.keyboard.press("Enter");
    await expect.poll(() => host.locator(".xterm").textContent()).toContain("badge-armed");
    await page.locator("#touch-tab-preview").click();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
    await expect(page.locator("#touch-tab-terminal")).not.toHaveAttribute("data-badge", "");

    await gate.open();
    await expect(page.locator("#touch-tab-terminal")).toHaveAttribute("data-badge", "");
    // Said in the name, in the colour the desktop sidebar gives a terminal running out of view.
    await expect(page.getByRole("tab", { name: "Terminal, new output", exact: true })).toBeVisible();
    const success = await page.evaluate(() => { const probe = document.createElement("i"); probe.style.color = "var(--success)"; document.body.append(probe); const colour = getComputedStyle(probe).color; probe.remove(); return colour; });
    await expect(page.locator("#touch-tab-terminal .touch-tab-badge")).toHaveCSS("background-color", success);

    // Activating the tab clears the dot.
    await page.locator("#touch-tab-terminal").click();
    await expect(page.locator("#touch-tab-terminal")).not.toHaveAttribute("data-badge", "");
    await expect(page.getByRole("tab", { name: "Terminal", exact: true })).toBeVisible();
    await expect.poll(() => host.locator(".xterm").textContent()).toContain("badge-ping");
  });

  test("keybar shows the grown key set and the sticky Ctrl latch arms and cancels", async ({ page }) => {
    await page.locator("#touch-tab-terminal").click();
    await expect(page.locator(".terminal-pane-host .xterm").first()).toBeVisible({ timeout: 5000 });

    const keybar = page.locator("#terminal-keybar");
    await expect(keybar).toBeVisible();
    for (const label of [
      "Page up",
      "Page down",
      "Home",
      "End",
      "Paste from clipboard",
      "Select terminal text",
    ]) {
      await expect(keybar.getByRole("button", { name: label })).toBeVisible();
    }

    const ctrl = keybar.getByRole("button", { name: "Control modifier" });
    await expect(ctrl).toHaveAttribute("aria-pressed", "false");
    await ctrl.dispatchEvent("pointerdown");
    await expect(ctrl).toHaveAttribute("aria-pressed", "true");
    await ctrl.dispatchEvent("pointerdown");
    await expect(ctrl).toHaveAttribute("aria-pressed", "false");
  });

  test("Select opens a document-level transcript with native text selection and Done restores terminal", async ({ page }) => {
    await page.locator("#touch-tab-terminal").click();
    const host = await waitForTerminalReady(page);
    const terminal = host.locator(".xterm");
    // The later marker is released only after the transcript snapshot has
    // been read, so it is output that arrives while the sheet is open.
    const gate = await terminalGate();
    await page.evaluate(() => {
      document.querySelector<HTMLTextAreaElement>(".terminal-pane-host .xterm-helper-textarea")?.focus();
    });
    await page.keyboard.type(`seq 1 80; printf '%0500d\\n' 0; printf 'snapshot-%s-ready\\n' sheet; ${gate.shellWait}; printf 'sheet-%s-marker\\n' later`);
    await page.keyboard.press("Enter");
    await expect.poll(() => host.locator(".xterm").textContent()).toContain("snapshot-sheet-ready");

    await page.getByRole("button", { name: "Select terminal text" }).click();
    const transcript = page.locator("body > .terminal-transcript");
    const text = transcript.locator(".terminal-transcript-text");
    await expect(transcript).toBeVisible();
    await expect(page.locator("body")).toHaveClass(/terminal-transcript-open/);
    await expect(page.locator(".app-shell")).toHaveCSS("visibility", "hidden");
    await expect(page.locator(".app-shell")).toHaveAttribute("inert", "");
    await expect(terminal).toHaveAttribute("inert", "");
    await expect(transcript.locator(".terminal-transcript-header")).toContainText("Long-press text to select and copy");
    const transcriptNav = transcript.locator(".terminal-transcript-nav");
    const done = transcript.getByRole("button", { name: "Done selecting terminal text and return to Terminal" });
    await expect(transcriptNav).toHaveCSS("position", "fixed");
    await expect(done).toBeVisible();
    const snapshot = await text.textContent();
    expect(snapshot).toContain("snapshot-sheet-ready");
    expect(snapshot).not.toContain("sheet-later-marker");
    await gate.open();
    await expect.poll(() => host.locator(".xterm").textContent()).toContain("sheet-later-marker");
    expect(await text.textContent()).toBe(snapshot);
    await expect.poll(() => page.evaluate(() => (
      Math.abs(document.documentElement.scrollHeight - window.innerHeight - window.scrollY) <= 2
    ))).toBe(true);

    const selected = await transcript.locator(".terminal-transcript-line", { hasText: "snapshot-sheet-ready" }).evaluate(element => {
      const marker = "snapshot-sheet-ready";
      const start = element.textContent!.indexOf(marker);
      const range = document.createRange();
      range.setStart(element.firstChild!, start);
      range.setEnd(element.firstChild!, start + marker.length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      return {
        text: selection.toString(),
        bodyLevel: element.closest(".terminal-transcript")?.parentElement === document.body,
      };
    });
    expect(selected).toEqual({ text: "snapshot-sheet-ready", bodyLevel: true });

    await page.keyboard.press("Escape");
    await expect(transcript).toHaveCount(0);
    await expect(page.locator("#touch-tab-terminal")).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("body")).not.toHaveClass(/terminal-transcript-open/);
    await expect(terminal).not.toHaveAttribute("inert", "");

    await page.getByRole("button", { name: "Select terminal text" }).click();
    await expect(transcript).toBeVisible();
    await done.click();
    await expect(transcript).toHaveCount(0);
    await expect(page.locator("body")).not.toHaveClass(/terminal-transcript-open/);
    await expect(terminal).not.toHaveAttribute("inert", "");
    await expect(page.getByRole("button", { name: "Select terminal text" })).toHaveAttribute("aria-pressed", "false");
  });

  test("keybar Paste sends multiline clipboard text exactly once through bracketed paste", async ({ page }) => {
    await page.locator("#touch-tab-terminal").click();
    const host = await waitForTerminalReady(page);
    await page.evaluate(() => {
      document.querySelector<HTMLTextAreaElement>(".terminal-pane-host .xterm-helper-textarea")?.focus();
    });

    // Explicitly enable the terminal mode so this assertion does not depend
    // on which interactive shell the E2E host happens to use.
    // The marker is assembled by printf so the wait below sees the command's
    // output, not the echo of the command line itself.
    await page.keyboard.type("printf '\\033[?2004h'; printf 'bracket-mode-%s\\n' ready");
    await page.keyboard.press("Enter");
    await expect(host).toContainText("bracket-mode-ready", { timeout: 5000 });

    const markerName = ".keybar-paste-marker";
    const markerPath = workspacePath(markerName);
    const clipboardText =
      `printf 'first\\n' >> ${markerName}\n` +
      `printf 'second\\n' >> ${markerName}`;
    await page.evaluate(text => navigator.clipboard.writeText(text), clipboardText);

    await page.getByRole("button", { name: "Paste from clipboard" }).click();
    // Bracketed paste holds embedded newlines in the editor until the user
    // submits. A raw socket write would have run the first line before the
    // shell echoed the second, so once the second line shows, the marker
    // must still be absent.
    await expect(host).toContainText("'second");
    expect(await fs.readFile(markerPath, "utf8").catch(() => null)).toBeNull();

    await page.keyboard.press("Enter");
    await expect.poll(
      () => fs.readFile(markerPath, "utf8").catch(() => null),
      { timeout: 5000 },
    ).toBe("first\nsecond\n");
  });

  test("font stepper applies live and persists a per-device override", async ({ page }) => {
    await page.locator("#touch-tab-terminal").click();
    await expect(page.locator(".terminal-pane-host .xterm").first()).toBeVisible({ timeout: 5000 });

    const increase = page.locator("#terminal-font-increase");
    await expect(increase).toBeVisible();
    await increase.click();
    await increase.click();
    await expect
      .poll(() => readStoredValue(page, "uatu:terminal-font-size"))
      .toBe("15");
    // Live application: xterm's helper measures with the new size; assert
    // via the pane still being attached and rendering (a failed refit would
    // throw and detach).
    await expect(page.locator(".terminal-pane-host .xterm").first()).toBeVisible();
  });
});

test.describe("touch preview chrome", () => {
  test.beforeEach(async ({ page, request }) => {
    await touchBeforeEach(page, request);
  });

  test("the header stacks: the views' menu beside the title, the actions below the details, no horizontal overflow", async ({ page }) => {
    const [title, details, button, actions] = await Promise.all(["#preview-title", ".preview-details", "#view-menu-button", "#preview-action-bar"].map(async selector => (await page.locator(selector).boundingBox())!));
    expect(button!.y + button!.height / 2).toBeCloseTo(title!.y + title!.height / 2, 0);
    expect(actions!.y).toBeGreaterThan(details!.y + details!.height - 1);

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);
  });

  test("at phone width the preview drops its card and pins an opaque header", async ({ page }) => {
    const card = (locator: import("@playwright/test").Locator) => locator.evaluate(element => {
      const style = getComputedStyle(element);
      return { border: style.borderTopWidth, radius: style.borderTopLeftRadius, padding: style.paddingLeft, background: style.backgroundColor };
    });
    const preview = page.locator("#preview");
    expect(await card(preview)).toEqual({ border: "0px", radius: "0px", padding: "0px", background: "rgba(0, 0, 0, 0)" });
    // The content spans the preview shell's width but for its 12px gutters.
    const shell = (await page.locator(".preview-shell").boundingBox())!;
    const content = (await preview.boundingBox())!;
    expect(content.width).toBeGreaterThanOrEqual(shell.width - 2 * 12 - 1);
    // The header stays pinned, over an opaque backdrop that nothing scrolling
    // under it shows through.
    const header = await page.locator(".preview-header").evaluate(element => ({
      position: getComputedStyle(element).position,
      backdrop: getComputedStyle(element, "::before").backgroundColor,
    }));
    expect(header.position).toBe("sticky");
    expect(header.backdrop).toMatch(/^rgb\(/);

    // Wider than a phone, the same touch device gets the card back.
    await page.setViewportSize({ width: 1024, height: 768 });
    await expect.poll(async () => (await card(preview)).border).toBe("1px");
  });

  test("text-size steps reach a diff", async ({ page, request }) => {
    await request.post("/__e2e/reset", { data: { git: true, dirty: { "links-demo.md": "# Changed\n\nText.\n" } } });
    await page.goto("/links-demo.md");
    await chooseView(page, "diff");
    const line = page.locator("[data-line]").first();
    const size = () => line.evaluate(element => Number.parseFloat(getComputedStyle(element).fontSize));
    await expect(line).toBeVisible();
    const initial = await size();
    const rowHeight = (await line.boundingBox())!.height;
    await page.locator("#preview-text-size").tap();
    await page.locator("#preview-text-decrease").tap();
    await expect.poll(size).toBeLessThan(initial);
    expect((await line.boundingBox())!.height).toBeLessThan(rowHeight);
  });

  test("text-size steps reflow the document, persist, and stop at the bounds", async ({ page }) => {
    const increase = page.locator("#preview-text-increase");
    const decrease = page.locator("#preview-text-decrease");
    const open = page.locator("#preview-text-size");
    await expect(increase).toBeHidden();
    await open.click();
    await expect(open).toHaveAttribute("aria-expanded", "true");
    await expect(increase).toBeVisible();

    const sizeOf = () =>
      page.locator("#preview").evaluate(el => Number.parseFloat(getComputedStyle(el).fontSize));
    const initial = await sizeOf();
    expect(initial).toBeCloseTo(16, 0);

    await increase.click();
    await increase.click();
    expect(await sizeOf()).toBeGreaterThan(initial + 2);

    await page.reload();
    await waitForPreviewToSettle(page);
    expect(await sizeOf()).toBeGreaterThan(initial + 2);

    // Split layouts nest their own .markdown-body panes that re-pin 16px —
    // the scale must reach them too.
    await chooseLayout(page, "split-v");
    const paneSize = await page
      .locator(".preview-pane-rendered")
      .evaluate(el => Number.parseFloat(getComputedStyle(el).fontSize));
    expect(paneSize).toBeGreaterThan(initial + 2);
    await chooseLayout(page, "single");

    // Ride to the ceiling: the control disables at the bound.
    await expect(increase).toBeHidden();
    await open.click();
    for (let i = 0; i < 6; i += 1) {
      if (await increase.isDisabled()) break;
      await increase.click();
    }
    await expect(increase).toBeDisabled();
    await expect(decrease).toBeEnabled();
  });

  test("every preview control takes a tap 21px above and below its centre, in two rows", async ({ page }) => {
    const missed = () => page.evaluate(() => {
      const controls = document.querySelectorAll<HTMLElement>(".view-menu-slot button, .preview-toolbar button, .view-options button");
      const shown = [...controls].filter(control => control.getClientRects().length > 0);
      const misses: string[] = [];
      for (const control of shown) {
        const box = control.getBoundingClientRect();
        const x = box.left + box.width / 2;
        const y = box.top + box.height / 2;
        for (const [dx, dy] of [[0, 0], [0, -21], [0, 21], [-21, 0], [21, 0]] as const) {
          const hit = document.elementFromPoint(x + dx, y + dy);
          if (!hit || !control.contains(hit)) misses.push(`${control.id || control.dataset.layoutValue} at ${dx},${dy}`);
        }
      }
      return { shown: shown.length, misses };
    });
    const result = await missed();
    expect(result.shown).toBeGreaterThan(4);
    expect(result.misses).toEqual([]);
    // The views' button is on the title's line, and the document's actions share the next.
    const middle = async (selector: string) => { const box = (await page.locator(selector).boundingBox())!; return box.y + box.height / 2; };
    expect(await middle("#view-menu-button")).toBeCloseTo(await middle("#preview-title"), 0);
    expect(await middle("#copy-source-action")).toBeCloseTo(await middle("#preview-text-size"), 0);
  });

  test("a reload whose retries all fail keeps the document and offers a 44px Retry", async ({ page }) => {
    // The retry schedule runs on a fake clock. Every reload of README.md
    // fails until the server recovers; the Preview tab keeps the document.
    await page.clock.install();
    await page.reload();
    await waitForPreviewToSettle(page);
    await expect(page.locator("#preview-path")).toHaveText("README.md");
    let reloading = false;
    let recovered = false;
    let reloads = 0;
    await page.route("**/api/document?*", async route => {
      const id = new URL(route.request().url()).searchParams.get("id") ?? "";
      if (!reloading || !id.endsWith("/README.md")) return route.continue();
      reloads += 1;
      if (recovered) return route.continue();
      return route.fulfill({ status: 500, json: { error: "document render failed" } });
    });
    reloading = true;
    await fs.writeFile(workspacePath("README.md"), "# Uatu\n\nReload landed marker.\n", "utf8");
    await expect.poll(async () => {
      await page.clock.runFor(10_000);
      return reloads;
    }, { timeout: 20_000 }).toBe(5);

    await expect(page.locator("#preview")).toContainText("This is a sample README for the live watch fixture.");
    const retry = page.locator("#preview-reload-notice").getByRole("button", { name: "Retry loading this file" });
    await expect(retry).toBeVisible();
    // A finger anywhere in the 44px box centred on the button lands on it.
    const box = (await retry.boundingBox())!;
    const [cx, cy] = [box.x + box.width / 2, box.y + box.height / 2];
    for (const [dx, dy] of [[0, -21], [0, 21], [-21, 0], [21, 0]] as const) {
      const hit = await page.evaluate(([x, y]) => {
        const target = document.elementFromPoint(x, y);
        return target?.closest(".preview-reload-retry") !== null && target !== null;
      }, [cx + dx, cy + dy]);
      expect(hit, `tap at (${dx}, ${dy}) from the centre reaches Retry`).toBe(true);
    }

    recovered = true;
    await retry.tap();
    await expect(page.locator("#preview")).toContainText("Reload landed marker.");
    await expect(page.locator("#preview-reload-notice")).toBeHidden();
  });
});

test.describe("touch phone in landscape", () => {
  // 844×390: a touch screen 500px tall or less.
  test.use({ viewport: { width: 844, height: 390 } });

  test.beforeEach(async ({ page, request }) => {
    await touchBeforeEach(page, request);
  });

  test("the tab bar is a 40px row, its labels beside the icons, whose tabs reach 4px above it", async ({ page }) => {
    const bar = (await page.locator("#touch-tab-bar").boundingBox())!;
    expect(bar.height).toBeCloseTo(40, 0);
    expect(bar.y + bar.height).toBeCloseTo(390, 0);
    // The label is beside its icon and inside its tab where the bar is wide
    // enough, and otherwise the tab's name alone.
    for (const width of [844, 600, 568]) {
      await page.setViewportSize({ width, height: 390 });
      for (const name of ["Files", "Preview", "Chat", "Terminal"]) {
        const tab = page.getByRole("tab", { name, exact: true });
        await expect(tab).toBeVisible();
        const [cell, icon, label] = [(await tab.boundingBox())!, (await tab.locator("svg").boundingBox())!, (await tab.locator(".touch-tab-label").boundingBox())!];
        expect(cell.height).toBeLessThanOrEqual(40);
        if (width < 600) { expect(label.width).toBeLessThanOrEqual(1); continue; }
        expect(label.x).toBeGreaterThanOrEqual(icon.x + icon.width);
        expect(label.x + label.width).toBeLessThanOrEqual(cell.x + cell.width);
      }
    }
    await page.setViewportSize({ width: 844, height: 390 });
    // Each tab's tap box grows up over the bar's 1px hairline and 4px past
    // it (a ::before): a hit 4px above the bar is the tab, one pixel higher is
    // not, and the box is 44px tall.
    const files = page.locator("#touch-tab-files");
    const box = (await files.boundingBox())!;
    const x = box.x + box.width / 2;
    const hitsTab = (y: number) => page.evaluate(([px, py]) => document.elementFromPoint(px!, py!)?.closest("#touch-tab-files") !== null, [x, y]);
    expect(await hitsTab(bar.y - 4)).toBe(true);
    expect(await hitsTab(bar.y - 5)).toBe(false);
    expect(box.y + box.height - (bar.y - 4)).toBeGreaterThanOrEqual(44);
    // A real tap there switches the tab.
    await page.touchscreen.tap(x, bar.y - 4);
    await expect(files).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "files");
    const preview = (await page.locator("#touch-tab-preview").boundingBox())!;
    await page.touchscreen.tap(preview.x + preview.width / 2, bar.y - 4);
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
  });

  test("the panes' headers share one row, the open pane's too, above its content", async ({ page }) => {
    await page.locator("#touch-tab-files").tap();
    await page.getByRole("button", { name: "Search in files", exact: true }).tap();
    await page.locator('[data-pane-toggle="files"]').tap();
    const header = async (id: string) => (await page.locator(`[data-pane-id="${id}"] > .pane-header`).boundingBox())!;
    const body = async (id: string) => (await page.locator(`[data-pane-id="${id}"] > .pane-body`).boundingBox())!;
    const [overview, search, files, stack] = [await header("change-overview"), await header("search"), await header("files"), (await page.locator(".pane-stack").boundingBox())!];
    expect(search.y).toBeCloseTo(overview.y, 0);
    expect(files.y).toBeCloseTo(overview.y, 0);
    expect(search.x).toBeGreaterThanOrEqual(overview.x + overview.width - 1);
    const content = await body("files");
    expect(content.y).toBeCloseTo(overview.y + overview.height, 0);
    expect(content.width).toBeCloseTo(stack.width, 0);
    // Each header is still a finger tall, whole, and opens its pane.
    for (const id of ["change-overview", "search", "files"]) {
      expect((await header(id)).height).toBeGreaterThanOrEqual(43);
      expect(await page.locator(`[data-pane-toggle="${id}"]`).evaluate(title => title.scrollWidth <= title.clientWidth)).toBe(true);
    }
    await page.locator('[data-pane-toggle="change-overview"]').tap();
    await expect(page.locator('[data-pane-toggle="change-overview"]')).toHaveAttribute("aria-expanded", "true");
    expect((await header("change-overview")).y).toBeCloseTo((await header("search")).y, 0);
    expect((await body("change-overview")).y).toBeCloseTo(content.y, 0);
  });

  test("the Files tab's brand is one slim row without the build badge", async ({ page }) => {
    await page.locator("#touch-tab-files").click();
    await expect(treeRow(page, "README.md")).toBeVisible();
    // One row at most 48px: a 28px logo, the name and the status side by side.
    const header = (await page.locator(".sidebar-top").boundingBox())!;
    expect(header.height).toBeLessThanOrEqual(48);
    const logo = (await page.locator(".brand-logo").boundingBox())!;
    expect(logo.width).toBeCloseTo(28, 0);
    expect(logo.height).toBeCloseTo(28, 0);
    const name = (await page.locator(".brand-wordmark").boundingBox())!;
    const status = (await page.locator("#connection-state").boundingBox())!;
    expect(status.x).toBeGreaterThanOrEqual(name.x + name.width);
    expect(Math.abs((status.y + status.height / 2) - (name.y + name.height / 2))).toBeLessThanOrEqual(4);
    // The build identifier is there, but not shown on a short screen.
    await expect(page.locator("#build-badge")).not.toBeEmpty();
    await expect(page.locator("#build-badge")).toBeHidden();
    // Files' content keeps the rest of the tab: it starts under the
    // brand and the one row of pane headers, and reaches the tab bar.
    const overview = (await page.locator('[data-pane-id="change-overview"]').boundingBox())!;
    const files = (await page.locator('[data-pane-id="files"] > .pane-body').boundingBox())!;
    const bar = (await page.locator("#touch-tab-bar").boundingBox())!;
    expect(overview.height).toBeLessThanOrEqual(48);
    expect(files.y).toBeLessThanOrEqual(header.y + header.height + overview.height + 8);
    expect(files.y + files.height).toBeGreaterThanOrEqual(bar.y - 2);
  });
});

test.describe("touch small phone in landscape", () => {
  // 568×320: the shortest landscape phone, where every header counts.
  test.use({ viewport: { width: 568, height: 320 } });

  test.beforeEach(async ({ page, request }) => {
    await touchBeforeEach(page, request);
  });

  test("with all five panes on, the expanded Files pane keeps room for its rows, above a media dock too", async ({ page }) => {
    await page.locator("#touch-tab-files").click();
    for (const name of ["Search", "Git Log", "Usage"]) {
      await page.locator("#panels-toggle").tap();
      await page.locator(`#panels-menu label:has-text("${name}") input`).check();
      await page.locator("#panels-toggle").tap();
    }
    await expect(page.locator(".sidebar-pane:not([hidden])")).toHaveCount(5);
    const filesTitle = page.locator('[data-pane-toggle="files"]');
    await filesTitle.tap();
    await expect(filesTitle).toHaveAttribute("aria-expanded", "true");
    const body = page.locator('[data-pane-id="files"] > .pane-body');
    const row = treeRow(page, "README.md");
    const reachable = async (bottom: number) => {
      await row.scrollIntoViewIfNeeded();
      await expect(row).toBeInViewport();
      expect(await centreMiss(row)).toBeNull();
      expect((await row.boundingBox())!.y + (await row.boundingBox())!.height).toBeLessThanOrEqual(bottom + 0.5);
      expect((await body.boundingBox())!.height).toBeGreaterThanOrEqual(88);
    };
    await reachable((await page.locator("#touch-tab-bar").boundingBox())!.y);
    // A media dock reserves its measured height above the tab bar
    // (media/dock.ts); the Files tab ends above it, and the rows stay reachable.
    await page.evaluate(() => {
      const root = document.documentElement;
      root.setAttribute("data-media-player", "");
      root.style.setProperty("--media-bottom-inset", "104px");
    });
    await reachable(320 - 104);
  });
});

test.describe("touch mermaid viewer", () => {
  test.beforeEach(async ({ page, request }) => {
    await standardBeforeEach(page, request);
  });

  // Open `diagram.md` and its rendered diagram in the fullscreen viewer.
  async function openViewer(page: import("@playwright/test").Page): Promise<void> {
    await page.locator("#touch-tab-files").click();
    await treeRow(page, "diagram.md").click();
    await page.locator("#touch-tab-preview").click();
    await tapDiagramOpen(page);
  }

  test("the close control sits inside the visible viewport and closes by touch", async ({ page }) => {
    // #187: the dialog was sized in `100vh`, which on iOS is the viewport with
    // browser chrome retracted — the toolbar, and with it the only close
    // control, sat below the visible fold behind the URL bar.
    await openViewer(page);

    const layout = await viewerControlsGeometry(page);
    expect(layout).not.toBeNull();
    const close = layout!.controls.find(control => control.close);
    expect(close).toBeDefined();
    const geometry = { ...layout!, rect: close! };

    // Fully within the visible viewport on both axes.
    expect(geometry!.rect.top).toBeGreaterThanOrEqual(0);
    expect(geometry!.rect.bottom).toBeLessThanOrEqual(geometry!.visualHeight);
    expect(geometry!.rect.left).toBeGreaterThanOrEqual(0);
    expect(geometry!.rect.right).toBeLessThanOrEqual(geometry!.visualWidth);
    // The dialog itself is sized to the visible viewport, not beyond it.
    expect(geometry!.dialogHeight).toBeLessThanOrEqual(geometry!.visualHeight + 1);
    // 44px minimum touch target under a coarse pointer.
    expect(geometry!.rect.height).toBeGreaterThanOrEqual(44);
    expect(geometry!.rect.width).toBeGreaterThanOrEqual(44);

    await page.locator(".media-viewer-close").tap();
    await expect(page.locator("dialog.media-viewer")).not.toHaveAttribute("open", "");
  });

  test("two-finger pinch zooms the diagram", async ({ page }) => {
    await openViewer(page);
    const before = await readStageScale(page);
    expect(Number.isFinite(before)).toBe(true);

    // Two fingers land 60px apart and spread to 240px: a 4x separation ratio.
    await touchPointer(page, "pointerdown", 1, 165, 400);
    await touchPointer(page, "pointerdown", 2, 225, 400);
    await touchPointer(page, "pointermove", 1, 75, 400);
    await touchPointer(page, "pointermove", 2, 315, 400);

    const zoomed = await readStageScale(page);
    expect(zoomed).toBeGreaterThan(before * 2);

    // Pinching back in shrinks it again — the gesture is measured against the
    // separation the fingers started at, not accumulated per move.
    await touchPointer(page, "pointermove", 1, 180, 400);
    await touchPointer(page, "pointermove", 2, 210, 400);
    expect(await readStageScale(page)).toBeLessThan(zoomed);

    await touchPointer(page, "pointerup", 1, 180, 400);
    await touchPointer(page, "pointerup", 2, 210, 400);
  });

  test("a second finger landing and lifting does not displace the diagram", async ({ page }) => {
    // The bug the pointer Map replaced: unconditional pointerdown bookkeeping
    // overwrote the pan origin, so a finger arriving mid-pan (or leaving
    // mid-pinch) jumped the diagram by the distance between the fingers.
    await openViewer(page);

    await touchPointer(page, "pointerdown", 1, 200, 400);
    await touchPointer(page, "pointermove", 1, 230, 430);
    const afterPan = (await readStageTransform(page))!;

    // Second finger lands — no movement of either finger, so nothing should move.
    await touchPointer(page, "pointerdown", 2, 300, 500);
    expect(transformsClose(await readStageTransform(page), afterPan)).toBe(true);

    // …and lifts again. Still nothing should move.
    await touchPointer(page, "pointerup", 2, 300, 500);
    expect(transformsClose(await readStageTransform(page), afterPan)).toBe(true);

    // The surviving finger resumes panning from where it is, not from where
    // the pan originally started.
    await touchPointer(page, "pointermove", 1, 240, 440);
    const resumed = (await readStageTransform(page))!;
    expectStageTransformDiffers(resumed, afterPan);

    // Exactly the 10px the finger moved — no jump folded in.
    expect(Math.abs(resumed.tx - afterPan.tx - 10)).toBeLessThan(1.5);
    expect(Math.abs(resumed.ty - afterPan.ty - 10)).toBeLessThan(1.5);

    await touchPointer(page, "pointerup", 1, 240, 440);
  });


  // The two taps of a genuine double-tap, at one point, in one round-trip.
  function doubleTap(
    page: import("@playwright/test").Page,
    idA: number,
    idB: number,
    x: number,
    y: number,
  ): Promise<void> {
    return touchSequence(page, [
      ["pointerdown", idA, x, y],
      ["pointerup", idA, x, y],
      ["pointerdown", idB, x, y],
      ["pointerup", idB, x, y],
    ]);
  }

  test("double-tap fits the diagram to the screen", async ({ page }) => {
    await openViewer(page);
    const fitted = (await readStageTransform(page))!;

    // Move it away from the fitted position.
    await touchPointer(page, "pointerdown", 1, 200, 400);
    await touchPointer(page, "pointermove", 1, 260, 460);
    await touchPointer(page, "pointerup", 1, 260, 460);
    expectStageTransformDiffers(await readStageTransform(page), fitted);

    // Two quick taps in the same place: back to fit.
    await doubleTap(page, 2, 3, 200, 400);
    await expectStageTransform(page, fitted);
  });

  test("a drag that returns near its start is not a tap", async ({ page }) => {
    // Tap eligibility is decided by the FURTHEST the pointer travelled, not by
    // where it happened to be released. Classifying on the release point alone
    // makes two out-and-back pans read as a double-tap, snapping the diagram
    // back to fit and discarding the position the user panned to.
    await openViewer(page);
    const fitted = (await readStageTransform(page))!;

    // Move away from the fitted view so a spurious fit is detectable.
    await touchPointer(page, "pointerdown", 40, 195, 400);
    await touchPointer(page, "pointermove", 40, 255, 460);
    await touchPointer(page, "pointerup", 40, 255, 460);
    const moved = await readStageTransform(page);
    expectStageTransformDiffers(moved, fitted);

    // Two drags that each wander far out and return to within the tap slop of
    // where they began.
    for (const id of [41, 42]) {
      await touchPointer(page, "pointerdown", id, 195, 400);
      await touchPointer(page, "pointermove", id, 340, 400);
      await touchPointer(page, "pointermove", id, 195, 400);
      await touchPointer(page, "pointerup", id, 197, 401);
    }

    // Neither counted as a tap, so no fit fired — the diagram is wherever the
    // pans left it, not back at the fitted transform.
    expectStageTransformDiffers(await readStageTransform(page), fitted);
  });

  test("a gesture between two taps breaks the double-tap sequence", async ({ page }) => {
    // A non-tap does not merely fail to extend a tap sequence — it ends one.
    // Otherwise tap, pan, tap reads as a double-tap and snaps the diagram back
    // to fit, throwing away the position the pan was used to reach.
    await openViewer(page);
    const fitted = (await readStageTransform(page))!;

    await touchPointer(page, "pointerdown", 50, 195, 400);
    await touchPointer(page, "pointermove", 50, 255, 460);
    await touchPointer(page, "pointerup", 50, 255, 460);
    expectStageTransformDiffers(await readStageTransform(page), fitted);

    // Each interleaved sequence goes in ONE round-trip, so the taps really are
    // inside the double-tap window and the assertion is about the intervening
    // gesture rather than about how fast the harness can dispatch.
    //
    // Tap, then a pan past the movement limit, then a tap back where the first
    // one landed. The pan is kept short so that point is still on the
    // diagram: a tap on the empty backdrop closes the viewer.
    await touchSequence(page, [
      ["pointerdown", 51, 195, 300],
      ["pointerup", 51, 195, 300],
      ["pointerdown", 52, 195, 300],
      ["pointermove", 52, 195, 340],
      ["pointerup", 52, 195, 340],
      ["pointerdown", 53, 195, 300],
      ["pointerup", 53, 195, 300],
    ]);
    expectStageTransformDiffers(await readStageTransform(page), fitted);

    // Same for a pinch between the two taps.
    await touchSequence(page, [
      ["pointerdown", 54, 195, 300],
      ["pointerup", 54, 195, 300],
      ["pointerdown", 55, 165, 300],
      ["pointerdown", 56, 225, 300],
      ["pointermove", 55, 155, 300],
      ["pointermove", 56, 235, 300],
      ["pointerup", 55, 155, 300],
      ["pointerup", 56, 235, 300],
      ["pointerdown", 57, 195, 300],
      ["pointerup", 57, 195, 300],
    ]);
    expectStageTransformDiffers(await readStageTransform(page), fitted);

    // …and a genuine double-tap still fits, so the guard has not disabled it.
    await doubleTap(page, 58, 59, 195, 300);
    await expectStageTransform(page, fitted);
  });

  test("panning cannot move the diagram entirely off-screen", async ({ page }) => {
    await openViewer(page);

    // Fling far past the edge in one direction, repeatedly.
    for (let pass = 0; pass < 4; pass += 1) {
      await touchPointer(page, "pointerdown", 10 + pass, 200, 400);
      await touchPointer(page, "pointermove", 10 + pass, 2000, 3000);
      await touchPointer(page, "pointerup", 10 + pass, 2000, 3000);
    }

    const overlap = await page.evaluate(() => {
      const stage = document.querySelector<HTMLElement>(".media-viewer-stage");
      const viewport = document.querySelector<HTMLElement>(".media-viewer-viewport");
      if (!stage || !viewport) return null;
      const s = stage.getBoundingClientRect();
      const v = viewport.getBoundingClientRect();
      return {
        x: Math.min(s.right, v.right) - Math.max(s.left, v.left),
        y: Math.min(s.bottom, v.bottom) - Math.max(s.top, v.top),
      };
    });
    expect(overlap).not.toBeNull();
    // Part of the diagram is still on screen on both axes — no recovery
    // control needed, which matters because that control used to be the
    // unreachable one.
    expect(overlap!.x).toBeGreaterThan(0);
    expect(overlap!.y).toBeGreaterThan(0);

    // …and the same in the opposite direction.
    for (let pass = 0; pass < 4; pass += 1) {
      await touchPointer(page, "pointerdown", 20 + pass, 200, 400);
      await touchPointer(page, "pointermove", 20 + pass, -2000, -3000);
      await touchPointer(page, "pointerup", 20 + pass, -2000, -3000);
    }
    const reverse = await page.evaluate(() => {
      const stage = document.querySelector<HTMLElement>(".media-viewer-stage");
      const viewport = document.querySelector<HTMLElement>(".media-viewer-viewport");
      if (!stage || !viewport) return null;
      const s = stage.getBoundingClientRect();
      const v = viewport.getBoundingClientRect();
      return {
        x: Math.min(s.right, v.right) - Math.max(s.left, v.left),
        y: Math.min(s.bottom, v.bottom) - Math.max(s.top, v.top),
      };
    });
    expect(reverse!.x).toBeGreaterThan(0);
    expect(reverse!.y).toBeGreaterThan(0);
  });

  test("a downward pan never dismisses the viewer", async ({ page }) => {
    // Dismissal is exactly the close button and Escape. The whole surface is
    // a one-finger pan target, so a downward drag already means "move the
    // diagram up" — no swipe-to-dismiss is layered on top of it.
    await openViewer(page);
    const dialog = page.locator("dialog.media-viewer");

    for (const speed of [40, 400]) {
      await touchPointer(page, "pointerdown", 30 + speed, 195, 200);
      await touchPointer(page, "pointermove", 30 + speed, 195, 200 + speed);
      await touchPointer(page, "pointermove", 30 + speed, 195, 200 + speed * 2);
      await touchPointer(page, "pointerup", 30 + speed, 195, 200 + speed * 2);
      await expect(dialog).toHaveAttribute("open", "");
    }
  });
});
