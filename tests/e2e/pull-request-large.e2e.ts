// Files changed on a large pull request: the in-memory fake's generated #650
// (src/github/fake-large.ts: 251 files, about 33,000 changed lines, sent as
// GitHub's patches). Thread links land on the thread, wherever it is: deep
// in a long new file that waits for Load diff, or on a context line of a file
// far down the list, whose diff renders only when it is asked for. A thread
// on a file GitHub sends no diff for lands on that file and lets go of the
// page once it is there (no card will come to wait for). Opening
// Files changed renders only the diffs near the viewport and a bounded few
// more, so the page stays responsive (`@perf`).
// A diff rendering lazily stays true to the page: what changed while it
// rendered shows once it is there, a render the layout overtook leaves the
// page alone, a restored draft's line picker lists the file's lines, a
// restored box never takes focus as it mounts, and Load diff takes focus
// only from its own button. ⌘F finds text in every file's diff, rendered or
// not (one waiting for Load diff too, and the demo's files sent as both
// sides): the count is the same before and after a diff renders (a match
// stays within one line, and a note in place of a diff is not counted), and
// moving to a match in a diff not rendered yet renders it and shows the
// match, sideways too when Wrap is off, and keeps it current while the text
// above it changes; a diff Pierre highlights only after drawing it keeps its
// match highlighted. Back from the file view in a layout changed meanwhile,
// diffs still render only as they near the viewport.

import type { Page } from "@playwright/test";

import { FAKE_LARGE_PULL_REQUEST, LARGE_DEEP_THREAD, LARGE_LONG_FILE, LARGE_NO_DIFF_FILE, LARGE_NO_DIFF_THREAD, LARGE_TAIL_FILE, LARGE_TAIL_THREAD, largePullRequestSeed } from "../../src/github/fake-large";
import { diffFindText } from "../../src/preview/diff-review-model";
import { saveEvidence } from "./evidence";
import { expect, test } from "./fixtures";
import { centreMiss, focusedElement, inlineComposer, openPullRequest, reviewButton, reviewDialog, PORTRAIT, resetGithub, resetTouchGithub, showTab } from "./pull-request-helpers";

const PR = FAKE_LARGE_PULL_REQUEST;
const files = (page: Page) => page.locator("#pr-panel-files");
const card = (page: Page, threadId: string) => files(page).locator(`[data-thread-id="${threadId}"]`);

// The thread's card is on screen, not under the pinned chrome (a hit test
// at its centre lands on it), and has focus.
async function expectThreadShown(page: Page, threadId: string): Promise<void> {
  await expect(card(page, threadId)).toBeInViewport();
  await expect.poll(async () => (await focusedElement(page)).inside(`[data-thread-id="${threadId}"]`)).toBe(true);
  expect(await centreMiss(card(page, threadId).locator(".pr-thread-header"))).toBeNull();
}

// A scroll the page makes (not the reader: no input event) to `y`, read back
// a few frames later: while a reveal still holds its target in place, the
// hold puts it back.
async function programmaticScroll(page: Page, y: number): Promise<number> {
  return page.evaluate(y => new Promise<number>(resolve => {
    const shell = document.querySelector<HTMLElement>(".preview-shell")!;
    const root = shell.scrollHeight > shell.clientHeight + 4 && getComputedStyle(shell).overflowY !== "visible" ? shell : document.scrollingElement as HTMLElement;
    root.scrollTop = y;
    let frames = 4;
    const wait = () => (--frames > 0 ? requestAnimationFrame(wait) : resolve(Math.round(root.scrollTop)));
    requestAnimationFrame(wait);
  }), y);
}

// A thread on the file GitHub sends no diff for: the link lands on the file,
// which says so, and once there the page is the reader's again.
async function expectNoDiffThreadLetsGo(page: Page): Promise<void> {
  const section = files(page).locator(`.pr-file[data-file-path="${LARGE_NO_DIFF_FILE}"]`);
  await expect(section.locator(".pr-file-header")).toBeInViewport();
  await expect(section).toContainText("GitHub sends no diff for this file");
  await expect(card(page, LARGE_NO_DIFF_THREAD.id)).toHaveCount(0);
  // A later scroll the page makes stays where it went.
  await expect.poll(() => programmaticScroll(page, 0), { timeout: 10_000 }).toBe(0);
}

// The first file's diff, held mid-render: the page's first zero-delay timer
// that resolves a promise while the files are rendering and no diff is there
// yet (the grammar warm-up, renderReviewDiff in src/preview/diff-view.ts) waits
// until `release` runs. `release` resolves once that render has gone on to
// its end: the warm-up's second zero-delay timer, queued as the held one
// runs, comes before the one `release` queues after it, and the render
// after that timer waits on nothing more. Set up before the page loads.
async function holdFirstRender(page: Page): Promise<{ held: () => Promise<void>; release: () => Promise<void> }> {
  await page.addInitScript(() => {
    const hold = window as unknown as { __heldRender?: () => void; __releaseRender?: () => Promise<void> };
    const native = window.setTimeout.bind(window);
    window.setTimeout = ((callback: TimerHandler, delay?: number, ...rest: unknown[]) => {
      const rendering = document.querySelector('#pr-panel-files [data-pr-files][aria-busy="true"]') && !document.querySelector("#pr-panel-files diffs-container");
      if (!hold.__heldRender && !hold.__releaseRender && rendering && !delay && typeof callback === "function" && /\[native code\]/.test(Function.prototype.toString.call(callback))) {
        hold.__heldRender = () => callback(...rest);
        hold.__releaseRender = () => new Promise<void>(done => {
          native(() => {
            hold.__heldRender!();
            native(() => native(done, 0), 0);
          }, 0);
        });
        return 0;
      }
      return native(callback, delay, ...rest);
    }) as typeof window.setTimeout;
  });
  return {
    held: () => expect.poll(() => page.evaluate(() => Boolean((window as unknown as { __heldRender?: () => void }).__heldRender))).toBe(true),
    release: () => page.evaluate(() => (window as unknown as { __releaseRender: () => Promise<void> }).__releaseRender()),
  };
}

// The page's uncaught errors and console errors, as they come.
function pageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  return errors;
}

// The demo's pull request with every file sent as both sides (two of them
// with unchanged runs folded away), and find queries over its diffs' lines
// (regular expressions): every non-empty line, and words on changed and
// unchanged lines.
const TWO_SIDED_PR = 642;
const TWO_SIDED_QUERIES = ["[^\\n]+", "the", "export", "pull request", "##"];

// How many matches find counts for `query`, once it has run over the page.
async function findTotal(page: Page, query: string): Promise<number> {
  const input = page.locator("#find-query");
  const status = page.locator("#find-status");
  await input.fill("");
  await expect(status).not.toHaveText(/of/);
  await input.fill(query);
  await expect(status).toHaveText(/of|No/);
  const match = /of (\d+)/.exec((await status.textContent()) ?? "");
  return match ? Number(match[1]) : 0;
}

// The next diff to render, held: from now, the page's first zero-delay timer
// that resolves a promise while the files are rendering (renderSlot's turn
// between two diffs, or a grammar warm-up) waits until `release` runs.
async function holdNextRender(page: Page): Promise<{ held: () => Promise<void>; release: () => Promise<void> }> {
  await page.evaluate(() => {
    const hold = window as unknown as { __heldNext?: () => void };
    const native = window.setTimeout.bind(window);
    window.setTimeout = ((callback: TimerHandler, delay?: number, ...rest: unknown[]) => {
      const rendering = document.querySelector('#pr-panel-files [data-pr-files][aria-busy="true"]');
      if (!hold.__heldNext && rendering && !delay && typeof callback === "function" && /\[native code\]/.test(Function.prototype.toString.call(callback))) {
        hold.__heldNext = () => { native(() => callback(...rest), 0); };
        window.setTimeout = native as typeof window.setTimeout;
        return 0;
      }
      return native(callback, delay, ...rest);
    }) as typeof window.setTimeout;
  });
  return {
    held: () => expect.poll(() => page.evaluate(() => Boolean((window as unknown as { __heldNext?: () => void }).__heldNext))).toBe(true),
    release: () => page.evaluate(() => (window as unknown as { __heldNext: () => void }).__heldNext()),
  };
}

const param = (page: Page, name: string) => new URL(page.url()).searchParams.get(name);

const fileSection = (page: Page, path: string) => files(page).locator(`.pr-file[data-file-path="${path}"]`);
// Text only in the long new file (which waits for Load diff), on line 1500,
// and on the added lines of the file far down the list.
const LONG_FILE_LINE = `long-table.ts", ${LARGE_DEEP_THREAD.line},`;
const TAIL_ADDED = "far-down.test.ts-new";
// How often `text` occurs in a file's diff lines (as find reads them).
function occurrences(path: string, text: string, split: boolean): number {
  const patch = largePullRequestSeed().files.find(file => file.path === path)!.patch!;
  return diffFindText(patch, split).split(text).length - 1;
}

// ⌘F's current match: its text, its file, and whether it is on screen and
// not under the pinned headers or the find bar (a hit test at its centre
// lands on its diff).
async function currentFindMatch(page: Page): Promise<{ text: string; path: string | null; shown: boolean } | null> {
  return page.evaluate(() => {
    const current = (CSS as unknown as { highlights: Map<string, Iterable<Range>> }).highlights.get("uatu-find-current");
    const range = current ? [...current][0] : undefined;
    if (!range) return null;
    const root = range.startContainer.getRootNode();
    const diff = root instanceof ShadowRoot ? root.host : null;
    const rect = range.getBoundingClientRect();
    const x = rect.left + Math.min(rect.width / 2, 8);
    const y = rect.top + rect.height / 2;
    const inside = rect.height > 0 && y > 0 && y < innerHeight && x > 0 && x < innerWidth;
    return {
      text: range.toString(),
      path: diff?.closest<HTMLElement>(".pr-file")?.dataset.filePath ?? null,
      shown: inside && diff !== null && document.elementFromPoint(x, y) === diff,
    };
  });
}

async function openFind(page: Page): Promise<void> {
  await page.keyboard.press("ControlOrMeta+f");
  await expect(page.locator("#find-query")).toBeVisible();
}

async function viewInDiff(page: Page, threadId: string): Promise<void> {
  await page.locator("#pr-tab-conversation").click();
  const button = page.locator(`#pr-panel-conversation [data-view-in-diff="${threadId}"]`);
  await button.scrollIntoViewIfNeeded();
  await button.click();
  await expect.poll(() => param(page, "thread")).toBe(threadId);
}

// One more file in every pull request the page reads, last in tree order
// (`zzz/`): the session's answer with `file` added, as GitHub's patch.
async function addFile(page: Page, path: string, patchLines: string[]): Promise<void> {
  const patch = `--- a/${path}\n+++ b/${path}\n${patchLines.join("\n")}\n`;
  const additions = patchLines.filter(line => line.startsWith("+")).length;
  const deletions = patchLines.filter(line => line.startsWith("-")).length;
  await page.route("**/api/github/pull-request?*", async route => {
    const response = await route.fetch();
    const detail = await response.json() as { files: unknown[] };
    detail.files.push({ path, status: "modified", additions, deletions, patch });
    await route.fulfill({ response, json: detail });
  });
}

// Whether ⌘F's current match shows within its diff's code column, not
// scrolled past either side of it (nor under the column's pinned line
// numbers).
async function currentMatchInColumn(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const current = (CSS as unknown as { highlights: Map<string, Iterable<Range>> }).highlights.get("uatu-find-current");
    const range = current ? [...current][0] : undefined;
    const column = range?.startContainer.parentElement?.closest<HTMLElement>("[data-code]");
    if (!range || !column) return false;
    const box = column.getBoundingClientRect();
    const gutter = column.querySelector<HTMLElement>(":scope > [data-gutter]")?.getBoundingClientRect().width ?? 0;
    const rect = range.getBoundingClientRect();
    return rect.width > 0 && rect.left >= box.left + gutter - 1 && rect.right <= box.left + column.clientWidth + 1;
  });
}

test.describe("desktop", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test.beforeEach(async ({ page, request }) => {
    await resetGithub(page, request, true, { githubLarge: true });
  });

  test("a thread link opens Files changed at a thread deep in a long new file, loading its diff", async ({ page }) => {
    await openPullRequest(page, `pr=${PR}&tab=files&thread=${LARGE_DEEP_THREAD.id}`);
    await expectThreadShown(page, LARGE_DEEP_THREAD.id);
    // The long file waits for Load diff, and the thread loaded it.
    await expect(files(page).locator(`.pr-file[data-file-path="${LARGE_LONG_FILE}"] diffs-container`)).toHaveCount(1);
    await expect(card(page, LARGE_DEEP_THREAD.id)).toContainText("Row 1500 deep in the long table");
  });

  test("View in diff opens a thread on a context line of a file far down the list; reload lands on it again", async ({ page }) => {
    await openPullRequest(page, `pr=${PR}`);
    await viewInDiff(page, LARGE_TAIL_THREAD.id);
    await expectThreadShown(page, LARGE_TAIL_THREAD.id);
    // Only that file and the ones near it rendered, not every file above it.
    expect(await files(page).locator("diffs-container").count()).toBeLessThan(40);

    await page.reload();
    await expect(page.locator("#pr-tab-files")).toHaveAttribute("aria-selected", "true");
    await expectThreadShown(page, LARGE_TAIL_THREAD.id);

    // And from there, View in diff on the deep thread, further up.
    await viewInDiff(page, LARGE_DEEP_THREAD.id);
    await expectThreadShown(page, LARGE_DEEP_THREAD.id);
  });

  test("a thread link to a file GitHub sends no diff for lands on the file and then lets the page scroll", async ({ page }) => {
    await openPullRequest(page, `pr=${PR}&tab=files&thread=${LARGE_NO_DIFF_THREAD.id}`);
    await expectNoDiffThreadLetsGo(page);
  });

  test("a large diff waits for Load diff; Jump to file reaches the last file, and Load diff renders it", async ({ page }) => {
    await openPullRequest(page, `pr=${PR}&tab=files`);
    const long = files(page).locator(`.pr-file[data-file-path="${LARGE_LONG_FILE}"]`);
    await page.locator("#pr-view-jump").click();
    await page.locator("[data-jump-filter]").fill("long-table");
    await page.keyboard.press("Enter");
    await expect(long.locator(".pr-file-header")).toBeInViewport();
    await expect(long.locator("[data-file-toggle]")).toBeFocused();
    const load = long.getByRole("button", { name: `Load diff of ${LARGE_LONG_FILE}` });
    await expect(load).toBeVisible();
    await expect(long.locator("diffs-container")).toHaveCount(0);
    await load.click();
    await expect(long.locator("diffs-container")).toHaveCount(1);
    await expect(long.locator("[data-file-toggle]")).toBeFocused();

    await page.locator("#pr-view-jump").click();
    await page.locator("[data-jump-filter]").fill("far-down");
    await page.keyboard.press("Enter");
    const tail = files(page).locator(`.pr-file[data-file-path="${LARGE_TAIL_FILE}"]`);
    await expect(tail.locator(".pr-file-header")).toBeInViewport();
    await expect(tail.locator("[data-file-toggle]")).toBeFocused();
    // Reached, its diff renders as it comes into view.
    await expect(tail.locator("diffs-container")).toHaveCount(1);
  });

  test("a loaded large diff stays loaded, with its composer, when the layout changes", async ({ page }) => {
    await openPullRequest(page, `pr=${PR}&tab=files`);
    const long = files(page).locator(`.pr-file[data-file-path="${LARGE_LONG_FILE}"]`);
    await page.locator("#pr-view-jump").click();
    await page.locator("[data-jump-filter]").fill("long-table");
    await page.keyboard.press("Enter");
    await long.getByRole("button", { name: `Load diff of ${LARGE_LONG_FILE}` }).click();
    await expect(long.locator("diffs-container")).toHaveCount(1);
    await long.locator("[data-file-comment]").click();
    const composer = long.locator(".pr-composer-box");
    await expect(composer.locator("textarea")).toBeVisible();
    await composer.locator("textarea").fill("Kept across the layout change.");
    await files(page).getByRole("radio", { name: "Split" }).click();
    await expect(files(page).getByRole("radio", { name: "Split" })).toHaveAttribute("aria-checked", "true");
    await expect(long.getByRole("button", { name: `Load diff of ${LARGE_LONG_FILE}` })).toHaveCount(0);
    await long.locator(".pr-file-header").scrollIntoViewIfNeeded();
    await expect(long.locator("diffs-container")).toHaveCount(1);
    await expect(long.locator(".pr-composer-box textarea")).toHaveValue("Kept across the layout change.");
  });

  test("Finish review's Add it to the review takes a draft in a file whose diff is not rendered, leaving no empty composer", async ({ page }) => {
    await openPullRequest(page, `pr=${PR}&tab=files&thread=${LARGE_TAIL_THREAD.id}`);
    await expectThreadShown(page, LARGE_TAIL_THREAD.id);
    const tail = files(page).locator(`.pr-file[data-file-path="${LARGE_TAIL_FILE}"]`);
    await tail.locator('diffs-container [data-line-type="context"][data-column-number]').first().click();
    await inlineComposer(page).locator("textarea").fill("A draft far down the list.");
    // Reloaded: the draft is restored, the page is at the top and the tail diff is not rendered.
    await openPullRequest(page, `pr=${PR}&tab=files`);
    await expect(tail.locator("diffs-container")).toHaveCount(0);
    await reviewButton(page).click();
    const dialog = reviewDialog(page);
    await dialog.locator("[data-unsent-add]").click();
    await expect(dialog.locator(".gh-pending-list")).toContainText("A draft far down the list.");
    await page.keyboard.press("Escape");
    await page.locator("#pr-view-jump").click();
    await page.locator("[data-jump-filter]").fill("far-down");
    await page.keyboard.press("Enter");
    await expect(tail.locator("diffs-container")).toHaveCount(1);
    await expect(tail.locator(".pr-thread.is-pending")).toContainText("A draft far down the list.");
    await expect(inlineComposer(page)).toHaveCount(0);
  });

  test("a large file waiting for Load diff reserves about its card's height while off screen", async ({ page }) => {
    await openPullRequest(page, `pr=${PR}&tab=files`);
    const long = files(page).locator(`.pr-file[data-file-path="${LARGE_LONG_FILE}"]`);
    await expect(long.getByRole("button", { name: `Load diff of ${LARGE_LONG_FILE}` })).toHaveCount(1);
    // Never scrolled near: its section is skipped, at its reserved height.
    const height = await long.evaluate(element => element.getBoundingClientRect().height);
    expect(height).toBeLessThan(400);
  });

  test("opening Files changed renders the diffs near the viewport and a bounded few more, never every file @perf", async ({ page }, testInfo) => {
    await page.goto("/");
    await page.addInitScript(() => {
      const probe = window as unknown as { __longTasks: number[]; __shellAt?: number; __firstDiffAt?: number };
      probe.__longTasks = [];
      new PerformanceObserver(list => { for (const entry of list.getEntries()) probe.__longTasks.push(Math.round(entry.duration)); })
        .observe({ type: "longtask", buffered: true });
      const watch = () => {
        if (probe.__shellAt === undefined && document.querySelector("#pr-panel-files .pr-file")) probe.__shellAt = performance.now();
        const diff = document.querySelector("#pr-panel-files diffs-container");
        if (diff && diff.getBoundingClientRect().height > 0) { probe.__firstDiffAt = performance.now(); return; }
        requestAnimationFrame(watch);
      };
      requestAnimationFrame(watch);
    });
    await page.goto(`/?pr=${PR}&tab=files`);
    await page.waitForFunction(() => (window as unknown as { __firstDiffAt?: number }).__firstDiffAt !== undefined, null, { polling: 250 });
    // The list says when its diffs are done rendering.
    await expect(files(page).locator("[data-pr-files]")).toHaveAttribute("aria-busy", "false", { timeout: 30_000 });
    const sections = await files(page).locator(".pr-file").count();
    const rendered = await files(page).locator("diffs-container").count();
    const measured = await page.evaluate(() => {
      const probe = window as unknown as { __longTasks: number[]; __shellAt: number; __firstDiffAt: number };
      return { shellAt: Math.round(probe.__shellAt), firstDiffAt: Math.round(probe.__firstDiffAt), longTasks: probe.__longTasks };
    });
    await saveEvidence(testInfo, "files-changed-large-load.json", JSON.stringify({ sections, rendered, ...measured, maxLongTask: Math.max(0, ...measured.longTasks) }, null, 2));
    // The pass criterion: a deterministic count of diffs rendered before any
    // scrolling (the ones near the viewport, then the background's bounded
    // rows), against the 250 rendered at once before.
    expect(sections).toBe(251);
    expect(rendered).toBeGreaterThan(0);
    expect(rendered).toBeLessThanOrEqual(20);
    // A loose guard: no single task anywhere near the seconds it took.
    expect(Math.max(0, ...measured.longTasks)).toBeLessThan(1500);
  });

  test("⌘F counts matches in diffs not rendered yet, a Load diff one too, and renders each as find moves to it", async ({ page }) => {
    await openPullRequest(page, `pr=${PR}&tab=files`);
    await expect(files(page).locator("[data-pr-files]")).toHaveAttribute("aria-busy", "false", { timeout: 30_000 });
    const long = fileSection(page, LARGE_LONG_FILE);
    const tail = fileSection(page, LARGE_TAIL_FILE);
    await expect(long.locator("diffs-container")).toHaveCount(0);
    await expect(tail.locator("diffs-container")).toHaveCount(0);
    const split = (await files(page).getByRole("radio", { name: "Split" }).getAttribute("aria-checked")) === "true";
    // The first file's line 30 (on screen, rendered), the long file's line
    // 1500 (waiting for Load diff) and the far file's added lines.
    const first = await files(page).locator(".pr-file").first().getAttribute("data-file-path");
    const firstCount = occurrences(first!, `${first}", 30,`, split);
    const tailCount = occurrences(LARGE_TAIL_FILE, TAIL_ADDED, split);
    expect(firstCount).toBeGreaterThan(0);
    expect(tailCount).toBeGreaterThan(1);
    const total = firstCount + 1 + tailCount;

    await openFind(page);
    await page.locator("#find-regex").click();
    await page.locator("#find-query").fill(`${first!.replace(/[.]/g, "\\.")}", 30,|long-table\\.ts", 1500,|far-down\\.test\\.ts-new`);
    const status = page.locator("#find-status");
    await expect(status).toHaveText(`1 of ${total}`);
    await expect.poll(async () => (await currentFindMatch(page))?.path).toBe(first);
    // Counted, and still not rendered: find renders a diff only to move to it.
    await expect(long.locator("diffs-container")).toHaveCount(0);
    await expect(tail.locator("diffs-container")).toHaveCount(0);

    // Down to the long file's match: its diff loads, the match shows.
    for (let step = 1; step <= firstCount; step += 1) await page.keyboard.press("Enter");
    await expect(status).toHaveText(`${firstCount + 1} of ${total}`);
    await expect(long.locator("diffs-container")).toHaveCount(1);
    await expect.poll(() => currentFindMatch(page), { timeout: 10_000 }).toEqual({ text: LONG_FILE_LINE, path: LARGE_LONG_FILE, shown: true });
    await expect(status).toHaveText(`${firstCount + 1} of ${total}`);

    // On to the far file's first added line: it renders, the match shows.
    await page.keyboard.press("Enter");
    await expect(status).toHaveText(`${firstCount + 2} of ${total}`);
    await expect(tail.locator("diffs-container")).toHaveCount(1);
    await expect.poll(() => currentFindMatch(page), { timeout: 10_000 }).toEqual({ text: TAIL_ADDED, path: LARGE_TAIL_FILE, shown: true });
    // Rendered, the count is what it was.
    await expect(status).toHaveText(`${firstCount + 2} of ${total}`);
    await page.keyboard.press("Enter");
    await expect(status).toHaveText(`${firstCount + 3} of ${total}`);
    await expect.poll(() => currentFindMatch(page)).toEqual({ text: TAIL_ADDED, path: LARGE_TAIL_FILE, shown: true });
  });

  test("typing a ⌘F query over every file's diff keeps each task short @perf", async ({ page }, testInfo) => {
    await openPullRequest(page, `pr=${PR}&tab=files`);
    await expect(files(page).locator("[data-pr-files]")).toHaveAttribute("aria-busy", "false", { timeout: 30_000 });
    await openFind(page);
    await page.evaluate(() => {
      const probe = window as unknown as { __findTasks: number[] };
      probe.__findTasks = [];
      new PerformanceObserver(list => { for (const entry of list.getEntries()) probe.__findTasks.push(Math.round(entry.duration)); })
        .observe({ type: "longtask" });
    });
    // A word on about every fifth line of every file: the count reaches
    // find's cap, the most text and ranges a query costs.
    await page.locator("#find-query").pressSequentially("toLowerCase", { delay: 160 });
    await expect(page.locator("#find-status")).toHaveText("1 of 2000+");
    const tasks = await page.evaluate(() => (window as unknown as { __findTasks: number[] }).__findTasks);
    await saveEvidence(testInfo, "files-changed-large-find.json", JSON.stringify({ longTasks: tasks, maxLongTask: Math.max(0, ...tasks) }, null, 2));
    // A loose guard: each keystroke's run stays well short of a freeze.
    expect(Math.max(0, ...tasks)).toBeLessThan(400);
  });

  test("a pending comment added while a file's diff renders shows in that diff once it is there", async ({ page }) => {
    await openPullRequest(page, `pr=${PR}&tab=files`);
    const first = files(page).locator(".pr-file").first();
    await first.locator('diffs-container [data-line-type="context"][data-column-number]').first().click();
    await inlineComposer(page).locator("textarea").fill("Added while the diff renders.");
    // Reloaded with the first diff held mid-render, its draft restored.
    const render = await holdFirstRender(page);
    const errors = pageErrors(page);
    await page.reload();
    await render.held();
    await expect(first.locator("diffs-container")).toHaveCount(0);
    // Finish review adds the draft to the review meanwhile.
    await reviewButton(page).click();
    const dialog = reviewDialog(page);
    await dialog.locator("[data-unsent-add]").click();
    await expect(dialog.locator(".gh-pending-list")).toContainText("Added while the diff renders.");
    await page.keyboard.press("Escape");
    await expect(first.locator("[data-file-badges]")).toContainText("1");
    await render.release();
    await expect(first.locator("diffs-container")).toHaveCount(1);
    await expect(first.locator(".pr-thread.is-pending")).toContainText("Added while the diff renders.");
    await expect(inlineComposer(page)).toHaveCount(0);
    // The diff drew what was there as it rendered: no card for the composer
    // the review took (which once failed the render, then drew it again).
    expect(errors).toEqual([]);
  });

  test("a restored draft stays in the page when the layout changes while its diff renders", async ({ page }) => {
    await openPullRequest(page, `pr=${PR}&tab=files`);
    const first = files(page).locator(".pr-file").first();
    await first.locator('diffs-container [data-line-type="context"][data-column-number]').first().click();
    await inlineComposer(page).locator("textarea").fill("Kept through Split.");
    // Reloaded with the first diff held mid-render, its draft restored.
    const render = await holdFirstRender(page);
    await page.reload();
    await render.held();
    await expect(first.locator("diffs-container")).toHaveCount(0);
    // Split meanwhile: the files render again, the draft with them.
    await files(page).getByRole("radio", { name: "Split" }).click();
    const box = first.locator(".pr-inline-composer textarea");
    await expect(box).toHaveValue("Kept through Split.");
    // The render begun before Split goes on to its end, and leaves the box where it is.
    await render.release();
    await expect(box).toBeVisible();
    await expect(box).toHaveValue("Kept through Split.");
    await box.click();
    await expect(box).toBeFocused();
  });

  test("Load diff leaves focus where the reader moved it while the diff waited", async ({ page }) => {
    // The first diff held mid-render: a large file's Load diff waits behind it.
    const render = await holdFirstRender(page);
    await page.goto(`/?pr=${PR}&tab=files`);
    await render.held();
    const long = fileSection(page, LARGE_LONG_FILE);
    await page.locator("#pr-view-jump").click();
    await page.locator("[data-jump-filter]").fill("long-table");
    await page.keyboard.press("Enter");
    await long.getByRole("button", { name: `Load diff of ${LARGE_LONG_FILE}` }).click();
    // The reader goes on to find something meanwhile.
    await openFind(page);
    await expect(page.locator("#find-query")).toBeFocused();
    await render.release();
    await expect(long.locator("diffs-container")).toHaveCount(1);
    await expect(files(page).locator("[data-pr-files]")).toHaveAttribute("aria-busy", "false");
    await expect(page.locator("#find-query")).toBeFocused();
  });

  test("a restored draft in a file rendered from GitHub's patch can move to another line", async ({ page }) => {
    await openPullRequest(page, `pr=${PR}&tab=files&thread=${LARGE_TAIL_THREAD.id}`);
    await expectThreadShown(page, LARGE_TAIL_THREAD.id);
    const tail = files(page).locator(`.pr-file[data-file-path="${LARGE_TAIL_FILE}"]`);
    await tail.locator('diffs-container [data-line-type="context"][data-column-number]').first().click();
    await inlineComposer(page).locator("textarea").fill("Belongs on another line.");
    const lines = await inlineComposer(page).locator("[data-composer-line] option").count();
    expect(lines).toBeGreaterThan(1);
    await openPullRequest(page, `pr=${PR}&tab=files`);
    await page.locator("#pr-view-jump").click();
    await page.locator("[data-jump-filter]").fill("far-down");
    await page.keyboard.press("Enter");
    const picker = inlineComposer(page).locator("[data-composer-line]");
    await expect(inlineComposer(page).locator("textarea")).toHaveValue("Belongs on another line.");
    // The picker lists the file's lines, as it did before the reload.
    await expect(picker.locator("option")).toHaveCount(lines);
    const other = await picker.locator("option").nth(lines - 1).getAttribute("value");
    await picker.selectOption(other!);
    await expect(picker).toHaveValue(other!);
    await expect(inlineComposer(page).locator("textarea")).toHaveValue("Belongs on another line.");
  });

  test("a restored reply far down the list doesn't take focus as its diff renders", async ({ page }) => {
    await openPullRequest(page, `pr=${PR}&tab=files&thread=${LARGE_TAIL_THREAD.id}`);
    await expectThreadShown(page, LARGE_TAIL_THREAD.id);
    await card(page, LARGE_TAIL_THREAD.id).locator("[data-thread-reply-open]").click();
    const reply = card(page, LARGE_TAIL_THREAD.id).locator("textarea");
    // Reply… is the reader's: its box takes focus.
    await expect(reply).toBeFocused();
    await reply.fill("A reply restored far down.");
    await openPullRequest(page, `pr=${PR}&tab=files`);
    await page.locator("#pr-view-jump").click();
    await page.locator("[data-jump-filter]").fill("far-down");
    await page.keyboard.press("Enter");
    const tail = files(page).locator(`.pr-file[data-file-path="${LARGE_TAIL_FILE}"]`);
    await expect(reply).toHaveValue("A reply restored far down.");
    // Focus stays where Jump to file put it.
    await expect(tail.locator("[data-file-toggle]")).toBeFocused();
    await expect(reply).not.toBeFocused();
  });

  test("back from the file view in a layout changed meanwhile, Files changed still renders only the diffs near the viewport", async ({ page }) => {
    await openPullRequest(page, `pr=${PR}&tab=files`);
    const first = await files(page).locator(".pr-file").first().getAttribute("data-file-path");
    await files(page).locator(".pr-file").first().locator("[data-file-view]").click();
    await expect.poll(() => param(page, "path")).toBe(first);
    await expect(page.locator("#pr-tab-file")).toBeVisible();
    // Narrowed to the stacked layout (the page scrolls, not the preview)
    // while the file view is open, then back.
    await page.setViewportSize({ width: 800, height: 900 });
    await page.locator("#pr-tab-files").click();
    await expect(files(page).locator(".pr-file").first()).toBeVisible();
    // The rest render in the background, a bounded few, not every file.
    await expect(files(page).locator("[data-pr-files]")).toHaveAttribute("aria-busy", "false", { timeout: 60_000 });
    expect(await files(page).locator("diffs-container").count()).toBeLessThanOrEqual(30);
    // Further down, the diffs there render as they come near.
    await page.locator("#pr-view-jump").click();
    await page.locator("[data-jump-filter]").fill("far-down");
    await page.keyboard.press("Enter");
    await expect(fileSection(page, LARGE_TAIL_FILE).locator("diffs-container")).toHaveCount(1);
  });

  for (const layout of ["Unified", "Split"] as const) {
    test(`⌘F shows a match past the right edge of a long line in a diff not rendered yet, Wrap off (${layout})`, async ({ page }) => {
      await addFile(page, "zzz/long-line.ts", [
        "@@ -1,2 +1,2 @@",
        " // A line wider than its column.",
        `-export const wide = "${"x".repeat(40)}";`,
        `+export const wide = "${"x".repeat(320)} wideneedle";`,
      ]);
      await openPullRequest(page, `pr=${PR}&tab=files`);
      const radio = files(page).getByRole("radio", { name: layout });
      if ((await radio.getAttribute("aria-checked")) !== "true") await radio.click();
      await expect(radio).toHaveAttribute("aria-checked", "true");
      const wide = fileSection(page, "zzz/long-line.ts");
      await expect(wide.locator("diffs-container")).toHaveCount(0);
      await openFind(page);
      await page.locator("#find-query").fill("wideneedle");
      await expect(page.locator("#find-status")).toHaveText("1 of 1");
      await expect(wide.locator("diffs-container")).toHaveCount(1);
      await expect.poll(() => currentFindMatch(page), { timeout: 10_000 }).toEqual({ text: "wideneedle", path: "zzz/long-line.ts", shown: true });
      await expect.poll(() => currentMatchInColumn(page)).toBe(true);
    });
  }

  test("⌘F keeps the match it moved to in a diff not rendered yet when the how-to above folds", async ({ page }) => {
    // The first diff held mid-render: the diff find moves to waits behind it.
    const render = await holdFirstRender(page);
    await page.goto(`/?pr=${PR}&tab=files`);
    await render.held();
    // The how-to is open above the files: the reveal's scroll folds it.
    await expect(files(page).locator(".pr-review-hint-text")).toBeVisible();
    const tail = fileSection(page, LARGE_TAIL_FILE);
    const tailCount = occurrences(LARGE_TAIL_FILE, TAIL_ADDED, false);
    await openFind(page);
    await page.locator("#find-query").fill(TAIL_ADDED);
    await expect(page.locator("#find-status")).toHaveText(`1 of ${tailCount}`);
    await expect(files(page).locator(".pr-review-hint-text")).toHaveCount(0);
    await expect(tail.locator("diffs-container")).toHaveCount(0);
    // Folded, the text before the match is shorter: still the same match.
    await expect(page.locator("#find-status")).toHaveText(`1 of ${tailCount}`);
    await render.release();
    await expect.poll(() => currentFindMatch(page), { timeout: 10_000 }).toEqual({ text: TAIL_ADDED, path: LARGE_TAIL_FILE, shown: true });
    // Still the first of them: the tail file's first added line.
    await expect(page.locator("#find-status")).toHaveText(`1 of ${tailCount}`);
    const line = await page.evaluate(() => {
      const current = (CSS as unknown as { highlights: Map<string, Iterable<Range>> }).highlights.get("uatu-find-current");
      return [...current!][0]!.startContainer.parentElement!.closest<HTMLElement>("[data-line]")!.dataset.line;
    });
    const firstAdded = await tail.locator('diffs-container [data-line][data-line-type="change-addition"]').first().getAttribute("data-line");
    expect(line).toBe(firstAdded);
  });

  test("a ⌘F regular expression never matches across two lines of a diff, rendered or not", async ({ page }) => {
    await openPullRequest(page, `pr=${PR}&tab=files`);
    await openFind(page);
    await page.locator("#find-regex").click();
    // The end of one line and the start of the next: never one match.
    expect(await findTotal(page, "\\}\\);\\s+export const")).toBe(0);
    // Within a line it is found, in rendered diffs and others alike.
    expect(await findTotal(page, "scale: [\\d.]+ \\}\\);")).toBeGreaterThan(0);
  });

  test("⌘F counts the same once a file GitHub sends no diff for has rendered", async ({ page }) => {
    await openPullRequest(page, `pr=${PR}&tab=files`);
    const noDiff = fileSection(page, LARGE_NO_DIFF_FILE);
    await expect(noDiff).not.toContainText("GitHub sends no diff for this file");
    const tailCount = occurrences(LARGE_TAIL_FILE, TAIL_ADDED, false);
    await openFind(page);
    await page.locator("#find-regex").click();
    const query = "binary or too large|Diff render failed|far-down\\.test\\.ts-new";
    expect(await findTotal(page, query)).toBe(tailCount);
    // Rendered: its note says GitHub sent no diff, and is not counted.
    await page.locator("#pr-view-jump").click();
    await page.locator("[data-jump-filter]").fill("tables.snap");
    await page.keyboard.press("Enter");
    await expect(noDiff).toContainText("GitHub sends no diff for this file");
    await expect(page.locator("#find-status")).toHaveText(/of/);
    expect(await findTotal(page, query)).toBe(tailCount);
  });
});

// The demo's ordinary pull requests: each file sent as both sides (old and
// new contents, no patch), which Pierre diffs as it renders.
test.describe("desktop, files sent as both sides", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test.beforeEach(async ({ page, request }) => {
    await resetGithub(page, request, true);
  });

  for (const layout of ["Unified", "Split"] as const) {
    test(`⌘F counts the same matches in two-sided diffs before and after they render (${layout})`, async ({ page }) => {
      await openPullRequest(page, `pr=${TWO_SIDED_PR}&tab=files`);
      const sections = await files(page).locator(".pr-file").count();
      const allRendered = async () => {
        await expect(files(page).locator("diffs-container")).toHaveCount(sections);
        await expect(files(page).locator("[data-pr-files]")).toHaveAttribute("aria-busy", "false");
      };
      await allRendered();
      // The how-to folds as the page first scrolls: folded now, it is not
      // among what find counts before and after.
      await files(page).getByRole("button", { name: "Hide how to comment" }).click();
      await expect(files(page).locator(".pr-review-hint-text")).toHaveCount(0);
      const other = files(page).getByRole("radio", { name: layout === "Split" ? "Unified" : "Split" });
      if ((await other.getAttribute("aria-checked")) !== "true") {
        await other.click();
        await allRendered();
      }
      // The files render again in the layout, held after the first.
      const render = await holdNextRender(page);
      await files(page).getByRole("radio", { name: layout }).click();
      await render.held();
      await expect(files(page).locator("diffs-container")).toHaveCount(1);
      await openFind(page);
      await page.locator("#find-regex").click();
      const before: Record<string, number> = {};
      for (const query of TWO_SIDED_QUERIES) before[query] = await findTotal(page, query);
      await render.release();
      await allRendered();
      const after: Record<string, number> = {};
      for (const query of TWO_SIDED_QUERIES) after[query] = await findTotal(page, query);
      expect(before).toEqual(after);
    });
  }

  test("⌘F keeps showing a match in a diff that Pierre highlights only after drawing it (a grammar not loaded yet)", async ({ page }) => {
    await addFile(page, "zzz/settings.toml", ["@@ -1,3 +1,3 @@", " [package]", '-name = "old"', '+name = "tomlneedle"', ' version = "1.0"']);
    // Find is open before Files changed renders: the TOML file, last in the
    // list (every other file is in a folder before it), is drawn plain while
    // its grammar loads, then highlighted.
    await page.goto("/?pr=639");
    await showTab(page, "preview");
    await expect(page.locator("#pr-panel-conversation .pr-timeline")).toBeVisible();
    await openFind(page);
    await page.locator("#find-query").fill("tomlneedle");
    await expect(page.locator("#find-status")).toHaveText(/No/);
    await page.locator("#pr-tab-files").click();
    const toml = fileSection(page, "zzz/settings.toml");
    await expect(page.locator("#find-status")).toHaveText("1 of 1");
    await expect(toml.locator('diffs-container [data-line][data-line-type="change-addition"] span[style*="--diffs-token"]').first()).toBeAttached();
    await expect(files(page).locator("[data-pr-files]")).toHaveAttribute("aria-busy", "false");
    await expect.poll(async () => (await currentFindMatch(page))?.text).toBe("tomlneedle");
    await expect(page.locator("#find-status")).toHaveText("1 of 1");
  });
});

test.describe("phone", () => {
  test.use(PORTRAIT);

  test.beforeEach(async ({ page, request }) => {
    await resetTouchGithub(page, request, true, { githubLarge: true });
  });

  test("a thread link and View in diff land on the thread deep in a long file and far down the list", async ({ page }) => {
    await page.goto(`/?pr=${PR}&tab=files&thread=${LARGE_DEEP_THREAD.id}`);
    await showTab(page, "preview");
    await expectThreadShown(page, LARGE_DEEP_THREAD.id);

    await viewInDiff(page, LARGE_TAIL_THREAD.id);
    await expectThreadShown(page, LARGE_TAIL_THREAD.id);
  });

  test("a thread link to a file GitHub sends no diff for lands on the file and then lets the page scroll", async ({ page }) => {
    await page.goto(`/?pr=${PR}&tab=files&thread=${LARGE_NO_DIFF_THREAD.id}`);
    await showTab(page, "preview");
    await expectNoDiffThreadLetsGo(page);
  });

  test("⌘F moves to matches in diffs not rendered yet, rendering each and showing the match", async ({ page }) => {
    await page.goto(`/?pr=${PR}&tab=files`);
    await showTab(page, "preview");
    await expect(files(page).locator("[data-pr-files]")).toHaveAttribute("aria-busy", "false", { timeout: 30_000 });
    const long = fileSection(page, LARGE_LONG_FILE);
    const tail = fileSection(page, LARGE_TAIL_FILE);
    await expect(long.locator("diffs-container")).toHaveCount(0);
    await expect(tail.locator("diffs-container")).toHaveCount(0);

    await openFind(page);
    const status = page.locator("#find-status");
    // The long file's line, waiting for Load diff: the one match, shown.
    await page.locator("#find-query").fill(LONG_FILE_LINE);
    await expect(status).toHaveText("1 of 1");
    await expect(long.locator("diffs-container")).toHaveCount(1);
    await expect.poll(() => currentFindMatch(page), { timeout: 10_000 }).toEqual({ text: LONG_FILE_LINE, path: LARGE_LONG_FILE, shown: true });
    await expect(status).toHaveText("1 of 1");

    // The far file's added lines (Unified on a phone): every one counted.
    const tailCount = occurrences(LARGE_TAIL_FILE, TAIL_ADDED, false);
    await page.locator("#find-query").fill(TAIL_ADDED);
    await expect(status).toHaveText(`1 of ${tailCount}`);
    await expect(tail.locator("diffs-container")).toHaveCount(1);
    await expect.poll(() => currentFindMatch(page), { timeout: 10_000 }).toEqual({ text: TAIL_ADDED, path: LARGE_TAIL_FILE, shown: true });
    await page.keyboard.press("Enter");
    await expect(status).toHaveText(`2 of ${tailCount}`);
    await expect.poll(() => currentFindMatch(page)).toEqual({ text: TAIL_ADDED, path: LARGE_TAIL_FILE, shown: true });
  });

  test("a restored reply far down the list doesn't take focus as the reader goes to it", async ({ page }) => {
    await page.goto(`/?pr=${PR}&tab=files&thread=${LARGE_TAIL_THREAD.id}`);
    await showTab(page, "preview");
    await expectThreadShown(page, LARGE_TAIL_THREAD.id);
    await card(page, LARGE_TAIL_THREAD.id).locator("[data-thread-reply-open]").click();
    const reply = card(page, LARGE_TAIL_THREAD.id).locator("textarea");
    await expect(reply).toBeFocused();
    await reply.fill("A reply restored far down.");
    await page.goto(`/?pr=${PR}&tab=files`);
    await showTab(page, "preview");
    await expect(files(page).locator("diffs-container").first()).toBeVisible();
    await expect(reply).toHaveCount(0);
    // The reader goes down to it.
    await page.locator("#pr-view-jump").click();
    await page.locator("[data-jump-filter]").fill("far-down");
    await page.keyboard.press("Enter");
    await expect(reply).toHaveValue("A reply restored far down.");
    await expect(reply).not.toBeFocused();
    expect((await focusedElement(page)).tag).not.toBe("textarea");
  });
});
