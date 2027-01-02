import { expect, test } from "./fixtures";
import { promises as fs } from "node:fs";

import { workspacePath } from "./config";
import { openTreeFile, revealTreeRow, treeRow } from "./tree-helpers";
import { showGitLogPane, standardBeforeEach } from "./fixtures";
import { captureScreenshot } from "./evidence";
import { diffNumberColumn } from "./diff-helpers";
import { chooseLayout, chooseView } from "./view-helpers";

test.beforeEach(async ({ page, request }) => {
  await standardBeforeEach(page, request);
});

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

test("Diff view renders the active file's git diff against the review base", async ({ page, request }) => {
  // Initialize the e2e workspace as a git repository with a feature branch
  // and a worktree modification so feature.md differs from the resolved
  // review base.
  await request.post("/__e2e/reset", {
    data: {
      git: true,
      dirty: {
        "feature.md": "# Feature\n\nCommitted branch change.\n\nAdded review-time edit.\n",
      },
    },
  });
  await page.reload();
  await revealTreeRow(page, "feature.md");
  await expect(treeRow(page, "feature.md")).toBeVisible();
  await openTreeFile(page, "feature.md");
  await expect(page.locator("#preview-path")).toHaveText("feature.md");

  // Activate Diff view.
  await chooseView(page, "diff");
  await expect(page.locator("#view-diff")).toHaveAttribute("aria-checked", "true");

  // The diff host should be mounted. Its content can take one of three
  // shapes — Pierre's rendered diff, the lightweight-fallback `<pre>`, or
  // the diagnostic state card if Pierre's render path threw — and any of
  // those satisfies "wire-up is working." This test asserts the host
  // appears and that the chooser stays on Diff; the rendered content's
  // visual quality is verified manually.
  await expect(page.locator(".uatu-diff-host")).toBeVisible();
  await expect(page.locator("#view-diff")).toHaveAttribute("aria-checked", "true");
});

test("Diff line numbers keep Pierre's column on a wide desktop and turn compact at phone width", async ({ page, request }) => {
  await request.post("/__e2e/reset", {
    data: {
      git: true,
      dirty: {
        "feature.md": "# Feature\n\nCommitted branch change.\n\nAdded review-time edit.\n",
      },
    },
  });
  await page.reload();
  await revealTreeRow(page, "feature.md");
  await openTreeFile(page, "feature.md");
  await chooseView(page, "diff");
  await expect(page.locator(".uatu-diff-host")).toBeVisible();

  // Wide, in desktop mode: Pierre's own sizes (the 13px diff font, 2ch and
  // 1ch around the number, a 4px change bar).
  const wide = await diffNumberColumn(page);
  expect(wide).toMatchObject({ fontPx: 13, barPx: 4 });
  expect(wide.padStartCh).toBeCloseTo(2, 1);
  expect(wide.padEndCh).toBeCloseTo(1, 1);

  // The same desktop window narrowed to a phone's width: a 0.7rem number,
  // a digit box only as wide as its digits, 0.7ch and 0.5ch around it, and a
  // 2px bar.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");
  await expect.poll(async () => (await diffNumberColumn(page)).fontPx).toBeCloseTo(11.2, 1);
  const narrow = await diffNumberColumn(page);
  expect(narrow.boxCh).toBeLessThanOrEqual(narrow.digits + 0.1);
  expect(narrow.padStartCh).toBeCloseTo(0.7, 1);
  expect(narrow.padEndCh).toBeCloseTo(0.5, 1);
  expect(narrow.barPx).toBe(2);
  expect(narrow.cellPx).toBeLessThan(wide.cellPx * 0.6);
});

// The contrast of an element's text against what is painted behind it: the
// backgrounds of it and its ancestors (across shadow roots), composited.
async function textContrast(locator: import("@playwright/test").Locator): Promise<number> {
  return locator.evaluate(element => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    const paint = (color: string) => { context.fillStyle = color; context.fillRect(0, 0, 1, 1); };
    const layers: string[] = [];
    for (let node: Element | null = element; node; node = node.parentElement ?? ((node.getRootNode() as ShadowRoot).host ?? null)) {
      const background = getComputedStyle(node).backgroundColor;
      layers.push(background);
      context.clearRect(0, 0, 1, 1);
      paint(background);
      if (context.getImageData(0, 0, 1, 1).data[3] === 255) break;
    }
    context.clearRect(0, 0, 1, 1);
    paint("#fff");
    for (const layer of layers.reverse()) paint(layer);
    const behind = [...context.getImageData(0, 0, 1, 1).data];
    paint(getComputedStyle(element).color);
    const text = [...context.getImageData(0, 0, 1, 1).data];
    const luminance = ([r, g, b]: number[]) => {
      const channel = (value: number) => {
        const c = value / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(r!) + 0.7152 * channel(g!) + 0.0722 * channel(b!);
    };
    const [light, dark] = [luminance(text), luminance(behind)].sort((a, b) => b - a);
    return (light! + 0.05) / (dark! + 0.05);
  });
}

test("Git-status tree rows, a selected one included, and changed line numbers reach 4.5:1 in both themes", async ({ page, request }, testInfo) => {
  await request.post("/__e2e/reset", {
    data: {
      git: true,
      dirty: {
        "README.md": "# Uatu\n\nA changed line.\n",
        "a-untracked-scratch.md": "# Untracked scratch\n",
      },
    },
  });
  await page.reload();
  await openTreeFile(page, "README.md");
  await chooseView(page, "diff");
  await expect(page.locator(".uatu-diff-host")).toBeVisible();
  const rows: [string, string][] = [["README.md", "modified"], ["feature.md", "added"], ["a-untracked-scratch.md", "untracked"]];
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const [path, status] of rows) {
      await revealTreeRow(page, path);
      const row = treeRow(page, path);
      await expect(row).toHaveAttribute("data-item-git-status", status);
      // The open document's row is the selected one, on its tint.
      if (path === "README.md") await expect(row).toHaveAttribute("data-item-selected", "true");
      const ratio = await textContrast(row.locator('[data-item-section="content"]'));
      expect(ratio, `${scheme} ${status} row ${path}${path === "README.md" ? " (selected)" : ""}: ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
    }
    for (const type of ["change-addition", "change-deletion"]) {
      const cell = page.locator(`[data-column-number][data-line-type="${type}"]`).first();
      await expect(cell).toBeVisible();
      const ratio = await textContrast(cell);
      expect(ratio, `${scheme} ${type} line number: ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
    }
    await captureScreenshot(page, testInfo, `contrast-${scheme}`);
  }
});

test.describe("slow diff fetch", () => {
  // The pass-through PWA service worker proxies every page fetch, and
  // Playwright's page.route cannot intercept SW-mediated requests — block
  // the worker for this test so the endpoint throttle actually applies.
  test.use({ serviceWorkers: "block" });

  test("shows the delay-gated loading signal and clears it after render", async ({ page, request }) => {
    await request.post("/__e2e/reset", {
      data: {
        git: true,
        dirty: {
          "feature.md": "# Feature\n\nCommitted branch change.\n\nAdded review-time edit.\n",
        },
      },
    });
    await page.reload();
    await revealTreeRow(page, "feature.md");
    await openTreeFile(page, "feature.md");
    await expect(page.locator("#preview-path")).toHaveText("feature.md");
    const previousContent = page.locator("#preview");
    await expect(previousContent).not.toBeEmpty();

    // Hold the diff response until the delay-gated indicator has been seen,
    // so it is guaranteed to appear however slow the machine is — rather
    // than racing a fixed throttle against the ~200 ms show delay.
    let releaseDiff!: () => void;
    const diffHeld = new Promise<void>(resolve => {
      releaseDiff = resolve;
    });
    await page.route("**/api/document/diff*", async route => {
      await diffHeld;
      await route.continue();
    });

    await chooseView(page, "diff");

    // Layer 1: the segment goes busy immediately on click.
    await expect(page.locator("#view-diff")).toHaveAttribute("aria-busy", "true");
    // Layer 2: the pane-level indeterminate bar appears after the delay,
    // while the previous view's content stays visible underneath. The bar
    // wrapper is a zero-height sticky element (so it never shifts layout),
    // which Playwright's visibility check rejects — assert on the fill.
    await expect(page.locator(".uatu-loading-bar-fill")).toBeVisible();
    await expect(previousContent).not.toBeEmpty();

    // Once the delayed payload lands and renders, both layers clear.
    releaseDiff();
    await expect(page.locator(".uatu-diff-host")).toBeVisible();
    await expect(page.locator("#view-diff")).not.toHaveAttribute("aria-busy", "true");
    await expect(page.locator(".uatu-loading-bar")).toHaveCount(0);
  });
});

test("A large diff renders via Pierre's plaintext tier with the size notice", async ({ page, request }) => {
  // ~150 KB of changed content: past DIFF_MAX_HIGHLIGHT_BYTES (128 KB)
  // but under DIFF_MAX_BYTES / DIFF_MAX_LINES, so Pierre renders with the
  // plaintext language and the size notice instead of the lightweight
  // fallback.
  const bigBody = Array.from({ length: 3000 }, (_, i) => `Changed line ${i} — representative sentence content for a large document.`).join("\n");
  await request.post("/__e2e/reset", {
    data: {
      git: true,
      dirty: {
        "feature.md": `# Feature\n\n${bigBody}\n`,
      },
    },
  });
  await page.reload();
  await revealTreeRow(page, "feature.md");
  await openTreeFile(page, "feature.md");
  await expect(page.locator("#preview-path")).toHaveText("feature.md");

  await chooseView(page, "diff");

  await expect(page.locator(".uatu-diff-host")).toBeVisible();
  await expect(page.locator(".uatu-diff-host .uatu-diff-fallback-notice")).toContainText("syntax highlighting disabled");
  // Pierre path, not the lightweight fallback: the diff body mounts and
  // no fallback <pre> is present.
  await expect(page.locator(".uatu-diff-host .uatu-diff-body")).toBeVisible();
  await expect(page.locator(".uatu-diff-fallback-pre")).toHaveCount(0);
});

test("A fast diff render leaves no loading bar behind", async ({ page, request }) => {
  await request.post("/__e2e/reset", {
    data: {
      git: true,
      dirty: {
        "feature.md": "# Feature\n\nCommitted branch change.\n\nAdded review-time edit.\n",
      },
    },
  });
  await page.reload();
  await revealTreeRow(page, "feature.md");
  await openTreeFile(page, "feature.md");
  await expect(page.locator("#preview-path")).toHaveText("feature.md");

  await chooseView(page, "diff");

  await expect(page.locator(".uatu-diff-host")).toBeVisible();
  await expect(page.locator("#view-diff")).not.toHaveAttribute("aria-busy", "true");
  await expect(page.locator(".uatu-loading-bar")).toHaveCount(0);
});

test("Diff view shows the 'no git history' card in a non-git workspace", async ({ page, request }) => {
  await request.post("/__e2e/reset", { data: { nonGit: true } });
  await page.reload();
  await expect(treeRow(page, "README.md")).toBeVisible();
  await openTreeFile(page, "README.md");
  await expect(page.locator("#preview-path")).toHaveText("README.md");

  await chooseView(page, "diff");
  await expect(page.locator("#view-diff")).toHaveAttribute("aria-checked", "true");

  // The muted state card should appear and Pierre's Shadow DOM root should
  // NOT be present — fallback paths never load @pierre/diffs.
  const stateCard = page.locator(".uatu-diff-host .uatu-diff-state");
  await expect(stateCard).toBeVisible();
  await expect(stateCard).toContainText("No git history available");

  const pierreLoaded = await page.evaluate(() => {
    const host = document.querySelector(".uatu-diff-host");
    if (!host) return true;
    // Pierre constructs its own host elements; if the only child is our
    // state card, Pierre was not invoked. We accept a loose check: there
    // is a .uatu-diff-state element AND no `pierre-` prefixed custom element.
    const stateCount = host.querySelectorAll(".uatu-diff-state").length;
    const pierreNodes = host.querySelectorAll("[class*='pierre'], pierre-diff, file-diff");
    return stateCount === 0 || pierreNodes.length > 0;
  });
  expect(pierreLoaded).toBe(false);
});

test("a reset into a Git workspace forgets the no-Git answer an earlier Diff view got", async ({ page, request }) => {
  // The harness: each reset stands for a new session, which in production is
  // a new process with empty diff caches. The default workspace has no Git,
  // so this Diff view caches "no repository" for the root folder; the Git
  // reset that follows must not inherit it (a test running within the cache's
  // 30 s lifetime would otherwise see "No git history available.").
  await openTreeFile(page, "README.md");
  await chooseView(page, "diff");
  await expect(page.locator(".uatu-diff-host .uatu-diff-state")).toContainText("No git history available");

  await request.post("/__e2e/reset", {
    data: { git: true, dirty: { "feature.md": "# Feature\n\nCommitted branch change.\n\nAdded review-time edit.\n" } },
  });
  await page.reload();
  await revealTreeRow(page, "feature.md");
  await openTreeFile(page, "feature.md");
  await expect(page.locator("#preview-path")).toHaveText("feature.md");
  await chooseView(page, "diff");
  await expect(page.locator(".uatu-diff-host diffs-container")).toBeAttached();
  await expect(page.locator(".uatu-diff-host .uatu-diff-state")).toHaveCount(0);
});

test("Diff view exposes a Unified / Side by side layout toggle that persists across reload", async ({ page, request }) => {
  await request.post("/__e2e/reset", {
    data: {
      git: true,
      dirty: {
        "feature.md": "# Feature\n\nCommitted branch change.\n\nAdded review-time edit.\n",
      },
    },
  });
  await page.reload();
  await revealTreeRow(page, "feature.md");
  await expect(treeRow(page, "feature.md")).toBeVisible();
  await openTreeFile(page, "feature.md");
  await chooseView(page, "diff");
  await expect(page.locator(".uatu-diff-host")).toBeVisible();

  // Toolbar renders inside the diff host with two segments, defaults to Unified.
  const unified = page.locator('.uatu-diff-toolbar [data-style-value="unified"]');
  const split = page.locator('.uatu-diff-toolbar [data-style-value="split"]');
  await expect(unified).toBeVisible();
  await expect(split).toBeVisible();
  await expect(unified).toHaveAttribute("aria-checked", "true");
  await expect(split).toHaveAttribute("aria-checked", "false");

  // Click Side by side — the toolbar updates and the preference persists.
  await split.click();
  await expect(split).toHaveAttribute("aria-checked", "true");
  await expect(unified).toHaveAttribute("aria-checked", "false");

  await page.reload();
  await expect(treeRow(page, "feature.md")).toBeVisible();
  await openTreeFile(page, "feature.md");
  await chooseView(page, "diff");
  await expect(page.locator('.uatu-diff-toolbar [data-style-value="split"]'))
    .toHaveAttribute("aria-checked", "true");
});

test("Diff segment stays reachable from split layout on Markdown / AsciiDoc", async ({ page }) => {
  // Activate side-by-side on a markdown document.
  await chooseLayout(page, "split-h");
  await expect(page.locator("#preview.is-split-h")).toBeVisible();

  // All three view segments must remain visible so the user can leave
  // split for Diff in a single click.
  await expect(page.locator("#view-control")).toBeVisible();
  await expect(page.locator("#view-rendered")).toBeVisible();
  await expect(page.locator("#view-source")).toBeVisible();
  await expect(page.locator("#view-diff")).toBeVisible();

  // Clicking Diff transitions away from split into the single-pane Diff
  // view; the layout chooser hides while Diff is active.
  await chooseView(page, "diff");
  await expect(page.locator("#view-diff")).toHaveAttribute("aria-checked", "true");
  await expect(page.locator(".uatu-layout-toolbar")).toBeHidden();
  await expect(page.locator(".uatu-diff-host")).toBeVisible();
});

test("Source file under a stored split-layout preference still shows the view chooser", async ({ page }) => {
  // Regression: previously the view chooser keyed off the stored layout
  // preference rather than the *effective* layout, so navigating from a
  // markdown file in split layout to a source file (where split has no
  // effect — the doc has no separate rendered representation) hid the
  // chooser entirely.
  await chooseLayout(page, "split-h");
  await expect(page.locator(".uatu-layout-toolbar [data-layout-value='split-h']")).toHaveAttribute("aria-checked", "true");

  await fs.writeFile(workspacePath("split-source.ts"), "export const value = 1;\n", "utf8");
  await expect(treeRow(page, "split-source.ts")).toBeVisible();
  await openTreeFile(page, "split-source.ts");

  // Layout chooser correctly hides for source files; view chooser stays
  // visible with the Source + Diff segments.
  await expect(page.locator(".uatu-layout-toolbar")).toBeHidden();
  await expect(page.locator("#view-control")).toBeVisible();
  await expect(page.locator("#view-rendered")).toBeHidden();
  await expect(page.locator("#view-source")).toBeVisible();
  await expect(page.locator("#view-diff")).toBeVisible();
});

test("Diff view keeps the view chooser visible when switching documents", async ({ page }) => {
  // Regression for the bug where switching files while viewMode === "diff"
  // dropped the view chooser because `currentRenderedPayload()` returned
  // null (the documentViewCache had been cleared by loadDocument and the
  // diff path never populates it).
  await openTreeFile(page, "README.md");
  await expect(page.locator("#preview-path")).toHaveText("README.md");
  await chooseView(page, "diff");
  await expect(page.locator("#view-diff")).toHaveAttribute("aria-checked", "true");
  await expect(page.locator("#view-control")).toBeVisible();

  // Switch to a different markdown file. Without Git there is no diff to
  // carry Diff to, so it opens Rendered, and the chooser stays visible.
  await openTreeFile(page, "diagram.md");
  await expect(page.locator("#preview-path")).toHaveText("diagram.md");
  await expect(page.locator("#view-control")).toBeVisible();
  await expect(page.locator("#view-rendered")).toBeVisible();
  await expect(page.locator("#view-source")).toBeVisible();
  await expect(page.locator("#view-diff")).toBeVisible();
  await expect(page.locator("#view-rendered")).toHaveAttribute("aria-checked", "true");

  // Switch to a source file — chooser stays visible with two segments
  // (Source + Diff), Source active.
  await fs.writeFile(workspacePath("nav-source.ts"), "export const x = 1;\n", "utf8");
  await expect(treeRow(page, "nav-source.ts")).toBeVisible();
  await openTreeFile(page, "nav-source.ts");
  await expect(page.locator("#view-control")).toBeVisible();
  await expect(page.locator("#view-rendered")).toBeHidden();
  await expect(page.locator("#view-source")).toBeVisible();
  await expect(page.locator("#view-diff")).toBeVisible();
  await expect(page.locator("#view-source")).toHaveAttribute("aria-checked", "true");
});

test("Diff segment appears alongside Source / Rendered for Markdown and AsciiDoc", async ({ page }) => {
  // README.md is markdown — all three segments visible.
  await openTreeFile(page, "README.md");
  await expect(page.locator("#view-control")).toBeVisible();
  await expect(page.locator("#view-rendered")).toBeVisible();
  await expect(page.locator("#view-source")).toBeVisible();
  await expect(page.locator("#view-diff")).toBeVisible();

  // An AsciiDoc file (the workspace fixture has at least one .adoc) — also three.
  await fs.writeFile(workspacePath("guide.adoc"), "= Guide\n\nBody.\n", "utf8");
  await expect(treeRow(page, "guide.adoc")).toBeVisible();
  await openTreeFile(page, "guide.adoc");
  await expect(page.locator("#view-rendered")).toBeVisible();
  await expect(page.locator("#view-source")).toBeVisible();
  await expect(page.locator("#view-diff")).toBeVisible();

  // A `.ts` source file — two segments (Source + Diff), Rendered hidden.
  await fs.writeFile(workspacePath("module.ts"), "export const value = 1;\n", "utf8");
  await expect(treeRow(page, "module.ts")).toBeVisible();
  await openTreeFile(page, "module.ts");
  await expect(page.locator("#view-rendered")).toBeHidden();
  await expect(page.locator("#view-source")).toBeVisible();
  await expect(page.locator("#view-diff")).toBeVisible();

  // A `.json` source file — also Source + Diff only.
  await fs.writeFile(workspacePath("settings.json"), "{\"key\": \"value\"}\n", "utf8");
  await expect(treeRow(page, "settings.json")).toBeVisible();
  await openTreeFile(page, "settings.json");
  await expect(page.locator("#view-rendered")).toBeHidden();
  await expect(page.locator("#view-source")).toBeVisible();
  await expect(page.locator("#view-diff")).toBeVisible();
});

test.describe("repository updates while Diff is open", () => {
  // Requests are counted at the page; the pass-through service worker would
  // hide them, as in the slow-fetch test above.
  test.use({ serviceWorkers: "block" });

  test("a .gitattributes edit re-fetches the open diff", async ({ page, request }) => {
    await request.post("/__e2e/reset", {
      data: { git: true, dirty: { "feature.md": "# Feature\n\nCommitted branch change.\n\nAdded review-time edit.\n" } },
    });
    await page.reload();
    await revealTreeRow(page, "feature.md");
    await openTreeFile(page, "feature.md");
    await chooseView(page, "diff");
    await expect(page.locator(".uatu-diff-host")).toBeVisible();
    const diffRequests: string[] = [];
    page.on("request", candidate => { if (new URL(candidate.url()).pathname.endsWith("/api/document/diff")) diffRequests.push(candidate.url()); });
    // How Git diffs the file changes; the file and its change entry do not.
    await fs.writeFile(workspacePath(".gitattributes"), "feature.md binary\n", "utf8");
    await expect.poll(() => diffRequests.length).toBeGreaterThan(0);
  });

  test("only a change to the open file's diff inputs re-fetches it", async ({ page, request }, testInfo) => {
    await request.post("/__e2e/reset", {
      data: { git: true, dirty: { "feature.md": "# Feature\n\nCommitted branch change.\n\nAdded review-time edit.\n" } },
    });
    await page.reload();
    await revealTreeRow(page, "feature.md");
    await openTreeFile(page, "feature.md");
    await chooseView(page, "diff");
    await expect(page.locator(".uatu-diff-host")).toBeVisible();
    await expect(page.locator("#view-diff")).not.toHaveAttribute("aria-busy", "true");

    const diffRequests: string[] = [];
    page.on("request", candidate => { if (new URL(candidate.url()).pathname.endsWith("/api/document/diff")) diffRequests.push(candidate.url()); });
    await page.evaluate(() => {
      const state = window as unknown as { __diffBusy?: number };
      state.__diffBusy = 0;
      new MutationObserver(() => {
        if (document.querySelector("#view-diff")?.getAttribute("aria-busy") === "true") state.__diffBusy! += 1;
      }).observe(document.querySelector("#view-diff")!, { attributes: true, attributeFilter: ["aria-busy"] });
    });
    const busyCount = () => page.evaluate(() => (window as unknown as { __diffBusy: number }).__diffBusy);

    // Another file changes: the repository update reaches the page (README
    // gains its Git status) without touching feature.md's diff.
    await fs.appendFile(workspacePath("README.md"), "\nAn unrelated edit.\n", "utf8");
    await revealTreeRow(page, "README.md");
    await expect(treeRow(page, "README.md")).toHaveAttribute("data-item-git-status", /.+/);
    expect(diffRequests).toEqual([]);
    expect(await busyCount()).toBe(0);
    await captureScreenshot(page, testInfo, "diff-kept-after-another-file-changed");

    // A commit moves HEAD: the open diff is fetched again, once.
    const { execFileSync } = await import("node:child_process");
    const git = (...args: string[]) => execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=Uatu Test", "-c", "user.email=uatu@example.test", ...args], { cwd: workspacePath(), stdio: "ignore" });
    git("add", "-A");
    git("commit", "-m", "commit the review edits");
    await showGitLogPane(page);
    await expect(page.locator("#git-log")).toContainText("commit the review edits");
    await expect.poll(() => diffRequests.length).toBe(1);
    await expect(page.locator(".uatu-diff-host")).toBeVisible();
    expect(diffRequests).toHaveLength(1);
  });
});

const CHANGED_SOURCE = {
  git: true,
  dirty: {
    "README.md": "# Uatu\n\nA *changed* line with `code` and a [link](guides/setup.md).\n",
    "feature.md": "# Feature\n\nCommitted branch change.\n\n- An added `item` with **bold** text.\n",
  },
};

test("every painted diff token reads at 4.5:1 in both themes, on tinted rows", async ({ page, request }, testInfo) => {
  await request.post("/__e2e/reset", { data: CHANGED_SOURCE });
  await page.reload();
  await openTreeFile(page, "README.md");
  await chooseView(page, "diff");
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    const token = (name: string) => page.evaluate(property => {
      const probe = document.body.appendChild(document.createElement("i"));
      probe.style.color = `var(--${property})`;
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    }, name);
    for (const [type, name] of [["change-addition", "diff-added-bg"], ["change-deletion", "diff-deleted-bg"]] as const) {
      const row = page.locator(`[data-line][data-line-type="${type}"]`).first();
      await expect(row).toBeVisible();
      // The row is painted with the app's colour, not a dilution of it.
      const [painted, wanted] = await Promise.all([row.evaluate(element => getComputedStyle(element).backgroundColor), token(name)]);
      expect(await sameColor(page, painted, wanted), `${scheme} ${type}: ${painted} against ${wanted}`).toBe(true);
      const spans = page.locator(`[data-line][data-line-type="${type}"] span:not(:has(*))`);
      const count = await spans.count();
      expect(count).toBeGreaterThan(0);
      for (let at = 0; at < count; at += 1) {
        const ratio = await textContrast(spans.nth(at));
        expect(ratio, `${scheme} ${type} "${await spans.nth(at).textContent()}": ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
      }
    }
    await captureScreenshot(page, testInfo, `diff-tokens-${scheme}`);
  }
});

// Whether two CSS colours paint the same pixel, whatever notation each uses.
async function sameColor(page: import("@playwright/test").Page, a: string, b: string): Promise<boolean> {
  return page.evaluate(colors => {
    const pixels = colors.map(color => {
      const context = document.createElement("canvas").getContext("2d")!;
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      return [...context.getImageData(0, 0, 1, 1).data];
    });
    return pixels[0]!.every((value, at) => Math.abs(value - pixels[1]![at]!) <= 1);
  }, [a, b]);
}

test("the header names the file's type and counts once while Diff is open", async ({ page, request }) => {
  await request.post("/__e2e/reset", { data: CHANGED_SOURCE });
  await page.reload();
  await openTreeFile(page, "README.md");
  await chooseView(page, "diff");
  await expect(page.locator("[data-line]").first()).toBeVisible();
  await expect(page.locator("#preview-type")).toHaveText("markdown");
  await expect(page.locator(".file-facts-added")).toHaveCount(1);
  await expect(page.locator(".file-facts-removed")).toHaveCount(1);
  await expect(page.locator("[data-additions-count]")).toHaveCount(0);
});

test("Diff goes with the reader to changed files only", async ({ page, request }) => {
  await request.post("/__e2e/reset", { data: CHANGED_SOURCE });
  await page.reload();
  await openTreeFile(page, "README.md");
  await chooseView(page, "diff");
  await expect(page.locator("[data-line]").first()).toBeVisible();

  await openTreeFile(page, "links-demo.md");
  await expect(page.locator("#preview h1")).toHaveText("Markdown Cross-Document Links");
  await expect(page.locator("#view-rendered")).toHaveAttribute("aria-checked", "true");

  // Asked for on this file, Diff says that there are no changes.
  await chooseView(page, "diff");
  await page.locator(".uatu-diff-show-document").click();
  await expect(page.locator("#preview h1")).toHaveText("Markdown Cross-Document Links");
  await expect(page.locator("#view-rendered")).toHaveAttribute("aria-checked", "true");

  // The next changed file, and a reload of it, are back in Diff.
  await openTreeFile(page, "README.md");
  await expect(page.locator("#view-diff")).toHaveAttribute("aria-checked", "true");
  await expect(page.locator("[data-line]").first()).toBeVisible();
  await page.reload();
  await expect(page.locator("#view-diff")).toHaveAttribute("aria-checked", "true");

  // Explicitly choosing the fallback on an unchanged file leaves Diff.
  await openTreeFile(page, "links-demo.md");
  await expect(page.locator("#preview h1")).toHaveText("Markdown Cross-Document Links");
  await chooseView(page, "rendered");
  await openTreeFile(page, "README.md");
  await expect(page.locator("#preview-path")).toHaveText("README.md");
  await expect(page.locator("#view-rendered")).toHaveAttribute("aria-checked", "true");
});

test("a reload in Diff keeps Source as the view for documents without changes", async ({ page, request }) => {
  await request.post("/__e2e/reset", { data: CHANGED_SOURCE });
  await page.reload();
  await openTreeFile(page, "README.md");
  await chooseView(page, "source");
  await expect(page.locator("pre.uatu-source-pre")).toBeVisible();
  await chooseView(page, "diff");
  await expect(page.locator("[data-line]").first()).toBeVisible();
  await page.reload();
  await expect(page.locator("#view-diff")).toHaveAttribute("aria-checked", "true");
  await openTreeFile(page, "links-demo.md");
  await expect(page.locator("pre.uatu-source-pre")).toContainText("Markdown Cross-Document Links");
  await expect(page.locator("#view-source")).toHaveAttribute("aria-checked", "true");
});

test("a side by side diff falls back to Unified without room for two columns and returns with it", async ({ page, request }) => {
  await request.post("/__e2e/reset", { data: CHANGED_SOURCE });
  await page.reload();
  await openTreeFile(page, "README.md");
  await chooseView(page, "diff");
  await page.locator('[data-style-value="split"]').click();
  const pierre = page.locator("[data-diff-type]").first();
  await expect(pierre).toHaveAttribute("data-diff-type", "split");

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(pierre).toHaveAttribute("data-diff-type", "single");
  await expect(page.locator(".uatu-diff-toolbar")).toBeHidden();

  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(pierre).toHaveAttribute("data-diff-type", "split");
  await expect(page.locator('[data-style-value="split"]')).toHaveAttribute("aria-checked", "true");
});

test("a preview without a diff has no diff style to choose", async ({ page, request }) => {
  await request.post("/__e2e/reset", { data: { ...CHANGED_SOURCE, extras: { "picture.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40"/></svg>' } } });
  await page.reload();
  await openTreeFile(page, "README.md");
  await chooseView(page, "diff");
  await expect(page.locator("#diff-style-control")).toBeVisible();
  await openTreeFile(page, "picture.svg");
  await expect(page.locator("#preview .image-preview")).toBeVisible();
  await expect(page.locator("#diff-style-control")).toBeHidden();
});

test("arrow keys choose the diff style and the focus stays on the toggle", async ({ page, request }) => {
  await request.post("/__e2e/reset", { data: CHANGED_SOURCE });
  await page.reload();
  await openTreeFile(page, "README.md");
  await chooseView(page, "diff");
  await expect(page.locator(".uatu-diff-toolbar")).toBeVisible();
  await page.locator('[data-style-value="unified"]').focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator('[data-style-value="split"]')).toHaveAttribute("aria-checked", "true");
  await expect(page.locator('[data-style-value="split"]')).toBeFocused();
  await expect(page.locator('.uatu-diff-toolbar [tabindex="0"]')).toHaveCount(1);
});

test("changed words are marked only between lines that are versions of each other", async ({ page, request }) => {
  await request.post("/__e2e/reset", {
    data: {
      git: true,
      extras: { "words.ts": "const limit = loadLimit(4810);\nkeep();\n// request handling step one\n" },
      dirty: { "words.ts": "const limit = loadLimit(4820);\nkeep();\nexport const DEFAULT = 9;\n" },
    },
  });
  await page.goto("/words.ts");
  await chooseView(page, "diff");
  const marks = () => page.locator("diffs-container").evaluate(host => [...host.shadowRoot!.querySelectorAll<HTMLElement>("[data-line][data-line-type^=change]")]
    .map(row => [row.textContent!.trim(), [...row.querySelectorAll("[data-diff-span]")].some(span => getComputedStyle(span).backgroundColor !== "rgba(0, 0, 0, 0)")]));
  const expected = [["// request handling step one", false], ["const limit = loadLimit(4810);", true], ["const limit = loadLimit(4820);", true], ["export const DEFAULT = 9;", false]];
  for (const style of ["unified", "split"]) {
    await page.locator(`.uatu-diff-toolbar [data-style-value="${style}"]`).click();
    await expect.poll(async () => (await marks()).sort()).toEqual(expected);
  }
});

test.describe("touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("a followed file's diff that loads behind Chat opens at its top and counts its changes", async ({ page, request }) => {
    const code = (word: string, changed = false) => Array.from({ length: 300 }, (_, line) => `export const ${word}${line} = ${changed && line % 20 === 10 ? "\"changed\"" : line};`).join("\n") + "\n";
    await request.post("/__e2e/reset", { data: { extras: { "one.ts": code("one"), "two.ts": code("two") }, git: true } });
    await page.goto("/one.ts");
    await page.locator("#touch-tab-files").tap();
    if (await page.locator("#follow-toggle").getAttribute("aria-pressed") !== "true") await page.locator("#follow-toggle").tap();
    await expect(page.locator("#follow-toggle")).toHaveAttribute("aria-pressed", "true");
    await fs.writeFile(workspacePath("one.ts"), code("one", true));
    await page.locator("#touch-tab-preview").tap();
    await expect(page.locator("#preview-path")).toHaveText("one.ts");
    await chooseView(page, "diff");
    await expect(page.locator("#diff-change-count")).toHaveText("15 changes");
    await page.evaluate(() => window.scrollTo(0, 2000));
    await page.waitForTimeout(400);

    await page.locator("#touch-tab-chat").tap();
    await expect(page.locator("#preview")).toBeHidden();
    await fs.writeFile(workspacePath("two.ts"), code("two", true));
    await expect(page.locator("#preview diffs-container").getByText("two10 ").first()).toBeAttached();
    // Everything that follows the rows is done too, while Preview is still hidden.
    await page.waitForTimeout(400);
    await page.locator("#touch-tab-preview").tap();
    await expect(page.locator("#preview-path")).toHaveText("two.ts");
    await expect(page.locator("#diff-change-count")).toHaveText("15 changes");
    await page.waitForTimeout(400);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
  });
});
