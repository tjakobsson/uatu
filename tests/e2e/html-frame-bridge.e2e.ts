// The HTML preview's frame bridge (add-html-view-and-agent-render, task 5.1):
// the token route injects `bridge.js` into every HTML page, and the bridge
// reports selections, scroll and CSP violations to the hosting page through
// `postMessage`. A page script can post to the parent too, so the host
// accepts only messages from its frame's window that validate.
//
// The page records every message its window receives, with whether it came
// from the preview frame's window. The host's acceptance rule
// (`acceptFrameMessage`) then runs on those real browser events in the test
// process: the frame's forged invalid messages are refused and the bridge's
// selection report is accepted.

import type { Page } from "@playwright/test";

import { acceptFrameMessage } from "../../src/preview/frame-bridge/host";
import { BRIDGE_CHANNEL, BRIDGE_VERSION, type FrameMessage } from "../../src/preview/frame-bridge/protocol";
import { workspacePath } from "./config";
import { expect, standardBeforeEach, test } from "./fixtures";
import { openTreeFile } from "./tree-helpers";

const PAGE = "site/bridge.html";
const DISABLED_PAGE = "site/disabled.html";

// The page's own script forges bridge messages to the parent: a wrong field
// type, an oversized text and an unknown kind. It also posts a restore
// command to its own window, which the bridge must ignore (not from parent).
const FORGE_JS = `
const wire = payload => ({ channel: ${JSON.stringify(BRIDGE_CHANNEL)}, v: ${BRIDGE_VERSION}, ...payload });
parent.postMessage(wire({ kind: "selection", requestId: null, selection: { text: 42, truncated: false, elementPath: "h1", lines: null } }), "*");
parent.postMessage(wire({ kind: "selection", requestId: null, selection: { text: "x".repeat(20000), truncated: false, elementPath: "h1", lines: null } }), "*");
parent.postMessage(wire({ kind: "steal-cookies" }), "*");
window.postMessage(wire({ kind: "restore-scroll", y: 900 }), "*");
document.getElementById("forged").textContent = "forged";
`;

// Line numbers matter: the selection report names #target's lines (8-10).
const BRIDGE_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Bridge fixture</title></head>
<body>
<main>
<section class="pricing">
<h1>Bridge</h1>
<p id="target">Choose
your
plan</p>
</section>
<div style="height: 3000px"></div>
<p id="forged"></p>
</main>
<script src="forge.js"></script>
</body>
</html>
`;

// Served in `wn` mode: the inline script must not run, the external image is
// blocked, and the bridge (nonce-tagged) still reports both.
const DISABLED_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Scripts disabled</title></head>
<body>
<h1 id="heading">Static heading</h1>
<img src="https://example.invalid/blocked.png" alt="">
<script>document.getElementById("heading").textContent = "Script ran";</script>
</body>
</html>
`;

const FIXTURES = {
  [PAGE]: BRIDGE_PAGE,
  "site/forge.js": FORGE_JS,
  [DISABLED_PAGE]: DISABLED_HTML,
};

type Recorded = { fromFrame: boolean; origin: string; data: unknown };

// Records every message the page's window receives. `selector` names the
// iframe whose window counts as the frame.
async function recordMessages(page: Page, selector: string): Promise<void> {
  await page.evaluate(frameSelector => {
    const log: Array<{ fromFrame: boolean; origin: string; data: unknown }> = [];
    (window as unknown as { __bridgeLog: typeof log }).__bridgeLog = log;
    window.addEventListener("message", event => {
      const frame = document.querySelector<HTMLIFrameElement>(frameSelector);
      log.push({ fromFrame: !!frame && event.source === frame.contentWindow, origin: event.origin, data: event.data });
    });
  }, selector);
}

async function recorded(page: Page): Promise<Recorded[]> {
  return page.evaluate(() => (window as unknown as { __bridgeLog: Recorded[] }).__bridgeLog);
}

// The host's verdict on each recorded event: a sentinel window stands in for
// the frame's contentWindow.
async function accepted(page: Page): Promise<Array<FrameMessage | null>> {
  const frameWindow = {};
  return (await recorded(page)).map(entry => acceptFrameMessage({ source: entry.fromFrame ? frameWindow : {}, origin: entry.origin, data: entry.data }, frameWindow));
}

const PREVIEW_FRAME = "#preview > iframe.uatu-html-frame";

test.describe("HTML frame bridge", () => {
  test.use({ viewport: { width: 1280, height: 900 }, hasTouch: false, isMobile: false });

  test.beforeEach(async ({ page, request }) => {
    await standardBeforeEach(page, request, { extras: FIXTURES });
  });

  test.afterEach(async ({ request }) => {
    await request.post("/__e2e/reset");
  });

  test("forged invalid messages are refused; the bridge's selection and scroll reports are accepted", async ({ page }) => {
    await recordMessages(page, PREVIEW_FRAME);
    await openTreeFile(page, PAGE);
    const frame = page.frameLocator(PREVIEW_FRAME);
    await expect(frame.locator("#forged")).toHaveText("forged");

    // The forged messages did arrive from the frame's window, and the host
    // refuses every one of them; the bridge's own ready message is accepted.
    // Its once-per-load resources report may land at any point, so it is
    // left out of both counts.
    const bridgeOwn = (kind: unknown) => kind === "ready" || kind === "resources";
    await expect.poll(async () => (await recorded(page)).filter(entry => entry.fromFrame && (entry.data as { kind?: string }).kind !== "resources").length).toBeGreaterThanOrEqual(4);
    const forgedFromFrame = (await recorded(page)).filter(entry => entry.fromFrame && !bridgeOwn((entry.data as { kind?: string }).kind));
    expect(forgedFromFrame.length).toBe(3);
    const firstVerdicts = await accepted(page);
    expect(firstVerdicts.filter(message => message !== null && (message as { kind?: string }).kind !== "resources")).toEqual([{ kind: "ready" }]);

    // The page's restore command to its own window was ignored.
    expect(await frame.locator("html").evaluate(() => window.scrollY)).toBe(0);

    // A real selection is reported with its element path, source lines and
    // the workspace path of the page it is in.
    await frame.locator("#target").evaluate(element => {
      const range = element.ownerDocument.createRange();
      range.selectNodeContents(element);
      const selection = element.ownerDocument.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await expect.poll(async () => (await accepted(page)).find(message => message?.kind === "selection") ?? null).toEqual({
      kind: "selection",
      requestId: null,
      selection: { text: "Choose your plan", truncated: false, elementPath: "p#target", lines: { start: 8, end: 10 }, path: PAGE, rect: expect.objectContaining({ width: expect.any(Number) }), id: expect.any(Number) },
    });

    // A restore command from the parent is obeyed only with the load id of
    // the document in the frame, which the bridge's ready message names.
    const load = (await recorded(page)).find(entry => entry.fromFrame && (entry.data as { kind?: string }).kind === "ready")!.data as { load: string };
    const restore = (y: number, loadId: string) => page.evaluate(([selector, channel, version, scrollY, id]) => {
      document.querySelector<HTMLIFrameElement>(selector as string)!.contentWindow!.postMessage({ channel, v: version, kind: "restore-scroll", y: scrollY, load: id }, "*");
    }, [PREVIEW_FRAME, BRIDGE_CHANNEL, BRIDGE_VERSION, y, loadId] as const);
    await frame.locator("html").evaluate(() => {
      const record = window as unknown as { __maxScroll: number };
      record.__maxScroll = 0;
      window.addEventListener("scroll", () => { record.__maxScroll = Math.max(record.__maxScroll, Math.round(window.scrollY)); });
    });
    await restore(900, "0".repeat(32));
    await restore(400, load.load);
    // The restore scrolls the page, and the bridge reports the settled
    // position; the command for another load never ran.
    await expect.poll(() => frame.locator("html").evaluate(() => Math.round(window.scrollY))).toBe(400);
    await expect.poll(() => frame.locator("html").evaluate(() => (window as unknown as { __maxScroll: number }).__maxScroll)).toBe(400);
    await expect.poll(async () => (await accepted(page)).filter(message => message?.kind === "scroll").at(-1) ?? null).toEqual({ kind: "scroll", y: 400 });
  });

  test("a document restored from the back/forward cache says again which page it is", async ({ page }) => {
    await recordMessages(page, PREVIEW_FRAME);
    await openTreeFile(page, PAGE);
    const frame = page.frameLocator(PREVIEW_FRAME);
    await expect(frame.locator("#forged")).toHaveText("forged");
    const kinds = async () => (await accepted(page)).map(message => message?.kind ?? null);
    await expect.poll(async () => (await kinds()).includes("resources")).toBe(true);
    const before = (await recorded(page)).length;

    // The restore's pageshow: the bridge says it is restored (not ready, which
    // would wait to pair with a frame load a restore never fires), and the
    // host learns the page's identity without waiting for a fetch.
    await frame.locator("html").evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    await expect.poll(async () => (await accepted(page)).slice(before).filter(message => message !== null && message.kind !== "unload")).toEqual([
      { kind: "restored" },
      expect.objectContaining({ kind: "resources", page: PAGE }),
    ]);
  });

  test("with page scripts disabled the nonce-tagged bridge still runs and reports what the CSP blocked", async ({ page }) => {
    const testFrame = "iframe#bridge-test-frame";
    await recordMessages(page, testFrame);
    // A test-only frame on a `wn` (workspace-only, scripts disabled) URL,
    // minted the way the preview mints one.
    const { token } = await page.request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
    const minted = await page.request.post(`/api/html-view/tokens?t=${encodeURIComponent(token)}`, {
      headers: { origin: new URL(page.url()).origin },
      data: { id: workspacePath(DISABLED_PAGE), mode: "wn" },
    });
    expect(minted.ok()).toBe(true);
    const { frameUrl } = await minted.json() as { frameUrl: string };
    expect(frameUrl).toContain("/wn/");
    await page.evaluate(([src, id]) => {
      const iframe = document.createElement("iframe");
      iframe.id = id;
      iframe.setAttribute("sandbox", "allow-scripts");
      iframe.src = src;
      document.body.append(iframe);
    }, [frameUrl, testFrame.slice("iframe#".length)] as const);

    const frame = page.frameLocator(testFrame);
    await expect(frame.locator("#heading")).toHaveText("Static heading");
    await expect.poll(async () => (await accepted(page)).some(message => message?.kind === "ready")).toBe(true);
    await expect.poll(async () => (await accepted(page))
      .flatMap(message => (message?.kind === "csp-violation" ? [message.violation] : []))
      .map(violation => `${violation.directive} ${violation.blockedUrl}`)
      .sort())
      .toEqual(expect.arrayContaining(["img-src https://example.invalid/blocked.png", "script-src-elem inline"]));
    await expect(frame.locator("#heading")).toHaveText("Static heading");
  });
});
