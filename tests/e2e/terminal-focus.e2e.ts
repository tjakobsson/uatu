// Keyboard focus in and out of the terminal: the key that leaves it, what
// hiding it gives back, and the skip link that leads to it.

import { expect, standardBeforeEach, test, waitForPreviewToSettle } from "./fixtures";
import { authorizeTerminal, focusTerminal, waitForTerminalReady } from "./terminal-helpers";

const field = ".terminal-pane .xterm-helper-textarea";

test.beforeEach(async ({ page, request }) => {
  await standardBeforeEach(page, request);
  test.skip(!(await authorizeTerminal(page, request)), "terminal backend unavailable");
});

test("one key leaves the terminal for its controls, and the shell keeps Tab, Escape and Ctrl letters", async ({ page }) => {
  await page.keyboard.press("Control+`");
  await waitForTerminalReady(page);
  await focusTerminal(page);
  for (const key of ["Tab", "Escape", "Control+a"]) {
    await page.keyboard.press(key);
    await expect(page.locator(field)).toBeFocused();
  }
  // The header says so, and so does the field's own description.
  await expect(page.locator("#terminal-leave-hint")).toHaveText(/Ctrl\+Shift\+↑ leaves the terminal|⇧⌘↑ leaves the terminal/);
  await expect(page.locator("#terminal-leave-hint")).toBeVisible();
  await expect(page.locator(field)).toHaveAccessibleDescription(/leaves the terminal/);

  await page.keyboard.press("Control+Shift+ArrowUp");
  await expect(page.locator("#terminal-split")).toBeFocused();
  await expect(page.locator("#terminal-leave-hint")).toBeHidden();
  await page.keyboard.press("Tab");
  await expect(page.locator("#terminal-dock-toggle")).toBeFocused();
});

test("docked right, the header keeps the key; a split pane's text ends before its close button", async ({ page }) => {
  await page.keyboard.press("Control+`");
  await waitForTerminalReady(page);
  await page.locator("#terminal-dock-toggle").click();
  await focusTerminal(page);
  const hint = page.locator("#terminal-leave-hint");
  await expect(hint.locator("kbd")).toBeVisible();
  await expect(hint).toHaveAttribute("title", /leaves the terminal/);
  expect(await hint.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
  await expect(page.locator(field)).toHaveAccessibleDescription(/leaves the terminal/);

  for (const dock of ["right", "bottom"]) {
    if (dock === "bottom") await page.locator("#terminal-dock-toggle").click();
    else await page.locator("#terminal-split").click();
    await waitForTerminalReady(page, 1);
    const pane = page.locator(".terminal-pane").nth(1);
    await expect.poll(async () => {
      const [screen, close] = await Promise.all([pane.locator(".xterm-screen").boundingBox(), pane.locator(".terminal-pane-close").boundingBox()]);
      return screen!.x + screen!.width <= close!.x;
    }, { message: dock }).toBe(true);
  }
});

test("hiding the terminal gives focus and the selected text back to a text field", async ({ page }) => {
  const query = page.locator("#files-query");
  await query.fill("readme");
  await query.evaluate((input: HTMLInputElement) => input.setSelectionRange(1, 4));
  await page.keyboard.press("Control+`");
  await waitForTerminalReady(page);
  await expect(page.locator(field)).toBeFocused();
  await page.keyboard.press("Control+`");
  await expect(page.locator("#terminal-panel")).toBeHidden();
  await expect(query).toBeFocused();
  await page.keyboard.type("X");
  await expect(query).toHaveValue("rXme");
});

test("hiding the terminal gives back text selected in the document", async ({ page }) => {
  await waitForPreviewToSettle(page);
  await page.locator("#preview h1").first().dblclick({ position: { x: 20, y: 15 } });
  const selected = () => page.evaluate(() => document.getSelection()?.toString().trim() ?? "");
  const text = await selected();
  expect(text).not.toBe("");
  await page.keyboard.press("Control+`");
  await waitForTerminalReady(page);
  await expect(page.locator(field)).toBeFocused();
  await page.keyboard.press("Control+`");
  await expect(page.locator("#terminal-panel")).toBeHidden();
  await expect.poll(selected).toBe(text);
});

test("closing the terminal with its button returns to the control that opened it", async ({ page }) => {
  await page.locator("#terminal-toggle").focus();
  await page.keyboard.press("Enter");
  await waitForTerminalReady(page);
  await expect(page.locator(field)).toBeFocused();
  await page.locator("#terminal-close").click();
  await page.locator("#terminal-confirm-accept").click();
  await expect(page.locator("#terminal-panel")).toBeHidden();
  await expect(page.locator("#terminal-toggle")).toBeFocused();
});

test("the skip link puts focus in a terminal that was closed", async ({ page }) => {
  await page.locator(".skip-links [data-skip-to=terminal]").focus();
  await page.keyboard.press("Enter");
  // At once in the panel, then in the shell.
  await expect.poll(() => page.evaluate(() => document.activeElement?.closest("#terminal-panel") !== null)).toBe(true);
  await waitForTerminalReady(page);
  await expect(page.locator(field)).toBeFocused();
});
