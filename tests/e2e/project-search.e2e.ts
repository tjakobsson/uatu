import { expect, test } from "./fixtures";
import { promises as fs } from "node:fs";

import { workspacePath } from "./config";
import { openTreeFile, revealTreeRow, treeRow } from "./tree-helpers";
import { standardBeforeEach, waitForPreviewToSettle } from "./fixtures";
import { chooseView } from "./view-helpers";

// ⇧⌘F: content search across the watched roots. The matching and summary
// wording are unit-tested in `src/server/search.test.ts` and
// `src/sidebar/search-model.test.ts`; what needs a real browser is the
// streaming NDJSON consumption, the pane wiring, and the open-and-jump
// landing rule.

const SEARCH = "ControlOrMeta+Shift+f";

const FIXTURES = {
  "alpha.md": [
    "# Alpha",
    "",
    "The compare-target appears here in prose. CaseProbe sits here too.",
    "",
    "See [the docs](https://example.com/hidden-token) for more.",
  ].join("\n"),
  "beta.md": ["# Beta", "", "compare-target again, twice: compare-target."].join("\n"),
  "race.md": ["# Race", "", "RaceProbe in prose.", "", "```mermaid", "graph TD", "RaceProbe --> End", "```"].join("\n"),
};

async function openSearch(page: import("@playwright/test").Page) {
  await page.keyboard.press(SEARCH);
  await expect(page.locator("#search-query")).toBeVisible();
}

async function bootWithFileContext(
  page: import("@playwright/test").Page,
  request: import("@playwright/test").APIRequestContext,
): Promise<void> {
  await request.post("/__e2e/reset", { data: { extras: FIXTURES } });
  await page.addInitScript(documentId => {
    const originalFetch = window.fetch.bind(window);
    let initialStatePending = true;
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), window.location.origin);
      if (initialStatePending && url.pathname === "/api/state") {
        initialStatePending = false;
        url.searchParams.set("scope", "file");
        url.searchParams.set("documentId", documentId);
        input = input instanceof Request ? new Request(url, input) : url;
      }
      return originalFetch(input, init);
    };
  }, workspacePath("alpha.md"));
  await page.reload();
}

test.beforeEach(async ({ page, request }) => {
  await standardBeforeEach(page, request);
  await request.post("/__e2e/reset", { data: { extras: FIXTURES } });
  await page.goto("/");
  // Let the fresh page finish booting before a test drives it: "Connected"
  // means its live state has been applied, and the preview has caught up
  // with the selection. Keys pressed while the first frame is still landing
  // can go to an element that boot is about to re-render.
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await waitForPreviewToSettle(page);
});

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

test("finds matches across files, grouped, with counts", async ({ page }) => {
  await openSearch(page);
  await page.locator("#search-query").fill("compare-target");

  await expect(page.locator("#search-summary")).toHaveText("3 results · 2 files", {
    timeout: 10_000,
  });
  await expect(page.locator(".search-file")).toHaveCount(2);
  await expect(page.locator(".search-hit")).toHaveCount(3);

  // Each row carries its line number and highlights the matched span.
  await expect(page.locator(".search-hit").first().locator(".search-hit-line")).toHaveText("3");
  await expect(page.locator(".search-hit").first().locator("mark")).toHaveText("compare-target");
});

test("the pane is revealed by the shortcut even when hidden", async ({ page }) => {
  // Search defaults to hidden — it is opened on demand.
  await expect(page.locator("#search-query")).toBeHidden();
  await openSearch(page);
  await expect(page.locator('.sidebar-pane[data-pane-id="search"]')).toBeVisible();
  // Revealing search must not disturb the panes the user already arranged.
  await expect(page.locator('.sidebar-pane[data-pane-id="files"]')).toBeVisible();
});

test("a short query invites a longer one instead of searching", async ({ page }) => {
  await openSearch(page);
  await page.locator("#search-query").fill("c");
  await expect(page.locator("#search-summary")).toHaveText(/Type 2\+/);
  await expect(page.locator(".search-hit")).toHaveCount(0);
});

test("a query with no matches reports it", async ({ page }) => {
  await openSearch(page);
  await page.locator("#search-query").fill("zzznotpresentzzz");
  await expect(page.locator("#search-summary")).toHaveText("No results", { timeout: 10_000 });
});

test("an invalid regular expression is reported, not thrown", async ({ page }) => {
  await openSearch(page);
  await page.locator("#search-regex").click();
  await page.locator("#search-query").fill("(unterminated");
  await expect(page.locator("#search-summary")).toHaveText("Invalid pattern", { timeout: 10_000 });
  await expect(page.locator("#search-query")).toHaveValue("(unterminated");
});

test("match options narrow the result set", async ({ page }) => {
  // A token unique to these fixtures — the shared workspace must not be able
  // to contribute matches and blur the assertion.
  await openSearch(page);
  await page.locator("#search-query").fill("caseprobe");
  await expect(page.locator("#search-summary")).toHaveText("1 result · 1 file", {
    timeout: 10_000,
  });

  // The file says "CaseProbe"; the query is lowercase.
  await page.locator("#search-case").click();
  await expect(page.locator("#search-summary")).toHaveText("No results", { timeout: 10_000 });
});

test("activating a prose match opens the document and highlights it", async ({ page }) => {
  await openSearch(page);
  await page.locator("#search-query").fill("compare-target");
  await expect(page.locator(".search-hit").first()).toBeVisible({ timeout: 10_000 });

  await page.locator(".search-hit").first().click();
  await expect(page.locator("#preview-path")).toHaveText("alpha.md");

  // Painted through the same highlight registry the find bar uses.
  await expect
    .poll(() =>
      page.evaluate(() => {
        const registry = (CSS as unknown as { highlights: Map<string, { size: number }> }).highlights;
        return registry.get("uatu-find-current")?.size ?? 0;
      }),
    )
    .toBe(1);
});

test("the match stays marked from view to view and through a reload of the file, until the search is cleared", async ({ page }) => {
  const marked = () => page.evaluate(() => {
    const range = [...(CSS as unknown as { highlights: Map<string, Iterable<Range>> }).highlights.get("uatu-find-current") ?? []][0];
    return range?.startContainer.isConnected ? `${range} ${range.startContainer.parentElement!.closest(".uatu-cl") ? "source" : "rendered"}` : null;
  });
  await openSearch(page);
  await page.locator("#search-query").fill("compare-target");
  await page.locator(".search-hit").first().click();
  await expect.poll(marked).toBe("compare-target rendered");
  for (const [view, shown] of [["source", "source"], ["both", "source"], ["rendered", "rendered"], ["source", "source"]]) {
    await page.locator(`#view-${view}`).click();
    await expect.poll(marked, { message: view }).toBe(`compare-target ${shown}`);
  }
  await fs.appendFile(workspacePath("alpha.md"), "\nOne more line.\n");
  await expect(page.locator("#preview")).toContainText("One more line.");
  await expect.poll(marked).toBe("compare-target source");
  await page.getByRole("button", { name: "Clear search" }).click();
  await expect.poll(marked).toBeNull();
  await chooseView(page, "rendered");
  await expect(page.locator("#preview h1")).toBeVisible();
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  expect(await marked()).toBeNull();
});

for (const action of ["another hit", "clear", "hide"] as const) {
  test(`a late diagram source lookup cannot reveal the old prose hit after ${action}`, async ({ page }) => {
    await openSearch(page);
    await page.locator("#search-query").fill("RaceProbe");
    const hits = page.locator(".search-hit");
    await expect(hits).toHaveCount(2);
    // Hold only the first Source response, so a second hit can finish first.
    const gate = await page.evaluateHandle(() => {
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      let started!: () => void;
      const ready = new Promise<void>(resolve => { started = resolve; });
      const json = Response.prototype.json;
      Response.prototype.json = async function () {
        const body = await json.call(this);
        if (this.url.includes("/api/document?") && this.url.includes("view=source")) {
          Response.prototype.json = json;
          started();
          await held;
        }
        return body;
      };
      return { ready, release };
    });
    await hits.first().click();
    await gate.evaluate(g => g.ready);
    const diagram = page.locator("#preview .mermaid.is-search-match");
    if (action === "another hit") {
      await hits.last().click();
      await expect(diagram).toHaveCount(1);
    } else {
      await page.locator(action === "clear" ? "#search-clear" : '[data-pane-hide="search"]').click();
    }
    await gate.evaluate(g => {
      g.release();
      return new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    });
    expect(await page.evaluate(() => CSS.highlights.get("uatu-find-current")?.size ?? 0)).toBe(0);
    expect(await diagram.count()).toBe(action === "another hit" ? 1 : 0);
  });
}

test("a search hit whose document cannot be reloaded is not revealed in the kept render", async ({ page }) => {
  // beta.md changed on disk and its reload is failing, so the preview keeps
  // the older render. The search answers from the new file, whose matches
  // sit elsewhere; revealing a hit's ordinal in the old render would mark the
  // wrong place, so nothing is marked until the file loads.
  // The retry schedule runs in real time (about 14 s) before the click.
  test.setTimeout(60_000);
  await openTreeFile(page, "beta.md");
  await expect(page.locator("#preview")).toContainText("compare-target again");
  let failing = false;
  await page.route("**/api/document?*", route => {
    const id = new URL(route.request().url()).searchParams.get("id") ?? "";
    if (failing && id.endsWith("/beta.md")) return route.fulfill({ status: 500, json: { error: "document render failed" } });
    return route.continue();
  });
  failing = true;
  await fs.writeFile(workspacePath("beta.md"), "# Beta\n\ncompare-target first.\n\nThen compare-target last.\n", "utf8");
  // Let the retry schedule run out, so the notice reads "Retrying…" again
  // only once the click's own load below has failed.
  await expect(page.getByRole("button", { name: "Retry loading this file" })).toBeVisible({ timeout: 20_000 });

  await openSearch(page);
  await page.locator("#search-query").fill("compare-target");
  const betaHit = page.locator(".search-hit").filter({ hasText: "Then compare-target last." });
  await expect(betaHit).toBeVisible({ timeout: 10_000 });
  await betaHit.click();
  // The page has handled the click's failed load once the notice says it is
  // retrying; the search's reveal would have run by then.
  await expect(page.locator("#preview-reload-notice .preview-reload-message"))
    .toHaveText("This file couldn't be reloaded. Retrying…");
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  const marked = await page.evaluate(() =>
    (CSS as unknown as { highlights: Map<string, { size: number }> }).highlights.get("uatu-find-current")?.size ?? 0);
  expect(marked).toBe(0);
  await expect(page.locator("#preview")).toContainText("compare-target again");
});

test("a match that exists only in source falls back to Source view", async ({ page }) => {
  // The link's URL is in the file but never rendered as text, so landing in
  // Rendered view would scroll to nothing.
  await openSearch(page);
  await page.locator("#search-query").fill("hidden-token");
  await expect(page.locator(".search-hit").first()).toBeVisible({ timeout: 10_000 });

  await page.locator(".search-hit").first().click();
  await expect(page.locator("#preview-path")).toHaveText("alpha.md");
  await expect(page.locator("#view-source")).toHaveAttribute("aria-checked", "true");
  await expect
    .poll(() =>
      page.evaluate(() => {
        const registry = (CSS as unknown as { highlights: Map<string, { size: number }> }).highlights;
        return registry.get("uatu-find-current")?.size ?? 0;
      }),
    )
    .toBe(1);
});

test("the second hit of a repeated string reveals that hit, not the first", async ({
  page,
  request,
}) => {
  // Every row for a repeated string used to reveal the first occurrence,
  // because the reveal searched by text alone. The row knows which occurrence
  // it is; landing on the wrong one is silent and easy to miss.
  await request.post("/__e2e/reset", {
    data: {
      extras: {
        "repeats.md": ["# Repeats", "", "marker one", "", "marker two", "", "marker three"].join(
          "\n",
        ),
      },
    },
  });
  await page.reload();
  await openSearch(page);
  await page.locator("#search-query").fill("marker");
  await expect(page.locator(".search-hit")).toHaveCount(3, { timeout: 10_000 });

  // Occurrence index is carried on the row.
  await expect(page.locator(".search-hit").nth(2)).toHaveAttribute("data-occurrence", "2");

  await page.locator(".search-hit").nth(2).click();
  await expect(page.locator("#preview-path")).toHaveText("repeats.md");

  // The highlighted range must sit in the third paragraph, not the first.
  const revealed = await page.evaluate(() => {
    const registry = (CSS as unknown as {
      highlights: Map<string, Set<Range>>;
    }).highlights;
    const current = registry.get("uatu-find-current");
    const range = current ? [...current][0] : null;
    return range?.startContainer.textContent ?? null;
  });
  expect(revealed).toContain("three");
});

test("a widened result outside the scope still opens", async ({ page, request }) => {
  // "Search all roots" can surface documents the session scope excludes.
  // Opening one used to 404 into "Document unavailable", because /api/document
  // resolves against the scoped roots — the escape hatch showed results it
  // could not open.
  await revealTreeRow(page, "alpha.md");
  await openTreeFile(page, "alpha.md");
  await expect(page.locator("#preview-path")).toHaveText("alpha.md");

  await bootWithFileContext(page, request);

  await openSearch(page);
  await expect(page.locator("#search-scope")).toContainText("Scoped to one file", {
    timeout: 15_000,
  });
  await page.locator('[data-search-scope="all"]').click();
  await page.locator("#search-query").fill("compare-target");
  await expect(page.locator("#search-summary")).toHaveText("3 results · 2 files", {
    timeout: 15_000,
  });

  // beta.md is outside the scope; opening it must land on the document.
  const outside = page.locator(".search-file", { hasText: "beta.md" }).locator(".search-hit").first();
  await outside.click();
  await expect(page.locator("#preview-path")).toHaveText("beta.md");
  await expect(page.locator("#preview")).not.toContainText("unavailable");
});

test("arrow keys walk results and Enter opens the focused one", async ({ page }) => {
  await openSearch(page);
  await page.locator("#search-query").fill("compare-target");
  await expect(page.locator(".search-hit")).toHaveCount(3, { timeout: 10_000 });

  // Focus must survive the results' re-render when the stream completes.
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".search-hit").nth(0)).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".search-hit").nth(1)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("#preview-path")).not.toHaveText("README.md");
});

test("ignored visibility controls search while exposure excludes and binaries stay out", async ({ page, request }) => {
  await request.post("/__e2e/reset", {
    data: {
      uatuConfig: { ignore: { exclude: ["private.md"] } },
      extras: {
        ".gitignore": "secret.md\n",
        "secret.md": "compare-target is in here too\n",
        "visible.md": "compare-target is here\n",
        "private.md": "compare-target is exposure-excluded\n",
        "data.bin": "compare-target\0binary content",
      },
      git: true,
    },
  });
  await page.reload();
  await openSearch(page);
  await page.locator("#search-query").fill("compare-target");
  await expect(page.locator(".search-file")).toHaveCount(2, { timeout: 10_000 });
  await expect(page.locator(".search-file-path").filter({ hasText: "secret.md" })).toHaveCount(1);
  await expect(page.locator(".search-file-path").filter({ hasText: "visible.md" })).toHaveCount(1);
  await expect(page.locator(".search-file-path").filter({ hasText: /private\.md|data\.bin/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Files options", exact: true }).click();
  await page.getByRole("checkbox", { name: "Show ignored files" }).uncheck();
  await page.getByRole("button", { name: "Files options", exact: true }).click();
  await expect(page.locator(".search-file")).toHaveCount(0);
  await page.locator("[data-search-rerun]").click();
  await expect(page.locator(".search-file")).toHaveCount(1);
  await expect(page.locator(".search-file-path")).toContainText("visible.md");
});

test("results are marked stale when a watched file changes", async ({ page }) => {
  await openSearch(page);
  await page.locator("#search-query").fill("compare-target");
  await expect(page.locator(".search-hit")).toHaveCount(3, { timeout: 10_000 });

  await fs.writeFile(workspacePath("beta.md"), "# Beta\n\nrewritten\n", "utf8");

  // Marked, not silently re-run: rows must not jump under the reader.
  await expect(page.locator("#search-notice")).toContainText("changed since", { timeout: 10_000 });
  await expect(page.locator(".search-hit")).toHaveCount(3);
});

test("deleting a file with visible results marks them stale", async ({ page }) => {
  // Deletion broadcasts no changedId — there is no document to point at — so
  // the change-driven staleness path misses it and rows for a file that is
  // gone would keep looking current.
  await openSearch(page);
  await page.locator("#search-query").fill("compare-target");
  await expect(page.locator(".search-hit")).toHaveCount(3, { timeout: 10_000 });

  await fs.rm(workspacePath("beta.md"));

  await expect(page.locator("#search-notice")).toContainText("changed since", { timeout: 10_000 });
});

test.describe("global routing", () => {
  test("⇧⌘F opens project search even with the terminal active", async ({ page, request }) => {
    const token = (await request.get("/__e2e/terminal-token")).json() as Promise<{
      enabled: boolean;
      token: string;
    }>;
    const terminal = await token;
    test.skip(!terminal.enabled, "terminal backend unavailable on this platform");
    await page.goto(`/?t=${encodeURIComponent(terminal.token)}`);
    await page.locator("#terminal-toggle").click();
    await expect(page.locator("#terminal-panel")).toBeVisible();
    // Click the panes container rather than a fixed offset in the panel — the
    // header's controls move with the panel's width.
    // Wait for a pane to exist before clicking into it — on a cold start the
    // panel is visible before its first pane is mounted, and this test is
    // about the shortcut, not about how fast the terminal comes up.
    await expect(page.locator(".terminal-pane-host").first()).toBeVisible({ timeout: 15_000 });
    await page.locator(".terminal-pane-host").first().click({ position: { x: 10, y: 10 } });

    await openSearch(page);
    // Project search, not the terminal find bar.
    await expect(page.locator("#search-query")).toBeVisible();
    await expect(page.locator("#find-query")).toBeHidden();
  });

  test("⌘F and ⇧⌘F are different features", async ({ page }) => {
    // alpha.md must be on screen before clicking into the preview, so the
    // click and ⌘F act on the document the test opened — not on the previous
    // one while alpha.md's mount replaces it underneath them.
    await openTreeFile(page, "alpha.md");
    await page.locator("#preview").click({ position: { x: 10, y: 10 } });

    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#find-query")).toBeVisible();
    await expect(page.locator("#search-query")).toBeHidden();

    await page.keyboard.press("Escape");
    await openSearch(page);
    await expect(page.locator("#search-query")).toBeFocused();
  });
});

test("a scoped session searches only the scope until widened", async ({ page, request }) => {
  await revealTreeRow(page, "alpha.md");
  await openTreeFile(page, "alpha.md");
  await expect(page.locator("#preview-path")).toHaveText("alpha.md");

  // Recreate the harness in the CLI's single-file shape. Scope is immutable
  // child capability plus explicit request context, not a mutation endpoint.
  await bootWithFileContext(page, request);

  await openSearch(page);
  // The pane naming the scope proves the client has the scoped state; typing
  // before that would race the SSE snapshot on a cold start.
  await expect(page.locator("#search-scope")).toContainText("Scoped to one file", {
    timeout: 15_000,
  });

  await page.locator("#search-query").fill("compare-target");
  // Assert on the settled summary rather than a transient row count — the
  // sweep streams, so counts pass through intermediate values.
  await expect(page.locator("#search-summary")).toHaveText("1 result · 1 file", {
    timeout: 15_000,
  });

  // The escape hatch: a single-file scope would otherwise make search useless.
  await page.locator('[data-search-scope="all"]').click();
  await expect(page.locator("#search-summary")).toHaveText("3 results · 2 files", {
    timeout: 15_000,
  });
});
