// Which tab carries out render work (add-html-view-and-agent-render, task
// 7.9): with no tab the call fails in bounded time and says Uatu must be
// open; with two tabs exactly one performs; when the performing tab closes
// the next call reports the render page lost; a tab hidden while its claim
// is in flight does not perform, and hiding the performing tab clears every
// tab's viewing indicator at once. (The other-user path runs under a real
// Hub: agent-render-hub.e2e.ts.)

import { expect, standardBeforeEach, test } from "./fixtures";
import { brokerWorkspaceCookie, newConversation, openRenderTab, RENDER_FIXTURES, renderChip, renderTool, resultText } from "./agent-render-helpers";

test.use({ viewport: { width: 1280, height: 900 }, hasTouch: false, isMobile: false });

test("with no Uatu tab open the call fails promptly and says why", async ({ request }) => {
  await request.post("/__e2e/reset", { data: { extras: RENDER_FIXTURES } });
  const started = Date.now();
  const result = await renderTool(request, "render_open", { path: "site/render.html" });
  expect(result.isError).toBe(true);
  expect(resultText(result)).toContain("Uatu must be open and visible on this workspace");
  // The harness's claim timeout is 4 s (production: 15 s).
  expect(Date.now() - started).toBeLessThan(10_000);
});

test("two open tabs: exactly one performs, and later calls go to it", async ({ page, request }) => {
  await standardBeforeEach(page, request, { extras: RENDER_FIXTURES });
  await brokerWorkspaceCookie(page, request);
  const second = await page.context().newPage();
  await second.goto("/");
  await expect(second.locator("#connection-state .connection-label")).toHaveText("Connected");

  const claims: string[] = [];
  for (const [name, tab] of [["first", page], ["second", second]] as const) {
    tab.on("response", response => {
      if (/\/api\/render\/[^/]+\/claim$/.test(new URL(response.url()).pathname)) claims.push(`${name} ${response.status()}`);
    });
  }
  expect((await renderTool(request, "render_open", { path: "site/render.html" })).isError).toBeUndefined();
  const frames = async () => (await page.locator("#render-frames iframe").count()) + (await second.locator("#render-frames iframe").count());
  expect(await frames()).toBe(1);
  // Both tabs heard the request and raced for it; one claim won.
  await expect.poll(() => claims.length).toBe(2);
  expect(claims.filter(claim => claim.endsWith(" 200"))).toHaveLength(1);
  expect(claims.filter(claim => claim.endsWith(" 409"))).toHaveLength(1);

  // The holder alone answers the next call.
  const holder = (await page.locator("#render-frames iframe").count()) === 1 ? "first" : "second";
  claims.length = 0;
  expect(resultText(await renderTool(request, "render_snapshot"))).toContain('button "Buy"');
  expect(claims).toEqual([`${holder} 200`]);
  expect(await frames()).toBe(1);
});

test("closing the performing tab loses the render page; the next call says so", async ({ page, request }) => {
  await standardBeforeEach(page, request, { extras: RENDER_FIXTURES });
  await brokerWorkspaceCookie(page, request);
  expect((await renderTool(request, "render_open", { path: "site/render.html" })).isError).toBeUndefined();
  await page.close();
  const lost = await renderTool(request, "render_screenshot");
  expect(lost.isError).toBe(true);
  expect(resultText(lost)).toContain("The render page was lost");
  expect(resultText(lost)).toContain("call render_open again");
  const again = await renderTool(request, "render_click", { ref: "abcde1" });
  expect(resultText(again)).toContain("call render_open first");
});

async function setVisibility(tab: import("@playwright/test").Page, state: "hidden" | "visible") {
  await tab.evaluate(value => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value });
    Object.defineProperty(document, "hidden", { configurable: true, value: value === "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
}

test("hiding the performing tab retires its render page; the next call says it was lost", async ({ page, request }) => {
  await standardBeforeEach(page, request, { extras: RENDER_FIXTURES });
  await brokerWorkspaceCookie(page, request);
  expect((await renderTool(request, "render_open", { path: "site/render.html" })).isError).toBeUndefined();
  await expect(page.locator("#render-frames iframe")).toHaveCount(1);
  await setVisibility(page, "hidden");
  await expect(page.locator("#render-frames iframe")).toHaveCount(0);
  // Visible again (and still connected): the page stays gone, so nobody
  // answers the follow-up and the call says the page was lost.
  await setVisibility(page, "visible");
  const lost = await renderTool(request, "render_snapshot");
  expect(lost.isError).toBe(true);
  expect(resultText(lost)).toContain("The render page was lost");
  expect(resultText(lost)).toContain("call render_open again");
});

test("a tab hidden while its claim is in flight reports the open failed instead of performing", async ({ page, request }) => {
  await standardBeforeEach(page, request, { extras: RENDER_FIXTURES });
  await brokerWorkspaceCookie(page, request);
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  let held!: () => void;
  const holding = new Promise<void>(resolve => { held = resolve; });
  await page.route(url => /\/api\/render\/[^/]+\/claim$/.test(url.pathname), async route => {
    held();
    await released;
    await route.continue();
  });
  try {
    const call = renderTool(request, "render_open", { path: "site/render.html" });
    await holding;
    await setVisibility(page, "hidden");
    // The claim succeeds after the tab was hidden.
    release();
    const result = await call;
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("The Uatu tab was hidden before the render page opened");
    expect(resultText(result)).toContain("call render_open again");
    await expect(page.locator("#render-frames iframe")).toHaveCount(0);
  } finally {
    release();
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});

test("hiding the performing tab clears another tab's viewing indicator without another call", async ({ page, request }) => {
  await request.post("/__e2e/reset", { data: { extras: RENDER_FIXTURES } });
  await openRenderTab(page, request);
  const conversationId = await newConversation(page);
  expect((await renderTool(request, "render_open", { path: "site/render.html" }, conversationId)).isError).toBeUndefined();
  await expect(page.locator("#render-frames iframe")).toHaveCount(1);
  const other = await page.context().newPage();
  await openRenderTab(other, request);
  await other.locator("#chat-conversation-select").selectOption(conversationId);
  await expect(renderChip(other)).toContainText("Agent is viewing site/render.html");

  await setVisibility(page, "hidden");
  await expect(page.locator("#render-frames iframe")).toHaveCount(0);
  // Well inside the harness's 4 s claim timeout: the release, not a
  // timed-out call, clears it.
  await expect(renderChip(other)).toBeHidden({ timeout: 3_000 });
  // The next call still says the page was lost, at once.
  const next = await renderTool(request, "render_snapshot", {}, conversationId);
  expect(next.isError).toBe(true);
  expect(resultText(next)).toContain("The render page was lost");
});

test("an open still minting in one tab yields when another tab takes a newer open", async ({ page, request }) => {
  await standardBeforeEach(page, request, { extras: RENDER_FIXTURES });
  await brokerWorkspaceCookie(page, request);
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  let held!: () => void;
  const holding = new Promise<void>(resolve => { held = resolve; });
  let heldOnce = false;
  await page.route(url => url.pathname.endsWith("/api/html-view/tokens"), async route => {
    if (!heldOnce) {
      heldOnce = true;
      held();
      await released;
    }
    await route.continue();
  });
  try {
    // The first tab claims the first open and holds its mint.
    const first = renderTool(request, "render_open", { path: "site/render.html" });
    await holding;
    // A second tab opens; the first tab's claims now fail, so the second
    // tab takes the newer open.
    const second = await page.context().newPage();
    await second.goto("/");
    await expect(second.locator("#connection-state .connection-label")).toHaveText("Connected");
    await page.route(url => /\/api\/render\/[^/]+\/claim$/.test(url.pathname), route => route.abort());
    const newer = await renderTool(request, "render_open", { path: "site/other.html" });
    expect(newer.isError).toBeUndefined();
    await expect(second.locator("#render-frames iframe")).toHaveCount(1);
    // The first tab's mint completes: its superseded open never mounts.
    release();
    const older = await first;
    expect(older.isError).toBe(true);
    expect(resultText(older)).toContain("replaced");
    await expect(page.locator("#render-frames iframe")).toHaveCount(0);
    expect(resultText(await renderTool(request, "render_snapshot"))).toContain("Another page");
  } finally {
    release();
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});
