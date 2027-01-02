import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test as baseTest } from "./fixtures";
import { attachPageDiagnosticsOnFailure, withEngineBrowsers } from "./page-diagnostics";
import { openChatPanel } from "./chat-helpers";
import { captureScreenshot, saveEvidence } from "./evidence";
import { focusOnNewShape } from "./keyboard-helpers";

const test = withEngineBrowsers(baseTest);

const LANDSCAPE = { width: 1194, height: 834 };
type Viewport = { width: number; height: number; offsetTop: number; offsetLeft: number; scale: number };

async function boot(page: Page, request: APIRequestContext, extraItems: readonly object[] = []) {
  await request.post("/__e2e/reset", { data: { extras: { "README.md": "# Viewport fixture\n\n" + "A paragraph of preview content.\n\n".repeat(100) } } });
  const seeded = await request.post("/__e2e/chat", { data: { action: "seed", title: "iPad viewport", items: [...Array.from({ length: 30 }, (_, index) => ({
    id: `message:${index}`, type: "user_message", createdAt: index, text: `Message ${index}: ${"content ".repeat(20)}`,
  })), ...extraItems] } }).then(response => response.json()) as { conversation: { id: string } };
  const credential = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string; enabled: boolean };
  await page.addInitScript(size => {
    localStorage.setItem("uatu:presentation:v1:%2F:uatu:ui-mode", "desktop");
    const viewport = Object.assign(new EventTarget(), { ...size, offsetTop: 0, offsetLeft: 0, scale: 1 });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
  }, LANDSCAPE);
  await page.goto(`/?t=${encodeURIComponent(credential.token)}`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await expect(page.locator("#preview h1")).toHaveText("Viewport fixture");
  await page.evaluate(() => {
    for (const [edge, value] of Object.entries({ top: 24, right: 0, bottom: 20, left: 0 })) document.documentElement.style.setProperty(`--device-safe-${edge}`, `${value}px`);
    window.dispatchEvent(new Event("resize"));
  });
  await expect(page.locator(".app-shell")).toHaveCSS("padding-top", "24px");
  await openChatPanel(page);
  await expect(page.locator("#chat-conversation-select")).toHaveValue(seeded.conversation.id);
  await page.locator("#chat-input").fill("Keep this iPad draft");
  return credential;
}

async function viewport(page: Page, values: Partial<Viewport>) {
  await page.evaluate(next => {
    Object.assign(window.visualViewport!, next);
    window.visualViewport!.dispatchEvent(new Event("resize"));
    window.visualViewport!.dispatchEvent(new Event("scroll"));
  }, values);
}

async function geometry(page: Page) {
  return page.evaluate(() => {
    const rect = (selector: string) => {
      const element = document.querySelector<HTMLElement>(selector)!;
      const box = element.getBoundingClientRect();
      return { top: box.top, bottom: box.bottom, left: box.left, right: box.right, height: box.height, width: box.width };
    };
    const vv = window.visualViewport!;
    return {
      viewport: { top: vv.offsetTop, height: vv.height, bottom: vv.offsetTop + vv.height },
      shell: rect(".app-shell"), sidebar: rect(".sidebar-header"), preview: rect(".preview-header"),
      chat: rect(".chat-header"), composer: rect("#chat-composer"), send: rect("#chat-send"),
      scrollY: window.scrollY,
      shellPosition: getComputedStyle(document.querySelector(".app-shell")!).position,
      composerBottomPadding: getComputedStyle(document.querySelector("#chat-composer")!).paddingBottom,
    };
  });
}

async function expectChromeFits(page: Page) {
  await expect.poll(async () => {
    const value = await geometry(page);
    if (Math.abs(value.shell.top - value.viewport.top) > 1 || Math.abs(value.shell.height - value.viewport.height) > 1) return "workspace has not adopted the current viewport";
    const minTop = Math.max(24, value.viewport.top);
    const bottomPadding = Math.max(0, 20 - Math.max(0, LANDSCAPE.height - value.viewport.bottom));
    const maxBottom = value.viewport.bottom - bottomPadding;
    for (const [name, box] of Object.entries({ sidebar: value.sidebar, preview: value.preview, chat: value.chat, composer: value.composer, send: value.send })) {
      if (box.height < 1) return `${name} is hidden`;
      if (box.top < minTop - 1 || box.bottom > maxBottom + 1) return `${name} is outside visible work area: ${JSON.stringify(value)}`;
    }
    return "fits";
  }).toBe("fits");
  await expect(page.locator("#chat-input")).toHaveValue("Keep this iPad draft");
}

attachPageDiagnosticsOnFailure(test);

for (const engine of ["chromium", "webkit"] as const) {
  test(`${engine} iPad desktop headers and composer fit accessory-bar and software-keyboard viewports`, async ({ launchBrowser, request, baseURL }, testInfo) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, viewport: LANDSCAPE, hasTouch: true, isMobile: true });
    try {
      testInfo.annotations.push({ type: "simulation", description: "Controlled safe-area and visual-viewport measurements; native iPad blur/keyboard still require physical verification." });
      await boot(page, request);
      await page.locator("#chat-input").blur();
      await expectChromeFits(page);
      const before = await geometry(page);
      await captureScreenshot(page, testInfo, `${engine}-ipad-desktop-before-focus`);
      await page.locator("#chat-input").focus();
      await viewport(page, { height: 790, offsetTop: 0 });
      await expectChromeFits(page);
      await expect(page.locator(".app-shell")).toHaveCSS("height", "790px");
      await expect(page.locator(".app-shell")).toHaveCSS("padding-bottom", "0px");
      const accessory = await geometry(page);
      expect(accessory.composerBottomPadding).toBe("8px");
      await captureScreenshot(page, testInfo, `${engine}-ipad-desktop-accessory-bar`);
      await viewport(page, { height: 460, offsetTop: 54 });
      await expectChromeFits(page);
      await page.locator(".preview-shell").evaluate(element => { element.scrollTop = 240; });
      await expectChromeFits(page);
      const software = await geometry(page);
      expect(software.scrollY).toBe(0);
      await viewport(page, { ...LANDSCAPE, offsetTop: 0 });
      await page.locator("#chat-input").blur();
      await expectChromeFits(page);
      const restored = await geometry(page);
      expect(restored.shell).toEqual(before.shell);
      await saveEvidence(testInfo, `${engine}-ipad-desktop-geometry.json`, JSON.stringify({ before, accessory, software, restored }, null, 2));
    } finally { await browser.close(); }
  });

  test(`${engine} iPad rotation and mode switches clear desktop geometry without losing drafts`, async ({ launchBrowser, request, baseURL }) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, viewport: LANDSCAPE, hasTouch: true, isMobile: true });
    try {
      await boot(page, request);
      await page.locator("#sidebar-collapse").click();
      await expect(page.locator("#rail-ui-mode-toggle")).toBeVisible();
      expect((await page.locator("#rail-ui-mode-toggle").boundingBox())!.y).toBeGreaterThanOrEqual(24);
      await page.locator("#chat-input").blur();
      await page.setViewportSize({ width: 834, height: 1194 });
      await viewport(page, { width: 834, height: 1194 });
      await expect(page.locator(".app-shell")).toHaveCSS("position", "fixed");
      // The same fixed shell in portrait: Preview scrolls, the page does not.
      await page.locator(".preview").evaluate(element => { element.scrollIntoView({ block: "end" }); });
      await expect.poll(() => page.locator(".preview-shell").evaluate(shell => shell.scrollTop)).toBeGreaterThan(0);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      await page.locator("#rail-ui-mode-toggle").click();
      await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
      expect(await page.locator("html").evaluate(element => element.style.getPropertyValue("--desktop-visual-height"))).toBe("");
      // Desktop geometry is gone. What is left is touch mode's own padding:
      // Preview clears the device's status area, 24 px here.
      await expect(page.locator(".app-shell")).toHaveCSS("padding-top", "24px");
      await page.locator("#touch-tab-chat").click();
      await expect(page.locator("#chat-input")).toHaveValue("Keep this iPad draft");
      // A keyboard needs a field: the display changed shape, so one is
      // believed only while something that takes text has focus.
      await focusOnNewShape(page);
      await viewport(page, { height: 650, offsetTop: 30 });
      await expect(page.locator("#chat-surface")).toHaveCSS("--chat-visual-height", "650px");
      await page.locator("#chat-input").blur();
      await page.setViewportSize(LANDSCAPE);
      await viewport(page, { ...LANDSCAPE, offsetTop: 0 });
      await page.locator("#touch-tab-files").click();
      await page.locator("#ui-mode-toggle").click();
      await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
      await expect(page.locator(".app-shell")).toHaveCSS("position", "fixed");
      await expect(page.locator(".app-shell")).toHaveCSS("padding-top", "24px");
      await openChatPanel(page);
      await expect(page.locator("#chat-input")).toHaveValue("Keep this iPad draft");
      expect(await page.locator("#chat-surface").evaluate(element => element.style.getPropertyValue("--chat-visual-height"))).toBe("");
    } finally { await browser.close(); }
  });

  test(`${engine} docked and fullscreen terminals inherit the desktop viewport once`, async ({ launchBrowser, request, baseURL }) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, viewport: LANDSCAPE, hasTouch: true, isMobile: true });
    try {
      const credential = await boot(page, request);
      test.skip(!credential.enabled, "terminal backend unavailable");
      await page.locator("#terminal-toggle").click();
      await expect(page.locator(".terminal-pane-host .xterm-screen").first()).toBeVisible();
      const preference = await page.evaluate(() => localStorage.getItem("uatu:presentation:v1:%2F:uatu:terminal-state"));
      await page.locator("#chat-input").focus();
      await viewport(page, { height: 640, offsetTop: 40 });
      await expectChromeFits(page);
      const assertTerminal = async () => {
        await expect.poll(() => page.evaluate(() => {
          const panel = document.querySelector("#terminal-panel")!.getBoundingClientRect();
          const host = document.querySelector(".terminal-pane-host")!.getBoundingClientRect();
          const grid = document.querySelector(".xterm-screen")!.getBoundingClientRect();
          const vv = window.visualViewport!;
          return panel.top >= vv.offsetTop - 1 && panel.bottom <= vv.offsetTop + vv.height + 1
            && grid.height > 30 && grid.bottom <= host.bottom + 1;
        })).toBe(true);
      };
      await assertTerminal();
      expect(await page.evaluate(() => localStorage.getItem("uatu:presentation:v1:%2F:uatu:terminal-state"))).toBe(preference);
      await page.locator("#terminal-fullscreen").click();
      await assertTerminal();
      await page.locator("#terminal-fullscreen").click();
      await page.locator("#terminal-dock-toggle").click();
      await assertTerminal();
      await viewport(page, { ...LANDSCAPE, offsetTop: 0 });
      await page.locator("#terminal-close").click();
    } finally { await browser.close(); }
  });

  test(`${engine} a focus reveal that runs before Chat measures the keyboard's viewport leaves the chat header in view`, async ({ launchBrowser, request, baseURL }) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, viewport: LANDSCAPE, hasTouch: true, isMobile: true });
    try {
      const credential = await boot(page, request);
      test.skip(!credential.enabled, "terminal backend unavailable");
      // The docked terminal leaves Chat too short for its header, the
      // transcript's minimum and the composer: the surface's content
      // overflows its clip, so it can be panned.
      await page.locator("#terminal-toggle").click();
      await expect(page.locator(".terminal-pane-host .xterm-screen").first()).toBeVisible();
      // A tap focuses the input and the keyboard opens in the same moment. On
      // a loaded machine a Chat pass that was already owed (a media layout
      // change stands in for it) runs in the frame where the shell adopts
      // the keyboard's viewport, before it, and measures the old panel
      // height. WebKit's focus reveal then runs against the transcript
      // minimum that height gives and pans the surface to the input.
      await page.evaluate(() => {
        document.querySelector<HTMLElement>("#chat-input")!.focus();
        document.dispatchEvent(new Event("uatu:media-layout"));
        Object.assign(window.visualViewport!, { height: 520, offsetTop: 40 });
        window.visualViewport!.dispatchEvent(new Event("resize"));
        window.visualViewport!.dispatchEvent(new Event("scroll"));
      });
      await expectChromeFits(page);
      expect(await page.locator("#chat-surface").evaluate(element => element.scrollTop)).toBe(0);
    } finally { await browser.close(); }
  });

  test(`${engine} a focused input that the short desktop panel cannot fit stays in view across viewport passes`, async ({ launchBrowser, request, baseURL }) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, viewport: LANDSCAPE, hasTouch: true, isMobile: true });
    try {
      const credential = await boot(page, request);
      test.skip(!credential.enabled, "terminal backend unavailable");
      // A docked terminal gives Chat its room and shows its header only here.
      // In a very short viewport with a multiline draft even that is not enough:
      // the header, the transcript's minimum and the composer no longer fit,
      // and unpanned the surface clips the input's lower lines.
      await page.locator("#terminal-toggle").click();
      await expect(page.locator(".terminal-pane-host .xterm-screen").first()).toBeVisible();
      await page.locator("#chat-input").fill(Array.from({ length: 8 }, (_, index) => `Draft line ${index}`).join("\n"));
      await page.locator("#chat-input").blur();
      await viewport(page, { height: 220, offsetTop: 40 });
      await expect(page.locator(".app-shell")).toHaveCSS("height", "220px");
      const inputInView = () => page.evaluate(() => {
        const surface = document.querySelector<HTMLElement>("#chat-surface")!;
        const clip = surface.getBoundingClientRect();
        const input = document.querySelector<HTMLElement>("#chat-input")!.getBoundingClientRect();
        return input.top >= clip.top + surface.clientTop - 1 && input.bottom <= clip.top + surface.clientTop + surface.clientHeight + 1;
      });
      await expect.poll(inputInView).toBe(false);
      // A keyboard focus reveal pans the surface to the input (WebKit's
      // reveal scrolls the `overflow: hidden` surface; scrolling the input
      // into view stands in for it). The next viewport pass (a media layout
      // change stands in for it) must not clip it again while focus stays
      // inside it.
      await page.locator("#chat-input").focus();
      await page.locator("#chat-input").evaluate(input => input.scrollIntoView({ block: "nearest" }));
      expect(await inputInView()).toBe(true);
      await page.evaluate(() => new Promise<void>(resolve => {
        document.dispatchEvent(new Event("uatu:media-layout"));
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }));
      expect(await inputInView()).toBe(true);
      await expect(page.locator("#chat-input")).toBeFocused();
    } finally { await browser.close(); }
  });

  test(`${engine} a focused transcript control that the short desktop panel clips stays in view across viewport passes`, async ({ launchBrowser, request, baseURL }) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, viewport: LANDSCAPE, hasTouch: true, isMobile: true });
    try {
      const credential = await boot(page, request, [{ id: "part:code", type: "assistant_message", createdAt: 30, markdown: "```\nbun test\n```" }]);
      test.skip(!credential.enabled, "terminal backend unavailable");
      // A docked terminal's header and a very short viewport: the header and the
      // transcript's minimum alone outgrow the panel, so unpanned the surface
      // clips the timeline's lower edge.
      await page.locator("#terminal-toggle").click();
      await expect(page.locator(".terminal-pane-host .xterm-screen").first()).toBeVisible();
      await page.locator("#chat-input").blur();
      await viewport(page, { height: 90, offsetTop: 40 });
      await expect(page.locator(".app-shell")).toHaveCSS("height", "90px");
      const timeline = page.locator("#chat-timeline");
      const timelineInView = () => timeline.evaluate(element => {
        const surface = document.querySelector<HTMLElement>("#chat-surface")!;
        const clipTop = surface.getBoundingClientRect().top + surface.clientTop;
        const box = element.getBoundingClientRect();
        return box.top >= clipTop - 1 && box.bottom <= clipTop + surface.clientHeight + 1;
      });
      const viewportPass = () => page.evaluate(() => new Promise<void>(resolve => {
        document.dispatchEvent(new Event("uatu:media-layout"));
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }));
      expect(await timelineInView()).toBe(false);
      // A tap on the transcript focuses its log (Safari), and the focus
      // reveal pans the surface to it (scrolling it into view stands in for
      // that). The surface's own focus pass and the next viewport pass (a
      // media layout change stands in for it) must not clip it again while
      // focus stays on it.
      await timeline.focus();
      await timeline.evaluate(element => element.scrollIntoView({ block: "nearest" }));
      expect(await page.locator("#chat-surface").evaluate(element => element.scrollTop)).toBeGreaterThan(0);
      expect(await timelineInView()).toBe(true);
      await viewportPass();
      expect(await timelineInView()).toBe(true);
      await expect(timeline).toBeFocused();
      // A control the timeline has scrolled out of its own view shows nothing
      // a pan could reveal: the surface goes back to unpanned, header in view.
      await timeline.evaluate(element => { element.scrollTop = 0; });
      const copy = page.locator("#chat-items [data-chat-copy='code']");
      await copy.evaluate(button => (button as HTMLElement).focus({ preventScroll: true }));
      await viewportPass();
      expect(await page.locator("#chat-surface").evaluate(element => element.scrollTop)).toBe(0);
      await expect(copy).toBeFocused();
    } finally { await browser.close(); }
  });

  test(`${engine} a keyboard that opens and closes while the page is zoomed still resizes the iPad workspace`, async ({ launchBrowser, request, baseURL }) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, viewport: LANDSCAPE, hasTouch: true, isMobile: true });
    try {
      await boot(page, request);
      const shell = page.locator(".app-shell");
      const boxOf = async (selector: string) => (await geometry(page))[selector as "shell" | "composer" | "send" | "chat"];
      // The reference: a 390px keyboard at normal zoom.
      await page.locator("#chat-input").focus();
      await viewport(page, { height: LANDSCAPE.height - 390 });
      await expect(shell).toHaveCSS("height", `${LANDSCAPE.height - 390}px`);
      await expect(page.locator("html")).toHaveAttribute("data-desktop-occluded", "");
      // Chat fits its transcript to the new height a frame after the shell.
      await expect.poll(async () => (await boxOf("composer")).bottom).toBeLessThanOrEqual((await boxOf("shell")).bottom + 1);
      const reference = { shell: await boxOf("shell"), composer: await boxOf("composer"), send: await boxOf("send") };
      await viewport(page, { height: LANDSCAPE.height });
      await expect(shell).toHaveCSS("height", `${LANDSCAPE.height}px`);
      const rest = { shell: await boxOf("shell"), composer: await boxOf("composer"), send: await boxOf("send") };

      // Zoomed to 2x with no keyboard, panned: the workspace it had.
      await viewport(page, { height: LANDSCAPE.height / 2, width: LANDSCAPE.width / 2, offsetTop: 120, offsetLeft: 60, scale: 2 });
      await expect(shell).toHaveCSS("height", `${LANDSCAPE.height}px`);
      await expect(page.locator("html")).not.toHaveAttribute("data-desktop-occluded", "");
      expect({ shell: await boxOf("shell"), composer: await boxOf("composer"), send: await boxOf("send") }).toEqual(rest);

      // The keyboard opens under the zoomed page: the workspace ends above it.
      await viewport(page, { height: (LANDSCAPE.height - 390) / 2, width: LANDSCAPE.width / 2, offsetTop: 200, offsetLeft: 0, scale: 2 });
      await expect(shell).toHaveCSS("height", `${LANDSCAPE.height - 390}px`);
      await expect(page.locator("html")).toHaveAttribute("data-desktop-occluded", "");
      await expect.poll(async () => (await boxOf("composer")).bottom).toBeLessThanOrEqual((await boxOf("shell")).bottom + 1);
      expect({ shell: await boxOf("shell"), composer: await boxOf("composer"), send: await boxOf("send") }).toEqual(reference);

      // It closes and the zoom stays: the full workspace returns.
      await viewport(page, { height: LANDSCAPE.height / 2, width: LANDSCAPE.width / 2, offsetTop: 200, offsetLeft: 0, scale: 2 });
      await expect(shell).toHaveCSS("height", `${LANDSCAPE.height}px`);
      await expect(page.locator("html")).not.toHaveAttribute("data-desktop-occluded", "");
      expect({ shell: await boxOf("shell"), composer: await boxOf("composer"), send: await boxOf("send") }).toEqual(rest);
      await expect(page.locator("#chat-input")).toHaveValue("Keep this iPad draft");
    } finally { await browser.close(); }
  });

  test(`${engine} safe areas work with fine pointers, zoom stays browser-owned, and native titlebar remains separate`, async ({ launchBrowser, request, baseURL }) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, viewport: LANDSCAPE, hasTouch: false });
    try {
      await boot(page, request);
      expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(false);
      await expectChromeFits(page);
      await viewport(page, { height: 417, width: 597, offsetTop: 100, scale: 2 });
      await expect(page.locator(".app-shell")).toHaveCSS("height", "834px");
      await expect(page.locator(".app-shell")).toHaveCSS("width", "1194px");
      await viewport(page, { ...LANDSCAPE, offsetTop: 0, scale: 1 });
      await page.evaluate(() => {
        document.documentElement.classList.add("uatu-desktop-host");
        document.documentElement.style.setProperty("--titlebar-inset", "64px");
      });
      await expect(page.locator(".app-shell")).toHaveCSS("position", "static");
      await expect(page.locator(".app-shell")).toHaveCSS("padding-top", "0px");
      await expect(page.locator(".preview-shell")).toHaveCSS("padding-top", "64px");
      await expect(page.locator(".chat-surface")).toHaveCSS("padding-top", "64px");
      await expect(page.locator(".preview-header")).toHaveCSS("z-index", "91");
      await page.evaluate(() => {
        const root = document.documentElement;
        root.classList.remove("uatu-desktop-host"); root.style.removeProperty("--titlebar-inset");
        for (const edge of ["top", "right", "bottom", "left"]) root.style.setProperty(`--device-safe-${edge}`, "0px");
        window.dispatchEvent(new Event("resize"));
      });
      await expect(page.locator(".app-shell")).toHaveCSS("padding-top", "0px");
      await expect(page.locator(".app-shell")).toHaveCSS("padding-bottom", "0px");
    } finally { await browser.close(); }
  });
}
