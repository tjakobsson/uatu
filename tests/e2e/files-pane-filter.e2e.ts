// Behaviors specific to the Files-pane `All ↔ Changed` filter chip. Tests
// boot git-backed sessions because the chip's "Changed" state is built from
// the repository change data, which only reports paths in a git context.

import { expect, test, type Page } from "./fixtures";

import { expectTouchTarget } from "./touch-target-helpers";
import { revealTreeRow, treeRow } from "./tree-helpers";

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

async function bootSession(
  page: Page,
  request: { post: (path: string, init?: { data: unknown }) => Promise<unknown> },
  body: Record<string, unknown> = {},
): Promise<void> {
  await request.post("/__e2e/reset", { data: body });
  await page.goto("/");
  await page.evaluate(() => {
    try {
      window.localStorage.clear();
    } catch {
      // best-effort
    }
  });
  await page.reload();
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await expect(page.locator("#document-count")).not.toHaveText("0", { timeout: 5_000 });
}

test("chip defaults to All on first boot", async ({ page, request }) => {
  await bootSession(page, request, { git: true });
  await expect(page.locator("#files-pane-filter-all")).toHaveAttribute("aria-checked", "true");
  await expect(page.locator("#files-pane-filter-changed")).toHaveAttribute("aria-checked", "false");
});

test("chip state persists across reloads", async ({ page, request }) => {
  await bootSession(page, request, { git: true });
  await page.locator("#files-pane-filter-changed").click();
  await expect(page.locator("#files-pane-filter-changed")).toHaveAttribute("aria-checked", "true");
  await page.reload();
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await expect(page.locator("#files-pane-filter-changed")).toHaveAttribute("aria-checked", "true");
});

test("under filter Changed only change-set rows and their ancestors are present", async ({
  page,
  request,
}) => {
  await bootSession(page, request, {
    git: true,
    dirty: {
      // Two changes: one nested, one untracked at the root.
      "guides/setup.md": "# Setup\n\nEdited for review.\n",
      "a-untracked-scratch.md": "# scratch\n",
    },
  });
  await page.locator("#files-pane-filter-changed").click();
  await expect(page.locator("#files-pane-filter-changed")).toHaveAttribute("aria-checked", "true");

  // The two change-set leaves are present in the tree, plus the `guides/`
  // ancestor (auto-expanded). Reveal each path so the virtualization window
  // surfaces them in the DOM before asserting attachment.
  await revealTreeRow(page, "a-untracked-scratch.md");
  await expect(treeRow(page, "a-untracked-scratch.md")).toBeAttached();
  await revealTreeRow(page, "guides/setup.md");
  await expect(treeRow(page, "guides/setup.md")).toBeAttached();
  await expect(treeRow(page, "guides/")).toBeAttached();
  await expect(treeRow(page, "guides/")).toHaveAttribute("aria-expanded", "true");

  // A file we did NOT touch must not be in the tree.
  await expect(treeRow(page, "diagram.md")).toHaveCount(0);

  // Toggle to All — the previously-hidden row reappears.
  await page.locator("#files-pane-filter-all").click();
  await expect(treeRow(page, "diagram.md")).toBeAttached();
});

test("empty state names the compare base when no changes are present under Changed", async ({
  page,
  request,
}) => {
  await bootSession(page, request, {
    git: true,
  });
  // Switch the compare lens to last-commit so the change set is empty (the
  // e2e git fixture is a feature branch with 13+ commits ahead of main, but
  // its worktree is clean vs HEAD).
  await page.locator('#change-overview button[data-compare-target="last-commit"]').click();
  await page.locator("#files-pane-filter-changed").click();
  await expect(page.locator("#files-pane-filter-changed")).toHaveAttribute("aria-checked", "true");
  // Tree is hidden; the empty-state message names a base.
  await expect(page.locator("#tree")).toBeHidden();
  await expect(page.locator("#tree-empty-message")).toBeVisible();
  await expect(page.locator("#tree-empty-message")).toContainText(/No changes vs /);

  // Toggle to All — empty state disappears, tree returns.
  await page.locator("#files-pane-filter-all").click();
  await expect(page.locator("#tree")).toBeVisible();
  await expect(page.locator("#tree-empty-message")).toBeHidden();
});

test("empty state explains unavailability in non-git contexts", async ({ page, request }) => {
  await bootSession(page, request, { nonGit: true });
  await page.locator("#files-pane-filter-changed").click();
  await expect(page.locator("#tree-empty-message")).toContainText(
    "Changed filter is unavailable",
  );
});

test("an active document outside the change set is revealed with a visual cue under Changed", async ({
  page,
  request,
}) => {
  // Setup: a tracked file `feature.md` is dirty (in the change set). A
  // separate file `guides/setup.md` is NOT touched (NOT in the change set).
  await bootSession(page, request, {
    git: true,
    dirty: { "feature.md": "# Feature\n\nEdited for review.\n" },
  });

  // User navigates to the unrelated file. Manual navigation turns Follow off
  // — exactly the scenario where the active doc can sit outside the filter
  // set after toggling.
  const setupRow = treeRow(page, "guides/setup.md");
  await revealTreeRow(page, "guides/");
  const guidesFolder = treeRow(page, "guides/");
  await expect(guidesFolder).toBeVisible();
  if ((await guidesFolder.getAttribute("aria-expanded")) === "false") {
    await guidesFolder.click();
  }
  await expect(setupRow).toBeVisible();
  await setupRow.click();
  await expect(page.locator("#preview-path")).toHaveText("guides/setup.md");

  // Toggle to Changed — guides/setup.md is NOT in the change set, so the
  // reveal-on-follow path includes it as a temporary override.
  await page.locator("#files-pane-filter-changed").click();
  await expect(page.locator("#files-pane-filter-changed")).toHaveAttribute(
    "aria-checked",
    "true",
  );

  const revealedRow = treeRow(page, "guides/setup.md");
  await expect(revealedRow).toBeAttached();
  await expect(revealedRow).toHaveAttribute("data-uatu-filter-reveal", "true");
  // The visual cue (italic, and the words "not changed") MUST actually
  // render — the rule lives inside the `@pierre/trees` shadow root since document-level stylesheets
  // can't pierce the shadow boundary.
  const computedOpacity = await revealedRow.evaluate(el => getComputedStyle(el).opacity);
  const computedFontStyle = await revealedRow.evaluate(el => getComputedStyle(el).fontStyle);
  // At full contrast: it is the open file, not a disabled row.
  expect(Number(computedOpacity)).toBe(1);
  await expect(revealedRow).toContainText("not changed");
  await expect(revealedRow).toHaveAccessibleName("setup.md, Open file, not changed");
  expect(computedFontStyle).toBe("italic");
  // The chip stays on Changed — the reveal does not flip the filter off.
  await expect(page.locator("#files-pane-filter-changed")).toHaveAttribute(
    "aria-checked",
    "true",
  );
});

test("All → Changed → All restores manually-expanded directories", async ({ page, request }) => {
  await bootSession(page, request, {
    git: true,
    dirty: { "feature.md": "# Feature\n\nEdited.\n" },
  });

  // User expands `guides/` while in All mode.
  await revealTreeRow(page, "guides/");
  const guidesFolder = treeRow(page, "guides/");
  await expect(guidesFolder).toBeVisible();
  await expect(guidesFolder).toHaveAttribute("aria-expanded", "false");
  await guidesFolder.click();
  await expect(guidesFolder).toHaveAttribute("aria-expanded", "true");

  // Toggle to Changed — only the change-set entries are visible.
  await page.locator("#files-pane-filter-changed").click();
  await expect(treeRow(page, "feature.md")).toBeAttached();

  // Toggle back to All — `guides/` is still expanded.
  await page.locator("#files-pane-filter-all").click();
  await expect(treeRow(page, "guides/")).toHaveAttribute("aria-expanded", "true");
});

test("file count reports only current results under Changed and All", async ({ page, request }) => {
  await bootSession(page, request, {
    git: true,
    dirty: {
      "a-untracked.md": "# untracked\n",
      "guides/setup.md": "# Setup\n\nEdited.\n",
    },
  });

  await page.locator("#files-pane-filter-changed").click();
  const countText = page.locator("#document-count");
  await expect(countText).toHaveText(/^\d+$/);
  await expect(countText).toHaveAttribute("aria-label", /^\d+ files?$/);

  // All uses the same quiet result-count presentation.
  await page.locator("#files-pane-filter-all").click();
  await expect(countText).toHaveText(/^\d+$/);
  await expect(countText).toHaveAttribute("aria-label", /^\d+ files?$/);
});

test("under Changed filter gitignored files are not rendered", async ({ page, request }) => {
  // `respectGitignore: false` keeps the gitignored file in the watched tree
  // (otherwise the tree walker would exclude it before the filter ran, which
  // wouldn't tell us anything about the filter's own behavior). The chip-
  // driven exclusion under Changed is what this test pins.
  await bootSession(page, request, {
    git: true,
    respectGitignore: false,
    extras: { ".gitignore": "ignored-by-git.md\n" },
    dirty: {
      "ignored-by-git.md": "# I should not appear under Changed\n",
      // A real change so the filter has SOMETHING to show, keeping us off
      // the empty-state path (which would also produce `toHaveCount(0)`).
      "feature.md": "# Feature\n\nEdited.\n",
    },
  });
  await page.locator("#files-pane-filter-changed").click();
  await expect(page.locator("#files-pane-filter-changed")).toHaveAttribute("aria-checked", "true");

  await revealTreeRow(page, "feature.md");
  await expect(treeRow(page, "feature.md")).toBeAttached();
  await expect(treeRow(page, "ignored-by-git.md")).toHaveCount(0);
});

test.describe("touch Files filter", () => {
  // A phone: touch mode, where the filename filter folds behind a search
  // button at the toolbar's end.
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("the search button opens the filter; leaving it empty or Escape folds it again", async ({ page, request }) => {
    await bootSession(page, request);
    await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
    await page.locator("#touch-tab-files").tap();
    const toggle = page.locator("#files-query-toggle");
    const field = page.locator("#files-query");

    // Folded: only the search button, a 30px-tall tap box in a slim toolbar.
    await expect(field).toBeHidden();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expectTouchTarget(toggle, "the filter's search button", { width: 30, height: 30 });
    expect((await page.locator(".files-toolbar").boundingBox())!.height).toBeLessThanOrEqual(44);

    // Opening focuses the field; leaving it empty folds it.
    await toggle.tap();
    await expect(field).toBeVisible();
    await expect(field).toBeFocused();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await page.locator("#files-pane-filter-all").tap();
    await expect(field).toBeHidden();
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");

    // A query keeps it open after leaving.
    await toggle.tap();
    await page.keyboard.type("setup");
    await expect(page.locator("#document-count")).toHaveText("1");
    await page.locator("#files-pane-filter-all").tap();
    await expect(field).toBeVisible();
    await expect(field).toHaveValue("setup");

    // Clearing it refocuses the field, and Escape on the empty field folds
    // it, handing focus back to the search button.
    await page.locator("#files-query-clear").tap();
    await expect(field).toBeFocused();
    await expect(field).toHaveValue("");
    await page.keyboard.press("Escape");
    await expect(field).toBeHidden();
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
  });
});
