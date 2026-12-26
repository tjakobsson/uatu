// Desktop chat-panel activation for e2e suites (chat-side-panel change).
// Chat is co-visible beside Preview: a fresh context boots with the panel
// collapsed to its edge strip, and reopening after a reload is a no-op
// because the open preference persists per context.

import { expect, type Page } from "@playwright/test";

/** Expand the desktop chat panel if it is collapsed (the fresh-context
 *  default) and wait for its content to present. */
export async function openChatPanel(page: Page): Promise<void> {
  // Decide from the panel's own state once the boot script has stamped it,
  // never from a one-shot visibility read that can run before layout.
  const html = page.locator("html");
  await expect(html).toHaveAttribute("data-chat-panel", /^(open|collapsed)$/);
  if (await html.getAttribute("data-chat-panel") === "collapsed") {
    await page.locator("#chat-expand").click();
  }
  await expect(html).toHaveAttribute("data-chat-panel", "open");
  await expect(page.locator("#chat-timeline")).toBeVisible();
}

/** Focus Send for a keyboard gesture. Send is disabled while the previous
 *  message is still being submitted, and focusing a disabled button does
 *  nothing: Space would then type into the composer instead. */
export async function focusSend(page: Page): Promise<void> {
  const send = page.locator("#chat-send");
  await expect(send).toBeEnabled();
  await send.focus();
  await expect(send).toBeFocused();
}

/** Deliberately reveal the canonical worker card before inspecting a row. */
export async function openChatWorkers(page: Page): Promise<void> {
  const card = page.locator("#chat-compact-workers");
  await expect(card).toBeAttached();
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const reveal = page.locator("#chat-work-toggle");
  if (await reveal.isVisible()) await reveal.click();
  await expect(card).toBeVisible();
  if (await card.getAttribute("open") === null) {
    const summary = card.locator(":scope > summary");
    if (await page.locator("html").getAttribute("data-ui-mode") === "touch") await summary.tap();
    else await summary.click();
  }
  await expect(card).toHaveAttribute("open", "");
}

/** Reveal pending actions under either UI-mode disclosure policy. */
export async function openChatPending(page: Page): Promise<void> {
  const toggle = page.locator("[data-pending-toggle]");
  // The dock stays hidden, toggle reading "false", until the render that
  // shows its first entry, which may open it on desktop. Read the state only
  // after that render, or the click would close what it just opened.
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", /^(true|false)$/);
  if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
}

export async function openChatConfiguration(page: Page): Promise<void> {
  const dialog = page.locator("#chat-configuration-dialog");
  if (!await dialog.isVisible()) {
    await page.locator("#chat-configuration-trigger").click();
  }
  await expect(dialog).toBeVisible();
}

export async function chooseChatModel(page: Page, name: string): Promise<void> {
  await openChatConfiguration(page);
  await page.locator(".chat-configuration-model", {
    has: page.locator(".chat-configuration-model-name", { hasText: name }),
  }).click();
}

export async function installClipboardMock(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.documentElement.dataset.e2eClipboard = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (value: string) => { document.documentElement.dataset.e2eClipboard = value; },
        readText: async () => document.documentElement.dataset.e2eClipboard ?? "",
      },
    });
  });
}

export async function readClipboardMock(page: Page): Promise<string> {
  return page.locator("html").getAttribute("data-e2e-clipboard").then(value => value ?? "");
}
