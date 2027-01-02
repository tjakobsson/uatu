import { test, expect, signIn, type HubE2EInfo } from "./hub-fixtures";
import { chromium, webkit } from "@playwright/test";
import { captureScreenshot } from "./evidence";

const NAME = "Keep workers running when I steer";
const setting = (hub: HubE2EInfo) => `${hub.origin}/api/hub/settings/chat-preferences`;

for (const browserName of ["chromium", "webkit"] as const) {
  test(`${browserName}: the switch saves at once, and never over another device's change`, async ({ hub }, info) => {
    const browser = await ({ chromium, webkit })[browserName].launch();
    try {
      const context = await browser.newContext();
      const a = await context.newPage();
      await signIn(a, hub);
      const b = await context.newPage();
      const persisted = async () => (await context.request.get(setting(hub))).json();
      await Promise.all([a.goto(`${hub.origin}/settings`), b.goto(`${hub.origin}/settings`)]);
      const [toggleA, toggleB] = [a.getByRole("switch", { name: NAME }), b.getByRole("switch", { name: NAME })];
      await expect(toggleA).toBeEnabled();
      await expect(toggleB).toBeEnabled();
      const initial = await persisted();
      expect(initial).toMatchObject({ version: 1, autoBackgroundOnSteer: true });

      // By keyboard: focus stays on the switch, and the outcome is said.
      await toggleA.focus();
      await a.keyboard.press("Space");
      await expect(a.locator("#personal-chat-preferences-status")).toHaveText("Saved");
      await expect(toggleA).toBeFocused();
      expect(await persisted()).toEqual({ version: 1, revision: initial.revision + 1, autoBackgroundOnSteer: false });
      await captureScreenshot(a, info, "personal-chat-saved-desktop");

      // A third device turns it on again.
      expect((await context.request.put(setting(hub), { headers: { origin: hub.origin }, data: { version: 1, expectedRevision: initial.revision + 1, autoBackgroundOnSteer: true } })).ok()).toBe(true);
      // B never refreshed. It asks for OFF from what it knew: refused.
      await toggleB.click();
      const conflict = b.locator("#personal-chat-preferences-error");
      await expect(conflict).toHaveText("Not saved: this setting was changed on another device. It is ON now; switch it again to change it.");
      await expect(toggleB).toBeChecked();
      expect(await persisted()).toEqual({ version: 1, revision: initial.revision + 2, autoBackgroundOnSteer: true });
      await toggleB.click();
      await expect(b.locator("#personal-chat-preferences-status")).toHaveText("Saved");
      await expect(conflict).toBeHidden();
      expect(await persisted()).toEqual({ version: 1, revision: initial.revision + 3, autoBackgroundOnSteer: false });
      await toggleB.click();
      await expect(toggleB).toBeChecked();
      await expect.poll(async () => (await persisted()).autoBackgroundOnSteer).toBe(true);
    } finally { await browser.close(); }
  });
}

test("personal chat preference saves across device pages and refreshes on focus", async ({ hubContext, hub }, testInfo) => {
  const a = await hubContext.newPage();
  const b = await hubContext.newPage();
  await Promise.all([a.goto(`${hub.origin}/settings`), b.goto(`${hub.origin}/settings`)]);
  const [toggleA, toggleB] = [a.getByLabel(NAME), b.getByLabel(NAME)];
  await expect(toggleA).toBeEnabled();
  await expect(toggleB).toBeChecked();
  await toggleA.uncheck();
  await expect(a.locator("#personal-chat-preferences-status")).toHaveText("Saved");
  await b.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(toggleB).not.toBeChecked();
  await b.reload();
  await expect(toggleB).not.toBeChecked();
  await expect(b.locator("#personal-chat-preferences-help")).toContainText("shell commands");
  await captureScreenshot(b, testInfo, "personal-chat-preferences-off");
});

test("a setting that cannot be read is disabled, and a refused save never reads as saved", async ({ hubContext, hub }) => {
  const page = await hubContext.newPage();
  await page.goto(`${hub.origin}/settings`);
  const toggle = page.getByLabel(NAME);
  const error = page.locator("#personal-chat-preferences-error");
  await expect(toggle).toBeEnabled();
  const before = await toggle.isChecked();
  await page.route(url => url.pathname === "/api/hub/settings/chat-preferences", route => route.request().method() === "PUT"
    ? route.fulfill({ status: 503, json: { error: "unavailable" } }) : route.fallback());
  await toggle.click();
  await expect(error).toHaveText(`Could not confirm the change. The saved setting is ${before ? "ON" : "OFF"}; switch it to try again.`);
  await expect(page.locator("#personal-chat-preferences-status")).toHaveText("");
  expect(await toggle.isChecked()).toBe(before);
  await page.route(url => url.pathname === "/api/hub/settings/chat-preferences", route => route.fulfill({ status: 503, json: { error: "unavailable" } }));
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(toggle).toBeDisabled();
  await expect(error).toContainText("unavailable");
});

for (const browserName of ["chromium", "webkit"] as const) test.describe(`${browserName} personal chat touch navigation`, () => {
  test("workspace Settings link survives menu dismissal and offers keyboard and 44px touch controls", async ({ hub }, info) => {
    const browser = await ({ chromium, webkit })[browserName].launch();
    try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await context.newPage();
    await signIn(page, hub);
    await page.goto(`${hub.origin}/s/${hub.workspaces[0].id}/`);
    // The switcher is the tab bar's button in touch mode.
    const toggle = page.locator("#switcher-button");
    await toggle.tap();
    const settings = page.locator('#hub-menu a[href="/settings"]');
    await expect(settings).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(toggle).toBeFocused();
    await toggle.tap();
    await settings.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(`${hub.origin}/settings`);
    const input = page.getByLabel("Keep workers running when I steer");
    await expect(input).toBeEnabled();
    const pane = page.locator("#personal-chat-preferences-pane");
    await expect(input).toHaveAttribute("role", "switch");
    await expect(pane.getByRole("button")).toHaveCount(0);
    await expect(pane.locator("#personal-chat-preferences-help")).toHaveText(/^When you steer OpenCode 2, [^.]+\.$/);
    const about = pane.getByText("applies to your account on this Hub");
    await expect(about).toBeHidden();
    expect((await pane.boundingBox())!.height).toBeLessThan(340);
    await expect(input).toBeChecked();
    const initial = await (await context.request.get(`${hub.origin}/api/hub/settings/chat-preferences`)).json();
    expect(initial).toMatchObject({ version: 1, autoBackgroundOnSteer: true });
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await captureScreenshot(page, info, `personal-chat-${browserName}-touch-on-${theme}`);
    }
    const box = (await input.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    await input.tap();
    await expect(page.locator("#personal-chat-preferences-status")).toHaveText("Saved");
    await expect(input).not.toBeChecked();
    // The confirmation moves nothing.
    expect(await input.boundingBox()).toEqual(box);
    expect(await (await context.request.get(`${hub.origin}/api/hub/settings/chat-preferences`)).json()).toEqual({ version: 1, revision: initial.revision + 1, autoBackgroundOnSteer: false });
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await captureScreenshot(page, info, `personal-chat-${browserName}-touch-${theme}`);
    }
    } finally { await browser.close(); }
  });
});
