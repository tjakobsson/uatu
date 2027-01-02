// The Hub dashboard's and Settings' "← Back to <label>": a session page
// remembers where it is, per device and Hub user,
// and the Hub's pages offer to go back there in a bar pinned to the top of
// the viewport: a compact pill on desktop, a full-width 44px row on phones.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Locator, Page, Route } from "@playwright/test";

const execFileAsync = promisify(execFile);

import { captureScreenshot } from "./evidence";
import { chooseMore, expect, forgetHubWorkspace, openWorkspaceSwitcher, registerHubFolder, signIn, test, type HubE2EInfo } from "./hub-fixtures";
import { centreMiss, expectTouchTarget, focusedElement, tapCentre } from "./touch-target-helpers";
import { openTreeFile } from "./tree-helpers";

test.use({ hubWorktrees: true, hubWorkspaces: ["atlas", "beacon"], hubSecondUser: true });

const back = (page: Page): Locator => page.getByRole("link", { name: /^Back to / });
const controls = (page: Page): Locator => page.locator("[data-hub-return]");

// Waits for the Back control's initial /api/hub/state read to settle before
// checking absence, so an assertion never passes on the initial hidden markup.
async function expectNoBack(page: Page): Promise<void> {
  await expect(controls(page)).toHaveCount(1);
  await expect(controls(page).first()).toHaveAttribute("data-hub-return-ready", "true");
  for (const control of await controls(page).all()) await expect(control).toBeHidden();
  await expect(back(page)).toHaveCount(0);
}

async function openSession(hub: HubE2EInfo, page: Page, location: string): Promise<void> {
  await page.goto(`${hub.origin}${location}`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
}

// atlas's NOTES.md, open in the preview.
async function openNotes(hub: HubE2EInfo, page: Page): Promise<string> {
  const location = "/s/atlas/NOTES.md";
  await openSession(hub, page, location);
  await expect(page.locator("#preview-path")).toHaveText("NOTES.md");
  return location;
}

// Leaves the session the way a reader does: the switcher's footer.
async function leaveThroughFooter(page: Page, link: "Hub dashboard" | "Settings", tap = false): Promise<void> {
  await openWorkspaceSwitcher(page, { tap });
  const footerLink = page.locator("#switcher-footer").getByRole("link", { name: link });
  if (tap) await tapCentre(page, footerLink);
  else await footerLink.click();
  await expect(page).toHaveURL(link === "Settings" ? /\/settings$/ : /\/$/);
}

// The pinned bar is on screen and answers a tap or click at its centre.
async function expectPinnedInView(page: Page): Promise<void> {
  const link = back(page);
  await expect(link).toBeVisible();
  const box = (await link.boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
  expect(await centreMiss(link)).toBeNull();
}

// The switcher's Settings link opens Settings at its top, with Notifications
// in view.
async function expectSettingsAtTop(page: Page): Promise<void> {
  await expect(page).toHaveURL(/\/settings$/);
  expect(await page.evaluate(() => window.scrollY), "Settings opens at its top").toBe(0);
  await expect(page.getByRole("button", { name: "Manage notifications", exact: true })).toBeInViewport();
}

// A link to one of Settings' panes scrolls the page; the pane starts below
// the pinned bar, not under it.
async function expectAnchoredBelowBar(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => window.scrollY), { message: "the anchor scrolled the page" }).toBeGreaterThan(0);
  await expectPinnedInView(page);
  const bar = (await page.locator("[data-hub-return]").boundingBox())!;
  const pane = (await page.locator("#personal-chat-preferences-pane").boundingBox())!;
  expect(pane.y, "the anchored pane starts below the pinned bar").toBeGreaterThanOrEqual(bar.y + bar.height - 0.5);
}

// A folder registered (the Hub makes it a Git repository) and started for
// one test, outside the hub's own workspaces (which every test's reset
// restarts). Returns its id.
async function registerFolder(hub: HubE2EInfo, page: Page, folder: string): Promise<string> {
  await page.goto(`${hub.origin}/`);
  const id = await registerHubFolder(page, folder);
  const started = await page.evaluate(async id => (await fetch(`/api/hub/sessions/${encodeURIComponent(id)}/start`, { method: "POST" })).ok, id);
  expect(started).toBe(true);
  return id;
}

// Marks the page so a reload would show: the mark lives only as long as the
// document does.
async function markDocument(page: Page): Promise<() => Promise<boolean>> {
  await page.evaluate(() => { (window as unknown as { uatuSameDocument?: boolean }).uatuSameDocument = true; });
  return () => page.evaluate(() => (window as unknown as { uatuSameDocument?: boolean }).uatuSameDocument === true);
}

async function signOut(page: Page): Promise<void> {
  await page.locator(".hub-nav").getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login/);
}

// Stands in for the browser hiding or showing the tab: Playwright's pages
// all stay visible.
async function setVisibility(page: Page, state: "hidden" | "visible"): Promise<void> {
  await page.evaluate(state => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => state === "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
}

async function expectNotesRestored(hub: HubE2EInfo, page: Page, location: string): Promise<void> {
  await expect(page).toHaveURL(`${hub.origin}${location}`);
  await expect(page.locator("#preview-path")).toHaveText("NOTES.md");
}

test.describe("desktop", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("the dashboard names the document left through the switcher, and Back reopens it", async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    const location = await openNotes(hub, page);
    await leaveThroughFooter(page, "Hub dashboard");

    await expect(back(page)).toHaveCount(1);
    await expect(back(page)).toHaveAccessibleName("Back to atlas · NOTES.md");
    await expect(back(page)).toHaveAttribute("href", location);
    // Pinned above the brand header, and still there once the page scrolls.
    const barBox = (await page.locator("[data-hub-return]").boundingBox())!;
    expect(barBox.y + barBox.height).toBeLessThanOrEqual((await page.locator(".hub-header").boundingBox())!.y);
    await captureScreenshot(page, testInfo, "hub-return-dashboard-desktop");
    await page.setViewportSize({ width: 1280, height: 420 });
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await expectPinnedInView(page);
    // Its band covers the page to both edges, and widens nothing.
    const band = await controls(page).evaluate(slot => {
      const box = slot.getBoundingClientRect();
      const style = getComputedStyle(slot);
      // The filled border image extends beyond the centred column. Its
      // computed outset uses CSS's one-to-four-value shorthand.
      const [top, right = top, , left = right] = style.borderImageOutset.split(" ").map(parseFloat);
      return {
        left: box.left - left!,
        right: box.right + right!,
        width: document.documentElement.clientWidth,
        fill: style.borderImageSlice,
        image: style.borderImageSource,
        background: getComputedStyle(document.documentElement).backgroundColor,
      };
    });
    expect(band.left).toBeLessThanOrEqual(0);
    expect(band.right).toBeGreaterThanOrEqual(band.width);
    expect(band.fill).toContain("fill");
    expect(band.image).toContain(band.background);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.setViewportSize({ width: 1280, height: 900 });

    await back(page).click();
    await expectNotesRestored(hub, page, location);
  });

  test("Settings offers the same Back, at its top through the switcher and pinned above an anchored pane, and it reopens the document", async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    const location = await openNotes(hub, page);
    await leaveThroughFooter(page, "Settings");

    await expect(back(page)).toHaveAccessibleName("Back to atlas · NOTES.md");
    await expectSettingsAtTop(page);
    await expectPinnedInView(page);
    await captureScreenshot(page, testInfo, "hub-return-settings-desktop");
    // A link to one of its panes: the pane starts below the pinned bar.
    await page.setViewportSize({ width: 1280, height: 600 });
    await page.goto(`${hub.origin}/settings#personal-chat-preferences-pane`);
    await expectAnchoredBelowBar(page);
    await back(page).click();
    await expectNotesRestored(hub, page, location);
  });

  test("with nothing remembered there is no Back control on the dashboard, Add workspace or Settings", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    for (const pagePath of ["/", "/clone", "/settings"]) {
      await page.goto(`${hub.origin}${pagePath}`);
      await expect(page.locator(".hub-nav")).toBeVisible();
      await expectNoBack(page);
    }
  });

  test("Back is keyboard-reachable from the top of the page and opens with Enter", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    const location = await openNotes(hub, page);
    await leaveThroughFooter(page, "Hub dashboard");
    await expect(back(page)).toBeVisible();

    await page.keyboard.press("Tab");
    const focused = await focusedElement(page);
    expect(focused.label).toBe("Back to atlas · NOTES.md");
    await expect(back(page)).toBeFocused();
    await page.keyboard.press("Enter");
    await expectNotesRestored(hub, page, location);
  });

  test("an open Settings tab follows the location other tabs remember, and a tab going into the background never overwrites it", async ({ hub, hubContext }) => {
    const atlas = await hubContext.newPage();
    const location = await openNotes(hub, atlas);
    const settings = await hubContext.newPage();
    await settings.goto(`${hub.origin}/settings`);
    await expect(back(settings)).toHaveAccessibleName("Back to atlas · NOTES.md");

    // Another workspace in a second tab: the open Settings follows it.
    const beacon = await hubContext.newPage();
    await openSession(hub, beacon, "/s/beacon/");
    await expect(back(settings)).toHaveAccessibleName("Back to beacon · NOTES.md");

    // atlas's tab goes into the background after beacon's came to the front:
    // it writes nothing.
    await setVisibility(atlas, "hidden");
    await setVisibility(settings, "hidden");
    await setVisibility(settings, "visible");
    await expect(back(settings)).toHaveAccessibleName("Back to beacon · NOTES.md");
    expect(await settings.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("uatu.hub.return-v1:"))
      .map(key => (JSON.parse(localStorage.getItem(key)!) as { href: string }).href))).toEqual(["/s/beacon/NOTES.md"]);

    // A write this tab did not hear of (its own, which raises no storage
    // event) shows when the tab comes back into view. (Settings' own state
    // refreshes may show it sooner; the test does not wait to rule that out.)
    await setVisibility(settings, "hidden");
    await settings.evaluate(({ href, folder }) => {
      const key = Object.keys(localStorage).find(name => name.startsWith("uatu.hub.return-v1:"))!;
      localStorage.setItem(key, JSON.stringify({ workspace: "atlas", path: folder, label: "atlas · NOTES.md", href }));
    }, { href: location, folder: hub.workspaces.find(workspace => workspace.id === "atlas")!.path });
    await setVisibility(settings, "visible");
    await expect(back(settings)).toHaveAccessibleName("Back to atlas · NOTES.md");

    // atlas's tab back at the front writes its location again.
    await openSession(hub, beacon, "/s/beacon/");
    await expect(back(settings)).toHaveAccessibleName("Back to beacon · NOTES.md");
    await setVisibility(atlas, "visible");
    await expect(back(settings)).toHaveAccessibleName("Back to atlas · NOTES.md");
    await back(settings).click();
    await expectNotesRestored(hub, settings, location);
  });

  test("a document opened in-app is remembered at once, with no page left or hidden", async ({ hub, hubContext }) => {
    const atlas = hub.workspaces.find(workspace => workspace.id === "atlas")!;
    const file = path.join(atlas.path, "OTHER.md");
    await writeFile(file, "# Other\n\nAnother document.\n");
    try {
      const page = await hubContext.newPage();
      await openNotes(hub, page);
      const settings = await hubContext.newPage();
      await settings.goto(`${hub.origin}/settings`);
      await expect(back(settings)).toHaveAccessibleName("Back to atlas · NOTES.md");
      // A click in the Files tree: an in-app move, no navigation.
      await openTreeFile(page, "OTHER.md");
      await expect(page).toHaveURL(`${hub.origin}/s/atlas/OTHER.md`);
      await expect(back(settings)).toHaveAccessibleName("Back to atlas · OTHER.md");
      await back(settings).click();
      await expect(settings).toHaveURL(`${hub.origin}/s/atlas/OTHER.md`);
      await expect(settings.locator("#preview-path")).toHaveText("OTHER.md");
    } finally {
      await rm(file, { force: true });
    }
  });

  test("a link into another document's section is remembered with its fragment, and Back lands on that section", async ({ hub, hubContext }) => {
    const atlas = hub.workspaces.find(workspace => workspace.id === "atlas")!;
    const source = path.join(atlas.path, "LINKS.md");
    // AsciiDoc gives its sections ids (`_later`, prefixed `user-content-`).
    const target = path.join(atlas.path, "TARGET.adoc");
    const filler = Array.from({ length: 80 }, (_, index) => `Paragraph ${index + 1} before the section.`).join("\n\n");
    await writeFile(source, "# Links\n\nRead [the later section](TARGET.adoc#_later).\n");
    await writeFile(target, `= Target\n\n${filler}\n\n== Later\n\nThe section the link names.\n`);
    const section = (page: Page) => page.locator("#preview h2[id='user-content-_later']");
    try {
      const page = await hubContext.newPage();
      await openSession(hub, page, "/s/atlas/LINKS.md");
      await expect(page.locator("#preview-path")).toHaveText("LINKS.md");
      await page.locator("#preview").getByRole("link", { name: "the later section" }).click();
      await expect(page.locator("#preview-path")).toHaveText("TARGET.adoc");
      await expect(section(page)).toBeInViewport();
      // The in-app move carries the fragment, and so does what is remembered.
      await expect(page).toHaveURL(`${hub.origin}/s/atlas/TARGET.adoc#_later`);
      const settings = await hubContext.newPage();
      await settings.goto(`${hub.origin}/settings`);
      await expect(back(settings)).toHaveAccessibleName("Back to atlas · TARGET.adoc");
      await expect(back(settings)).toHaveAttribute("href", "/s/atlas/TARGET.adoc#_later");
      await back(settings).click();
      await expect(settings).toHaveURL(`${hub.origin}/s/atlas/TARGET.adoc#_later`);
      await expect(settings.locator("#preview-path")).toHaveText("TARGET.adoc");
      await expect(section(settings)).toBeInViewport();
    } finally {
      await rm(source, { force: true });
      await rm(target, { force: true });
    }
  });

  test("a terminal credential left in the URL is never remembered", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    // The terminal hoists `t` out of the URL into sessionStorage; when that
    // write fails, the credential stays in the address bar, and a missing
    // document keeps the URL as it came.
    await page.addInitScript(() => {
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (this: Storage, key: string, value: string) {
        if (this === window.sessionStorage) throw new DOMException("sessionStorage is full", "QuotaExceededError");
        setItem.call(this, key, value);
      };
    });
    await openSession(hub, page, "/s/atlas/missing.md?t=e2e-secret-credential&view=source#install");
    await expect(page).toHaveURL(/[?&]t=e2e-secret-credential/);
    const remembered = () => page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("uatu.hub.return-v1:"))
      .map(key => (JSON.parse(localStorage.getItem(key)!) as { href: string }).href));
    await expect.poll(remembered).toEqual(["/s/atlas/missing.md?view=source#install"]);

    await page.goto(`${hub.origin}/`);
    await expect(back(page)).toHaveAttribute("href", "/s/atlas/missing.md?view=source#install");
  });

  test("Add workspace offers the same Back, and it reopens the document", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    const location = await openNotes(hub, page);
    await page.goto(`${hub.origin}/clone`);
    await expect(page.locator(".hub-nav a[aria-current=page]")).toHaveText("Add workspace");
    await expect(back(page)).toHaveAccessibleName("Back to atlas · NOTES.md");
    await expectPinnedInView(page);
    await back(page).click();
    await expectNotesRestored(hub, page, location);
  });

  test("stopping the remembered workspace on the open dashboard marks Back stopped without a reload", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    const location = await openNotes(hub, page);
    await leaveThroughFooter(page, "Hub dashboard");
    await expect(back(page)).toHaveAccessibleName("Back to atlas · NOTES.md");
    const sameDocument = await markDocument(page);

    await page.locator('.row[data-workspace="atlas"]').getByRole("button", { name: "Stop atlas", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Stop workspace", exact: true }).click();
    await expect(back(page)).toHaveAccessibleName("Back to atlas · NOTES.md (stopped)");
    await expect(back(page).locator("[data-hub-return-stopped]")).toBeVisible();
    await expect(back(page)).toHaveAttribute("href", location);
    expect(await sameDocument()).toBe(true);
  });

  test("a Hub read that fails, by an error answer or no answer, keeps Back as the last good read showed it", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    const location = await openNotes(hub, page);
    await leaveThroughFooter(page, "Hub dashboard");
    await expect(back(page)).toHaveAccessibleName("Back to atlas · NOTES.md");

    const hubState = (url: URL) => url.pathname === "/api/hub/state";
    for (const failure of ["error answer", "no answer"] as const) {
      const failRead = (route: Route) => failure === "error answer"
        ? route.fulfill({ status: 503, body: "busy" })
        : route.abort("internetdisconnected");
      await page.route(hubState, failRead);
      // A phone waking before its network is up: back in view, the bar reads
      // again. Resolves once every read that started has been handled.
      const reads = await page.evaluate(async () => {
        const original = window.fetch;
        const started: Promise<unknown>[] = [];
        window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
          const answer = original.call(window, input, init);
          if (String(input).endsWith("/api/hub/state")) started.push(answer);
          return answer;
        }) as typeof fetch;
        try {
          Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
          document.dispatchEvent(new Event("visibilitychange"));
        } finally {
          window.fetch = original;
        }
        await Promise.allSettled(started);
        await new Promise(resolve => setTimeout(resolve, 0));
        return started.length;
      });
      expect(reads, `the bar read the Hub again (${failure})`).toBeGreaterThan(0);
      await expect(back(page), failure).toBeVisible();
      await expect(back(page)).toHaveAccessibleName("Back to atlas · NOTES.md");
      await page.unroute(hubState, failRead);
    }

    await back(page).click();
    await expectNotesRestored(hub, page, location);
  });

  test("removing the remembered workspace on the open dashboard hides Back without a reload", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    const folder = await mkdtemp(path.join(os.tmpdir(), "uatu-e2e-removed-"));
    try {
      const id = await registerFolder(hub, page, folder);
      const name = path.basename(folder);
      await openSession(hub, page, `/s/${encodeURIComponent(id)}/`);
      await leaveThroughFooter(page, "Hub dashboard");
      await expect(back(page)).toHaveAccessibleName(`Back to ${name}`);
      const sameDocument = await markDocument(page);

      // Stopped first, as the dashboard only removes a stopped workspace.
      await page.locator(`.row[data-workspace="${id}"]`).getByRole("button", { name: `Stop ${name}`, exact: true }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Stop workspace", exact: true }).click();
      await expect(back(page)).toHaveAccessibleName(`Back to ${name} (stopped)`);
      await chooseMore(page.locator(`[data-repository="${id}"]`), "Remove from UatuCode");
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: "Remove from UatuCode", exact: true }).click();
      await expect(back(page)).toHaveCount(0);
      for (const control of await controls(page).all()) await expect(control).toBeHidden();
      expect(await sameDocument()).toBe(true);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  test("another Hub user signed in on the same browser has a Back of their own", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    const location = await openNotes(hub, page);
    await leaveThroughFooter(page, "Hub dashboard");
    await expect(back(page)).toHaveAccessibleName("Back to atlas · NOTES.md");

    // The second user, on the same device: nothing of the first user's.
    await signOut(page);
    await signIn(page, { ...hub, user: hub.otherUser! });
    await expect(page.locator(".hub-nav")).toBeVisible();
    await expectNoBack(page);
    await openSession(hub, page, "/s/beacon/");
    await leaveThroughFooter(page, "Hub dashboard");
    await expect(back(page)).toHaveAccessibleName("Back to beacon · NOTES.md");

    // The first user again: their own location, untouched.
    await signOut(page);
    await signIn(page, hub);
    await expect(back(page)).toHaveAccessibleName("Back to atlas · NOTES.md");
    await back(page).click();
    await expectNotesRestored(hub, page, location);
  });

  test("a stopped workspace says so, and going back offers Start, which lands on the same location", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    const location = await openNotes(hub, page);
    await leaveThroughFooter(page, "Hub dashboard");
    const stop = await page.evaluate(async () => (await fetch("/api/hub/sessions/atlas/stop", { method: "POST" })).ok);
    expect(stop).toBe(true);
    await page.reload();

    await expect(back(page)).toHaveAccessibleName("Back to atlas · NOTES.md (stopped)");
    await expect(back(page).locator("[data-hub-return-stopped]")).toHaveText("Stopped");
    await back(page).click();
    await expect(page.getByRole("heading", { name: "Workspace not running" })).toBeVisible();
    await page.getByRole("button", { name: "Start" }).click();
    await expectNotesRestored(hub, page, location);
  });

  test("a workspace forgotten since shows no Back control, nor does another folder given its slug", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    // Two folders with one basename: the second registration is minted the
    // slug the first one's forget freed.
    const parents = [await mkdtemp(path.join(os.tmpdir(), "uatu-e2e-gone-")), await mkdtemp(path.join(os.tmpdir(), "uatu-e2e-reused-"))];
    const name = `reused-${Date.now().toString(36)}`;
    const [first, second] = parents.map(parent => path.join(parent, name));
    try {
      for (const folder of [first!, second!]) await mkdir(folder);
      const id = await registerFolder(hub, page, first!);
      await openSession(hub, page, `/s/${encodeURIComponent(id)}/`);
      await leaveThroughFooter(page, "Hub dashboard");
      await expect(back(page)).toHaveAccessibleName(`Back to ${name}`);

      const forgotten = await page.evaluate(async id => {
        const stop = await fetch(`/api/hub/sessions/${encodeURIComponent(id)}/stop`, { method: "POST" });
        const forget = await fetch(`/api/hub/workspaces/${encodeURIComponent(id)}/forget`, { method: "POST" });
        return stop.ok && forget.ok;
      }, id);
      expect(forgotten).toBe(true);
      await page.reload();
      await expect(page.locator(".hub-nav")).toBeVisible();
      await expectNoBack(page);

      // Another folder takes the freed slug: Back would lead into a
      // workspace the reader never had open, so there is none.
      expect(await registerFolder(hub, page, second!)).toBe(id);
      await page.reload();
      await expect(page.locator(".hub-nav")).toBeVisible();
      await expectNoBack(page);
      await page.evaluate(async id => { await fetch(`/api/hub/sessions/${encodeURIComponent(id)}/stop`, { method: "POST" }); }, id);
      await forgetHubWorkspace(page, id);
    } finally {
      for (const parent of parents) await rm(parent, { recursive: true, force: true });
    }
  });

  test("a workspace whose folder went missing on disk shows no Back control", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    const parent = await mkdtemp(path.join(os.tmpdir(), "uatu-e2e-missing-"));
    const name = `missing-${Date.now().toString(36)}`;
    const folder = path.join(parent, name);
    let id: string | undefined;
    try {
      await mkdir(folder);
      id = await registerFolder(hub, page, folder);
      await openSession(hub, page, `/s/${encodeURIComponent(id)}/`);
      await leaveThroughFooter(page, "Hub dashboard");
      await expect(back(page)).toHaveAccessibleName(`Back to ${name}`);

      // Still registered at the remembered folder, but the folder is gone.
      expect((await page.request.post(`${hub.origin}/api/hub/sessions/${encodeURIComponent(id)}/stop`)).ok()).toBe(true);
      await rm(folder, { recursive: true, force: true });
      await page.reload();
      await expect(page.locator(`.row[data-workspace="${id}"]`)).toContainText("Missing");
      await expectNoBack(page);
    } finally {
      if (id) await forgetHubWorkspace(page, id);
      await rm(parent, { recursive: true, force: true });
    }
  });

  test("a stopped session page going into the background never overwrites Back; back in view it remembers its location again", async ({ hub, hubContext }) => {
    const stoppedTab = await hubContext.newPage();
    expect((await stoppedTab.request.post(`${hub.origin}/api/hub/sessions/beacon/stop`)).ok()).toBe(true);
    try {
      await stoppedTab.goto(`${hub.origin}/s/beacon/NOTES.md`);
      await expect(stoppedTab.locator("#stopped-start")).toBeVisible();
      const settings = await hubContext.newPage();
      await settings.goto(`${hub.origin}/settings`);
      await expect(back(settings)).toHaveAccessibleName("Back to beacon · NOTES.md (stopped)");

      // atlas in another tab is the newer location; the stopped page then
      // going into the background writes nothing over it.
      const atlas = await hubContext.newPage();
      await openNotes(hub, atlas);
      await expect(back(settings)).toHaveAccessibleName("Back to atlas · NOTES.md");
      await setVisibility(stoppedTab, "hidden");
      expect(await settings.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("uatu.hub.return-v1:"))
        .map(key => (JSON.parse(localStorage.getItem(key)!) as { href: string }).href))).toEqual(["/s/atlas/NOTES.md"]);
      await expect(back(settings)).toHaveAccessibleName("Back to atlas · NOTES.md");

      // Back at the front, the stopped page is where the reader is again.
      await setVisibility(stoppedTab, "visible");
      await expect(back(settings)).toHaveAccessibleName("Back to beacon · NOTES.md (stopped)");
      await expect(back(settings)).toHaveAttribute("href", "/s/beacon/NOTES.md");
    } finally {
      await stoppedTab.request.post(`${hub.origin}/api/hub/sessions/beacon/start`);
    }
  });

  test("a stale tab whose slug was reused for another folder never overwrites Back with the replacement", async ({ hub, hubContext }) => {
    const staleTab = await hubContext.newPage();
    const otherTab = await hubContext.newPage();
    const name = `stale-${Date.now().toString(36)}`;
    const parents = await Promise.all([1, 2].map(i => mkdtemp(path.join(os.tmpdir(), `uatu-e2e-stale-${i}-`))));
    const [first, second] = parents.map(parent => path.join(parent, name));
    try {
      for (const folder of [first!, second!]) await mkdir(folder);
      await writeFile(path.join(first!, "NOTES.adoc"), "= First\n\nRead <<_section,Jump>>.\n\n== Section\n\nContent.\n");
      const id = await registerFolder(hub, otherTab, first!);
      await openSession(hub, staleTab, `/s/${encodeURIComponent(id)}/NOTES.adoc`);
      await expect(staleTab.locator("#preview-path")).toHaveText("NOTES.adoc");
      const sameDoc = await markDocument(staleTab);

      // Another tab forgets the first registration and gives its slug to a
      // different folder (left stopped so the stale tab keeps its rendered
      // document on screen).
      const forgotten = await otherTab.evaluate(async id => {
        const stop = await fetch(`/api/hub/sessions/${encodeURIComponent(id)}/stop`, { method: "POST" });
        const forget = await fetch(`/api/hub/workspaces/${encodeURIComponent(id)}/forget`, { method: "POST" });
        return stop.ok && forget.ok;
      }, id);
      expect(forgotten).toBe(true);
      await otherTab.goto(`${hub.origin}/`);
      expect(await registerHubFolder(otherTab, second!)).toBe(id);

      // Opening the switcher in the stale tab refreshes its workspace list
      // with the replacement, then following an already-rendered heading link
      // triggers setSessionUrl / rememberHubLocation in-app.
      const refreshed = staleTab.waitForResponse(res => res.url().endsWith("/api/hub/state") && res.ok());
      await openWorkspaceSwitcher(staleTab);
      await refreshed;
      await staleTab.keyboard.press("Escape");
      await staleTab.locator("#preview").getByRole("link", { name: "Jump", exact: true }).click();
      await expect(staleTab).toHaveURL(/NOTES\.adoc#.*_section$/);
      expect(await sameDoc()).toBe(true);

      await otherTab.goto(`${hub.origin}/`);
      await expect(otherTab.locator(".hub-nav")).toBeVisible();
      await expectNoBack(otherTab);
      await forgetHubWorkspace(otherTab, id);
    } finally {
      await staleTab.close();
      await otherTab.close();
      for (const parent of parents) await rm(parent, { recursive: true, force: true });
    }
  });

  test("a slug reused before the page's first Hub read never writes Back for the replacement", async ({ hub, hubContext }) => {
    const staleTab = await hubContext.newPage();
    const otherTab = await hubContext.newPage();
    const name = `early-${Date.now().toString(36)}`;
    const parents = await Promise.all([1, 2].map(i => mkdtemp(path.join(os.tmpdir(), `uatu-e2e-early-${i}-`))));
    const [first, second] = parents.map(parent => path.join(parent, name));
    try {
      for (const folder of [first!, second!]) await mkdir(folder);
      await writeFile(path.join(first!, "NOTES.adoc"), "= First\n\nRead <<_section,Jump>>.\n\n== Section\n\nContent.\n");
      const id = await registerFolder(hub, otherTab, first!);

      // The stale tab's Hub reads wait until the slug has been reused, so
      // its first list answer already names the replacement folder; only
      // the folder the HTML was served for (uatu-hub-path) tells them apart.
      let releaseReads!: () => void;
      const reuse = new Promise<void>(resolve => { releaseReads = resolve; });
      let firstReadHeld!: () => void;
      const held = new Promise<void>(resolve => { firstReadHeld = resolve; });
      await staleTab.route("**/api/hub/state", async route => {
        firstReadHeld();
        await reuse;
        await route.continue();
      });
      await openSession(hub, staleTab, `/s/${encodeURIComponent(id)}/NOTES.adoc`);
      await expect(staleTab.locator("#preview-path")).toHaveText("NOTES.adoc");
      await held;
      await expect(staleTab.locator("#hub-control .hub-toggle-button")).toBeHidden();

      const forgotten = await otherTab.evaluate(async id => {
        const stop = await fetch(`/api/hub/sessions/${encodeURIComponent(id)}/stop`, { method: "POST" });
        const forget = await fetch(`/api/hub/workspaces/${encodeURIComponent(id)}/forget`, { method: "POST" });
        return stop.ok && forget.ok;
      }, id);
      expect(forgotten).toBe(true);
      await otherTab.goto(`${hub.origin}/`);
      expect(await registerHubFolder(otherTab, second!)).toBe(id);

      releaseReads();
      await expect(staleTab.locator("#hub-control .hub-toggle-button")).toBeVisible();
      // An in-app move would remember the location if the page tracked it.
      await staleTab.locator("#preview").getByRole("link", { name: "Jump", exact: true }).click();
      await expect(staleTab).toHaveURL(/NOTES\.adoc#.*_section$/);

      await otherTab.goto(`${hub.origin}/`);
      await expect(otherTab.locator(".hub-nav")).toBeVisible();
      await expectNoBack(otherTab);
      await forgetHubWorkspace(otherTab, id);
    } finally {
      await staleTab.close();
      await otherTab.close();
      for (const parent of parents) await rm(parent, { recursive: true, force: true });
    }
  });

  test("opening a stopped workspace directly updates Back before navigating to the dashboard", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    const stopped = await page.request.post(`${hub.origin}/api/hub/sessions/beacon/stop`);
    expect(stopped.ok()).toBe(true);
    try {
      await page.goto(`${hub.origin}/s/beacon/NOTES.md`);
      await expect(page.locator("#stopped-start")).toBeVisible();
      await page.getByRole("link", { name: "Dashboard", exact: true }).click();
      await expect(page).toHaveURL(/\/$/);
      await expect(back(page)).toHaveAccessibleName("Back to beacon · NOTES.md (stopped)");
      await expect(back(page)).toHaveAttribute("href", "/s/beacon/NOTES.md");
    } finally {
      await page.request.post(`${hub.origin}/api/hub/sessions/beacon/start`);
    }
  });

  test("a valid session URL without a trailing slash (commit query) is remembered and restored by Back", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    const atlas = hub.workspaces.find(workspace => workspace.id === "atlas")!;
    const sha = (await execFileAsync("git", ["-C", atlas.path, "rev-parse", "HEAD"])).stdout.trim();
    expect(sha).toMatch(/^[0-9a-f]{7,}$/);
    const slashless = `/s/atlas?repository=atlas&commit=${encodeURIComponent(sha)}`;
    await openSession(hub, page, slashless);
    await leaveThroughFooter(page, "Hub dashboard");
    await expect(back(page)).toHaveAccessibleName(`Back to atlas · commit ${sha.slice(0, 7)}`);
    await expect(back(page)).toHaveAttribute("href", slashless);
    await back(page).click();
    await expect(page).toHaveURL(new RegExp(`/s/atlas\\?repository=atlas&commit=${sha}`));
  });

  test("removing the remembered workspace's folder on Add workspace hides Back without a reload", async ({ hub, hubContext }) => {
    const page = await hubContext.newPage();
    const parent = await mkdtemp(path.join(os.tmpdir(), "uatu-e2e-folder-"));
    const name = `removed-${Date.now().toString(36)}`;
    const folder = path.join(parent, name);
    try {
      await mkdir(folder);
      const id = await registerFolder(hub, page, folder);
      await openSession(hub, page, `/s/${encodeURIComponent(id)}/`);
      // Add workspace browses the folder's parent: its listing is the real
      // one for that path.
      await page.route(url => url.pathname === "/api/hub/browse" && !url.searchParams.has("path"), async route => {
        await route.fulfill({ response: await route.fetch({ url: `${hub.origin}/api/hub/browse?path=${encodeURIComponent(parent)}` }) });
      });
      // This test Hub serves no folder mutations: the removal stands in for
      // the real one, which stops and unregisters the workspace in the
      // folder, then deletes the folder.
      await page.route(url => url.pathname === "/api/hub/folders/remove", async route => {
        expect((await page.request.post(`/api/hub/sessions/${encodeURIComponent(id)}/stop`)).ok()).toBe(true);
        expect((await page.request.post(`/api/hub/workspaces/${encodeURIComponent(id)}/forget`)).ok()).toBe(true);
        await rm(folder, { recursive: true, force: true });
        await route.fulfill({ json: { path: folder } });
      });
      await page.goto(`${hub.origin}/clone`);
      await expect(back(page)).toHaveAccessibleName(`Back to ${name}`);
      const sameDocument = await markDocument(page);

      await page.getByRole("button", { name: `More actions for ${name}`, exact: true }).click();
      await page.getByRole("menuitem", { name: "Remove folder", exact: true }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Remove folder", exact: true }).click();
      await expect(page.getByRole("button", { name: `More actions for ${name}`, exact: true })).toHaveCount(0);
      await expect(back(page)).toHaveCount(0);
      for (const control of await controls(page).all()) await expect(control).toBeHidden();
      expect(await sameDocument()).toBe(true);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark" });

  test("a pinned 44px row on the dashboard and on Settings reached through the switcher, and a tap reopens the document", async ({ hub, hubContext }, testInfo) => {
    const page = await hubContext.newPage();
    const location = await openNotes(hub, page);
    await leaveThroughFooter(page, "Hub dashboard", true);

    const row = back(page);
    await expect(row).toHaveCount(1);
    await expect(row).toHaveAccessibleName("Back to atlas · NOTES.md");
    // The top of the page: above the brand header, the screen's full width.
    const rowBox = (await row.boundingBox())!;
    const headerBox = (await page.locator(".hub-header").boundingBox())!;
    expect(rowBox.y + rowBox.height).toBeLessThanOrEqual(headerBox.y);
    expect(rowBox.y).toBeLessThan(20);
    expect(rowBox.width).toBeGreaterThan(330);
    expect(rowBox.x + rowBox.width).toBeLessThanOrEqual(390);
    await expectTouchTarget(row, "Back row");
    await expectPinnedInView(page);
    await captureScreenshot(page, testInfo, "hub-return-dashboard-phone");
    await tapCentre(page, row);
    await expectNotesRestored(hub, page, location);

    // Settings through the switcher's footer: at its top, Notifications in
    // view; a link to one of its panes leaves the row pinned above the pane.
    await leaveThroughFooter(page, "Settings", true);
    await expectSettingsAtTop(page);
    await expectPinnedInView(page);
    await page.goto(`${page.url()}#personal-chat-preferences-pane`);
    await expectAnchoredBelowBar(page);
    await expect(row).toHaveAccessibleName("Back to atlas · NOTES.md");
    expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await captureScreenshot(page, testInfo, "hub-return-settings-phone");
    await tapCentre(page, row);
    await expectNotesRestored(hub, page, location);
  });
});
