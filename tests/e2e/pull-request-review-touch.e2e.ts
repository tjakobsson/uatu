// Pull request review on a touch phone, portrait 390×844 and landscape
// 844×390 (add-github-pr-review task 6.3's touch half; the ux-loop probes
// r3-hits, r7-checks, r8-sticky, r8-row, r9-probe, ported): a tap on a
// line's row opens its composer, the tabs row's Review / Finish button, the
// tab bar stepping aside while a composer has focus, Jump to file, one file
// header pinned at a time, the review dialog's verdicts on a short screen,
// and 44px controls taken at their centre (elementFromPoint). On the
// in-memory GitHub fake (#642, the branch's pull request; src/github/fake.ts).

import type { Locator, Page } from "@playwright/test";

import { captureScreenshot } from "./evidence";
import { expect, test } from "./fixtures";
import {
  addPendingComment,
  centreMiss,
  expectTouchTarget,
  focusedElement,
  inlineComposer,
  LANDSCAPE,
  openPullRequest,
  openPullRequestPane,
  pageWidth,
  pinnedFileHeadersAt,
  PORTRAIT,
  previewScrollHeight,
  resetTouchGithub,
  reviewButton,
  reviewButtonWords,
  reviewDialog,
  showTab,
  tapCentre,
} from "./pull-request-helpers";

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

// The point on a line's code (right of its numbers) that a finger taps,
// with the line scrolled to the middle of the screen; and whether the row
// itself takes a tap there.
async function codePoint(page: Page, path: string, text: string): Promise<{ x: number; y: number; hit: boolean }> {
  return page.evaluate(({ path, text }) => {
    const container = document.querySelector(`.pr-file[data-file-path="${path}"] diffs-container`)!;
    const line = [...container.shadowRoot!.querySelectorAll<HTMLElement>("[data-line]")].find(candidate => candidate.textContent?.includes(text))!;
    line.scrollIntoView({ block: "center" });
    const box = line.getBoundingClientRect();
    const x = box.left + Math.min(box.width - 10, Math.max(120, box.width * 0.6));
    const y = box.top + box.height / 2;
    return { x, y, hit: document.elementFromPoint(x, y) === container };
  }, { path, text });
}

// Where the diff starts below the pinned chrome, at the middle of the
// screen: the first y that hits a diff row.
const pinnedChromeBottom = (page: Page) => page.evaluate(() => {
  const x = Math.round(innerWidth / 2);
  for (let y = 0; y < innerHeight; y += 1) {
    const element = document.elementFromPoint(x, y);
    if (element && (element.tagName === "DIFFS-CONTAINER" || element.closest(".pr-file-body"))) return y;
  }
  return innerHeight;
});

const tabBar = (page: Page) => page.locator("#touch-tab-bar");

for (const [orientation, device] of [["portrait", PORTRAIT], ["landscape", LANDSCAPE]] as const) {
  test.describe(orientation, () => {
    test.use(device);

    test.beforeEach(async ({ page, request }) => {
      await resetTouchGithub(page, request);
    });

    test("a tap on a line's code opens its composer; Add to review is taken where it sits, even brought back from under the tab bar", async ({ page }) => {
      await openPullRequest(page, "pr=642&tab=files");
      const point = await codePoint(page, "docs/hub.md", "Assign a credential");
      expect(point.hit, "the row takes the tap at its code").toBe(true);
      await page.touchscreen.tap(point.x, point.y);
      const composer = inlineComposer(page);
      await expect(composer.locator("[data-composer-line]")).toHaveValue("RIGHT:7");
      await expect(composer.locator("textarea")).toBeFocused();
      await composer.locator("textarea").fill("A tap on the row.");
      const add = composer.getByRole("button", { name: "Add to review" });
      await expectTouchTarget(add, "Add to review");
      // Scrolled under the tab bar, then brought back the way the browser does.
      await add.evaluate(button => { window.scrollBy(0, button.getBoundingClientRect().top - (innerHeight - 30)); });
      await add.evaluate(button => button.scrollIntoView({ block: "nearest" }));
      expect(await centreMiss(add)).toBeNull();
      await tapCentre(page, add);
      await expect(page.locator(".pr-thread.is-pending", { hasText: "A tap on the row." })).toBeVisible();
    });

    test("the tab bar steps aside while a composer has focus and comes back on blur", async ({ page }) => {
      await openPullRequest(page, "pr=642&tab=files");
      await expect(tabBar(page)).toBeVisible();
      const point = await codePoint(page, "docs/pr-review.md", "Click or tap a line");
      await page.touchscreen.tap(point.x, point.y);
      const textarea = inlineComposer(page).locator("textarea");
      await expect(textarea).toBeFocused();
      await expect(tabBar(page)).toBeHidden();
      await textarea.fill("Unsent.");
      await textarea.blur();
      await expect(tabBar(page)).toBeVisible();
    });

    test("the tabs row holds Conversation, Files changed, Review and Jump to file on one line, each 44px and taken at its centre", async ({ page }) => {
      await openPullRequest(page, "pr=642&tab=files");
      const controls = [
        page.locator("#pr-tab-conversation"), page.locator("#pr-tab-files"), reviewButton(page), page.locator("#pr-view-jump"),
      ];
      const rows = new Set<number>();
      for (const control of controls) {
        await expectTouchTarget(control, (await control.getAttribute("aria-label")) ?? (await control.innerText()));
        const box = (await control.boundingBox())!;
        rows.add(Math.round((box.y + box.height / 2) / 8));
        expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
      }
      expect(rows.size).toBe(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await expect(reviewButton(page)).toHaveText("Review");
    });

    test("each file header's Comment button is on the path's row, labelled, 44px, and opens its composer on the line picker", async ({ page }) => {
      await openPullRequest(page, "pr=642&tab=files");
      const sections = page.locator(".pr-file");
      for (const index of [0, 1, 2]) {
        const section = sections.nth(index);
        const path = (await section.getAttribute("data-file-path"))!;
        const comment = section.locator("[data-file-comment]");
        await expect(comment).toHaveAccessibleName(`Comment on a line in ${path}`);
        await expect(comment).toHaveAttribute("title", /.+/);
        await expect(comment.locator(".pr-file-action-label")).toHaveText("Comment");
        const sameRow = await comment.evaluate(button => {
          const toggle = button.closest(".pr-file")!.querySelector<HTMLElement>("[data-file-toggle]")!.getBoundingClientRect();
          const box = button.getBoundingClientRect();
          return box.top < toggle.bottom && box.bottom > toggle.top;
        });
        expect(sameRow, `${path}'s Comment is on its path's row`).toBe(true);
        // A short screen's file header keeps a 44px tap box (an extension
        // over the diff's gap): measured by hits above and below its box.
        await comment.evaluate(button => button.scrollIntoView({ block: "center" }));
        const reach = await comment.evaluate(button => {
          const box = button.getBoundingClientRect();
          const x = box.left + box.width / 2;
          // Its own box, or the box plus the extension below it.
          const bottom = box.height >= 43.5 ? box.bottom - 1 : box.bottom + 3.5;
          return { width: box.width, height: Math.max(box.height, bottom - box.top + 0.5), hits: [box.top + 1, bottom].map(y => button.contains(document.elementFromPoint(x, y))) };
        });
        expect(reach.width).toBeGreaterThanOrEqual(43.5);
        expect(reach.height).toBeGreaterThanOrEqual(43.5);
        expect(reach.hits, `${path}'s Comment answers across its 44px`).toEqual([true, true]);
        expect(await centreMiss(comment)).toBeNull();
      }
      const comment = page.locator('.pr-file[data-file-path="docs/pr-review.md"] [data-file-comment]');
      await tapCentre(page, comment);
      await expect(inlineComposer(page).locator("[data-composer-line]")).toBeFocused();
      expect(await (await focusedElement(page)).inside('.pr-file[data-file-path="docs/pr-review.md"]')).toBe(true);
    });

    test("one file header is pinned at a time, under the tabs row, never over it, with nothing of the title row left", async ({ page }, testInfo) => {
      test.setTimeout(60_000);
      await page.goto("/");
      await addPendingComment(page, 642, "docs/pr-review.md", 1);
      await openPullRequest(page, "pr=642&tab=files");
      const total = await previewScrollHeight(page);
      const problems: string[] = [];
      let sawPinned = false;
      for (let y = 0; y < total; y += 97) {
        const at = await pinnedFileHeadersAt(page, y);
        if (at.pinned.length > 1) problems.push(`scroll ${at.scroll}: ${at.pinned.length} pinned headers (${at.pinned.join(", ")})`);
        if (at.pinned.length === 1) sawPinned = true;
        if (at.over.length) problems.push(`scroll ${at.scroll}: painted over the pinned header at ${at.over.slice(0, 3).join("; ")}`);
        if (at.slivers.length) problems.push(`scroll ${at.scroll}: a sliver of ${at.slivers.join(", ")}`);
      }
      expect(problems).toEqual([]);
      expect(sawPinned, "a file header pins while its diff scrolls").toBe(true);
      await captureScreenshot(page, testInfo, `pr-touch-${orientation}-pinned-header`);
    });

    test("pinned chrome leaves the diff its room: the first line high on open, and little pinned while scrolling a file", async ({ page }) => {
      await page.goto("/");
      await addPendingComment(page, 642, "docs/pr-review.md", 1);
      await openPullRequest(page, "pr=642&tab=files");
      const viewport = page.viewportSize()!;
      const first = await page.evaluate(() => {
        const container = [...document.querySelectorAll("diffs-container")].find(element => element.getBoundingClientRect().height > 0)!;
        return container.shadowRoot!.querySelector<HTMLElement>("[data-line]")!.getBoundingClientRect().top;
      });
      const tabBarTop = (await tabBar(page).boundingBox())!.y;
      if (orientation === "portrait") expect(first).toBeLessThanOrEqual(viewport.height * 0.4);
      expect(first).toBeLessThanOrEqual(tabBarTop - 60);
      await page.evaluate(() => {
        const second = document.querySelectorAll<HTMLElement>(".pr-file")[1]!;
        document.scrollingElement!.scrollTop += second.getBoundingClientRect().top + 120;
      });
      await expect.poll(() => pinnedChromeBottom(page)).toBeLessThanOrEqual(orientation === "portrait" ? 120 : 100);
    });

    test("Jump to file: the filter waits for a tap, and the picked file's header and first rows are clear of the pinned chrome", async ({ page }) => {
      await openPullRequest(page, "pr=642&tab=files");
      const jump = page.locator("#pr-view-jump");
      await expectTouchTarget(jump, "Jump to file");
      const files = await page.locator(".pr-file").evaluateAll(sections => sections.map(section => (section as HTMLElement).dataset.filePath!));
      for (const path of [files[3]!, files[6]!]) {
        await tapCentre(page, jump);
        const dialog = page.locator(".pr-jump-dialog");
        await expect(dialog).toBeVisible();
        // No keyboard pops up over the list on open.
        await expect(dialog.locator("[data-jump-filter]")).not.toBeFocused();
        await dialog.locator(`[data-jump-path="${path}"]`).click();
        await expect(dialog).toHaveCount(0);
        await expect.poll(() => new URL(page.url()).searchParams.get("file")).toBe(path);
        const section = page.locator(`.pr-file[data-file-path="${path}"]`);
        await expect.poll(() => section.evaluate(element => {
          const header = element.querySelector<HTMLElement>(".pr-file-header")!;
          const box = header.getBoundingClientRect();
          const container = element.querySelector("diffs-container")!;
          const rows = [...container.shadowRoot!.querySelectorAll<HTMLElement>("[data-line]")].slice(0, 2).map(row => {
            const rect = row.getBoundingClientRect();
            return document.elementFromPoint(rect.left + Math.min(40, rect.width / 2), rect.top + rect.height / 2) === container;
          });
          return header.contains(document.elementFromPoint(box.left + 20, box.top + box.height / 2)) && rows.every(Boolean);
        })).toBe(true);
      }
    });

    test("the review dialog lists every pending comment whole: the sheet is the one scroller", async ({ page }) => {
      await page.goto("/");
      const long = "A pending note long enough to wrap over several lines on a phone, so that a handful of them overflow the list. ".repeat(3).trim();
      for (const line of [1, 2, 3, 4]) await addPendingComment(page, 642, "docs/pr-review.md", line, "RIGHT", long);
      await openPullRequest(page, "pr=642&tab=files");
      await expect(reviewButton(page)).toHaveAccessibleName("Finish review (4)");
      await tapCentre(page, reviewButton(page));
      const dialog = reviewDialog(page);
      await expect(dialog.locator(".gh-pending-list li")).toHaveCount(4);
      const layout = await dialog.evaluate(element => {
        const list = element.querySelector<HTMLElement>(".gh-pending-list")!;
        element.scrollTop = element.scrollHeight;
        const footer = element.querySelector<HTMLElement>(".gh-dialog-footer")!.getBoundingClientRect();
        const last = [...list.querySelectorAll<HTMLElement>(".gh-pending-body")].at(-1)!.getBoundingClientRect();
        return { ownScroll: list.scrollHeight > list.clientHeight + 1, lastWhole: last.bottom <= footer.top + 0.5 };
      });
      expect(layout).toEqual({ ownScroll: false, lastWhole: true });
    });

    test("the review dialog: every verdict in view and taken, the footer one row, and Submit from the tabs row keeps focus there", async ({ page }, testInfo) => {
      await page.goto("/");
      await addPendingComment(page, 642, "docs/pr-review.md", 1);
      await openPullRequest(page, "pr=642&tab=files");
      // The same words as the pane and the desktop: Finish review.
      await expect(reviewButton(page)).toHaveAccessibleName("Finish review (1)");
      expect(await reviewButtonWords(page)).toBe("✎ 1 Finish review");
      expect((await reviewButton(page).boundingBox())!.height).toBeLessThan(50);
      await page.evaluate(() => window.scrollTo(0, 900));
      await tapCentre(page, reviewButton(page));
      const dialog = reviewDialog(page);
      await expect(dialog.locator(".gh-choice")).toHaveCount(3);
      // On touch focus starts on Cancel: the keyboard would cover the verdicts.
      await expect(dialog.locator("[data-dialog-cancel]")).toBeFocused();
      const layout = await dialog.evaluate(element => {
        const box = element.getBoundingClientRect();
        const footer = element.querySelector<HTMLElement>(".gh-dialog-footer")!.getBoundingClientRect();
        const rows = new Set([...element.querySelectorAll<HTMLElement>(".gh-dialog-footer .gh-dialog-actions > button")].map(button => Math.round(button.getBoundingClientRect().top))).size;
        const choices = [...element.querySelectorAll<HTMLElement>(".gh-choice")].map(choice => {
          const rect = choice.getBoundingClientRect();
          return rect.top >= box.top && rect.bottom <= footer.top && choice.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
        });
        return { footer: footer.height, rows, choices };
      });
      expect(layout.choices).toEqual([true, true, true]);
      expect(layout.rows).toBe(1);
      // A short screen has no row to spare: the footer is one compact line.
      if (orientation === "landscape") expect(layout.footer).toBeLessThanOrEqual(64);
      for (const control of await dialog.locator("textarea, .gh-choice, .gh-dialog-footer button").all()) {
        await control.evaluate(element => element.scrollIntoView({ block: "nearest" }));
        expect(await centreMiss(control)).toBeNull();
      }
      // The checks above scrolled the dialog's body to each control: the
      // evidence shows it as it opens, from the top.
      await dialog.evaluate(element => {
        for (const scrolled of [element, ...element.querySelectorAll<HTMLElement>("*")]) if (scrolled.scrollTop > 0) scrolled.scrollTop = 0;
      });
      await expect.poll(() => dialog.evaluate(element => [element, ...element.querySelectorAll<HTMLElement>("*")].every(scrolled => scrolled.scrollTop === 0))).toBe(true);
      await captureScreenshot(page, testInfo, `pr-touch-${orientation}-review-dialog`);
      await dialog.locator(".gh-choice", { has: page.locator('input[value="COMMENT"]') }).click();
      await dialog.locator("[data-review-submit]").click();
      await expect(dialog).toBeHidden();
      await expect.poll(async () => (await focusedElement(page)).inside(".preview-toolbar")).toBe(true);
      await expect(page.locator('[data-pr-live="status"]')).toHaveText(/^Review submitted/);
    });

    test("the pane's pending pill is compact with a 44px tap box, and its actions sit whole inside the expanded pane", async ({ page }) => {
      await page.goto("/");
      await addPendingComment(page, 642, "docs/pr-review.md", 1);
      await page.reload();
      await openPullRequestPane(page);
      const pill = page.locator("#pull-request-pane-meta .gh-pill-button");
      await expect(pill).toHaveAccessibleName("Finish review (1 pending comment)");
      const reach = await pill.evaluate(button => {
        const box = button.getBoundingClientRect();
        const x = box.left + box.width / 2;
        const y = box.top + box.height / 2;
        const label = button.querySelector("span")!.getBoundingClientRect();
        return { height: label.height, hits: [[x, y - 21], [x, y + 21], [x - 21, y], [x + 21, y], [x, y]].map(([px, py]) => button.contains(document.elementFromPoint(px!, py!))) };
      });
      expect(reach.height).toBeLessThanOrEqual(24);
      await expectTouchTarget(pill, "Pending review");
      expect(reach.hits).toEqual([true, true, true, true, true]);
      for (const action of await page.locator("#pull-request-pane .pr-pane-actions > *").all()) {
        const inside = await action.evaluate(element => {
          const pane = document.querySelector<HTMLElement>("#pull-request-pane")!.getBoundingClientRect();
          const box = element.getBoundingClientRect();
          return box.top >= pane.top && box.bottom <= pane.bottom;
        });
        expect(inside, `${await action.innerText()} inside the pane`).toBe(true);
        expect(await centreMiss(action)).toBeNull();
      }
    });
  });
}

test.describe("landscape diff room", () => {
  test.use(LANDSCAPE);

  test("on opening Files changed at least ten code rows show, and with a composer focused the diff keeps 200px", async ({ page, request }) => {
    await resetTouchGithub(page, request);
    await openPullRequest(page, "pr=642&tab=files");
    const rows = await page.evaluate(() => {
      let count = 0;
      for (const container of document.querySelectorAll("diffs-container")) {
        for (const line of container.shadowRoot?.querySelectorAll<HTMLElement>("[data-line]") ?? []) {
          const box = line.getBoundingClientRect();
          if (box.height === 0 || box.top < 0 || box.bottom > innerHeight) continue;
          if (document.elementFromPoint(Math.min(innerWidth - 4, box.left + box.width / 2), box.top + box.height / 2) === container) count += 1;
        }
      }
      return count;
    });
    expect(rows).toBeGreaterThanOrEqual(10);
    const point = await codePoint(page, "docs/pr-review.md", "Click or tap a line");
    await page.touchscreen.tap(point.x, point.y);
    await expect(inlineComposer(page).locator("textarea")).toBeFocused();
    await page.evaluate(() => { document.scrollingElement!.scrollTop += 600; });
    const room = await page.evaluate(() => {
      const header = document.querySelector<HTMLElement>(".preview-header")!.getBoundingClientRect();
      const bar = document.querySelector<HTMLElement>("#touch-tab-bar")!;
      const bottom = bar.checkVisibility() ? bar.getBoundingClientRect().top : innerHeight;
      const fileHeaders = [...document.querySelectorAll<HTMLElement>(".pr-file-header")].map(element => element.getBoundingClientRect()).filter(box => box.top <= header.bottom + 1 && box.bottom > 0);
      return bottom - Math.max(header.bottom, ...fileHeaders.map(box => box.bottom));
    });
    expect(room).toBeGreaterThanOrEqual(200);
  });
});

test.describe("narrow phone", () => {
  test.use({ viewport: { width: 320, height: 640 }, hasTouch: true, isMobile: true });

  test("at 320px the tabs row fits, idle and with a review in progress, and nothing scrolls sideways", async ({ page, request }) => {
    await resetTouchGithub(page, request);
    for (const pending of [false, true]) {
      if (pending) {
        await page.goto("/");
        await addPendingComment(page, 642, "docs/pr-review.md", 1);
      }
      await openPullRequest(page, "pr=642&tab=files");
      for (const control of [page.locator("#pr-tab-conversation"), page.locator("#pr-tab-files"), reviewButton(page), page.locator("#pr-view-jump")]) {
        const box = (await control.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(320);
        expect(await centreMiss(control)).toBeNull();
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    }
    await expect(reviewButton(page)).toHaveAccessibleName("Finish review (1)");
    // The words that fit stay whole: the count always, then Finish.
    expect(await reviewButtonWords(page)).toMatch(/^✎ 1 Finish( review)?$/);
  });
});

test.describe("phone review density", () => {
  test.use(PORTRAIT);

  test("a one-line pending comment is a compact card: Pending, Edit and Discard on its line's row, and the note said once as the badge's description", async ({ page, request }, testInfo) => {
    await resetTouchGithub(page, request);
    await page.goto("/");
    for (const line of [1, 2, 3]) await addPendingComment(page, 642, "docs/pr-review.md", line, "RIGHT", `Phone note ${line}`);
    await openPullRequest(page, "pr=642&tab=files");
    const card = page.locator(".pr-thread.is-pending", { hasText: "Phone note 1" });
    await card.evaluate(element => element.scrollIntoView({ block: "center" }));
    await expect(card.locator(".pr-thread-header")).toContainText("Line 1 (new)");
    // No sentence repeated in every card; the badge and the card carry it.
    expect(await card.evaluate(element => [...element.querySelectorAll<HTMLElement>("*")].some(part => part.children.length === 0 && !part.classList.contains("sr-only") && /Visible only to you/.test(part.textContent ?? "")))).toBe(false);
    await expect(card.locator(".gh-pill")).toHaveAttribute("title", "Visible only to you until you finish your review.");
    await expect(card).toHaveAccessibleDescription("Visible only to you until you finish your review.");
    const edit = card.locator("[data-pending-edit]");
    const discard = card.locator("[data-pending-discard]");
    await expectTouchTarget(edit, "Edit");
    await expectTouchTarget(discard, "Discard");
    const rows = await card.evaluate(element => {
      const middle = (selector: string) => { const box = element.querySelector(selector)!.getBoundingClientRect(); return Math.round(box.top + box.height / 2); };
      return { pill: middle(".gh-pill"), edit: middle("[data-pending-edit]"), discard: middle("[data-pending-discard]"), height: element.getBoundingClientRect().height };
    });
    expect(Math.abs(rows.edit - rows.pill)).toBeLessThanOrEqual(4);
    expect(rows.discard).toBe(rows.edit);
    // About half of round 5's 203px card.
    expect(rows.height).toBeLessThanOrEqual(130);
    await captureScreenshot(page, testInfo, "pr-touch-portrait-pending-cards");
    // Edit still opens the comment in place.
    const id = await card.getAttribute("data-pending-id");
    await tapCentre(page, edit);
    await expect(page.locator(`[data-pending-id="${id}"] textarea`)).toBeFocused();
  });
});

test.describe("phone thread cards", () => {
  test.use(PORTRAIT);

  test("a one-comment thread is compact: Reply… and Resolve share one row, both 44px, Resolve saying it applies now", async ({ page, request }, testInfo) => {
    await resetTouchGithub(page, request);
    await page.goto("/?pr=639&path=docs/terminal.md");
    await showTab(page, "preview");
    await page.locator("#view-diff").click();
    const card = page.locator(".pr-thread", { hasText: "Does carryOpenLink also close a link" });
    await card.evaluate(element => element.scrollIntoView({ block: "center" }));
    const reply = card.locator("[data-thread-reply-open]");
    const resolve = card.locator('[data-thread-resolve="true"]');
    await expectTouchTarget(reply, "Reply…");
    await expectTouchTarget(resolve, "Resolve");
    await expect(resolve).toHaveText("Resolve Applies now", { useInnerText: true });
    await expect(resolve).toHaveAccessibleName("Resolve conversation on docs/terminal.md line 3 (applies now)");
    const rows = await card.evaluate(element => {
      const middle = (selector: string) => { const box = element.querySelector(selector)!.getBoundingClientRect(); return Math.round(box.top + box.height / 2); };
      return { reply: middle("[data-thread-reply-open]"), resolve: middle("[data-thread-resolve]"), height: element.getBoundingClientRect().height };
    });
    expect(Math.abs(rows.resolve - rows.reply)).toBeLessThanOrEqual(2);
    // Round 6's card was about 240px with a three-line comment.
    expect(rows.height).toBeLessThanOrEqual(200);
    await captureScreenshot(page, testInfo, "pr-touch-portrait-thread-card");
    // Reply… opens the reply box in its place, taking the row; Resolve goes
    // under it.
    await tapCentre(page, reply);
    const box = card.locator("[data-thread-reply] textarea");
    await expect(box).toBeFocused();
    const opened = await card.evaluate(element => ({
      box: element.querySelector<HTMLElement>("[data-thread-reply]")!.getBoundingClientRect().bottom,
      resolve: element.querySelector<HTMLElement>("[data-thread-resolve]")!.getBoundingClientRect().top,
    }));
    expect(opened.resolve).toBeGreaterThanOrEqual(opened.box);
  });
});

test.describe("phone Finish review", () => {
  test.use(PORTRAIT);

  test("a pending review changed on GitHub refuses Submit with why, and Reload (44px, taken at its centre) shows it before Submit goes through", async ({ page, request }) => {
    await resetTouchGithub(page, request);
    await page.goto("/");
    await addPendingComment(page, 642, "docs/pr-review.md", 1, "RIGHT", "Seen on the phone");
    await openPullRequest(page, "pr=642&tab=files");
    await tapCentre(page, reviewButton(page));
    const dialog = reviewDialog(page);
    await expect(dialog.locator(".gh-pending-list li")).toHaveCount(1);
    await addPendingComment(page, 642, "docs/pr-review.md", 2, "RIGHT", "Added elsewhere");
    await tapCentre(page, dialog.locator(".gh-choice", { has: page.locator('input[value="COMMENT"]') }));
    await tapCentre(page, dialog.locator("[data-review-submit]"));
    const error = dialog.locator(".gh-dialog-error");
    await expect(error).toContainText("The pending review changed on GitHub. Reload to see its current comments.");
    const reload = error.getByRole("button", { name: "Reload" });
    await reload.scrollIntoViewIfNeeded();
    await expectTouchTarget(reload, "Reload");
    await tapCentre(page, reload);
    await expect(dialog.locator(".gh-pending-list li")).toHaveCount(2);
    await tapCentre(page, dialog.locator("[data-review-submit]"));
    await expect(dialog).toBeHidden();
    await expect(page.locator('[data-pr-live="status"]')).toHaveText("Review submitted on #642: Comment, 2 comments published.");
  });

  test("the pending list starts on the first screen: the verdicts are radio rows, and each row's path is one line with its file and line whole", async ({ page, request }, testInfo) => {
    await resetTouchGithub(page, request);
    await page.goto("/");
    for (const line of [1, 2, 3, 5, 6, 7, 8, 9, 10, 11]) await addPendingComment(page, 639, "docs/terminal-links.adoc", line, "RIGHT", `Phone note ${line}`);
    await openPullRequest(page, "pr=639&tab=files");
    await tapCentre(page, reviewButton(page));
    const dialog = reviewDialog(page);
    await expect(dialog.locator(".gh-pending-list li")).toHaveCount(10);
    for (const choice of await dialog.locator(".gh-choice").all()) {
      await expectTouchTarget(choice, await choice.innerText());
      expect((await choice.boundingBox())!.height).toBeLessThanOrEqual(52);
    }
    // Each verdict keeps its description for a screen reader.
    await expect(dialog.getByRole("radio", { name: /^Approve/ })).toHaveAccessibleName(/Give your approval to merge these changes/);
    const first = await dialog.evaluate(element => {
      const footer = element.querySelector<HTMLElement>(".gh-dialog-footer")!.getBoundingClientRect();
      const row = element.querySelector<HTMLElement>(".gh-pending-list li")!.getBoundingClientRect();
      return { rowBottom: row.bottom, footerTop: footer.top };
    });
    // The first pending comment is whole above the pinned footer as it opens.
    expect(first.rowBottom).toBeLessThanOrEqual(first.footerTop);
    const rows = await dialog.locator(".gh-pending-location").evaluateAll(links => links.map(link => {
      const name = link.querySelector<HTMLElement>(".pr-file-name")!;
      const lines = new Set([...link.querySelectorAll<HTMLElement>(".pr-file-dir, .pr-file-name")].map(part => Math.round(part.getBoundingClientRect().top))).size;
      return { text: name.textContent, whole: name.scrollWidth <= name.clientWidth + 0.5, lines };
    }));
    expect(rows[0]).toEqual({ text: "terminal-links.adoc:1 (new)", whole: true, lines: 1 });
    for (const row of rows) expect(row).toMatchObject({ whole: true, lines: 1 });
    await expect(dialog.locator(".gh-pending-location").first()).toHaveAccessibleName("docs/terminal-links.adoc:1 (new)");
    await captureScreenshot(page, testInfo, "pr-touch-portrait-finish-sheet");
  });

  test("closing Review with Cancel or Escape leaves the page where it was: focus goes back to the pinned Review button without scrolling", async ({ page, request }) => {
    await resetTouchGithub(page, request);
    await openPullRequest(page, "pr=639&tab=files");
    const button = reviewButton(page);
    await expect(button).toBeVisible();
    const scroll = () => page.evaluate(() => {
      const shell = document.querySelector<HTMLElement>(".preview-shell")!;
      return { window: Math.round(scrollY), shell: Math.round(shell.scrollTop) };
    });
    // Well down Files changed, with the tabs row (and its Review) pinned.
    await page.evaluate(() => {
      const shell = document.querySelector<HTMLElement>(".preview-shell")!;
      const root = shell.scrollHeight > shell.clientHeight + 4 && getComputedStyle(shell).overflowY !== "visible" ? shell : document.scrollingElement as HTMLElement;
      root.scrollTop = Math.min(1500, root.scrollHeight - root.clientHeight);
    });
    const before = await scroll();
    expect(before.window + before.shell, "the page scrolled down").toBeGreaterThan(400);
    for (const close of ["Cancel", "Escape"] as const) {
      // The way a keyboard (or a browser that focuses on tap) opens it.
      await button.evaluate(element => (element as HTMLElement).focus({ preventScroll: true }));
      await page.keyboard.press("Enter");
      const dialog = reviewDialog(page);
      await expect(dialog).toBeVisible();
      if (close === "Cancel") await tapCentre(page, dialog.locator("[data-dialog-cancel]"));
      else await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect.poll(() => page.evaluate(() => document.activeElement?.closest("#pr-view-review") !== null), `${close}: focus is back on Review`).toBe(true);
      // A few pixels of settling (late layout below the fold) is not the bug;
      // the regression this guards moved the page about 400px.
      const after = await scroll();
      expect(Math.abs(after.window - before.window) + Math.abs(after.shell - before.shell), `${close}: the page stays put`).toBeLessThanOrEqual(24);
    }
  });
});

test.describe("phone file headers", () => {
  test.use(PORTRAIT);

  // Each header's parts as drawn: the name whole, the folder either gone or
  // wide enough for `…/`, and every fact on the row whole or wrapped out of
  // sight, never cut.
  const headerParts = (header: Locator) => header.evaluate(element => {
    const row = element.querySelector<HTMLElement>(".pr-file-facts-row")!.getBoundingClientRect();
    const name = element.querySelector<HTMLElement>(".pr-file-name")!;
    const folder = element.querySelector<HTMLElement>(".pr-file-dir");
    const shown = (part: HTMLElement) => { const box = part.getBoundingClientRect(); return box.width > 0 && box.top < row.bottom && box.bottom > row.top; };
    const facts = [...element.querySelectorAll<HTMLElement>(".pr-file-facts-row > *")].filter(shown);
    return {
      nameWhole: name.scrollWidth <= name.clientWidth,
      folder: folder && folder.getBoundingClientRect().width > 0 ? { whole: folder.scrollWidth <= folder.clientWidth, width: folder.clientWidth, ellipsis: getComputedStyle(folder).textOverflow } : null,
      // In the order drawn: the counts by their words, a mark by its glyph.
      facts: facts.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)
        .flatMap(part => part.matches("[data-file-badges]") ? [...part.children].map(mark => mark.firstElementChild!.textContent!.trim()) : [part.textContent!.trim()]),
      cut: facts.filter(part => { const box = part.getBoundingClientRect(); return box.left < row.left - 0.5 || box.right > row.right + 0.5; }).length,
    };
  });

  test("with threads and a pending comment the file's name stays whole, the folder shortens to …/, and the line counts read +n −n", async ({ page, request }, testInfo) => {
    await resetTouchGithub(page, request);
    await page.goto("/");
    await addPendingComment(page, 639, "docs/terminal.md", 5);
    await page.goto("/?pr=639&path=docs/terminal.md");
    await showTab(page, "preview");
    await page.locator("#view-diff").click();
    const header = page.locator('.pr-file-header[data-file-header="docs/terminal.md"]');
    await expect(header.locator(".gh-count-pending")).toBeVisible();
    // The title right above names the folder; the header keeps its room for
    // the name, the counts and the marks.
    expect(await headerParts(header)).toEqual({ nameWhole: true, folder: null, facts: ["+16 −1", "💬 1", "✎ 1"], cut: 0 });
    expect(await pageWidth(page)).toBeLessThanOrEqual(390);
    await captureScreenshot(page, testInfo, "pr-touch-portrait-file-header-marks");

    // Files changed: every header names its folder, shortened from its start
    // to no less than `…/`.
    await openPullRequest(page, "pr=639&tab=files");
    for (const each of await page.locator("#pr-panel-files .pr-file-header").all()) {
      const parts = await headerParts(each);
      expect(parts.nameWhole, await each.getAttribute("data-file-header") ?? "").toBe(true);
      expect(parts.cut).toBe(0);
      if (parts.folder && !parts.folder.whole) {
        expect(parts.folder.ellipsis).toBe("ellipsis");
        expect(parts.folder.width).toBeGreaterThanOrEqual(14);
      }
    }
    const terminal = await headerParts(page.locator('#pr-panel-files .pr-file-header[data-file-header="docs/terminal.md"]'));
    expect(terminal.facts).toEqual(["+16 −1", "💬 1", "✎ 1"]);
  });
});
