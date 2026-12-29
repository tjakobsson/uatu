// Base-path e2e: boots the REAL CLI (`uatu serve --base-path /s/e2e/`) —
// not the e2e harness server — so the production shell relocation (Bun
// HTMLBundle chunk rewriting, meta injection) is what's under test, and
// drives the core flows through the prefix: shell boot, /api/state, document
// selection with prefixed pushState URLs, terminal auth, and the
// outside-prefix 404 wall.
//
// Live reload is NOT asserted here: the SPA's one live stream is the hub's
// `/api/hub/live`, which a bare child does not serve, so this page runs with
// its stream refused (the channel keeps backing off; the shell must boot and
// work regardless). Live reload through a prefix is covered by the
// hub-served e2e added for task 8.1 of hub-brokered-live-stream.
//
// This file deliberately imports from @playwright/test directly: it owns its
// own server child (the CLI run from source, real-cli.ts) instead of the
// worker fixture's harness server.

import { test, expect } from "@playwright/test";

import { startRealCli, type RealCli } from "./real-cli";
import { revealTreeRow, treeRow } from "./tree-helpers";

const BASE_PATH = "/s/e2e/";

let cli: RealCli | null = null;
let sessionUrl = "";
let origin = "";

test.beforeAll(async () => {
  cli = await startRealCli({
    name: "uatu-base-path-e2e",
    files: {
      "README.md": "# Base Path\n\nhello from the prefix\n",
      "other.md": "# Other\n\nsecond document\n",
    },
    // The chunked bundle the binary ships, whose relocation is under test.
    bundle: "production",
    args: ["--base-path", BASE_PATH],
  });
  sessionUrl = cli.url;
  origin = new URL(sessionUrl).origin;
});

test.afterAll(async () => {
  await cli?.stop();
});

test("the printed session URL carries the base path", () => {
  expect(new URL(sessionUrl).pathname).toBe(BASE_PATH);
});

test("the SPA boots under the prefix and loads state", async ({ page }) => {
  await page.goto(sessionUrl);
  // The production chunks are what is under test, not the dev bundle.
  await expect(page.locator('script[src*="/chunk-"]')).toHaveCount(1);
  await expect(page.locator('script[src*="/_bun/"]')).toHaveCount(0);
  await expect(page.locator(".sidebar")).toBeVisible();
  // The injected boot value reached the client.
  await expect(page.locator('meta[name="uatu-base-path"]')).toHaveAttribute("content", BASE_PATH);
  // The tree rendered from /s/e2e/api/state.
  await revealTreeRow(page, "README.md");
  await expect(treeRow(page, "README.md")).toBeVisible();
});

test("selecting a document produces a prefixed pushState URL and deep links resolve", async ({ page }) => {
  await page.goto(sessionUrl);
  await revealTreeRow(page, "other.md");
  await treeRow(page, "other.md").click();
  await expect(page).toHaveURL(new RegExp(`${BASE_PATH}other\\.md$`));
  await expect(page.locator("#preview")).toContainText("second document");

  // Direct-link arrival at the prefixed document URL.
  await page.goto(`${origin}${BASE_PATH}README.md`);
  await expect(page.locator("#preview")).toContainText("hello from the prefix");
});

test("the shell boots and stays usable while its live stream is refused", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await page.goto(sessionUrl);
  await revealTreeRow(page, "README.md");
  await treeRow(page, "README.md").click();
  await expect(page.locator("#preview")).toContainText("hello from the prefix");
  // No hub answers the live route here; the indicator says so and the
  // channel's retry cycle throws nothing at the page.
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Reconnecting", { timeout: 15_000 });
  expect(pageErrors).toEqual([]);
});

test("requests outside the prefix are 404", async ({ request }) => {
  const state = await request.get(`${origin}/api/state`);
  expect(state.status()).toBe(404);
  const doc = await request.get(`${origin}/README.md`, { headers: { accept: "text/html" } });
  expect(doc.status()).toBe(404);
  // The root too: the raw HTMLBundle must not leak an unrelocated shell.
  const root = await request.get(`${origin}/`, { headers: { accept: "text/html" } });
  expect(root.status()).toBe(404);
});

test("terminal auth promotes the token to a base-path-scoped cookie", async ({ request }) => {
  const token = new URL(sessionUrl).searchParams.get("t");
  test.skip(!token, "terminal backend unavailable — no token in the session URL");

  const response = await request.post(`${origin}${BASE_PATH}api/auth`, {
    data: { token },
  });
  expect(response.status()).toBe(200);
  const setCookie = response.headers()["set-cookie"] ?? "";
  expect(setCookie).toContain(`Path=${BASE_PATH}`);

  // The same endpoint outside the prefix does not exist.
  const outside = await request.post(`${origin}/api/auth`, { data: { token } });
  expect(outside.status()).toBe(404);
});

test("the manifest is relocated under the prefix", async ({ request }) => {
  // Default (base-path) manifest scope: a generic --base-path mount does
  // not own its origin, so scope stays confined to the prefix. The hub's
  // origin-scope mode is covered by the routes unit tests.
  const manifestResponse = await request.get(`${origin}${BASE_PATH}manifest.webmanifest`);
  expect(manifestResponse.status()).toBe(200);
  const manifest = (await manifestResponse.json()) as { start_url: string; scope: string };
  expect(manifest.start_url).toBe(BASE_PATH);
  expect(manifest.scope).toBe(BASE_PATH);
});
