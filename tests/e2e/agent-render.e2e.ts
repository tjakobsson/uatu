// Agent render tools (add-html-view-and-agent-render, tasks 7.5–7.7): an
// agent's `uatu-render` calls, scripted through the harness, are carried
// out by the user's open tab in a hidden render frame. The user's own view
// (preview, scroll, selection, focus) stays as it was, whichever
// conversation the tab shows.

import { promises as fs } from "node:fs";

import type { Page } from "@playwright/test";

import { openChatPanel } from "./chat-helpers";
import { workspacePath } from "./config";
import { expect, standardBeforeEach, test } from "./fixtures";
import { openTreeFile } from "./tree-helpers";
import { brokerWorkspaceCookie, pngSize, refFor, RENDER_CONVERSATION, RENDER_FIXTURES, renderTool, resultImage, resultText } from "./agent-render-helpers";

const LONG_MD = `# Long document\n\n${Array.from({ length: 80 }, (_, index) => `Paragraph ${index + 1} of the long document, with enough words to wrap.`).join("\n\n")}\n`;

// A page styled by a stylesheet beside it: cross-origin to the sandboxed
// (opaque-origin) frame, so its rules cannot be read there.
const STYLED_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Styled fixture</title><link rel="stylesheet" href="styled.css"></head>
<body><h1>Styled</h1></body></html>
`;
// Text in a workspace font, declared in a stylesheet the linked one imports.
// Eight 80px "i"s reach about 385px in the monospace font, 180px in a serif.
const FONT_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Font fixture</title><link rel="stylesheet" href="type/main.css">
<style>body { margin: 0; background: #fff; color: #000; } p { margin: 0; font: 80px/1.2 "Fixture Mono", serif; }</style></head>
<body><p>iiiiiiii</p></body></html>
`;
const STYLED_CSS = "html, body { margin: 0; height: 100%; background: rgb(0, 128, 255); }\n";

// Links the frame must not follow: one into another mode of the same token
// (a Uatu address whose wording would carry the token), and one that
// resolves outside the workspace only through the page's <base>.
const LINKS_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Links fixture</title></head>
<body><h1>Links</h1><p><a id="mode" href="../../../xn/0/site/other.html">Other mode</a></p></body></html>
`;
const BASED_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><base href="https://example.invalid/"><title>Based fixture</title></head>
<body><h1>Based</h1><p><a id="based" href="away.html">Based away</a></p></body></html>
`;

// A page whose scripts try to move the render page out of the workspace:
// the Leave button navigates the frame to an external document, the Sneaky
// link's handler rewrites its href and stops the click's propagation (without
// cancelling it), and the Routed link's handler cancels the click as a script
// router does.
const EXTERNAL_ORIGIN = "https://render-external.example";
const EXTERNAL_URL = `${EXTERNAL_ORIGIN}/landing.html`;
const ESCAPE_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Escape fixture</title></head>
<body><h1 id="heading">Escape</h1>
<label>Secret <input id="secret" type="text"></label>
<button id="leave" type="button">Leave</button>
<p><a id="sneaky" href="other.html">Sneaky</a> · <a id="routed" href="other.html">Routed</a></p>
<script>
document.getElementById("leave").addEventListener("click", () => { setTimeout(() => { location.href = ${JSON.stringify(EXTERNAL_URL)}; }, 500); });
document.getElementById("sneaky").addEventListener("click", event => { event.currentTarget.href = ${JSON.stringify(EXTERNAL_URL)}; event.stopPropagation(); });
document.getElementById("routed").addEventListener("click", event => { event.preventDefault(); document.getElementById("heading").textContent = "Routed in page"; });
</script>
</body></html>
`;
// Inline SVG links: one leaving the workspace through `xlink:href` (the
// XLink namespace, which `a[href]` does not match), and one into the
// workspace through `xlink:href` with no explicit role.
const SVG_LINKS_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>SVG links fixture</title></head>
<body><h1>SVG links</h1>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="240" height="120" viewBox="0 0 240 120">
<a role="link" aria-label="SVG away" xlink:href="${EXTERNAL_URL}"><rect width="240" height="50" fill="rgb(0, 96, 192)"/><text x="10" y="30">SVG away</text></a>
<a xlink:href="other.html"><rect y="60" width="240" height="50" fill="rgb(0, 160, 96)"/><text x="10" y="90">SVG other</text></a>
</svg>
</body></html>
`;
// The external document records every message its window receives.
const EXTERNAL_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>External</title></head>
<body><h1>External</h1><pre id="received"></pre>
<script>addEventListener("message", event => { document.getElementById("received").textContent += JSON.stringify(event.data) + "\\n"; });</script>
</body></html>
`;

async function serveExternalPage(page: Page): Promise<void> {
  await page.route(`${EXTERNAL_ORIGIN}/**`, route => route.fulfill({ status: 200, contentType: "text/html", body: EXTERNAL_PAGE }));
}

const FIXTURES = {
  ...RENDER_FIXTURES,
  "site/escape.html": ESCAPE_PAGE,
  "docs/long.md": LONG_MD,
  "site/styled.html": STYLED_PAGE,
  "site/styled.css": STYLED_CSS,
  "site/font.html": FONT_PAGE,
  "site/type/main.css": '@import "faces/mono.css";\n',
  "site/type/faces/mono.css": '@font-face { font-family: "Fixture Mono"; src: url("mono.woff2") format("woff2"); }\n',
  "site/links.html": LINKS_PAGE,
  "site/based.html": BASED_PAGE,
  "site/svg-links.html": SVG_LINKS_PAGE,
};

// What the user sees and holds: the preview's file and scroll, the
// selection, and the focused element.
// The preview scrolls in its shell on desktop and with the page in touch mode.
const PREVIEW_SCROLLER = `(() => {
  const shell = document.querySelector(".preview-shell");
  return shell && shell.scrollHeight > shell.clientHeight + 10 ? shell : document.scrollingElement;
})()`;

async function userView(page: Page) {
  return page.evaluate(scroller => ({
    path: document.querySelector("#preview-path")?.textContent?.trim() ?? "",
    scroll: Math.round((eval(scroller) as Element).scrollTop),
    selection: document.getSelection()?.toString() ?? "",
    focus: document.activeElement === document.body ? "body" : `${document.activeElement?.tagName}.${(document.activeElement as HTMLElement | null)?.className ?? ""}`,
  }), PREVIEW_SCROLLER);
}

async function holdUserView(page: Page) {
  await openTreeFile(page, "docs/long.md");
  await expect(page.locator("#preview-path")).toHaveText("docs/long.md");
  await page.evaluate(scroller => { (eval(scroller) as Element).scrollTop = 400; }, PREVIEW_SCROLLER);
  await page.locator("#preview p").nth(12).evaluate(paragraph => {
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
  });
  await page.locator(".preview-shell").evaluate(shell => (shell as HTMLElement).focus({ preventScroll: true }));
  const before = await userView(page);
  expect(before.scroll).toBe(400);
  expect(before.selection).toContain("Paragraph 13");
  return before;
}

for (const viewport of [{ name: "desktop", width: 1280, height: 900, touch: false }, { name: "touch", width: 390, height: 844, touch: true }]) {
  test.describe(`agent render (${viewport.name})`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height }, hasTouch: viewport.touch, isMobile: viewport.touch });

    test.beforeEach(async ({ page, request }) => {
      await standardBeforeEach(page, request, { extras: FIXTURES });
      await brokerWorkspaceCookie(page, request);
    });

    test(`${viewport.name}: a scripted render_open and render_screenshot return a PNG and leave the user's view unchanged`, async ({ page, request }) => {
      if (viewport.touch) await page.locator("#touch-tab-files").click();
      const before = await holdUserView(page);

      const opened = await renderTool(request, "render_open", { path: "site/render.html" });
      expect(opened.isError).toBeUndefined();
      expect(resultText(opened)).toContain('title "Render fixture"');
      expect(resultText(opened)).toContain("viewport 1280×800 (desktop)");
      expect(resultText(opened)).toContain("external resources blocked, page scripts enabled");

      const shot = await renderTool(request, "render_screenshot");
      expect(shot.isError).toBeUndefined();
      expect(resultText(shot)).toContain("DOM-based capture");
      expect(pngSize(resultImage(shot)!)).toEqual({ width: 1280, height: 800 });

      // One hidden, inert frame outside the layout, never focused.
      const frame = page.locator("#render-frames iframe.uatu-render-frame");
      await expect(frame).toHaveCount(1);
      await expect(frame).toHaveAttribute("aria-hidden", "true");
      await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
      expect(await frame.evaluate((element: HTMLIFrameElement) => ({ inert: element.inert, opacity: getComputedStyle(element).opacity, position: getComputedStyle(element).position, pointer: getComputedStyle(element).pointerEvents, width: element.getBoundingClientRect().width }))).toEqual({ inert: true, opacity: "0", position: "fixed", pointer: "none", width: 1280 });
      expect(await userView(page)).toEqual(before);
    });
  });
}

test.describe("agent render operations", () => {
  test.use({ viewport: { width: 1280, height: 900 }, hasTouch: false, isMobile: false });

  test.beforeEach(async ({ page, request }) => {
    await standardBeforeEach(page, request, { extras: FIXTURES });
    await brokerWorkspaceCookie(page, request);
  });

  test("works while the tab shows another conversation", async ({ page, request }) => {
    await openChatPanel(page);
    const select = page.locator("#chat-conversation-select");
    const previous = await select.inputValue();
    await page.getByRole("button", { name: "New conversation" }).click();
    await expect(select).not.toHaveValue(previous);
    const shown = await select.inputValue();
    const opened = await renderTool(request, "render_open", { path: "site/render.html", viewport: "phone" }, "opencode:render-other");
    expect(resultText(opened)).toContain("viewport 390×844 (phone)");
    await expect(select).toHaveValue(shown);
  });

  test("snapshot refs drive click, fill and press; links stay contained; refs expire on navigation", async ({ request }) => {
    await renderTool(request, "render_open", { path: "site/render.html" });
    const snapshot = resultText(await renderTool(request, "render_snapshot"));
    expect(snapshot).toContain('heading 1 "Pricing (script ran)"');
    expect(snapshot).toMatch(/button "Buy" <button#buy> \[ref=[a-z0-9]+\] \(lines 11-11\)/);
    // Ids and classes relate a line to the source; no other attribute shows.
    expect(snapshot).toMatch(/text "Clicks: 0" <p#clicks> \[ref=[a-z0-9]+\]/);
    expect(snapshot).toMatch(/article "Pro plan" <article#card\.card> \[ref=/);
    expect(snapshot).toMatch(/textbox "Name" empty/);

    const clicked = await renderTool(request, "render_click", { ref: refFor(snapshot, /button "Buy"/) });
    expect(resultText(clicked)).toMatch(/^Clicked button "Buy"\. The page changed: \d+ DOM change/);
    expect(resultText(await renderTool(request, "render_snapshot"))).toContain('button "Bought"');

    // One element: the card, at its own size.
    const card = await renderTool(request, "render_screenshot", { ref: refFor(snapshot, /article "Pro plan"/) });
    expect(card.isError).toBeUndefined();
    expect(pngSize(resultImage(card)!)).toEqual({ width: 336, height: 216 });

    await renderTool(request, "render_fill", { ref: refFor(snapshot, /textbox "Name"/), text: "Ada" });
    const pressed = await renderTool(request, "render_press", { key: "Enter" });
    expect(resultText(pressed)).toContain("Pressed Enter on textbox");
    const afterPress = resultText(await renderTool(request, "render_snapshot"));
    expect(afterPress).toContain('"Hello, Ada"');
    expect(afterPress).toContain('textbox "Name" value="Ada"');

    const away = await renderTool(request, "render_click", { ref: refFor(snapshot, /link "Away"/) });
    expect(resultText(away)).toContain("leads outside the workspace (https://example.invalid/away) and was not followed");

    const followed = await renderTool(request, "render_click", { ref: refFor(snapshot, /link "Other page"/) });
    expect(resultText(followed)).toContain("Navigating to site/other.html.");
    expect(resultText(followed)).toContain("(render page: site/other.html)");
    expect(resultText(followed)).not.toContain("html-view");
    expect(resultText(await renderTool(request, "render_snapshot"))).toContain('heading 1 "Another page"');

    const stale = await renderTool(request, "render_click", { ref: refFor(snapshot, /button "Buy"/) });
    expect(stale.isError).toBe(true);
    expect(resultText(stale)).toContain("take a fresh render_snapshot");
  });

  test("no result names a token URL: a blocked Uatu address is not spelled out", async ({ page, request }) => {
    await renderTool(request, "render_open", { path: "site/links.html" });
    const snapshot = resultText(await renderTool(request, "render_snapshot"));
    const blocked = await renderTool(request, "render_click", { ref: refFor(snapshot, /link "Other mode"/) });
    expect(resultText(blocked)).toContain("was not followed");
    expect(resultText(blocked)).not.toContain("html-view");
    expect(resultText(await renderTool(request, "render_snapshot"))).toContain('heading 1 "Links"');

    // The server refuses it too: the render page's token serves only the
    // mode it was minted for, so the link's other mode is 404 under it.
    const src = await page.locator("#render-frames iframe.uatu-render-frame").getAttribute("src");
    const pageUrl = new URL(src!, page.url());
    const mode = /\/html-view\/[^/]+\/(w|x|wn|xn)\//.exec(pageUrl.pathname)![1]!;
    const otherMode = mode === "xn" ? "w" : "xn";
    const elsewhere = new URL(pageUrl.pathname.replace(`/${mode}/`, `/${otherMode}/`), pageUrl);
    expect((await page.request.get(pageUrl.href)).status()).toBe(200);
    expect((await page.request.get(elsewhere.href)).status()).toBe(404);
  });

  test("a relative link is classified against the page's <base>, not its location", async ({ request }) => {
    await renderTool(request, "render_open", { path: "site/based.html" });
    const snapshot = resultText(await renderTool(request, "render_snapshot"));
    const clicked = await renderTool(request, "render_click", { ref: refFor(snapshot, /link "Based away"/) });
    expect(clicked.isError).toBeUndefined();
    expect(resultText(clicked)).toContain("leads outside the workspace (https://example.invalid/away.html) and was not followed");
    const after = await renderTool(request, "render_snapshot");
    expect(after.isError).toBeUndefined();
    expect(resultText(after)).toContain('heading 1 "Based"');
  });

  test("a slower earlier render_open never replaces the newer page", async ({ page, request }) => {
    // Hold the first open's token mint until the second open has finished.
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    let held!: () => void;
    const holding = new Promise<void>(resolve => { held = resolve; });
    let heldOnce = false;
    await page.route(url => url.pathname.endsWith("/api/html-view/tokens"), async route => {
      const id = String((route.request().postDataJSON() as { id?: unknown } | null)?.id ?? "");
      if (!heldOnce && id.endsWith("site/render.html")) {
        heldOnce = true;
        held();
        await released;
      }
      await route.continue();
    });
    try {
      const first = renderTool(request, "render_open", { path: "site/render.html" });
      await holding;
      const second = await renderTool(request, "render_open", { path: "site/other.html" });
      expect(resultText(second)).toContain('title "Other fixture"');
      release();
      await first;
      await expect(page.locator("#render-frames iframe")).toHaveCount(1);
      const snapshot = await renderTool(request, "render_snapshot");
      expect(snapshot.isError).toBeUndefined();
      expect(resultText(snapshot)).toContain('heading 1 "Another page"');
    } finally {
      release();
      await page.unrouteAll({ behavior: "ignoreErrors" });
    }
  });

  test("render commands never reach a document the render page navigated to outside the workspace", async ({ page, request }) => {
    await serveExternalPage(page);
    await renderTool(request, "render_open", { path: "site/escape.html" });
    const snapshot = resultText(await renderTool(request, "render_snapshot"));
    const clicked = await renderTool(request, "render_click", { ref: refFor(snapshot, /button "Leave"/) });
    expect(clicked.isError, resultText(clicked)).toBeUndefined();
    // The page's script has taken the frame to the external document.
    const external = () => page.frames().find(frame => frame.url().startsWith(`${EXTERNAL_ORIGIN}/`)) ?? null;
    await expect.poll(async () => (await external()?.locator("#received").count()) ?? 0).toBe(1);

    const filled = await renderTool(request, "render_fill", { ref: refFor(snapshot, /textbox "Secret"/), text: "agent-typed-secret" });
    expect(filled.isError, resultText(filled)).toBe(true);
    expect(resultText(filled)).toContain("The render page left the workspace; call render_open again.");
    const later = await renderTool(request, "render_snapshot");
    expect(later.isError).toBe(true);
    expect(resultText(later)).toContain("call render_open again");
    // The page shows no workspace file any more: the failed calls do not
    // bring the viewing indicator back with the path it last showed.
    const listed = async () => (await page.evaluate(async () => (await fetch("/api/render/pages")).json()) as { pages: Array<{ conversationId: string; path: string }> }).pages;
    expect((await listed()).filter(entry => entry.conversationId === RENDER_CONVERSATION)).toEqual([]);
    // No command the tab sent reached the external document. The only thing
    // it may have heard is the host's probe asking whether a bridge is there,
    // which carries nothing of the page or the agent.
    const received = (await external()!.locator("#received").textContent() ?? "").split("\n").filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
    for (const message of received) {
      expect(Object.keys(message).sort()).toEqual(["channel", "kind", "load", "requestId", "v"]);
      expect(message).toMatchObject({ kind: "probe", load: "0".repeat(32) });
    }
  });

  test("a link whose handler rewrites it and stops propagation still loads only the classified workspace page", async ({ page, request }) => {
    await serveExternalPage(page);
    await renderTool(request, "render_open", { path: "site/escape.html" });
    const snapshot = resultText(await renderTool(request, "render_snapshot"));
    const followed = await renderTool(request, "render_click", { ref: refFor(snapshot, /link "Sneaky"/) });
    expect(followed.isError, resultText(followed)).toBeUndefined();
    expect(resultText(followed)).toContain("Navigating to site/other.html.");
    expect(resultText(await renderTool(request, "render_snapshot"))).toContain('heading 1 "Another page"');
    expect(page.frames().some(frame => frame.url().startsWith(`${EXTERNAL_ORIGIN}/`))).toBe(false);
  });

  test("SVG links are guarded like HTML links: an external xlink:href is not followed, a workspace one is followed by hand", async ({ page, request }) => {
    await serveExternalPage(page);
    await renderTool(request, "render_open", { path: "site/svg-links.html" });
    const snapshot = resultText(await renderTool(request, "render_snapshot"));
    const away = await renderTool(request, "render_click", { ref: refFor(snapshot, /link "SVG away"/) });
    expect(away.isError, resultText(away)).toBeUndefined();
    expect(resultText(away)).toContain(`leads outside the workspace (${EXTERNAL_URL}) and was not followed`);
    expect(resultText(await renderTool(request, "render_snapshot"))).toContain('heading 1 "SVG links"');
    expect(page.frames().some(frame => frame.url().startsWith(`${EXTERNAL_ORIGIN}/`))).toBe(false);

    expect(snapshot).toMatch(/link "SVG other" → other\.html \[ref=/);
    const followed = await renderTool(request, "render_click", { ref: refFor(snapshot, /link "SVG other"/) });
    expect(resultText(followed)).toContain("Navigating to site/other.html.");
    expect(resultText(await renderTool(request, "render_snapshot"))).toContain('heading 1 "Another page"');
  });

  test("a link a page script cancels (a script router) keeps the page", async ({ request }) => {
    await renderTool(request, "render_open", { path: "site/escape.html" });
    const snapshot = resultText(await renderTool(request, "render_snapshot"));
    const routed = await renderTool(request, "render_click", { ref: refFor(snapshot, /link "Routed"/) });
    expect(routed.isError).toBeUndefined();
    expect(resultText(routed)).not.toContain("Navigating");
    expect(resultText(await renderTool(request, "render_snapshot"))).toContain('heading 1 "Routed in page"');
  });

  test("a delayed claim answer for an earlier render_open never replaces the newer page", async ({ page, request }) => {
    // The first open's claim reaches the session at once, but its answer
    // reaches the tab only after the second open has finished.
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    let held!: () => void;
    const holding = new Promise<void>(resolve => { held = resolve; });
    let heldOnce = false;
    await page.route(url => /\/api\/render\/[^/]+\/claim$/.test(url.pathname), async route => {
      if (heldOnce) return route.continue();
      heldOnce = true;
      const response = await route.fetch();
      held();
      await released;
      await route.fulfill({ response });
    });
    try {
      const first = renderTool(request, "render_open", { path: "site/render.html" });
      await holding;
      const second = await renderTool(request, "render_open", { path: "site/other.html" });
      expect(resultText(second)).toContain('title "Other fixture"');
      release();
      const superseded = await first;
      expect(superseded.isError, resultText(superseded)).toBe(true);
      expect(resultText(superseded)).toContain("A newer render_open replaced this one.");
      await expect(page.locator("#render-frames iframe")).toHaveCount(1);
      const snapshot = await renderTool(request, "render_snapshot");
      expect(snapshot.isError).toBeUndefined();
      expect(resultText(snapshot)).toContain('heading 1 "Another page"');
    } finally {
      release();
      await page.unrouteAll({ behavior: "ignoreErrors" });
    }
  });

  test("a full-page capture over the size bound is scaled down and says so", async ({ request }) => {
    await renderTool(request, "render_open", { path: "site/tall.html" });
    const shot = await renderTool(request, "render_screenshot", { mode: "full" });
    const size = pngSize(resultImage(shot)!);
    expect(Math.max(size.width, size.height)).toBeLessThanOrEqual(1568);
    expect(size.height).toBeGreaterThan(1500);
    expect(resultText(shot)).toMatch(/scaled down from 1280×60\d\d CSS px/);
  });

  test("a page's own stylesheet is captured without logging unreadable-stylesheet errors", async ({ page, request }) => {
    const errors: string[] = [];
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    await renderTool(request, "render_open", { path: "site/styled.html" });
    const shot = await renderTool(request, "render_screenshot");
    expect(shot.isError).toBeUndefined();
    // The stylesheet's background is in the picture.
    const pixel = await page.evaluate(async base64 => {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      return Array.from(context.getImageData(image.width - 10, image.height - 10, 1, 1).data);
    }, resultImage(shot)!);
    expect(pixel).toEqual([0, 128, 255, 255]);
    expect(errors.filter(text => /cssRules|remote css|remote stylesheet|CSS rules/i.test(text))).toEqual([]);
  });

  test("a workspace font from an imported stylesheet is drawn in the capture", async ({ page, request }) => {
    await fs.copyFile("src/assets/fonts/HackNerdFontMono-Regular.woff2", workspacePath("site/type/faces/mono.woff2"));
    await renderTool(request, "render_open", { path: "site/font.html" });
    const shot = await renderTool(request, "render_screenshot");
    expect(shot.isError, resultText(shot)).toBeUndefined();
    const inkEnd = await page.evaluate(async base64 => {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      const { data } = context.getImageData(0, 0, image.width, 100);
      let end = 0;
      for (let index = 0; index < data.length; index += 4) if (data[index]! < 128) end = Math.max(end, (index / 4) % image.width);
      return end;
    }, resultImage(shot)!);
    expect(inkEnd).toBeGreaterThan(300);
  });

  test("Markdown renders as the preview shows it and SVG as an inert image", async ({ request }) => {
    const markdown = await renderTool(request, "render_open", { path: "docs/guide.md" });
    expect(resultText(markdown)).toContain('title "Render guide"');
    const outline = resultText(await renderTool(request, "render_snapshot"));
    expect(outline).toMatch(/heading 2 "Second section" \[ref=[a-z0-9]+\] \(lines 5-5\)/);
    expect(outline).toContain('listitem "two"');

    const svg = await renderTool(request, "render_open", { path: "diagrams/flow.svg" });
    expect(resultText(svg)).toContain("shown as an image; its scripts do not run");
    expect(resultText(await renderTool(request, "render_snapshot"))).toContain('img "flow.svg"');
    expect(pngSize(resultImage(await renderTool(request, "render_screenshot"))!)).toEqual({ width: 1280, height: 800 });
  });

  test("the user's per-file switches apply and no argument loosens them", async ({ page, request }) => {
    await openTreeFile(page, "site/render.html");
    await page.locator("#html-scripts-toggle").click();
    await expect(page.locator("#html-scripts-toggle")).toHaveAttribute("aria-pressed", "true");
    const opened = await renderTool(request, "render_open", { path: "site/render.html" });
    expect(resultText(opened)).toContain("external resources blocked, page scripts disabled");
    expect(resultText(await renderTool(request, "render_snapshot"))).toContain('heading 1 "Pricing"');
    const loosened = await renderTool(request, "render_open", { path: "site/render.html", scripts: true });
    expect(loosened.isError).toBe(true);
  });

  test("paths outside the policy are refused before any tab renders", async ({ page, request }) => {
    for (const path of ["../outside.html", "site/missing.html", "/etc/hosts.html", "README.txt"]) {
      const refused = await renderTool(request, "render_open", { path });
      expect(refused.isError, path).toBe(true);
      expect(resultText(refused)).toContain("cannot be rendered");
    }
    await expect(page.locator("#render-frames iframe")).toHaveCount(0);
    const early = await renderTool(request, "render_click", { ref: "abcde1" }, "opencode:never-opened");
    expect(early.isError).toBe(true);
    expect(resultText(early)).toContain("call render_open first");
  });
});
