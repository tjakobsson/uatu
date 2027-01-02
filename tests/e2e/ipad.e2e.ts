// iPad-viewport coverage (touch-tab-navigation change): coarse pointer AND
// wide (1024×768) — the combination mobile-experience used to exclude from
// phone-class. Touch mode now extends here by default, with the tab bar's
// Desktop escape flipping the device to the full desktop rendering and the
// desktop chrome's touch-mode return flipping back, both persisted per
// device. A fine-pointer guard describe pins that desktop browsers never
// see any of this chrome, and a narrow fine-pointer window over a preview is
// offered touch layout.

import { expect, standardBeforeEach, test } from "./fixtures";
import { openTreeFile, treeRow } from "./tree-helpers";
import { expectStageTransform, readStageScale, readStageTransform } from "./transform-helpers";
import { afterAnimationFrames } from "./sync-helpers";
import { diffNumberColumn } from "./diff-helpers";
import { centreMiss } from "./touch-target-helpers";
import { waitForTerminalReady } from "./terminal-helpers";
import { tapDiagramOpen, touchPointer, touchSequence, viewerControlsGeometry } from "./media-viewer-helpers";
import { chooseView } from "./view-helpers";

function readStoredValue(page: import("@playwright/test").Page, suffix: string): Promise<string | null> {
  return page.evaluate(s => {
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index)!;
      if (key.endsWith(s)) return window.localStorage.getItem(key);
    }
    return null;
  }, suffix);
}

async function bootClean(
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
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
}

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

test.describe("iPad touch mode", () => {
  // iPad landscape-ish: coarse pointer via hasTouch + isMobile, but WIDE —
  // above the 900px stacking breakpoint.
  test.use({ viewport: { width: 1024, height: 768 }, hasTouch: true, isMobile: true });

  test.beforeEach(async ({ page, request }) => {
    await bootClean(page, request);
  });

  test("defaults to touch mode with the tab bar and the mode toggle in the Files tab", async ({ page }) => {
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
    await expect(page.locator("#touch-tab-bar")).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
    // The bar carries only the four surface tabs; the mode switch lives
    // in the sidebar header, i.e. the Files tab's surface.
    await expect(page.locator("#touch-tab-bar [role=tab]")).toHaveCount(4);
    // Beside them an iPad has the split control (split-view.e2e.ts). The
    // workspace switcher's button is offered only in a Hub; this harness is
    // not one.
    await expect(page.locator("#touch-tab-bar button:visible")).toHaveCount(5);
    await expect(page.locator("#split-toggle")).toBeVisible();
    await expect(page.locator("#switcher-button")).toBeHidden();
    // The Preview tab shows Preview alone, on iPad as on phones.
    await expect(page.locator("html")).toHaveAttribute("data-split", "off");
    await expect(page.locator(".sidebar")).toBeHidden();
    await expect(page.locator(".preview-shell")).toBeVisible();
    await page.locator("#touch-tab-files").click();
    await expect(page.locator("#ui-mode-toggle")).toBeVisible();
  });

  test("the mode toggle round-trips to the full desktop rendering, persisted", async ({ page }) => {
    await page.locator("#touch-tab-files").click();
    await page.locator("#ui-mode-toggle").click();

    // The full desktop layout: mode stamped, bar gone, sidebar + preview
    // side by side, the same toggle still present in the chrome.
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    await expect(page.locator("#touch-tab-bar")).toBeHidden();
    await expect(page.locator(".sidebar")).toBeVisible();
    await expect(page.locator(".preview-shell")).toBeVisible();
    await expect(page.locator("#ui-mode-toggle")).toBeVisible();
    const sidebarBox = await page.locator(".sidebar").boundingBox();
    const previewBox = await page.locator(".preview-shell").boundingBox();
    expect((sidebarBox?.x ?? 0) + (sidebarBox?.width ?? 0)).toBeLessThanOrEqual(previewBox?.x ?? 0);
    await expect.poll(() => readStoredValue(page, "uatu:ui-mode")).toBe("desktop");

    // The mode survives a reload.
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    await expect(page.locator("#touch-tab-bar")).toBeHidden();

    // And the same control flips back to touch, live.
    await page.locator("#ui-mode-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
    await expect(page.locator("#touch-tab-bar")).toBeVisible();
    await expect.poll(() => readStoredValue(page, "uatu:ui-mode")).toBe("touch");
  });

  test("a diff in touch mode has the compact line-number column at tablet width, and desktop mode restores Pierre's", async ({ page, request }) => {
    await request.post("/__e2e/reset", {
      data: { git: true, dirty: { "feature.md": "# Feature\n\nCommitted branch change.\n\nAdded review-time edit.\n" } },
    });
    await page.goto("/feature.md");
    await expect(page.locator("#preview-path")).toHaveText("feature.md");
    await chooseView(page, "diff");
    await expect(page.locator(".uatu-diff-host")).toBeVisible();

    // Touch mode at 1024px, wider than any phone: still the compact column
    // (a 0.7rem number in a box as wide as its digits, 0.7ch and 0.5ch
    // around it, a 2px change bar).
    const touch = await diffNumberColumn(page);
    expect(touch.fontPx).toBeCloseTo(11.2, 1);
    expect(touch.boxCh).toBeLessThanOrEqual(touch.digits + 0.1);
    expect(touch.padStartCh).toBeCloseTo(0.7, 1);
    expect(touch.padEndCh).toBeCloseTo(0.5, 1);
    expect(touch.barPx).toBe(2);

    // The same width in desktop mode keeps Pierre's own sizes.
    await page.locator("#touch-tab-files").tap();
    await page.locator("#ui-mode-toggle").tap();
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    await expect.poll(async () => (await diffNumberColumn(page)).fontPx).toBe(13);
    const desktop = await diffNumberColumn(page);
    expect(desktop.padStartCh).toBeCloseTo(2, 1);
    expect(desktop.barPx).toBe(4);
    expect(touch.cellPx).toBeLessThan(desktop.cellPx * 0.6);
  });

  test("desktop mode is never a trap: the toggle survives rotation and sidebar collapse", async ({ page }) => {
    await page.locator("#touch-tab-files").click();
    await page.locator("#ui-mode-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    await expect(page.locator("#ui-mode-toggle")).toBeVisible();

    // Rotate to portrait (where the sidebar is a drawer): the toggle MUST stay
    // reachable or the device is stranded in desktop mode. The rail has it,
    // and so has the open drawer.
    await page.setViewportSize({ width: 768, height: 1024 });
    await expect(page.locator("#rail-ui-mode-toggle")).toBeVisible();
    await page.locator("#sidebar-expand").click();
    await expect(page.locator("#ui-mode-toggle")).toBeVisible();

    // Collapsing the sidebar takes the header control with it — the rail
    // carries the same toggle.
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.locator("#sidebar-collapse").click();
    await expect(page.locator("#ui-mode-toggle")).toBeHidden();
    await expect(page.locator("#rail-ui-mode-toggle")).toBeVisible();
    await page.locator("#rail-ui-mode-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
    await expect(page.locator("#touch-tab-bar")).toBeVisible();
  });

  test("in desktop mode on a coarse pointer, dragging a collapsed pane header does not resize it while double-tap still expands it, and narrow desktop header drags resize visibly", async ({ page, request }) => {
    await request.post("/__e2e/reset", { data: { git: true } });
    await page.goto("/");
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    await page.locator("#touch-tab-files").click();
    await page.locator("#ui-mode-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");

    // Show Git Log beneath Files, then collapse it.
    await page.locator("#panels-toggle").click();
    const gitLogToggle = page.locator('#panels-menu input[value="git-log"]');
    if (!(await gitLogToggle.isChecked())) await gitLogToggle.check();
    await page.locator("#panels-toggle").click();
    const gitLog = page.locator('[data-pane-id="git-log"]');
    const files = page.locator('[data-pane-id="files"]');
    await expect(gitLog).toBeVisible();
    await gitLog.locator("[data-pane-collapse]").click();
    await expect(gitLog).toHaveClass(/is-collapsed/);

    const filesBefore = (await files.boundingBox())!.height;
    const header = gitLog.locator(".pane-header");
    const box = (await header.boundingBox())!;
    const cx = Math.round(box.x + box.width / 2);
    const cy = Math.round(box.y + box.height / 2);

    // Real browser touch drag on the collapsed header upward by 120px: it must
    // stay collapsed with no inline flex basis and must not shrink Files.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: cx, y: cy }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: cx, y: cy - 60 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: cx, y: cy - 120 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(gitLog).toHaveClass(/is-collapsed/);
    expect(await gitLog.evaluate(el => (el as HTMLElement).style.flex)).toBe("");
    expect(Math.abs((await files.boundingBox())!.height - filesBefore)).toBeLessThanOrEqual(2);

    // Real browser double-tap on the collapsed header still expands the pane.
    await page.touchscreen.tap(cx, cy);
    await page.touchscreen.tap(cx, cy);
    await expect(gitLog).not.toHaveClass(/is-collapsed/);

    // Portrait tablet (narrow desktop, <= 900px): dragging an expanded pane's
    // header moves the boundary in the drawer too.
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.locator("#sidebar-expand").click();
    await afterAnimationFrames(page);
    const portraitFilesBefore = (await files.boundingBox())!.height;
    const portraitGitLogBefore = (await gitLog.boundingBox())!.height;
    const portraitHeader = (await header.boundingBox())!;
    const px = Math.round(portraitHeader.x + portraitHeader.width / 2);
    const py = Math.round(portraitHeader.y + portraitHeader.height / 2);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: px, y: py }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: px, y: py - 50 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: px, y: py - 100 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(async () => (await gitLog.boundingBox())!.height).toBeGreaterThan(portraitGitLogBefore + 40);
    expect((await files.boundingBox())!.height).toBeLessThan(portraitFilesBefore - 40);
  });

  test("mode flips restore the terminal's stored dock and display", async ({ page, request }) => {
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
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");

    // Touch: the Terminal tab promotes to fullscreen.
    await page.locator("#touch-tab-terminal").click();
    await expect(page.locator("#terminal-panel")).toHaveAttribute("data-display", "fullscreen");
    await expect(page.locator(".terminal-pane-host .xterm").first()).toBeVisible({ timeout: 5000 });

    // Desktop (via the Files tab's mode toggle): the stored mode (normal,
    // bottom dock) comes back — the promotion never overwrote it — with
    // the same pane still attached.
    await page.locator("#touch-tab-files").click();
    await page.locator("#ui-mode-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    await expect(page.locator("#terminal-panel")).toBeVisible();
    await expect(page.locator("#terminal-panel")).toHaveAttribute("data-display", "normal");
    await expect(page.locator("#terminal-panel")).toHaveAttribute("data-dock", "bottom");
    await expect(page.locator(".terminal-pane")).toHaveCount(1);
    await expect(page.locator(".terminal-auth")).toHaveCount(0);

    // Back to touch (lands on the Files tab the toggle lives in); the
    // Terminal tab re-promotes the SAME pane, PTY intact.
    await page.locator("#ui-mode-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
    await page.locator("#touch-tab-terminal").click();
    await expect(page.locator("#terminal-panel")).toHaveAttribute("data-display", "fullscreen");
    await expect(page.locator(".terminal-pane")).toHaveCount(1);
    await expect(page.locator(".terminal-auth")).toHaveCount(0);
  });
});

test.describe("desktop guards", () => {
  // Fine pointer, no touch: an ordinary desktop browser. It must never see
  // the tab bar or either mode control.
  test.use({ viewport: { width: 1280, height: 800 } });

  test("fine-pointer viewports render no touch chrome", async ({ page, request }) => {
    await bootClean(page, request);
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    await expect(page.locator("#touch-tab-bar")).toBeHidden();
    // The mode toggle is coarse-pointer-gated — absent on a fine-pointer
    // desktop even in desktop mode at full width, in both placements.
    await expect(page.locator("#ui-mode-toggle")).toBeHidden();
    await expect(page.locator("#rail-ui-mode-toggle")).toBeHidden();
    await expect(page.locator(".sidebar")).toBeVisible();
    await expect(page.locator(".preview-shell")).toBeVisible();
  });
});

test.describe("touch layout chosen with a mouse", () => {
  test.use({ viewport: { width: 820, height: 1180 } });

  test("the terminal has its keys and size steps and Preview its text size; the keys leave the terminal the focus", async ({ page, request }) => {
    await request.post("/__e2e/reset");
    const { token, enabled } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string; enabled: boolean };
    test.skip(!enabled, "terminal backend unavailable on this platform");
    await page.goto(`/?t=${encodeURIComponent(token)}`);
    const size = page.locator("#preview-text-size");
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    await expect(size).toBeHidden();
    await page.locator("#rail-ui-mode-toggle").click();
    await expect(size).toBeVisible();

    await page.locator("#touch-tab-terminal").click();
    await waitForTerminalReady(page);
    const keys = page.locator("#terminal-keybar");
    await expect(page.locator("#terminal-font-increase")).toBeVisible();
    const input = page.locator(".terminal-pane[data-active] textarea");
    const text = () => page.locator(".terminal-pane[data-active] .xterm-rows").textContent();
    await input.focus();
    await page.keyboard.type("echo mouse-one-key");
    await keys.getByRole("button", { name: "Control C", exact: true }).click();
    await expect.poll(text).toContain("^C");
    await expect(input).toBeFocused();
    await keys.getByRole("button", { name: "Control modifier", exact: true }).click();
    await expect(input).toBeFocused();
    await keys.getByRole("button", { name: "Control modifier", exact: true }).click();
    await page.keyboard.type("echo typed-$((40+2))\n");
    await expect.poll(text).toContain("typed-42");

    // Back in the desktop layout the mouse has none of them.
    await page.locator("#touch-tab-files").click();
    await page.locator("#ui-mode-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    await expect(size).toBeHidden();
    await expect(keys).toBeHidden();
    await expect(page.locator("#terminal-font-increase")).toBeHidden();
  });
});

test.describe("narrow fine-pointer window", () => {
  // A desktop browser window showing a document, narrowed to a phone's width
  // without switching layout (shell/narrow-layout-offer.ts).
  test.use({ viewport: { width: 1440, height: 900 } });

  const offer = (page: import("@playwright/test").Page) => page.getByRole("region", { name: "Layout suggestion" });

  // Narrow (or widen) the window and wait until the page has handled the
  // phone-width media change: the change event is dispatched in the frame's
  // rendering update, before that frame's animation callbacks.
  async function resizeTo(page: import("@playwright/test").Page, width: number, height: number): Promise<void> {
    await page.setViewportSize({ width, height });
    await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width);
    await afterAnimationFrames(page);
  }

  test.beforeEach(async ({ page, request }) => {
    await bootClean(page, request);
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    await expect(page.locator("#preview-path")).toHaveText("README.md");
    await expect(offer(page)).toHaveCount(0);
  });

  test("narrowing over a preview keeps the preview in view and offers touch layout; Switch takes it", async ({ page }) => {
    await resizeTo(page, 390, 844);
    await expect(offer(page)).toBeVisible();
    await expect(offer(page)).toContainText("Narrow window: switch to touch layout?");
    // The preview fills the window from its top to the offer bar.
    await expect.poll(() => page.evaluate(() => Math.abs(document.querySelector(".preview-shell")!.getBoundingClientRect().top))).toBeLessThanOrEqual(1);
    const bar = (await offer(page).boundingBox())!;
    const shell = (await page.locator(".preview-shell").boundingBox())!;
    expect(shell.y + shell.height, "the preview ends above the offer bar").toBeLessThanOrEqual(bar.y + 1);
    // A bar pinned to the bottom, not a dialog: the preview stays reachable.
    expect(bar.y + bar.height).toBeGreaterThan(844 - 24);
    expect(bar.x).toBeGreaterThanOrEqual(0);
    expect(bar.x + bar.width).toBeLessThanOrEqual(390);
    // Its text ends before its first button, whatever the text is allowed to overflow.
    const clear = await offer(page).evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element.querySelector(".layout-offer-text")!);
      return element.querySelector("[data-layout-offer-switch]")!.getBoundingClientRect().left - range.getBoundingClientRect().right;
    });
    expect(clear).toBeGreaterThanOrEqual(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(await centreMiss(page.locator("#preview-path"))).toBeNull();

    await offer(page).getByRole("button", { name: "Switch" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
    await expect(page.locator("#touch-tab-bar")).toBeVisible();
    await expect(offer(page)).toHaveCount(0);
  });

  test("the open sidebar ends above the offer, so the last focused file is not under it", async ({ page }) => {
    await resizeTo(page, 320, 600);
    const bar = (await offer(page).boundingBox())!;
    await page.getByRole("button", { name: "Show files", exact: true }).click();
    await expect(page.locator("#files-query")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("End");
    const row = page.locator("#tree [data-type=item]:focus");
    await expect(row).toHaveCount(1);
    const box = (await row.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(bar.y + 0.5);
    expect(await centreMiss(row)).toBeNull();
  });

  test("Switch lasts while the window is narrow: nothing is stored, widening returns to desktop, and so does a reload", async ({ page }) => {
    await resizeTo(page, 390, 844);
    await offer(page).getByRole("button", { name: "Switch" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
    expect(await readStoredValue(page, "uatu:ui-mode"), "accepting the offer stores no layout choice").toBeNull();

    // Wider than phone width again: back to desktop, with no tab bar.
    await resizeTo(page, 1440, 900);
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    await expect(page.locator("#touch-tab-bar")).toBeHidden();
    expect(await readStoredValue(page, "uatu:ui-mode")).toBeNull();

    // Narrowed again, the offer comes back; taken, then reloaded while still
    // narrow: the page lays out the device's own (desktop) mode.
    await resizeTo(page, 390, 844);
    await expect(offer(page)).toBeVisible();
    await offer(page).getByRole("button", { name: "Switch" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
    await page.reload();
    await expect(page.locator("#preview-path")).toHaveText("README.md");
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    expect(await readStoredValue(page, "uatu:ui-mode")).toBeNull();
  });

  test("Not now holds for the page, and a stored desktop choice is never offered touch layout", async ({ page }) => {
    await resizeTo(page, 390, 844);
    await offer(page).getByRole("button", { name: "Not now" }).click();
    await expect(offer(page)).toHaveCount(0);
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    // Not now stores nothing; it only holds for this page.
    expect(await readStoredValue(page, "uatu:ui-mode")).toBeNull();
    await resizeTo(page, 1440, 900);
    await resizeTo(page, 390, 844);
    await expect(offer(page)).toHaveCount(0);

    // A fresh page offers again, until desktop is chosen with the mode toggle.
    await page.reload();
    await expect(page.locator("#preview-path")).toHaveText("README.md");
    await resizeTo(page, 1440, 900);
    await resizeTo(page, 390, 844);
    await expect(offer(page)).toBeVisible();
    await offer(page).getByRole("button", { name: "Switch" }).click();
    await page.locator("#touch-tab-files").click();
    await page.locator("#ui-mode-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    await expect.poll(() => readStoredValue(page, "uatu:ui-mode")).toBe("desktop");
    await resizeTo(page, 1440, 900);
    await resizeTo(page, 390, 844);
    await expect(offer(page)).toHaveCount(0);
  });
});

test.describe("iPad mermaid viewer", () => {
  // Coarse pointer AND wide. The viewer's touch affordances key on the
  // pointer type, not on the persisted UI mode, so they must be present in
  // both — an iPad in desktop mode still has fingers.
  test.use({ viewport: { width: 1024, height: 768 }, hasTouch: true, isMobile: true });

  test.beforeEach(async ({ page, request }) => {
    await standardBeforeEach(page, request);
  });

  test("in touch mode the toolbar is reachable with 44px targets", async ({ page }) => {
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
    await page.locator("#touch-tab-files").click();
    await openTreeFile(page, "diagram.md");
    await page.locator("#touch-tab-preview").click();
    await tapDiagramOpen(page);

    const geometry = await viewerControlsGeometry(page);
    expect(geometry).not.toBeNull();
    expect(geometry!.controls.length).toBe(4);
    for (const button of geometry!.controls) {
      expect(button.height).toBeGreaterThanOrEqual(44);
      expect(button.width).toBeGreaterThanOrEqual(44);
      // Every control inside the visible viewport, in both axes.
      expect(button.top).toBeGreaterThanOrEqual(0);
      expect(button.bottom).toBeLessThanOrEqual(geometry!.visualHeight);
      expect(button.left).toBeGreaterThanOrEqual(0);
      expect(button.right).toBeLessThanOrEqual(geometry!.visualWidth);
    }
    expect(geometry!.dialogHeight).toBeLessThanOrEqual(geometry!.visualHeight + 1);
  });

  test("the touch targets survive the flip to desktop mode", async ({ page }) => {
    // The affordance follows the input device, not the persisted mode. An
    // iPad in desktop mode gets the desktop layout but keeps 44px controls.
    await page.locator("#touch-tab-files").click();
    await page.locator("#ui-mode-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");

    await openTreeFile(page, "diagram.md");
    await tapDiagramOpen(page);

    const geometry = await viewerControlsGeometry(page);
    expect(geometry).not.toBeNull();
    for (const button of geometry!.controls) {
      expect(button.height).toBeGreaterThanOrEqual(44);
      expect(button.width).toBeGreaterThanOrEqual(44);
    }
  });

  test("pinch zoom and double-tap fit work on iPad", async ({ page }) => {
    await page.locator("#touch-tab-files").click();
    await openTreeFile(page, "diagram.md");
    await page.locator("#touch-tab-preview").click();
    await tapDiagramOpen(page);

    const fitted = (await readStageTransform(page))!;
    const before = await readStageScale(page);

    await touchPointer(page, "pointerdown", 1, 470, 380);
    await touchPointer(page, "pointerdown", 2, 530, 380);
    await touchPointer(page, "pointermove", 1, 380, 380);
    await touchPointer(page, "pointermove", 2, 620, 380);
    expect(await readStageScale(page)).toBeGreaterThan(before * 2);
    await touchPointer(page, "pointerup", 1, 380, 380);
    await touchPointer(page, "pointerup", 2, 620, 380);

    // Double-tap returns to the fitted view. Both taps go in ONE page.evaluate:
    // the pairing window is 300ms of `event.timeStamp`, so dispatching them as
    // separate round-trips would measure harness latency rather than the
    // viewer, and stop pairing on a loaded runner.
    await touchSequence(page, [
      ["pointerdown", 3, 500, 380],
      ["pointerup", 3, 500, 380],
      ["pointerdown", 4, 500, 380],
      ["pointerup", 4, 500, 380],
    ]);
    await expectStageTransform(page, fitted);
  });
});
