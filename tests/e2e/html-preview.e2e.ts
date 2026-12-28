// Rendered HTML in the preview (add-html-view-and-agent-render, tasks 3.1
// to 3.5): the page runs in a sandboxed frame on the token route, with
// its own stylesheet and script, and an opaque origin that keeps it away from
// Uatu's page, cookies, storage and API. Per-file switches allow external
// resources and disable scripts (the element picker still works through the
// nonce-tagged bridge), "Open in new tab" opens the same page, and a
// file edit reloads the page in place with its scroll kept. Find explains
// that it cannot search the frame and offers Source with the query kept.

import { promises as fs } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import type { APIRequestContext, Page } from "@playwright/test";

import { workspacePath } from "./config";
import { captureScreenshot } from "./evidence";
import { openChatPanel } from "./chat-helpers";
import { expect, standardBeforeEach, test as base } from "./fixtures";
import { attachPageDiagnosticsOnFailure, withEngineBrowsers } from "./page-diagnostics";
import { recordDocumentFrames, waitForAppliedDocumentFrame } from "./sync-helpers";
import { chooseView, expectView, expectViewOffered } from "./view-helpers";
import { openTreeFile } from "./tree-helpers";
import { expectTouchTarget } from "./touch-target-helpers";

const test = withEngineBrowsers(base);
attachPageDiagnosticsOnFailure(test);

const PAGE = "site/index.html";

// The page's script records each isolation probe into its own DOM, where the
// test reads it through the frame. "blocked" means the browser refused.
const APP_JS = `
document.getElementById("heading").textContent = "Script ran";
function record(name, outcome) {
  const item = document.createElement("dd");
  item.id = "probe-" + name;
  item.textContent = outcome;
  document.getElementById("probes").append(item);
}
function probe(name, attempt) {
  let outcome;
  try { outcome = "readable: " + String(attempt()); } catch { outcome = "blocked"; }
  record(name, outcome);
}
probe("parent-document", () => parent.document.title);
probe("cookie", () => document.cookie);
probe("local-storage", () => window.localStorage.getItem("uatu-probe"));
record("origin", String(window.origin));
fetch(new URL("/api/state", location.href).href)
  .then(response => response.text())
  .then(text => record("api", "readable: " + text.length), () => record("api", "blocked"));
`;

function pageHtml(extra = ""): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Fixture page</title>
<link rel="stylesheet" href="style.css">
</head>
<body>
<h1 id="heading">Static heading</h1>
<p id="styled">Styled by the page's own stylesheet.</p>
${extra}<dl id="probes"></dl>
<script src="app.js"></script>
</body>
</html>
`;
}

const EXTERNAL_PAGE = "site/external.html";
const LONG_PAGE = "site/long.html";

// Links a stylesheet from another origin (a second local server), which the
// page may load only once external resources are allowed.
function externalPageHtml(otherOrigin: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>External fixture</title>
<link rel="stylesheet" href="${otherOrigin}/external.css">
</head>
<body>
<p id="external">Styled from another origin.</p>
</body>
</html>
`;
}

const NESTED_PAGE = "site/nested.html";

// Frames a document from another origin that runs its own script. A nested
// document inherits the sandbox's allow-scripts, so with scripts off it must
// not load even when external resources are allowed.
function nestedPageHtml(otherOrigin: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Nested fixture</title></head>
<body>
<p id="outer">Outer page.</p>
<iframe id="nested" src="${otherOrigin}/nested.html"></iframe>
</body>
</html>
`;
}

function longPageHtml(extra = ""): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Long fixture</title></head>
<body>
<h1 id="top">Top</h1>
${extra}<div style="height: 4000px"></div>
<p id="bottom">Bottom</p>
</body>
</html>
`;
}

const FIXTURES = {
  [PAGE]: pageHtml(),
  "site/style.css": "#styled { color: rgb(0, 128, 0); }\n",
  "site/app.js": APP_JS,
  [LONG_PAGE]: longPageHtml(),
};

// The other origin: a plain local server on its own port.
let otherServer: Server;
let otherOrigin = "";

test.beforeAll(async () => {
  otherServer = createServer((request, response) => {
    if (request.url === "/external.css") {
      response.writeHead(200, { "content-type": "text/css" });
      response.end("#external { color: rgb(0, 0, 255); }\n");
      return;
    }
    if (request.url === "/nested.html") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(`<!doctype html><body><script>document.body.insertAdjacentHTML("beforeend", '<p id="nested-ran">Nested script ran</p>');</script></body>`);
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>(resolve => otherServer.listen(0, "127.0.0.1", resolve));
  otherOrigin = `http://127.0.0.1:${(otherServer.address() as AddressInfo).port}`;
});

test.afterAll(async () => {
  await new Promise(resolve => otherServer.close(resolve));
});

const FIND = "ControlOrMeta+f";

const SIZES = [
  { name: "desktop", use: { viewport: { width: 1280, height: 900 }, hasTouch: false, isMobile: false } },
  { name: "touch", use: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } },
] as const;

async function isTouch(page: Page): Promise<boolean> {
  return (await page.locator("html").getAttribute("data-ui-mode")) === "touch";
}

// Taps on touch, clicks on desktop.
async function press(page: Page, locator: ReturnType<Page["locator"]>): Promise<void> {
  if (await isTouch(page)) await locator.tap();
  else await locator.click();
}

// Opens a file from the tree and lands on the preview, in either UI mode.
async function openFile(page: Page, path: string): Promise<void> {
  const touch = await isTouch(page);
  if (touch) await page.locator("#touch-tab-files").click();
  await openTreeFile(page, path);
  if (touch) {
    if ((await page.locator("html").getAttribute("data-active-tab")) !== "preview") {
      await page.locator("#touch-tab-preview").click();
    }
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
  }
}

const frameElement = (page: Page) => page.locator("#preview > iframe.uatu-html-frame");
const frame = (page: Page) => page.frameLocator("#preview > iframe.uatu-html-frame");

// The mint endpoint takes the workspace credential, which the Hub proxy
// brokers in production. The direct-child harness has no Hub, so the page
// promotes the session token to its cookie itself (as incremental-watch does).
async function brokerWorkspaceCookie(page: Page, request: APIRequestContext): Promise<void> {
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  expect(await page.evaluate(async token => (await fetch("/api/auth", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }),
  })).ok, token)).toBe(true);
}

// Records the bridge messages the preview frame's window posts to this page,
// as the host receives them.
async function recordFrameMessages(page: Page): Promise<void> {
  await page.evaluate(() => {
    const log: unknown[] = [];
    (window as unknown as { __frameLog: unknown[] }).__frameLog = log;
    window.addEventListener("message", event => {
      const frame = document.querySelector<HTMLIFrameElement>("#preview > iframe.uatu-html-frame");
      if (frame && event.source === frame.contentWindow) log.push(event.data);
    });
  });
}

async function frameMessages(page: Page, kind: string): Promise<Array<Record<string, unknown>>> {
  return page.evaluate(kind => ((window as unknown as { __frameLog: Array<Record<string, unknown>> }).__frameLog)
    .filter(message => message.kind === kind), kind);
}

const frameScrollY = (page: Page) => frame(page).locator("html").evaluate(() => Math.round(window.scrollY));

async function advanceTokenClock(page: Page, ms: number): Promise<void> {
  const response = await page.request.post("/__e2e/html-view-clock", { data: { advanceMs: ms } });
  expect(response.ok()).toBe(true);
}

// These cases also exercise WebKit's blocked-frame, navigation and touch
// behavior without duplicating the entire preview suite.
function frameNavigationCases(): void {
  test("a stylesheet edit before the first resource report refreshes the frame", async ({ page }) => {
    await recordDocumentFrames(page);
    await page.reload();
    await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    await expect(page.locator("#follow-toggle")).toHaveAttribute("aria-pressed", "false");
    // The stylesheet has loaded, but the blocking script keeps the bridge
    // from announcing ready or reporting the stylesheet to the host.
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/site/app.js", async route => {
      await released;
      await route.continue();
    }, { times: 1 });
    await recordFrameMessages(page);
    try {
      await openFile(page, PAGE);
      const styled = frame(page).locator("#styled");
      await expect(styled).toHaveCSS("color", "rgb(0, 128, 0)");
      await fs.writeFile(workspacePath("site/style.css"), "#styled { color: rgb(200, 0, 0); }\n");
      await waitForAppliedDocumentFrame(page, { changed: "site/style.css" });
      expect(await frameMessages(page, "resources")).toEqual([]);
      release();
      await expect(styled).toHaveCSS("color", "rgb(200, 0, 0)");
      await expect(frame(page).locator("#heading")).toHaveText("Script ran");
      await expect(page.locator("#preview-path")).toHaveText(PAGE);
    } finally {
      release();
    }
  });

  test("with scripts off, an external nested frame does not load even when external resources are allowed", async ({ page }) => {
    await openFile(page, NESTED_PAGE);
    await page.locator("#html-external-toggle").click();
    await expect(frameElement(page)).toHaveAttribute("src", /\/html-view\/[^/]+\/x\//);
    // The control: with scripts on, the external frame loads and runs.
    const nested = frame(page).frameLocator("#nested");
    await expect(nested.locator("#nested-ran")).toHaveText("Nested script ran");

    await recordFrameMessages(page);
    await page.locator("#html-scripts-toggle").click();
    await expect(frameElement(page)).toHaveAttribute("src", /\/html-view\/[^/]+\/xn\//);
    await expect(frame(page).locator("#outer")).toHaveText("Outer page.");
    // WebKit exposes no document to query inside a blocked frame. Check
    // the browser's refusal and that no frame holds the remote document.
    await expect.poll(async () => (await frameMessages(page, "csp-violation")).some(message => {
      const violation = message.violation as { directive: string; blockedUrl: string };
      return violation.directive === "frame-src" && violation.blockedUrl.startsWith(otherOrigin);
    })).toBe(true);
    await expect.poll(() => page.frames().some(candidate => candidate.url().endsWith("/nested.html") && candidate.url().startsWith(otherOrigin))).toBe(false);
  });

  for (const destination of ["long.html", "style.css"]) {
    test(`a pending asset reload cannot undo navigation to ${destination}`, async ({ page }) => {
      const noBridge = destination === "style.css";
      if (noBridge) {
        // Simulate the browser dropping the departing page's last message.
        await page.evaluate(() => {
          window.addEventListener("message", event => {
            if (event.data?.channel === "uatu-frame-bridge" && event.data.kind === "unload") event.stopImmediatePropagation();
          }, true);
        });
      }
      await fs.writeFile(workspacePath(PAGE), pageHtml(`<a id="next" href="${destination}">Next</a>`));
      await recordFrameMessages(page);
      await openFile(page, PAGE);
      await expect.poll(async () => (await frameMessages(page, "resources")).at(-1)?.paths).toContain("site/style.css");
      const originalSrc = await frameElement(page).getAttribute("src");
      // Hold the answer until the frame reports the new page. Observe the
      // completed JSON read so the stale continuation runs before we assert.
      await page.evaluate(() => {
        const json = Response.prototype.json;
        Response.prototype.json = async function () {
          const value = await json.call(this);
          if (this.url.endsWith("/api/html-view/tokens")) {
            requestAnimationFrame(() => { document.body.dataset.mintRead = "yes"; });
          }
          return value;
        };
      });
      let release!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      await page.route("**/api/html-view/tokens", async route => {
        const response = await route.fetch();
        await released;
        await route.fulfill({ response });
      }, { times: 1 });
      try {
        const mint = page.waitForRequest("**/api/html-view/tokens");
        await fs.writeFile(workspacePath("site/style.css"), "#styled { color: red; }\n");
        await mint;
        await frameElement(page).evaluate(iframe => {
          iframe.addEventListener("load", () => iframe.setAttribute("data-next-load", "yes"), { once: true });
        });
        await press(page, frame(page).locator("#next"));
        await expect(frameElement(page)).toHaveAttribute("data-next-load", "yes");
        if (!noBridge) await expect(page.locator("#html-linked-path")).toHaveText(LONG_PAGE);
        release();
        await expect(page.locator("body")).toHaveAttribute("data-mint-read", "yes");
        expect(await frameElement(page).getAttribute("src") === originalSrc).toBe(true);
        if (noBridge) await expect(page.locator("#html-linked-notice")).toContainText("outside the workspace");
        else await expect(frame(page).locator("#top")).toHaveText("Top");
      } finally {
        release();
      }
    });
  }

  test("a tap inside the page closes the open View menu", async ({ page }) => {
    await openFile(page, PAGE);
    await expect(frame(page).locator("#heading")).toHaveText("Script ran");
    const button = page.locator("#view-menu-button");
    test.skip(!(await button.isVisible()), "the header shows the segmented control, not the View menu");
    await press(page, button);
    const menu = page.locator(".view-menu");
    await expect(menu).toBeVisible();
    // A spot in the page well away from the menu, which lies over the
    // frame's top right.
    const frameBox = (await frameElement(page).boundingBox())!;
    const menuBox = (await menu.boundingBox())!;
    const spot = { x: frameBox.x + 12, y: Math.min(frameBox.y + frameBox.height, page.viewportSize()!.height) - 40 };
    expect(spot.y > menuBox.y + menuBox.height || spot.x < menuBox.x).toBe(true);
    if (await isTouch(page)) await page.touchscreen.tap(spot.x, spot.y);
    else await page.mouse.click(spot.x, spot.y);
    await expect(menu).toHaveCount(0);
    await expect(button).toHaveAttribute("aria-expanded", "false");
    await expectView(page, "rendered");
  });
}

for (const size of SIZES) {
  test.describe(`rendered HTML at ${size.name} size`, () => {
    test.use(size.use);

    test.beforeEach(async ({ page, request }) => {
      await standardBeforeEach(page, request, { extras: { ...FIXTURES, [EXTERNAL_PAGE]: externalPageHtml(otherOrigin), [NESTED_PAGE]: nestedPageHtml(otherOrigin) } });
      await brokerWorkspaceCookie(page, request);
    });

    test.afterEach(async ({ request }) => {
      await request.post("/__e2e/reset");
    });

    frameNavigationCases();
    test.describe("WebKit", () => {
      test.use({ page: async ({ launchBrowser, baseURL }, use) => {
        const browser = await launchBrowser("webkit");
        await use(await browser.newPage({ baseURL, ...size.use }));
        await browser.close();
      } });
      frameNavigationCases();
    });

    test("runs the page's own stylesheet and script in a sandboxed frame, and Source shows the text", async ({ page }, testInfo) => {
      await openFile(page, PAGE);

      await expect(page.locator("#preview-type")).toHaveText("html");
      await expect(frameElement(page)).toHaveAttribute("sandbox", "allow-scripts");
      await expect(frame(page).locator("#heading")).toHaveText("Script ran");
      await expect(frame(page).locator("#styled")).toHaveCSS("color", "rgb(0, 128, 0)");

      // Rendered is the default; all three views are offered and there is no
      // layout chooser, since HTML has no split form.
      await expectView(page, "rendered");
      await expectViewOffered(page, "source");
      await expectViewOffered(page, "diff");
      await expect(page.locator(".uatu-layout-toolbar")).toBeHidden();

      // The frame fills the preview card rather than collapsing to the
      // default 150px iframe height.
      const box = await frameElement(page).boundingBox();
      const card = await page.locator("#preview").boundingBox();
      expect(box && card).toBeTruthy();
      expect(box!.height).toBeGreaterThan(300);
      expect(Math.abs(box!.width - card!.width)).toBeLessThan(4);
      await captureScreenshot(page, testInfo, `html-preview-rendered-${size.name}`);

      await chooseView(page, "source");
      await expect(page.locator("#preview pre.uatu-source-pre")).toContainText('<h1 id="heading">Static heading</h1>');
      await expect(frameElement(page)).toHaveCount(0);
      await expect(page.locator("#preview-type")).toHaveText("html (source)");

      await chooseView(page, "rendered");
      await expect(frame(page).locator("#heading")).toHaveText("Script ran");
    });

    test("recovers from an expired frame token without user action", async ({ page }) => {
      await openFile(page, PAGE);
      await expect(frame(page).locator("#heading")).toHaveText("Script ran");
      const firstSrc = await frameElement(page).getAttribute("src");

      // Two hours idle: every token minted so far is refused.
      await advanceTokenClock(page, 2 * 60 * 60 * 1000);
      expect((await page.request.get(firstSrc!)).status()).toBe(404);

      // Shown again from the view cache (Diff keeps the Rendered payload
      // cached): a fresh token, not the expired page.
      await chooseView(page, "diff");
      await expectView(page, "diff");
      await expect(frameElement(page)).toHaveCount(0);
      // Diff has no type label, and its empty pill stays out of the header.
      await expect(page.locator("#preview-type")).toBeHidden();
      await chooseView(page, "rendered");
      await expect(frame(page).locator("#heading")).toHaveText("Script ran");
      const secondSrc = await frameElement(page).getAttribute("src");
      expect(secondSrc).not.toBe(firstSrc);

      // Reloaded by a file edit after another expiry: the new content shows.
      await advanceTokenClock(page, 2 * 60 * 60 * 1000);
      await fs.writeFile(workspacePath(PAGE), pageHtml('<h2 id="edited">Edited on disk</h2>\n'), "utf8");
      await expect(frame(page).locator("#edited")).toHaveText("Edited on disk");
      await expect(frame(page).locator("#heading")).toHaveText("Script ran");
    });

    test("keeps the page away from Uatu's document, cookies, storage and API", async ({ page, baseURL }) => {
      // Something worth stealing on Uatu's origin.
      await page.context().addCookies([{ name: "uatu_probe", value: "secret", url: baseURL! }]);
      await page.evaluate(() => window.localStorage.setItem("uatu-probe", "secret"));

      await openFile(page, PAGE);
      const probes = frame(page);
      await expect(probes.locator("#heading")).toHaveText("Script ran");
      await expect(probes.locator("#probe-parent-document")).toHaveText("blocked");
      await expect(probes.locator("#probe-cookie")).toHaveText("blocked");
      await expect(probes.locator("#probe-local-storage")).toHaveText("blocked");
      await expect(probes.locator("#probe-api")).toHaveText("blocked");
      await expect(probes.locator("#probe-origin")).toHaveText("null");

      // The same URL opened as a top-level tab keeps the opaque origin: the
      // CSP sandbox travels with the response, not with the iframe.
      const src = await frameElement(page).getAttribute("src");
      const tab = await page.context().newPage();
      try {
        await tab.goto(new URL(src!, baseURL).href);
        await expect(tab.locator("#heading")).toHaveText("Script ran");
        expect(await tab.evaluate(() => window.origin)).toBe("null");
        await expect(tab.locator("#probe-cookie")).toHaveText("blocked");
        await expect(tab.locator("#probe-local-storage")).toHaveText("blocked");
        await expect(tab.locator("#probe-api")).toHaveText("blocked");
      } finally {
        await tab.close();
      }
    });

    test("blocks an other-origin stylesheet until external resources are allowed, and remembers the choice", async ({ page }, testInfo) => {
      await openFile(page, EXTERNAL_PAGE);
      const external = page.locator("#html-external-toggle");
      await expect(external).toBeVisible();
      await expect(external).toHaveAttribute("aria-pressed", "false");
      await expect(frameElement(page)).toHaveAttribute("src", /\/html-view\/[^/]+\/w\//);

      // Blocked by default, and the preview says so and offers the switch.
      const notice = page.locator("#html-blocked-notice");
      await expect(notice).toBeVisible();
      await expect(notice).toHaveAttribute("title", `Blocked: ${new URL(otherOrigin).host}`);
      await expect(frame(page).locator("#external")).toHaveText("Styled from another origin.");
      await expect(frame(page).locator("#external")).not.toHaveCSS("color", "rgb(0, 0, 255)");
      await captureScreenshot(page, testInfo, `html-preview-external-blocked-${size.name}`);

      await page.locator("#html-blocked-allow").click();
      await expect(frameElement(page)).toHaveAttribute("src", /\/html-view\/[^/]+\/x\//);
      await expect(frame(page).locator("#external")).toHaveCSS("color", "rgb(0, 0, 255)");
      await expect(notice).toBeHidden();
      await expect(external).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator("#html-view-modes")).toHaveText("external allowed");
      await captureScreenshot(page, testInfo, `html-preview-external-allowed-${size.name}`);

      // Kept for this file on this device, and not for another file.
      await page.reload();
      await openFile(page, PAGE);
      await expect(frame(page).locator("#heading")).toHaveText("Script ran");
      await expect(page.locator("#html-external-toggle")).toHaveAttribute("aria-pressed", "false");
      await expect(page.locator("#html-view-modes")).toBeHidden();
      await openFile(page, EXTERNAL_PAGE);
      await expect(frameElement(page)).toHaveAttribute("src", /\/html-view\/[^/]+\/x\//);
      await expect(page.locator("#html-external-toggle")).toHaveAttribute("aria-pressed", "true");
      await expect(frame(page).locator("#external")).toHaveCSS("color", "rgb(0, 0, 255)");

      // Turning it off blocks the stylesheet again.
      await page.locator("#html-external-toggle").click();
      await expect(frameElement(page)).toHaveAttribute("src", /\/html-view\/[^/]+\/w\//);
      await expect(notice).toBeVisible();
      await expect(frame(page).locator("#external")).not.toHaveCSS("color", "rgb(0, 0, 255)");
    });

    test("disabling scripts stops the page's script while the element picker still adds a quote, and is remembered", async ({ page }, testInfo) => {
      await openFile(page, PAGE);
      await expect(frame(page).locator("#heading")).toHaveText("Script ran");

      const scripts = page.locator("#html-scripts-toggle");
      await expect(scripts).toHaveAttribute("aria-pressed", "false");
      await scripts.click();
      await expect(frameElement(page)).toHaveAttribute("src", /\/html-view\/[^/]+\/wn\//);
      await expect(scripts).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator("#html-view-modes")).toHaveText("scripts off");
      await expect(frame(page).locator("#styled")).toHaveCSS("color", "rgb(0, 128, 0)");
      await expect(frame(page).locator("#heading")).toHaveText("Static heading");
      // The blocked page script is the switch at work, not an external block.
      await expect(page.locator("#html-blocked-notice")).toBeHidden();
      await captureScreenshot(page, testInfo, `html-preview-scripts-disabled-${size.name}`);

      await page.reload();
      await openFile(page, PAGE);
      await expect(frameElement(page)).toHaveAttribute("src", /\/html-view\/[^/]+\/wn\//);
      await expect(page.locator("#html-scripts-toggle")).toHaveAttribute("aria-pressed", "true");
      await expect(frame(page).locator("#styled")).toHaveCSS("color", "rgb(0, 128, 0)");
      await expect(frame(page).locator("#heading")).toHaveText("Static heading");

      // The nonce-tagged bridge still runs: the element picker adds a quote
      // (with one agent and no conversation, to a new conversation's draft).
      const touch = await isTouch(page);
      const pick = page.locator("#preview-pick-toggle");
      if (touch) await pick.tap();
      else await pick.click();
      await expect(pick).toHaveAttribute("aria-pressed", "true");
      const add = page.locator("#preview-pick-confirm").getByRole("button", { name: "Add to chat" });
      if (touch) {
        await frame(page).locator("#styled").tap();
        await expect(add).toBeEnabled();
        await add.tap();
      } else {
        await frame(page).locator("#styled").click();
        await expect(add).toBeEnabled();
        await add.click();
      }
      await expect.poll(() => page.locator("#chat-attachments .chat-quote-chip").evaluateAll(chips => chips.map(chip => chip.getAttribute("data-chat-quote"))))
        .toEqual(["In `site/index.html` line 10 (`p#styled`):\n> Styled by the page's own stylesheet."]);
      await expect(pick).toHaveAttribute("aria-pressed", "false");
    });

    test("a switch whose reload cannot be opened stops the old page instead of leaving it running", async ({ page }) => {
      await openFile(page, PAGE);
      await expect(frame(page).locator("#heading")).toHaveText("Script ran");

      await page.route(url => url.pathname.endsWith("/api/html-view/tokens"), route => route.fulfill({ status: 500, body: "mint refused" }));
      try {
        await page.locator("#html-scripts-toggle").click();
        await expect(page.locator("#html-scripts-toggle")).toHaveAttribute("aria-pressed", "true");
        // The page that runs scripts is gone: the frame says why instead.
        await expect(frame(page).locator("body")).toContainText("could not be reloaded");
        await expect(frame(page).locator("#heading")).toHaveCount(0);
        // The stopped page is Uatu's own, not a page outside the workspace:
        // past the host's 1 s wait for a ready and its 0.5 s probe, no notice
        // says so.
        await page.waitForTimeout(2_000);
        await expect(page.locator("#html-linked-notice")).toBeHidden();
      } finally {
        await page.unrouteAll({ behavior: "ignoreErrors" });
      }

      // Selecting the file again opens it in the chosen mode.
      await openFile(page, LONG_PAGE);
      await expect(frame(page).locator("#top")).toHaveText("Top");
      await openFile(page, PAGE);
      await expect(frameElement(page)).toHaveAttribute("src", /\/html-view\/[^/]+\/wn\//);
      await expect(frame(page).locator("#heading")).toHaveText("Static heading");
    });

    test("Open in new tab opens the sandboxed page on a fresh token in the current modes", async ({ page }) => {
      await openFile(page, PAGE);
      await expect(frame(page).locator("#heading")).toHaveText("Script ran");
      await page.locator("#html-scripts-toggle").click();
      await expect(frame(page).locator("#heading")).toHaveText("Static heading");
      const frameSrc = await frameElement(page).getAttribute("src");

      const [tab] = await Promise.all([
        page.context().waitForEvent("page"),
        page.locator("#html-open-tab").click(),
      ]);
      try {
        await tab.waitForURL(/\/html-view\/[^/]+\/wn\/\d+\/site\/index\.html$/);
        expect(new URL(tab.url()).pathname).not.toBe(frameSrc);
        await expect(tab.locator("#heading")).toHaveText("Static heading");
        expect(await tab.evaluate(() => [window.origin, window.opener === null, document.referrer])).toEqual(["null", true, ""]);
      } finally {
        await tab.close();
      }
    });

    test("Open in new tab takes its tab at the click, before a slow token answers, and closes it when none comes", async ({ page }) => {
      await openFile(page, PAGE);
      await expect(frame(page).locator("#heading")).toHaveText("Script ran");
      for (const outcome of ["answers", "fails"] as const) {
        let release = (): void => {};
        const held = new Promise<void>(resolve => { release = resolve; });
        await page.route(url => url.pathname.endsWith("/api/html-view/tokens"), async route => {
          await held;
          await (outcome === "answers" ? route.continue() : route.fulfill({ status: 500, body: "mint refused" }));
        });
        try {
          // The tab is there while the token request is still held.
          const [tab] = await Promise.all([
            page.context().waitForEvent("page"),
            page.locator("#html-open-tab").click(),
          ]);
          expect(tab.url()).toBe("about:blank");
          if (outcome === "answers") {
            release();
            await tab.waitForURL(/\/html-view\/[^/]+\/w\/\d+\/site\/index\.html$/);
            await expect(tab.locator("#heading")).toHaveText("Script ran");
            await tab.close();
          } else {
            const closed = tab.waitForEvent("close");
            release();
            await closed;
          }
        } finally {
          release();
          await page.unrouteAll({ behavior: "ignoreErrors" });
        }
      }
    });

    test("a file edit reloads the page in place with its scroll kept", async ({ page }) => {
      await openFile(page, LONG_PAGE);
      await expect(frame(page).locator("#top")).toHaveText("Top");
      await recordFrameMessages(page);

      await frame(page).locator("html").evaluate(() => window.scrollTo(0, 900));
      // The bridge reports the settled position to the host.
      await expect.poll(async () => (await frameMessages(page, "scroll")).at(-1)?.y).toBe(900);

      await fs.writeFile(workspacePath(LONG_PAGE), longPageHtml('<h2 id="edited">Edited on disk</h2>\n'), "utf8");
      await expect(frame(page).locator("#edited")).toHaveText("Edited on disk");
      await expect.poll(() => frameScrollY(page)).toBe(900);

      // Another document starts at the top.
      await openFile(page, PAGE);
      await expect(frame(page).locator("#heading")).toHaveText("Script ran");
      expect(await frameScrollY(page)).toBe(0);
    });

    test("an edit of a stylesheet the page loads reloads it in place with its scroll kept; an unrelated edit does not", async ({ page }) => {
      await fs.writeFile(workspacePath(PAGE), pageHtml('<div id="tall" style="height: 4000px"></div>\n'), "utf8");
      await openFile(page, PAGE);
      const styled = frame(page).locator("#styled");
      await expect(frame(page).locator("#tall")).toBeAttached();
      await expect(frame(page).locator("#heading")).toHaveText("Script ran");
      await expect(styled).toHaveCSS("color", "rgb(0, 128, 0)");
      await recordFrameMessages(page);
      await frame(page).locator("html").evaluate(() => window.scrollTo(0, 900));
      await expect.poll(async () => (await frameMessages(page, "scroll")).at(-1)?.y).toBe(900);
      const markLoad = () => frame(page).locator("html").evaluate(() => { (window as unknown as { __load: number }).__load = 1; });
      const sameLoad = () => frame(page).locator("html").evaluate(() => (window as unknown as { __load?: number }).__load === 1);
      await markLoad();

      // A file the page does not load leaves the page alone.
      await fs.writeFile(workspacePath("site/unused.css"), "#styled { color: red; }\n", "utf8");
      await page.waitForTimeout(1_500);
      expect(await sameLoad()).toBe(true);

      await fs.writeFile(workspacePath("site/style.css"), "#styled { color: rgb(200, 0, 0); }\n", "utf8");
      await expect(styled).toHaveCSS("color", "rgb(200, 0, 0)");
      expect(await sameLoad()).toBe(false);
      await expect.poll(() => frameScrollY(page)).toBe(900);
      await expect(page.locator("#preview-path")).toHaveText(PAGE);
    });

    test("a stylesheet reload still minting when scripts are disabled never loads the page with scripts on", async ({ page }) => {
      // Record before opening: the bridge reports its resources once per
      // load, possibly before the heading check below resolves.
      await recordFrameMessages(page);
      await openFile(page, PAGE);
      await expect(frame(page).locator("#heading")).toHaveText("Script ran");
      await expect.poll(async () => (await frameMessages(page, "resources")).at(-1)?.paths).toContain("site/style.css");

      // Hold the stylesheet reload's mint (scripts on) until the switch is done.
      let release!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      let held!: () => void;
      const heldMint = new Promise<void>(resolve => { held = resolve; });
      let holding = true;
      await page.route(url => url.pathname.endsWith("/api/html-view/tokens"), async route => {
        if (holding && (route.request().postDataJSON() as { mode?: string }).mode === "w") {
          holding = false;
          held();
          await released;
        }
        await route.continue();
      });
      try {
        await fs.writeFile(workspacePath("site/style.css"), "#styled { color: rgb(200, 0, 0); }\n", "utf8");
        await heldMint;
        await page.locator("#html-scripts-toggle").click();
        await expect(frameElement(page)).toHaveAttribute("src", /\/html-view\/[^/]+\/wn\//);
        await expect(frame(page).locator("#heading")).toHaveText("Static heading");

        const staleMint = page.waitForResponse(response => response.url().endsWith("/api/html-view/tokens"));
        release();
        await staleMint;
        await page.waitForTimeout(1_000);
        // The older scripts-on mint never replaces the scripts-off page.
        await expect(frameElement(page)).toHaveAttribute("src", /\/html-view\/[^/]+\/wn\//);
        await expect(frame(page).locator("#heading")).toHaveText("Static heading");
        await expect(page.locator("#html-scripts-toggle")).toHaveAttribute("aria-pressed", "true");
      } finally {
        await page.unrouteAll({ behavior: "ignoreErrors" });
      }
    });

    test("a page reached by a link does not inherit the blocked-resources notice of the page it was linked from", async ({ page }) => {
      await fs.writeFile(workspacePath("site/blocked-a.html"), `<!doctype html><meta charset="utf-8"><title>A</title><link rel="stylesheet" href="${otherOrigin}/external.css"><p id="a">Page A</p><a id="go" href="blocked-b.html">To B</a>\n`, "utf8");
      await fs.writeFile(workspacePath("site/blocked-b.html"), `<!doctype html><meta charset="utf-8"><title>B</title><p id="b">Page B</p>\n`, "utf8");
      await openFile(page, "site/blocked-a.html");
      await expect(frame(page).locator("#a")).toHaveText("Page A");
      const notice = page.locator("#html-blocked-notice");
      await expect(notice).toBeVisible();

      const go = frame(page).locator("#go");
      if (await isTouch(page)) await go.tap();
      else await go.click();
      await expect(frame(page).locator("#b")).toHaveText("Page B");
      await expect(page.locator("#html-linked-path")).toHaveText("site/blocked-b.html");
      // B loads nothing from outside: nothing of it was blocked.
      await expect(notice).toBeHidden();
    });

    test("a stylesheet edit after following a link in the page reloads the linked page, not the opened one", async ({ page }) => {
      await fs.writeFile(workspacePath("site/linked-a.html"), `<!doctype html><meta charset="utf-8"><title>A</title><p id="a">Page A</p><a id="go" href="linked-b.html">To B</a>\n`, "utf8");
      await fs.writeFile(workspacePath("site/linked-b.css"), "#b { color: rgb(0, 128, 0); }\n", "utf8");
      await fs.writeFile(workspacePath("site/linked-b.html"), `<!doctype html><meta charset="utf-8"><title>B</title><link rel="stylesheet" href="linked-b.css"><p id="b">Page B</p>\n`, "utf8");
      await openFile(page, "site/linked-a.html");
      await expect(frame(page).locator("#a")).toHaveText("Page A");
      await recordFrameMessages(page);

      const go = frame(page).locator("#go");
      if (await isTouch(page)) await go.tap();
      else await go.click();
      const linked = frame(page).locator("#b");
      await expect(linked).toHaveCSS("color", "rgb(0, 128, 0)");
      await expect.poll(async () => (await frameMessages(page, "resources")).at(-1)?.paths).toContain("site/linked-b.css");

      await fs.writeFile(workspacePath("site/linked-b.css"), "#b { color: rgb(200, 0, 0); }\n", "utf8");
      // The page shown is reloaded: still B, with the edited stylesheet.
      await expect(linked).toHaveCSS("color", "rgb(200, 0, 0)");
      await page.waitForTimeout(500);
      await expect(linked).toHaveText("Page B");
      await expect(frame(page).locator("#a")).toHaveCount(0);
      await expect(page.locator("#preview-path")).toHaveText("site/linked-a.html");
    });

    test("after following a link, the header names the page shown, Open in new tab opens it, and Back returns to the opened file", async ({ page }, testInfo) => {
      await fs.writeFile(workspacePath("site/linked-e.html"), `<!doctype html><meta charset="utf-8"><title>E</title><p id="e">Page E</p><a id="go" href="deeper/linked-page-with-a-long-name-f.html">To F</a><div style="height: 3000px"></div><p id="e-bottom">E bottom</p>\n`, "utf8");
      await fs.mkdir(workspacePath("site/deeper"), { recursive: true });
      await fs.writeFile(workspacePath("site/deeper/linked-page-with-a-long-name-f.html"), `<!doctype html><meta charset="utf-8"><title>F</title><p id="f">Page F</p><script>document.getElementById("f").dataset.ran = "yes";</script>\n`, "utf8");
      await openFile(page, "site/linked-e.html");
      await expect(frame(page).locator("#e")).toHaveText("Page E");
      const notice = page.locator("#html-linked-notice");
      await expect(notice).toBeHidden();
      // Scripts off for the opened file: Back must keep that mode.
      await press(page, page.locator("#html-scripts-toggle"));
      await expect(frameElement(page)).toHaveAttribute("src", /\/html-view\/[^/]+\/wn\//);
      await expect(frame(page).locator("#e")).toHaveText("Page E");

      await press(page, frame(page).locator("#go"));
      await expect(frame(page).locator("#f")).toHaveText("Page F");
      // The header still names the opened file, and says which page is shown.
      await expect(page.locator("#preview-path")).toHaveText("site/linked-e.html");
      await expect(notice).toBeVisible();
      await expect(notice).toHaveText(/Showing\s+site\/deeper\/linked-page-with-a-long-name-f\.html\s+·\s+Back/);
      // The notice stays inside the header, also on a phone.
      const width = page.viewportSize()!.width;
      const box = (await notice.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      const back = notice.getByRole("button", { name: "Back to the opened file" });
      if (await isTouch(page)) await expectTouchTarget(back, "Back");
      await captureScreenshot(page, testInfo, `html-preview-linked-page-${size.name}`);

      // Open in new tab opens the page shown, in the same modes.
      const [tab] = await Promise.all([
        page.context().waitForEvent("page"),
        press(page, page.locator("#html-open-tab")),
      ]);
      try {
        await tab.waitForURL(/\/html-view\/[^/]+\/wn\/\d+\/site\/deeper\/linked-page-with-a-long-name-f\.html$/);
        await expect(tab.locator("#f")).toHaveText("Page F");
        await expect(tab.locator("#f")).not.toHaveAttribute("data-ran", "yes");
      } finally {
        await tab.close();
      }

      await press(page, back);
      await expect(frame(page).locator("#e")).toHaveText("Page E");
      await expect(notice).toBeHidden();
      await expect(frameElement(page)).toHaveAttribute("src", /\/html-view\/[^/]+\/wn\/\d+\/site\/linked-e\.html$/);
      await expect(page.locator("#html-scripts-toggle")).toHaveAttribute("aria-pressed", "true");
      // Back opens the file at its top.
      expect(await frame(page).locator("body").evaluate(() => window.scrollY)).toBe(0);

      // Open in new tab is the opened file again.
      const [again] = await Promise.all([
        page.context().waitForEvent("page"),
        press(page, page.locator("#html-open-tab")),
      ]);
      try {
        await again.waitForURL(/\/site\/linked-e\.html$/);
      } finally {
        await again.close();
      }
    });

    test("a page reached by a link starts at its top, not at the opened file's scroll", async ({ page }) => {
      await fs.writeFile(workspacePath("site/linked-g.html"), `<!doctype html><meta charset="utf-8"><title>G</title><div style="height: 2000px"></div><a id="go" href="linked-h.html">To H</a><div style="height: 2000px"></div>\n`, "utf8");
      await fs.writeFile(workspacePath("site/linked-h.html"), `<!doctype html><meta charset="utf-8"><title>H</title><p id="h">Page H</p><div style="height: 5000px"></div>\n`, "utf8");
      await openFile(page, "site/linked-g.html");
      await recordFrameMessages(page);
      const go = frame(page).locator("#go");
      await go.scrollIntoViewIfNeeded();
      await expect.poll(async () => Number((await frameMessages(page, "scroll")).at(-1)?.y ?? 0)).toBeGreaterThan(500);
      await press(page, go);
      await expect(frame(page).locator("#h")).toHaveText("Page H");
      await expect(page.locator("#html-linked-notice")).toBeVisible();
      await page.waitForTimeout(300);
      expect(await frame(page).locator("body").evaluate(() => window.scrollY)).toBe(0);
    });

    test("an edit of a page reached by a link inside the frame reloads that page", async ({ page }) => {
      await fs.writeFile(workspacePath("site/linked-c.html"), `<!doctype html><meta charset="utf-8"><title>C</title><p id="c">Page C</p><a id="go" href="linked-d.html">To D</a>\n`, "utf8");
      await fs.writeFile(workspacePath("site/linked-d.html"), `<!doctype html><meta charset="utf-8"><title>D</title><p id="d">Page D</p>\n`, "utf8");
      await openFile(page, "site/linked-c.html");
      await expect(frame(page).locator("#c")).toHaveText("Page C");
      await recordFrameMessages(page);

      const go = frame(page).locator("#go");
      if (await isTouch(page)) await go.tap();
      else await go.click();
      await expect(frame(page).locator("#d")).toHaveText("Page D");
      await expect.poll(async () => (await frameMessages(page, "resources")).at(-1)?.page).toBe("site/linked-d.html");

      await fs.writeFile(workspacePath("site/linked-d.html"), `<!doctype html><meta charset="utf-8"><title>D</title><p id="d">Page D edited</p>\n`, "utf8");
      await expect(frame(page).locator("#d")).toHaveText("Page D edited");
      await expect(frame(page).locator("#c")).toHaveCount(0);
      await expect(page.locator("#preview-path")).toHaveText("site/linked-c.html");
    });

    test("selecting another document while an HTML reload is in flight shows the new document", async ({ page }) => {
      await openFile(page, LONG_PAGE);
      await expect(frame(page).locator("#top")).toHaveText("Top");

      // Hold the reload's document request until the switch is done.
      let release!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      let held!: () => void;
      const heldRequest = new Promise<void>(resolve => { held = resolve; });
      await page.route(url => url.pathname.endsWith("/api/document") && (url.searchParams.get("id") ?? "").endsWith(LONG_PAGE), async route => {
        held();
        await released;
        await route.continue();
      });

      await fs.writeFile(workspacePath(LONG_PAGE), longPageHtml('<h2 id="edited">Edited on disk</h2>\n'), "utf8");
      await heldRequest;
      await openFile(page, PAGE);
      await expect(frame(page).locator("#heading")).toHaveText("Script ran");

      const staleResponse = page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.pathname.endsWith("/api/document") && (url.searchParams.get("id") ?? "").endsWith(LONG_PAGE);
      });
      release();
      await staleResponse;
      // The stale reload never replaces the selected document.
      await expect(page.locator("#preview-path")).toHaveText(PAGE);
      await expect(frame(page).locator("#heading")).toHaveText("Script ran");
      await expect(frame(page).locator("#edited")).toHaveCount(0);
      await page.unrouteAll({ behavior: "ignoreErrors" });
    });

    test("Find says it is unavailable in rendered HTML and switches to Source with the query kept", async ({ page }, testInfo) => {
      await openFile(page, PAGE);
      await expect(frame(page).locator("#heading")).toHaveText("Script ran");

      // Keys pressed inside the frame belong to the page; the shortcut is
      // pressed with the preview's own chrome as the surface in use.
      await page.locator("#preview-title").click();
      await page.keyboard.press(FIND);
      await expect(page.locator("#find-query")).toBeVisible();
      await page.locator("#find-query").fill("Static");
      await expect(page.locator("#find-status")).toHaveText("Find is unavailable in rendered HTML");
      const showSource = page.locator("#find-show-source");
      await expect(showSource).toBeVisible();
      await captureScreenshot(page, testInfo, `html-preview-find-unavailable-${size.name}`);

      await showSource.click();
      await expect(page.locator("#view-source")).toHaveAttribute("aria-checked", "true");
      await expect(page.locator("#preview pre.uatu-source-pre")).toBeVisible();
      await expect(page.locator("#find-query")).toHaveValue("Static");
      await expect(page.locator("#find-status")).toHaveText("1 of 1");
      await expect(showSource).toBeHidden();
    });

    test("Ctrl/Cmd+F pressed with focus inside the frame opens Uatu's find bar", async ({ page }) => {
      await openFile(page, PAGE);
      await expect(frame(page).locator("#heading")).toHaveText("Script ran");
      await expect(page.locator("#find-query")).toBeHidden();

      // Focus is in the page, where the key would otherwise stay.
      await frame(page).locator("#heading").click();
      await page.keyboard.press(FIND);
      await expect(page.locator("#find-query")).toBeVisible();
      await expect(page.locator("#find-query")).toBeFocused();
      await page.locator("#find-query").fill("Static");
      await expect(page.locator("#find-status")).toHaveText("Find is unavailable in rendered HTML");
      await expect(page.locator("#find-show-source")).toBeVisible();
    });

    test("a find message the page's own script forges while focus is outside the frame opens nothing", async ({ page }) => {
      await recordFrameMessages(page);
      await openFile(page, PAGE);
      await expect(frame(page).locator("#heading")).toHaveText("Script ran");
      await expect.poll(async () => (await frameMessages(page, "ready")).length).toBeGreaterThan(0);
      const ready = (await frameMessages(page, "ready")).at(-1)!;

      // Focus is in Uatu's own chrome, not the page.
      await press(page, page.locator("#preview-title"));
      // The page knows its load id (its scripts share the bridge's realm)
      // and posts the find key, then a blocked-resource report that shows a
      // notice, so the find message is known to have been handled.
      await frame(page).locator("html").evaluate((_root, envelope) => {
        // Ctrl on Linux and Windows, ⌘ on macOS; with ⇧, project search.
        for (const [ctrl, meta] of [[true, false], [false, true]]) {
          for (const shift of [false, true]) parent.postMessage({ ...envelope, kind: "find", ctrl, meta, shift }, "*");
        }
        parent.postMessage({ ...envelope, kind: "csp-violation", violation: { directive: "img-src", blockedUrl: "https://forged.example/x.png" } }, "*");
      }, { channel: ready.channel, v: ready.v, load: ready.load });
      await expect(page.locator("#html-blocked-notice")).toBeVisible();
      await expect(page.locator("#find-query")).toBeHidden();
      await expect(page.locator("#search-query")).not.toBeFocused();
      if (await isTouch(page)) await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
    });

    test("the external-resources notice stays on one line beside the chat, with its full accessible names", async ({ page }) => {
      await openFile(page, EXTERNAL_PAGE);
      const notice = page.locator("#html-blocked-notice");
      await expect(notice).toBeVisible();
      await expect(notice).toContainText("External resources blocked");
      const allow = page.getByRole("button", { name: "Allow external resources" }).and(page.locator("#html-blocked-allow"));
      await expect(allow).toBeVisible();
      await expect(allow).toHaveText("Allow");
      if (!(await isTouch(page))) {
        // Chat open beside the preview leaves it a narrow column.
        await openChatPanel(page);
        const preview = await page.locator("#preview").boundingBox();
        expect(preview!.width).toBeLessThan(700);
      }
      const box = await notice.boundingBox();
      expect(box!.height, `notice is ${box!.height}px tall`).toBeLessThan(30);
      if (await isTouch(page)) await expectTouchTarget(allow, "Allow");
    });
  });
}

test.describe("rendered HTML layout", () => {
  test.use(SIZES[0].use);

  test.beforeEach(async ({ page, request }) => {
    await standardBeforeEach(page, request, { extras: FIXTURES });
  });

  test.afterEach(async ({ request }) => {
    await request.post("/__e2e/reset");
  });

  test("a stored split layout shows HTML in one pane and survives for Markdown", async ({ page }) => {
    await page.locator(".uatu-layout-toolbar [data-layout-value='split-h']").click();
    await expect(page.locator("#preview")).toHaveClass(/is-split/);

    await openFile(page, PAGE);
    await expect(frame(page).locator("#heading")).toHaveText("Script ran");
    await expect(page.locator("#preview")).not.toHaveClass(/is-split/);
    await expect(page.locator(".uatu-layout-toolbar")).toBeHidden();

    await openFile(page, "README.md");
    await expect(page.locator("#preview")).toHaveClass(/is-split/);
    await expect(page.locator(".uatu-layout-toolbar [data-layout-value='split-h']")).toHaveAttribute("aria-checked", "true");
  });
});
