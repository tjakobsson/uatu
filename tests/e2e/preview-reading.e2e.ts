// How the Preview reads: nothing on screen moves while files are written, a
// diff says what changed, content keeps to the pane it is in, and what goes on
// beyond an edge says so.

import type { APIRequestContext, Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";

import { workspacePath } from "./config";
import { captureScreenshot } from "./evidence";
import { expect, standardBeforeEach, test } from "./fixtures";
import { expectLineAtCut } from "./overflow-helpers";
import { openTreeFile, revealTreeRow, treeRow } from "./tree-helpers";

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

const LONG = "a_line_that_goes_on_and_on ".repeat(20).trim();
const READING_DOC = [
  "# Reading", "", "Some running text that goes on for longer than a comfortable line. ".repeat(12), "",
  "```sh", `echo ${LONG}`, "```", "",
  "```sh", "echo short", "```", "",
  "```sh", "echo first", `echo ${LONG}`, "```", "",
  "- [x] Ship the gateway", "- [ ] Write the notes", "",
  `| ${Array.from({ length: 14 }, (_, i) => `Heading_number_${i}`).join(" | ")} |`,
  `|${" --- |".repeat(14)}`,
  `| ${Array.from({ length: 14 }, (_, i) => `value_number_${i}`).join(" | ")} |`, "",
  ...Array.from({ length: 60 }, (_, i) => `Paragraph ${i}.\n`),
].join("\n");

async function openReading(page: Page, request: APIRequestContext, name = "reading.md"): Promise<void> {
  await standardBeforeEach(page, request, { extras: { [name]: READING_DOC } });
  await page.goto(`/${name}`);
  await expect(page.locator("#preview-path")).toHaveText(name);
  await expect(page.locator("#preview h1")).toHaveText("Reading");
}

async function gitWorkspace(page: Page, request: APIRequestContext, dirty: Record<string, string>): Promise<void> {
  await standardBeforeEach(page, request);
  await request.post("/__e2e/reset", { data: { git: true, dirty } });
}

test("writing files never moves the header, the document or the sidebar's panes", async ({ page, request }) => {
  await gitWorkspace(page, request, {});
  // Git answers late, so its wait is announced while the positions are watched.
  await page.route("**/api/document/facts?**", async route => {
    const response = await route.fetch();
    await new Promise(resolve => setTimeout(resolve, 1_200));
    await route.fulfill({ response }).catch(() => {});
  });
  await page.goto("/README.md");
  await expect(page.locator("#file-facts-strip")).toContainText("Uatu Test");
  await expect(page.locator("#change-overview")).toContainText("changed file");
  await page.locator("#change-overview .overview-details-toggle").click();
  // One edit first: an uncommitted file changes the overview.
  await fs.writeFile(workspacePath("README.md"), "# Edit 0\n\nText.\n");
  await expect(page.locator("#preview h1")).toHaveText("Edit 0");
  await expect(page.locator("#change-overview")).toContainText(/Uncommitted changes\s*yes/);
  await expect(page.locator(".file-facts-git-status")).toHaveCount(0);

  await page.evaluate(() => {
    const seen = new Set<string>();
    const waits = { shown: false, texts: new Set<string>() };
    const box = (selector: string) => {
      const rect = document.querySelector(selector)!.getBoundingClientRect();
      return `${selector} ${Math.round(rect.top)} ${Math.round(rect.height)}`;
    };
    const record = () => {
      seen.add([".preview-header", "#file-facts-strip", '[data-pane-id="change-overview"]', "#change-overview", '[data-pane-id="files"]'].map(box).join(", ")
        + `, #preview ${Math.round(document.querySelector("#preview")!.getBoundingClientRect().top)}`);
      const wait = document.querySelector(".file-facts-git-status");
      if (wait) waits.texts.add(wait.textContent!);
      if (wait && getComputedStyle(wait).visibility === "visible") waits.shown = true;
      requestAnimationFrame(record);
    };
    record();
    Object.assign(window, { __positions: () => ({ seen: [...seen], shown: waits.shown, texts: [...waits.texts] }) });
  });
  for (let edit = 1; edit <= 5; edit++) {
    await fs.writeFile(workspacePath("README.md"), `# Edit ${edit}\n\nText.\n`);
    await expect(page.locator("#preview h1")).toHaveText(`Edit ${edit}`);
  }
  await expect(page.locator(".file-facts-git-status")).toHaveText("Refreshing Git…");
  await expect(page.locator(".file-facts-git-status")).toHaveCount(0);
  const recorded = await page.evaluate(() => (window as unknown as { __positions: () => { seen: string[]; shown: boolean; texts: string[] } }).__positions());
  expect(recorded.seen).toHaveLength(1);
  expect(recorded.shown).toBe(true);
  // The author was known: a save does not take it away and bring it back.
  expect(recorded.texts).toEqual(["Refreshing Git…"]);
});

test("an ordinary save shows no Git status at all", async ({ page, request }) => {
  await gitWorkspace(page, request, {});
  await page.goto("/README.md");
  await expect(page.locator("#file-facts-strip")).toContainText("Uatu Test");
  await page.evaluate(() => {
    const seen: string[] = [];
    const record = () => {
      for (const element of document.querySelectorAll<HTMLElement>(".file-facts-git-status, #change-overview-status:not(:empty)")) {
        if (getComputedStyle(element).visibility === "visible") seen.push(element.textContent!);
      }
      requestAnimationFrame(record);
    };
    record();
    Object.assign(window, { __statuses: seen });
  });
  for (let edit = 1; edit <= 3; edit++) {
    await fs.writeFile(workspacePath("README.md"), `# Edit ${edit}\n`);
    await expect(page.locator("#preview h1")).toHaveText(`Edit ${edit}`);
    await expect(page.locator("#file-facts-strip")).toContainText("uncommitted");
  }
  await expect(page.locator(".file-facts-git-status")).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __statuses: string[] }).__statuses)).toEqual([]);
});

test.describe("a diff", () => {
  const changes = (page: Page) => page.locator("#diff-change-status");

  test.beforeEach(async ({ page, request }) => {
    const lines = Array.from({ length: 90 }, (_, i) => `line ${i + 1}`);
    await gitWorkspace(page, request, {});
    await fs.writeFile(workspacePath("feature.md"), `${lines.join("\n")}\n`);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Uatu Test", "-c", "user.email=uatu@example.test", ...args], { cwd: workspacePath("."), stdio: "ignore" });
    git("add", "feature.md");
    git("commit", "-m", "lines");
    git("branch", "-f", "main", "HEAD");
    lines.splice(1, 1, "second, changed", "a new line");
    lines[40] = "middle, changed";
    lines[84] = "late, changed";
    await fs.writeFile(workspacePath("feature.md"), `${lines.join("\n")}\n`);
    await page.goto("/feature.md");
    await expect(page.locator("#preview-path")).toHaveText("feature.md");
    await page.locator("#view-diff").click();
    await expect(page.locator('#preview [data-line-type="change-addition"][data-line]').first()).toBeVisible();
  });

  test("marks changed rows, numbers both versions, and reads each row with its change and line", async ({ page }, testInfo) => {
    const row = (text: string) => page.locator("#preview [data-line]", { hasText: text }).first();
    const mark = (text: string) => row(text).evaluate(element => getComputedStyle(element, "::before").content);
    expect(await mark("second, changed")).toMatch(/^"\+"/);
    expect(await mark("line 2")).toMatch(/^"−"/);
    // The marks are not text: copying a row gives the file's own line.
    expect((await row("second, changed").textContent())!.trim()).toBe("second, changed");

    // An unchanged row below the insertion has a number in each version, in columns of their own.
    const numbers = await page.locator('#preview [data-column-number][data-old-number="3"]').evaluate(cell => ({
      old: getComputedStyle(cell, "::after").content,
      current: cell.textContent!.trim(),
      columns: getComputedStyle(cell).gridTemplateColumns.split(" ").length,
    }));
    expect(numbers).toEqual({ old: '"3"', current: "4", columns: 2 });

    // What assistive technology meets: the change and the number, then the code.
    const spoken = await page.locator("#preview").ariaSnapshot();
    const order = ["Removed, old line 2: line 2", "Added, line 2: second, changed", "Added, line 3: a new line", "Line 4, old line 3: line 3"];
    const at = order.map(text => spoken.replace(/\s+/g, " ").indexOf(text));
    expect(at.every(index => index >= 0), spoken.slice(0, 1500)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    await captureScreenshot(page, testInfo, "diff-unified");
  });

  test("arrow keys leave Diff for a view that is still loading, and the chooser keeps the focus", async ({ page }) => {
    // Both is the stored layout, and the file opens in Diff: neither of its views is at hand.
    await page.locator("#view-both").click();
    await expect(page.locator("#preview")).toHaveClass(/is-split/);
    await page.locator("#view-diff").click();
    await expect(page.locator('#preview [data-line-type="change-addition"][data-line]').first()).toBeVisible();
    await page.reload();
    await expect(page.locator('#preview [data-line-type="change-addition"][data-line]').first()).toBeVisible();
    let release = (): void => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route(/\/api\/document\?/, async route => { await held; await route.continue(); });
    const chosen = () => page.evaluate(() => document.activeElement?.id);
    await page.locator("#view-diff").focus();
    const asked = page.waitForRequest(/\/api\/document\?/);
    await page.keyboard.press("ArrowRight");
    await asked;
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    await expect(page.locator("#view-control")).toBeVisible();
    expect(await chosen()).toBe("view-rendered");
    release();
    await expect(page.locator("#preview")).toContainText("second, changed");
    expect(await chosen()).toBe("view-rendered");
  });

  test("the header's buttons and F7 step through the changes and say which one is shown", async ({ page }) => {
    const next = page.getByRole("button", { name: "Next change" });
    const previous = page.getByRole("button", { name: "Previous change" });
    const inView = (text: string) => expect(page.locator("#preview [data-line]", { hasText: text }).first()).toBeInViewport();
    // At the top of the file nothing has been passed yet, not even its second line.
    await next.click();
    await expect(changes(page)).toHaveText("Change 1 of 3");
    await page.locator("#preview-title").click();
    while ((await changes(page).textContent()) !== "Change 3 of 3") await page.keyboard.press("F7");
    await inView("late, changed");
    await page.keyboard.press("F7");
    await expect(changes(page)).toHaveText("Change 1 of 3");
    await inView("second, changed");
    await previous.click();
    await expect(changes(page)).toHaveText("Change 3 of 3");
    await page.keyboard.press("Shift+F7");
    await expect(changes(page)).toHaveText("Change 2 of 3");
    await inView("middle, changed");
    // Nothing to step through anywhere else.
    await page.locator("#view-source").click();
    await expect(next).toBeHidden();
  });
});

test("margins, card and gutters follow the pane's width, not the window's", async ({ page, request }, testInfo) => {
  await openReading(page, request);
  const look = () => page.evaluate(() => {
    const preview = getComputedStyle(document.querySelector("#preview")!);
    const shell = document.querySelector<HTMLElement>(".preview-shell")!;
    return { pane: shell.dataset.pane ?? "wide", border: preview.borderTopWidth, padding: parseFloat(preview.paddingLeft), sideways: shell.scrollWidth - shell.clientWidth };
  });
  await page.setViewportSize({ width: 1600, height: 800 });
  await expect.poll(look).toMatchObject({ pane: "wide", border: "1px" });
  expect((await look()).padding).toBeGreaterThan(30);
  await page.setViewportSize({ width: 1180, height: 800 });
  await expect.poll(look).toMatchObject({ pane: "medium", border: "1px", padding: 20 });
  // A window far wider than a phone, whose sidebar leaves a phone's width.
  await page.setViewportSize({ width: 940, height: 800 });
  await expect.poll(look).toMatchObject({ pane: "narrow", border: "0px", padding: 0, sideways: 0 });
  await captureScreenshot(page, testInfo, "narrow-pane-wide-window");
});

test("a document reads in one centred column that only a wide table or code block grows out of", async ({ page, request }) => {
  await openReading(page, request);
  await page.setViewportSize({ width: 1920, height: 900 });
  const boxes = () => page.evaluate(() => {
    const card = document.querySelector("#preview")!.getBoundingClientRect();
    const box = (element: Element) => { const rect = element.getBoundingClientRect(); return { width: Math.round(rect.width), off: Math.round(Math.abs((rect.left + rect.right) / 2 - (card.left + card.right) / 2)) }; };
    const code = (text: string) => box([...document.querySelectorAll("#preview pre")].find(pre => pre.textContent!.includes(text))!);
    return { text: box(document.querySelector("#preview > p")!), heading: box(document.querySelector("#preview h1")!), short: code("echo short"), code: code("goes_on"), table: box(document.querySelector("#preview table")!) };
  });
  await expect.poll(async () => (await boxes()).code.width).toBeGreaterThan(1200);
  const wide = await boxes();
  expect(wide.text.width).toBeLessThanOrEqual(680);
  expect(wide.text.width).toBeGreaterThan(600);
  expect(wide.heading).toEqual(wide.text);
  expect(wide.short).toEqual(wide.text);
  expect(wide.table.width).toBeGreaterThan(1200);
  for (const box of Object.values(wide)) expect(box.off).toBeLessThanOrEqual(1);
});

test("code, tables and Source show on which side they go on", async ({ page, request }, testInfo) => {
  await openReading(page, request);
  const sides = (selector: string) => page.locator(selector).evaluate(element => ({
    start: element.hasAttribute("data-overflow-start"), end: element.hasAttribute("data-overflow-end"),
  }));
  const scroll = (selector: string, left: number) => page.locator(selector).evaluate((element, to) => { element.scrollLeft = to; }, left);
  for (const selector of ["#preview pre:has-text('goes_on') >> nth=0 >> code", "#preview table"]) {
    await expect.poll(() => sides(selector), selector).toEqual({ start: false, end: true });
    await expectLineAtCut(page, page.locator(selector));
    expect(await page.locator(selector).evaluate(element => getComputedStyle(element).getPropertyValue("--overflow-end").trim()), selector).toBe("36px");
    await scroll(selector, 40);
    await expect.poll(() => sides(selector), selector).toEqual({ start: true, end: true });
    await scroll(selector, 100_000);
    await expect.poll(() => sides(selector), selector).toEqual({ start: true, end: false });
    await scroll(selector, 0);
  }
  expect(await sides("#preview pre:has-text('echo short') > code")).toEqual({ start: false, end: false });
  await captureScreenshot(page, testInfo, "overflow-cues");

  await page.locator("#view-source").click();
  const source = "#preview pre.uatu-source-pre > code";
  await expect.poll(() => sides(source)).toEqual({ start: false, end: false });
  await page.locator("#wrap-toggle").click();
  await expect.poll(() => sides(source)).toEqual({ start: false, end: true });
  await expectLineAtCut(page, page.locator(source));
  expect(await page.locator("#preview pre.uatu-source-pre").evaluate(pre => getComputedStyle(pre, "::after").width)).toBe("36px");
  await page.locator("#wrap-toggle").click();
  await expect.poll(() => sides(source)).toEqual({ start: false, end: false });
});

test("a short code block is no taller than its line and its padding", async ({ page, request }) => {
  await openReading(page, request);
  const height = await page.locator("#preview pre:has-text('echo short')").evaluate(element => element.getBoundingClientRect().height);
  expect(height).toBeLessThan(56);
});

test("task checkboxes are named by their task", async ({ page, request }) => {
  await openReading(page, request);
  await expect(page.getByRole("checkbox", { name: "Ship the gateway", exact: true })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "Write the notes", exact: true })).not.toBeChecked();
});

test("Both says what it shows, is the only marked view, and a view's button leaves it", async ({ page, request }, testInfo) => {
  await openReading(page, request);
  await page.getByRole("radio", { name: "Both, Source and Rendered" }).click();
  await expect(page.locator("#preview")).toHaveClass(/is-split-h/);
  await expect(page.getByRole("radiogroup", { name: "Arrange Source and Rendered" })).toBeVisible();
  await expect(page.locator("#view-control .is-active")).toHaveText(["Both"]);
  await expect(page.locator('#view-control [aria-checked="true"]')).toHaveText(["Both"]);
  await captureScreenshot(page, testInfo, "split-views");
  await page.locator("#view-source").click();
  await expect(page.locator("#preview")).not.toHaveClass(/is-split/);
  await expect(page.locator("#view-source")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByRole("radiogroup", { name: "Arrange Source and Rendered" })).toBeHidden();
  await expect(page.locator("#preview pre.uatu-source-pre")).toBeVisible();
});

test("the header hides what scrolls under it, and its view buttons stay put between views", async ({ page, request }) => {
  await openReading(page, request);
  const header = await page.locator(".preview-header").evaluate(element => {
    const surface = getComputedStyle(element, "::before");
    return { background: surface.backgroundColor, blur: surface.backdropFilter, bottom: surface.bottom };
  });
  expect(header.background).not.toMatch(/rgba|transparent/);
  expect(header).toMatchObject({ blur: "none", bottom: "0px" });
  const left = () => page.locator("#view-control").evaluate(element => element.getBoundingClientRect().left);
  const before = await left();
  await page.locator("#view-source").click();
  await expect(page.locator("#wrap-toggle")).toBeVisible();
  expect(await left()).toBeCloseTo(before, 0);
});

test("an empty workspace says what happens next, and opens the file that arrives", async ({ page, request }, testInfo) => {
  await standardBeforeEach(page, request);
  for (const entry of await fs.readdir(workspacePath("."))) await fs.rm(path.join(workspacePath("."), entry), { recursive: true, force: true });
  await expect(page.locator("#document-count")).toHaveAttribute("aria-label", "0 files");
  await page.goto("/");
  await expect(page.locator("#preview-title")).toHaveText("No files yet");
  await expect(page.locator("#preview")).toContainText("New files appear here by themselves.");
  await captureScreenshot(page, testInfo, "empty-workspace");
  await page.getByRole("button", { name: "Open Chat", exact: true }).click();
  await expect(page.locator("#chat-surface")).toBeVisible();
  await fs.writeFile(workspacePath("first.md"), "# First\n");
  await expect(treeRow(page, "first.md")).toBeVisible();
  await expect(page.locator("#preview")).not.toContainText("New files appear here");
  await expect(page.locator("#preview-path")).toHaveText("first.md");
  await expect(page.locator("#preview h1")).toHaveText("First");
});

test("a repository without a commit says so instead of a failure", async ({ page, request }, testInfo) => {
  await gitWorkspace(page, request, {});
  execFileSync("git", ["checkout", "--orphan", "fresh"], { cwd: workspacePath("."), stdio: "ignore" });
  await page.goto("/README.md");
  await expect(page.locator("#change-overview")).toContainText("No commits yet.");
  await expect(page.locator("#change-overview")).not.toContainText("could not be read");
  await expect(page.locator("#file-facts-strip")).toContainText("lines");
  await expect(page.locator(".file-facts-git-status")).toHaveCount(0);
  await captureScreenshot(page, testInfo, "no-commits");
});

test("the header's commit is read again when Git moved while the connection was lost", async ({ page, request, context }) => {
  await gitWorkspace(page, request, {});
  const commit = (author: string, ...options: string[]) => execFileSync("git", [
    "-c", `user.name=${author}`, "-c", "user.email=author@example.invalid", "commit", "-a", "-m", "Edit the readme", ...options,
  ], { cwd: workspacePath("."), stdio: "ignore" });
  await fs.writeFile(workspacePath("README.md"), "# Committed\n\nText.\n");
  commit("Robin Vale");
  await page.goto("/README.md");
  const facts = page.locator("#file-facts-strip");
  await expect(facts).toContainText("Robin Vale");
  // Another page keeps the server reading Git, so this one finds the new commit
  // in the state it comes back to rather than in an update after it.
  const other = await context.newPage();
  await other.goto("/README.md");
  await expect(other.locator("#file-facts-strip")).toContainText("Robin Vale");
  await page.route("**/api/hub/live*", route => route.abort());
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.locator("#preview-stale")).toHaveText("May be out of date", { timeout: 15_000 });
  // The file itself stays as it is: only its commit changes.
  commit("Alex Marsh", "--amend", "--reset-author");
  await expect(other.locator("#file-facts-strip")).toContainText("Alex Marsh");
  await page.unroute("**/api/hub/live*");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.locator("#preview-stale")).toBeHidden({ timeout: 15_000 });
  await expect(facts).toContainText("Alex Marsh");
  await expect(page.locator(".file-facts-git-status")).toHaveCount(0);
});

test("a document kept on screen through a lost connection says it may be out of date", async ({ page, request }, testInfo) => {
  await openReading(page, request);
  const stale = page.locator("#preview-stale");
  await expect(stale).toBeHidden();
  const top = await page.locator("#preview").evaluate(element => element.getBoundingClientRect().top);
  await page.route("**/api/hub/live*", route => route.abort());
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(stale).toHaveText("May be out of date", { timeout: 15_000 });
  expect(await page.locator("#preview").evaluate(element => element.getBoundingClientRect().top)).toBe(top);
  await captureScreenshot(page, testInfo, "stale");
  await page.unroute("**/api/hub/live*");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(stale).toBeHidden({ timeout: 15_000 });
});

for (const width of [390, 320]) {
  test.describe(`a phone ${width}px wide`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: true, isMobile: true });

    test("the header shrinks to its title and its controls once scrolled, and nothing jumps", async ({ page, request }, testInfo) => {
      await openReading(page, request);
      const state = () => page.evaluate(() => {
        const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
        const header = rect(".preview-header");
        return { visible: Math.round(header.bottom), height: header.height, title: rect("#preview-title").top, toolbar: rect("#view-control"), text: rect("#preview h1").top + scrollY, scroll: scrollY, page: document.documentElement.scrollHeight };
      });
      const top = await state();
      expect(top.visible).toBeGreaterThan(110);
      await page.evaluate(() => window.scrollTo(0, 900));
      await expect.poll(async () => (await state()).scroll).toBe(900);
      const scrolled = await state();
      expect(scrolled.visible).toBeLessThanOrEqual(width === 320 ? 140 : 100);
      expect(scrolled.visible).toBeLessThan(top.visible - 30);
      // The box, the page and the document's place in it are as they were.
      expect(scrolled).toMatchObject({ height: top.height, page: top.page, text: top.text });
      // Title and view chooser are uncovered.
      for (const selector of ["#preview-title", "#view-source"]) {
        expect(await page.locator(selector).evaluate(element => {
          const rect = element.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.left + 8, rect.top + rect.height / 2);
          return rect.top >= 0 && (element === hit || element.contains(hit));
        }), selector).toBe(true);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      await captureScreenshot(page, testInfo, `phone-${width}-scrolled`);
      await page.locator("#view-source").tap();
      await expect(page.locator("#view-source")).toHaveAttribute("aria-checked", "true");
    });

    test("Copy stays clear of the code without a strip above it", async ({ page, request }) => {
      await openReading(page, request);
      const block = page.locator("#preview pre:has-text('goes_on')").first();
      const clear = await block.evaluate(pre => {
        const button = pre.querySelector(".code-copy")!.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(pre.querySelector("code")!);
        const overlaps = [...range.getClientRects()].some(rect => rect.left < button.right && rect.right > button.left && rect.top < button.bottom - 4 && rect.bottom > button.top + 4);
        return { overlaps };
      });
      expect(clear.overlaps).toBe(false);
      const short = await page.locator("#preview pre:has-text('echo short')").evaluate(pre => ({
        height: pre.getBoundingClientRect().height,
      }));
      expect(short.height).toBeLessThan(60);
      // A long line further down is no reason for a strip above the first.
      const padding = () => page.locator("#preview pre:has-text('echo first') > code").evaluate(code => parseFloat(getComputedStyle(code).paddingTop));
      expect(await padding()).toBeLessThan(16);
      // Source has no Copy of its own, and starts at once.
      await page.locator("#view-source").tap();
      await expect(page.locator("#preview pre.uatu-source-pre")).toBeVisible();
      await expect(page.locator("#preview .code-copy")).toHaveCount(0);
      expect(await page.locator("#preview pre.uatu-source-pre").evaluate(pre => pre.querySelector(".uatu-cl")!.getBoundingClientRect().top - document.querySelector(".preview-header")!.getBoundingClientRect().bottom)).toBeLessThan(26);
    });
  });
}
