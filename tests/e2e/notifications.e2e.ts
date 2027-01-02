import { createECDH, randomBytes } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { captureScreenshot } from "./evidence";
import { childChatControl, expect, registerHubFolder, test } from "./hub-fixtures";

test.use({ hubWorkspaces: ["alpha", "beta"] });

test("enrollment preserves an unrelated root worker and explains the conflict", async ({ hub, hubContext }) => {
  await hubContext.addInitScript(() => Object.defineProperty(Notification, "permission", { configurable: true, value: "granted" }));
  await hubContext.route("**/other-worker.js", route => route.fulfill({ contentType: "application/javascript", body: 'self.addEventListener("install", e => e.waitUntil(self.skipWaiting())); self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));' }));
  const page = await hubContext.newPage();
  await page.goto(`${hub.origin}/settings`);
  await page.evaluate(async () => { await navigator.serviceWorker.register("/other-worker.js", { scope: "/" }); await navigator.serviceWorker.ready; });
  await page.getByRole("button", { name: "Manage notifications", exact: true }).click();
  await expect(page.getByRole("dialog").getByRole("status")).toContainText("Another application's service worker");
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map(reg => new URL(reg.active!.scriptURL).pathname))).toEqual(["/other-worker.js"]);
});

test("unsupported and denied notification states explain the prerequisite without prompting", async ({ hub, hubContext }) => {
  await hubContext.addInitScript(() => {
    Object.defineProperty(Notification, "permission", { configurable: true, value: "denied" });
    Notification.requestPermission = async () => { throw new Error("permission must not be requested"); };
  });
  const page = await hubContext.newPage();
  await page.goto(`${hub.origin}/settings`);
  await page.getByRole("button", { name: "Manage notifications", exact: true }).click();
  await expect(page.getByRole("dialog").getByRole("status")).toContainText("blocked");
  await expect(page.getByRole("button", { name: "Enable notifications", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await page.evaluate(() => Object.defineProperty(window, "isSecureContext", { configurable: true, value: false }));
  await page.getByRole("button", { name: "Manage notifications", exact: true }).click();
  await expect(page.getByRole("dialog").getByRole("status")).toContainText("HTTPS");
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0);
});

test("device enrollment uses a user gesture and survives workspace navigation and reload", async ({ hub, hubContext }) => {
  const key = createECDH("prime256v1"); key.generateKeys();
  const subscription = { endpoint: "https://web.push.apple.com/browser-fixture", keys: { p256dh: key.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
  // Real worker registration and hub API, simulated platform enrollment.
  test.info().annotations.push({ type: "simulation", description: "PushManager and permission response are simulated; no OS delivery claimed." });
  await hubContext.addInitScript(value => {
    Object.defineProperty(Notification, "permission", { configurable: true, get: () => localStorage.getItem("test:permission") || "default" });
    Notification.requestPermission = async () => {
      localStorage.setItem("test:gesture", String(navigator.userActivation.isActive));
      localStorage.setItem("test:permission", "granted");
      return "granted";
    };
    const existing = () => localStorage.getItem("test:subscription") ? {
      toJSON: () => value,
      unsubscribe: async () => { localStorage.removeItem("test:subscription"); return true; },
    } as PushSubscription : null;
    PushManager.prototype.getSubscription = async () => existing();
    PushManager.prototype.subscribe = async () => { localStorage.setItem("test:subscription", "yes"); return existing()!; };
  }, subscription);
  const page = await hubContext.newPage();
  await page.goto(`${hub.origin}/settings`);
  expect(await page.evaluate(() => localStorage.getItem("test:gesture"))).toBeNull();
  await page.getByRole("button", { name: "Manage notifications", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Notifications", exact: true });
  // No workspace is chosen for the user, and enabling waits for one.
  const enable = dialog.getByRole("button", { name: "Enable notifications", exact: true });
  await expect(dialog.getByRole("status")).toHaveText("Choose at least one workspace to enable notifications on this device.");
  await expect(enable).toBeDisabled();
  await expect(dialog.locator('.notification-workspaces input:checked')).toHaveCount(0);
  await dialog.getByRole("checkbox", { name: "alpha", exact: true }).check();
  await expect(enable).toBeEnabled();
  await dialog.getByRole("checkbox", { name: "alpha", exact: true }).uncheck();
  await expect(enable).toBeDisabled();
  await dialog.getByRole("checkbox", { name: "alpha", exact: true }).check();
  await dialog.getByRole("button", { name: "Enable notifications", exact: true }).click();
  await expect(dialog.getByRole("status")).toContainText("saved");
  expect(await page.evaluate(() => localStorage.getItem("test:gesture"))).toBe("true");
  // A workspace page has no enrollment control; Settings does.
  await page.goto(hub.workspaces[0]!.sessionUrl);
  await expect(page.locator('meta[name="uatu-hub"]')).toHaveAttribute("content", "true");
  await expect(page.getByRole("button", { name: "Manage notifications", exact: true })).toHaveCount(0);
  await page.goto(`${hub.origin}/settings`);
  await page.getByRole("button", { name: "Manage notifications", exact: true }).first().click();
  await expect(dialog.getByRole("button", { name: "Save preferences" })).toBeEnabled();
  await expect(dialog.getByRole("checkbox", { name: "alpha", exact: true })).toBeChecked();
  await expect(dialog.getByRole("checkbox", { name: "beta", exact: true })).not.toBeChecked();
  await dialog.getByRole("checkbox", { name: "Finished replies" }).uncheck();
  await dialog.getByRole("button", { name: "Save preferences" }).click();
  await expect(dialog.getByRole("status")).toContainText("saved");
  await page.reload();
  await page.getByRole("button", { name: "Manage notifications", exact: true }).first().click();
  await expect(dialog.getByRole("button", { name: "Save preferences" })).toBeEnabled();
  await expect(dialog.getByRole("checkbox", { name: "Finished replies" })).not.toBeChecked();
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map(reg => new URL(reg.active!.scriptURL).pathname))).toEqual(["/push-worker.js"]);
  // An older page's cleanup removed the registration. A current page must
  // recover the worker and offer explicit subscription renewal.
  await page.evaluate(async () => {
    for (const registration of await navigator.serviceWorker.getRegistrations()) await registration.unregister();
    localStorage.removeItem("test:subscription");
  });
  await page.reload();
  await page.getByRole("button", { name: "Manage notifications", exact: true }).first().click();
  await expect(dialog.getByRole("button", { name: "Enable notifications", exact: true })).toBeEnabled();
  await dialog.getByRole("button", { name: "Enable notifications", exact: true }).click();
  await expect(dialog.getByRole("status")).toContainText("saved");
  await dialog.getByRole("button", { name: "Disable on this device" }).click();
  await expect(dialog.getByRole("status")).toContainText("disabled");
  expect(await page.evaluate(() => localStorage.getItem("test:subscription"))).toBeNull();
});

test("worktrees are listed with their workspace, and named after it", async ({ hub, hubContext }, info) => {
  const page = await hubContext.newPage();
  // Two repositories with the same branch, as the Hub reports them.
  await page.route("**/api/hub/state", async route => {
    const response = await route.fetch();
    const state = await response.json() as { workspaces: { id: string; displayName: string }[] };
    const [alpha, beta] = state.workspaces.filter(workspace => ["alpha", "beta"].includes(workspace.id));
    const worktree = (parent: typeof alpha, extra: object = {}) => ({ ...parent!, id: `${parent!.id}-tree`, parentId: parent!.id, displayName: "tree", branch: "feature/judge", ...extra });
    await route.fulfill({ response, json: { ...state, workspaces: [alpha, beta, worktree(beta), worktree(alpha), worktree(alpha, { id: "alpha-loose", detached: true })] } });
  });
  await page.goto(`${hub.origin}/settings`);
  await page.getByRole("button", { name: "Manage notifications", exact: true }).click();
  const names = page.getByRole("dialog").getByRole("group", { name: "Workspaces on this device" }).locator("label:not(.notification-all)");
  await expect(names).toHaveText(["alpha", "alpha · feature/judge", "alpha · tree", "beta", "beta · feature/judge"]);
  await page.getByRole("checkbox", { name: "beta · feature/judge", exact: true }).check();
  await expect(page.locator(".notification-workspaces input:checked")).toHaveValue("beta-tree");
  await captureScreenshot(page, info, "notifications-worktrees");
});

for (const mode of ["desktop", "touch", "narrow-desktop"] as const) {
  test(`notification destination opens the named conversation in ${mode}`, async ({ hub, hubContext }) => {
    const workspace = hub.workspaces[0]!;
    const seeded = await childChatControl(workspace, { action: "seed", title: "Notification target", items: [{ id: "notice-user", type: "user_message", createdAt: 1, text: "This is the notification target" }] }) as { conversation: { id: string } };
    await childChatControl(workspace, { action: "seed", title: "Newer unrelated conversation", items: [] });
    const page = await hubContext.newPage();
    if (mode !== "desktop") await page.setViewportSize({ width: 600, height: 800 });
    await page.addInitScript(({ mode, basePath }) => localStorage.setItem(`uatu:presentation:v1:${encodeURIComponent(basePath)}:uatu:ui-mode`, mode), {
      mode: mode === "touch" ? "touch" : "desktop", basePath: new URL(workspace.sessionUrl).pathname,
    });
    await page.goto(`${workspace.sessionUrl}?conversation=${encodeURIComponent(seeded.conversation.id)}`);
    await expect(page.locator("#chat-items")).toContainText("This is the notification target");
    await expect(page.locator("#chat-input")).toBeVisible();
    await expect(page.locator("#chat-conversation-select")).toHaveValue(seeded.conversation.id);
    if (mode === "touch") await expect(page.locator("html")).toHaveAttribute("data-active-tab", "chat");
    if (mode === "narrow-desktop") await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
    if (mode === "narrow-desktop") {
      await page.locator("#chat-collapse").click();
      await expect(page.locator("#chat-input")).toBeHidden();
    }
  });
}

test("opening a notification preserves the other conversation's draft", async ({ hub, hubContext }) => {
  const workspace = hub.workspaces[0]!;
  const previous = await childChatControl(workspace, { action: "seed", title: "Draft conversation", items: [] }) as { conversation: { id: string } };
  const target = await childChatControl(workspace, { action: "seed", title: "Answer here", items: [] }) as { conversation: { id: string } };
  const page = await hubContext.newPage();
  await page.goto(`${workspace.sessionUrl}?conversation=${encodeURIComponent(previous.conversation.id)}`);
  await expect(page.locator("#chat-conversation-select")).toHaveValue(previous.conversation.id);
  await page.locator("#chat-input").fill("Keep this unsent draft");
  await page.goto(`${workspace.sessionUrl}?conversation=${encodeURIComponent(target.conversation.id)}`);
  await expect(page.locator("#chat-conversation-select")).toHaveValue(target.conversation.id);
  await expect(page.locator("#chat-input")).toHaveValue("");
  await page.locator("#chat-conversation-select").selectOption(previous.conversation.id);
  await expect(page.locator("#chat-input")).toHaveValue("Keep this unsent draft");
});

test("notification destination survives login and an unavailable target never falls back", async ({ hub, browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    const target = `${hub.workspaces[0]!.sessionUrl}?conversation=opencode%3Amissing-notification-target`;
    await page.goto(target);
    await expect(page).toHaveURL(/\/login\?next=/);
    await page.locator('input[name="name"]').fill(hub.user.name);
    await page.locator('input[name="password"]').fill(hub.user.password);
    await page.locator('form button[type="submit"]').click();
    await expect(page).toHaveURL(/conversation=opencode%3Amissing-notification-target/);
    await expect(page.locator("#chat-surface > .chat-read-error")).toBeVisible();
    await expect(page.locator("#chat-items")).not.toContainText("This is the notification target");
  } finally { await context.close(); }
});

// Pages without enrollment controls (the dashboard, a workspace) reconcile a
// saved enrollment: they bring back its missing worker, and a permission
// revoked since removes the enrollment.
test("a saved enrollment's missing worker comes back on pages without enrollment controls; a revoked permission removes the enrollment", async ({ hub, hubContext }) => {
  const key = createECDH("prime256v1"); key.generateKeys();
  const subscription = { endpoint: "https://web.push.apple.com/reconcile-fixture", keys: { p256dh: key.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
  // The permission is the page's Notification.permission, stood in for by a
  // getter: Playwright can grant or reset a permission, but not deny one.
  test.info().annotations.push({ type: "simulation", description: "PushManager and the permission state are simulated; no OS delivery claimed." });
  await hubContext.addInitScript(value => {
    Object.defineProperty(Notification, "permission", { configurable: true, get: () => localStorage.getItem("test:permission") || "default" });
    Notification.requestPermission = async () => { localStorage.setItem("test:permission", "granted"); return "granted"; };
    const existing = () => localStorage.getItem("test:subscription") ? {
      toJSON: () => value,
      unsubscribe: async () => { localStorage.removeItem("test:subscription"); return true; },
    } as PushSubscription : null;
    PushManager.prototype.getSubscription = async () => existing();
    PushManager.prototype.subscribe = async () => { localStorage.setItem("test:subscription", "yes"); return existing()!; };
  }, subscription);
  const page = await hubContext.newPage();
  await page.goto(`${hub.origin}/settings`);
  const dialog = page.getByRole("dialog", { name: "Notifications", exact: true });
  await page.getByRole("button", { name: "Manage notifications", exact: true }).first().click();
  await dialog.getByRole("checkbox", { name: "alpha", exact: true }).check();
  await dialog.getByRole("button", { name: "Enable notifications", exact: true }).click();
  await expect(dialog.getByRole("status")).toContainText("saved");

  const workers = () => page.evaluate(async () => (await navigator.serviceWorker.getRegistrations())
    .map(registration => registration.active ? new URL(registration.active.scriptURL).pathname : "not active yet"));
  for (const location of [`${hub.origin}/`, hub.workspaces[0]!.sessionUrl]) {
    // Another page's cleanup removed the worker; the enrollment is saved.
    await page.evaluate(async () => {
      for (const registration of await navigator.serviceWorker.getRegistrations()) await registration.unregister();
    });
    expect(await workers()).toEqual([]);
    await page.goto(location);
    await expect(page.getByRole("button", { name: "Manage notifications", exact: true })).toHaveCount(0);
    await expect.poll(workers, { message: `the worker is restored on ${location}` }).toEqual(["/push-worker.js"]);
  }

  // Notifications blocked since: the next such page removes the enrollment.
  const device = await page.evaluate(() => localStorage.getItem("uatu:push-device"));
  expect(device).not.toBeNull();
  const enrolled = () => page.evaluate(async device => {
    const response = await fetch(`/api/hub/notifications?device=${encodeURIComponent(device!)}`);
    return Boolean((await response.json() as { device?: unknown }).device);
  }, device);
  expect(await enrolled()).toBe(true);
  await page.evaluate(() => localStorage.setItem("test:permission", "denied"));
  await page.goto(`${hub.origin}/`);
  await expect.poll(enrolled, { message: "the enrollment is removed" }).toBe(false);
});

// Last in the file: the workspace it registers stays in the worker's hub.
test("all workspaces is a standing rule that outlives reload and a later-registered workspace", async ({ hub, hubContext }, testInfo) => {
  const key = createECDH("prime256v1"); key.generateKeys();
  const subscription = { endpoint: "https://web.push.apple.com/all-workspaces-fixture", keys: { p256dh: key.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
  test.info().annotations.push({ type: "simulation", description: "PushManager and permission response are simulated; no OS delivery claimed." });
  await hubContext.addInitScript(value => {
    Object.defineProperty(Notification, "permission", { configurable: true, get: () => localStorage.getItem("test:permission") || "default" });
    Notification.requestPermission = async () => { localStorage.setItem("test:permission", "granted"); return "granted"; };
    const existing = () => localStorage.getItem("test:subscription") ? {
      toJSON: () => value,
      unsubscribe: async () => { localStorage.removeItem("test:subscription"); return true; },
    } as PushSubscription : null;
    PushManager.prototype.getSubscription = async () => existing();
    PushManager.prototype.subscribe = async () => { localStorage.setItem("test:subscription", "yes"); return existing()!; };
  }, subscription);
  const page = await hubContext.newPage();
  await page.goto(`${hub.origin}/settings`);
  const openDialog = async () => {
    await page.getByRole("button", { name: "Manage notifications", exact: true }).first().click();
    await expect(dialog.getByRole("status")).toContainText(/Choose at least one workspace|Notifications are/);
  };
  const dialog = page.getByRole("dialog", { name: "Notifications", exact: true });
  const all = dialog.getByRole("checkbox", { name: "All workspaces, including ones added later" });
  const alpha = dialog.getByRole("checkbox", { name: "alpha", exact: true });
  const beta = dialog.getByRole("checkbox", { name: "beta", exact: true });
  await openDialog();
  // Off by default, and Settings preselects no workspace.
  await expect(all).not.toBeChecked();
  await expect(alpha).not.toBeChecked();
  await expect(beta).not.toBeChecked();
  await alpha.check();
  await captureScreenshot(page, testInfo, "notifications-selected-mode");
  // The rule stands in for the list without discarding the ticks.
  await all.check();
  await expect(alpha).toBeDisabled(); await expect(alpha).toBeChecked();
  await expect(beta).toBeDisabled(); await expect(beta).not.toBeChecked();
  await captureScreenshot(page, testInfo, "notifications-all-workspaces");
  await all.uncheck();
  await expect(alpha).toBeEnabled(); await expect(alpha).toBeChecked();
  await all.check();
  await dialog.getByRole("button", { name: "Enable notifications", exact: true }).click();
  await expect(dialog.getByRole("status")).toContainText("all workspaces");
  await page.reload();
  await openDialog();
  await expect(dialog.getByRole("status")).toContainText("enabled for all workspaces");
  await expect(all).toBeChecked();
  await expect(alpha).toBeDisabled(); await expect(alpha).toBeChecked();
  // A workspace registered afterwards is covered by the rule, not appended to the selection.
  const folder = path.join(await mkdtemp(path.join(tmpdir(), "uatu-e2e-notify-")), "gamma");
  await mkdir(folder);
  expect(await registerHubFolder(page, folder)).toBe("gamma");
  const state = await page.evaluate(async () => {
    const response = await fetch(`/api/hub/notifications?device=${encodeURIComponent(localStorage.getItem("uatu:push-device")!)}`);
    return await response.json() as { device: { allWorkspaces: boolean; workspaceIds: string[]; active: boolean } };
  });
  expect(state.device).toMatchObject({ allWorkspaces: true, workspaceIds: ["alpha"], active: true });
  await page.reload();
  await openDialog();
  const gamma = dialog.getByRole("checkbox", { name: "gamma", exact: true });
  await expect(all).toBeChecked();
  await expect(gamma).toBeDisabled(); await expect(gamma).not.toBeChecked();
  // Turning the rule off returns to the stored selection, without the newcomer.
  await all.uncheck();
  await expect(alpha).toBeChecked(); await expect(beta).not.toBeChecked(); await expect(gamma).not.toBeChecked();
  await dialog.getByRole("button", { name: "Save preferences" }).click();
  await expect(dialog.getByRole("status")).toHaveText("Notification preferences saved for this device.");
  await page.reload();
  await openDialog();
  await expect(all).not.toBeChecked();
  await expect(alpha).toBeEnabled(); await expect(alpha).toBeChecked();
  await expect(gamma).not.toBeChecked();
  // Enrollment is Settings' alone: the dashboard and Add workspace offer no
  // Notifications button, and the enrollment's worker stays registered.
  for (const pagePath of ["/", "/clone"]) {
    await page.goto(`${hub.origin}${pagePath}`);
    await expect(page.locator(".hub-nav")).toBeVisible();
    await expect(page.getByRole("button", { name: "Manage notifications", exact: true })).toHaveCount(0);
  }
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map(reg => new URL(reg.active!.scriptURL).pathname))).toEqual(["/push-worker.js"]);
});
