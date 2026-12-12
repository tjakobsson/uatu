// Shared Playwright setup, worker-scoped server fixture, and feature-test
// helpers. Tests import `{ test, expect }` from THIS file (not from
// `@playwright/test`) so each Playwright worker gets its own server on a
// distinct port + workspace path. `playwright.config.ts` therefore omits the
// global `webServer` config — the fixture below handles spawn/teardown.

import { test as base, expect, type APIRequestContext, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";

import { E2E_FIXTURE_ROOT } from "./config";
import { waitForPortsFree, workerServerPort } from "./ports";
import { stopChild } from "./process-fixtures";
import { treeRow } from "./tree-helpers";

// The worker workspaces live in `.e2e/`, a git-ignored directory INSIDE the
// uatu checkout. Left alone, git discovery from a workspace without its own
// `.git` walks up to the checkout, so every watcher refresh diffs the whole
// developer tree (seconds under load, and `maxBuffer` overflows on a large
// diff) and the tests see whatever the developer has uncommitted. Stopping
// discovery at the workspace's parent makes those workspaces what they look
// like — plain folders — while a `git: true` reset still finds the repository
// it initializes at the workspace root.
function gitCeilingFor(workspace: string): string {
  const inherited = process.env.GIT_CEILING_DIRECTORIES;
  const ceiling = path.dirname(workspace);
  return inherited ? `${ceiling}${path.delimiter}${inherited}` : ceiling;
}

type WorkerFixtures = {
  /** The port the worker's dedicated server is listening on. */
  serverPort: number;
};

export const test = base.extend<{}, WorkerFixtures>({
  serverPort: [
    async ({}, use, workerInfo) => {
      // The port follows the worker's parallel slot (see ports.ts for why
      // not workerIndex). The workspace keeps workerIndex: a replacement
      // worker must not inherit a predecessor's leftover files.
      const port = workerServerPort(workerInfo.parallelIndex);
      const workspace = path.resolve(
        process.env.UATU_E2E_WORKSPACE_ROOT ?? path.join(process.cwd(), ".e2e"),
        `watch-docs-w${workerInfo.workerIndex}`,
      );

      // CRITICAL: set env on the WORKER PROCESS too. `workspacePath()` is
      // called from test code (worker process), not the server child. If
      // only the server sees the env, the worker writes files to the
      // default `.e2e/watch-docs` while the server watches the per-worker
      // path — writes never reach the watcher.
      process.env.UATU_E2E_PORT = String(port);
      process.env.UATU_E2E_WORKSPACE = workspace;

      await waitForPortsFree([port]);

      const binary = process.env.UATU_E2E_BINARY;
      // The harness reads tests/e2e/bunfig.toml (see there for why); keep
      // this command in step with HarnessBackend in hub-server.ts.
      const harness = ["--config=tests/e2e/bunfig.toml", "run", "tests/e2e/server.ts"];
      const child = spawn(binary ?? "bun", binary ? [] : harness, {
        env: {
          ...process.env,
          UATU_E2E_PORT: String(port),
          UATU_E2E_WORKSPACE: workspace,
          GIT_CEILING_DIRECTORIES: gitCeilingFor(workspace),
          // The harness exits when this worker's stdin pipe closes, so a
          // worker that dies without its teardown frees the port anyway.
          UATU_E2E_EXIT_ON_STDIN_CLOSE: "1",
        },
        stdio: ["pipe", "pipe", "inherit"],
      });

      // Wait for the "http://127.0.0.1:<port>" announce line on stdout.
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          reject(new Error(`e2e server (worker ${workerInfo.workerIndex}, port ${port}) did not start within 30s`));
        }, 30_000);
        child.stdout?.on("data", (chunk: Buffer) => {
          if (chunk.toString().includes(`127.0.0.1:${port}`)) {
            clearTimeout(timeout);
            resolve();
          }
        });
        child.on("error", reject);
        child.on("exit", code => {
          clearTimeout(timeout);
          reject(new Error(`e2e server (port ${port}) exited early (code ${code}) before announcing readiness`));
        });
      });

      await use(port);

      // Teardown. SIGTERM first; if it doesn't exit, SIGKILL.
      await stopChild(child);
    },
    { scope: "worker", auto: true },
  ],

  // Pin `baseURL` to the worker's server so every page.goto / request hits
  // the right port without test code having to think about it.
  baseURL: async ({ serverPort }, use) => {
    await use(`http://127.0.0.1:${serverPort}`);
  },
});

export { expect };

// What a suite adds to the fixture workspace for its tests, written by the
// reset before the session starts: text files as the reset's `extras`, binary
// files (images) base64-encoded as its `binaryExtras`.
export type WorkspaceSeed = {
  extras?: Record<string, string>;
  files?: Record<string, Uint8Array>;
};

// The fixture workspace's file count, plus every seeded path it does not
// already have: what the indexed count reads once discovery has finished.
async function expectedFileCount(seed: WorkspaceSeed): Promise<number> {
  const seeded = new Set([...Object.keys(seed.extras ?? {}), ...Object.keys(seed.files ?? {})]);
  let added = 0;
  for (const relativePath of seeded) {
    const present = await fs.access(path.join(E2E_FIXTURE_ROOT, relativePath)).then(() => true, () => false);
    if (!present) added += 1;
  }
  return FIXTURE_FILE_COUNT + added;
}

const FIXTURE_FILE_COUNT = 18;

// Standard per-test boot used by the vast majority of feature suites: reset
// the workspace (with the suite's `seed`, if any), clear browser-side
// persisted preferences, wait for the tree to mount, and establish a clean
// baseline (README.md selected, follow off). In touch mode (an `isMobile`
// project) the tree lives in the Files tab: the baseline is checked there
// and the page is left on the Preview tab.
//
// Follow's boot state is non-deterministic because @pierre/trees can fire
// `onSelectionChange` asynchronously after our synchronous programmatic-
// update guard closes, occasionally flipping follow to false via Rule A.
// Rather than assert a specific boot state, normalize to follow=false by
// clicking the chip if and only if it's currently `aria-pressed="true"`.
// Either way the assertion below locks the deterministic post-state in.
//
// Two waits end the baseline, both on real conditions:
//  - Follow is normalized before the path is asserted, so no watcher frame
//    that lands after this function returns can move the selection.
//  - The client's semantic persistence coalesces writes for 50ms. Many tests
//    reset the harness again straight after this baseline; the follow=false
//    PATCH must have landed first, or it would repopulate the personal state
//    that later reset cleared. Every path to follow=false persists it, so the
//    server holding follow=false is the proof.
export async function standardBeforeEach(page: Page, request: APIRequestContext, seed: WorkspaceSeed = {}): Promise<void> {
  const binaryExtras = seed.files && Object.fromEntries(Object.entries(seed.files).map(([relativePath, contents]) => [relativePath, Buffer.from(contents).toString("base64")]));
  await request.post("/__e2e/reset", seed.extras || binaryExtras ? { data: { extras: seed.extras, binaryExtras } } : undefined);
  await page.goto("/");
  // Clear browser-side persisted preferences so a prior test cannot leak
  // state into this one. localStorage persists across tests within the same
  // Playwright worker; the workspace reset above does not touch the browser.
  await page.evaluate(() => {
    try {
      window.localStorage.clear();
    } catch {
      // best-effort
    }
  });
  await page.reload();
  const touch = (await page.locator("html").getAttribute("data-ui-mode")) === "touch";
  if (touch) {
    // Boot loads the first preview only while Preview is the tab in front:
    // with Files in front it is deferred until Preview is shown again. So
    // the first preview mounts before the switch to Files, never after it.
    await expect(page.locator("#preview-path")).toHaveText("README.md");
    await page.locator("#touch-tab-files").click();
  }
  // Tree rows are rendered inside `@pierre/trees`' shadow DOM with
  // `role="treeitem"` and `data-item-path` — Playwright pierces the shadow
  // root automatically when given a CSS selector.
  await expect(treeRow(page, "README.md")).toBeVisible();
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await expect(page.locator("#document-count")).toHaveAttribute("aria-label", `${await expectedFileCount(seed)} files`);
  await waitForPreviewToSettle(page);
  await expect(page.locator("#preview-path")).toHaveText("README.md");
  await normalizeFollowOff(page);
  // Follow is off, so the selection can no longer be moved by a file event.
  await expect(page.locator("#preview-path")).toHaveText("README.md");
  await expect.poll(
    async () => (await request.get("/api/personal-state").then(response => response.json())).follow,
    { message: "follow=false persisted to the personal state" },
  ).toBe(false);
  if (touch) {
    await page.locator("#touch-tab-preview").click();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
  }
}

// Turn Follow off by clicking the chip iff it is on. Reading the chip and
// clicking it are two steps, and the boot-time Rule A flip (above) can land
// between them — the click would then turn Follow back ON. Re-check after the
// click and repeat until the chip rests at off; the flip only ever turns
// Follow off, so this converges.
export async function normalizeFollowOff(page: Page): Promise<void> {
  const chip = page.locator("#follow-toggle");
  await expect(async () => {
    if ((await chip.getAttribute("aria-pressed")) === "true") {
      await clickFollowChip(page);
    }
    await expect(chip).toHaveAttribute("aria-pressed", "false", { timeout: 1_000 });
  }, "follow normalized to off").toPass({ timeout: 10_000 });
}

// Clicks the Follow chip. Touch mode keeps it in the sidebar header's menu
// (follow-mode spec): open the menu around the click, then close it again.
export async function clickFollowChip(page: Page): Promise<void> {
  const chip = page.locator("#follow-toggle");
  const menu = page.locator("#sidebar-menu-toggle");
  const inMenu = !(await chip.isVisible()) && (await menu.isVisible());
  if (inMenu) await menu.click();
  await chip.click();
  if (inMenu) {
    await menu.click();
    await expect(menu).toHaveAttribute("aria-expanded", "false");
  }
}

// Git Log defaults to hidden (declutter-sidebar-defaults change); tests
// that assert its contents reveal it through the panes menu first.
export async function showGitLogPane(page: Page): Promise<void> {
  const pane = page.locator('[data-pane-id="git-log"]');
  if (await pane.isVisible()) return;
  await page.locator("#panels-toggle").click();
  await page.locator('#panels-menu label:has-text("Git Log") input').check();
  await page.locator("#panels-toggle").click();
  await expect(pane).toBeVisible();
}

// The preview has caught up with the selection: the document the URL names
// is the one on screen. Selecting a document rewrites the URL at once
// (push/replaceSelection), while `#preview-path` is written only when that
// document's payload has been applied — so the two agree exactly when no
// selection is still loading. Fails, rather than falling through, when they
// never agree. For the e2e harness's root-mounted session.
export async function waitForPreviewToSettle(page: Page): Promise<void> {
  await expect.poll(
    () => page.evaluate(() => {
      const shown = document.querySelector("#preview-path")?.textContent?.trim() ?? "";
      const selected = decodeURIComponent(window.location.pathname).replace(/^\//, "");
      return shown.length > 0 && shown === selected
        ? "settled"
        : `preview shows "${shown}" while the selection is "${selected}"`;
    }),
    { message: "preview settled on the selected document" },
  ).toBe("settled");
}

export function sidebarPanesFitVisibleHeight(page: Page): () => Promise<boolean> {
  return async () =>
    page.evaluate(() => {
      const body = document.querySelector<HTMLElement>(".sidebar-body");
      const panes = Array.from(document.querySelectorAll<HTMLElement>(".sidebar-pane:not([hidden])"));
      if (!body || panes.length === 0) {
        return false;
      }
      const bodyBox = body.getBoundingClientRect();
      const lastPaneBox = panes.at(-1)?.getBoundingClientRect();
      return Boolean(lastPaneBox && lastPaneBox.bottom <= bodyBox.bottom + 1);
    });
}
