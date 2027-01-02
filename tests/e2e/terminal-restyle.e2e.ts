import { expect, test } from "./fixtures";
import { authorizeTerminal, waitForTerminalReady } from "./terminal-helpers";

// xterm measures its font by writing characters into a hidden element and
// reading its width back, a style pass each time. A `:has()` rule on the root
// that a change inside the panel could satisfy makes each pass restyle every
// element of the page, and showing the terminal then blocks it for a quarter
// of a second. The count of restyled elements is the check; time is not.
test("a text change inside the terminal restyles the terminal, not the page @perf", async ({ page, request }) => {
  await request.post("/__e2e/reset");
  test.skip(!(await authorizeTerminal(page, request)), "terminal backend unavailable");
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await page.locator("#terminal-toggle").click();
  await waitForTerminalReady(page);

  const events: Array<{ name: string; args: { elementCount?: number } }> = [];
  const cdp = await page.context().newCDPSession(page);
  cdp.on("Tracing.dataCollected", ({ value }) => events.push(...value as unknown as typeof events));
  await cdp.send("Tracing.start", { traceConfig: { includedCategories: ["devtools.timeline"] } });
  const elements = await page.evaluate(() => {
    const probe = document.querySelector<HTMLElement>(".xterm-char-measure-element")!;
    for (const text of ["W", "i", "m", "."]) {
      probe.textContent = text.repeat(32);
      void probe.offsetWidth;
    }
    return document.querySelectorAll("*").length;
  });
  const complete = new Promise(resolve => cdp.once("Tracing.tracingComplete", resolve));
  await cdp.send("Tracing.end");
  await complete;

  const passes = events.filter(event => event.name === "UpdateLayoutTree").map(event => event.args.elementCount ?? 0);
  expect(passes.length).toBeGreaterThanOrEqual(4);
  expect(elements).toBeGreaterThan(400);
  // A pass of the page's own may fall in between: all four of ours may not be large.
  expect(passes.filter(count => count > elements / 4).length).toBeLessThan(4);
});
