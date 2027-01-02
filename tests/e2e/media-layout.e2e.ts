import type { APIRequestContext, Page, TestInfo } from "@playwright/test";
import { promises as fs } from "node:fs";
import { test as base, expect } from "./fixtures";
import { withEngineBrowsers, attachPageDiagnosticsOnFailure } from "./page-diagnostics";
import { workspacePath } from "./config";
import { mp4Fixture, wavFixture } from "./media-fixtures";
import { fillFilesQuery } from "./tree-helpers";
import { captureScreenshot, saveEvidence } from "./evidence";
import { DUO, moveToDisplay, onDisplay, underInsets, usableArea } from "./foldable-helpers";
import { treeRow } from "./tree-helpers";
import { openChatPanel } from "./chat-helpers";

const test = withEngineBrowsers(base);
attachPageDiagnosticsOnFailure(test);
test.afterEach(async ({ request }) => { await request.post("/__e2e/reset"); });

async function boot(page: Page, request: APIRequestContext, mode: "touch" | "desktop", audio = false) {
  await request.post("/__e2e/reset", { data: { follow: false, extras: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`row-${String(i).padStart(3, "0")}.md`, `# Row ${i}`])) } });
  await request.post("/__e2e/chat", { data: { action: "seed", title: "Media layout", items: [{ id: "hello", type: "user_message", createdAt: 1, text: "A retained conversation" }] } });
  const credential = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string; enabled: boolean };
  const filename = audio ? "media-layout.wav" : "media-layout.mp4";
  await fs.writeFile(workspacePath(filename), audio ? wavFixture(20) : mp4Fixture());
  await page.addInitScript(({ mode, size }) => {
    localStorage.setItem("uatu:presentation:v1:%2F:uatu:ui-mode", mode);
    const viewport = Object.assign(new EventTarget(), { ...size, offsetTop: 0, offsetLeft: 0, scale: 1 });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
  }, { mode, size: page.viewportSize()! });
  await page.goto(`/?t=${encodeURIComponent(credential.token)}`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  if (mode === "touch") await page.locator("#touch-tab-files").click();
  await expect(treeRow(page, filename)).toBeVisible();
  await page.locator("#files-pane-filter-recent").click();
  await fillFilesQuery(page, filename);
  await page.locator(`#recent-files button[data-path="${filename}"]`).click();
  await expect(page.locator(".media-preview")).toBeVisible();
  await expect(page.locator("audio, video")).toHaveCount(1);
  await expect.poll(() => page.locator("audio, video").evaluate((node: HTMLMediaElement) => Number.isFinite(node.duration) && node.duration > 2)).toBe(true);
  await page.locator(".media-preview").getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(() => page.locator("audio, video").evaluate((node: HTMLMediaElement) => !node.paused)).toBe(true);
  await page.locator("#media-dock").getByRole("button", { name: "Pause", exact: true }).click();
  await page.locator("audio, video").evaluate((node: HTMLMediaElement) => { (window as any).__layoutMedia = node; node.currentTime = 1.25; });
  await expect.poll(() => page.locator("audio, video").evaluate((node: HTMLMediaElement) => node.currentTime)).toBeGreaterThan(1);
  return credential;
}

/**
 * Seek and wait for it to land. The dock moves the media element between its
 * preview and docked homes, and WebKit drops a seek that is still in flight
 * when the element moves, leaving the position of the seek before it.
 */
async function seekTo(page: Page, time: number) {
  const media = page.locator("audio, video");
  await expect.poll(() => media.evaluate((node: HTMLMediaElement) => node.seeking)).toBe(false);
  await media.evaluate((node: HTMLMediaElement, time) => { node.currentTime = time; }, time);
  await expect.poll(() => media.evaluate((node: HTMLMediaElement, time) => !node.seeking && Math.abs(node.currentTime - time) < 0.05, time)).toBe(true);
}

async function sameMedia(page: Page) {
  await expect(page.locator("audio, video")).toHaveCount(1);
  expect(await page.locator("audio, video").evaluate(node => node === (window as any).__layoutMedia)).toBe(true);
  expect(await page.locator("audio, video").evaluate((node: HTMLMediaElement) => node.currentTime)).toBeCloseTo(1.25, 1);
}

async function metrics(page: Page) {
  return page.evaluate(() => {
    const rect = (selector: string) => {
      const node = document.querySelector(selector)!;
      const r = node.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height };
    };
    return { dock: rect("#media-dock"), shell: rect(".app-shell"),
      viewport: { top: visualViewport!.offsetTop, bottom: visualViewport!.height + visualViewport!.offsetTop },
      reservation: parseFloat(document.documentElement.style.getPropertyValue("--media-dock-height")) };
  });
}

async function viewport(page: Page, height: number, top = 0) {
  await page.evaluate(({ height, top }) => {
    Object.assign(window.visualViewport!, { width: innerWidth, height, offsetTop: top });
    window.visualViewport!.dispatchEvent(new Event("resize"));
    window.visualViewport!.dispatchEvent(new Event("scroll"));
  }, { height, top });
}

/** What iOS reports for a screen with `keyboard` pixels covered at `scale`,
 *  panned to `top`: the visible rectangle in magnified pixels. */
async function zoomedViewport(page: Page, scale: number, keyboard: number, top: number) {
  await page.evaluate(({ scale, keyboard, top }) => {
    Object.assign(window.visualViewport!, { scale, width: innerWidth / scale, height: (innerHeight - keyboard) / scale, offsetTop: top });
    window.visualViewport!.dispatchEvent(new Event("resize"));
    window.visualViewport!.dispatchEvent(new Event("scroll"));
  }, { scale, keyboard, top });
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

async function dockFits(page: Page) {
  await expect.poll(async () => {
    const m = await metrics(page);
    return m.dock.top >= m.viewport.top - 1 && m.dock.bottom <= m.viewport.bottom + 1
      && Math.abs(m.reservation - m.dock.height) < 1;
  }).toBe(true);
  expect(await page.locator("#media-dock").evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
}

async function capturePhoneVideo(page: Page, info: TestInfo, name: string) {
  await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
  await sameMedia(page); await dockFits(page);
  const video = page.locator("#media-dock video");
  await expect(video).toBeInViewport({ ratio: 1 });
  await expect.poll(() => video.evaluate((node: HTMLVideoElement) =>
    node.videoWidth === 32 && node.videoHeight === 32 && node.readyState >= 2 && !node.seeking)).toBe(true);
  for (const tab of ["files", "preview", "chat", "terminal"]) {
    await expect(page.locator(`#touch-tab-${tab}`)).toBeInViewport({ ratio: 1 });
  }
  const dock = page.locator("#media-dock");
  for (const control of await dock.locator("button:visible, input[type=range]").all()) {
    await expect(control).toBeInViewport({ ratio: 1 });
  }
  const tabs = await page.locator("#touch-tab-bar").boundingBox();
  const player = await dock.boundingBox();
  expect(player!.y + player!.height).toBeLessThanOrEqual(tabs!.y + 1);
  await captureScreenshot(page, info, name);
}

for (const engine of ["chromium", "webkit"] as const) {
  for (const shape of [
    { name: "320 phone", size: { width: 320, height: 740 }, mode: "touch" as const },
    { name: "390 phone", size: { width: 390, height: 844 }, mode: "touch" as const },
    { name: "iPad", size: { width: 834, height: 1194 }, mode: "touch" as const },
    { name: "desktop", size: { width: 1280, height: 900 }, mode: "desktop" as const },
  ]) {
    test(`${engine} ${shape.name}: measured video dock, rotation, modes, last row and same element`, async ({ launchBrowser, request, baseURL }, testInfo) => {
      const browser = await launchBrowser(engine);
      const page = await browser.newPage({ baseURL, viewport: shape.size, hasTouch: true, isMobile: true });
      try {
        await boot(page, request, shape.mode);
        await dockFits(page);
        const slider = page.locator('#media-dock input[type="range"]');
        await expect.poll(() => slider.inputValue().then(Number)).toBeGreaterThan(1);
        await slider.focus();
        await slider.evaluate(node => { (window as any).__layoutSlider = node; });
        await page.locator("video").evaluate(node => { for (let i = 0; i < 5; i++) node.dispatchEvent(new Event("timeupdate")); });
        await expect(slider).toBeFocused();
        expect(await slider.evaluate(node => node === (window as any).__layoutSlider)).toBe(true);
        await slider.press("ArrowRight");
        await expect.poll(() => page.locator("video").evaluate((node: HTMLVideoElement) => node.currentTime)).toBeGreaterThan(1.25);
        await slider.blur();
        await seekTo(page, 1.25);
        if (shape.name === "390 phone") await page.locator("#touch-tab-files").click();
        if (shape.mode === "desktop") {
          await expect.poll(async () => {
            const m = await metrics(page);
            return Math.abs(m.shell.bottom - m.dock.top) < 1;
          }).toBe(true);
        }
        await page.locator("#media-dock").getByRole("button", { name: "Expand video", exact: true }).click();
        await expect(page.locator("#media-dock video")).toHaveCount(1);
        await expect(page.locator("#media-dock video")).toBeVisible();
        await dockFits(page); await sameMedia(page);
        const expanded = await metrics(page);
        if (shape.name === "390 phone") await capturePhoneVideo(page, testInfo, `${engine}-phone-video-expanded`);
        await page.locator("#media-dock").getByRole("button", { name: "Compact video", exact: true }).click();
        await expect.poll(async () => (await metrics(page)).dock.height).toBeLessThan(expanded.dock.height);
        if (shape.mode === "touch") {
          await page.locator("#media-dock").getByRole("button", { name: "Play", exact: true }).click();
          await page.locator("#touch-tab-files").click();
          await expect(page.locator("#media-dock video")).toHaveCount(1);
          await expect.poll(() => page.locator("video").evaluate((node: HTMLVideoElement) => !node.paused && node.currentTime > 1.4)).toBe(true);
          await page.locator("#media-dock").getByRole("button", { name: "Pause", exact: true }).click();
          await seekTo(page, 1.25);
        }
        if (shape.name === "390 phone") await capturePhoneVideo(page, testInfo, `${engine}-phone-video-compact`);
        await page.locator("#files-pane-filter-recent").click();
        await page.locator("#files-query-clear").click();
        const recent = page.locator("#recent-files");
        await recent.evaluate(node => { node.scrollTop = node.scrollHeight; });
        const last = recent.locator("button[data-path]").last();
        await expect(last).toBeVisible();
        await expect.poll(async () => {
          const row = await last.boundingBox(); const dock = await page.locator("#media-dock").boundingBox();
          return !!row && !!dock && row.y + row.height <= dock.y + 1;
        }).toBe(true);
        await sameMedia(page);
        await page.setViewportSize({ width: shape.size.height, height: shape.size.width });
        await viewport(page, shape.size.width);
        await dockFits(page); await sameMedia(page);
        // Exercise the real mode control rather than changing the CSS stamp.
        // The desktop shape is 900px wide here, where the rail has it.
        await page.locator("#ui-mode-toggle, #rail-ui-mode-toggle").filter({ visible: true }).click();
        await expect(page.locator("html")).toHaveAttribute("data-ui-mode", shape.mode === "touch" ? "desktop" : "touch");
        await dockFits(page); await sameMedia(page);
        await page.setViewportSize(shape.size); await viewport(page, shape.size.height);
        await dockFits(page); await sameMedia(page);
        if (shape.name !== "390 phone") await captureScreenshot(page, testInfo, `${engine}-${shape.name.replaceAll(" ", "-")}-dock`);
        await saveEvidence(testInfo, `${engine}-${shape.name.replaceAll(" ", "-")}-geometry.json`, JSON.stringify({ expanded, final: await metrics(page) }, null, 2));
        await page.locator("#media-dock").getByRole("button", { name: "Close player" }).click();
        await expect(page.locator("#media-dock")).toBeHidden();
        await expect(page.locator("audio, video")).toHaveCount(0);
      } finally { await browser.close(); }
    });
  }

  test(`${engine}: safe areas, keyboard, Chat composer and attached terminal reserve the audio dock separately`, async ({ launchBrowser, request, baseURL }, testInfo) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    if (engine === "chromium") await page.context().grantPermissions(["local-network-access"]);
    const diagnostics: string[] = [];
    page.on("console", message => { if (message.type() === "error") diagnostics.push(message.text().replace(/\?t=[^'"\s]+/g, "?[credentials]")); });
    page.on("websocket", socket => {
      socket.on("socketerror", error => diagnostics.push(`WebSocket error: ${error}`));
      socket.on("close", () => diagnostics.push("WebSocket closed"));
    });
    try {
      // Replace env() in bundled assets, as in the existing Chat layout suite.
      await page.route("**/*", async route => {
        if (!["stylesheet", "script", "document"].includes(route.request().resourceType())) return route.fallback();
        const response = await route.fetch();
        if (!/css|javascript|html/.test(response.headers()["content-type"] ?? "")) return route.fulfill({ response });
        const body = (await response.text()).replace(/env\(\s*safe-area-inset-(top|right|bottom|left)\s*(,[^()]*(\([^()]*\))?[^()]*)?\)/g, (_match, edge) => edge === "bottom" ? "34px" : edge === "top" ? "24px" : "0px");
        await route.fulfill({ response, body });
      });
      const credential = await boot(page, request, "touch", true);
      await page.locator("#touch-tab-chat").click();
      await expect(page.locator("#chat-composer")).toBeVisible();
      await dockFits(page);
      const normal = await metrics(page);
      expect(normal.dock.bottom).toBeCloseTo(844 - 90, 0);
      await page.locator("#chat-input").fill("A draft while auditioning");
      await viewport(page, 500, 30);
      await dockFits(page);
      await expect.poll(async () => {
        const composer = (await page.locator("#chat-composer").boundingBox())!;
        const dock = (await page.locator("#media-dock").boundingBox())!;
        return composer.y >= 30 && composer.y + composer.height <= dock.y + 1;
      }).toBe(true);
      await expect(page.locator("#chat-input")).toHaveValue("A draft while auditioning");
      await sameMedia(page);
      // The same keyboard under a zoomed, panned page: the dock sits where it
      // does unzoomed, above the keyboard, and returns when the keyboard
      // leaves with the zoom still in place.
      await viewport(page, 500, 0);
      await expect.poll(async () => (await metrics(page)).dock.bottom).toBeLessThanOrEqual(500);
      const aboveKeyboard = (await metrics(page)).dock;
      // With the composer still focused and nothing covered, the tab bar is
      // back and the dock sits on it.
      await viewport(page, 844);
      await expect.poll(async () => (await metrics(page)).dock.bottom).toBeCloseTo(844 - 90, 0);
      const uncovered = (await metrics(page)).dock;
      await zoomedViewport(page, 1.25, 344, 60);
      await expect.poll(async () => (await metrics(page)).dock).toEqual(aboveKeyboard);
      await zoomedViewport(page, 1.25, 0, 60);
      await expect.poll(async () => (await metrics(page)).dock).toEqual(uncovered);
      await page.evaluate(() => Object.assign(window.visualViewport!, { scale: 1 }));
      await sameMedia(page);
      await page.locator("#chat-input").blur(); await viewport(page, 844);
      await page.locator("#touch-tab-files").click();
      if (credential.enabled) {
        await page.locator("#touch-tab-terminal").click();
        await expect(page.locator(".terminal-pane[data-state='ready']")).toBeVisible();
        const session = await page.locator(".terminal-pane").first().getAttribute("data-session-id");
        await viewport(page, 500, 30);
        await expect.poll(async () => {
          const terminal = (await page.locator("#terminal-panel").boundingBox())!;
          const dock = (await page.locator("#media-dock").boundingBox())!;
          return terminal.y >= 30 && Math.abs(terminal.y + terminal.height - dock.y) < 2;
        }).toBe(true);
        await expect(page.locator(".terminal-pane[data-state='ready']")).toBeVisible();
        expect(await page.locator(".terminal-pane").first().getAttribute("data-session-id")).toBe(session);
        const terminal = page.locator(".xterm-screen").first();
        const box = (await terminal.boundingBox())!;
        expect(box.height).toBeGreaterThan(20);
        expect(box.y + box.height).toBeLessThanOrEqual((await page.locator("#media-dock").boundingBox())!.y + 1);
      } else testInfo.annotations.push({ type: "terminal", description: "PTY backend unavailable" });
      await sameMedia(page); await dockFits(page);
      await captureScreenshot(page, testInfo, `${engine}-media-keyboard`);
      await saveEvidence(testInfo, `${engine}-media-keyboard.json`, JSON.stringify({ normal, keyboard: await metrics(page), terminal: credential.enabled }, null, 2));
    } finally {
      await saveEvidence(testInfo, `${engine}-terminal-diagnostics.txt`, diagnostics.join("\n"));
      await browser.close();
    }
  });
}

// Touch mode's split view (touch-split-view): the player is docked under
// both panes, beside a rail or above the bottom bar, and an expanded video
// takes its room from both.
for (const engine of ["chromium", "webkit"] as const) {
  test(`${engine}: a switch to touch layout that lands in a split leaves the picture in Preview`, async ({ launchBrowser, request, baseURL }) => {
    const browser = await launchBrowser(engine);
    const display = DUO.unfoldedLandscape;
    const page = await browser.newPage({ baseURL, viewport: display.viewport, hasTouch: true, isMobile: true });
    try {
      await request.post("/__e2e/reset", { data: { follow: false } });
      await request.post("/__e2e/chat", { data: { action: "seed", title: "Media layout", items: [{ id: "hello", type: "user_message", createdAt: 1, text: "A retained conversation" }] } });
      await fs.writeFile(workspacePath("mode-switch.mp4"), mp4Fixture());
      const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
      await onDisplay(page, display);
      await page.addInitScript(() => { localStorage.setItem("uatu:presentation:v1:%2F:uatu:ui-mode", "desktop"); });
      await page.goto(`/?t=${encodeURIComponent(token)}`);
      await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
      await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
      await treeRow(page, "mode-switch.mp4").click();
      await expect(page.locator(".media-preview")).toBeVisible();
      await expect.poll(() => page.locator("video").evaluate((node: HTMLMediaElement) => Number.isFinite(node.duration) && node.duration > 2)).toBe(true);
      await page.locator(".media-preview").getByRole("button", { name: "Play", exact: true }).click();
      await expect.poll(() => page.locator("video").evaluate((node: HTMLMediaElement) => !node.paused)).toBe(true);
      const picture = page.locator(".media-preview video");
      await expect(picture).toBeVisible();
      await picture.evaluate(node => { (window as unknown as { __modeMedia: Element }).__modeMedia = node; });
      // The reader was last working in the open Chat panel, so touch layout lands on Chat.
      await openChatPanel(page);
      await page.locator("#chat-input").click();
      await page.locator("#ui-mode-toggle").click();
      await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
      await expect(page.locator("html")).toHaveAttribute("data-active-tab", "chat");
      // Chat beside Preview: the pane is on screen, and the picture is still in it.
      await expect(page.locator("html")).toHaveAttribute("data-split", "side");
      await expect(picture).toBeVisible();
      await expect(page.locator("#media-dock video")).toHaveCount(0);
      await expect(page.locator("video")).toHaveCount(1);
      await expect.poll(() => page.locator("video").evaluate((node: HTMLMediaElement) => node === (window as unknown as { __modeMedia: Element }).__modeMedia && !node.paused)).toBe(true);
    } finally { await browser.close(); }
  });

  test(`${engine}: with the split turned off, Preview's own tab takes the picture back from the dock`, async ({ launchBrowser, request, baseURL }) => {
    const browser = await launchBrowser(engine);
    const display = DUO.unfoldedLandscape;
    const page = await browser.newPage({ baseURL, viewport: display.viewport, hasTouch: true, isMobile: true });
    try {
      await request.post("/__e2e/reset", { data: { follow: false } });
      await fs.writeFile(workspacePath("own-tab.mp4"), mp4Fixture());
      const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
      await onDisplay(page, display);
      await page.goto(`/?t=${encodeURIComponent(token)}`);
      await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
      await page.locator("#touch-tab-files").click();
      await expect(page.locator("html")).toHaveAttribute("data-split", "side");
      await treeRow(page, "own-tab.mp4").click();
      await expect(page.locator(".media-preview")).toBeVisible();
      await expect.poll(() => page.locator("video").evaluate((node: HTMLMediaElement) => Number.isFinite(node.duration) && node.duration > 2)).toBe(true);
      await page.locator(".media-preview").getByRole("button", { name: "Play", exact: true }).click();
      await expect.poll(() => page.locator("video").evaluate((node: HTMLMediaElement) => !node.paused)).toBe(true);
      const picture = page.locator(".media-preview video");
      await expect(picture).toBeVisible();
      await picture.evaluate(node => { (window as unknown as { __ownTabMedia: Element }).__ownTabMedia = node; });
      const sameAndPlaying = () => page.locator("video").evaluate((node: HTMLMediaElement) => node === (window as unknown as { __ownTabMedia: Element }).__ownTabMedia && !node.paused);
      // The split turned off beside Files: Preview is gone and the dock holds the picture.
      await page.locator("#split-toggle").click();
      await expect(page.locator("html")).toHaveAttribute("data-split", "off");
      await expect(page.locator("#media-dock video")).toBeVisible();
      await expect.poll(sameAndPlaying).toBe(true);
      // Preview on its own tab shows the clip again, in its frame.
      await page.locator("#touch-tab-preview").click();
      await expect(picture).toBeVisible();
      await expect(page.locator("#media-dock video")).toHaveCount(0);
      await expect(page.locator("video")).toHaveCount(1);
      await expect.poll(sameAndPlaying).toBe(true);
      // And gives it up again when another tab takes the screen.
      await page.locator("#touch-tab-files").click();
      await expect(page.locator("#media-dock video")).toBeVisible();
      await expect.poll(sameAndPlaying).toBe(true);
    } finally { await browser.close(); }
  });

  test(`${engine}: in a split the player takes its room from both panes, compact and expanded`, async ({ launchBrowser, request, baseURL }, testInfo) => {
    const browser = await launchBrowser(engine);
    let display = DUO.unfoldedLandscape;
    const page = await browser.newPage({ baseURL, viewport: display.viewport, hasTouch: true, isMobile: true });
    const rect = (selector: string) => page.locator(selector).first().evaluate(node => {
      const box = node.getBoundingClientRect();
      return { left: box.left, top: box.top, right: box.right, bottom: box.bottom, height: box.height };
    });
    const dock = page.locator("#media-dock");
    try {
      await request.post("/__e2e/reset", { data: { follow: false } });
      await fs.writeFile(workspacePath("split-layout.mp4"), mp4Fixture());
      // The clip is served to the session's credential, which the token carries.
      const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
      await onDisplay(page, display);
      await page.goto(`/?t=${encodeURIComponent(token)}`);
      await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
      await page.locator("#touch-tab-files").click();
      await expect(page.locator("html")).toHaveAttribute("data-split", "side");
      // A pick from Files shows the clip in the Preview pane and leaves Files in front.
      await treeRow(page, "split-layout.mp4").click();
      await expect(page.locator(".media-preview")).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("data-active-tab", "files");
      await expect.poll(() => page.locator("video").evaluate((node: HTMLMediaElement) => Number.isFinite(node.duration) && node.duration > 2)).toBe(true);
      await page.locator(".media-preview").getByRole("button", { name: "Play", exact: true }).click();
      await expect.poll(() => page.locator("video").evaluate((node: HTMLMediaElement) => !node.paused)).toBe(true);
      // The picture plays in the Preview pane, which is on screen beside Files.
      const picture = page.locator(".media-preview video");
      await expect(picture).toBeVisible();
      const pane = await rect(".preview-shell");
      const shown = await rect(".media-preview video");
      expect(shown.left).toBeGreaterThanOrEqual(pane.left);
      expect(shown.right).toBeLessThanOrEqual(pane.right + 0.5);
      await picture.evaluate(node => { (window as unknown as { __splitMedia: Element }).__splitMedia = node; });
      const sameAndPlaying = () => page.locator("video").evaluate((node: HTMLMediaElement) => node === (window as unknown as { __splitMedia: Element }).__splitMedia && !node.paused);
      // A tab change leaves it there: Preview is still beside the active tab.
      await page.locator("#touch-tab-chat").click();
      await expect(page.locator("#chat-surface")).toBeVisible();
      await expect(picture).toBeVisible();
      expect(await sameAndPlaying()).toBe(true);
      // Folded, Preview is gone and the dock takes the picture, still playing.
      await moveToDisplay(page, DUO.folded);
      await expect(page.locator("html")).toHaveAttribute("data-split", "off");
      await expect(page.locator("#media-dock video")).toBeVisible();
      await expect(page.locator("video")).toHaveCount(1);
      await expect.poll(sameAndPlaying).toBe(true);
      // Unfolded, the pane is back and so is the picture: the dock gives it up.
      await moveToDisplay(page, display);
      await expect(page.locator("html")).toHaveAttribute("data-split", "side");
      await expect(picture).toBeVisible();
      await expect(page.locator("#media-dock video")).toHaveCount(0);
      await expect.poll(sameAndPlaying).toBe(true);
      await page.locator("#touch-tab-files").click();
      await dock.getByRole("button", { name: "Pause", exact: true }).click();
      await expect(page.locator("video")).toHaveCount(1);

      // Beside the rail, under both panes.
      const fits = async (name: string) => {
        const area = usableArea(display);
        await expect.poll(async () => Math.abs((await rect(".sidebar")).bottom - (await rect("#media-dock")).top), name).toBeLessThan(1);
        const player = await rect("#media-dock");
        expect(player.left, name).toBe(0);
        expect(player.right, name).toBeCloseTo(area.right, 0);
        expect((await rect(".preview-shell")).bottom, name).toBeLessThanOrEqual(player.top + 0.5);
        expect(player.top, name).toBeGreaterThanOrEqual(area.top);
        for (const control of await dock.locator("button:visible, input[type=range]").all()) await expect(control, name).toBeInViewport({ ratio: 1 });
        expect(await underInsets(page, display), name).toEqual([]);
        return player;
      };
      const compact = await fits("side by side, compact");
      expect(compact.bottom).toBeCloseTo(usableArea(display).bottom, 0);
      await captureScreenshot(page, testInfo, `${engine}-split-video-compact`);

      await dock.getByRole("button", { name: "Expand video", exact: true }).click();
      await expect(page.locator("#media-dock video")).toBeVisible();
      await expect.poll(async () => (await rect("#media-dock")).height).toBeGreaterThan(compact.height + 100);
      const expanded = await fits("side by side, expanded");
      const video = await rect("#media-dock video");
      expect(video.right).toBeLessThanOrEqual(usableArea(display).right + 0.5);
      // Both panes keep room to work in above it.
      expect((await rect(".sidebar")).height).toBeGreaterThan(300);
      await captureScreenshot(page, testInfo, `${engine}-split-video-expanded`);
      await dock.getByRole("button", { name: "Compact video", exact: true }).click();
      await expect.poll(async () => (await rect("#media-dock")).height).toBeLessThan(expanded.height);

      // Rotated to portrait with the stacked split on: above the bottom bar, under the lower pane.
      display = DUO.unfoldedPortrait;
      await moveToDisplay(page, display);
      await expect(page.locator("html")).toHaveAttribute("data-split-roomy", "stacked");
      await page.locator("#split-toggle").click();
      await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
      const stacked = await fits("stacked");
      expect(stacked.bottom).toBeLessThanOrEqual((await rect("#touch-tab-bar")).top + 1);
      expect((await rect(".preview-shell")).bottom).toBeCloseTo(display.viewport.height / 2, 0);
      expect((await rect(".sidebar")).top).toBeCloseTo(display.viewport.height / 2, 0);
      await expect(page.locator("video")).toHaveCount(1);
      await captureScreenshot(page, testInfo, `${engine}-split-video-stacked`);

      // The divider goes down as far as leaves Files 320 px above the player, and no further.
      const handle = page.locator("#split-divider");
      await handle.focus();
      await page.keyboard.press("End");
      await expect.poll(async () => (await rect(".sidebar")).height).toBeCloseTo(320, 0);
      await fits("stacked, the divider at its lowest");
      expect((await rect("#split-divider")).bottom).toBeLessThan((await rect("#media-dock")).top);
      // Expanded, the player leaves under two panes of 320: they share what is
      // left, with the divider between them and above the player.
      await dock.getByRole("button", { name: "Expand video", exact: true }).click();
      await expect.poll(async () => (await rect("#media-dock")).height).toBeGreaterThan(stacked.height + 100);
      const tall = await fits("stacked, expanded");
      await expect.poll(async () => Math.abs((await rect(".sidebar")).height - (await rect(".preview-shell")).height)).toBeLessThan(1);
      const [upper, lower, line] = [await rect(".preview-shell"), await rect(".sidebar"), await rect("#split-divider")];
      expect(upper.height).toBeGreaterThan(150);
      expect(upper.bottom).toBeCloseTo(lower.top, 0);
      expect(lower.bottom).toBeCloseTo(tall.top, 0);
      expect((line.top + line.bottom) / 2).toBeCloseTo(lower.top, 0);
      expect(line.bottom).toBeLessThan(tall.top);
      // There is nowhere to move it to, and it says so. A key pressed on it
      // changes nothing, here or in the place it goes back to.
      await expect(handle).toBeVisible();
      await expect(handle).toHaveAttribute("aria-disabled", "true");
      await handle.focus();
      await page.keyboard.press("ArrowUp");
      await page.keyboard.press("Home");
      expect((await rect(".sidebar")).top).toBeCloseTo(lower.top, 0);
      await captureScreenshot(page, testInfo, `${engine}-split-video-stacked-expanded`);
      // Compact again, the divider is where it was left.
      await dock.getByRole("button", { name: "Compact video", exact: true }).click();
      await expect.poll(async () => (await rect(".sidebar")).height).toBeCloseTo(320, 0);

      // The platform reports a fold across the middle: a pane in each
      // segment, the divider on the hinge, the player under the lower one.
      const half = display.viewport.height / 2;
      await page.evaluate(([width, height]) => {
        const segments = [new DOMRect(0, 0, width, height), new DOMRect(0, height, width, height)];
        Object.defineProperty(window, "viewport", { configurable: true, value: { segments } });
        window.dispatchEvent(new Event("resize"));
      }, [display.viewport.width, half] as const);
      await expect(handle).toHaveAttribute("aria-disabled", "true");
      await expect.poll(async () => (await rect(".sidebar")).top).toBeCloseTo(half, 0);
      await fits("stacked on a fold");
      // Expanded, the player leaves under 320 px below the hinge. No pane
      // crosses a hinge, so Files has the room above the player to itself.
      await dock.getByRole("button", { name: "Expand video", exact: true }).click();
      await expect(page.locator("html")).toHaveAttribute("data-split", "off");
      await expect(page.locator(".preview-shell")).toBeHidden();
      await expect(page.locator("#split-toggle")).toHaveAttribute("aria-pressed", "true");
      await expect.poll(async () => Math.abs((await rect(".sidebar")).bottom - (await rect("#media-dock")).top)).toBeLessThan(1);
      expect((await rect(".sidebar")).top).toBeLessThan(half - 200);
      for (const control of await dock.locator("button:visible, input[type=range]").all()) await expect(control).toBeInViewport({ ratio: 1 });
      // Compact, the two panes are back on their sides of the hinge.
      await dock.getByRole("button", { name: "Compact video", exact: true }).click();
      await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
      await expect.poll(async () => (await rect(".sidebar")).top).toBeCloseTo(half, 0);
      expect((await rect(".preview-shell")).bottom).toBeCloseTo(half, 0);
    } finally { await browser.close(); }
  });
}
