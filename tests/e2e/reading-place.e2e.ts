// Where the reader is in a document: the same line stays at the top from one
// view to another, find brings its match into view in either pane of Both, and
// the header's own controls move nothing.

import type { APIRequestContext, Page } from "@playwright/test";

import { promises as fs } from "node:fs";

import { workspacePath } from "./config";
import { expect, standardBeforeEach, test } from "./fixtures";
import { PHONE, onDisplay } from "./foldable-helpers";
import { openTreeFile } from "./tree-helpers";
import { chooseLayout, chooseView } from "./view-helpers";

const LONG = [
  "# Long",
  "",
  "Read [the second section](#section-2) first.",
  "",
  ...Array.from({ length: 12 }, (_, section) => [
    `## Section ${section}`,
    "",
    ...Array.from({ length: 8 }, (_, line) => `Paragraph ${line} of section ${section}, long enough that Rendered breaks it over several lines while Source keeps it on one, so the two never have the same height; it ends with the word tail${section}x${line}.\n`),
  ]).flat(),
].join("\n");
const CHANGED = LONG.replace("Paragraph 3 of section 2,", "Paragraph 3 of section two,").replace("Paragraph 5 of section 9,", "Paragraph 5 of section nine,");

async function open(page: Page, request: APIRequestContext, seed: Record<string, unknown> = {}): Promise<void> {
  await request.post("/__e2e/reset", { data: { extras: { "long.md": LONG }, ...seed } });
  await page.goto("/long.md");
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await expect(page.locator("#preview-path")).toHaveText("long.md");
  await expect(page.locator("#preview h2")).toHaveCount(12);
}

type View = "rendered" | "source" | "both" | "diff";

async function choose(page: Page, view: View): Promise<void> {
  await chooseView(page, view);
  await expect(page.locator(`#view-${view}`)).toHaveAttribute("aria-checked", "true");
  const shown = { rendered: "#preview > h2", source: "#preview > pre.uatu-source-pre", both: "#preview.is-split", diff: "#preview .uatu-diff-body" }[view];
  await expect(page.locator(shown).first()).toBeVisible();
}

// The distance from the visible document's top to a paragraph or its line, in
// the one view on screen, or in the pane asked for.
const below = (page: Page, text: string, pane = "#preview") => page.evaluate(([wanted, within]) => {
  const root = document.querySelector<HTMLElement>(within!)!;
  const node = [...root.querySelectorAll<HTMLElement>("p, h2, .uatu-cl")].find(element => element.textContent!.includes(wanted!))!;
  const header = document.querySelector(".preview-header")!.getBoundingClientRect().bottom;
  return node.getBoundingClientRect().top - Math.max(header, root.getBoundingClientRect().top);
}, [text, pane]);

const scrollShell = (page: Page, to: number) => page.locator(".preview-shell").evaluate((shell, top) => { shell.scrollTop = top; }, to);
const shellTop = (page: Page) => page.locator(".preview-shell").evaluate(shell => shell.scrollTop);

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

test.describe("desktop", () => {
  test.beforeEach(async ({ page, request }) => {
    await standardBeforeEach(page, request);
    await page.setViewportSize({ width: 1440, height: 800 });
  });

  test("the paragraph being read stays at the top through every view", async ({ page, request }) => {
    await open(page, request, { git: true, dirty: { "long.md": CHANGED } });
    const text = "Paragraph 3 of section two";
    await scrollShell(page, await shellTop(page) + await below(page, text) - 20);
    const start = await shellTop(page);
    expect(start).toBeGreaterThan(400);
    for (const view of ["source", "rendered", "both", "rendered", "both", "source", "diff", "source", "rendered"] as const) {
      await choose(page, view);
      if (view === "diff") continue;
      const pane = view === "both" ? ".preview-pane-rendered" : "#preview";
      await expect.poll(async () => Math.abs(await below(page, text, pane) - 20), { message: view }).toBeLessThan(40);
      if (view === "both") expect(Math.abs(await below(page, text, ".preview-pane-source") - 20)).toBeLessThan(60);
    }
    expect(Math.abs(await shellTop(page) - start)).toBeLessThan(40);
  });

  test("a place reached in Both is kept when one view replaces it, and an unscrolled round trip is exact", async ({ page, request }) => {
    await open(page, request);
    await scrollShell(page, 1234);
    await choose(page, "source");
    await choose(page, "rendered");
    expect(await shellTop(page)).toBe(1234);
    await choose(page, "both");
    await page.locator(".preview-pane-source").hover();
    // A little at a time, as a reader does.
    for (let step = 0; step < 40 && await below(page, "Section 8", ".preview-pane-source") > 5; step++) {
      await page.mouse.wheel(0, Math.min(200, await below(page, "Section 8", ".preview-pane-source")));
      await page.waitForTimeout(50);
    }
    await choose(page, "rendered");
    await expect.poll(async () => Math.abs(await below(page, "Section 8"))).toBeLessThan(40);
  });

  test("a live update keeps the pane last read when Both becomes too short", async ({ page, request }) => {
    await open(page, request);
    await chooseLayout(page, "split-v");
    await page.locator("#link-scroll-toggle").click();
    await expect(page.locator("#link-scroll-toggle")).toHaveAttribute("aria-pressed", "false");
    const source = page.locator(".preview-pane-source"), rendered = page.locator(".preview-pane-rendered");
    await source.hover();
    await page.mouse.wheel(0, 700);
    await expect.poll(() => source.evaluate(node => node.scrollTop)).toBeGreaterThan(600);
    await fs.writeFile(workspacePath("long.md"), `${LONG}\n\nNew ending.\n`);
    await expect(source).toContainText("New ending.");
    await expect.poll(() => source.evaluate(node => node.scrollTop)).toBeGreaterThan(600);
    expect(await rendered.evaluate(node => node.scrollTop)).toBe(0);
    await page.setViewportSize({ width: 1440, height: 400 });
    await expect(page.locator("#preview")).toHaveAttribute("data-one-pane", "source");
    await expect(source).toBeVisible();
  });

  for (const layout of ["split-h", "split-v"] as const) {
    test(`find shows its match in the pane that holds it: ${layout}`, async ({ page, request }) => {
      await open(page, request);
      await chooseLayout(page, layout);
      await expect(page.locator(".preview-pane-source .uatu-cl").first()).toBeVisible();
      await page.locator("#preview").click();
      await page.keyboard.press("ControlOrMeta+f");
      await page.locator("#find-query").fill("tail7x4");
      await expect(page.locator("#find-status")).toHaveText("1 of 2");
      const seen = () => page.evaluate(() => {
        const range = [...(CSS as unknown as { highlights: Map<string, Set<Range>> }).highlights.entries()]
          .find(([name]) => name.includes("current"))![1].values().next().value!;
        const match = range.getBoundingClientRect();
        const pane = range.startContainer.parentElement!.closest<HTMLElement>(".preview-pane")!;
        const box = pane.getBoundingClientRect();
        const bar = document.querySelector(".find-bar-inner")!.getBoundingClientRect();
        const covered = match.top < bar.bottom && match.right > bar.left && match.left < bar.right;
        return {
          side: pane.dataset.splitSide,
          shown: !covered && match.top >= box.top && match.bottom <= box.bottom && match.left >= box.left && match.right <= box.right,
        };
      });
      const both = async (side: string) => {
        await expect.poll(seen).toEqual({ side, shown: true });
        // And stays there: the other pane follows it, not the other way round.
        await page.waitForTimeout(300);
        expect(await seen()).toEqual({ side, shown: true });
        await expect.poll(async () => Math.abs(await below(page, "Paragraph 4 of section 7", side === "source" ? ".preview-pane-rendered" : ".preview-pane-source"))).toBeLessThan(700);
      };
      await both("source");
      await page.keyboard.press("Enter");
      await both("rendered");
      await page.keyboard.press("Shift+Enter");
      await both("source");
    });
  }

  test("Tab through the header and the find bar moves nothing in the document", async ({ page, request }) => {
    await open(page, request, { git: true, dirty: { "long.md": CHANGED } });
    await choose(page, "diff");
    await page.setViewportSize({ width: 1440, height: 420 });
    for (const view of ["source", "diff"] as const) {
      await choose(page, view);
      await scrollShell(page, 120);
      const place = await shellTop(page);
      expect(place).toBeGreaterThan(0);
      await page.locator(`#view-${view}`).focus();
      const visited: string[] = [];
      for (let step = 0; step < 8; step++) {
        await page.keyboard.press("Tab");
        const id = await page.evaluate(() => document.activeElement!.closest(".preview-header") ? document.activeElement!.id || "option" : "");
        if (!id) break;
        visited.push(id);
        expect(await shellTop(page), `${view}: ${id}`).toBe(place);
      }
      expect(visited).toContain("wrap-toggle");
    }
    // The bar's strip above the document is scrolled past: the text stays put.
    const text = () => page.locator("#preview").evaluate(preview => preview.getBoundingClientRect().top);
    const before = await text();
    await page.locator("#wrap-toggle").focus();
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#find-query")).toBeFocused();
    expect(Math.abs(await text() - before)).toBeLessThanOrEqual(1);
    const place = await shellTop(page);
    for (let step = 0; step < 4; step++) {
      await page.keyboard.press("Tab");
      expect(await shellTop(page)).toBe(place);
    }
  });

  test("a new page in the same tab opens the document where it was left, but not past a fragment or in another file", async ({ page, request }) => {
    const adoc = `= Long\n\n${Array.from({ length: 12 }, (_, part) => `== Part ${part}\n\n${"Words of this part. ".repeat(120)}\n`).join("\n")}`;
    await open(page, request, { extras: { "long.md": LONG, "long.adoc": adoc } });
    const text = "Paragraph 3 of section 5";
    const put = async (pane = "#preview") => {
      await expect(page.locator("#preview")).toContainText(text);
      await expect.poll(async () => Math.abs(await below(page, text, pane) - 20)).toBeLessThan(40);
    };
    await scrollShell(page, await shellTop(page) + await below(page, text) - 20);
    await page.evaluate(() => new Promise(done => setTimeout(done, 600)));
    // As by the switcher or the Hub: another page, then this one at another width.
    const away = async (then: string) => {
      await page.goto("about:blank");
      await page.goto(then);
      await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
    };
    await page.setViewportSize({ width: 1100, height: 700 });
    await away("/long.md");
    await put();
    // Left in one view, read in another the next time.
    await choose(page, "source");
    await put();
    await page.reload();
    await put();
    // Lines written above it meanwhile.
    await page.goto("about:blank");
    await fs.writeFile(workspacePath("long.md"), LONG.replace("## Section 0", "Added.\n\nAdded too.\n\n## Section 0"));
    await page.goto("/long.md");
    await expect(page.locator("#preview")).toContainText("Added too.");
    await put();
    // No path and no text are stored.
    const stored = await page.evaluate(() => Object.entries(sessionStorage).filter(([key]) => key.includes("reading-place")).map(([, value]) => value).join());
    expect(stored).not.toBe("");
    expect(stored).not.toMatch(/long|Paragraph/);

    // The choice of view is saved a moment later.
    const rest = () => page.evaluate(() => new Promise(done => setTimeout(done, 600)));
    await choose(page, "rendered");
    await rest();
    // Markdown headings have no ids to address; AsciiDoc's have.
    await away("/long.adoc");
    await expect(page.locator("#preview h2").first()).toBeVisible();
    await rest();
    expect(await shellTop(page)).toBe(0);
    await scrollShell(page, 300);
    expect(await shellTop(page)).toBe(300);
    await rest();
    await away("/long.adoc#_part_5");
    await expect.poll(async () => Math.abs(await below(page, "Part 5"))).toBeLessThan(80);
  });

  test("a new page in the same tab shows the view that was left, and the choice for other files stands", async ({ page, request }) => {
    // The needle is far from the change, so its diff does not show it.
    const other = `# Other\n\nThe needle is here.\n\n${"Text.\n\n".repeat(40)}`;
    await open(page, request, { git: true, extras: { "other.md": other, "third.md": "# Third\n" }, dirty: { "long.md": CHANGED, "other.md": `${other}\nMore.\n`, "third.md": "# Third\n\nMore.\n" } });
    await choose(page, "diff");
    await page.keyboard.press("ControlOrMeta+Shift+f");
    await page.locator("#search-query").fill("needle");
    await page.locator(".search-hit").first().click();
    await expect(page.locator("#preview-path")).toHaveText("other.md");
    await expect(page.locator("#view-source")).toHaveAttribute("aria-checked", "true");
    // The choice of Diff is saved a moment later.
    await page.evaluate(() => new Promise(done => setTimeout(done, 600)));

    await page.goto("about:blank");
    await page.goto("/other.md");
    await expect(page.locator("#preview > pre.uatu-source-pre")).toBeVisible();
    await expect(page.locator("#view-source")).toHaveAttribute("aria-checked", "true");
    await openTreeFile(page, "third.md");
    await expect(page.locator("#preview-path")).toHaveText("third.md");
    await expect(page.locator("#view-diff")).toHaveAttribute("aria-checked", "true");
    // Another tab has not left it in any view.
    const tab = await page.context().newPage();
    await tab.goto("/other.md");
    await expect(tab.locator("#view-diff")).toHaveAttribute("aria-checked", "true");
  });

  test("a search result shown in Source from Diff leaves Both for the next document", async ({ page, request }) => {
    const other = `# Other\n\n## Part\n\nThe needle is here.\n\n${"Text.\n\n".repeat(40)}`;
    await open(page, request, { git: true, extras: { "other.md": other, "third.md": "# Third\n", "fourth.md": "# Fourth\n" }, dirty: { "long.md": CHANGED, "other.md": `${other}\nMore.\n` } });
    await choose(page, "both");
    await choose(page, "diff");
    await page.keyboard.press("ControlOrMeta+Shift+f");
    await page.locator("#search-query").fill("needle");
    await page.locator(".search-hit").first().click();
    await expect(page.locator("#preview-path")).toHaveText("other.md");
    await expect(page.locator("#preview > pre.uatu-source-pre")).toBeVisible();
    await expect(page.locator("#view-source")).toHaveAttribute("aria-checked", "true");
    // The page reloaded shows it the same way.
    await page.reload();
    await expect(page.locator("#preview > pre.uatu-source-pre")).toBeVisible();
    await expect(page.locator("#view-source")).toHaveAttribute("aria-checked", "true");
    await openTreeFile(page, "third.md");
    await expect(page.locator("#view-both")).toHaveAttribute("aria-checked", "true");
    await expect(page.locator("#preview.is-split")).toBeVisible();

    // A view the reader chooses for that file is their choice again.
    await page.keyboard.press("ControlOrMeta+Shift+f");
    await page.locator("#search-query").fill("needle");
    await page.locator(".search-hit").first().click();
    await expect(page.locator("#preview-path")).toHaveText("other.md");
    await expect(page.locator("#view-source")).toHaveAttribute("aria-checked", "true");
    await choose(page, "rendered");
    await openTreeFile(page, "fourth.md");
    await expect(page.locator("#preview-path")).toHaveText("fourth.md");
    await expect(page.locator("#view-rendered")).toHaveAttribute("aria-checked", "true");
    await page.reload();
    await expect(page.locator("#view-rendered")).toHaveAttribute("aria-checked", "true");
  });

  test("choosing Source when search already shows it keeps Source for the next document", async ({ page, request }) => {
    await open(page, request, { git: true, extras: { "other.md": "# Other\n\nneedle\n", "third.md": "# Third\n" },
      dirty: { "long.md": CHANGED, "other.md": "# Other\n\nneedle again\n" } });
    await choose(page, "both");
    await choose(page, "diff");
    await page.keyboard.press("ControlOrMeta+Shift+f");
    await page.locator("#search-query").fill("needle");
    await page.locator(".search-hit").first().click();
    await expect(page.locator("#preview-path")).toHaveText("other.md");
    await expect(page.locator("#view-source")).toHaveAttribute("aria-checked", "true");
    await choose(page, "source");
    await openTreeFile(page, "third.md");
    await expect(page.locator("#preview > pre.uatu-source-pre")).toContainText("# Third");
  });

  test("the arrow keys change the view without losing the place", async ({ page, request }) => {
    await open(page, request);
    const text = "Paragraph 3 of section 2";
    await scrollShell(page, await shellTop(page) + await below(page, text) - 20);
    await page.locator("#view-rendered").focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.locator("#preview.is-split")).toBeVisible();
    await page.keyboard.press("ArrowRight");
    await expect(page.locator("#preview > pre.uatu-source-pre")).toBeVisible();
    await expect.poll(async () => Math.abs(await below(page, text) - 20)).toBeLessThan(60);
  });

  test("the preview is busy only while something is on its way", async ({ page, request }) => {
    await open(page, request, { git: true, dirty: { "long.md": CHANGED } });
    const preview = page.locator("#preview");
    await expect(preview).not.toHaveAttribute("aria-busy");
    for (const view of ["both", "source", "diff", "rendered"] as const) {
      await choose(page, view);
      await expect(preview).not.toHaveAttribute("aria-busy");
    }
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/document?**", async route => { await held; await route.continue(); });
    await page.goto("/README.md", { waitUntil: "commit" });
    await expect(preview).toHaveAttribute("aria-busy", "true");
    release();
    await expect(page.locator("#preview-path")).toHaveText("README.md");
    await expect(preview).not.toHaveAttribute("aria-busy");
  });
});

test.describe("touch", () => {
  test.use({ hasTouch: true });

  test("the paragraph being read stays at the top on a phone", async ({ page, request }) => {
    await onDisplay(page, PHONE);
    await open(page, request);
    if (await page.locator("#touch-tab-preview").isVisible()) await page.locator("#touch-tab-preview").tap();
    const text = "Paragraph 2 of section 5";
    await page.locator("#preview p", { hasText: text }).evaluate(node => node.scrollIntoView({ block: "start", behavior: "instant" }));
    const at = await below(page, text);
    for (const view of ["source", "rendered", "both", "source", "rendered"] as const) {
      await choose(page, view);
      await expect.poll(async () => Math.abs(await below(page, text, view === "both" ? ".preview-pane-rendered" : "#preview") - at), { message: view }).toBeLessThan(90);
    }
  });
});
