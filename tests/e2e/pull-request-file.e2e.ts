// The pull request file view (`?pr=<n>&path=<path>[&rev=base]`) on the
// in-memory GitHub fake (the e2e server's reset with `github: true`;
// src/github/fake.ts, seeds src/github/fake-data.ts): one file of #639 at its
// head in the document Rendered / Source / Diff chooser, the threads bar, the
// Base revision, stepping between files, All files, and the consent card the
// `head-not-fetched` scenario shows before the narrow fetch. #639 changes four
// files; in tree order docs/terminal-links.adoc, docs/terminal.md,
// src/terminal/links.test.ts, src/terminal/links.ts.

import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";

import type { Page } from "@playwright/test";

import { workspacePath, workspaceRoot } from "./config";
import { captureScreenshot } from "./evidence";
import { openChatPanel } from "./chat-helpers";
import { expect, standardBeforeEach, test } from "./fixtures";
import { addPendingComment, expectTouchTarget, LANDSCAPE, ownPullRequest, pageWidth, PORTRAIT, pushPullRequestHead, refreshPullRequest, resetGithub, resetTouchGithub, reviewButton, submitReview } from "./pull-request-helpers";

const HEAD = "c0ffee1";

// Opens a file view and waits until its bar and content are on screen.
async function openFile(page: Page, query: string): Promise<void> {
  await page.goto(`/?${query}`);
  await expect(page.locator("#pr-tab-file")).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".pr-file-bar [data-pr-file-facts]")).toContainText(/at \S+ \(/);
}

async function chooseMode(page: Page, mode: "rendered" | "source" | "diff"): Promise<void> {
  const button = page.locator(`#view-${mode}`);
  if (await button.getAttribute("aria-checked") !== "true") await button.click();
  await expect(button).toHaveAttribute("aria-checked", "true");
}

const param = (page: Page, name: string) => new URL(page.url()).searchParams.get(name);

// Rendered's thread marker sits beside its block's text, never over it: the
// text's line boxes and the marker's box don't meet.
async function markerOverlapsText(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const marker = document.querySelector("#preview .pr-block-thread")!.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(document.querySelector("#preview .has-pr-thread-block")!);
    return [...range.getClientRects()].some(line => line.width > 0
      && line.left < marker.right && line.right > marker.left && line.top < marker.bottom && line.bottom > marker.top);
  });
}
const facts = (page: Page) => page.locator(".pr-file-bar [data-pr-file-facts]");

// #639's fake commits are fixed. Change only its base in subsequent detail
// and file responses; the already mounted file still belongs to main.
async function retargetBase(page: Page): Promise<void> {
  await expect(facts(page)).toContainText("at 7dd6e40 (main, the base)");
  const oid = "b".repeat(40);
  await page.route("**/api/github/pull-request?*", async route => {
    const detail = await (await route.fetch()).json();
    if (detail.summary.number === 639) Object.assign(detail.summary, { baseRefOid: oid, baseRefName: "release" });
    await route.fulfill({ json: detail });
  });
  await page.route("**/api/github/pull-request/file?*", async route => {
    const answer = await route.fetch();
    const file = await answer.json();
    if (file.revision?.number === 639 && file.revision.rev === "base") {
      file.revision.blobBase = file.revision.blobBase.replace(file.revision.oid, oid);
      file.revision.oid = oid;
      file.html = "<p>From the release branch.</p>";
    }
    await route.fulfill({ response: answer, json: file });
  });
  await expect(page.locator("#pull-request-refresh")).toHaveAttribute("aria-disabled", "false");
  await refreshPullRequest(page);
  await expect(facts(page)).toContainText("#639's base changed since this file was read.");
  await expect(facts(page)).toContainText("at 7dd6e40 (main, the base)");
  await expect(facts(page)).not.toContainText("bbbbbbb");
}

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

test.describe("desktop", () => {
  test.beforeEach(async ({ page, request }) => {
    await resetGithub(page, request);
  });

  test("Rendered shows the file at the PR head with its facts, Mermaid and the blob-route image", async ({ page }, testInfo) => {
    await openFile(page, "pr=639&path=docs/terminal.md");
    await chooseMode(page, "rendered");
    // The crumb names the directory too, which gives way first.
    await expect(page.locator("#pr-tab-file")).toHaveText("docs/terminal.md");
    await expect(page.locator("#pr-tab-file .pr-tab-file-dir")).toBeVisible();
    await expect(facts(page)).toContainText(new RegExp(`at ${HEAD} \\(PR head\\) · \\d+ B`));
    await expect(page.locator("#preview h1", { hasText: "Terminal" })).toBeVisible();
    await expect(page.locator("#preview svg").first()).toBeVisible();
    await expect(page.locator("#pr-file-nav [data-pr-file-count]")).toContainText("2 of 4");
    await expect(page.locator(".pr-file-threads")).toContainText("1 thread");
    // The PR files tree names each changed file with its marks.
    await expect(page.locator('#pr-scope-tree [data-type="item"][data-item-path="docs/terminal.md"]'))
      .toHaveAccessibleName("terminal.md, 1 open thread, 16 added, 1 deleted lines");
    await expect(page.locator('#pr-scope-tree [data-type="item"][data-item-path="docs/terminal-links.adoc"]'))
      .toHaveAccessibleName("terminal-links.adoc, 28 added, 0 deleted lines");

    // The relative image is the blob at #639's head, from the blob route.
    const image = page.locator('#preview img[alt="A wrapped row keeps its link"]');
    await image.scrollIntoViewIfNeeded();
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 100 && img.currentSrc.includes("/api/github/pr-blob/")))
      .toBe(true);
    // From the top: the facts, the threads bar and the document's start.
    await page.locator(".preview-shell").evaluate(shell => shell.scrollTo({ top: 0 }));
    await expect(page.locator(".pr-file-threads")).toBeInViewport();
    await captureScreenshot(page, testInfo, "pr-file-rendered-desktop");
  });

  test("Rendered marks the block holding the thread's line, and its marker opens the thread in Diff", async ({ page }, testInfo) => {
    await openFile(page, "pr=639&path=docs/terminal.md");
    await chooseMode(page, "rendered");
    await expect(page.locator("#preview svg").first()).toBeVisible();
    // The thread is on line 3, inside the paragraph that starts there.
    const block = page.locator("#preview .has-pr-thread-block");
    await expect(block).toHaveCount(1);
    await expect(block).toHaveAttribute("data-source-line", "3");
    await expect(block).toContainText("Links printed with OSC 8 open in a new tab");
    const marker = page.locator("#preview .pr-block-thread");
    await expect(marker).toHaveCount(1);
    await expect(marker).toHaveAttribute("aria-label", "1 review thread on line 3: Show in Diff");
    // Read-only: no composer, and the marker adds no text to the document.
    await expect(page.locator("#preview [data-file-comment]")).toHaveCount(0);
    await expect(marker).toHaveText("");
    expect(await markerOverlapsText(page)).toBe(false);
    await captureScreenshot(page, testInfo, "pr-file-rendered-thread-marker");

    await marker.click();
    await expect(page.locator("#view-diff")).toHaveAttribute("aria-checked", "true");
    await expect.poll(() => page.evaluate(() => document.activeElement?.closest("[data-thread-id]")?.getAttribute("data-thread-id") ?? null))
      .toBe("thread-639-docs");
  });

  test("Source marks the thread's line, and Show in Diff focuses the thread in Diff", async ({ page }) => {
    await openFile(page, "pr=639&path=docs/terminal.md");
    await chooseMode(page, "source");
    await expect(page.locator("#preview pre.uatu-source-pre")).toHaveCount(1);
    await expect(page.locator('#preview .uatu-cl.has-pr-thread[data-ln="3"]')).toHaveCount(1);
    await expect(page.locator("#preview .uatu-cl.has-pr-thread")).toHaveCount(1);
    // Neither Rendered nor Source offers a composer.
    await expect(page.locator("#preview [data-file-comment]")).toHaveCount(0);

    await page.locator("[data-pr-file-show-threads]").click();
    await expect(page.locator("#view-diff")).toHaveAttribute("aria-checked", "true");
    await expect.poll(() => page.evaluate(() => document.activeElement?.closest("[data-thread-id]")?.getAttribute("data-thread-id") ?? null))
      .toBe("thread-639-docs");
  });

  test("a pending comment of yours is marked too: Source's line and Rendered's marker say so and open it in Diff", async ({ page }, testInfo) => {
    await addPendingComment(page, 639, "docs/terminal.md", 5, "RIGHT", "Name the carry rule here");
    await openFile(page, "pr=639&path=docs/terminal.md");
    await chooseMode(page, "source");
    const line = page.locator('#preview .uatu-cl[data-ln="5"]');
    await expect(line).toHaveClass(/has-pr-pending/);
    await expect(line).toHaveAccessibleDescription("1 pending comment of yours on line 5: Enter shows it in Diff");
    await expect(page.locator('#preview .uatu-cl[data-ln="3"]')).toHaveAccessibleDescription("1 review thread on line 3: Enter shows it in Diff");
    await captureScreenshot(page, testInfo, "pr-file-source-pending");
    await chooseMode(page, "rendered");
    // Line 5 is in the paragraph that starts on line 3: one marker for both.
    const marker = page.locator("#preview .pr-block-thread");
    await expect(marker).toHaveCount(1);
    await expect(marker).toHaveAttribute("aria-label", "1 review thread and 1 pending comment of yours on lines 3, 5: Show in Diff");
    await chooseMode(page, "source");
    await line.click();
    await expect(page.locator("#view-diff")).toHaveAttribute("aria-checked", "true");
    await expect(page.locator("#preview").getByText("Name the carry rule here")).toBeInViewport();
  });

  test("side by side, each pane is marked by the commit it was read at: a Source pane read after the head moved keeps no marks", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await addPendingComment(page, 639, "docs/terminal.md", 5, "RIGHT", "Name the carry rule here");
    await openFile(page, "pr=639&path=docs/terminal.md");
    await chooseMode(page, "rendered");
    await page.getByRole("button", { name: "File details" }).click();
    await page.locator(".uatu-layout-toolbar [data-layout-value='split-h']").click();
    await expect(page.locator("#preview")).toHaveClass(/is-split-h/);
    // The head moves between the two reads: the Source pane is read at a
    // newer commit than the Rendered one, whose threads and pending comment
    // are on lines that commit may not have.
    await page.route(/\/api\/github\/pull-request\/file\?/, async route => {
      if (new URL(route.request().url()).searchParams.get("view") !== "source") { await route.continue(); return; }
      const answer = await route.fetch();
      const payload = await answer.json() as { revision: { oid: string } };
      await route.fulfill({ response: answer, json: { ...payload, revision: { ...payload.revision, oid: "f".repeat(40) } } });
    });
    await page.reload();
    await expect(page.locator("#preview")).toHaveClass(/is-split-h/);
    await expect(page.locator("#preview .pr-block-thread")).toHaveAttribute("aria-label", "1 review thread and 1 pending comment of yours on lines 3, 5: Show in Diff");
    await expect(page.locator("#preview pre.uatu-source-pre .uatu-cl")).not.toHaveCount(0);
    await expect(page.locator("#preview .uatu-cl.has-pr-thread")).toHaveCount(0);
    await expect(page.locator("#preview .uatu-cl.has-pr-pending")).toHaveCount(0);
    await expect(facts(page)).toContainText(`Rendered at ${HEAD}`);
    await expect(facts(page)).toContainText("Source at fffffff");
    await expect(facts(page).locator("[data-pr-file-reload]")).toBeVisible();
  });

  test("Source's marked line stays readable text that takes focus, like Rendered's marker: Enter or a click opens its thread in Diff", async ({ page }) => {
    await openFile(page, "pr=639&path=docs/terminal.md");
    await chooseMode(page, "source");
    const line = page.locator('#preview .uatu-cl[data-ln="3"]');
    // Its code is what a screen reader reads; the mark is its description.
    await expect(line).not.toHaveAttribute("role", /.*/);
    await expect(line).not.toHaveAttribute("aria-label", /.*/);
    await expect(line).toHaveAccessibleDescription("1 review thread on line 3: Enter shows it in Diff");
    await expect(line).toHaveAttribute("tabindex", "0");
    // Unmarked lines stay plain text.
    await expect(page.locator('#preview .uatu-cl[data-ln="2"]')).not.toHaveAttribute("tabindex", /.*/);
    await line.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#view-diff")).toHaveAttribute("aria-checked", "true");
    await expect.poll(() => page.evaluate(() => document.activeElement?.closest("[data-thread-id]")?.getAttribute("data-thread-id") ?? null))
      .toBe("thread-639-docs");

    await chooseMode(page, "source");
    await page.locator('#preview .uatu-cl.has-pr-thread[data-ln="3"]').click();
    await expect(page.locator("#view-diff")).toHaveAttribute("aria-checked", "true");
    await expect(page.locator('#preview [data-thread-id="thread-639-docs"]')).toBeVisible();
  });

  test("Diff is Files changed for this one file, with its thread and the composer", async ({ page }) => {
    await openFile(page, "pr=639&path=docs/terminal.md");
    await chooseMode(page, "diff");
    await expect(page.locator("#preview .pr-file")).toHaveCount(1);
    await expect(page.locator('#preview .pr-file[data-file-path="docs/terminal.md"]')).toHaveCount(1);
    await expect(page.locator('#preview [data-thread-id="thread-639-docs"]')).toHaveCount(1);
    await expect(page.locator("#preview [data-file-comment]")).toHaveCount(1);
    // Diff needs no threads bar: the threads are inline.
    await expect(page.locator(".pr-file-threads")).toHaveCount(0);

    // The hover "+" beside a line is named and out of the Tab order (the
    // line number is the keyboard's way to the same composer).
    await page.locator("#preview [data-column-number]").nth(1).hover();
    const plus = page.locator("#preview [data-utility-button]");
    await expect(plus).toBeVisible();
    await expect(plus).toHaveAccessibleName("Comment on the line under the pointer in docs/terminal.md");
    await expect(plus).toHaveAttribute("tabindex", "-1");
    // It sits in a column of its own, beside the line's number, never on it.
    const overlap = await page.locator("#preview [data-column-number]").nth(1).evaluate(cell => {
      const button = (cell.getRootNode() as ShadowRoot).querySelector("[data-utility-button]")!.getBoundingClientRect();
      const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
      const digits: DOMRect[] = [];
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.textContent!.trim() || node.parentElement?.closest("[data-gutter-utility-slot]")) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        digits.push(...range.getClientRects());
      }
      // Clear of the digits by a few pixels, not touching them.
      return digits.length === 0 || digits.some(rect => rect.right > button.left - 3);
    });
    expect(overlap).toBe(false);
  });

  test("Diff starts high: Unified / Split in the file's header, a slim review bar, and the first code line within 330px", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/");
    await addPendingComment(page, 639, "docs/terminal.md", 5);
    await openFile(page, "pr=639&path=docs/terminal.md");
    await chooseMode(page, "diff");
    const header = page.locator('#preview .pr-file[data-file-path="docs/terminal.md"] .pr-file-header');
    const layout = header.getByRole("radiogroup", { name: "Diff layout" });
    await expect(layout).toBeVisible();
    // No row of its own: the files toolbar is gone.
    await expect(page.locator("#preview [data-pr-files-toolbar]")).toBeHidden();
    await expect(page.locator("#preview [data-pr-review-bar]")).toContainText("1 pending comment on #639");
    const first = () => page.evaluate(() => document.querySelector("#preview diffs-container")!.shadowRoot!.querySelector<HTMLElement>("[data-line]")!.getBoundingClientRect().top);
    await expect.poll(first).toBeLessThanOrEqual(330);
    await captureScreenshot(page, testInfo, "pr-file-desktop-diff-top");
    // Split from the header keeps focus on it while the diff re-renders.
    await layout.getByRole("radio", { name: "Split" }).click();
    await expect(layout.getByRole("radio", { name: "Split" })).toHaveAttribute("aria-checked", "true");
    await expect(layout.getByRole("radio", { name: "Split" })).toBeFocused();
    // Files changed keeps it in its toolbar.
    await page.locator("#pr-tab-files").click();
    await expect(page.locator("#pr-panel-files [data-pr-files-toolbar]").getByRole("radiogroup", { name: "Diff layout" })).toBeVisible();
  });

  test("after an in-page link in a pull request file, the Viewing Back still returns to where View here was chosen", async ({ page }) => {
    await page.goto("/README.md");
    await expect(page.locator("#preview h1").first()).toBeVisible();
    // Viewing begins here: #639 from the switcher, then one of its files.
    await page.locator("#hub-toggle").click();
    await page.locator("#switcher-search").fill("639");
    await page.locator('[data-pr-row="639"]').click();
    await expect.poll(() => param(page, "pr")).toBe("639");
    await page.locator('#pr-scope-tree [data-type="item"][data-item-path="docs/terminal-links.adoc"]').click();
    await expect.poll(() => param(page, "path")).toBe("docs/terminal-links.adoc");
    // Its table of contents links to a section in the file: a fragment entry.
    const link = page.locator('#preview a[href="#user-content-_example"]');
    await expect(link).toBeVisible();
    await link.click();
    await expect.poll(() => new URL(page.url()).hash).toBe("#user-content-_example");
    expect(param(page, "path")).toBe("docs/terminal-links.adoc");
    await page.locator("#switcher-chip-viewing").getByRole("button", { name: /^Back to / }).click();
    await expect.poll(() => new URL(page.url()).pathname).toBe("/README.md");
    expect(param(page, "pr")).toBeNull();
  });

  test("› steps to the next file in tree order, keeping the mode and focus; Back returns", async ({ page }) => {
    await openFile(page, "pr=639&path=docs/terminal.md");
    await chooseMode(page, "source");
    const next = page.locator('#pr-file-nav [data-pr-file-direction="next"]');
    await next.focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => param(page, "path")).toBe("src/terminal/links.test.ts");
    await expect(page.locator("#pr-file-nav [data-pr-file-count]")).toContainText("3 of 4");
    await expect(page.locator("#view-source")).toHaveAttribute("aria-checked", "true");
    await expect(page.locator("#preview pre.uatu-source-pre")).toHaveCount(1);
    await expect.poll(() => page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.prFileDirection ?? null)).toBe("next");

    // At the last file › is disabled and focus moves to ‹.
    await page.keyboard.press("Enter");
    await expect.poll(() => param(page, "path")).toBe("src/terminal/links.ts");
    await expect(next).toBeDisabled();
    await expect.poll(() => page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.prFileDirection ?? null)).toBe("previous");

    // Each step is a history entry.
    await page.goBack();
    await expect.poll(() => param(page, "path")).toBe("src/terminal/links.test.ts");
    await expect(page.locator("#pr-file-nav [data-pr-file-count]")).toContainText("3 of 4");
  });

  test("one header arrangement in Conversation, Files changed and every file mode: the tabs, ‹ n of m ›, the review button and ↗ stay put", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    // A pending comment: the review button reads ✎ 1 Finish review
    // throughout.
    await page.goto("/");
    await addPendingComment(page, 639, "docs/terminal.md", 5);
    // Where the header's parts are: the title's top and height (one line),
    // the tabs' start and row, the review button's and ↗'s start; in the
    // file view the file steps' end and the chooser's right edge.
    const layout = () => page.evaluate(() => {
      const box = (selector: string) => document.querySelector<HTMLElement>(selector)!.getBoundingClientRect();
      const title = box("#preview-title");
      const lineHeight = parseFloat(getComputedStyle(document.querySelector("#preview-title")!).lineHeight);
      return {
        titleTop: Math.round(title.top), titleOneLine: title.height < lineHeight * 1.5,
        tabsLeft: Math.round(box("#pr-view-control").left), tabsTop: Math.round(box("#pr-view-control").top),
        reviewLeft: Math.round(box("#pr-view-review").left), reviewTop: Math.round(box("#pr-view-review").top),
        githubLeft: Math.round(box("#pr-view-github").left),
      };
    });
    const fileLayout = () => page.evaluate(() => {
      const box = (selector: string) => document.querySelector<HTMLElement>(selector)!.getBoundingClientRect();
      return {
        stepsRight: Math.round(box("#pr-file-nav").right), next: Math.round(box('#pr-file-nav [data-pr-file-direction="next"]').left),
        chooserRight: Math.round(box("#view-control").right), chooserTop: Math.round(box("#view-control").top),
      };
    });
    const seen: Awaited<ReturnType<typeof layout>>[] = [];
    const files: Awaited<ReturnType<typeof fileLayout>>[] = [];
    await page.goto("/?pr=639");
    await expect(page.locator("#pr-panel-conversation .pr-timeline")).toBeVisible();
    await expect(page.locator("#pr-view-review")).toContainText("Finish");
    seen.push(await layout());
    await captureScreenshot(page, testInfo, "pr-header-desktop-conversation");
    await page.locator("#pr-tab-files").click();
    await expect(page.locator("#pr-panel-files diffs-container").first()).toBeVisible();
    seen.push(await layout());
    await page.goto("/?pr=639&path=docs/terminal.md");
    await expect(page.locator("#pr-tab-file")).toHaveAttribute("aria-selected", "true");
    for (const mode of ["rendered", "source", "diff"] as const) {
      await chooseMode(page, mode);
      seen.push(await layout());
      files.push(await fileLayout());
    }
    await captureScreenshot(page, testInfo, "pr-file-header-desktop-diff-pending");
    await chooseMode(page, "rendered");
    // Rendered's Copy and Outline are there, and move nothing.
    await expect(page.locator("#copy-source-action")).toBeVisible();
    seen.push(await layout());
    files.push(await fileLayout());
    await captureScreenshot(page, testInfo, "pr-file-header-desktop-rendered");
    // The next file: its crumb is wider; › stays under the pointer.
    await page.locator('#pr-file-nav [data-pr-file-direction="next"]').click();
    await expect.poll(() => param(page, "path")).toBe("src/terminal/links.test.ts");
    seen.push(await layout());
    files.push(await fileLayout());
    expect(seen[0]!.titleOneLine).toBe(true);
    expect(seen[0]!.tabsTop).toBeGreaterThan(seen[0]!.titleTop);
    expect(Math.abs(seen[0]!.reviewTop - seen[0]!.tabsTop)).toBeLessThan(8);
    // Fractional font metrics can put the same row a rounded pixel apart.
    for (const { tabsTop, ...rest } of seen) {
      expect({ ...rest, tabsTop: seen[0]!.tabsTop }).toEqual(seen[0]);
      expect(Math.abs(tabsTop - seen[0]!.tabsTop)).toBeLessThanOrEqual(1);
    }
    for (const each of files) expect(each).toEqual(files[0]);

    // Chat open beside a narrow preview: one controls row still, ↗ on it.
    await openChatPanel(page);
    await expect(page.locator(".preview-shell")).toHaveAttribute("data-pr-narrow", "");
    const tops = await page.locator("#pr-view-control, #pr-file-nav, #pr-view-review, #pr-view-github").evaluateAll(elements => elements.map(element => Math.round(element.getBoundingClientRect().top)));
    expect(Math.max(...tops) - Math.min(...tops)).toBeLessThan(8);
    const right = await page.locator("#pr-view-github").evaluate(element => element.getBoundingClientRect().right);
    expect(right).toBeLessThanOrEqual(await page.locator(".preview-shell").evaluate(element => element.getBoundingClientRect().right));
  });

  test("the PR files tree keeps a row's marks whole: a long name ends in an ellipsis before them", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/");
    for (let line = 1; line <= 10; line += 1) await addPendingComment(page, 639, "docs/terminal-links.adoc", line);
    await openFile(page, "pr=639&path=docs/terminal.md");
    const rows = () => page.locator("#pr-scope-tree").evaluate(tree => [...tree.shadowRoot!.querySelectorAll<HTMLElement>('[data-type="item"][data-item-path]')].flatMap(row => {
      // The marks sit inside the content section, after the name (its
      // first child), so the name is what has to end before them.
      const label = row.querySelector<HTMLElement>('[data-item-section="content"] > :first-child');
      const marks = row.querySelector<HTMLElement>('[data-item-section="decoration"]');
      if (!label || label === marks || !marks || !marks.textContent!.trim()) return [];
      const name = label.getBoundingClientRect();
      const box = marks.getBoundingClientRect();
      return [{ path: row.dataset.itemPath!, marks: marks.textContent!.trim(), whole: [...marks.querySelectorAll<HTMLElement>("*")].every(element => {
        // Cut at either edge (the library ends the marks at the row's end,
        // so they would be cut from their start).
        const part = element.getBoundingClientRect();
        return part.width === 0 || (part.left >= box.left - 0.5 && part.right <= box.right + 0.5);
      }), clear: name.right <= box.left + 0.5 }];
    }));
    await expect.poll(async () => (await rows()).find(row => row.path === "docs/terminal-links.adoc")?.marks ?? "").toContain("✎10");
    for (const row of await rows()) {
      expect(row.whole, `${row.path}: "${row.marks}" whole`).toBe(true);
      expect(row.clear, `${row.path}: the name ends before "${row.marks}"`).toBe(true);
    }
    await captureScreenshot(page, testInfo, "pr-scope-tree-marks");
  });

  test("File details holds the layout chooser: hidden until ⋯ opens it, a stored split stays changeable, and Diff keeps ⋯'s place", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openFile(page, "pr=639&path=docs/terminal.md");
    await chooseMode(page, "rendered");
    const more = page.getByRole("button", { name: "File details" });
    const layoutBar = page.locator(".uatu-layout-toolbar");
    await expect(more).toBeVisible();
    await expect(more).toHaveAttribute("aria-expanded", "false");
    await expect(layoutBar).toBeHidden();
    const chooserRight = () => page.locator("#view-control").evaluate(element => Math.round(element.getBoundingClientRect().right));
    const rendered = await chooserRight();
    await more.click();
    await expect(layoutBar).toBeVisible();
    await layoutBar.locator("[data-layout-value='split-h']").click();
    await expect(page.locator("#preview")).toHaveClass(/is-split-h/);
    // Stored: a reload keeps the split, and ⋯ still leads back to Single.
    await page.reload();
    await expect(page.locator("#preview")).toHaveClass(/is-split-h/);
    await more.click();
    await layoutBar.locator("[data-layout-value='single']").click();
    await expect(page.locator("#preview")).not.toHaveClass(/is-split/);
    // Diff has no layout to choose: ⋯ keeps its place, out of reach.
    await chooseMode(page, "diff");
    await expect(more).toBeHidden();
    expect(await chooserRight()).toBe(rendered);
  });

  test("the how-to says the keys once: × folds it on this device, Files changed keeps a ? to open it, and the file view's Diff then shows neither", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/?pr=639&tab=files");
    const hint = page.locator("#pr-panel-files .pr-review-hint");
    await expect(hint).toContainText("Click a line number");
    // No review bar takes a row of its own while nothing is pending.
    await expect(page.locator("#pr-panel-files [data-pr-review-bar]")).toBeHidden();
    // Head → base, the way Conversation names the branches.
    await expect(page.locator("#pr-panel-files [data-pr-files-summary]")).toContainText(/head c0ffee1 → into base\s+main@\S+/);
    await captureScreenshot(page, testInfo, "pr-files-desktop-hint");
    await hint.getByRole("button", { name: "Hide how to comment" }).click();
    await expect(hint).not.toContainText("Click a line number");
    const reopen = hint.getByRole("button", { name: "How to comment" });
    await expect(reopen).toBeFocused();
    await page.reload();
    await expect(page.locator("#pr-panel-files .pr-file").first()).toBeVisible();
    await expect(hint).not.toContainText("Click a line number");
    await reopen.click();
    await expect(hint).toContainText("Click a line number");

    // The file view's Diff: folded means gone, no row for its icon.
    await page.goto("/?pr=639&path=docs/terminal.md");
    await chooseMode(page, "diff");
    await expect(page.locator('.pr-file-header[data-file-header="docs/terminal.md"]')).toBeVisible();
    await expect(page.locator("#preview [data-pr-files-toolbar] .pr-review-hint")).toBeHidden();
    await expect(page.locator("#preview [data-pr-files-summary]")).toBeHidden();
  });

  test("Base shows the file at the PR's base commit and adds rev=base, marked in the crumb and the chosen segment", async ({ page }, testInfo) => {
    await openFile(page, "pr=639&path=docs/terminal.md");
    await chooseMode(page, "rendered");
    await expect(page.locator("#preview svg").first()).toBeVisible();
    const crumbBadge = page.locator("#pr-tab-file .pr-tab-file-rev");
    await expect(crumbBadge).toHaveCount(0);
    await page.locator('[data-pr-file-rev="base"]').click();
    await expect.poll(() => param(page, "rev")).toBe("base");
    // The crumb says Base too (its name says "at the base"), and the chosen
    // segment takes the attention colour, not the accent Head has.
    await expect(crumbBadge).toHaveText("Base");
    await expect(page.locator("#pr-tab-file")).toHaveAccessibleName("File docs/terminal.md at the base");
    const tint = await page.locator('[data-pr-file-rev="base"]').evaluate(button => getComputedStyle(button).color);
    expect(tint).not.toBe(await page.locator("#view-rendered").evaluate(button => getComputedStyle(button).color));
    await captureScreenshot(page, testInfo, "pr-file-desktop-base");
    await expect(facts(page)).toContainText("at 7dd6e40 (main, the base)");
    await expect(page.locator('[data-pr-file-rev="base"]')).toHaveAttribute("aria-checked", "true");
    // The base predates the diagram.
    await expect(page.locator("#preview p", { hasText: "Links printed with OSC 8 open in a new tab." })).toBeVisible();
    await expect(page.locator("#preview svg")).toHaveCount(0);
    // Desktop shows Head / Base itself: no badge.
    await expect(page.locator(".pr-file-rev-badge")).toBeHidden();
    // The threads are the head's: on Base the bar says so and quotes no
    // line the base may not have.
    const threads = page.locator(".pr-file-threads-text");
    await expect(threads).toContainText("1 thread on the PR head");
    await expect(threads).not.toContainText("on line");
    await page.locator('[data-pr-file-rev="head"]').click();
    await expect(threads).toContainText("1 thread on this file");
    await expect(threads).toContainText("on line");
    await expect(crumbBadge).toHaveCount(0);
  });

  test("a retargeted Base keeps the old commit and branch until Reload reads the new file", async ({ page }) => {
    await openFile(page, "pr=639&path=docs/terminal.md&rev=base");
    const old = page.locator("#preview p", { hasText: "Links printed with OSC 8 open in a new tab." });
    await expect(old).toBeVisible();
    await retargetBase(page);
    await expect(old).toBeVisible();
    await expect(page.locator('[data-pr-file-rev="base"]')).toHaveAttribute("title", /on main /);
    await facts(page).getByRole("button", { name: "Reload" }).click();
    await expect(page.locator("#preview")).toContainText("From the release branch.");
    await expect(facts(page)).toContainText("at bbbbbbb (release, the base)");
    await expect(facts(page).locator("[data-pr-file-reload]")).toHaveCount(0);
    await expect(page.locator("base")).toHaveAttribute("href", /\/639\/b{40}\/docs\/$/);
  });

  test("relative links from an older Base still open on Base, not Head", async ({ page }) => {
    await openFile(page, "pr=639&path=docs/index.md&rev=base");
    const link = page.locator('#preview a[href="hub.md"]');
    await expect(link).toBeVisible();
    await retargetBase(page);
    await link.click();
    await expect.poll(() => param(page, "path")).toBe("docs/hub.md");
    expect(param(page, "rev")).toBe("base");
    await expect(page.locator("#preview")).toContainText("From the release branch.");
  });

  test("a standalone image keeps its Base revision when the base moves", async ({ page }) => {
    await openFile(page, "pr=639&path=docs/images/reflow.svg&rev=base");
    const image = page.locator("#preview .image-preview img");
    const source = () => image.evaluate((img: HTMLImageElement) => img.currentSrc);
    await expect.poll(source).toContain("/639/7dd6e40");
    await retargetBase(page);
    await expect.poll(source).toContain("/639/7dd6e40");
  });

  test("Conversation quotes added, deleted and unchanged lines with distinct markers and backgrounds", async ({ page }) => {
    await addPendingComment(page, 639, "docs/terminal.md", 3, "RIGHT", "Added wording");
    await addPendingComment(page, 639, "docs/terminal.md", 3, "LEFT", "Deleted wording");
    await addPendingComment(page, 639, "docs/terminal.md", 1, "RIGHT", "Same heading");
    await submitReview(page, 639);
    await page.goto("/?pr=639");
    const quote = (comment: string) => page.locator("#pr-panel-conversation .pr-thread-summary", { hasText: comment }).locator(".pr-thread-summary-line");
    const added = quote("Added wording");
    const deleted = quote("Deleted wording");
    const context = quote("Same heading");
    await expect(added).toHaveText("+ Links printed with OSC 8 open in a new tab, also after the terminal");
    await expect(deleted).toHaveText("− Links printed with OSC 8 open in a new tab.");
    await expect(context).toHaveText("# Terminal");
    await expect(context).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    const colors = await Promise.all([added, deleted, context].map(line => line.evaluate(element => getComputedStyle(element).backgroundColor)));
    expect(new Set(colors).size).toBe(3);
  });

  test("the header's tabs and segmented controls use the UI font, as the buttons beside them do", async ({ page }) => {
    await openFile(page, "pr=639&path=docs/terminal.md");
    const fonts = await page.evaluate(() => ["#pr-tab-conversation", "#pr-tab-file", "#view-rendered", "#wrap-toggle", "#pr-view-github", ".pr-file-count"]
      .map(selector => getComputedStyle(document.querySelector(selector)!).fontFamily));
    expect(fonts[0]).toMatch(/^Inter\b/);
    expect(new Set(fonts.slice(0, 4)).size).toBe(1);
    expect(fonts[5]).toBe(fonts[0]);
  });

  test("the chosen segment's ring keeps every segment's width, and other previews keep the plain chooser", async ({ page }) => {
    await openFile(page, "pr=639&path=docs/terminal.md");
    const widths = () => page.evaluate(() => ["#view-rendered", "#view-source", "#view-diff"].map(selector => document.querySelector(selector)!.getBoundingClientRect().width));
    const ring = () => page.locator("#view-control .view-segment.is-active").evaluate(element => getComputedStyle(element).boxShadow);
    await chooseMode(page, "rendered");
    const before = await widths();
    expect(await ring()).toContain("inset");
    await chooseMode(page, "source");
    expect(await widths()).toEqual(before);
    // A workspace document (not a pull request): the chooser as it was.
    await page.goto("/");
    await expect(page.locator("#view-control .view-segment.is-active")).toBeVisible();
    expect(await ring()).not.toContain("inset");
  });

  test("All files opens a file the pull request leaves unchanged, without Diff", async ({ page }) => {
    await openFile(page, "pr=639&path=docs/terminal.md");
    await page.locator('[data-pr-scope-mode="all"]').click();
    const row = page.locator('#pr-scope-tree button[data-item-path="ARCHITECTURE.md"]');
    await expect(row).toBeAttached();
    await row.scrollIntoViewIfNeeded();
    await row.click();
    await expect.poll(() => param(page, "path")).toBe("ARCHITECTURE.md");
    await expect(facts(page)).toContainText("not changed by this pull request");
    await expect(page.locator("#view-diff")).toBeHidden();
    await expect(page.locator("#pr-file-nav [data-pr-file-count]")).toContainText("4 changed");
  });

  test("a direct URL reload shows the same file, revision and tab", async ({ page }) => {
    await openFile(page, "pr=639&path=docs/terminal.md&rev=base");
    await chooseMode(page, "source");
    await page.reload();
    await expect(page.locator("#pr-tab-file")).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#pr-tab-file")).toContainText("terminal.md");
    await expect(facts(page)).toContainText("(main, the base)");
    await expect(page.locator("#view-source")).toHaveAttribute("aria-checked", "true");
    await expect(page.locator("#preview pre.uatu-source-pre")).toContainText("Links printed with OSC 8 open in a new tab.");
    await expect(page.locator("#preview pre.uatu-source-pre")).not.toContainText("mermaid");
  });
});

// Chat open beside a 1440×900 window leaves the preview about 664px wide:
// the file view's bar folds as on touch, the eyebrow goes and Files changed
// reads Files, so the document isn't pushed down by rows of controls.
test.describe("desktop, a narrow preview beside Chat", () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  test.beforeEach(async ({ page, request }) => {
    await resetGithub(page, request);
  });

  test("the bar folds to the chooser, the threads' count and File details; title, file steps and Review stay", async ({ page }, testInfo) => {
    await openFile(page, "pr=639&path=docs/terminal.md");
    await chooseMode(page, "rendered");
    const more = page.getByRole("button", { name: "File details" });
    // Wide: everything shows but the layout chooser, which File details
    // holds.
    await expect(more).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator(".pr-file-threads")).toContainText("1 thread on this file");
    await expect(facts(page).locator(".pr-file-facts-text")).toBeVisible();
    await expect(page.locator(".uatu-layout-toolbar")).toBeHidden();
    await openChatPanel(page);
    await expect(page.locator(".preview-shell")).toHaveAttribute("data-pr-narrow", "");
    await expect(more).toBeVisible();
    await expect(more).toHaveAttribute("aria-expanded", "false");
    for (const hidden of [facts(page).locator(".pr-file-facts-text"), page.locator('[data-pr-file-rev="base"]'), page.locator(".uatu-layout-toolbar"), page.locator(".pr-file-threads-text"), page.locator(".preview-heading .eyebrow")]) {
      await expect(hidden).toBeHidden();
    }
    for (const kept of [page.locator("#preview-title"), page.locator("#pr-file-nav [data-pr-file-count]"), page.locator("#pr-view-review button"), page.locator("[data-pr-file-show-threads]")]) {
      await expect(kept).toBeVisible();
    }
    expect(await page.locator("#pr-tab-files").evaluate(element => (element as HTMLElement).innerText.replace(/\s+/g, " ").trim())).toBe("Files 4");
    // The tabs row is one line, and the document starts in the top third.
    const tops = await page.locator("#pr-view-control, #pr-file-nav, #pr-view-review, #preview-action-bar").evaluateAll(elements => elements.map(element => Math.round(element.getBoundingClientRect().top)));
    expect(Math.max(...tops) - Math.min(...tops)).toBeLessThan(8);
    await expect(page.locator("#preview h1", { hasText: "Terminal" })).toBeVisible();
    expect(await page.locator("#preview h1").evaluate(element => element.getBoundingClientRect().top)).toBeLessThan(270);
    await captureScreenshot(page, testInfo, "pr-file-narrow-desktop");

    await more.click();
    await expect(facts(page).locator(".pr-file-facts-text")).toBeVisible();
    await expect(page.locator('[data-pr-file-rev="base"]')).toBeVisible();
    await expect(page.locator(".uatu-layout-toolbar")).toBeVisible();
    await expect(page.locator(".pr-file-threads")).toContainText("1 thread on this file");
    await more.click();

    // Base shows its badge here too.
    await page.goto("/?pr=639&path=docs/terminal.md&rev=base");
    await expect(page.locator(".pr-file-bar .pr-file-rev-badge")).toBeVisible();
  });
});

test.describe("head not fetched", () => {
  test.beforeEach(async ({ page, request }) => {
    await resetGithub(page, request, "head-not-fetched");
  });

  test("the consent card fetches nothing until Fetch, then shows the file", async ({ page }, testInfo) => {
    await page.goto("/?pr=639&path=docs/terminal.md");
    const card = page.locator("#preview .pr-fetch-card");
    await expect(card).toBeVisible();
    await expect(card).toContainText("refs/uatu/pull/639/head");
    await expect(card.locator("[data-pr-file-show-diff]")).toBeVisible();
    await captureScreenshot(page, testInfo, "pr-file-consent-card");

    await card.locator("[data-pr-file-fetch]").click();
    await expect(card).toHaveCount(0);
    await expect(page.locator("#preview h1", { hasText: "Terminal" })).toBeVisible();
    await expect(facts(page)).toContainText(`at ${HEAD} (PR head)`);
  });
});

for (const [size, device] of [["desktop", { viewport: { width: 1440, height: 900 } }], ["phone", PORTRAIT]] as const) {
  test.describe(`no credential, ${size}`, () => {
    test.use(device);

    test("a file read without a credential shows the pull request view's connect card, and no view chooser with nothing to switch", async ({ page, request }) => {
      if (size === "phone") await resetTouchGithub(page, request);
      else await resetGithub(page, request);
      // The pull request's detail is read; its file's read is refused for
      // want of a credential, the way the no-credential scenario answers.
      await page.route(/\/api\/github\/pull-request\/file\?/, route => route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "GitHub isn't connected for this workspace." }) }));
      await page.goto("/?pr=639&path=docs/terminal.md");
      const card = page.locator("#preview .gh-connect").filter({ visible: true });
      await expect(card).toHaveCount(1);
      await expect(card).toContainText("Connect GitHub to review pull requests here");
      // Outside a Hub its action is the gh sign-in (inside one, Settings → Credentials).
      await expect(card).toContainText("gh auth login");
      await expect(page.locator("#preview")).not.toContainText("Couldn't read this file");
      await expect(page.locator("#view-control")).toBeHidden();
    });
  });
}

// The branch's own pull request on the real service over the transport fake
// (#42, tests/e2e/pull-request-helpers.ts): the facts line compares the PR
// head's file with the checkout, and a head that moves on GitHub says so.
test.describe("the branch's own pull request", () => {
  test.beforeEach(async ({ page, request }) => {
    await standardBeforeEach(page, request);
  });

  test("a renamed file reads its old path on Base but keeps the head path in navigation", async ({ page, request }) => {
    await ownPullRequest(page, request, { files: ["renamed.md"], rename: { from: "README.md", to: "renamed.md" } });
    await openFile(page, "pr=42&path=renamed.md");
    await chooseMode(page, "rendered");
    await expect(page.locator("#preview h1").first()).toHaveText("Uatu");
    await page.locator('[data-pr-file-rev="base"]').click();
    await expect(facts(page)).toContainText("(main, the base)");
    await expect(page.locator("#preview h1").first()).toHaveText("Uatu");
    expect(param(page, "path")).toBe("renamed.md");
    await page.reload();
    await expect(page.locator("#preview h1").first()).toHaveText("Uatu");
    await page.locator('[data-pr-file-rev="head"]').click();
    await expect(facts(page)).toContainText("(PR head)");
    await expect(page.locator("#preview h1").first()).toHaveText("Uatu");
  });

  test("a linked LFS image shows its pointer until Reload reads a real image", async ({ page, request }) => {
    const digest = "a".repeat(64);
    const { head } = await ownPullRequest(page, request, {
      files: ["guide.md", "diagram.svg"],
      commit: {
        "guide.md": "[Open diagram](./diagram.svg)\n",
        "diagram.svg": `version https://git-lfs.github.com/spec/v1\noid sha256:${digest}\nsize 12345\n`,
      },
    });
    const blobs: string[] = [];
    page.on("request", request => {
      if (request.url().includes("/api/github/pr-blob/")) blobs.push(request.url());
    });
    await openFile(page, "pr=42&path=guide.md");
    await chooseMode(page, "rendered");
    await page.locator("#preview a", { hasText: "Open diagram" }).click();
    const source = page.locator("#preview pre.uatu-source-pre");
    await expect(source).toContainText(`oid sha256:${digest}`);
    await expect(facts(page)).toContainText("Stored in Git LFS: this is its pointer.");
    await expect(page.locator("#preview img")).toHaveCount(0);
    expect(blobs).toEqual([]);

    const next = await pushPullRequestHead(request, {
      "diagram.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="24"><rect width="48" height="24"/></svg>',
    });
    await refreshPullRequest(page);
    const reload = facts(page).locator("[data-pr-file-reload]");
    await expect(reload).toBeVisible();
    await expect(facts(page)).toContainText(`at ${head.slice(0, 7)} (PR head)`);
    await expect(source).toContainText(`oid sha256:${digest}`);
    await reload.click();
    await page.locator("[data-pr-file-fetch]").click();
    const image = page.locator("#preview .image-preview img");
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(48);
    await expect(facts(page)).toContainText(`at ${next.slice(0, 7)} (PR head)`);
    await expect(facts(page)).not.toContainText("Stored in Git LFS");
  });

  test("PR HTML is readable as source and diff, never a rendered page", async ({ page, request }) => {
    await ownPullRequest(page, request, { files: ["sample.html"], commit: { "sample.html": "<h1>PR HTML</h1>\n<script>window.fromPR = true</script>\n" } });
    await openFile(page, "pr=42&path=sample.html");
    await expect(page.locator("#preview pre.uatu-source-pre")).toContainText("<h1>PR HTML</h1>");
    await expect(page.locator("#view-source")).toHaveAttribute("aria-checked", "true");
    await expect(page.locator("#view-rendered")).toBeHidden();
    await expect(page.locator("#preview iframe, #preview h1, #preview script")).toHaveCount(0);
    await chooseMode(page, "diff");
    await expect(page.locator("#preview diffs-container").first()).toBeVisible();
  });

  test("Same as your checkout, then the new-commits notice when GitHub's head moves; Reload asks to fetch it", async ({ page, request }, testInfo) => {
    await ownPullRequest(page, request);
    await openFile(page, "pr=42&path=feature.md");
    await chooseMode(page, "rendered");
    await expect(page.locator("#preview")).toContainText("Committed branch change.");
    await expect(facts(page)).toContainText("Same as your checkout");
    await expect(facts(page).locator("[data-pr-file-open-local]")).toHaveText("Open in workspace");

    const head = await pushPullRequestHead(request, { "feature.md": "# Feature\n\nCommitted branch change.\n\nMore work on GitHub.\n" });
    await refreshPullRequest(page);
    const notice = facts(page).locator('[role="status"]');
    await expect(notice).toContainText("#42 has new commits since this file was read.");
    await expect(facts(page)).not.toContainText(head.slice(0, 7));
    // The file read before stays until Reload.
    await expect(page.locator("#preview")).not.toContainText("More work on GitHub.");
    await captureScreenshot(page, testInfo, "pr-file-new-commits");

    // The new head isn't local: Reload asks before fetching it.
    await notice.locator("[data-pr-file-reload]").click();
    const card = page.locator("#preview .pr-fetch-card");
    await expect(card).toBeVisible();
    await card.locator("[data-pr-file-fetch]").click();
    await expect(card).toHaveCount(0);
    await expect(page.locator("#preview")).toContainText("More work on GitHub.");
    await expect(facts(page)).toContainText(`at ${head.slice(0, 7)} (PR head)`);
    // The checkout is now behind the head.
    const checkout = execFileSync("git", ["rev-parse", "--short=7", "HEAD"], { cwd: workspaceRoot(), encoding: "utf8" }).trim();
    await expect(facts(page)).toContainText(new RegExp(`Your checkout differs \\(checkout at ${checkout}[0-9a-f]*\\); showing the PR head\\.`));
  });

  test("a checkout ahead of the head, or with local edits, differs; Open your copy opens the workspace file", async ({ page, request }) => {
    await ownPullRequest(page, request);
    // Local edits on the PR head.
    await fs.writeFile(workspacePath("feature.md"), "# Feature\n\nCommitted branch change.\n\nA local edit.\n", "utf8");
    // Wait for the session's source reader, not just the filesystem write.
    await expect.poll(async () => {
      const response = await request.get("/api/document", { params: { id: await fs.realpath(workspacePath("feature.md")), view: "source" } });
      return response.ok() ? (await response.json()).html : "";
    }).toContain("A local edit.");
    await openFile(page, "pr=42&path=feature.md");
    await chooseMode(page, "rendered");
    await expect(facts(page)).toContainText("Your checkout differs (local edits); showing the PR head.");
    await expect(page.locator("#preview")).not.toContainText("A local edit.");

    // Committed: the checkout is ahead of the head.
    const git = (...args: string[]) => execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: workspaceRoot(), encoding: "utf8" }).trim();
    git("commit", "--quiet", "-am", "local work");
    const checkout = git("rev-parse", "--short=7", "HEAD");
    // Once the session's Git data has the new commit, a fresh view compares.
    await expect.poll(async () => JSON.stringify(await (await request.get("/api/state")).json())).toContain(checkout);
    await page.reload();
    await chooseMode(page, "rendered");
    await expect(facts(page)).toContainText(new RegExp(`Your checkout differs \\(checkout at ${checkout}[0-9a-f]*\\); showing the PR head\\.`));

    await facts(page).locator("[data-pr-file-open-local]").click();
    await expect(page.locator("#preview-path")).toHaveText("feature.md");
    await expect(page.locator("#preview")).toContainText("A local edit.");
  });
});

test.describe("touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("the file view is the Preview tab, and its controls are at least 44px", async ({ page, request }) => {
    await request.post("/__e2e/reset", { data: { git: true, github: true } });
    await page.goto("/");
    await page.evaluate(() => { try { window.localStorage.clear(); } catch { /* best-effort */ } });
    await page.goto("/?pr=639&path=docs/terminal.md");
    await expect(page.locator("#touch-tab-preview")).toHaveAttribute("aria-selected", "true");
    await expect(facts(page)).toContainText(`at ${HEAD} (PR head)`);
    await expect(page.locator("#pr-file-nav [data-pr-file-count]")).toBeVisible();
    await expect(page.locator("#view-rendered")).toBeVisible();
    await expect(page.locator("#view-menu-button")).toBeHidden();

    const misses = await page.evaluate(() => {
      const selectors = ["#pr-file-nav button", "#view-control .view-segment:not([hidden])", "[data-pr-file-rev]", "[data-pr-file-show-threads]"];
      const out: string[] = [];
      for (const selector of selectors) {
        for (const element of document.querySelectorAll<HTMLElement>(selector)) {
          element.scrollIntoView({ block: "nearest" });
          const box = element.getBoundingClientRect();
          if (box.width === 0) continue;
          const name = `${selector} "${element.textContent!.trim().slice(0, 16)}"`;
          if (box.height < 43.5 || box.width < 43.5) out.push(`${name} is ${Math.round(box.width)}×${Math.round(box.height)}`);
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          if (!(hit === element || element.contains(hit))) out.push(`${name} is covered by ${hit?.tagName.toLowerCase()}`);
        }
      }
      return out;
    });
    expect(misses).toEqual([]);
  });

  test("Diff on a phone: the first code line starts high, the pinned header keeps the file's name whole, and the hint shows once", async ({ page, request }, testInfo) => {
    await resetTouchGithub(page, request);
    await page.goto("/?pr=639&path=docs/terminal.md");
    await page.locator("#view-diff").click();
    const header = page.locator('.pr-file-header[data-file-header="docs/terminal.md"]');
    await expect(header).toBeVisible();
    // The first visit says how to comment, once; no counts row repeats the
    // file's header and the file bar.
    const hint = page.locator("#preview .pr-review-hint");
    await expect(hint).toContainText("Tap a line to comment on it.");
    await expect(page.locator("#preview [data-pr-files-summary]")).toBeHidden();
    await expect(facts(page)).toContainText(/against main@\S+/);
    const name = header.locator(".pr-file-name");
    await expect(name).toHaveText("terminal.md");
    expect(await name.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await expect(header.locator("[data-file-comment] .pr-file-action-label")).toBeVisible();
    await captureScreenshot(page, testInfo, "pr-file-touch-diff-hint");

    await hint.getByRole("button", { name: "Hide how to comment" }).click();
    await expect(hint).toBeHidden();
    await expect(page.locator("#preview [data-pr-files-toolbar]")).toBeHidden();
    const firstLine = () => page.locator('.pr-file[data-file-path="docs/terminal.md"] diffs-container [data-column-number="1"]').first().evaluate(element => element.getBoundingClientRect().top);
    // Under a third of the screen before the first code line (it was 315px).
    expect(await firstLine()).toBeLessThanOrEqual(270);
    await captureScreenshot(page, testInfo, "pr-file-touch-diff");
    // Folded for good on this device: a reload shows no hint and no icon.
    await page.reload();
    await expect(header).toBeVisible();
    await expect(page.locator("#preview [data-pr-files-toolbar]")).toBeHidden();

    // Files changed, where the header also holds View: icons only, so the
    // name stays whole; the hint's ? is there to open it again.
    await page.goto("/?pr=639&tab=files");
    const filesHeader = page.locator('#pr-panel-files .pr-file-header[data-file-header="docs/terminal.md"]');
    await expect(filesHeader).toBeVisible();
    const filesName = filesHeader.locator(".pr-file-name");
    expect(await filesName.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await expectTouchTarget(filesHeader.locator("[data-file-comment]"), "Comment on a line in docs/terminal.md");
    await expectTouchTarget(filesHeader.locator("[data-file-view]"), "View docs/terminal.md at the pull request's head");
    await expect(page.locator("#pr-panel-files .pr-review-hint").getByRole("button", { name: "How to comment" })).toBeVisible();
  });

  test("the bar folds to one row, so the document starts high; File details unfolds the revision, the threads and the layout", async ({ page, request }, testInfo) => {
    await request.post("/__e2e/reset", { data: { git: true, github: true } });
    await page.goto("/");
    await page.evaluate(() => { try { window.localStorage.clear(); } catch { /* best-effort */ } });
    await page.goto("/?pr=639&path=docs/terminal.md");
    await expect(page.locator("#preview h1", { hasText: "Terminal" })).toBeVisible();
    const top = () => page.locator("#preview").evaluate(element => element.getBoundingClientRect().top);
    // Folded: the chooser, the threads' count and File details on one row;
    // the document starts within 220px of the top of an 844px phone.
    expect(await top()).toBeLessThanOrEqual(220);
    const more = page.getByRole("button", { name: "File details" });
    const count = page.locator("[data-pr-file-show-threads]");
    await expect(more).toHaveAttribute("aria-expanded", "false");
    const shown = (control: typeof count) => control.evaluate(element => (element as HTMLElement).innerText.trim());
    await expect.poll(() => shown(count)).toBe("💬1");
    await expect(count).toHaveAccessibleName("Show in Diff (1 thread on this file)");
    for (const hidden of [facts(page).locator(".pr-file-facts-text"), page.locator('[data-pr-file-rev="base"]'), page.locator(".uatu-layout-toolbar")]) {
      await expect(hidden).toBeHidden();
    }
    const rowTop = await page.locator("#view-rendered").evaluate(element => element.getBoundingClientRect().top);
    // The top strip keeps "Viewing #639" whole (the branch in Back is what
    // shortens), and the title keeps the file's name whole on one line (the
    // directory is what shortens).
    const strip = page.locator("#viewing-strip-preview .viewing-label");
    await expect(strip).toHaveText("Viewing #639");
    expect(await strip.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    const name = page.locator("#preview-title .pr-title-name");
    await expect(name).toHaveText("terminal.md");
    expect(await name.evaluate(element => element.getClientRects().length === 1 && element.getBoundingClientRect().height < 30)).toBe(true);
    await expect(page.locator("#preview-title")).toHaveText("docs/terminal.md");
    // The block's 💬 marker is beside its text on a phone too.
    await expect(page.locator("#preview .pr-block-thread")).toBeVisible();
    expect(await markerOverlapsText(page)).toBe(false);
    for (const control of [count, more]) {
      await expectTouchTarget(control, await control.getAttribute("aria-label") ?? "");
      expect(Math.abs(await control.evaluate(element => element.getBoundingClientRect().top) - rowTop)).toBeLessThan(8);
    }
    await captureScreenshot(page, testInfo, "pr-file-touch-folded");

    await more.click();
    await expect(more).toHaveAttribute("aria-expanded", "true");
    await expect(facts(page).locator(".pr-file-facts-text")).toBeVisible();
    await expect(page.locator(".pr-file-threads")).toContainText("1 thread on this file");
    await expect.poll(() => shown(count)).toBe("Show in Diff");
    for (const control of [page.locator('[data-pr-file-rev="base"]'), page.locator(".uatu-layout-toolbar [data-layout-value='split-h']")]) {
      await expectTouchTarget(control, await control.innerText());
    }
    await page.evaluate(() => window.scrollTo(0, 0));
    await captureScreenshot(page, testInfo, "pr-file-touch-details");
    // Unfolded stays unfolded on the next file.
    await page.locator('#pr-file-nav [data-pr-file-direction="next"]').click();
    await expect.poll(() => param(page, "path")).toBe("src/terminal/links.test.ts");
    await expect(more).toHaveAttribute("aria-expanded", "true");
    await more.click();
    await expect(facts(page).locator(".pr-file-facts-text")).toBeHidden();
  });

  test("Source's marked line takes a tap 44px tall without a taller line, and opens its thread in Diff", async ({ page, request }) => {
    await request.post("/__e2e/reset", { data: { git: true, github: true } });
    await page.goto("/");
    await page.evaluate(() => { try { window.localStorage.clear(); } catch { /* best-effort */ } });
    await page.goto("/?pr=639&path=docs/terminal.md");
    await page.locator("#view-source").click();
    const line = page.locator('#preview .uatu-cl.has-pr-thread[data-ln="3"]');
    await expect(line).toBeVisible();
    const neighbour = page.locator('#preview .uatu-cl[data-ln="2"]');
    await expect(neighbour).toBeVisible();
    const box = (await line.boundingBox())!;
    const plain = (await neighbour.boundingBox())!;
    // The line is as tall as its neighbours; its target reaches 44px.
    expect(Math.abs(box.height - plain.height)).toBeLessThan(1);
    const hits = await line.evaluate(element => {
      const box = element.getBoundingClientRect();
      const middle = box.top + box.height / 2;
      return [-21, -12, 0, 12, 21].map(offset => {
        const hit = document.elementFromPoint(box.left + box.width / 2, middle + offset);
        return hit === element || element.contains(hit);
      });
    });
    expect(hits).toEqual([true, true, true, true, true]);
    // A tap just below the line, over line 4, opens line 3's thread.
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height + 10);
    await expect(page.locator("#view-diff")).toHaveAttribute("aria-checked", "true");
    await expect(page.locator('#preview [data-thread-id="thread-639-docs"]')).toBeVisible();
  });

  test("a link to a file that waits for Git data still brings the Preview tab forward when it opens", async ({ page, request }) => {
    await resetTouchGithub(page, request);
    // The reader was on Files.
    await page.locator("#touch-tab-files").click();
    await expect(page.locator("#touch-tab-files")).toHaveAttribute("aria-selected", "true");
    // The session has not collected Git data yet when the link arrives:
    // the first state answer names no repository, the live stream's then
    // does.
    let held = false;
    await page.route(/\/api\/state(\?|$)/, async route => {
      if (held) return route.continue();
      held = true;
      const response = await route.fetch();
      const body = await response.json() as Record<string, unknown>;
      await route.fulfill({ response, json: { ...body, repositories: [], repositoryState: { status: "pending", generation: 0 } } });
    });
    await page.goto("/?pr=639&path=docs/terminal.md");
    await expect(page.locator("#preview h1", { hasText: "Terminal" })).toBeVisible();
    expect(held).toBe(true);
    await expect(page.locator("#touch-tab-preview")).toHaveAttribute("aria-selected", "true");
  });

  test("two marked Source lines side by side: each takes the taps within its own bounds", async ({ page, request }) => {
    await resetTouchGithub(page, request);
    // Line 3 holds #639's thread; a pending comment of the reviewer's
    // marks line 4 below it.
    await addPendingComment(page, 639, "docs/terminal.md", 4);
    await page.goto("/?pr=639&path=docs/terminal.md");
    await page.locator("#view-source").click();
    const upper = page.locator('#preview .uatu-cl.has-pr-thread[data-ln="3"]');
    const lower = page.locator('#preview .uatu-cl.has-pr-thread.has-pr-pending[data-ln="4"]');
    await expect(upper).toBeVisible();
    await expect(lower).toBeVisible();
    // Every point of a marked line is its own, the edge beside the other
    // included; the bands still reach the plain lines beyond them.
    const owner = (y: number) => page.evaluate(y => {
      const line = document.querySelector<HTMLElement>('#preview .uatu-cl[data-ln="3"]')!;
      const hit = document.elementFromPoint(line.getBoundingClientRect().left + line.getBoundingClientRect().width / 2, y);
      return hit?.closest<HTMLElement>(".uatu-cl")?.dataset.ln ?? null;
    }, y);
    const a = (await upper.boundingBox())!;
    const b = (await lower.boundingBox())!;
    for (const offset of [1, a.height / 2, a.height - 1]) expect(await owner(a.y + offset)).toBe("3");
    for (const offset of [1, b.height / 2, b.height - 1]) expect(await owner(b.y + offset)).toBe("4");
    expect(await owner(a.y - 10)).toBe("3");
    expect(await owner(b.y + b.height + 10)).toBe("4");
    // A tap in the lower part of line 3 opens line 3's thread.
    await page.touchscreen.tap(a.x + a.width / 2, a.y + a.height - 2);
    await expect(page.locator("#view-diff")).toHaveAttribute("aria-checked", "true");
    await expect(page.locator('#preview [data-thread-id="thread-639-docs"]')).toBeVisible();
  });

  test("the title row's number opens Conversation in one tap, and Back returns to the file", async ({ page, request }) => {
    await request.post("/__e2e/reset", { data: { git: true, github: true } });
    await page.goto("/");
    await page.evaluate(() => { try { window.localStorage.clear(); } catch { /* best-effort */ } });
    await page.goto("/?pr=639&path=docs/terminal.md");
    await expect(page.locator("#preview h1", { hasText: "Terminal" })).toBeVisible();
    const top = await page.locator("#preview").evaluate(element => element.getBoundingClientRect().top);
    const number = page.getByRole("button", { name: "#639: Conversation" });
    await expectTouchTarget(number, "#639");
    // It takes no height of its own: the document starts where it did.
    expect(top).toBeLessThanOrEqual(220);
    await number.tap();
    await expect(page.locator("#pr-tab-conversation")).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#pr-tab-conversation")).toBeFocused();
    await expect.poll(() => param(page, "path")).toBeNull();
    await expect(page.locator("#pr-panel-conversation")).toBeVisible();
    await page.goBack();
    await expect.poll(() => param(page, "path")).toBe("docs/terminal.md");
    await expect(page.locator("#preview h1", { hasText: "Terminal" })).toBeVisible();
  });

  test("two-digit counts: nothing scrolls sideways, the file's name stays whole, and Finish review keeps its count", async ({ page, request }, testInfo) => {
    await resetTouchGithub(page, request);
    // Eleven threads (ten from a submitted review) and ten pending comments
    // on docs/terminal.md.
    for (let line = 1; line <= 10; line += 1) await addPendingComment(page, 639, "docs/terminal.md", line);
    await submitReview(page, 639);
    for (let line = 1; line <= 10; line += 1) await addPendingComment(page, 639, "docs/terminal.md", line);
    const finish = reviewButton(page);
    const box = (locator: typeof finish) => locator.evaluate(element => { const rect = element.getBoundingClientRect(); return { left: rect.left, right: rect.right, top: rect.top }; });
    // The count shows whole; where the row is short of room "review" goes,
    // never past the screen's edge.
    const finishFits = async (neighbour: typeof finish) => {
      await expect(finish).toHaveAccessibleName("Finish review (10)");
      await expect(finish.locator(".pr-header-review-count")).toHaveText("✎ 10");
      expect(await finish.locator(".pr-header-review-count").evaluate(element => {
        const count = element.getBoundingClientRect();
        const label = element.parentElement!.getBoundingClientRect();
        return count.top >= label.top - 0.5 && count.bottom <= label.bottom + 0.5 && count.right <= label.right + 0.5;
      })).toBe(true);
      const own = await box(finish);
      expect(own.right).toBeLessThanOrEqual(390);
      expect(own.left).toBeGreaterThanOrEqual((await box(neighbour)).right);
    };
    const wholeName = (locator: typeof finish) => locator.evaluate(element => element.scrollWidth <= element.clientWidth + 1);

    await page.goto("/?pr=639&path=docs/terminal.md");
    await page.locator("#view-diff").click();
    const header = page.locator('.pr-file-header[data-file-header="docs/terminal.md"]');
    await expect(header).toBeVisible();
    await expect(header.locator(".gh-count-pending")).toHaveText(/✎ 10/);
    await expect(header.locator(".pr-file-name")).toHaveText("terminal.md");
    expect(await wholeName(header.locator(".pr-file-name"))).toBe(true);
    // The facts that don't fit go whole, the line counts first: none shows cut.
    expect(await header.locator(".pr-file-facts-row > :not([hidden])").evaluateAll(elements => elements.filter(element => {
      const box = element.getBoundingClientRect();
      const row = element.parentElement!.getBoundingClientRect();
      return box.width > 0 && box.top < row.bottom && (box.left < row.left - 0.5 || box.right > row.right + 0.5);
    }).length)).toBe(0);
    await finishFits(page.locator('#pr-file-nav [data-pr-file-direction="next"]'));
    expect(await pageWidth(page)).toBeLessThanOrEqual(390);
    await captureScreenshot(page, testInfo, "pr-file-touch-two-digit-diff");

    // Rendered, folded: the chooser, 💬 21 and File details on one row.
    await page.locator("#view-rendered").click();
    await expect(page.locator("#preview h1", { hasText: "Terminal" })).toBeVisible();
    const more = page.getByRole("button", { name: "File details" });
    const rowTop = await page.locator("#view-rendered").evaluate(element => element.getBoundingClientRect().top);
    expect(Math.abs((await box(more)).top - rowTop)).toBeLessThan(8);
    expect(await page.locator("#preview").evaluate(element => element.getBoundingClientRect().top)).toBeLessThanOrEqual(220);
    expect(await pageWidth(page)).toBeLessThanOrEqual(390);
    // Unfolded, the threads' note stays inside its border, named by what it
    // shows.
    await more.click();
    const note = page.locator(".pr-file-threads");
    await expect(note).toHaveAccessibleName("11 threads · 10 pending on this file");
    expect(await note.evaluate(element => {
      const box = element.getBoundingClientRect();
      const text = element.querySelector(".pr-file-threads-text")!.getBoundingClientRect();
      return text.top >= box.top && text.bottom <= box.bottom;
    })).toBe(true);
    await page.evaluate(() => window.scrollTo(0, 0));
    await captureScreenshot(page, testInfo, "pr-file-touch-two-digit-details");
    await more.click();

    // Base, folded: the Base badge, and ⋯ still on the chooser's row.
    await page.goto("/?pr=639&path=docs/terminal.md&rev=base");
    await expect(page.locator(".pr-file-bar .pr-file-rev-badge")).toBeVisible();
    const baseRowTop = await page.locator("#view-rendered").evaluate(element => element.getBoundingClientRect().top);
    expect(Math.abs((await box(more)).top - baseRowTop)).toBeLessThan(8);
    expect(await pageWidth(page)).toBeLessThanOrEqual(390);
    await captureScreenshot(page, testInfo, "pr-file-touch-two-digit-base");

    // Files changed: Finish review clear of Jump to file, every file's
    // name whole.
    await page.goto("/?pr=639&tab=files");
    await expect(page.locator("#pr-panel-files diffs-container").first()).toBeVisible();
    await finishFits(page.locator("#pr-tab-files"));
    expect((await box(finish)).right).toBeLessThanOrEqual((await box(page.locator("#pr-view-jump"))).left);
    for (const name of await page.locator("#pr-panel-files .pr-file-name").all()) expect(await wholeName(name)).toBe(true);
    expect(await pageWidth(page)).toBeLessThanOrEqual(390);
    await captureScreenshot(page, testInfo, "pr-files-touch-two-digit");
  });

  test("folded on Base, a Base badge stays beside the chooser; the document still starts within 220px", async ({ page, request }, testInfo) => {
    await request.post("/__e2e/reset", { data: { git: true, github: true } });
    await page.goto("/");
    await page.evaluate(() => { try { window.localStorage.clear(); } catch { /* best-effort */ } });
    await page.goto("/?pr=639&path=docs/terminal.md&rev=base");
    await expect(page.locator("#preview p", { hasText: "Links printed with OSC 8 open in a new tab." })).toBeVisible();
    const badge = page.locator(".pr-file-bar .pr-file-rev-badge");
    await expect(badge).toBeVisible();
    await expect(badge).toHaveText(/^Base×? revision: the file on main before the pull request\. Show the PR head$/);
    await expect(badge).toHaveAccessibleName("Base revision: the file on main before the pull request. Show the PR head");
    // One short word on the chooser's row (the rest is for screen readers).
    const rowBottom = await page.locator("#view-rendered").evaluate(element => element.getBoundingClientRect().bottom);
    const badgeBox = await badge.boundingBox();
    expect(badgeBox!.width).toBeLessThan(80);
    expect(badgeBox!.y).toBeLessThan(rowBottom);
    await expectTouchTarget(badge, "Base badge");
    expect(await page.locator("#preview").evaluate(element => element.getBoundingClientRect().top)).toBeLessThanOrEqual(220);
    await captureScreenshot(page, testInfo, "pr-file-touch-base-badge");
    // One tap on the badge goes back to the head.
    await badge.click();
    await expect.poll(() => param(page, "rev")).toBeNull();
    await expect(badge).toHaveCount(0);
    await expect(page.locator("#preview svg").first()).toBeVisible();
    await page.goto("/?pr=639&path=docs/terminal.md&rev=base");
    await expect(badge).toBeVisible();

    // File details holds Head / Base; the badge gives way to it there.
    await page.getByRole("button", { name: "File details" }).click();
    await expect(page.locator('[data-pr-file-rev="base"]')).toHaveAttribute("aria-checked", "true");
    await expect(badge).toBeHidden();
    await page.locator('[data-pr-file-rev="head"]').click();
    await expect.poll(() => param(page, "rev")).toBeNull();
    await page.getByRole("button", { name: "File details" }).click();
    await expect(badge).toHaveCount(0);
  });

  test("folded on a file the pull request deletes, the Base badge only says so: there is no head to go back to", async ({ page, request }) => {
    await request.post("/__e2e/reset", { data: { git: true, github: true } });
    await page.goto("/");
    await page.evaluate(() => { try { window.localStorage.clear(); } catch { /* best-effort */ } });
    // #639 deletes docs/terminal.md, as its detail says it.
    await page.route(/\/api\/github\/pull-request\?/, async route => {
      const answer = await route.fetch();
      const detail = await answer.json() as { files: { path: string; status: string }[] };
      for (const file of detail.files) if (file.path === "docs/terminal.md") file.status = "removed";
      await route.fulfill({ response: answer, json: detail });
    });
    await page.goto("/?pr=639&path=docs/terminal.md");
    await expect(page.locator(".pr-file-bar [data-pr-file-facts]")).toContainText("deleted by this pull request");
    const badge = page.locator(".pr-file-bar .pr-file-rev-badge");
    await expect(badge).toBeVisible();
    await expect(badge).toHaveText(/^Base revision: deleted by this pull request, so only the file on main before it exists$/);
    await expect(badge).not.toHaveAttribute("data-pr-file-to-head");
    await expect(page.locator(".pr-file-bar").getByRole("button", { name: /Show the PR head/ })).toHaveCount(0);
    expect(await badge.evaluate(element => element.tagName)).toBe("SPAN");
    await expect(page.locator(".pr-file-bar .pr-file-rev-badge-close")).toHaveCount(0);
  });
});

// The rest of the ux-loop file view probe (fv-checks), with real clicks and
// keys: the mode kept across ‹ › in Diff, the counter's Jump to file, View
// file from Files changed, a relative link, Source's Wrap, and no page
// errors on the way.
test.describe("desktop, moving between files", () => {
  test.beforeEach(async ({ page, request }) => {
    await resetGithub(page, request);
  });

  test("Diff is kept across › and Back / Forward, and a reload lands on the file view in Diff", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await openFile(page, "pr=639&path=docs/terminal.md");
    await chooseMode(page, "diff");
    const next = page.locator('#pr-file-nav [data-pr-file-direction="next"]');
    await next.click();
    await expect.poll(() => param(page, "path")).toBe("src/terminal/links.test.ts");
    await expect(page.locator("#view-diff")).toHaveAttribute("aria-checked", "true");
    await expect(page.locator('#preview .pr-file[data-file-path="src/terminal/links.test.ts"]')).toHaveCount(1);
    await expect(next).toBeFocused();
    await next.click();
    await expect.poll(() => param(page, "path")).toBe("src/terminal/links.ts");
    await page.goBack();
    await expect.poll(() => param(page, "path")).toBe("src/terminal/links.test.ts");
    await page.goForward();
    await expect.poll(() => param(page, "path")).toBe("src/terminal/links.ts");
    await expect(page.locator("#pr-file-nav [data-pr-file-count]")).toContainText("4 of 4");
    await page.reload();
    await expect(page.locator("#pr-tab-file")).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#view-diff")).toHaveAttribute("aria-checked", "true");
    await expect(page.locator('#preview .pr-file[data-file-path="src/terminal/links.ts"]')).toHaveCount(1);
    expect(errors).toEqual([]);
  });

  test("the counter opens Jump to file: Escape gives focus back to it, and a pick opens that file", async ({ page }) => {
    await openFile(page, "pr=639&path=src/terminal/links.ts");
    const counter = page.locator("#pr-file-nav [data-pr-file-count]");
    await counter.click();
    const dialog = page.locator(".pr-jump-dialog[open]");
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(counter).toBeFocused();
    await counter.click();
    await page.locator('.pr-jump-dialog [data-jump-path="docs/terminal.md"]').click();
    await expect.poll(() => param(page, "path")).toBe("docs/terminal.md");
    await expect(counter).toContainText("2 of 4");
  });

  test("View file from a Files changed header opens the document Rendered; leaving the file view takes its bar away", async ({ page }) => {
    await openFile(page, "pr=639&path=docs/terminal.md");
    await chooseMode(page, "diff");
    await page.locator("#pr-tab-files").click();
    const files = page.locator("#pr-panel-files");
    await expect(files.locator("[data-file-view]")).toHaveCount(4);
    await expect(page.locator(".pr-file-bar")).toHaveCount(0);
    await files.locator('[data-file-path="docs/terminal.md"] [data-file-view]').click();
    await expect.poll(() => param(page, "path")).toBe("docs/terminal.md");
    await expect(page.locator("#view-rendered")).toHaveAttribute("aria-checked", "true");
    await expect(page.locator("#preview h1", { hasText: "Terminal" })).toBeVisible();
  });

  test("a relative link opens its target's file view, and AsciiDoc renders there", async ({ page }) => {
    await openFile(page, "pr=639&path=docs/terminal.md");
    await chooseMode(page, "rendered");
    await page.locator("#preview a", { hasText: "the link rules" }).click();
    await expect.poll(() => param(page, "path")).toBe("docs/terminal-links.adoc");
    await expect(page.locator("#pr-tab-file")).toContainText("terminal-links.adoc");
    await expect(page.locator("#preview table").first()).toBeVisible();
  });

  test("Source keeps the threads bar and offers Wrap; Changed brings the scope back after All files", async ({ page }) => {
    await openFile(page, "pr=639&path=docs/terminal.md");
    await chooseMode(page, "source");
    await expect(page.locator(".pr-file-threads")).toContainText("1 thread");
    await expect(page.locator("#wrap-control")).toBeVisible();
    await page.locator('[data-pr-scope-mode="all"]').click();
    await expect(page.locator('[data-pr-scope-mode="all"]')).toHaveAttribute("aria-checked", "true");
    await expect(page.locator('#pr-scope-tree button[data-item-path="ARCHITECTURE.md"]')).toBeAttached();
    await page.locator('[data-pr-scope-mode="changed"]').click();
    await expect(page.locator('#pr-scope-tree button[data-item-path="ARCHITECTURE.md"]')).toHaveCount(0);
    await expect(page.locator('#pr-scope-tree button[data-item-path="docs/terminal.md"]')).toBeAttached();
  });
});

test.describe("head not fetched, scope", () => {
  test("the consent card leaves the scope switch, and All files still lists the tree", async ({ page, request }) => {
    await resetGithub(page, request, "head-not-fetched");
    await page.goto("/?pr=639&path=docs/terminal.md");
    await expect(page.locator("#preview .pr-fetch-card")).toBeVisible();
    await expect(page.locator('#pr-scope-switch [data-pr-scope-mode="all"]')).toBeVisible();
  });
});

test.describe("the branch's own pull request, opening the checkout", () => {
  test("Same as your checkout: Open in workspace opens the live document, without the file view's bar", async ({ page, request }) => {
    await standardBeforeEach(page, request);
    await ownPullRequest(page, request);
    await openFile(page, "pr=42&path=feature.md");
    await expect(facts(page)).toContainText("Same as your checkout");
    await facts(page).locator("[data-pr-file-open-local]").click();
    await expect(page.locator("#preview-path")).toHaveText("feature.md");
    await expect(page.locator(".pr-file-bar")).toHaveCount(0);
    await expect.poll(() => new URL(page.url()).pathname).toBe("/feature.md");
  });
});

for (const [orientation, device] of [["portrait", PORTRAIT], ["landscape", LANDSCAPE]] as const) {
  test.describe(`touch ${orientation}, from the Files tab`, () => {
    test.use(device);

    test("a row of the pull request's Files scope brings Preview forward on the file; every file view control is 44px and taken", async ({ page, request }) => {
      await resetTouchGithub(page, request);
      await page.goto("/?pr=639");
      await page.locator("#touch-tab-files").click();
      const toggle = page.locator('[data-pane-toggle="files"]');
      if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
      const row = page.locator('#pr-scope-tree button[data-item-path="docs/terminal.md"]');
      await row.scrollIntoViewIfNeeded();
      await row.tap();
      await expect.poll(() => param(page, "path")).toBe("docs/terminal.md");
      await expect(page.locator("#touch-tab-preview")).toHaveAttribute("aria-selected", "true");
      await expect(facts(page)).toContainText(`at ${HEAD} (PR head)`);
      const selectors = ["#pr-file-nav button", '#pr-view-control [data-pr-tab="files"]', "#pr-view-review button", "#view-control .view-segment:not([hidden])", "[data-pr-file-rev]", "[data-pr-file-show-threads]"];
      for (const selector of selectors) {
        for (const control of await page.locator(selector).all()) {
          if (!(await control.isVisible())) continue;
          await expectTouchTarget(control, `${selector} "${(await control.innerText()).trim().slice(0, 16)}"`);
        }
      }
    });
  });
}
