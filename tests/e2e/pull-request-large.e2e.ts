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
// rendered shows once it is there, a restored draft's line picker lists the
// file's lines, and a restored box never takes focus as it mounts.

import type { Page } from "@playwright/test";

import { FAKE_LARGE_PULL_REQUEST, LARGE_DEEP_THREAD, LARGE_LONG_FILE, LARGE_NO_DIFF_FILE, LARGE_NO_DIFF_THREAD, LARGE_TAIL_FILE, LARGE_TAIL_THREAD } from "../../src/github/fake-large";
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
// until `release` runs. Set up before the page loads.
async function holdFirstRender(page: Page): Promise<{ held: () => Promise<void>; release: () => Promise<void> }> {
  await page.addInitScript(() => {
    const hold = window as unknown as { __heldRender?: () => void; __releaseRender?: () => void };
    const native = window.setTimeout.bind(window);
    window.setTimeout = ((callback: TimerHandler, delay?: number, ...rest: unknown[]) => {
      const rendering = document.querySelector('#pr-panel-files [data-pr-files][aria-busy="true"]') && !document.querySelector("#pr-panel-files diffs-container");
      if (!hold.__heldRender && !hold.__releaseRender && rendering && !delay && typeof callback === "function" && /\[native code\]/.test(Function.prototype.toString.call(callback))) {
        hold.__heldRender = () => callback(...rest);
        hold.__releaseRender = () => { native(() => hold.__heldRender!(), 0); };
        return 0;
      }
      return native(callback, delay, ...rest);
    }) as typeof window.setTimeout;
  });
  return {
    held: () => expect.poll(() => page.evaluate(() => Boolean((window as unknown as { __heldRender?: () => void }).__heldRender))).toBe(true),
    release: () => page.evaluate(() => (window as unknown as { __releaseRender: () => void }).__releaseRender()),
  };
}

const param = (page: Page, name: string) => new URL(page.url()).searchParams.get(name);

async function viewInDiff(page: Page, threadId: string): Promise<void> {
  await page.locator("#pr-tab-conversation").click();
  const button = page.locator(`#pr-panel-conversation [data-view-in-diff="${threadId}"]`);
  await button.scrollIntoViewIfNeeded();
  await button.click();
  await expect.poll(() => param(page, "thread")).toBe(threadId);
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

  test("a pending comment added while a file's diff renders shows in that diff once it is there", async ({ page }) => {
    await openPullRequest(page, `pr=${PR}&tab=files`);
    const first = files(page).locator(".pr-file").first();
    await first.locator('diffs-container [data-line-type="context"][data-column-number]').first().click();
    await inlineComposer(page).locator("textarea").fill("Added while the diff renders.");
    // Reloaded with the first diff held mid-render, its draft restored.
    const render = await holdFirstRender(page);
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
