// What is at the top of the Preview stays there while the Preview itself
// changes size: Chat, the sidebar, the terminal, the outline, the window, the
// text size and a split come and go, and only the reader's scroll moves it.

import type { APIRequestContext, Page } from "@playwright/test";

import { expect, test as base } from "./fixtures";
import { DUO, onDisplay } from "./foldable-helpers";
import { checkerboardPng } from "./media-viewer-helpers";
import { withEngineBrowsers } from "./page-diagnostics";
import { afterAnimationFrames } from "./sync-helpers";
import { treeRow } from "./tree-helpers";
import { chooseView, toggleWrap } from "./view-helpers";

const test = withEngineBrowsers(base);
const ENGINES = ["chromium", "webkit"] as const;
const SECTIONS = 14;
const prose = (section: number, line: number) => `Paragraph ${line} of section ${section} is long enough that every width of the Preview breaks it over another number of lines, so nothing above the reader keeps its height when a panel opens, closes or is dragged; what they read has to be put back each time.`;
const DOCUMENT = [
  "# Anchored",
  "",
  ...Array.from({ length: SECTIONS }, (_, section) => [
    `## Section ${section}`,
    "",
    ...section % 4 === 1 ? ["```mermaid", "flowchart LR", ...Array.from({ length: 6 }, (_, step) => `  s${section}n${step}[Step ${step} of ${section}] --> s${section}n${step + 1}[Step ${step + 1} of ${section}]`), "```", ""] : [],
    ...section % 4 === 2 ? ["| Name | What it does |", "| --- | --- |", `| gateway | ${prose(section, 90)} |`, ""] : [],
    ...Array.from({ length: 5 }, (_, line) => `${prose(section, line)}\n`),
    `- ${prose(section, 91)}`,
    "",
  ]).flat(),
].join("\n");
const CODE = Array.from({ length: 400 }, (_, line) => `export const value${line} = ${line}; // ${line % 3 === 0 ? "a comment that goes on for much longer than a narrow Preview is wide, and so is broken where lines wrap" : "short"}`).join("\n");

/** What a pixel of difference is allowed for: the line heights' fractions. */
const NEAR = 3;

async function open(page: Page, request: APIRequestContext, file = "anchored.md", seed: Record<string, unknown> = {}): Promise<void> {
  await request.post("/__e2e/reset", { data: { extras: { "anchored.md": DOCUMENT, "code.ts": CODE }, ...seed } });
  const { token } = await request.get("/__e2e/terminal-token").then(response => response.json()) as { token: string };
  await page.goto(`/${file}?t=${encodeURIComponent(token)}`);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await expect(page.locator("#preview-path")).toHaveText(file);
}

/** How far below the pinned header a heading is, in the one Preview or in a pane of Both. */
const below = (page: Page, text: string, within = "#preview") => page.evaluate(([wanted, selector]) => {
  const root = document.querySelector<HTMLElement>(selector!)!;
  const node = [...root.querySelectorAll<HTMLElement>("h2, .uatu-cl")].find(element => element.textContent!.trim() === wanted)!;
  return node.getBoundingClientRect().top - Math.max(document.querySelector(".preview-header")!.getBoundingClientRect().bottom, root.getBoundingClientRect().top);
}, [text, within]);

/** The reader scrolls until the heading is `to` px under the header, with a wheel. */
async function wheelTo(page: Page, text: string, to: number, within = "#preview"): Promise<void> {
  const box = (await page.locator(within === "#preview" ? ".preview-shell" : within).boundingBox())!;
  await page.mouse.move(box.x + 60, box.y + box.height / 2);
  await expect(async () => {
    const by = await below(page, text, within) - to;
    if (Math.abs(by) > 1) await page.mouse.wheel(0, by);
    await afterAnimationFrames(page, 3);
    expect(Math.abs(await below(page, text, within) - to)).toBeLessThanOrEqual(1);
    // Longer than the scroll takes to be over: a wheel still under way in WebKit
    // passes the place and goes on.
    await page.waitForTimeout(200);
    expect(Math.abs(await below(page, text, within) - to)).toBeLessThanOrEqual(1);
  }).toPass();
}

/** The line of text now `depth` px under the header is followed, by a character of it. */
async function followLine(page: Page, depth: number, within = "#preview"): Promise<void> {
  await page.evaluate(([down, selector]) => {
    const root = document.querySelector<HTMLElement>(selector as string)!;
    const y = Math.max(document.querySelector(".preview-header")!.getBoundingClientRect().bottom, root.getBoundingClientRect().top) + (down as number);
    const x = root.getBoundingClientRect().left + 90;
    const caret = document.caretPositionFromPoint?.(x, y);
    const at = caret ? { node: caret.offsetNode, offset: caret.offset } : (() => { const range = document.caretRangeFromPoint(x, y)!; return { node: range.startContainer, offset: range.startOffset }; })();
    const range = document.createRange();
    range.setStart(at.node, at.offset);
    range.setEnd(at.node, at.offset + 1);
    (window as unknown as { followed: Range }).followed = range;
  }, [depth, within]);
}
const followed = (page: Page, within = "#preview") => page.evaluate(selector => (window as unknown as { followed: Range }).followed.getBoundingClientRect().top
  - Math.max(document.querySelector(".preview-header")!.getBoundingClientRect().bottom, document.querySelector(selector)!.getBoundingClientRect().top), within);

/** A press where the control is. Playwright's own click brings it into view first, which in WebKit scrolls the document under the pinned header. */
async function press(page: Page, control: string): Promise<void> {
  await expect(page.locator(control)).toBeVisible();
  const box = (await page.locator(control).boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

const width = (page: Page) => page.locator(".preview-shell").evaluate(shell => (shell as HTMLElement).offsetWidth);

/** What a change of layout shows in: the size of the Preview and of what it holds. */
const layout = (page: Page) => page.evaluate(() => JSON.stringify([".preview-shell", ".preview-header", "#preview"].map(selector => {
  const element = document.querySelector<HTMLElement>(selector)!;
  return [element.offsetWidth, element.offsetHeight, element.scrollHeight];
})));

/** Runs a change, waits until the Preview is laid out anew, and until that has come to rest. */
async function change(page: Page, run: () => Promise<unknown>): Promise<void> {
  const before = await layout(page);
  await run();
  await expect.poll(() => layout(page)).not.toBe(before);
  await expect(async () => {
    const now = await layout(page);
    await page.waitForTimeout(150);
    expect(await layout(page)).toBe(now);
  }).toPass();
  await afterAnimationFrames(page, 2);
}

const CHAT = { open: "#chat-expand", close: "#chat-collapse" };

for (const engine of ENGINES) test.describe(`desktop ${engine}`, () => {
  test.use({ page: async ({ launchBrowser, baseURL }, use) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, viewport: { width: 1440, height: 900 } });
    await use(page);
    await browser.close();
  } });

  test("opening Find before Tab's next frame keeps the document in place", async ({ page, request }) => {
    await open(page, request);
    await chooseView(page, "source");
    await expect(page.locator("#preview > pre.uatu-source-pre")).toBeVisible();
    await page.locator("#view-source").evaluate(button => button.focus({ preventScroll: true }));
    await page.locator(".preview-shell").evaluate(shell => { shell.scrollTop = 320; });
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    const textTop = () => page.locator("#preview").evaluate(node => node.getBoundingClientRect().top);
    const before = await textTop();
    expect(before).toBeLessThan(0);
    await page.keyboard.press("Tab");
    await expect(page.locator("#copy-source-action")).toBeFocused();
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.locator("#find-query")).toBeFocused();
    expect(Math.abs(await textTop() - before)).toBeLessThanOrEqual(1);
    await page.clock.runFor(32);
    expect(Math.abs(await textTop() - before)).toBeLessThanOrEqual(1);
  });

  for (const outline of [false, true]) test(`a heading stays where it is through every panel, ${outline ? "with" : "without"} the outline`, async ({ page, request }) => {
    test.setTimeout(90_000);
    await open(page, request);
    if (outline) {
      await page.locator("#outline-toggle").click();
      await page.locator(".uatu-outline-link", { hasText: "Section 7" }).click();
      await expect.poll(() => below(page, "Section 7")).toBeLessThan(80);
      await page.waitForTimeout(300);
    } else await wheelTo(page, "Section 7", 30);
    const start = await below(page, "Section 7");
    const stays = async (what: string) => expect(Math.abs(await below(page, "Section 7") - start), `${what}: ${await below(page, "Section 7")} from ${start}`).toBeLessThanOrEqual(NEAR);

    const wide = await width(page);
    for (let cycle = 1; cycle <= 6; cycle++) {
      await change(page, () => press(page, CHAT.open));
      expect(await width(page)).toBeLessThan(wide - 200);
      await stays(`Chat open, ${cycle}`);
      // The outline that was docked made way, and did not cover the document.
      if (outline) await expect(page.locator(".uatu-outline")).toBeHidden();
      await change(page, () => press(page, CHAT.close));
      expect(await width(page)).toBe(wide);
      await stays(`Chat closed, ${cycle}`);
      if (outline) await expect(page.locator(".uatu-outline")).toHaveAttribute("data-presentation", "rail");
    }
    await change(page, () => press(page, "#outline-toggle"));
    await stays("the outline toggled");
    await change(page, () => press(page, "#outline-toggle"));
    await stays("the outline toggled back");

    await change(page, () => press(page, "#sidebar-collapse"));
    expect(await width(page)).toBeGreaterThan(wide);
    await stays("the sidebar collapsed");
    await change(page, () => press(page, "#sidebar-expand"));
    await stays("the sidebar back");

    await change(page, () => press(page, "#terminal-toggle"));
    await expect(page.locator("#terminal-panel")).toBeVisible();
    await stays("the terminal below");
    await change(page, () => press(page, "#terminal-dock-toggle"));
    await expect(page.locator("#terminal-panel")).toHaveAttribute("data-dock", "right");
    await stays("the terminal at the right");
    await change(page, () => press(page, "#terminal-dock-toggle"));
    await change(page, () => press(page, "#terminal-minimize"));
    await stays("the terminal minimized");

    for (const size of [{ width: 1000, height: 700 }, { width: 760, height: 600 }, { width: 1440, height: 900 }]) {
      await change(page, () => page.setViewportSize(size));
      await stays(`a window ${size.width} by ${size.height}`);
    }
    // What the browser's own text size does to the page.
    for (const size of ["200%", "130%", ""]) {
      await change(page, () => page.evaluate(value => { document.documentElement.style.fontSize = value; document.getElementById("preview")!.style.fontSize = value && `calc(16px * ${parseFloat(value) / 100})`; }, size));
      await stays(`text at ${size || "100%"}`);
    }
  });

  test("in the middle of a paragraph the line being read stays, on every frame of a drag", async ({ page, request }) => {
    await open(page, request);
    await wheelTo(page, "Section 7", -180);
    await followLine(page, 14);
    const start = await followed(page);
    await change(page, () => press(page, CHAT.open));
    // Another width breaks the line elsewhere: it is the one its first word is on that stays.
    expect(Math.abs(await followed(page) - start)).toBeLessThanOrEqual(30);
    await change(page, () => press(page, CHAT.close));
    expect(Math.abs(await followed(page) - start)).toBeLessThanOrEqual(NEAR);

    await change(page, () => press(page, CHAT.open));
    await wheelTo(page, "Section 7", 30);
    await page.evaluate(() => {
      const heading = [...document.querySelectorAll("#preview h2")].find(node => node.textContent === "Section 7")!;
      const at = () => heading.getBoundingClientRect().top - document.querySelector(".preview-header")!.getBoundingClientRect().bottom;
      const seen = (window as unknown as { seen: number[] }).seen = [at()];
      // Asked last before each frame is painted: what the reader sees, not what the frame starts from.
      new ResizeObserver(() => seen.push(at())).observe(document.querySelector("#preview")!);
    });
    const divider = (await page.locator("#chat-resizer").boundingBox())!;
    await page.mouse.move(divider.x + 2, 400);
    await page.mouse.down();
    for (let step = 0; step <= 60; step++) await page.mouse.move(divider.x + 2 + 180 * Math.sin(step / 5), 400);
    await page.mouse.up();
    await page.waitForTimeout(200);
    const seen = await page.evaluate(() => (window as unknown as { seen: number[] }).seen);
    expect(seen.length).toBeGreaterThan(5);
    expect(Math.max(...seen.map(at => Math.abs(at - seen[0]!)))).toBeLessThanOrEqual(NEAR);
  });

  test("the reader's scroll wins, at the top it stays the top, and a document grown too short gives the place back", async ({ page, request }) => {
    await open(page, request);
    const shell = page.locator(".preview-shell");
    for (let cycle = 0; cycle < 2; cycle++) {
      await change(page, () => press(page, CHAT.open));
      await change(page, () => press(page, CHAT.close));
      expect(await shell.evaluate(element => element.scrollTop)).toBe(0);
    }
    // A wheel while the divider moves: the text goes with the wheel, give or
    // take the lines between the top and the heading, and stays where it left it.
    await change(page, () => press(page, CHAT.open));
    await wheelTo(page, "Section 7", 300);
    const divider = (await page.locator("#chat-resizer").boundingBox())!;
    await page.locator("#chat-resizer").focus();
    const pane = (await shell.boundingBox())!;
    await page.mouse.move(pane.x + 60, pane.y + 400);
    for (let step = 0; step < 8; step++) {
      await page.keyboard.press(step % 2 ? "ArrowRight" : "ArrowLeft");
      await page.mouse.wheel(0, 25);
      await afterAnimationFrames(page, 2);
    }
    await page.waitForTimeout(300);
    expect(Math.abs(await below(page, "Section 7") - 100)).toBeLessThanOrEqual(75);
    expect(Math.abs((await page.locator("#chat-resizer").boundingBox())!.x - divider.x)).toBeLessThanOrEqual(1);
    const left = await below(page, "Section 7");
    await change(page, () => press(page, CHAT.close));
    expect(Math.abs(await below(page, "Section 7") - left)).toBeLessThanOrEqual(NEAR);

    // Near the end a taller window has nothing more to scroll to.
    await page.setViewportSize({ width: 1440, height: 500 });
    await wheelTo(page, `Section ${SECTIONS - 1}`, 40);
    await change(page, () => page.setViewportSize({ width: 1440, height: 1300 }));
    expect(await below(page, `Section ${SECTIONS - 1}`)).toBeGreaterThan(100);
    await change(page, () => page.setViewportSize({ width: 1440, height: 500 }));
    expect(Math.abs(await below(page, `Section ${SECTIONS - 1}`) - 40)).toBeLessThanOrEqual(NEAR);
  });

  test("what is laid out late moves nothing: an image above, and a jump that a panel interrupts", async ({ page, request }) => {
    const image = checkerboardPng(600, 700);
    let release = (): void => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/late.png*", async route => {
      await held;
      await route.fulfill({ contentType: "image/png", body: image });
    });
    await open(page, request, "anchored.md", { extras: { "anchored.md": DOCUMENT.replace("## Section 0", "![late](late.png)\n\n## Section 0") }, binaryExtras: { "late.png": image.toString("base64") } });
    await wheelTo(page, "Section 3", 60);
    release();
    await expect.poll(() => page.locator("#preview img[alt='late']").evaluate(node => (node as HTMLElement).offsetHeight)).toBeGreaterThan(400);
    await afterAnimationFrames(page, 2);
    expect(Math.abs(await below(page, "Section 3") - 60)).toBeLessThanOrEqual(NEAR);

    await page.locator("#outline-toggle").click();
    await page.locator(".uatu-outline-link", { hasText: "Section 11" }).click();
    await page.locator(CHAT.open).click();
    await page.waitForTimeout(1200);
    const landed = await below(page, "Section 11");
    expect(landed).toBeGreaterThanOrEqual(0);
    expect(landed).toBeLessThan(80);
  });

  test("Source, Diff and both panes of Both keep their line", async ({ page, request }) => {
    test.setTimeout(90_000);
    await open(page, request, "code.ts", { git: true, dirty: { "code.ts": CODE.replaceAll("value1", "count1") } });
    await chooseView(page, "source");
    const line = (page: Page) => page.evaluate(() => {
      const root = document.querySelector("#preview diffs-container")?.shadowRoot ?? document.querySelector("#preview")!;
      const row = [...root.querySelectorAll<HTMLElement>(".uatu-cl, [data-line]:not([data-line-type=change-deletion])")].find(element => element.textContent!.includes("value150 ") || element.textContent!.includes("count150 "))!;
      return row.getBoundingClientRect().top - document.querySelector(".preview-header")!.getBoundingClientRect().bottom;
    });
    for (const view of ["source", "diff"] as const) {
      await page.locator(`#view-${view}`).click();
      await expect(page.locator(view === "source" ? "#preview .uatu-source-pre" : "#preview diffs-container")).toBeVisible();
      await page.waitForTimeout(500);
      if (view === "source" && await page.locator("#wrap-toggle").getAttribute("aria-pressed") !== "true") await toggleWrap(page);
      await page.locator(".preview-shell").hover({ position: { x: 60, y: 400 } });
      await expect(async () => {
        await page.mouse.wheel(0, await line(page) - 12);
        await afterAnimationFrames(page, 3);
        expect(Math.abs(await line(page) - 12)).toBeLessThanOrEqual(2);
      }).toPass();
      await page.waitForTimeout(200);
      const start = await line(page);
      for (let cycle = 1; cycle <= 5; cycle++) {
        await change(page, () => press(page, CHAT.open));
        expect(Math.abs(await line(page) - start), `${view}, open ${cycle}`).toBeLessThanOrEqual(NEAR);
        await change(page, () => press(page, CHAT.close));
        expect(Math.abs(await line(page) - start), `${view}, closed ${cycle}`).toBeLessThanOrEqual(NEAR);
      }
    }

    await page.goto("/anchored.md");
    await chooseView(page, "both");
    const panes = { source: ".preview-pane-source", rendered: ".preview-pane-rendered" };
    await expect(page.locator(panes.rendered)).toBeVisible();
    await page.setViewportSize({ width: 1600, height: 1000 });
    await wheelTo(page, "Section 6", 20, panes.rendered);
    const start = { source: await below(page, "## Section 6", panes.source), rendered: await below(page, "Section 6", panes.rendered) };
    for (let cycle = 1; cycle <= 5; cycle++) {
      for (const [what, control] of [["open", CHAT.open], ["closed", CHAT.close]] as const) {
        await change(page, () => press(page, control));
        expect(Math.abs(await below(page, "Section 6", panes.rendered) - start.rendered), `Rendered, ${what} ${cycle}`).toBeLessThanOrEqual(NEAR);
        expect(Math.abs(await below(page, "## Section 6", panes.source) - start.source), `Source, ${what} ${cycle}`).toBeLessThanOrEqual(NEAR);
      }
    }
  });
});

for (const engine of ENGINES) test.describe(`touch ${engine}`, () => {
  test.use({ page: async ({ launchBrowser, baseURL }, use) => {
    const browser = await launchBrowser(engine);
    const page = await browser.newPage({ baseURL, hasTouch: true, isMobile: true });
    await use(page);
    await browser.close();
  } });

  const scrollTo = async (page: Page, text: string, to: number) => {
    await expect(async () => {
      const by = await below(page, text) - to;
      await page.evaluate(distance => {
        const shell = document.querySelector(".preview-shell")!;
        const own = (element: Element) => getComputedStyle(element).overflowY !== "visible";
        const scroller = own(shell) ? shell : own(document.documentElement) && own(document.body) ? document.body : document.scrollingElement!;
        scroller.scrollTop += distance;
      }, by);
      await afterAnimationFrames(page, 3);
      expect(Math.abs(await below(page, text) - to)).toBeLessThanOrEqual(1);
    }).toPass();
    await page.waitForTimeout(200);
  };

  test("the text size, the split, the other tabs and the display's shape leave the heading in place", async ({ page, request }) => {
    test.setTimeout(90_000);
    await onDisplay(page, DUO.unfoldedLandscape);
    await open(page, request);
    await page.locator("#touch-tab-files").click();
    await treeRow(page, "anchored.md").click();
    await page.locator("#touch-tab-preview").click();
    await scrollTo(page, "Section 7", 24);
    const stays = async (what: string) => expect(Math.abs(await below(page, "Section 7") - 24), what).toBeLessThanOrEqual(NEAR);
    await press(page, "#preview-text-size");
    for (let step = 0; step < 4; step++) {
      await change(page, () => press(page, "#preview-text-increase"));
      await stays(`larger text, ${step}`);
    }
    await change(page, () => press(page, "#preview-text-reset"));
    await stays("text at 100%");
    for (let cycle = 1; cycle <= 5; cycle++) {
      await change(page, () => press(page, "#touch-tab-chat"));
      await stays(`beside Chat, ${cycle}`);
      await change(page, () => press(page, "#touch-tab-preview"));
      await stays(`alone, ${cycle}`);
    }
    await page.locator("#touch-tab-chat").click();
    await page.locator("#split-toggle").click();
    await expect(page.locator(".preview-shell")).toBeHidden();
    await change(page, () => press(page, "#touch-tab-preview"));
    await stays("back from Chat alone");
    for (const display of [DUO.unfoldedPortrait, DUO.folded, DUO.foldedLandscape, DUO.unfoldedLandscape]) {
      await change(page, () => page.setViewportSize(display.viewport));
      await stays(`${display.viewport.width} by ${display.viewport.height}`);
    }
  });

  test("a match in view stays in view when the split takes half the height", async ({ page, request }) => {
    await page.setViewportSize({ width: 820, height: 1180 });
    await open(page, request, "anchored.md", { extras: { "anchored.md": DOCUMENT.replace("Paragraph 3 of section 7", "Paragraph 3 of section 7 zebra") } });
    await page.locator("#touch-tab-chat").click();
    if (await page.locator("#split-toggle").getAttribute("aria-pressed") === "true") await page.locator("#split-toggle").click();
    await page.locator("#touch-tab-files").click();
    await page.keyboard.press("ControlOrMeta+Shift+f");
    await page.locator("#search-query").fill("zebra");
    await page.locator("#search-results button", { hasText: "zebra" }).first().click();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
    const match = () => page.evaluate(() => {
      const text = [...document.querySelectorAll("#preview p")].find(node => node.textContent!.includes("zebra"))!;
      const range = document.createRange();
      const at = text.firstChild!.textContent!.indexOf("zebra");
      range.setStart(text.firstChild!, at);
      range.setEnd(text.firstChild!, at + 5);
      const { top, bottom } = range.getBoundingClientRect();
      const shell = document.querySelector(".preview-shell")!;
      const pane = getComputedStyle(shell).overflowY === "visible" ? innerHeight - document.querySelector<HTMLElement>("#touch-tab-bar")!.offsetHeight : shell.getBoundingClientRect().bottom;
      return { top: Math.round(top), room: Math.round(pane - bottom), header: Math.round(document.querySelector(".preview-header")!.getBoundingClientRect().bottom) };
    });
    // The reader moves it to the lower half of the page, where the split has no room for it.
    await page.waitForTimeout(500);
    await page.evaluate(() => { const scroller = getComputedStyle(document.documentElement).overflowY !== "visible" && getComputedStyle(document.body).overflowY !== "visible" ? document.body : document.scrollingElement!; scroller.scrollTop -= 420; });
    await page.waitForTimeout(300);
    const before = await match();
    expect(before.top).toBeGreaterThan(650);
    expect(before.room).toBeGreaterThan(0);
    await change(page, () => press(page, "#split-toggle"));
    await expect(page.locator("html")).toHaveAttribute("data-split", "stacked");
    const split = await match();
    expect(split.room).toBeGreaterThanOrEqual(0);
    // No further than it takes.
    expect(split.room).toBeLessThan(40);
    expect(split.top).toBeGreaterThan(split.header);
    await change(page, () => press(page, "#touch-tab-preview"));
    expect(Math.abs((await match()).top - before.top)).toBeLessThanOrEqual(NEAR);
  });
});
