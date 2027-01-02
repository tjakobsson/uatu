import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";
import { promises as fs } from "node:fs";

import { workspacePath } from "./config";
import { openTreeFile, treeRow } from "./tree-helpers";
import { expectStageTransform, readStageScale, readStageTransform } from "./transform-helpers";
import { standardBeforeEach } from "./fixtures";
import { expectViewerOpen } from "./media-viewer-helpers";


test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

// Lazy mermaid rendering only draws diagrams near the viewport, and an
// instant jump to the bottom can skip PAST middle diagrams without the
// IntersectionObserver ever seeing them intersect. Sweep the preview shell
// one viewport per poll pass (wrapping back to the top) so every diagram
// gets a frame within the observation margin, and wait until all rendered.
async function expectAllDiagramsRendered(page: Page, count: number): Promise<void> {
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const shell = document.querySelector<HTMLElement>(".preview-shell");
        if (shell) {
          const atBottom = shell.scrollTop + shell.clientHeight >= shell.scrollHeight - 4;
          shell.scrollTop = atBottom ? 0 : shell.scrollTop + shell.clientHeight;
        }
        return document.querySelectorAll("#preview .mermaid svg").length;
      }),
    )
    .toBe(count);
}

// A document with many diagrams spread far enough apart that most sit well
// below the fold. Used by the page-scrolling lazy-render tests below.
function manyDiagramsDoc(count: number): string {
  const parts: string[] = ["# Many Diagrams", ""];
  for (let i = 0; i < count; i += 1) {
    parts.push("```mermaid", `graph TD; A${i}-->B${i};`, "```", "");
    parts.push(
      Array.from({ length: 12 }, (_, j) => `Filler ${i}.${j} pushes the next diagram below the fold.`).join(
        "\n\n",
      ),
      "",
    );
  }
  return parts.join("\n");
}

// Sweep the PAGE (not the shell) one screen per poll pass, wrapping at the
// bottom, until every diagram has rendered. Placeholders are shorter than
// rendered diagrams, so the document grows as it renders and a single
// top-to-bottom pass is not enough.
async function expectPageSweepRendersAll(page: Page, expected: number): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const atBottom =
            window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 4;
          window.scrollTo(0, atBottom ? 0 : window.scrollY + window.innerHeight * 0.6);
          return document.querySelectorAll("#preview .mermaid svg").length;
        }),
      { intervals: [100] },
    )
    .toBe(expected);
}

// A lazy-rendering observer rebuilt for a new scroller has had its turn, and
// what it asked for has rendered. Waits two frames — a UI-mode switch defers
// the rebuild by one, a resize rebuilds in its handler — then lets a probe
// observer with the same (viewport) root and margin report which diagrams
// intersect. The probe's first report is delivered in the same rendering step
// as, or after, every earlier observer's, so a stale observer bound to the old
// scroller has fired by then too. The intersecting diagrams must then render.
async function awaitLazyObservation(page: Page): Promise<void> {
  const intersecting = await page.evaluate(async () => {
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const nodes = Array.from(document.querySelectorAll<HTMLElement>("#preview .mermaid"));
    return new Promise<number[]>(resolve => {
      const probe = new IntersectionObserver(
        entries => {
          probe.disconnect();
          resolve(
            entries.filter(entry => entry.isIntersecting).map(entry => nodes.indexOf(entry.target as HTMLElement)),
          );
        },
        { root: null, rootMargin: "50% 0px" },
      );
      for (const node of nodes) probe.observe(node);
    });
  });
  await expect
    .poll(() =>
      page.evaluate(indices => {
        const nodes = document.querySelectorAll<HTMLElement>("#preview .mermaid");
        return indices.filter(index => nodes[index]?.classList.contains("mermaid-pending")).length;
      }, intersecting),
    )
    .toBe(0);
}

test.describe("lazy rendering in every layout", () => {
  // Regression for #186. The observer used to derive its own root by walking
  // up for a computed overflow of `auto`, which selects `<body>` in every
  // page-scrolling layout — and `<body>` is a `height: 100%` box pinned to the
  // document origin, so every diagram below the first screen was clipped out
  // of observation permanently. They did not render at mount and scrolling
  // never rendered them either. Measured before the fix: 2 of 12 in touch
  // mode, 1 of 12 stacked, unchanged by a full scroll sweep.
  const DIAGRAMS = 12;

  test.describe("touch mode", () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

    test("defers off-screen diagrams at mount, then renders every one on scroll", async ({
      page,
      request,
    }) => {
      await request.post("/__e2e/reset", {
        data: { dirty: { "many-diagrams.md": manyDiagramsDoc(DIAGRAMS) } },
      });
      await page.goto("/");
      await page.evaluate(() => window.localStorage.clear());
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");

      await page.locator("#touch-tab-files").click();
      await openTreeFile(page, "many-diagrams.md");
      await page.locator("#touch-tab-preview").click();
      await expect(page.locator("#preview-title")).toHaveText("Many Diagrams");
      await expect(page.locator("#preview .mermaid")).toHaveCount(DIAGRAMS);

      // Still lazy: the deferral is the feature, and the fix must not turn it
      // into eager rendering.
      await expect(page.locator("#preview .mermaid svg").first()).toBeVisible();
      await expect
        .poll(async () => page.locator("#preview .mermaid.mermaid-pending").count())
        .toBeGreaterThan(0);

      // …and every deferred diagram is reachable. This is the assertion the
      // bug failed: before the fix the count stuck at 2 forever.
      await expectPageSweepRendersAll(page, DIAGRAMS);
      await expect(page.locator("#preview .mermaid.mermaid-pending")).toHaveCount(0);
    });
  });

  test.describe("narrow desktop window", () => {
    // Desktop mode at the drawer's width: the preview shell stays the scroller.
    test.use({ viewport: { width: 800, height: 800 }, hasTouch: false, isMobile: false });

    test("renders every diagram on scroll", async ({ page, request }) => {
      await request.post("/__e2e/reset", {
        data: { dirty: { "many-diagrams.md": manyDiagramsDoc(DIAGRAMS) } },
      });
      await page.goto("/");
      await page.evaluate(() => window.localStorage.clear());
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");

      await page.locator("#sidebar-expand").click();
      await openTreeFile(page, "many-diagrams.md");
      await expect(page.locator("#preview-title")).toHaveText("Many Diagrams");
      await expect(page.locator("#preview .mermaid")).toHaveCount(DIAGRAMS);
      await expect
        .poll(async () => page.locator("#preview .mermaid.mermaid-pending").count())
        .toBeGreaterThan(0);

      await expectAllDiagramsRendered(page, DIAGRAMS);
    });
  });

  test.describe("narrowing a desktop window past 900px", () => {
    // Desktop mode throughout. The shell scrolls at every width, so narrowing
    // must neither render the off-screen batch at once nor strand it.
    test.use({ viewport: { width: 1200, height: 800 }, hasTouch: false, isMobile: false });

    test("off-screen diagrams stay lazy, and still render on scroll", async ({
      page,
      request,
    }) => {
      await request.post("/__e2e/reset", {
        data: { dirty: { "many-diagrams.md": manyDiagramsDoc(DIAGRAMS) } },
      });
      await page.goto("/");
      await page.evaluate(() => window.localStorage.clear());
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");

      await openTreeFile(page, "many-diagrams.md");
      await expect(page.locator("#preview-title")).toHaveText("Many Diagrams");
      await expect(page.locator("#preview .mermaid")).toHaveCount(DIAGRAMS);
      await expect(page.locator("#preview .mermaid svg").first()).toBeVisible();
      const pendingWide = await page.locator("#preview .mermaid.mermaid-pending").count();
      expect(pendingWide).toBeGreaterThan(0);

      await page.setViewportSize({ width: 800, height: 800 });
      await expect
        .poll(async () =>
          page.evaluate(
            () => getComputedStyle(document.querySelector(".preview-shell")!).overflowY,
          ),
        )
        .toBe("auto");
      await awaitLazyObservation(page);

      expect(await page.locator("#preview .mermaid.mermaid-pending").count()).toBeGreaterThan(0);

      await expectAllDiagramsRendered(page, DIAGRAMS);
    });
  });

  test.describe("live UI-mode switch", () => {
    test.use({ viewport: { width: 1024, height: 768 }, hasTouch: true, isMobile: true });

    test("desktop→touch rebuilds observation instead of stranding it on the old root", async ({
      page,
      request,
    }) => {
      // An observer's root is fixed at construction, so a live mode flip has
      // to rebuild it. This direction is the one with a visible symptom: the
      // observer is built against `.preview-shell`, and touch mode restyles
      // that shell to `overflow: visible; height: auto` — its box then spans
      // the whole document. A stale observer would therefore report every
      // pending diagram as intersecting at once and render the lot in one
      // batch, which is precisely the eager rendering lazy loading exists to
      // avoid. Rebuilt against the viewport, they stay pending.
      await request.post("/__e2e/reset", {
        data: { dirty: { "many-diagrams.md": manyDiagramsDoc(DIAGRAMS) } },
      });
      await page.goto("/");
      await page.evaluate(() => window.localStorage.clear());
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");

      // Start in desktop mode so the observer roots at the shell.
      await page.locator("#touch-tab-files").click();
      await page.locator("#ui-mode-toggle").click();
      await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "desktop");

      await openTreeFile(page, "many-diagrams.md");
      await expect(page.locator("#preview-title")).toHaveText("Many Diagrams");
      await expect(page.locator("#preview .mermaid")).toHaveCount(DIAGRAMS);
      await expect(page.locator("#preview .mermaid svg").first()).toBeVisible();
      const pendingBefore = await page.locator("#preview .mermaid.mermaid-pending").count();
      expect(pendingBefore).toBeGreaterThan(0);

      // Tag what has already rendered so a re-render is detectable: resetting
      // a node to its source replaces its children and drops the marker.
      const alreadyRendered = await page.evaluate(() => {
        let tagged = 0;
        for (const node of document.querySelectorAll<HTMLElement>("#preview .mermaid")) {
          const svg = node.querySelector("svg");
          if (svg) {
            node.dataset.e2eRendered = "1";
            svg.setAttribute("data-e2e-marker", "kept");
            tagged += 1;
          }
        }
        return tagged;
      });
      expect(alreadyRendered).toBeGreaterThan(0);

      await page.locator("#ui-mode-toggle").click();
      await expect(page.locator("html")).toHaveAttribute("data-ui-mode", "touch");
      await page.locator("#touch-tab-preview").click();
      // The rebuilt observer has fired and rendered what it should; a stale
      // observer would have fired its batch in the same step.
      await awaitLazyObservation(page);

      // Still deferred — the rebuilt observer measures against the viewport,
      // not against a shell whose box now spans the document.
      expect(await page.locator("#preview .mermaid.mermaid-pending").count()).toBeGreaterThan(0);

      // Already-rendered diagrams were left alone: same SVG element, marker
      // intact. Re-observation must not walk the theme-flip path, which would
      // rewind every rendered diagram to its source and flash the lot.
      const survivors = await page.evaluate(
        () =>
          document.querySelectorAll(
            '#preview .mermaid[data-e2e-rendered="1"] svg[data-e2e-marker="kept"]',
          ).length,
      );
      expect(survivors).toBe(alreadyRendered);

      // And the pending ones still render when scrolled to, through the new
      // root. Without re-observation they would be bound to the old shell.
      await expectPageSweepRendersAll(page, DIAGRAMS);
    });
  });
});

// Everything below boots the standard desktop layout: wide viewport, sidebar
// tree on screen, preview shell scrolling. The page-scrolling describes above
// bring up their own layouts and do their own boot, which is why this hook is
// scoped here rather than at file level.
test.describe("desktop layout", () => {
  test.beforeEach(async ({ page, request }) => {
    await standardBeforeEach(page, request);
  });

  test("off-screen diagrams stay pending until scrolled toward, then render", async ({ page, request }) => {
    // A diagram at the top, a long text run, and a diagram far below the
    // fold — well past the observer's ahead-of-viewport margin.
    const filler = Array.from({ length: 220 }, (_, i) => `Filler paragraph ${i} keeps the second diagram far below the fold.`).join("\n\n");
    await request.post("/__e2e/reset", {
      data: {
        dirty: {
          "lazy-diagrams.md": [
            "# Lazy Diagrams",
            "```mermaid",
            "graph TD; Top-->Rendered;",
            "```",
            filler,
            "```mermaid",
            "graph TD; Bottom-->Lazy;",
            "```",
            "",
          ].join("\n\n"),
        },
      },
    });
    await page.reload();
    await openTreeFile(page, "lazy-diagrams.md");
    await expect(page.locator("#preview-title")).toHaveText("Lazy Diagrams");

    // The top diagram renders; the bottom one stays a pending placeholder.
    await expect(page.locator("#preview .mermaid").first().locator("svg")).toBeVisible();
    const bottom = page.locator("#preview .mermaid").last();
    await expect(bottom).toHaveClass(/mermaid-pending/);
    expect(await bottom.locator("svg").count()).toBe(0);

    // Scrolling the placeholder toward the viewport renders it.
    await bottom.scrollIntoViewIfNeeded();
    await expect(bottom.locator("svg")).toBeVisible();
    await expect(bottom).not.toHaveClass(/mermaid-pending/);
    await expect(bottom.locator("button.mermaid-trigger")).toBeVisible();
  });

  test("a diagram is drawn before the reader gets to it, and its slot keeps its size the next time", async ({ page, request }) => {
    const filler = (name: string) => Array.from({ length: 45 }, (_, index) => `${name} ${index}.`);
    const chart = "graph TD; A-->B; B-->C; C-->D; D-->E;";
    await request.post("/__e2e/reset", { data: { extras: { "ahead.md": ["# Ahead", ...filler("Before"), `\`\`\`mermaid\n${chart}\n\`\`\``, ...filler("After")].join("\n\n") } } });
    // The slot's heights, from its first frame to its last.
    await page.addInitScript(() => {
      const heights: number[] = [];
      Object.assign(window, { slotHeights: heights });
      const look = () => {
        const height = document.querySelector<HTMLElement>("#preview .mermaid")?.offsetHeight;
        if (height && heights.at(-1) !== height) heights.push(height);
        requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
    });
    await page.goto("/ahead.md");
    const diagram = page.locator("#preview .mermaid");
    // Two windows below, with no scroll at all.
    expect(await diagram.evaluate(slot => slot.getBoundingClientRect().top)).toBeGreaterThan(1.5 * page.viewportSize()!.height);
    await expect(diagram.locator("svg").first()).toBeAttached();
    const heights = () => page.evaluate(() => (window as unknown as { slotHeights: number[] }).slotHeights);
    const drawn = await diagram.evaluate(slot => (slot as HTMLElement).offsetHeight);
    expect(drawn).toBeGreaterThan(250);
    await expect.poll(async () => (await heights()).at(-1)).toBe(drawn);
    expect((await heights())[0]).toBeLessThan(drawn);

    await page.reload();
    await expect(diagram.locator("svg").first()).toBeAttached();
    expect((await heights()).every(height => Math.abs(height - drawn) <= 1)).toBe(true);
  });

  test("a diagram drawn above the reader leaves them where they were", async ({ page, request }) => {
    const filler = (name: string) => Array.from({ length: 60 }, (_, index) => `${name} ${index}.`);
    await request.post("/__e2e/reset", { data: { extras: { "above.md": ["# Above", ...filler("Before"), "```mermaid\ngraph TD; A-->B; B-->C; C-->D; D-->E;\n```", ...filler("After")].join("\n\n") } } });
    // The library arrives when the test says so.
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/assets/mermaid.min.js", async route => { await held; await route.continue(); });
    await page.goto("/above.md");
    const line = page.locator("#preview p", { hasText: "After 30." });
    await line.evaluate(element => element.scrollIntoView({ block: "center", behavior: "instant" }));
    await expect(page.locator("#preview .mermaid.mermaid-pending")).toHaveCount(1);
    const before = (await line.boundingBox())!.y;
    release();
    await expect(page.locator("#preview .mermaid svg").first()).toBeAttached();
    expect(Math.abs((await line.boundingBox())!.y - before)).toBeLessThan(2);
  });

  test("renders GFM content and Mermaid diagrams", async ({ page }) => {
    await openTreeFile(page, "diagram.md");

    await expect(page.locator("#preview-title")).toHaveText("Diagram Fixture");
    await expect(page.locator("#preview table")).toBeVisible();
    await expect(page.locator('#preview input[type="checkbox"]')).toHaveCount(2);
    await expect(page.locator('#preview a[href="https://example.com"]')).toBeVisible();
    await expect(page.locator("#preview .mermaid svg")).toBeVisible();
  });

  test("inline Mermaid diagrams render within the preview width and are centered", async ({
    page,
  }) => {
    // We honor Mermaid's intended sizing — each diagram renders at the width
    // the library chose, capped to the preview content width if larger. This
    // test guards two invariants: (a) no horizontal overflow, (b) the trigger
    // is horizontally centered within the preview column.
    await openTreeFile(page, "diagram.md");
    const trigger = page.locator("#preview .mermaid-trigger");
    await expect(trigger).toBeVisible();

    const layout = await page.evaluate(() => {
      const triggerEl = document.querySelector<HTMLElement>("#preview .mermaid-trigger");
      const previewEl = document.querySelector<HTMLElement>("#preview");
      if (!triggerEl || !previewEl) return null;
      const tr = triggerEl.getBoundingClientRect();
      const pr = previewEl.getBoundingClientRect();
      const previewStyle = getComputedStyle(previewEl);
      const padL = Number.parseFloat(previewStyle.paddingLeft);
      const padR = Number.parseFloat(previewStyle.paddingRight);
      const contentLeft = pr.left + padL;
      const contentRight = pr.right - padR;
      const contentCenter = (contentLeft + contentRight) / 2;
      const triggerCenter = tr.left + tr.width / 2;
      return {
        triggerWidth: tr.width,
        contentWidth: contentRight - contentLeft,
        centerOffset: Math.abs(triggerCenter - contentCenter),
      };
    });

    expect(layout).not.toBeNull();
    // No horizontal overflow.
    expect(layout!.triggerWidth).toBeLessThanOrEqual(layout!.contentWidth + 1);
    // Trigger center within ~4px of preview content center.
    expect(layout!.centerOffset).toBeLessThan(4);
  });

  test("clicking a Mermaid diagram opens the fullscreen viewer with a cloned svg", async ({ page }) => {
    await openTreeFile(page, "diagram.md");
    const trigger = page.locator("#preview .mermaid-trigger");
    await expect(trigger).toBeVisible();

    await trigger.click();

    await expect(page.locator("dialog.media-viewer")).toHaveAttribute("open", "");
    await expect(page.locator("dialog.media-viewer .media-viewer-stage svg")).toBeVisible();
    // Toolbar exposes the documented controls.
    await expect(page.locator(".media-viewer-toolbar [aria-label='Zoom in']")).toBeVisible();
    await expect(page.locator(".media-viewer-toolbar [aria-label='Zoom out']")).toBeVisible();
    await expect(page.locator(".media-viewer-toolbar [aria-label='Fit to screen']")).toBeVisible();
  });

  test("Escape closes the diagram viewer and returns focus to the trigger", async ({ page }) => {
    await openTreeFile(page, "diagram.md");
    const trigger = page.locator("#preview .mermaid-trigger");
    await trigger.click();
    const dialog = page.locator("dialog.media-viewer");
    await expect(dialog).toHaveAttribute("open", "");

    await page.keyboard.press("Escape");
    await expect(dialog).not.toHaveAttribute("open", "");

    const focusedClass = await page.evaluate(
      () => (document.activeElement as HTMLElement | null)?.className ?? "",
    );
    expect(focusedClass).toContain("mermaid-trigger");
  });

  test("the diagram viewer fills the entire browser canvas", async ({ page }) => {
    await openTreeFile(page, "diagram.md");
    await page.locator("#preview .mermaid-trigger").click();
    const dialog = page.locator("dialog.media-viewer");
    await expect(dialog).toHaveAttribute("open", "");

    const dimensions = await page.evaluate(() => {
      const dlg = document.querySelector<HTMLElement>("dialog.media-viewer");
      if (!dlg) return null;
      const rect = dlg.getBoundingClientRect();
      return {
        width: rect.width,
        height: rect.height,
        windowWidth: window.innerWidth,
        windowHeight: window.innerHeight,
      };
    });

    expect(dimensions).not.toBeNull();
    // Modal fills the full viewport (within sub-pixel tolerance).
    expect(dimensions!.width).toBeCloseTo(dimensions!.windowWidth, 0);
    expect(dimensions!.height).toBeCloseTo(dimensions!.windowHeight, 0);
  });

  test("wheel scrolling inside the diagram viewer changes the stage transform", async ({ page }) => {
    await openTreeFile(page, "diagram.md");
    await page.locator("#preview .mermaid-trigger").click();
    const before = await expectViewerOpen(page);

    const viewport = page.locator(".media-viewer-viewport");
    const box = await viewport.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move((box?.x ?? 0) + (box?.width ?? 0) / 2, (box?.y ?? 0) + (box?.height ?? 0) / 2);
    await page.mouse.wheel(0, -300);

    await expect.poll(() => readStageScale(page)).toBeGreaterThan(before.scale);
  });

  test("editing the watched file keeps the diagram viewer open at the same transform, showing the re-rendered diagram", async ({ page }) => {
    await openTreeFile(page, "diagram.md");
    await page.locator("#preview .mermaid-trigger").click();
    const dialog = page.locator("dialog.media-viewer");
    await expectViewerOpen(page);
    await page.keyboard.press("+");
    await page.keyboard.press("+");
    await expect.poll(() => readStageScale(page)).toBeGreaterThan(1);
    const zoomed = (await readStageTransform(page))!;

    // A fill changes what the diagram shows but not its geometry. The edit to
    // the prose shows the whole document re-rendered.
    const original = await fs.readFile(workspacePath("diagram.md"), "utf8");
    await fs.writeFile(
      workspacePath("diagram.md"),
      original
        .replace("Visit https://example.com for docs.", "Visit https://example.com for the edited docs.")
        .replace("  Preview --> Browser\n", "  Preview --> Browser\n  style Browser fill:#fde68a\n"),
      "utf8",
    );
    await expect(page.locator("#preview")).toContainText("for the edited docs");

    await expect(page.locator(".media-viewer-stage svg [style*='fde68a']").first()).toBeAttached();
    await expect(dialog).toHaveAttribute("open", "");
    await expectStageTransform(page, zoomed);
  });

  test("each Mermaid shape (flowchart, sequence, C4, wide, component-interaction) renders an inline SVG", async ({ page }) => {
    await openTreeFile(page, "mermaid-shapes.md");
    await expect(page.locator("#preview-title")).toHaveText("Mermaid Shapes");

    // Wait until all five diagrams have rendered (Mermaid hydration is async).
    await expectAllDiagramsRendered(page, 5);

    // Each diagram must end up wrapped in a trigger button, so all five are openable.
    await expect(page.locator("#preview .mermaid-trigger")).toHaveCount(5);
  });

  test("inline diagrams render at Mermaid's intended size and never overflow the preview", async ({
    page,
  }) => {
    // The "honor Mermaid" contract: each rendered SVG's width matches
    // min(Mermaid's intended width, preview content width). The intended width
    // is exposed by Mermaid as the `width="W"` attribute on the emitted SVG —
    // we keep that attribute (it gives the SVG an explicit intrinsic size)
    // and CSS `max-width: 100%` caps it on narrow containers.
    //
    // This test is the real regression for the "tiny diagrams" bug: stripping
    // the `width` attribute caused the SVG to fall back to ~300x150 and the
    // inline-block trigger to shrink with it, so every diagram rendered
    // microscopic. The earlier "no overflow + centered" assertions passed
    // happily at any non-zero width — this one fails fast if rendered width
    // doesn't match the library's intent.
    await openTreeFile(page, "mermaid-shapes.md");
    await expectAllDiagramsRendered(page, 5);

    const sizes = await page.evaluate(() => {
      const previewEl = document.querySelector<HTMLElement>("#preview");
      const svgs = Array.from(document.querySelectorAll<SVGElement>("#preview .mermaid svg"));
      if (!previewEl) return null;
      const previewStyle = getComputedStyle(previewEl);
      const contentWidth =
        previewEl.clientWidth -
        Number.parseFloat(previewStyle.paddingLeft) -
        Number.parseFloat(previewStyle.paddingRight);
      return {
        contentWidth,
        diagrams: svgs.map(svg => {
          const intendedAttr = svg.getAttribute("width");
          const intended = intendedAttr ? Number.parseFloat(intendedAttr) : Number.NaN;
          return {
            intended,
            rendered: svg.getBoundingClientRect().width,
          };
        }),
      };
    });

    expect(sizes).not.toBeNull();
    expect(sizes!.diagrams.length).toBe(5);
    for (const { intended, rendered } of sizes!.diagrams) {
      expect(Number.isFinite(intended)).toBe(true);
      expect(intended).toBeGreaterThan(0);
      // Rendered width matches min(intended, container) within a small
      // sub-pixel rounding tolerance. This is the real "honor Mermaid"
      // assertion — the previous bug (width="100%" attribute, 300px UA
      // fallback) made every rendered width ~300 regardless of intended
      // size, so this check fails fast when that regresses.
      const expected = Math.min(intended, sizes!.contentWidth);
      expect(Math.abs(rendered - expected)).toBeLessThan(2);
    }
  });

  test("the diagram viewer preserves Mermaid's internal id references after cloning", async ({
    page,
  }) => {
    // Regression for the all-black-fills bug: the modal cloned the SVG and
    // stripped every id, which broke `url(#someGradient)`, `<use href="#x">`,
    // arrowhead markers, and clipPaths. The clone must keep references intact
    // by remapping ids, not removing them.
    await openTreeFile(page, "mermaid-shapes.md");
    await expectAllDiagramsRendered(page, 5);

    // Use the C4 diagram (third) since it relies most heavily on internal
    // references (markers, gradients, arrowheads).
    await page.locator("#preview .mermaid-trigger").nth(2).click();
    await expect(page.locator("dialog.media-viewer")).toHaveAttribute("open", "");

    const refsResolve = await page.evaluate(() => {
      const svg = document.querySelector<SVGElement>("dialog.media-viewer .media-viewer-stage svg");
      if (!svg) return null;
      const ids = new Set<string>();
      for (const el of svg.querySelectorAll<Element>("[id]")) {
        const id = el.getAttribute("id");
        if (id) ids.add(id);
      }
      const refs: string[] = [];
      const collectFrom = (el: Element) => {
        for (const attr of Array.from(el.attributes)) {
          const m = attr.value.match(/url\(#([^)]+)\)/);
          if (m) refs.push(m[1]);
          if ((attr.name === "href" || attr.localName === "href") && attr.value.startsWith("#")) {
            refs.push(attr.value.slice(1));
          }
        }
      };
      collectFrom(svg);
      for (const el of svg.querySelectorAll("*")) collectFrom(el);
      return { totalRefs: refs.length, unresolved: refs.filter(r => !ids.has(r)) };
    });

    expect(refsResolve).not.toBeNull();
    // Every internal `url(#x)` and `href="#x"` reference resolves inside the clone.
    expect(refsResolve!.unresolved).toEqual([]);
  });

  test("the diagram viewer's cloned SVG keeps Mermaid's themed fills (not all black)", async ({
    page,
  }) => {
    // Regression for the second wave of all-black-fills bugs: id remapping fixed
    // attribute references but Mermaid also embeds a `<style>` block scoped by
    // the SVG root id (e.g. `#mermaid-12345 .node rect { fill: #ECECFF; }`).
    // If those selectors are not rewritten alongside the id, the cloned SVG
    // renders with default fills (the boxes look solid black). This test
    // exercises every shape in the fixture so flowchart, sequence, C4, wide,
    // and component-interaction are all covered.
    await openTreeFile(page, "mermaid-shapes.md");
    await expectAllDiagramsRendered(page, 5);

    const triggers = page.locator("#preview .mermaid-trigger");
    for (let i = 0; i < 5; i += 1) {
      await triggers.nth(i).click();
      const dialog = page.locator("dialog.media-viewer");
      await expect(dialog).toHaveAttribute("open", "");

      const fills = await page.evaluate(() => {
        const svg = document.querySelector<SVGElement>(
          "dialog.media-viewer .media-viewer-stage svg",
        );
        if (!svg) return null;
        // Check every element's computed fill — at least one rect, polygon,
        // or path should be a recognizable, non-black, non-transparent fill.
        const shapes = Array.from(svg.querySelectorAll<SVGElement>("rect, polygon, path"));
        const themed = shapes.filter(el => {
          const fill = getComputedStyle(el).fill;
          if (!fill || fill === "none") return false;
          // rgb(0, 0, 0) signals broken styles; the default Mermaid theme uses
          // light, non-black fills throughout.
          return fill !== "rgb(0, 0, 0)" && fill !== "rgba(0, 0, 0, 1)";
        });
        return { totalShapes: shapes.length, themedShapes: themed.length };
      });

      expect(fills).not.toBeNull();
      expect(fills!.totalShapes).toBeGreaterThan(0);
      // At least 30% of shapes carry a non-black themed fill — generous bound
      // because some shapes (arrows, lines) are legitimately black/none.
      expect(fills!.themedShapes / fills!.totalShapes).toBeGreaterThan(0.3);

      await page.keyboard.press("Escape");
      await expect(dialog).not.toHaveAttribute("open", "");
    }
  });

  test("the diagram viewer centers the diagram inside the modal viewport", async ({ page }) => {
    // Regression for the off-position bug: the viewport used to flex-center
    // the stage, and `fit()` then *also* added a center-offset translate.
    // The two composed and pushed non-square shapes off-screen. Exercises every
    // shape in the fixture (flowchart, sequence, C4, wide, component-interaction).
    await openTreeFile(page, "mermaid-shapes.md");
    await expectAllDiagramsRendered(page, 5);

    const triggers = page.locator("#preview .mermaid-trigger");
    for (let i = 0; i < 5; i += 1) {
      await triggers.nth(i).click();
      await expectViewerOpen(page);

      const offset = await page.evaluate(() => {
        const stage = document.querySelector<HTMLElement>(".media-viewer-stage");
        const viewport = document.querySelector<HTMLElement>(".media-viewer-viewport");
        if (!stage || !viewport) return null;
        const sb = stage.getBoundingClientRect();
        const vb = viewport.getBoundingClientRect();
        // Fit keeps the diagram clear of the toolbar: it is centred in the
        // area above it.
        const toolbarTop = document.querySelector(".media-viewer-toolbar")!.getBoundingClientRect().top;
        const stageCenterX = sb.left + sb.width / 2;
        const stageCenterY = sb.top + sb.height / 2;
        const viewportCenterX = vb.left + vb.width / 2;
        const viewportCenterY = vb.top + (toolbarTop - vb.top) / 2;
        return {
          dx: Math.abs(stageCenterX - viewportCenterX),
          dy: Math.abs(stageCenterY - viewportCenterY),
          viewportWidth: vb.width,
          viewportHeight: vb.height,
        };
      });

      expect(offset).not.toBeNull();
      // Stage center should be within ~20px of the centre of the fit area.
      expect(offset!.dx).toBeLessThan(20);
      expect(offset!.dy).toBeLessThan(20);
      // And the stage must be inside (not off-screen): center within the viewport.
      expect(offset!.dx).toBeLessThan(offset!.viewportWidth / 2);
      expect(offset!.dy).toBeLessThan(offset!.viewportHeight / 2);

      await page.keyboard.press("Escape");
      await expect(page.locator("dialog.media-viewer")).not.toHaveAttribute("open", "");
    }
  });

  test("desktop mouse and keyboard behavior is unchanged by the touch pass", async ({ page }) => {
    // The touch work added a pointer Map, pinch, double-tap and a pan clamp.
    // None of it may alter what a mouse and keyboard already do — this pins
    // drag-pan, cursor-anchored wheel zoom, dblclick fit, the toolbar, and
    // every keyboard shortcut in one place.
    await openTreeFile(page, "diagram.md");
    await page.locator("#preview .mermaid-trigger").click();
    await expectViewerOpen(page);

    const fitted = (await readStageTransform(page))!;
    const fittedScale = await readStageScale(page);
    expect(Number.isFinite(fittedScale)).toBe(true);

    const box = (await page.locator(".media-viewer-viewport").boundingBox())!;
    const centreX = box.x + box.width / 2;
    const centreY = box.y + box.height / 2;

    // Drag-pan with the mouse moves the diagram by exactly the drag delta.
    await page.mouse.move(centreX, centreY);
    await page.mouse.down();
    await page.mouse.move(centreX + 40, centreY + 30);
    await page.mouse.up();
    const afterDrag = (await readStageTransform(page))!;
    expect(Math.abs(afterDrag.tx - fitted.tx - 40)).toBeLessThan(1.5);
    expect(Math.abs(afterDrag.ty - fitted.ty - 30)).toBeLessThan(1.5);

    // Cursor-anchored wheel zoom: the world point under the cursor stays put.
    const anchorBefore = await page.evaluate(
      ({ x, y }) => {
        const stageEl = document.querySelector<HTMLElement>(".media-viewer-stage")!;
        const rect = stageEl.getBoundingClientRect();
        return { u: (x - rect.left) / rect.width, v: (y - rect.top) / rect.height };
      },
      { x: centreX, y: centreY },
    );
    await page.mouse.move(centreX, centreY);
    await page.mouse.wheel(0, -240);
    // One wheel event, one zoom step: once it has landed the anchor can be read.
    await expect.poll(() => readStageScale(page)).toBeGreaterThan(fittedScale);
    const anchorAfter = await page.evaluate(
      ({ x, y }) => {
        const stageEl = document.querySelector<HTMLElement>(".media-viewer-stage")!;
        const rect = stageEl.getBoundingClientRect();
        return { u: (x - rect.left) / rect.width, v: (y - rect.top) / rect.height };
      },
      { x: centreX, y: centreY },
    );
    // Same fractional point of the diagram remains under the cursor.
    expect(Math.abs(anchorAfter.u - anchorBefore.u)).toBeLessThan(0.02);
    expect(Math.abs(anchorAfter.v - anchorBefore.v)).toBeLessThan(0.02);

    // dblclick fits — the mouse detector is retained alongside double-tap.
    await page.mouse.dblclick(centreX, centreY);
    await expectStageTransform(page, fitted);

    // Toolbar actions.
    await page.locator(".media-viewer-toolbar [aria-label='Zoom in']").click();
    expect(await readStageScale(page)).toBeGreaterThan(fittedScale);
    await page.locator(".media-viewer-toolbar [aria-label='Zoom out']").click();
    await page.locator(".media-viewer-toolbar [aria-label='Fit to screen']").click();
    await expectStageTransform(page, fitted);

    // Keyboard shortcuts: +, -, 0 and f.
    await page.keyboard.press("+");
    expect(await readStageScale(page)).toBeGreaterThan(fittedScale);
    await page.keyboard.press("-");
    await expect.poll(() => readStageScale(page)).toBeCloseTo(fittedScale, 3);
    await page.keyboard.press("+");
    await page.keyboard.press("0");
    await expectStageTransform(page, fitted);
    await page.keyboard.press("+");
    await page.keyboard.press("f");
    await expectStageTransform(page, fitted);

    // None of the clicks above, all on the diagram, dismissed the viewer;
    // Escape does.
    await expect(page.locator("dialog.media-viewer")).toHaveAttribute("open", "");
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog.media-viewer")).not.toHaveAttribute("open", "");
  });

  test("the diagram viewer scales the diagram to a meaningful fraction of the modal", async ({
    page,
  }) => {
    // Regression for the diagram-tiny-in-modal bug: stripping width/height
    // from the inline SVG made the cloned SVG render at default 300x150, and
    // the inline-block stage shrank with it. Restoring viewBox-based dimensions
    // and centering after fit() must produce a stage box that fills most of
    // the modal viewport.
    await openTreeFile(page, "mermaid-shapes.md");
    await expectAllDiagramsRendered(page, 5);

    await page.locator("#preview .mermaid-trigger").first().click();
    await expectViewerOpen(page);

    const ratios = await page.evaluate(() => {
      const stage = document.querySelector<HTMLElement>(".media-viewer-stage");
      const viewport = document.querySelector<HTMLElement>(".media-viewer-viewport");
      if (!stage || !viewport) return null;
      const stageBox = stage.getBoundingClientRect();
      const viewportBox = viewport.getBoundingClientRect();
      return {
        stageArea: stageBox.width * stageBox.height,
        viewportArea: viewportBox.width * viewportBox.height,
        stageWidth: stageBox.width,
        stageHeight: stageBox.height,
      };
    });

    expect(ratios).not.toBeNull();
    // Stage occupies a meaningful chunk of the modal viewport — the fit math
    // is working. We use a generous 15% lower bound to allow for narrow-tall
    // and wide-short shapes whose fit area is naturally smaller than the viewport.
    const occupancy = ratios!.stageArea / ratios!.viewportArea;
    expect(occupancy).toBeGreaterThan(0.15);
    // Stage isn't the default 300x150 fallback either way.
    expect(ratios!.stageWidth).toBeGreaterThan(200);
    expect(ratios!.stageHeight).toBeGreaterThan(100);
  });

});
