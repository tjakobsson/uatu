// The Preview's own controls: one chooser for every view, both panes kept on
// the same section, controls that hold their places and are large enough, and
// what falls back when the preview has no room.

import type { APIRequestContext, Locator, Page, Route } from "@playwright/test";

import { expect, standardBeforeEach, test, waitForPreviewToSettle } from "./fixtures";
import { expectLineAtCut } from "./overflow-helpers";
import { DUO, PHONE, moveToDisplay, onDisplay, pageScrollTop, scrollPageTo } from "./foldable-helpers";
import { expectViewerOpen } from "./media-viewer-helpers";
import { afterAnimationFrames } from "./sync-helpers";
import { openTreeFile } from "./tree-helpers";
import { chooseLayout, chooseView, toggleWrap, type ViewName } from "./view-helpers";

const SECTIONS = 12;
const LONG = [
  "# Long",
  "",
  "```sh",
  "# Section 7",
  "```",
  "",
  ...Array.from({ length: SECTIONS }, (_, section) => [
    `## Section ${section}`,
    "",
    ...Array.from({ length: 8 }, (_, line) => `Paragraph ${line} of section ${section}, long enough that Rendered breaks it over several lines while Source keeps it on one, so the two panes never have the same height for the same text.\n`),
  ]).flat(),
].join("\n");

const DIAGRAM = [
  "# Diagram",
  "",
  "The gateway is described in this paragraph.",
  "",
  "```mermaid",
  "flowchart LR",
  "  client[Client] --> gateway[Gateway]",
  "  gateway --> store[Store]",
  "```",
  "",
  ...Array.from({ length: 40 }, (_, line) => `Paragraph ${line}.\n`),
  "```mermaid",
  "flowchart LR",
  "  far[Faraway] --> end1[End]",
  "```",
  "",
].join("\n");

const WARNING = "Do not do this.";
const EXTRAS = {
  "long.md": LONG,
  "diagram-search.md": DIAGRAM,
  "alert.md": `# Alert\n\n> [!WARNING]\n> ${WARNING}\n`,
  "alert.adoc": `= Alert\n\nWARNING: ${WARNING}\n`,
};

async function open(page: Page, request: APIRequestContext, file: string, seed: Record<string, unknown> = {}): Promise<void> {
  await request.post("/__e2e/reset", { data: { extras: EXTRAS, ...seed } });
  await page.goto(`/${file}`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await expect(page.locator("#preview-path")).toHaveText(file);
}

const wrapOn = (page: Page) => page.locator("#wrap-toggle");

const offset = async (pane: Locator, text: string, selector: string) => pane.evaluate((scroller, [wanted, within]) => {
  const match = [...scroller.querySelectorAll(within!)].find(node => node.textContent?.trim() === wanted);
  return match ? match.getBoundingClientRect().top - scroller.getBoundingClientRect().top : Number.NaN;
}, [text, selector]);

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

test.describe("desktop", () => {
  test.beforeEach(async ({ page, request }) => {
    await standardBeforeEach(page, request);
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  test("cached Rendered settles the preview while an abandoned Diff is still loading", async ({ page, request }) => {
    await open(page, request, "long.md", { git: true, dirty: { "long.md": `${LONG}\nOne more line.\n` } });
    const preview = page.locator("#preview");
    await expect(preview).not.toHaveAttribute("aria-busy", "true");
    const diff = Promise.withResolvers<Route>();
    await page.route("**/api/document/diff?*", diff.resolve);
    await chooseView(page, "diff");
    const pending = await diff.promise;
    await expect(preview).toHaveAttribute("aria-busy", "true");
    await chooseView(page, "rendered");
    await expect(preview).not.toHaveAttribute("aria-busy", "true");
    await pending.continue();
  });

  test("Both from cached Rendered keeps the preview busy until Source arrives", async ({ page, request }) => {
    await open(page, request, "long.md");
    const preview = page.locator("#preview");
    await expect(preview).not.toHaveAttribute("aria-busy", "true");
    const source = Promise.withResolvers<Route>();
    await page.route(url => url.pathname === "/api/document" && url.searchParams.get("view") === "source", source.resolve);
    await chooseView(page, "both");
    const pending = await source.promise;
    await expect(preview).toHaveAttribute("aria-busy", "true");
    await pending.continue();
    await expect(preview).toHaveClass(/is-split/);
    await expect(preview).not.toHaveAttribute("aria-busy", "true");
  });

  test("Both opens the arrangement last chosen", async ({ page, request }) => {
    await open(page, request, "long.md");
    await chooseView(page, "both");
    await expect(page.locator("#preview.is-split-h")).toBeVisible();
    await page.locator('[data-layout-value="split-v"]').click();
    await expect(page.locator("#preview.is-split-v")).toBeVisible();
    await chooseView(page, "rendered");
    await expect(page.locator("#preview")).not.toHaveClass(/is-split/);
    await expect(page.locator("#view-options")).toBeHidden();
    await page.reload();
    await chooseView(page, "both");
    await expect(page.locator("#preview.is-split-v")).toBeVisible();
  });

  test("the chooser and the actions stay where they are from view to view", async ({ page, request }) => {
    await open(page, request, "long.md", { git: true, dirty: { "long.md": `${LONG}\nOne more line.\n` } });
    const places = () => page.evaluate(() => ["#view-rendered", "#view-diff", "#copy-source-action", "#outline-toggle"]
      .map(selector => {
        const rect = document.querySelector(selector)!.getBoundingClientRect();
        return [Math.round(rect.left), Math.round(rect.top)];
      }));
    await expect(page.locator("#view-rendered")).toHaveAttribute("aria-checked", "true");
    const before = await places();
    for (const view of ["both", "source", "diff"] as const) {
      await chooseView(page, view);
      await expect(page.locator(`#view-${view}`)).toHaveAttribute("aria-checked", "true");
      await expect(page.locator("#wrap-toggle")).toBeVisible();
      expect(await places(), view).toEqual(before);
    }
  });

  test("side by side gives way in Both and in a diff when the outline or the window takes their room", async ({ page, request }) => {
    await open(page, request, "long.md", { git: true, dirty: { "long.md": `${LONG}\nOne more line.\n` } });
    // Room for two columns, but not for two columns and the outline.
    await page.locator("#sidebar-collapse").click();
    await page.setViewportSize({ width: 1100, height: 900 });
    await chooseLayout(page, "split-h");
    const stacked = page.locator('#preview.is-split-v, #preview[data-auto-stack="true"]');
    await expect(stacked).toHaveCount(0);
    await page.locator("#outline-toggle").click();
    await expect(page.locator("#document-outline")).toBeVisible();
    await expect(stacked).toHaveCount(1);
    await expect(page.locator('[data-layout-value="split-v"]')).toHaveAttribute("aria-checked", "true");
    await page.locator("#outline-toggle").click();
    await expect(stacked).toHaveCount(0);
    await expect(page.locator('[data-layout-value="split-h"]')).toHaveAttribute("aria-checked", "true");
    // Wide enough for both: each column keeps a readable width beside it.
    await page.setViewportSize({ width: 1500, height: 900 });
    await page.locator("#outline-toggle").click();
    await expect(page.locator("#document-outline")).toBeVisible();
    await expect(stacked).toHaveCount(0);
    expect(await page.locator("#preview .preview-pane-source").evaluate(pane => pane.getBoundingClientRect().width)).toBeGreaterThanOrEqual(400);
    await page.locator("#outline-toggle").click();
    await page.setViewportSize({ width: 1100, height: 900 });

    await chooseView(page, "diff");
    await page.locator('.uatu-diff-toolbar [data-style-value="split"]').click();
    await expect(page.locator('[data-diff-type="split"]')).toBeVisible();
    await page.setViewportSize({ width: 760, height: 900 });
    await expect(page.locator('[data-diff-type="single"]')).toBeVisible();
    await expect(page.locator(".uatu-diff-toolbar")).toBeHidden();
    await page.setViewportSize({ width: 1100, height: 900 });
    await expect(page.locator('[data-diff-type="split"]')).toBeVisible();
  });

  test("an outline entry brings both panes to its section, past the same words in a code block", async ({ page, request }) => {
    await page.setViewportSize({ width: 1900, height: 900 });
    await open(page, request, "long.md");
    await chooseLayout(page, "split-h");
    const [source, rendered] = [page.locator(".preview-pane-source"), page.locator(".preview-pane-rendered")];
    await page.locator("#outline-toggle").click();
    await page.locator(".uatu-outline-link", { hasText: "Section 7" }).click();
    await expect.poll(async () => Math.abs(await offset(rendered, "Section 7", "h2"))).toBeLessThan(80);
    await expect.poll(async () => Math.abs(await offset(source, "## Section 7", ".uatu-cl"))).toBeLessThan(80);
  });

  test("scrolling one pane takes the other to the same section until linking is turned off", async ({ page, request }) => {
    await open(page, request, "long.md");
    await chooseLayout(page, "split-h");
    const [source, rendered] = [page.locator(".preview-pane-source"), page.locator(".preview-pane-rendered")];
    const toggle = page.locator("#link-scroll-toggle");
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    const wheelTo = async (pane: Locator, text: string, selector: string) => {
      const box = (await pane.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, await offset(pane, text, selector));
      await expect.poll(async () => Math.abs(await offset(pane, text, selector))).toBeLessThan(3);
    };
    await wheelTo(source, "## Section 5", ".uatu-cl");
    await expect.poll(async () => Math.abs(await offset(rendered, "Section 5", "h2"))).toBeLessThan(10);
    await wheelTo(rendered, "Section 2", "h2");
    await expect.poll(async () => Math.abs(await offset(source, "## Section 2", ".uatu-cl"))).toBeLessThan(10);

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    const kept = await rendered.evaluate(pane => pane.scrollTop);
    await wheelTo(source, "## Section 6", ".uatu-cl");
    expect(await rendered.evaluate(pane => pane.scrollTop)).toBe(kept);
    await page.reload();
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
  });

  test("Both scrolls independently when there are no headings to link", async ({ page, request }) => {
    const prose = Array.from({ length: 120 }, (_, i) => `Paragraph ${i} of the guide.`).join("\n\n");
    await open(page, request, "plain.md", { extras: { "plain.md": prose } });
    await chooseLayout(page, "split-h");
    const source = page.locator(".preview-pane-source"), rendered = page.locator(".preview-pane-rendered");
    await expect(rendered.locator("p")).toHaveCount(120);
    await expect(page.locator("#link-scroll-toggle")).toBeHidden();
    await source.hover();
    await page.mouse.wheel(0, 500);
    await expect.poll(() => source.evaluate(pane => pane.scrollTop)).toBeGreaterThan(400);
    await afterAnimationFrames(page, 3);
    expect(await rendered.evaluate(pane => pane.scrollTop)).toBe(0);
  });

  test("beside the outline the reader's choice of side by side wins, and stays", async ({ page, request }) => {
    await open(page, request, "long.md");
    await page.locator("#sidebar-collapse").click();
    await page.setViewportSize({ width: 1100, height: 900 });
    await chooseLayout(page, "split-h");
    const [source, rendered] = [page.locator(".preview-pane-source"), page.locator(".preview-pane-rendered")];
    const label = (element: Locator, pseudo: string) => element.evaluate((node, which) => getComputedStyle(node, which).content, pseudo);
    const [preview, divider] = [page.locator("#preview"), page.locator(".preview-split-resizer")];
    expect(await label(divider, "::after")).toBe("none");
    await page.locator("#outline-toggle").click();
    await expect(page.locator('#preview[data-auto-stack="true"]')).toHaveCount(1);
    expect([await label(preview, "::before"), await label(divider, "::after")]).toEqual(['"Source"', '"Rendered"']);

    await page.locator('[data-layout-value="split-h"]').click();
    await expect(page.locator('[data-layout-value="split-h"]')).toHaveAttribute("aria-checked", "true");
    const beside = async () => {
      const [left, right] = [(await source.boundingBox())!, (await rendered.boundingBox())!];
      return left.x + left.width <= right.x && Math.abs(left.y - right.y) < 1 && right.width > 200;
    };
    await expect.poll(beside).toBe(true);
    // The columns keep their width, and nothing lies over what is compared: the
    // outline has closed into its button. Opened by the reader it lies over
    // Rendered, and goes once it has taken them to a section, or on Escape.
    const outline = page.locator("#document-outline");
    await expect(outline).toBeHidden();
    await page.locator("#outline-toggle").click();
    await expect(outline).toBeVisible();
    const width = async () => Math.round((await rendered.boundingBox())!.width);
    const under = await width();
    const [panel, pane] = [(await outline.boundingBox())!, (await rendered.boundingBox())!];
    expect(panel.x + panel.width).toBeLessThanOrEqual(pane.x + pane.width + 40);
    expect(panel.x).toBeLessThan(pane.x + pane.width - 100);
    await page.locator(".uatu-outline-link", { hasText: "Section 7" }).click();
    await expect(outline).toBeHidden();
    await expect.poll(async () => Math.abs(await offset(rendered, "Section 7", "h2"))).toBeLessThan(80);
    expect(await width()).toBe(under);
    await page.locator("#outline-toggle").click();
    await expect(outline).toBeVisible();
    expect(await width()).toBe(under);
    // Stacked, it is beside Source again; two columns close it into its button.
    await page.locator('[data-layout-value="split-v"]').click();
    await expect(page.locator(".preview-shell.is-outline-docked[data-outline-beside-source]")).toHaveCount(1);
    await page.locator('[data-layout-value="split-h"]').click();
    await expect(page.locator(".preview-shell.is-outline-docked")).toHaveCount(0);
    await expect.poll(width).toBe(under);
    await expect(outline).toBeHidden();
    await page.locator('[data-layout-value="split-v"]').click();
    await expect(outline).toBeVisible();
    await page.locator('[data-layout-value="split-h"]').click();
    await expect(outline).toBeHidden();
    await page.locator("#outline-toggle").click();
    await expect(outline).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(outline).toBeHidden();
    // Also where the page opens in a narrow preview.
    await page.setViewportSize({ width: 800, height: 900 });
    await page.reload();
    await expect(rendered).toBeVisible();
    await expect.poll(beside).toBe(true);
    await page.locator('[data-layout-value="split-v"]').click();
    await expect.poll(beside).toBe(false);
  });

  test("Both in a narrow preview leaves the choice of columns there as it was", async ({ page, request }) => {
    await open(page, request, "long.md");
    await page.locator("#sidebar-collapse").click();
    await page.setViewportSize({ width: 800, height: 900 });
    const stacked = page.locator('#preview.is-split[data-auto-stack="true"]');
    const layout = (value: string) => page.locator(`[data-layout-value="${value}"]`);
    await chooseView(page, "both");
    await expect(stacked).toBeVisible();
    await expect(layout("split-v")).toHaveAttribute("aria-checked", "true");
    // Chosen, columns are what Both opens in from then on.
    await layout("split-h").click();
    await expect(stacked).toHaveCount(0);
    await chooseView(page, "rendered");
    await chooseView(page, "both");
    await expect(layout("split-h")).toHaveAttribute("aria-checked", "true");
    await expect(stacked).toHaveCount(0);
  });

  test("a docked outline makes way for two columns and for a view without headings, and is back with its filter", async ({ page, request }) => {
    await open(page, request, "long.md");
    await page.locator("#sidebar-collapse").click();
    await page.setViewportSize({ width: 1100, height: 900 });
    // Side by side is the reader's choice where columns are narrow.
    await chooseLayout(page, "split-h");
    await page.locator("#outline-toggle").click();
    await page.locator('[data-layout-value="split-h"]').click();
    await chooseView(page, "rendered");
    const outline = page.locator("#document-outline");
    const docked = page.locator(".preview-shell.is-outline-docked");
    await expect(docked).toHaveCount(1);
    const filter = page.locator(".uatu-outline-filter");
    await filter.fill("section 7");
    await page.keyboard.press("Enter");
    const heading = page.locator("#preview h2", { hasText: "Section 7" });
    const top = async () => Math.round((await heading.boundingBox())!.y);
    await expect.poll(top).toBeLessThan(250);
    // Where the scroll to it ends, not where it passes.
    let before = Number.NaN;
    await expect.poll(async () => { const last = before; before = await top(); return before - last; }, { intervals: [150] }).toBe(0);

    for (const view of ["both", "source", "diff"] as const) {
      await chooseView(page, view);
      await expect(page.locator(`#view-${view}`)).toHaveAttribute("aria-checked", "true");
      await expect(outline).toBeHidden();
      await expect(page.locator("#outline-toggle")).toHaveAttribute("aria-pressed", "false");
      await chooseView(page, "rendered");
      await expect(docked).toHaveCount(1);
      await expect(filter).toHaveValue("section 7");
      await expect(page.locator(".uatu-outline-link:visible")).toHaveCount(1);
      await expect(filter).not.toBeFocused();
      await expect.poll(async () => Math.abs(await top() - before), view).toBeLessThan(4);
    }

    // Opened by the reader over the columns it still has the filter, and Enter goes there and closes it.
    await chooseView(page, "both");
    await expect(outline).toBeHidden();
    await page.locator("#outline-toggle").click();
    await expect(outline).toHaveAttribute("data-presentation", "popover");
    await expect(filter).toHaveValue("section 7");
    await filter.fill("section 9");
    await page.keyboard.press("Enter");
    await expect(outline).toBeHidden();
    await expect(page.locator(".preview-pane-rendered h2", { hasText: "Section 9" })).toBeFocused();
    await expect.poll(async () => Math.abs(await offset(page.locator(".preview-pane-rendered"), "Section 9", "h2"))).toBeLessThan(80);
    // Chosen, it is closed for good, and opens anew with every heading.
    await chooseView(page, "rendered");
    await expect(page.locator("#view-rendered")).toHaveAttribute("aria-checked", "true");
    await expect(outline).toBeHidden();
    await page.locator("#outline-toggle").click();
    await expect(filter).toHaveValue("");
  });

  test("an outline that floats over the text does not come along to two panes", async ({ page, request }) => {
    await open(page, request, "long.md");
    await page.setViewportSize({ width: 1000, height: 900 });
    await page.locator("#outline-toggle").click();
    const outline = page.locator("#document-outline");
    await expect(outline).toHaveAttribute("data-presentation", "popover");
    await chooseView(page, "both");
    await expect(page.locator("#preview.is-split")).toHaveCount(1);
    await expect(outline).toBeHidden();
    await chooseView(page, "rendered");
    await expect(page.locator("#preview.is-split")).toHaveCount(0);
    await expect(outline).toBeHidden();
  });

  test("a diagram shrunk past reading shows the way into the viewer before it is hovered", async ({ page, request }) => {
    // Flat, it is too low to zoom in place; with branches it is tall enough.
    const line = (name: string, count: number) => Array.from({ length: count }, (_, index) => `  ${name}${index}[Step ${index}] --> ${name}${index + 1}[Step ${index + 1}]`).join("\n");
    const nodes = ["a", "b", "c", "d"].map(name => `  start --> ${name}0\n${line(name, 8)}`).join("\n");
    await open(page, request, "wide.md", { extras: { "wide.md": `# Wide\n\n\`\`\`mermaid\nflowchart LR\n${nodes}\n\`\`\`\n\n\`\`\`mermaid\nflowchart LR\n  first --> second --> third\n\`\`\`\n\n\`\`\`mermaid\nflowchart LR\n${line("flat", 16)}\n\`\`\`\n` } });
    await expect(page.locator("#preview .mermaid").nth(1).locator("svg")).toBeVisible();
    const [wide, small, flat] = [0, 1, 2].map(index => page.locator("#preview .media-zoom-frame").nth(index));
    const expand = wide!.locator('[data-zoom-action="expand"]');
    await expect(expand).toBeVisible();
    await expect(wide!.locator('[data-zoom-action="zoom-in"]')).toBeHidden();
    await expect(small!.locator(".media-zoom-toolbar")).toBeHidden();
    const at = (await expand.boundingBox())!;
    await expand.hover();
    await expect(wide!.locator('[data-zoom-action="zoom-in"]')).toBeVisible();
    expect((await expand.boundingBox())!.x).toBeCloseTo(at.x, 0);
    await flat!.scrollIntoViewIfNeeded();
    await flat!.locator('[data-zoom-action="expand"]').hover();
    await expect(flat!.locator(".media-zoom-button:visible")).toHaveCount(1);
    await flat!.locator('[data-zoom-action="expand"]').click();
    await expectViewerOpen(page);
  });

  test("a search result stands clear of the edges, also once the diagrams above it are drawn", async ({ page, request }) => {
    const tall = `flowchart TD\n${Array.from({ length: 6 }, (_, index) => `  n${index} --> n${index + 1}`).join("\n")}`;
    const text = ["# Late", ...Array.from({ length: 12 }, (_, index) => `Before ${index}.`), "```mermaid", tall, "```", "The needle is here.", ...Array.from({ length: 40 }, (_, index) => `After ${index}.`)].join("\n\n").replace("```mermaid\n\n", "```mermaid\n").replace("\n\n```\n", "\n```\n");
    const matchTop = () => page.evaluate(() => {
      const range = [...CSS.highlights.get("uatu-find-current") ?? []][0] as Range | undefined;
      const header = document.querySelector(".preview-header")!.getBoundingClientRect().bottom;
      return range ? (range.getBoundingClientRect().top - header) / (innerHeight - header) : -1;
    });
    await open(page, request, "alert.md", { extras: { ...EXTRAS, "late.md": text } });
    await page.keyboard.press("ControlOrMeta+Shift+f");
    await page.locator("#search-query").fill("needle");
    const hit = page.locator(".search-hit").first();
    await hit.click();
    await expect(page.locator("#preview-path")).toHaveText("late.md");
    await expect(page.locator("#preview .mermaid svg")).toHaveCount(1);
    await expect.poll(matchTop).toBeGreaterThan(0.2);
    await expect.poll(matchTop).toBeLessThan(0.8);
    // Scrolled to the edge, it is out of view for a reader: opened again it is not.
    await page.locator(".preview-shell").evaluate((shell, top) => { shell.scrollTop -= shell.clientHeight * (0.93 - top); }, await matchTop());
    await expect.poll(matchTop).toBeGreaterThan(0.85);
    await hit.click();
    await expect.poll(matchTop).toBeLessThan(0.45);
    // The reader's own scroll is left alone.
    const box = (await page.locator("#preview").boundingBox())!;
    await page.mouse.move(box.x + 200, 500);
    await page.mouse.wheel(0, -400);
    await expect.poll(matchTop).toBeGreaterThan(0.45);
  });

  test("the outline is as tall as its headings, up to the preview's height", async ({ page, request }) => {
    await open(page, request, "alert.md");
    await page.locator("#outline-toggle").click();
    const panel = page.locator("#document-outline");
    await expect(panel).toBeVisible();
    expect((await panel.boundingBox())!.height).toBeLessThan(240);
    const long = Array.from({ length: 80 }, (_, index) => `## Heading ${index}\n`).join("\n");
    await request.post("/__e2e/reset", { data: { extras: { ...EXTRAS, "many.md": `# Many\n\n${long}` } } });
    await page.goto("/many.md");
    await page.locator("#outline-toggle").click();
    const box = (await panel.boundingBox())!;
    expect(box.height).toBeGreaterThan(600);
    expect(box.y + box.height).toBeLessThanOrEqual(900);
    expect(await page.locator(".uatu-outline-list").evaluate(list => list.scrollHeight > list.clientHeight)).toBe(true);
  });

  test("a search hit in a diagram's source marks the diagram, one in the text marks the text", async ({ page, request }) => {
    await open(page, request, "alert.md");
    const search = async (query: string) => {
      await page.keyboard.press("ControlOrMeta+Shift+f");
      await page.locator("#search-query").fill(query);
    };
    const hit = (line: number) => page.locator(".search-hit", { has: page.locator(".search-hit-line", { hasText: new RegExp(`^${line}$`) }) });
    const marked = page.locator(".mermaid.is-search-match");
    await search("Faraway");
    await page.locator(".search-hit").first().click();
    await expect(page.locator("#preview-path")).toHaveText("diagram-search.md");
    await expect(page.locator("#view-rendered")).toHaveAttribute("aria-checked", "true");
    await expect(marked).toBeInViewport();
    await expect(marked).toHaveCount(1);
    await expect(marked).toContainText("Faraway");

    await search("gateway");
    await expect(hit(3)).toBeVisible();
    await hit(3).click();
    await expect(marked).toHaveCount(0);
    await expect(page.locator("#view-rendered")).toHaveAttribute("aria-checked", "true");
    await expect.poll(() => page.evaluate(() => [...CSS.highlights.values()].flatMap(highlight => [...highlight]).map(range => (range as Range).toString().toLowerCase()))).toContain("gateway");
    await hit(8).click();
    await expect(marked).toContainText("Store");
    // Its frame ends above the line below the diagram.
    await expect(marked.locator("svg").first()).toBeVisible();
    const gap = await marked.evaluate(diagram => {
      const frame = getComputedStyle(diagram, "::after");
      return diagram.nextElementSibling!.getBoundingClientRect().top - (diagram.getBoundingClientRect().bottom - parseFloat(frame.bottom));
    });
    expect(gap).toBeGreaterThan(6);
  });

  test("an AsciiDoc admonition looks like the Markdown alert of its kind", async ({ page, request }) => {
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      const looks: unknown[] = [];
      for (const file of ["alert.md", "alert.adoc"]) {
        await open(page, request, file);
        const box = page.locator("#preview .markdown-alert, #preview .admonitionblock");
        await expect(box).toContainText(WARNING);
        looks.push(await box.evaluate(element => {
          const title = [...element.querySelectorAll<HTMLElement>("*")].find(node => node.children.length === 0 && /^warning$/i.test(node.textContent!.trim()))
            ?? element.querySelector<HTMLElement>(".icon")!;
          return { bar: getComputedStyle(element).borderLeftColor, width: getComputedStyle(element).borderLeftWidth, title: getComputedStyle(title).color };
        }));
      }
      expect(looks[1], colorScheme).toEqual(looks[0]);
    }
  });

  test("the page says it is loading until the file list arrives", async ({ page, request }) => {
    await request.post("/__e2e/reset", { data: { extras: EXTRAS } });
    // Every title the page ever shows, from its first frame.
    await page.addInitScript(() => {
      const seen: string[] = [];
      Object.assign(window, { seenTitles: seen });
      new MutationObserver(() => {
        const title = document.querySelector("#preview-title")?.textContent?.trim();
        if (title && seen.at(-1) !== title) seen.push(title);
      }).observe(document, { childList: true, subtree: true, characterData: true });
    });
    await page.goto("/alert.md");
    await expect(page.locator("#preview-title")).toHaveText("Alert");
    const seen = await page.evaluate(() => (window as unknown as { seenTitles: string[] }).seenTitles);
    expect(seen[0]).toBe("Loading…");
    expect(seen).not.toContain("No document selected");
  });

  test("the View menu's button stands in the title's row at every width that has it", async ({ page, request }) => {
    await open(page, request, "long.md");
    for (const width of [640, 632, 560, 390]) {
      await page.setViewportSize({ width, height: 844 });
      const button = page.locator(".view-menu-button");
      await expect(button).toBeVisible();
      await expect.poll(async () => {
        const title = (await page.locator("#preview-title").boundingBox())!, box = (await button.boundingBox())!, header = (await page.locator(".preview-header").boundingBox())!;
        return { row: Math.abs(title.y + title.height / 2 - box.y - box.height / 2) < 8, end: header.x + header.width - box.x - box.width < 40 };
      }, { message: `${width}px` }).toEqual({ row: true, end: true });
    }
  });

  test("Wrap follows the kind of file until the reader chooses, for prose and for code apart", async ({ page, request }) => {
    const prose = `${LONG}\nOne more line, itself long enough to pass the edge of a narrow preview by a good way.\n`;
    await open(page, request, "long.md", { extras: { ...EXTRAS, "code.ts": `export const value = "${"x".repeat(200)}";\n` }, git: true, dirty: { "long.md": prose } });
    await chooseView(page, "source");
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(wrapOn(page)).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator("#preview pre.is-wrapped")).toBeVisible();
    }
    await chooseView(page, "diff");
    await expect(wrapOn(page)).toHaveAttribute("aria-pressed", "true");
    await page.goto("/code.ts");
    await expect(page.locator("#preview-path")).toHaveText("code.ts");
    await expect(wrapOn(page)).toHaveAttribute("aria-pressed", "false");

    // The reader's own choice is for files of that kind, at any width.
    await toggleWrap(page);
    await expect(wrapOn(page)).toHaveAttribute("aria-pressed", "true");
    await page.goto("/long.md");
    await expect(page.locator("#preview-path")).toHaveText("long.md");
    await toggleWrap(page);
    await page.setViewportSize({ width: 1440, height: 844 });
    await page.reload();
    await expect(wrapOn(page)).toHaveAttribute("aria-pressed", "false");
    await page.goto("/code.ts");
    await expect(page.locator("#preview-path")).toHaveText("code.ts");
    await expect(wrapOn(page)).toHaveAttribute("aria-pressed", "true");
  });

  test("what a view can be set to is in one place, and the document does not move for it", async ({ page, request }) => {
    await open(page, request, "long.md", { git: true, dirty: { "long.md": `${LONG}\nOne more line.\n` } });
    const options = page.locator("#view-options");
    const bottom = () => page.locator(".preview-header").evaluate(header => header.getBoundingClientRect().bottom);
    const before = await bottom();
    const offered: Record<string, string[]> = {
      both: ["Side by side, Source and Rendered", "Stacked, Source above Rendered", "Link scrolling", "Wrap"],
      source: ["Wrap"],
      diff: ["Unified", "Side by side", "Previous change", "Next change", "Wrap"],
    };
    for (const [view, names] of Object.entries(offered)) {
      await chooseView(page, view as ViewName);
      await expect(page.locator(`#view-${view}`)).toHaveAttribute("aria-checked", "true");
      await expect.poll(() => options.locator("button").evaluateAll(buttons => buttons.filter(button => button.checkVisibility()).map(button => button.getAttribute("aria-label") ?? button.textContent!.trim())), { message: view }).toEqual(names);
      expect(await bottom()).toBeCloseTo(before, 0);
      const type = await options.locator(".view-segment").evaluateAll(all => [...new Set(all.filter(one => one.checkVisibility()).map(one => `${getComputedStyle(one).fontSize} ${one.getBoundingClientRect().height}`))]);
      expect(type).toEqual([await page.locator("#view-source").evaluate(one => `${getComputedStyle(one).fontSize} ${one.getBoundingClientRect().height}`)]);
    }
  });

  test("the changes say how many there are, and which one was gone to", async ({ page, request }) => {
    const dirty = LONG.replace("Paragraph 1 of section 2,", "Paragraph one of section 2,").replace("Paragraph 1 of section 8,", "Paragraph one of section 8,");
    await open(page, request, "long.md", { git: true, dirty: { "long.md": dirty } });
    await chooseView(page, "diff");
    const count = page.locator("#diff-change-count");
    await expect(count).toHaveText("2 changes");
    const place = await page.locator("#diff-next-change").boundingBox();
    await page.locator("#diff-next-change").click();
    await expect(count).toHaveText(/^[12] of 2$/);
    expect(await page.locator("#diff-next-change").boundingBox()).toEqual(place);
    await page.setViewportSize({ width: 1440, height: 420 });
    await page.keyboard.press("F7");
    await expect(count).toHaveText(/^[12] of 2$/);
    await page.locator("#preview").hover();
    // A wheel sent while the resized page is still being laid out can be lost,
    // and at an end of the diff it only moves the other way.
    let step = 200;
    await expect(async () => {
      await page.mouse.wheel(0, step = -step);
      await expect(count).toHaveText("2 changes", { timeout: 1_000 });
    }).toPass();
  });

  test("a diff's long line shows that it goes on, unified and split", async ({ page, request }) => {
    await open(page, request, "long.md", { git: true, dirty: { "long.md": `${LONG}\n${"wide ".repeat(80)}\n` } });
    await chooseView(page, "diff");
    await toggleWrap(page);
    for (const style of ["unified", "split"]) {
      await page.locator(`[data-style-value="${style}"]`).click();
      const code = page.locator(`diffs-container [data-code]`).last();
      await expect(page.locator(`diffs-container [data-diff-type="${style === "split" ? "split" : "single"}"]`)).toBeVisible();
      await expect(code).toHaveAttribute("data-overflow-end", "");
      await expect(code).not.toHaveAttribute("data-overflow-start", "");
      expect(await code.locator("[data-gutter]").evaluate(gutter => {
        const cue = getComputedStyle(gutter, "::after");
        return [cue.backgroundImage.includes("linear-gradient"), Math.round(parseFloat(cue.width) - gutter.parentElement!.clientWidth), cue.backgroundSize];
      })).toEqual([true, 0, "0px 100%, 36px 100%"]);
      await expectLineAtCut(page, code, 16);
      await code.evaluate(element => { element.scrollLeft = element.scrollWidth; });
      await expect(code).toHaveAttribute("data-overflow-start", "");
      await expect(code).not.toHaveAttribute("data-overflow-end", "");
      await code.evaluate(element => { element.scrollLeft = 0; });
    }
  });

  test("stacking reserves both label rows before allocating 160px to each pane", async ({ page, request }) => {
    await open(page, request, "long.md");
    await chooseLayout(page, "split-v");
    const preview = page.locator("#preview.is-split-v");
    const divider = preview.locator(".preview-split-resizer");
    await expect(divider).toBeVisible();
    const resize = async (target: number) => {
      const height = await preview.evaluate((node, goal) => window.innerHeight - node.clientHeight + goal, target);
      await page.setViewportSize({ width: 1440, height });
      await expect.poll(() => preview.evaluate(node => node.clientHeight)).toBeCloseTo(target, 0);
    };
    await resize(340);
    await expect(page.locator("#other-pane-toggle")).toBeVisible();
    await expect(divider).toBeHidden();
    await resize(380);
    await expect(divider).toBeVisible();
    for (const side of ["source", "rendered"]) {
      expect((await preview.locator(`.preview-pane-${side}`).boundingBox())!.height).toBeGreaterThanOrEqual(160);
    }
  });

  test("Both in a short preview shows one pane, with the other a press away", async ({ page, request }) => {
    await open(page, request, "long.md");
    await chooseLayout(page, "split-v");
    const [source, rendered, other] = [page.locator(".preview-pane-source"), page.locator(".preview-pane-rendered"), page.locator("#other-pane-toggle")];
    await rendered.evaluate(pane => { pane.scrollTop += [...pane.querySelectorAll("h2")].find(node => node.textContent === "Section 4")!.getBoundingClientRect().top - pane.getBoundingClientRect().top; });
    await page.setViewportSize({ width: 1000, height: 400 });
    await expect(rendered).toBeVisible();
    await expect(source).toBeHidden();
    expect((await rendered.boundingBox())!.height).toBeGreaterThan(200);
    await expect.poll(async () => Math.abs(await offset(rendered, "Section 4", "h2"))).toBeLessThan(60);
    await expect(other).toHaveAccessibleName("Show Source, one at a time");
    await expect(other.getByText("one at a time")).toBeVisible();
    await expect(page.getByRole("radio", { name: "Both, Source and Rendered, one at a time" })).toBeChecked();
    await expect(page.locator("#view-both")).toHaveAttribute("title", /one at a time/);
    await expect(page.locator("#link-scroll-toggle")).toBeHidden();
    await other.click();
    await expect(source).toBeVisible();
    await expect(rendered).toBeHidden();
    await expect.poll(async () => Math.abs(await offset(source, "## Section 4", ".uatu-cl"))).toBeLessThan(60);
    await expect(other).toHaveAccessibleName("Show Rendered, one at a time");
    // Out of sight and back, as behind another tab: what was chosen is shown.
    await page.locator(".preview-shell").evaluate(shell => { shell.style.display = "none"; });
    await expect(page.locator("#preview")).not.toHaveAttribute("data-one-pane");
    await page.locator(".preview-shell").evaluate(shell => { shell.style.display = ""; });
    await expect(rendered).toBeHidden();
    await expect(source).toBeVisible();
    await page.setViewportSize({ width: 1000, height: 900 });
    await expect(source).toBeVisible();
    await expect(rendered).toBeVisible();
    await expect(other).toBeHidden();
    await expect(page.getByRole("radio", { name: "Both, Source and Rendered", exact: true })).toBeChecked();
  });

  test("Back returns to each pane of Both where it was, and to the one pane a short preview showed", async ({ page, request }) => {
    await open(page, request, "long.md");
    await chooseLayout(page, "split-v");
    const [source, rendered] = [page.locator(".preview-pane-source"), page.locator(".preview-pane-rendered")];
    const top = (pane: Locator) => pane.evaluate(node => node.scrollTop);
    const scrollTo = async (pane: Locator, to: number) => {
      await pane.evaluate((node, offset) => { node.scrollTop = offset; }, to);
      await expect.poll(() => top(pane)).toBe(to);
    };
    const leaveAndReturn = async () => {
      await openTreeFile(page, "README.md");
      await expect(page.locator("#preview-path")).toHaveText("README.md");
      await page.goBack();
      await expect(page.locator("#preview-path")).toHaveText("long.md");
    };
    // Unlinked, so that neither place follows from the other.
    await page.locator("#link-scroll-toggle").click();
    await expect(page.locator("#link-scroll-toggle")).toHaveAttribute("aria-pressed", "false");
    await scrollTo(source, 700);
    await scrollTo(rendered, 300);
    await leaveAndReturn();
    await expect.poll(async () => [Math.round(await top(source)), Math.round(await top(rendered))]).toEqual([700, 300]);

    await page.setViewportSize({ width: 1000, height: 400 });
    await expect(source).toBeHidden();
    await page.locator("#other-pane-toggle").click();
    await expect(source).toBeVisible();
    await scrollTo(source, 900);
    await openTreeFile(page, "README.md");
    await expect(page.locator("#preview-path")).toHaveText("README.md");
    await page.locator("#other-pane-toggle").click();
    await expect(rendered).toBeVisible();
    await page.goBack();
    await expect(page.locator("#preview-path")).toHaveText("long.md");
    await expect(source).toBeVisible();
    await expect(rendered).toBeHidden();
    await expect.poll(async () => Math.round(await top(source))).toBe(900);
  });

  test("a header made narrow by a neighbour keeps to a title row, the path and facts, and one row of controls", async ({ page, request }) => {
    await open(page, request, "long.md");
    await chooseLayout(page, "split-v");
    await page.setViewportSize({ width: 800, height: 700 });
    if (await page.locator("#chat-expand").isVisible()) await page.locator("#chat-expand").click();
    await expect(page.locator(".preview-header")).toHaveAttribute("data-width", "narrow");
    const middle = (selector: string) => page.locator(selector).evaluate(element => { const { top, bottom } = element.getBoundingClientRect(); return Math.round((top + bottom) / 2); });
    expect(Math.abs(await middle("#copy-source-action") - await middle("#preview-title"))).toBeLessThanOrEqual(2);
    expect(Math.abs(await middle("#wrap-toggle") - await middle("#view-both"))).toBeLessThanOrEqual(2);
    expect((await page.locator(".preview-header").boundingBox())!.height).toBeLessThan(135);
    // Nothing lies over the title or another control.
    expect(await page.locator(".preview-header").evaluate(header => [...header.querySelectorAll<HTMLElement>("button, #preview-title")].filter(element => element.checkVisibility()).filter(element => {
      const { left, right, top, bottom } = element.getBoundingClientRect();
      return !element.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2)) || right > header.getBoundingClientRect().right;
    }).map(element => element.id))).toEqual([]);
  });

  test("the outline takes the focus from the reader who opens it, not from a file that opens", async ({ page, request }) => {
    await open(page, request, "long.md");
    await page.locator("#outline-toggle").click();
    await expect(page.locator(".uatu-outline-filter")).toBeFocused();
    await openTreeFile(page, "README.md");
    await expect(page.locator("#preview-path")).toHaveText("README.md");
    await expect(page.locator(".uatu-outline-link").first()).toBeVisible();
    await expect(page.locator(".uatu-outline-filter")).not.toBeFocused();
  });

  test("over two stacked panes the outline narrows only the one it stands beside", async ({ page, request }) => {
    await open(page, request, "long.md");
    await chooseLayout(page, "split-v");
    const [source, rendered] = [page.locator(".preview-pane-source"), page.locator(".preview-pane-rendered")];
    const width = async (pane: Locator) => (await pane.boundingBox())!.width;
    const full = await width(rendered);
    await page.locator("#outline-toggle").click();
    const outline = page.locator("#document-outline");
    await expect.poll(() => width(source)).toBeLessThan(full - 200);
    expect(await width(rendered)).toBeCloseTo(full, 0);
    const [panel, pane] = [(await outline.boundingBox())!, (await source.boundingBox())!];
    expect(panel.y + panel.height).toBeLessThanOrEqual(pane.y + pane.height);
    await page.locator("#outline-toggle").click();
    await expect.poll(() => width(source)).toBeCloseTo(full, 0);
  });

  test("the find bar stays inside a narrow Preview", async ({ page, request }) => {
    await open(page, request, "long.md");
    for (const width of [1440, 900, 760, 700]) {
      await page.setViewportSize({ width, height: 700 });
      await page.locator("#preview").click();
      await page.keyboard.press("ControlOrMeta+f");
      await page.locator("#find-query").fill("section");
      await expect(page.locator("#find-status")).toHaveText(/ of /);
      const cut = await page.evaluate(() => {
        const pane = document.querySelector(".preview-shell")!.getBoundingClientRect();
        const query = document.querySelector("#find-query")!.getBoundingClientRect();
        const outside = [...document.querySelectorAll(".find-bar-inner, .find-bar-inner > *")].filter(node => node.checkVisibility()).filter(node => {
          const box = node.getBoundingClientRect();
          return box.left < pane.left || box.right > pane.right + 0.5;
        }).map(node => node.id || node.className);
        return { outside, narrow: query.width < 110 };
      });
      expect(cut, `${width}px`).toEqual({ outside: [], narrow: false });
      await page.keyboard.press("Escape");
    }
  });

  test("a diagram's controls cover no text around it, and the keyboard passes its fullscreen button", async ({ page, request }) => {
    const [wide, narrow] = ["flowchart LR\n  a[Client] --> b[Gateway]\n  b --> c[Store]\n  b --> d[Notifier]\n  c --> e[Archive]", "flowchart TD\n  a[One] --> b[Two]"];
    await open(page, request, "long.md", { extras: { "long.md": `# Diagrams\n\nBefore.\n\n\`\`\`mermaid\n${wide}\n\`\`\`\n\nBetween.\n\n\`\`\`mermaid\n${narrow}\n\`\`\`\n\nAfter.\n` } });
    await waitForPreviewToSettle(page);
    for (const layout of ["single", "split-h"] as const) {
      await chooseLayout(page, layout);
      for (const which of [0, 1]) {
        const frame = page.locator("#preview .media-zoom-frame", { has: page.locator(".mermaid-trigger") }).nth(which);
        await expect(frame).toBeVisible();
        // The panes may still be taking their places under the pointer.
        await expect(async () => {
          await page.mouse.move(0, 0);
          await frame.hover();
          await expect(frame.locator('[data-zoom-action="expand"]')).toBeVisible({ timeout: 500 });
        }).toPass();
        expect(await frame.evaluate(element => {
          const bar = element.querySelector(".media-zoom-toolbar")!.getBoundingClientRect();
          return [...document.querySelectorAll("#preview p")].filter(paragraph => {
            const box = paragraph.getBoundingClientRect();
            return box.top < bar.bottom - 1 && box.bottom > bar.top + 1;
          }).map(paragraph => paragraph.textContent);
        }), layout).toEqual([]);
      }
    }
    await page.locator(".mermaid-trigger").first().focus();
    const stops: string[] = [];
    for (let step = 0; step < 4; step++) {
      await page.keyboard.press("Tab");
      stops.push(await page.evaluate(() => (document.activeElement as HTMLElement).dataset.zoomAction ?? "out"));
    }
    expect(stops).toEqual(["zoom-out", "zoom-in", "fit", "out"]);
  });

  test("a nested path keeps its folders before the facts do", async ({ page, request }) => {
    const file = "guides/architecture/decision.md";
    await open(page, request, file, { extras: { [file]: LONG }, git: true, dirty: { [file]: `${LONG}\nMore.\n` } });
    await page.setViewportSize({ width: 1024, height: 768 });
    for (const view of ["rendered", "source", "diff"] as const) {
      await chooseView(page, view);
      await expect(page.locator(`#view-${view}`)).toHaveAttribute("aria-checked", "true");
      expect(await page.locator(".preview-path-folders").evaluate(folders => folders.scrollWidth <= folders.clientWidth), view).toBe(true);
    }
    await expect(page.locator(".file-facts-added")).toBeInViewport();
  });

  test("more room for the header never shows fewer facts", async ({ page, request }) => {
    const file = "guides/architecture/decision.md";
    await open(page, request, file, { extras: { [file]: LONG }, git: true, dirty: { [file]: `${LONG}\nMore.\n` } });
    await page.locator("#sidebar-collapse").click();
    const seen = () => page.locator(".file-facts-strip").evaluate(strip => {
      const line = strip.getBoundingClientRect();
      return [".file-facts-author", ".file-facts-freshness", ".file-facts-uncommitted"].filter(selector => {
        const fact = strip.querySelector(selector);
        const box = fact?.getBoundingClientRect();
        return box && box.width > 0 && box.bottom <= line.bottom + 1 && box.right <= line.right + 1;
      });
    });
    for (const view of ["rendered", "both", "source"] as const) {
      await chooseView(page, view);
      for (const width of [540, 640, 720, 800, 900, 1024, 1200, 1440]) {
        await page.setViewportSize({ width, height: 800 });
        await expect.poll(seen, `${view} at ${width}px`).toEqual([".file-facts-author", ".file-facts-freshness", ".file-facts-uncommitted"]);
      }
    }
  });

  test("the layout choice stays out of Source when Chat closes", async ({ page, request }) => {
    await open(page, request, "long.md");
    await page.locator("#chat-panel-toggle, .chat-expand-strip").first().click();
    await expect(page.locator("#chat-collapse")).toBeVisible();
    await chooseView(page, "both");
    await chooseView(page, "source");
    await expect(page.locator("#wrap-toggle")).toBeVisible();
    await page.locator("#chat-collapse").click();
    await expect(page.locator("#chat-collapse")).toBeHidden();
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    await expect(page.locator(".uatu-layout-toolbar")).toBeHidden();
    await chooseView(page, "both");
    await expect(page.locator(".uatu-layout-toolbar")).toBeVisible();
  });

  test("a diagram is one button to assistive technology until it is zoomed", async ({ page, request }) => {
    // Tall enough to be zoomed in place.
    const chart = "flowchart LR\n  a[Client] --> b[Gateway]\n  b --> c[Store]\n  b --> d[Notifier]\n  c --> e[Archive]";
    await open(page, request, "long.md", { extras: { "long.md": `# Diagram\n\n\`\`\`mermaid\n${chart}\n\`\`\`\n` } });
    await waitForPreviewToSettle(page);
    const frame = page.locator("#preview .media-zoom-frame", { has: page.locator(".mermaid-trigger") }).first();
    // The document may still be taking its place under the pointer.
    await expect(async () => {
      await page.mouse.move(0, 0);
      await frame.hover();
      await expect(frame.locator('[data-zoom-action="expand"]')).toBeVisible({ timeout: 500 });
    }).toPass();
    await expect(frame.getByRole("button", { name: /fullscreen viewer/i })).toHaveCount(1);
    await frame.getByRole("button", { name: "Zoom in", exact: true }).click();
    await expect(frame.getByRole("button", { name: "Open fullscreen viewer" })).toHaveCount(1);
    await frame.getByRole("button", { name: /^Fit/ }).click();
    await expect(frame.getByRole("button", { name: /fullscreen viewer/i })).toHaveCount(1);
  });

  test("selecting across a code block leaves its Copy button out", async ({ page, request }) => {
    await open(page, request, "long.md", { extras: { "long.md": "# Copying\n\nBefore.\n\n```sh\necho code\n```\n\nAfter.\n" } });
    await expect(page.locator("#preview .code-copy")).toHaveCount(1);
    await page.locator("#preview").click();
    await page.keyboard.press("ControlOrMeta+a");
    const text = await page.evaluate(() => getSelection()!.toString());
    expect(text).toContain("echo code");
    expect(text).not.toMatch(/^Copy$/m);
  });
});

test.describe("touch", () => {
  test.use({ hasTouch: true, isMobile: true });

  for (const [name, display] of Object.entries({ phone: PHONE, ...DUO })) {
    test(`every Preview control has a finger's room of its own and stays in one place: ${name}`, async ({ page, request }) => {
      await onDisplay(page, display);
      await open(page, request, "long.md", { git: true, dirty: { "long.md": `${LONG}\nOne more line.\n` } });
      if (await page.locator("#touch-tab-preview").isVisible()) await page.locator("#touch-tab-preview").tap();
      for (const view of ["rendered", "both", "source", "diff"] as const) {
        await chooseView(page, view);
        await expect(page.locator(`#view-${view}`)).toHaveAttribute("aria-checked", "true");
        if (view === "diff") await expect(page.locator(".uatu-diff-host")).toBeVisible();
        // Points: a page that rests below scale 1 draws a CSS pixel smaller. There
        // the header keeps its height down.
        const least = { width: 44 / display.rest - 0.1, height: (display.rest === 1 ? 44 : 36) / display.rest - 0.1 };
        const problems = await page.evaluate(least => {
          const shown = [...document.querySelectorAll<HTMLElement>(".preview-header button, .view-options button, .uatu-diff-toolbar button")]
            .filter(button => button.checkVisibility() && button.getClientRects().length > 0);
          const boxes = shown.map(button => ({ name: button.id || button.textContent!.trim(), box: button.getBoundingClientRect() }));
          const small = boxes.filter(({ box }) => box.width < least.width || box.height < least.height).map(({ name, box }) => `${name} ${box.width}x${box.height}`);
          const shared = boxes.flatMap((one, index) => boxes.slice(index + 1)
            .filter(two => Math.min(one.box.right, two.box.right) - Math.max(one.box.left, two.box.left) > 1 && Math.min(one.box.bottom, two.box.bottom) - Math.max(one.box.top, two.box.top) > 1)
            .map(two => `${one.name} over ${two.name}`));
          return { count: shown.length, small, shared, sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth };
        }, least);
        expect(problems.count).toBeGreaterThan(2);
        expect({ ...problems, count: 0 }, view).toEqual({ count: 0, small: [], shared: [], sideways: false });
      }
    });
  }

  test("the header of an iPhone Duo is read at 11 points or more", async ({ page, request }) => {
    await onDisplay(page, DUO.folded);
    await open(page, request, "long.md", { git: true, dirty: { "long.md": `${LONG}\nOne more line.\n` } });
    for (const view of ["rendered", "diff"] as const) {
      await chooseView(page, view);
      await expect(page.locator(`#view-${view}`)).toHaveAttribute("aria-checked", "true");
      const small = await page.evaluate(rest => {
        const found: string[] = [];
        const walker = document.createTreeWalker(document.querySelector(".preview-header")!, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const parent = walker.currentNode.parentElement!;
          if (walker.currentNode.textContent!.trim() && parent.checkVisibility() && !parent.closest(".sr-only") && parseFloat(getComputedStyle(parent).fontSize) * rest < 10.95) found.push(walker.currentNode.textContent!.trim());
        }
        return found;
      }, DUO.folded.rest);
      expect(small, view).toEqual([]);
    }
  });

  for (const [name, display] of Object.entries({ phone: PHONE, "folded iPhone Duo": DUO.folded })) {
    test(`the find bar has its field on one row and every button on the next: ${name}`, async ({ page, request }) => {
      await onDisplay(page, display);
      await open(page, request, "long.md");
      await page.keyboard.press("ControlOrMeta+f");
      await expect(page.locator("#find-query")).toBeFocused();
      const rows = () => page.locator(".find-bar-inner").evaluate(bar => {
        const middle = (element: Element) => { const box = element.getBoundingClientRect(); return Math.round(box.top + box.height / 2); };
        return { field: middle(bar.querySelector("#find-query")!), buttons: [...new Set([...bar.querySelectorAll("button")].filter(button => button.checkVisibility()).map(middle))] };
      });
      for (const query of ["", "Section 7", "zzzqqq"]) {
        await page.locator("#find-query").fill(query);
        await expect(page.locator("#find-status")).toHaveText(query === "" ? "" : query === "zzzqqq" ? "No results" : /of/);
        const now = await rows();
        expect(now.buttons, query).toHaveLength(1);
        expect(now.buttons[0], query).toBeGreaterThan(now.field);
      }
    });
  }

  test("a scrolled phone keeps two rows of the header in every view, drawn on one line", async ({ page, request }) => {
    await onDisplay(page, PHONE);
    await open(page, request, "long.md", { git: true, dirty: { "long.md": LONG.replaceAll("Paragraph 3", "Changed 3") } });
    for (const view of ["rendered", "source", "diff"] as const) {
      await chooseView(page, view);
      await expect(page.locator(`#view-${view}`)).toHaveAttribute("aria-checked", "true");
      if (view === "diff") await expect(page.locator("#diff-navigation")).toBeVisible();
      await scrollPageTo(page, 900);
      await expect.poll(() => pageScrollTop(page)).toBeGreaterThan(500);
      expect(await page.locator(".preview-header").evaluate(header => header.getBoundingClientRect().bottom), view).toBeLessThanOrEqual(PHONE.points.top + 100);
      const middles = await page.locator(".preview-header").evaluate(header => ["#diff-next-change", "#copy-source-action", "#preview-text-size"]
        .map(selector => header.querySelector<HTMLElement>(selector)!).filter(one => one.checkVisibility())
        .map(one => { const box = one.getBoundingClientRect(); return Math.round(box.top + box.height / 2); }));
      expect(new Set(middles).size, `${view}: ${middles}`).toBe(1);
    }
  });

  test("the open viewer lays its media out again when the device unfolds, folds and turns", async ({ page, request }) => {
    await onDisplay(page, DUO.folded);
    await open(page, request, "diagram-search.md");
    await waitForPreviewToSettle(page);
    await page.locator(".mermaid-trigger").first().tap();
    await expectViewerOpen(page);
    const viewer = page.locator("dialog.media-viewer");
    const state = () => viewer.evaluate(dialog => {
      const drawing = dialog.querySelector("svg:not(button svg)")!.getBoundingClientRect();
      const buttons = [...dialog.querySelectorAll("button")].filter(button => button.checkVisibility()).map(button => button.getBoundingClientRect());
      return {
        width: drawing.width, centre: Math.round((drawing.left + drawing.right) / 2 - innerWidth / 2),
        inside: drawing.left >= -1 && drawing.right <= innerWidth + 1 && drawing.top >= -1 && drawing.bottom <= innerHeight + 1,
        controls: buttons.length > 0 && buttons.every(box => box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight),
      };
    });
    const folded = await state();
    await moveToDisplay(page, DUO.unfoldedLandscape);
    await expect.poll(async () => (await state()).width).toBeGreaterThan(folded.width * 1.5);
    expect(await state()).toMatchObject({ inside: true, controls: true });
    await moveToDisplay(page, DUO.unfoldedPortrait);
    await expect.poll(async () => (await state()).inside).toBe(true);
    await moveToDisplay(page, DUO.folded);
    await expect.poll(async () => Math.abs((await state()).width - folded.width)).toBeLessThan(2);
    expect(await state()).toEqual({ ...folded, width: expect.any(Number) });
  });

  test("a header that a scroll left part way comes to rest whole or compact", async ({ page, request }) => {
    await onDisplay(page, PHONE);
    const body = (word: string) => Array.from({ length: 80 }, (_, line) => `const ${word}${line} = ${line};`);
    const changed = [...body("a").slice(0, 4), "const near = 4;", ...body("a").slice(5, 40), ...body("new"), ...body("a").slice(40)];
    await open(page, request, "code.ts", { git: true, extras: { "code.ts": `${body("a").join("\n")}\n` }, dirty: { "code.ts": `${changed.join("\n")}\n` } });
    await chooseView(page, "diff");
    await expect(page.locator("#diff-next-change")).toBeVisible();
    // How much of the rows under the title shows: none, or all of them.
    const rows = () => page.evaluate(() => {
      const [title, details] = ["#preview-title", ".preview-details"].map(selector => document.querySelector(selector)!.getBoundingClientRect());
      return Math.max(0, Math.min(1, (details!.bottom - title!.bottom) / details!.height));
    });
    await expect.poll(rows).toBe(1);
    const collapse = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--preview-header-collapse")));
    expect(collapse).toBeGreaterThan(20);
    for (const [to, shown] of [[Math.round(collapse * 0.3), 1], [Math.round(collapse * 0.8), 0], [collapse + 40, 0]] as const) {
      await page.evaluate(top => window.scrollTo(0, top), to);
      await expect.poll(rows, `from ${to}`).toBe(shown);
    }
    // The first change is near the top: a jump there used to end part way.
    await page.evaluate(() => window.scrollTo(0, 600));
    await page.keyboard.press("F7");
    await expect(page.locator("#diff-change-count")).toHaveText(/of 2/);
    expect([0, 1]).toContain(await rows());
    await page.keyboard.press("F7");
    expect([0, 1]).toContain(await rows());
    await expect(page.locator("#diff-change-count")).toHaveText(/of 2/);
  });

  test("a document too short to make the header compact can be read to its end", async ({ page, request }) => {
    await onDisplay(page, PHONE);
    await open(page, request, "code.ts", { extras: { "code.ts": "const a = 1;\n".repeat(80) } });
    const range = () => page.evaluate(() => document.documentElement.scrollHeight - document.documentElement.clientHeight);
    // Leave the page less to scroll than the header's rows take.
    await page.evaluate(over => {
      const style = document.createElement("style");
      style.textContent = `#preview { max-height: ${document.querySelector("#preview")!.getBoundingClientRect().height - over}px; overflow: hidden; }`;
      document.head.append(style);
    }, await range() - 20);
    const collapse = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--preview-header-collapse")));
    const end = await range();
    expect(end).toBeGreaterThan(5);
    expect(end).toBeLessThan(collapse);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    // Longer than the rest after which a header part way is settled.
    await page.waitForTimeout(600);
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(end - 2);
  });

  test("a code file's diff in the narrowest preview has its arrows and the document's actions in one row", async ({ page, request }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await open(page, request, "code.ts", { git: true, extras: { "code.ts": "const a = 1;\n" }, dirty: { "code.ts": "const a = 2;\n" } });
    await chooseView(page, "diff");
    await expect(page.locator("#diff-next-change")).toBeVisible();
    const tops = async (...ids: string[]) => new Set(await Promise.all(ids.map(async id => Math.round((await page.locator(id).evaluate(element => { const { top, height } = element.getBoundingClientRect(); return top + height / 2; }))))));
    expect((await tops("#diff-previous-change", "#diff-next-change", "#copy-source-action", "#preview-text-size")).size).toBe(1);
    expect((await tops("#preview-title", "#view-menu-button")).size).toBe(1);
  });

  test("a diagram shows the way into the viewer before it is touched", async ({ page, request }) => {
    await onDisplay(page, PHONE);
    await open(page, request, "diagram-search.md");
    await waitForPreviewToSettle(page);
    const expand = page.locator(".media-zoom-frame", { has: page.locator(".mermaid-trigger") }).first().locator('[data-zoom-action="expand"]').first();
    await expect(expand).toBeVisible();
    const box = (await expand.boundingBox())!;
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(43.9);
    await expand.tap();
    await expectViewerOpen(page);
  });

  test("the viewer's button covers no node, and short code stays whole", async ({ page, request }) => {
    await onDisplay(page, PHONE);
    const nodes = ["Client", "Gateway", "Ledger", "Postgres", "Notifier", "Archive"];
    const text = `# Wide\n\n${Array.from({ length: 40 }, (_, words) => `${"word ".repeat(words % 9)}\`--\``).join(" ")}\n\nBefore.\n\n\`\`\`mermaid\nflowchart LR\n${nodes.slice(1).map((name, index) => `  ${nodes[index]} --> ${name}`).join("\n")}\n\`\`\`\n`;
    await open(page, request, "wide.md", { extras: { ...EXTRAS, "wide.md": text } });
    expect(await page.locator("#preview p > code").evaluateAll(codes => codes.filter(code => code.getClientRects().length > 1).length)).toBe(0);
    const diagram = page.locator("#preview .mermaid");
    await diagram.scrollIntoViewIfNeeded();
    await expect(diagram.locator("svg .node").first()).toBeVisible();
    const button = (await diagram.locator('[data-zoom-action="expand"]').boundingBox())!;
    const highest = await diagram.locator("svg .node").evaluateAll(all => Math.min(...all.map(node => node.getBoundingClientRect().top)));
    expect(button.y + button.height).toBeLessThanOrEqual(highest);
    expect((await page.locator("#preview p", { hasText: "Before." }).evaluate(p => p.getBoundingClientRect().bottom))).toBeLessThanOrEqual(button.y);
  });

  test("the metadata card's heading and a code block's Copy take a tap across 44px", async ({ page, request }) => {
    await onDisplay(page, PHONE);
    const extras = { ...EXTRAS, "facts.md": "---\ntitle: Facts\nauthor: Nobody\n---\n\n# Facts\n\n```sh\necho one\necho two\necho three\n```\n" };
    await open(page, request, "facts.md", { extras });
    expect((await page.locator(".metadata-card-summary").boundingBox())!.height).toBeGreaterThanOrEqual(43.9);
    const missed = await page.locator("#preview .code-copy").evaluate(button => {
      const block = button.closest("pre")!.getBoundingClientRect();
      const box = button.getBoundingClientRect();
      const x = box.left + box.width / 2;
      return [0.5, 22, 43.5].filter(down => !button.contains(document.elementFromPoint(x, block.top + down)));
    });
    expect(missed).toEqual([]);
  });

  test("the text-size steps open under Aa and close on a tap elsewhere", async ({ page, request }) => {
    await onDisplay(page, PHONE);
    await open(page, request, "long.md");
    const aa = page.locator("#preview-text-size");
    const steps = page.locator("#preview-text-steps");
    await expect(steps).toBeHidden();
    await aa.tap();
    await expect(steps).toBeVisible();
    await page.locator("#preview-text-increase").tap();
    await page.locator("#preview-text-increase").tap();
    await expect(steps).toBeVisible();
    const size = page.locator("#preview-text-reset");
    await expect(size).toHaveText("120%");
    await size.tap();
    await expect(size).toHaveText("100%");
    await expect(steps).toBeVisible();
    expect(await page.locator("#preview").evaluate(element => getComputedStyle(element).fontSize)).toBe("16px");
    const box = (await steps.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(PHONE.viewport.width);
    await page.locator("#preview h1").tap();
    await expect(steps).toBeHidden();
  });

  test("a wrapped diff has nothing to scroll to in a narrow pane, its end-of-file note included", async ({ page, request }) => {
    await onDisplay(page, PHONE);
    await open(page, request, "long.md", { git: true, dirty: { "long.md": `# Long\n\n${"x".repeat(200)}` } });
    await chooseView(page, "diff");
    await expect(page.locator("diffs-container [data-no-newline]")).toHaveCount(1);
    if (await page.locator("#wrap-toggle").getAttribute("aria-pressed") !== "true") await toggleWrap(page);
    await expect(page.locator("#wrap-toggle")).toHaveAttribute("aria-pressed", "true");
    const code = page.locator("diffs-container [data-code]");
    await expect(code.locator("[data-no-newline]")).toHaveCount(1);
    for (const width of [390, 320, 290]) {
      await page.setViewportSize({ width, height: 844 });
      await expect.poll(() => code.evaluate(element => element.scrollWidth - element.clientWidth), `${width}px`).toBeLessThanOrEqual(1);
      await expect(code).not.toHaveAttribute("data-overflow-end", /.*/);
      // Nor do the header's buttons lie over one another.
      const over = await page.locator(".preview-header").evaluate(header => {
        const boxes = [...header.querySelectorAll<HTMLElement>("button")].filter(button => button.checkVisibility()).map(button => ({ id: button.id, box: button.getBoundingClientRect() }));
        return boxes.flatMap((a, index) => boxes.slice(index + 1).filter(b => a.box.left < b.box.right - 1 && b.box.left < a.box.right - 1 && a.box.top < b.box.bottom - 1 && b.box.top < a.box.bottom - 1).map(b => `${a.id} ${b.id}`));
      });
      expect(over, `${width}px`).toEqual([]);
    }
  });

  test("a table that nearly fits a phone fits", async ({ page, request }) => {
    await onDisplay(page, PHONE);
    const table = "# Table\n\n| Service | Owner | Port | Purpose |\n| --- | --- | ---: | --- |\n| gateway | Platform | 4810 | Routes and authenticates requests |\n| notifier | Growth | 4830 | Sends email and push messages |\n";
    await open(page, request, "long.md", { extras: { "long.md": table } });
    await page.locator("#preview-text-size").tap();
    await page.locator("#preview-text-increase").tap();
    await expect(page.locator("#preview table")).toBeVisible();
    await expect(page.locator("#preview [data-overflow-end]")).toHaveCount(0);
  });
});

test("plain AsciiDoc and Markdown lists have one rhythm", async ({ page, request }) => {
  const steps: Record<string, number[]> = {};
  for (const [file, text] of [["list.md", "- one\n- two\n  - inner\n- three\n"], ["list.adoc", "* one\n* two\n** inner\n* three\n"]] as const) {
    await open(page, request, file, { extras: { [file]: `${file.endsWith("md") ? "#" : "="} List\n\n${text}` } });
    await expect(page.locator("#preview li")).toHaveCount(4);
    steps[file] = await page.locator("#preview li").evaluateAll(items => items.map(item => Math.round(item.getBoundingClientRect().top - items[0]!.getBoundingClientRect().top)));
  }
  expect(steps["list.adoc"]).toEqual(steps["list.md"]!);
});

test.describe("a short, wide touch screen", () => {
  test.use({ hasTouch: true, isMobile: true });

  test("on a folded Duo in landscape the header is one row, scrolled or not", async ({ page, request }) => {
    await onDisplay(page, DUO.foldedLandscape);
    await open(page, request, "long.md");
    const header = page.locator(".preview-header");
    const box = () => header.evaluate(element => { const { top, height } = element.getBoundingClientRect(); return { top: Math.round(top), height: Math.round(height) }; });
    const atTop = await box();
    expect(atTop.height).toBeLessThan(75);
    await expect(page.locator("#preview > h1")).toBeInViewport();
    await expect(page.locator("#preview-title")).toBeHidden();
    await expect(page.locator("#preview-path")).toBeInViewport();
    const place = await page.locator("#view-control").boundingBox();
    await scrollPageTo(page, 700);
    expect(await box()).toEqual(atTop);
    // A heading gone to lands just under it.
    await page.locator("#outline-toggle").click();
    await page.locator(".uatu-outline-link", { hasText: "Section 3" }).click();
    await expect.poll(async () => Math.round((await page.locator("#preview h2", { hasText: "Section 3" }).boundingBox())!.y - atTop.top - atTop.height)).toBeLessThan(60);
    expect((await page.locator("#preview h2", { hasText: "Section 3" }).boundingBox())!.y).toBeGreaterThanOrEqual(atTop.top + atTop.height);
    // Source brings Wrap, on a second row: the chooser stays where it is.
    await chooseView(page, "source");
    await expect(page.locator("#wrap-toggle")).toBeVisible();
    expect(await page.locator("#view-control").boundingBox()).toEqual(place);
  });
});
