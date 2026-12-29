// Keyboard, touch and reading access to the sidebar's content: the search
// control, the panes menu, the filename filter, project search results, the
// Changed filter's empty state, Change Overview's height and target sizes.

import { expect, test, type APIRequestContext, type Locator, type Page } from "./fixtures";
import { promises as fs } from "node:fs";
import { workspacePath } from "./config";
import { revealTreeRow, treeRow, waitForTreeIdle } from "./tree-helpers";

test.afterEach(async ({ request }) => { await request.post("/__e2e/reset"); });

async function boot(page: Page, request: APIRequestContext, body: Record<string, unknown> = {}): Promise<void> {
  await request.post("/__e2e/reset", { data: { follow: false, ...body } });
  await page.goto("/");
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await expect(page.locator("#document-count")).not.toHaveText("0");
}

// The height the pointer can hit a control over, its invisible hit area included.
async function hitHeight(target: Locator): Promise<number> {
  await target.evaluate(element => element.scrollIntoView({ block: "nearest" }));
  return target.evaluate(element => {
    const box = element.getBoundingClientRect();
    const x = box.left + box.width / 2;
    let height = 0;
    for (let y = Math.floor(box.top) - 20; y <= box.bottom + 20; y += 1) {
      const hit = document.elementFromPoint(x, y + 0.5);
      if (hit === element || element.contains(hit)) height += 1;
    }
    return height;
  });
}

// The status control's dot and label, and the panes below it, at rest and while it tries to connect.
async function expectStillWhileAttempting(page: Page): Promise<void> {
  const places = (attempting: boolean) => page.evaluate(on => {
    document.querySelector("#connection-state")!.classList.toggle("is-attempting", on);
    return ["#connection-state .indicator-dot", "#connection-state .connection-label", ".pane-stack"].map(selector => {
      const { left, top } = document.querySelector(selector)!.getBoundingClientRect();
      return [Math.round(left * 10) / 10, Math.round(top * 10) / 10];
    });
  }, attempting);
  const still = await places(false);
  expect(await places(true)).toEqual(still);
}

test("the status control moves nothing while it tries to connect", async ({ page, request }) => {
  await boot(page, request);
  await expectStillWhileAttempting(page);
});

test("a labelled search control opens and focuses the Search pane, which the default panes leave hidden", async ({ page, request }) => {
  await boot(page, request);
  await expect(page.locator('[data-pane-id="search"]')).toBeHidden();
  const control = page.getByRole("button", { name: "Search in files", exact: true });
  await expect(control).toBeVisible();
  await expect(control).toHaveAttribute("title", /Search in files \((⇧⌘F|Ctrl\+Shift\+F)\)/);
  await control.click();
  await expect(page.locator("#search-query")).toBeFocused();
});

test("the panes menu closes on Escape, giving focus back, and on a click outside", async ({ page, request }) => {
  await boot(page, request);
  const toggle = page.locator("#panels-toggle");
  const menu = page.locator("#panels-menu");
  await toggle.click();
  await menu.getByRole("checkbox", { name: "Git Log" }).press("Space");
  await expect(menu.getByRole("checkbox", { name: "Git Log" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(toggle).toBeFocused();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(menu).toBeVisible();
  await page.locator(".preview-shell").click({ position: { x: 300, y: 300 } });
  await expect(menu).toBeHidden();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
});

for (const view of ["all", "recent"] as const) {
  test(`from the filename filter in ${view}, Enter opens the first match and ArrowDown moves into the results`, async ({ page, request }) => {
    await boot(page, request);
    await page.locator(`#files-pane-filter-${view}`).click();
    const query = page.locator("#files-query");
    await query.fill("guides/setup");
    await query.press("Enter");
    await expect(page.locator("#preview-path")).toHaveText("guides/setup.md");
    await query.fill("diagram.md");
    await query.press("ArrowDown");
    const row = view === "all" ? treeRow(page, "diagram.md") : page.locator('#recent-files button[data-path="diagram.md"]');
    await expect(row).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("#preview-path")).toHaveText("diagram.md");
  });
}

test("Changed counts changed files only, and an empty filter says so and offers all files", async ({ page, request }) => {
  await boot(page, request, { git: true, dirty: { "guides/setup.md": "# Setup\n\nEdited.\n" } });
  await revealTreeRow(page, "diagram.md");
  await treeRow(page, "diagram.md").click();
  await expect(page.locator("#preview-path")).toHaveText("diagram.md");
  await page.locator("#files-pane-filter-changed").click();
  // Only the uncommitted edit, not the branch's commits.
  await page.getByRole("button", { name: "Since last commit" }).click();
  // The open, unchanged file stays listed and is not counted.
  await expect(treeRow(page, "diagram.md")).toBeVisible();
  await expect(page.locator("#document-count")).toHaveAccessibleName("1 file");
  await page.locator("#files-query").fill("README");
  await expect(page.locator("#tree-empty-message")).toContainText("No changed files match “README”.");
  await page.getByRole("button", { name: "Search all files" }).click();
  await expect(page.locator("#files-pane-filter-all")).toHaveAttribute("aria-checked", "true");
  await expect(page.locator("#files-query")).toBeFocused();
  await expect(treeRow(page, "README.md")).toBeVisible();
  await page.locator("#files-query").fill("no such file");
  await expect(page.locator("#tree-empty-message")).toHaveText("No files match “no such file”. Search in files instead");
});

for (const view of ["all", "recent"] as const) {
  test(`ArrowDown in an empty filename filter enters the ${view} list at the open file`, async ({ page, request }) => {
    await boot(page, request);
    await page.locator(`#files-pane-filter-${view}`).click();
    await page.locator("#files-query").press("ArrowDown");
    await expect(view === "all" ? treeRow(page, "README.md") : page.locator('#recent-files button[data-path="README.md"]')).toBeFocused();
  });
}

for (const view of ["All", "Recent"] as const) {
  test(`the filename filter marks its match in ${view}, and ArrowUp from the first row leads back to it`, async ({ page, request }) => {
    const long = "guides/a-very-long-name-that-does-not-fit-the-sidebar-at-its-usual-width-with-the-telltale-word.md";
    await boot(page, request, { extras: { [long]: "# Long\n" } });
    if (view === "Recent") await page.locator("#files-pane-filter-recent").click();
    const query = page.locator("#files-query");
    await query.fill("telltale");
    const list = view === "All" ? "tree" : "recent";
    // The marked text itself, and whether it lies inside the sidebar.
    const marked = () => page.evaluate(name => {
      const highlight = (CSS as any).highlights.get(`uatu-file-match-${name}`);
      return [...(highlight ?? [])].map((range: Range) => {
        const text = range.getBoundingClientRect();
        const holder = range.startContainer.parentElement!;
        const pane = (holder.getRootNode() instanceof ShadowRoot ? (holder.getRootNode() as ShadowRoot).host : holder.closest("#recent-files")!).getBoundingClientRect();
        return { text: range.toString(), shown: text.width > 0 && text.left >= pane.left && text.right <= pane.right };
      });
    }, list);
    await expect.poll(marked).toEqual([{ text: "telltale", shown: true }]);

    await query.press("ArrowDown");
    await expect(query).not.toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(query).toBeFocused();
    await expect(query).toHaveValue("telltale");
    await query.press("Escape");
    await expect.poll(marked).toEqual([]);
  });
}

test("Escape in Search clears the query, then returns to where it was opened; Escape in its results returns to the query", async ({ page, request }) => {
  await boot(page, request);
  await page.locator("#files-query").focus();
  await page.keyboard.press("ControlOrMeta+Shift+f");
  const query = page.locator("#search-query");
  await query.fill("setup");
  await expect(page.locator(".search-hit").first()).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".search-hit").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(query).toBeFocused();
  await expect(query).toHaveValue("setup");
  await page.keyboard.press("Escape");
  await expect(query).toHaveValue("");
  await expect(query).toBeFocused();
  await expect(page.locator(".search-hit")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.locator("#files-query")).toBeFocused();
});

test("Escape in a search result leaves the docked outline open", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  await boot(page, request);
  await page.locator("#outline-toggle").click();
  await expect(page.locator(".uatu-outline")).toBeVisible();
  await page.keyboard.press("ControlOrMeta+Shift+f");
  const query = page.locator("#search-query");
  await query.fill("setup");
  await expect(page.locator(".search-hit").first()).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".search-hit").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(query).toBeFocused();
  await expect(page.locator(".uatu-outline")).toBeVisible();
});

test("open folders are there after a reload, and in a new tab", async ({ page, request, context }) => {
  await boot(page, request);
  await treeRow(page, "guides/").click();
  await expect(treeRow(page, "guides/")).toHaveAttribute("aria-expanded", "true");
  await page.reload();
  await expect(treeRow(page, "guides/")).toHaveAttribute("aria-expanded", "true");
  await page.close();
  const next = await context.newPage();
  await next.goto("/");
  await expect(treeRow(next, "guides/")).toHaveAttribute("aria-expanded", "true");
  // Each tab keeps its own from there on.
  await treeRow(next, "guides/").click();
  await expect(treeRow(next, "guides/")).toHaveAttribute("aria-expanded", "false");
  await next.reload();
  await expect(treeRow(next, "guides/")).toHaveAttribute("aria-expanded", "false");
});

test("the changed-files count opens the changed files in Files, and the details stay a control of their own", async ({ page, request }) => {
  await boot(page, request, { git: true, dirty: { "src/auth/session.ts": "export const changed = true;\n" } });
  await page.locator(".files-options-trigger").click();
  await page.getByLabel("File types", { exact: true }).selectOption("audio");
  await page.locator(".files-options-trigger").click();
  await page.locator("#files-query").fill("setup");
  await page.locator('[data-pane-collapse="files"]').click();
  const count = page.getByRole("button", { name: /^\d+ changed files$/ });
  const changed = Number.parseInt((await count.textContent())!, 10);
  await count.click();
  await expect(page.locator("#files-pane-filter-changed")).toHaveAttribute("aria-checked", "true");
  await expect(page.locator("#files-query")).toHaveValue("");
  await expect(page.locator("#files-media-type")).toHaveValue("all");
  await expect(page.locator("#document-count")).toHaveText(String(changed));
  await expect(page.locator("#change-overview .repo-facts")).toBeHidden();
  // The keyboard goes with it.
  await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe("tree");
});

test("Keyboard shortcuts has a button of its own, and its two columns hold", async ({ page, request }) => {
  await boot(page, request);
  const toggle = page.getByRole("button", { name: "Keyboard shortcuts" });
  await toggle.click();
  const list = page.getByRole("region", { name: "Keyboard shortcuts" });
  await expect(list).toContainText(/Search in files\s*(⇧⌘F|Ctrl\+Shift\+F)/);
  await expect(list).toContainText("Leave the terminal");
  await expect(list).toContainText("steer");
  const [menu, sidebar] = [await rect(page.locator("#shortcuts-menu")), await rect(page.locator(".sidebar"))];
  expect(menu.x).toBeGreaterThanOrEqual(0);
  expect(menu.x + menu.width).toBeLessThanOrEqual(sidebar.x + sidebar.width);
  // Keys end on one line at the right; what they do never reaches into them.
  const rows = await list.locator("dl > div").evaluateAll(all => all.map(row => {
    const does = row.querySelector("dt")!.getBoundingClientRect(), keys = [...row.querySelectorAll("kbd")].map(key => key.getBoundingClientRect());
    return { does: Math.round(does.left), end: Math.round(keys[0]!.right), clear: keys.every(key => key.left >= does.right), whole: keys.every(key => key.height < 24) };
  }));
  expect(new Set(rows.map(row => row.does)).size).toBe(1);
  expect(new Set(rows.map(row => row.end)).size).toBe(1);
  expect(rows.every(row => row.clear && row.whole)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(list).toBeHidden();
  await expect(toggle).toBeFocused();
  await page.locator("#panels-toggle").click();
  await expect(page.locator("#panels-menu")).not.toContainText("shortcuts");
});

const shownMatches = (page: Page) => page.evaluate(() => {
  let ranges = 0;
  CSS.highlights.forEach(highlight => { ranges += highlight.size; });
  return ranges;
});

test("clearing Search and hiding it take its mark off the Preview; find's own stay", async ({ page, request }) => {
  await boot(page, request, { extras: { "probe.md": "# Probe\n\nneedle here\n" } });
  await page.locator("#sidebar-search").click();
  const query = page.locator("#search-query");
  const clear = page.getByRole("button", { name: "Clear search" });
  await expect(clear).toBeHidden();
  await query.fill("needle");
  await page.locator(".search-hit").first().click();
  await expect.poll(() => shownMatches(page)).toBeGreaterThan(0);
  await clear.click();
  await expect(query).toHaveValue("");
  await expect(query).toBeFocused();
  await expect(page.locator(".search-hit")).toHaveCount(0);
  await expect.poll(() => shownMatches(page)).toBe(0);

  await query.fill("needle");
  await page.locator(".search-hit").first().click();
  await expect.poll(() => shownMatches(page)).toBeGreaterThan(0);
  await page.locator('[data-pane-hide="search"]').click();
  await expect.poll(() => shownMatches(page)).toBe(0);

  // Find marked these, and hiding Search is not about them.
  await page.locator("#sidebar-search").click();
  await page.locator(".preview-shell").click({ position: { x: 300, y: 300 } });
  await page.keyboard.press("ControlOrMeta+f");
  await page.keyboard.type("here");
  await expect.poll(() => shownMatches(page)).toBeGreaterThan(0);
  await page.locator('[data-pane-hide="search"]').click();
  expect(await shownMatches(page)).toBeGreaterThan(0);
});

test("the search, its opened result and the open folders are there again after the page was left", async ({ page, request }) => {
  await boot(page, request, { extras: { "deep/er/probe.md": "# Probe\n\nneedle here\n", "deep/other.md": "# Other\n" } });
  await treeRow(page, "guides/").click();
  await expect(treeRow(page, "guides/setup.md")).toBeVisible();
  await page.locator("#sidebar-search").click();
  await page.locator("#search-word").click();
  await page.locator("#search-query").fill("needle");
  await page.locator(".search-hit").first().click();
  await expect(page.locator('.search-hit[aria-selected="true"]')).toHaveCount(1);
  await page.goto("about:blank");
  await page.goto("/");
  await expect(page.locator("#search-query")).toHaveValue("needle");
  await expect(page.locator("#search-word")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator('.search-hit[aria-selected="true"]')).toHaveCount(1);
  await revealTreeRow(page, "guides/setup.md");
  await expect(treeRow(page, "guides/setup.md")).toBeVisible();
  // The question is stored, never the text it found.
  const stored = await page.evaluate(() => JSON.stringify({ ...sessionStorage }));
  expect(stored).toContain("needle");
  expect(stored).not.toContain("needle here");
});

test("at 1024 the Chat the sidebar displaced returns once a result or a file is opened", async ({ page, request }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await boot(page, request);
  await page.locator("#chat-expand").click();
  const chat = page.locator("html");
  const collapsed = page.locator(".app-shell.is-sidebar-collapsed");
  await expect(chat).toHaveAttribute("data-chat-panel", "open");
  await expect(collapsed).toHaveCount(1);
  await page.locator("#rail-search").click();
  await expect(collapsed).toHaveCount(0);
  await expect(chat).toHaveAttribute("data-chat-panel", "collapsed");
  await page.locator("#search-query").fill("setup");
  await page.locator(".search-hit").first().click();
  await expect(chat).toHaveAttribute("data-chat-panel", "open");
  await expect(collapsed).toHaveCount(1);
  await expect(page.locator(".preview-shell")).toBeFocused();

  await page.locator("#sidebar-expand").click();
  await expect(chat).toHaveAttribute("data-chat-panel", "collapsed");
  await treeRow(page, "README.md").click();
  await expect(page.locator("#preview-path")).toHaveText("README.md");
  await expect(chat).toHaveAttribute("data-chat-panel", "open");
  await expect(collapsed).toHaveCount(1);
  // Without a Chat to bring back, the sidebar stays.
  await page.locator("#chat-collapse").click();
  await expect(collapsed).toHaveCount(0);
  await treeRow(page, "README.md").click();
  await expect(collapsed).toHaveCount(0);
});

test("search result headings line up with their hits, and each hit names its file", async ({ page, request }) => {
  await boot(page, request);
  await page.locator("#sidebar-search").click();
  await page.locator("#search-query").fill("setup");
  const hit = page.locator(".search-hit").first();
  await expect(hit).toBeVisible();
  await expect(hit).toHaveAccessibleName(/^\S+\.\w+, line \d+: /);
  const lefts = await page.locator(".search-file").first().evaluate(file => ({
    heading: file.querySelector(".search-file-name")!.getBoundingClientRect().left - file.getBoundingClientRect().left,
  }));
  expect(lefts.heading).toBeLessThan(12);
  expect(await hitHeight(hit)).toBeGreaterThanOrEqual(24);
  // Enter in the field opens the first of them, at its match.
  const first = await page.locator(".search-file-path").first().getAttribute("title") ?? "";
  expect(first).toMatch(/\.\w+$/);
  await page.locator("#search-query").press("Enter");
  await expect(page.locator("#preview-path")).toHaveText(first);
  await expect(hit).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#preview")).toContainText(/setup/i);
});

test("Change Overview shows all of its content at its own height", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await boot(page, request, { git: true });
  await expect(page.locator("#change-overview .compare-anchor")).toBeVisible();
  await expect.poll(() => page.locator("#change-overview").evaluate(body => body.scrollHeight - body.clientHeight)).toBeLessThanOrEqual(0);
});

test("no line of Change Overview is cut with Search results and Git Log open beside it", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await boot(page, request, { git: true });
  const overview = page.locator("#change-overview");
  const cut = () => overview.evaluate(body => body.scrollHeight - body.clientHeight);
  await page.locator("#panels-toggle").click();
  await page.locator('#panels-menu label:has-text("Git Log") input').check();
  await page.keyboard.press("Escape");
  await expect.poll(cut).toBeLessThanOrEqual(1);
  await page.locator("#sidebar-search").click();
  await page.locator("#search-query").fill("setup");
  await expect(page.locator(".search-hit").first()).toBeVisible();
  await expect.poll(cut).toBeLessThanOrEqual(1);
});

test("a hidden pane can be brought back at once, and the Panes button says what it is", async ({ page, request }) => {
  await boot(page, request);
  await expect(page.locator("#panels-toggle")).toHaveText("Panes");
  const files = page.locator('[data-pane-id="files"]');
  const hide = page.locator('[data-pane-hide="files"]');
  await hide.focus();
  await page.keyboard.press("Enter");
  await expect(files).toBeHidden();
  const undo = page.locator("#pane-undo").getByRole("button", { name: /^Undo/ });
  await expect(undo).toBeFocused();
  await expect(page.locator("#pane-undo")).toContainText("Files");
  await page.keyboard.press("Enter");
  await expect(files).toBeVisible();
  await expect(hide).toBeFocused();
  await expect(page.locator("#pane-undo")).toBeHidden();
});

for (const from of ["tree", "field", "recent"] as const) {
  test(`Escape in the ${from} clears the query, the count and the list together`, async ({ page, request }) => {
    await boot(page, request);
    const count = page.locator("#document-count");
    const all = (await count.textContent())!;
    if (from === "recent") await page.locator("#files-pane-filter-recent").click();
    const query = page.locator("#files-query");
    await query.fill("setup");
    await expect(count).toHaveText("1");
    if (from !== "field") {
      await query.press("ArrowDown");
      await expect(query).not.toBeFocused();
    }
    await page.keyboard.press("Escape");
    await expect(query).toHaveValue("");
    await expect(count).toHaveText(all);
    if (from === "recent") await expect.poll(() => page.locator("#recent-files button").count()).toBeGreaterThan(1);
    else await expect(treeRow(page, "README.md")).toBeVisible();
  });
}

test("the latest-write mark belongs to the newest of all files, never to the newest one a filter lists", async ({ page, request }) => {
  await boot(page, request);
  // The harness dates README a few seconds ahead; this is newer still.
  const newest = new Date(Date.now() + 60_000);
  await fs.writeFile(workspacePath("guides", "setup.md"), "# Setup\n\nNewest.\n");
  await fs.utimes(workspacePath("guides", "setup.md"), newest, newest);
  const mark = page.locator('#tree [title^="Latest write."]');
  await page.locator("#files-query").fill("setup");
  await expect(mark).toHaveCount(1);
  await expect(mark).toHaveAttribute("title", "Latest write. Written less than a minute ago");
  await page.locator("#files-query").fill("README");
  await expect(treeRow(page, "README.md")).toBeVisible();
  await expect(mark).toHaveCount(0);
});

test("opening a result keeps the results' scroll position and marks the opened one", async ({ page, request }) => {
  const extras = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`probe-${index}.md`, `# Probe ${index}\n\nneedle here\n\nneedle there\n`]));
  await boot(page, request, { extras });
  await page.locator("#sidebar-search").click();
  await page.locator("#search-query").fill("needle");
  await expect(page.locator(".search-hit")).toHaveCount(24);
  const hit = page.locator(".search-hit").nth(20);
  await hit.scrollIntoViewIfNeeded();
  const top = () => page.locator("#search-results").evaluate(list => list.scrollTop);
  const before = await top();
  expect(before).toBeGreaterThan(0);
  await hit.click();
  await expect(page.locator("#preview-path")).toHaveText(/^probe-/);
  await expect(hit).toHaveAttribute("aria-selected", "true");
  await expect(page.locator('.search-hit[aria-selected="true"]')).toHaveCount(1);
  await page.waitForTimeout(300);
  expect(await top()).toBe(before);
});

test("a pressed result is whole and clear of the fade at the list's end", async ({ page, request }) => {
  const many = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`many-${i}.md`, "# Many\n\nneedle one\n\nneedle two\n"]));
  await page.setViewportSize({ width: 1280, height: 700 });
  await boot(page, request, { extras: many });
  await page.locator("#sidebar-search").click();
  await page.locator("#search-query").fill("needle");
  await expect(page.locator(".search-hit")).toHaveCount(24);
  const results = page.locator("#search-results");
  // The last row of which only the top shows.
  const cut = await results.evaluate(list => {
    const bottom = list.getBoundingClientRect().bottom;
    const rows = [...list.querySelectorAll(".search-hit")];
    const index = rows.findIndex(row => row.getBoundingClientRect().bottom > bottom - 40);
    list.scrollTop += rows[index]!.getBoundingClientRect().top - bottom + 8;
    return index;
  });
  const hit = page.locator(".search-hit").nth(cut);
  const at = await hit.boundingBox();
  await page.mouse.click(at!.x + 30, at!.y + 4);
  await expect(hit).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => hit.evaluate(row => {
    const list = row.closest("#search-results")!;
    return list.getBoundingClientRect().bottom - parseFloat(getComputedStyle(list).scrollPaddingBottom) - row.getBoundingClientRect().bottom;
  })).toBeGreaterThanOrEqual(-1);
});

test("sidebar controls have at least 24px hit areas and no text under 11px", async ({ page, request }) => {
  await boot(page, request, { git: true });
  for (const selector of ["#connection-state", '[data-pane-collapse="files"]', "#files-pane-filter-changed", "#files-query", "#sidebar-search"]) {
    expect(await hitHeight(page.locator(selector)), selector).toBeGreaterThanOrEqual(24);
  }
  const small = await page.locator(".sidebar").evaluate(sidebar => [...sidebar.querySelectorAll("*")]
    .filter(element => element.getClientRects().length > 0 && [...element.childNodes].some(node => node.nodeType === 3 && node.textContent!.trim())
      // A label at size zero shows its short form in `::before` instead.
      && parseFloat(getComputedStyle(element, parseFloat(getComputedStyle(element).fontSize) === 0 ? "::before" : null).fontSize) < 11)
    .map(element => element.textContent!.trim()));
  expect(small).toEqual([]);
});

async function rect(target: Locator) {
  const box = await target.boundingBox();
  if (!box) throw new Error("no box");
  return box;
}

test("Search without a query takes its input only; with results it and Files both stay usable", async ({ page, request }) => {
  await boot(page, request);
  const search = page.locator('[data-pane-id="search"]');
  const files = page.locator('[data-pane-id="files"]');
  const before = (await rect(files)).height;
  await page.getByRole("button", { name: "Search in files", exact: true }).click();
  await expect(page.locator("#search-query")).toBeFocused();
  await expect.poll(async () => (await rect(search)).height).toBeLessThan(130);
  await expect(page.locator('[data-pane-resizer="search"]')).toBeHidden();
  expect((await rect(files)).height).toBeGreaterThan(before - 130);
  // Files is the last pane shown: there is nothing below it to trade with.
  await expect(page.locator('[data-pane-resizer="files"]')).toBeHidden();

  await page.keyboard.type("setup");
  await expect(page.locator(".search-hit").first()).toBeVisible();
  await expect(page.locator('[data-pane-resizer="search"]')).toBeVisible();
  await expect.poll(async () => (await rect(search)).height).toBeGreaterThan(180);
  expect((await rect(files)).height).toBeGreaterThan(180);
});

test("Search takes the height Files has no rows for, and its last lines fade while more results follow", async ({ page, request }) => {
  await boot(page, request);
  await page.setViewportSize({ width: 1280, height: 1300 });
  await page.keyboard.press("ControlOrMeta+Shift+f");
  await page.keyboard.type("the");
  await expect(page.locator(".search-hit").nth(3)).toBeVisible();
  const search = page.locator('[data-pane-id="search"]');
  const stack = await rect(page.locator(".pane-stack"));
  // Two fifths of the stack is what it asks for by itself.
  await expect.poll(async () => (await rect(search)).height).toBeGreaterThan(stack.height * 0.45);
  const rows = page.locator("#tree [data-type=item]");
  const files = await rect(page.locator('[data-pane-id="files"]'));
  const last = await rect(rows.last());
  expect(last.y + last.height).toBeLessThanOrEqual(files.y + files.height);

  await page.setViewportSize({ width: 1280, height: 560 });
  const results = page.locator(".search-results");
  await expect(results).toHaveAttribute("data-overflow-below", "");
  await expect(results).not.toHaveCSS("mask-image", "none");
  await results.hover();
  await page.mouse.wheel(0, 20000);
  await expect(results).not.toHaveAttribute("data-overflow-below", "");
  await expect(results).toHaveCSS("mask-image", "none");
});

test("typing in the filename filter beside Search's results moves no pane", async ({ page, request }) => {
  await boot(page, request);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.keyboard.press("ControlOrMeta+Shift+f");
  await page.keyboard.type("the");
  await expect(page.locator(".search-hit").nth(3)).toBeVisible();
  const query = page.locator("#files-query");
  await query.click();
  await waitForTreeIdle(page);
  const before = await rect(query);
  const results = await rect(page.locator('[data-pane-id="search"]'));
  for (const letter of "setup") {
    await page.keyboard.type(letter);
    await waitForTreeIdle(page);
    expect(await rect(query)).toEqual(before);
  }
  await expect(treeRow(page, "guides/setup.md")).toBeVisible();
  expect(await rect(page.locator('[data-pane-id="search"]'))).toEqual(results);
  await page.keyboard.press("Escape");
  await waitForTreeIdle(page);
  expect(await rect(query)).toEqual(before);
});

test("a filename filter without a match offers to search in the files for the same word", async ({ page, request }) => {
  await boot(page, request);
  await page.locator("#files-query").fill("prerequisites");
  const message = page.locator("#tree-empty-message");
  await expect(message).toContainText("No files match “prerequisites”.");
  await message.getByRole("button", { name: "Search in files instead" }).click();
  await expect(page.locator("#search-query")).toBeFocused();
  await expect(page.locator("#search-query")).toHaveValue("prerequisites");
});

test("an empty Usage says what it shows, and a read nobody can answer is not offered", async ({ page, request }) => {
  await boot(page, request);
  await page.locator("#panels-toggle").click();
  await page.locator('#panels-menu label:has-text("Usage") input').check();
  const usage = page.locator('[data-pane-id="usage"]');
  await expect(usage.locator(".pane-empty")).toContainText("Shows how much of your plan’s limits you have used");
  const read = usage.locator("[data-usage-read=start]");
  await expect(read).toHaveAttribute("hidden", "");
  await expect(read).toBeHidden();
});

test("the Search button says its name once", async ({ page, request }) => {
  await boot(page, request);
  await expect(page.locator(".sidebar-tools-row")).toMatchAriaSnapshot(`- button "Search in files"`);
  await expect(page.locator("#sidebar-search .terminal-toggle-label")).toHaveAttribute("aria-hidden", "true");
});

test("a file the filter hides says so when it opens, and Clear filter leads to its row", async ({ page, request }) => {
  await boot(page, request);
  const query = page.locator("#files-query");
  const notice = page.locator("#files-hidden-notice");
  // Typed over the open file, the filter hides it on purpose.
  await query.fill("diagram");
  await expect(treeRow(page, "README.md")).toHaveCount(0);
  await expect(notice).toBeHidden();
  await page.keyboard.press("ControlOrMeta+Shift+f");
  await page.keyboard.type("setup");
  const hit = page.locator('.search-hit[aria-label^="guides/setup.md"]').first();
  await hit.click();
  await expect(page.locator("#preview-path")).toHaveText("guides/setup.md");
  await expect(notice).toHaveText("The filter hides setup.md.Clear filter");
  await notice.getByRole("button", { name: "Clear filter" }).click();
  await expect(query).toHaveValue("");
  await expect(notice).toBeHidden();
  await expect(treeRow(page, "guides/setup.md")).toBeFocused();
  await expect(treeRow(page, "guides/setup.md")).toBeInViewport({ ratio: 1 });
});

test("ArrowDown from a Recent query reveals its first match even when that row is not mounted", async ({ page, request }) => {
  const extras = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`many/file-${i}.md`, `# ${i}\n`]));
  await boot(page, request, { extras });
  await page.locator("#files-pane-filter-recent").click();
  const query = page.locator("#files-query");
  await query.fill("many/");
  await expect(page.locator("#document-count")).toHaveText("150");
  const first = page.locator('#recent-files [aria-posinset="1"] .recent-file-open');
  await expect(first).toBeVisible();
  await page.locator("#recent-files").evaluate(list => { list.scrollTop = list.scrollHeight; });
  await expect(first).toHaveCount(0);
  await query.fill("many/file");
  await expect(first).toHaveCount(0);
  await query.press("ArrowDown");
  await expect(first).toBeFocused();
  await expect(first).toBeInViewport();
});

test("Recent leads to the open file's row, however far down its list", async ({ page, request }) => {
  const extras = Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`many/file-${String(i).padStart(3, "0")}.md`, `# ${i}\n`]));
  await boot(page, request, { extras });
  await page.locator("#files-pane-filter-recent").click();
  const rows = page.locator("#recent-files .recent-file-open");
  await expect(rows.first()).toBeVisible();
  const list = page.locator("#recent-files");
  await list.evaluate(node => { node.scrollTop = node.scrollHeight; });
  const last = page.locator("#recent-files .recent-file").last().locator(".recent-file-open");
  await expect.poll(() => list.evaluate(node => Math.round(node.scrollHeight - node.clientHeight - node.scrollTop))).toBeLessThanOrEqual(1);
  const path = (await last.getAttribute("data-path"))!;
  const row = page.locator(`#recent-files .recent-file-open[data-path="${path}"]`);
  await last.click();
  await expect(row).toHaveAttribute("aria-current", "true");

  // Loaded anew, the list has no row to keep for its focus.
  await page.reload();
  await expect(rows.first()).toBeVisible();
  await expect(page.locator("#preview-path")).toHaveText(path);
  await list.evaluate(node => { node.scrollTop = 0; });
  await expect(row).toHaveCount(0);
  await page.locator("#files-query").press("ArrowDown");
  await expect(row).toBeFocused();
  await expect(row).toBeInViewport({ ratio: 0.95 });

  // The file the filter hid is the one Clear filter leads to.
  const query = page.locator("#files-query"), notice = page.locator("#files-hidden-notice");
  await query.fill("many/file-00");
  await expect(row).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+Shift+f");
  await page.keyboard.type("setup");
  await page.locator('.search-hit[aria-label^="guides/setup.md"]').first().click();
  await notice.getByRole("button", { name: "Clear filter" }).click();
  await expect(page.locator('#recent-files .recent-file-open[data-path="guides/setup.md"]')).toBeFocused();
});

test("the tree stands on the sidebar's own surface in light and dark", async ({ page, request }) => {
  await boot(page, request);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    const surface = await page.locator(".sidebar").evaluate(node => getComputedStyle(node).backgroundColor);
    await expect(page.locator("#tree")).toHaveCSS("background-color", surface);
  }
});

test("the open file is in view in a tree longer than its pane", async ({ page, request }) => {
  await boot(page, request);
  await page.setViewportSize({ width: 1280, height: 520 });
  await page.goto("/guides/setup.md");
  await expect(page.locator("#preview-path")).toHaveText("guides/setup.md");
  await expect(treeRow(page, "guides/setup.md")).toBeInViewport({ ratio: 1 });
});

test("the Terminal button writes its shortcut in the platform's way, and drops the badge before its label is cut", async ({ page, request }) => {
  await boot(page, request);
  const button = page.locator("#terminal-toggle");
  const badge = button.locator("kbd");
  const mac = await page.evaluate(() => navigator.platform.startsWith("Mac"));
  await expect(button).toHaveAttribute("title", mac ? "Toggle terminal panel (⌃`)" : "Toggle terminal panel (Ctrl+`)");
  const whole = () => button.locator(".terminal-toggle-label").evaluate(label => label.scrollWidth <= label.clientWidth);
  await expect(badge).toBeHidden();
  expect(await whole()).toBe(true);
  const divider = page.locator("#sidebar-resizer");
  await divider.focus();
  for (let step = 0; step < 10; step += 1) await page.keyboard.press("ArrowRight");
  await expect(badge).toBeVisible();
  await expect(badge).toHaveText(mac ? "⌃`" : "Ctrl+`");
  expect(await whole()).toBe(true);
});

test("the selected segment is lighter than its track in the dark theme", async ({ page, request }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await boot(page, request);
  for (const selector of ["#files-pane-filter [aria-checked=true]", "#view-control [aria-checked=true]"]) {
    const [segment, track] = await page.locator(selector).first().evaluate(element => {
      const light = (color: string) => (color.match(/[\d.]+/g) ?? []).slice(0, 3).reduce((sum, value) => sum + Number(value), 0);
      return [light(getComputedStyle(element).backgroundColor), light(getComputedStyle(element.parentElement!).backgroundColor)];
    });
    expect(segment).toBeGreaterThan(track! + 45);
  }
});

test.describe("touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("search is offered in the Files tab, and its controls and hits are 44px", async ({ page, request }) => {
    await boot(page, request);
    await page.getByRole("tab", { name: "Files" }).tap();
    for (const selector of ["#sidebar-search", "#panels-toggle", "#files-pane-filter-changed", "#files-query-toggle", '[data-pane-hide="files"]', "#connection-state"]) {
      expect(await hitHeight(page.locator(selector)), selector).toBeGreaterThanOrEqual(44);
    }
    await page.locator("#sidebar-search").tap();
    await expect(page.locator("#search-query")).toBeFocused();
    await page.locator("#search-query").fill("setup");
    const hit = page.locator(".search-hit").first();
    await expect(hit).toBeVisible();
    expect(await hitHeight(hit)).toBeGreaterThanOrEqual(44);
  });

  test("the status control moves nothing while it tries to connect", async ({ page, request }) => {
    await boot(page, request);
    await page.getByRole("tab", { name: "Files" }).tap();
    await expectStillWhileAttempting(page);
  });

  test("tree rows and pane titles are 44px, and an empty Search gives way to Files", async ({ page, request }) => {
    await boot(page, request);
    await page.locator("#touch-tab-files").tap();
    const row = treeRow(page, "README.md");
    await expect(row).toBeVisible();
    expect((await rect(row)).height).toBeGreaterThanOrEqual(44);
    for (const title of await page.locator(".pane-toggle").filter({ visible: true }).all()) {
      expect((await rect(title)).height).toBeGreaterThanOrEqual(44);
    }
    await page.getByRole("button", { name: "Search in files", exact: true }).tap();
    await expect(page.locator("#search-query")).toBeVisible();
    await expect(row).toBeHidden();
    await page.locator("#touch-tab-preview").tap();
    await page.locator("#touch-tab-files").tap();
    await expect(row).toBeVisible();
    await row.tap();
    await expect(page.locator("html")).toHaveAttribute("data-active-tab", "preview");
  });
});

const paneHeight = async (page: Page, id: string) => (await page.locator(`[data-pane-id="${id}"]`).boundingBox())!.height;
const storedHeight = (page: Page, id: string) => page.evaluate(pane => {
  const key = Object.keys(localStorage).find(name => name.endsWith("uatu:sidebar-panes"));
  return key ? JSON.parse(localStorage.getItem(key)!)[pane].height : null;
}, id);

test("Files asked for in the rail gets the room, and a height the user set for Search comes back", async ({ page, request }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  const extras = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`probe-${index}.md`, `# Probe ${index}\n\nneedle\n`]));
  await boot(page, request, { extras });
  await page.locator("#sidebar-search").click();
  await page.locator("#search-query").fill("needle");
  await expect(page.locator(".search-hit").first()).toBeVisible();
  const divider = (await page.locator('[data-pane-resizer="search"]').boundingBox())!;
  await page.mouse.move(divider.x + divider.width / 2, divider.y + 6);
  await page.mouse.down();
  await page.mouse.move(divider.x + divider.width / 2, divider.y + 26, { steps: 4 });
  await page.mouse.up();
  const stored = await storedHeight(page, "search");
  expect(stored).toBeGreaterThan(0);
  const [search, files] = [await paneHeight(page, "search"), await paneHeight(page, "files")];

  await page.locator("#sidebar-collapse").click();
  await page.locator("#rail-files").click();
  await expect.poll(() => paneHeight(page, "files")).toBeGreaterThan(files + 60);
  await expect(page.locator(".search-hit").first()).toBeVisible();
  expect(await storedHeight(page, "search")).toBe(stored);

  await page.locator("#search-query").click();
  await page.keyboard.type("x");
  await page.keyboard.press("Backspace");
  await expect.poll(async () => Math.abs(await paneHeight(page, "search") - search)).toBeLessThanOrEqual(1);
});

test("Skip to Files moves no pane while Files has a useful height, and otherwise leaves Search whole rows", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const extras = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`probe-${index}.md`, `# Probe ${index}\n\nneedle\n`]));
  await boot(page, request, { extras });
  await page.locator("#sidebar-search").click();
  await page.locator("#search-query").fill("needle");
  await expect(page.locator(".search-hit").first()).toBeVisible();
  const skip = async () => {
    await page.locator('.skip-links [data-skip-to="files"]').focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#files-query")).toBeFocused();
    await page.waitForTimeout(200);
  };
  const heights = async () => [Math.round(await paneHeight(page, "search")), Math.round(await paneHeight(page, "files"))];
  await page.waitForTimeout(200);
  const before = await heights();
  await skip();
  expect(await heights()).toEqual(before);

  // A shorter window: Files has less than seven rows and asks for more.
  await page.setViewportSize({ width: 1440, height: 760 });
  await page.waitForTimeout(200);
  const short = await heights();
  await skip();
  await expect.poll(async () => (await heights())[1]).toBeGreaterThan(short[1]! + 30);
  const cut = () => page.locator("#search-results").evaluate(list => {
    const foot = list.getBoundingClientRect().top + list.clientHeight;
    return [...list.querySelectorAll(".search-file-path, .search-hit")].map(row => row.getBoundingClientRect())
      .filter(row => row.top < foot - 1 && row.bottom > foot + 1).length;
  });
  expect(await cut()).toBe(0);
  // Asked again, nothing moves.
  const asked = await heights();
  await skip();
  expect(await heights()).toEqual(asked);
});

test("a press on the last row above a pane's divider opens the row", async ({ page, request }) => {
  const extras = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`probe-${String(index).padStart(2, "0")}.md`, `# Probe ${index}\n`]));
  await boot(page, request, { extras });
  await page.locator("#panels-toggle").click();
  await page.locator("#panels-menu").getByRole("checkbox", { name: "Git Log" }).check();
  await page.keyboard.press("Escape");
  const divider = page.locator('[data-pane-resizer="files"]');
  // Away from the open file, which is in view at the foot of the list.
  await page.locator("#tree").hover();
  await page.mouse.wheel(0, -4000);
  await expect.poll(() => page.locator("#tree").evaluate(host => host.shadowRoot!.querySelector('[data-item-path="README.md"]') === null)).toBe(true);
  await waitForTreeIdle(page);
  const [line, tree] = [(await divider.boundingBox())!, (await page.locator("#tree").boundingBox())!];
  expect(line.height).toBeGreaterThanOrEqual(12);
  expect(line.y).toBeGreaterThanOrEqual(tree.y + tree.height - 0.5);
  await page.mouse.click(tree.x + 80, tree.y + tree.height - 2);
  await expect(page.locator("#preview-path")).toHaveText(/probe-\d\d\.md/);
});

test("Follow brings the row of the file it opens into view, unless the pointer is in the tree", async ({ page, request }) => {
  const extras = Object.fromEntries(Array.from({ length: 80 }, (_, index) => [`probe-${String(index).padStart(2, "0")}.md`, `# Probe ${index}\n`]));
  await boot(page, request, { extras });
  const inView = (path: string) => page.evaluate(name => {
    const host = document.querySelector("#tree")!;
    const row = host.shadowRoot!.querySelector(`[data-item-path="${name}"]`)?.getBoundingClientRect();
    const box = host.getBoundingClientRect();
    return row !== undefined && row.top >= box.top - 1 && row.bottom <= box.bottom + 1;
  }, path);
  await page.locator("#follow-toggle").click();
  await expect(page.locator("#follow-toggle")).toHaveAttribute("aria-pressed", "true");
  for (const name of ["probe-75.md", "probe-03.md"]) {
    await fs.writeFile(workspacePath(name), `# Written ${name}\n`);
    await expect(page.locator("#preview-path")).toHaveText(name);
    await expect.poll(() => inView(name)).toBe(true);
  }
  await page.locator("#tree").hover();
  await fs.writeFile(workspacePath("probe-70.md"), "# Written again\n");
  await expect(page.locator("#preview-path")).toHaveText("probe-70.md");
  await page.waitForTimeout(300);
  expect(await inView("probe-70.md")).toBe(false);
});

for (const size of [{ width: 800, height: 700 }, { width: 640, height: 450 }]) {
  test(`${size.width}x${size.height}: the drawer keeps its header whole, and Escape in Search clears, then closes it`, async ({ page, request }) => {
    await page.setViewportSize(size);
    await boot(page, request);
    const sidebar = page.locator("#sidebar");
    const query = page.locator("#search-query");
    const opener = page.locator("#rail-search");
    await opener.click();
    await expect(query).toBeFocused();
    await page.keyboard.type("the");
    await expect(page.locator(".search-hit").first()).toBeVisible();

    // Files comes forward with Search and Change Overview over it: the panes
    // may scroll, the header does not.
    await page.locator("#sidebar-collapse").click();
    await page.locator("#rail-files").click();
    await expect(page.locator("#files-query")).toBeFocused();
    await expect(page.locator("#files-query")).toBeInViewport({ ratio: 1 });
    await page.waitForTimeout(300);
    await expect(sidebar.locator(".sidebar-header")).toBeInViewport({ ratio: 1 });
    expect(await sidebar.evaluate(element => [element.scrollTop, element.scrollHeight - element.clientHeight])).toEqual([0, 0]);
    if (size.height === 700) await expect(page.locator('[data-pane-id="change-overview"] .pane-header')).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    await expect(sidebar).toBeHidden();

    await opener.click();
    await expect(query).toHaveValue("the");
    await page.keyboard.press("Escape");
    await expect(query).toHaveValue("");
    await expect(query).toBeFocused();
    await expect(sidebar).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sidebar).toBeHidden();
    await expect(opener).toBeFocused();

    // From the shortcut: back to what had the focus.
    await page.locator("#rail-files").focus();
    await page.keyboard.press("ControlOrMeta+Shift+f");
    await expect(query).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator("#rail-files")).toBeFocused();
  });
}
