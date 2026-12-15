// Which tab carries out render work (add-html-view-and-agent-render, task
// 7.9): with no tab the call fails in bounded time and says Uatu must be
// open; with two tabs exactly one performs; when the performing tab closes
// the next call reports the render page lost. (The other-user path runs
// under a real Hub: agent-render-hub.e2e.ts.)

import { expect, standardBeforeEach, test } from "./fixtures";
import { brokerWorkspaceCookie, RENDER_FIXTURES, renderTool, resultText } from "./agent-render-helpers";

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
