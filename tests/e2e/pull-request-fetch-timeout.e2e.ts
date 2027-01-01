import { PULL_REQUEST_FETCH_TIMEOUT_MS } from "../../src/shared/pull-request-fetch-timeouts";
import { expect, test } from "./fixtures";
import { resetGithub } from "./pull-request-helpers";

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

test("a slow head fetch shows the session's Git timeout and allows retry", async ({ page, request }) => {
  await resetGithub(page, request, "head-not-fetched");
  await page.goto("/?pr=639&path=docs/terminal.md");
  const fetchHead = page.locator("#preview [data-pr-file-fetch]");
  await expect(fetchHead).toBeVisible();

  // Model a detail read followed by a full Git timeout without waiting two
  // minutes. Only expire the signal passed to this route, not other reads.
  await page.evaluate(elapsed => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const deadlines = new WeakMap<AbortSignal, number>();
    AbortSignal.timeout = ms => {
      const signal = timeout(ms);
      deadlines.set(signal, ms);
      return signal;
    };
    const original = window.fetch;
    window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/api/github/fetch-refs")) {
        window.fetch = original;
        AbortSignal.timeout = timeout;
        if (init?.signal && (deadlines.get(init.signal) ?? Infinity) <= elapsed) {
          return Promise.reject(new DOMException("Timed out", "TimeoutError"));
        }
      }
      return original(input, init);
    }) as typeof fetch;
  }, PULL_REQUEST_FETCH_TIMEOUT_MS + 15_000);
  const error = "Fetching #639 from origin took longer than 120 s and was stopped.";
  await page.route("**/api/github/fetch-refs", route => route.fulfill({ status: 504, json: { error } }), { times: 1 });
  await fetchHead.click();
  await expect(page.locator("#preview [data-pr-fetch-status]")).toContainText(error);
  await fetchHead.click();
  await expect(page.locator(".pr-file-bar [data-pr-file-facts]")).toContainText("at c0ffee1 (PR head)");
});
