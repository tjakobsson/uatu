import { expect, test } from "./fixtures";
import { promises as fs } from "node:fs";

import { workspacePath } from "./config";
import { openTreeFile, revealTreeRow, treeRow } from "./tree-helpers";
import { standardBeforeEach } from "./fixtures";
import { flushPageRequests } from "./sync-helpers";
import { chooseLayout, chooseView, toggleWrap } from "./view-helpers";

test.beforeEach(async ({ page, request }) => {
  await standardBeforeEach(page, request);
});

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

test("Wrap toggle is hidden in Rendered, visible in Source, and persists across reload", async ({
  page,
}) => {
  // README.md opens in Rendered view — wrap is meaningless there.
  await expect(page.locator("#view-rendered")).toHaveAttribute("aria-checked", "true");
  await expect(page.locator("#wrap-control")).toBeHidden();

  // Source view surfaces the toggle, on for prose: the whole-file source <pre>
  // has the wrap class.
  await chooseView(page, "source");
  await expect(page.locator("#wrap-control")).toBeVisible();
  await expect(page.locator("#wrap-toggle")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("pre.uatu-source-pre.is-wrapped")).toBeVisible();

  // Turn it off.
  await toggleWrap(page);
  await expect(page.locator("#wrap-toggle")).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("pre.uatu-source-pre:not(.is-wrapped)")).toBeVisible();

  // Back to Rendered: toggle hides again (preference retained).
  await chooseView(page, "rendered");
  await expect(page.locator("#wrap-control")).toBeHidden();

  // Reload: preference persisted. Returning to Source shows it off and the
  // source block unwrapped without re-toggling.
  await page.reload();
  await chooseView(page, "source");
  await expect(page.locator("#wrap-toggle")).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("pre.uatu-source-pre:not(.is-wrapped)")).toBeVisible();
});

test("one Wrap preference spans Source and Diff", async ({ page, request }) => {
  // Git workspace so feature.md has a real diff.
  await request.post("/__e2e/reset", {
    data: {
      git: true,
      dirty: { "feature.md": "# Feature\n\nCommitted branch change.\n\nAdded review-time edit.\n" },
    },
  });
  await page.reload();
  await revealTreeRow(page, "feature.md");
  await openTreeFile(page, "feature.md");

  // Turn prose's wrap off in Source view.
  await chooseView(page, "source");
  await toggleWrap(page);
  await expect(page.locator("#wrap-toggle")).toHaveAttribute("aria-pressed", "false");

  // Switch to Diff: the same choice is reflected — toggle still visible and
  // still off, no second press.
  await chooseView(page, "diff");
  await expect(page.locator("#wrap-control")).toBeVisible();
  await expect(page.locator("#wrap-toggle")).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator(".uatu-diff-host")).toBeVisible();
});

test("Source wrap keeps line numbers truthful (one number per logical line)", async ({ page }) => {
  // A short line, a very long line (will wrap to several rows), a short line.
  const longLine = "x".repeat(400);
  await fs.writeFile(workspacePath("wrap-fixture.txt"), `short one\n${longLine}\nshort three\n`, "utf8");
  await revealTreeRow(page, "wrap-fixture.txt");
  await openTreeFile(page, "wrap-fixture.txt");

  // Text files render as Source directly.
  const lines = page.locator("pre.uatu-source-pre .uatu-cl");
  await expect(lines).toHaveCount(3);
  // Numbers are sequential and tied to logical lines, not visual rows.
  await expect(lines.nth(0)).toHaveAttribute("data-ln", "1");
  await expect(lines.nth(1)).toHaveAttribute("data-ln", "2");
  await expect(lines.nth(2)).toHaveAttribute("data-ln", "3");

  // Plain text is prose, which wraps by default.
  await expect(page.locator("pre.uatu-source-pre.is-wrapped")).toBeVisible();

  // Still exactly three numbered lines (the long line did NOT get renumbered
  // per visual row), and its block is now taller than a short line — i.e. it
  // wrapped across multiple rows while keeping a single number.
  await expect(lines).toHaveCount(3);
  await expect(lines.nth(2)).toHaveAttribute("data-ln", "3");
  const shortBox = await lines.nth(0).boundingBox();
  const longBox = await lines.nth(1).boundingBox();
  expect(shortBox).not.toBeNull();
  expect(longBox).not.toBeNull();
  expect(longBox!.height).toBeGreaterThan((shortBox!.height ?? 0) * 1.8);
  // The wrapped line's code starts on its first row, beside its number: the
  // number must not add a break opportunity that pushes a line opening with
  // one long unbroken token down a row, leaving the number alone on row 1.
  // Measured as the first text row's offset from the line top, against the
  // same offset on a short line.
  const firstRowOffset = (line: typeof lines) => line.evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return range.getClientRects()[0]!.top - el.getBoundingClientRect().top;
  });
  expect(Math.abs((await firstRowOffset(lines.nth(1))) - (await firstRowOffset(lines.nth(0))))).toBeLessThan(1);

  // Copy excludes the (CSS-generated) line numbers: the source text is intact.
  const codeText = await page.locator("pre.uatu-source-pre code").evaluate(el => el.textContent ?? "");
  expect(codeText).toBe(`short one\n${longLine}\nshort three\n`);
});

test("Diff wrap toggles in place with no new diff fetch", async ({ page, request }) => {
  await request.post("/__e2e/reset", {
    data: {
      git: true,
      dirty: {
        "feature.md": `# Feature\n\n${"verylongtoken".repeat(40)}\n`,
      },
    },
  });
  await page.reload();
  await revealTreeRow(page, "feature.md");
  await openTreeFile(page, "feature.md");
  await chooseView(page, "diff");
  await expect(page.locator(".uatu-diff-host")).toBeVisible();

  // Count diff fetches from here on; toggling wrap must re-render from cache.
  let diffFetches = 0;
  page.on("request", req => {
    if (req.url().includes("/api/document/diff")) diffFetches += 1;
  });

  // Mark the current host: the re-render replaces it, which is the event a
  // refetch would have been part of.
  await page.locator(".uatu-diff-host").evaluate(host => host.setAttribute("data-e2e-before-wrap", ""));
  await toggleWrap(page);
  await expect(page.locator("#wrap-toggle")).toHaveAttribute("aria-pressed", "false");
  // The host is still mounted (re-rendered in place).
  await expect(page.locator(".uatu-diff-host:not([data-e2e-before-wrap])")).toBeVisible();
  // Every request the page issued up to the re-render has been reported;
  // none of them may be a diff fetch.
  await flushPageRequests(page);
  expect(diffFetches).toBe(0);
});

test("Wrap is offered in the split layouts and wraps their source pane", async ({ page }) => {
  await openTreeFile(page, "README.md");
  await expect(page.locator("#wrap-control")).toBeHidden();
  for (const layout of ["split-h", "split-v"]) {
    await chooseLayout(page, layout);
    await expect(page.locator(`#preview.is-${layout}`)).toBeVisible();
    await expect(page.locator("#wrap-control")).toBeVisible();
    await expect(page.locator(".preview-pane-source pre.is-wrapped")).toBeVisible();
    await toggleWrap(page);
    await expect(page.locator(".preview-pane-source pre.is-wrapped")).toHaveCount(0);
    await toggleWrap(page);
  }
});
