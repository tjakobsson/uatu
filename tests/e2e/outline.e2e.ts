import { expect, test } from "./fixtures";

import { openTreeFile, treeRow } from "./tree-helpers";
import { standardBeforeEach } from "./fixtures";
import { installClipboardMock, readClipboardMock } from "./chat-helpers";
import { chooseView } from "./view-helpers";

test.beforeEach(async ({ page, request }) => {
  await standardBeforeEach(page, request);
});

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

test("outline toggle opens a panel listing the AsciiDoc headings", async ({ page }) => {
  await openTreeFile(page, "asciidoc-cheatsheet.adoc");
  await expect(page.locator("#preview-title")).toHaveText("AsciiDoc Cheat Sheet");

  const toggle = page.locator("#outline-toggle");
  await expect(toggle).toBeVisible();

  // Closed by default — the panel is not shown until the toggle is clicked.
  await expect(page.locator(".uatu-outline")).toBeHidden();

  await toggle.click();
  await expect(page.locator(".uatu-outline")).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");

  const links = page.locator(".uatu-outline-link");
  await expect(links.first()).toHaveText("AsciiDoc Cheat Sheet");
  // The cheatsheet is heading-rich; a handful is plenty to prove enumeration.
  expect(await links.count()).toBeGreaterThan(5);

  // Close again via the toggle.
  await toggle.click();
  await expect(page.locator(".uatu-outline")).toBeHidden();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
});

test("outline works for Markdown documents too", async ({ page }) => {
  await openTreeFile(page, "links-demo.md");
  await expect(page.locator("#preview-path")).toHaveText("links-demo.md");

  await page.locator("#outline-toggle").click();
  await expect(page.locator(".uatu-outline")).toBeVisible();
  const links = page.locator(".uatu-outline-link");
  await expect(links.first()).toHaveText("Markdown Cross-Document Links");
  expect(await links.count()).toBe(4);
});

test("the pressed outline button looks pressed under the pointer too", async ({ page }) => {
  const button = page.locator("#outline-toggle");
  const look = () => button.evaluate(node => (({ color, backgroundColor, borderColor }) => [color, backgroundColor, borderColor])(getComputedStyle(node)));
  await button.focus();
  await page.keyboard.press("Enter");
  await expect(button).toHaveAttribute("aria-pressed", "true");
  await page.mouse.move(0, 0);
  await page.waitForTimeout(250);
  const pressed = await look();
  await button.hover();
  await page.waitForTimeout(250);
  expect(await look()).toEqual(pressed);
});

test("Escape closes the open outline", async ({ page }) => {
  await openTreeFile(page, "asciidoc-cheatsheet.adoc");
  await page.locator("#outline-toggle").click();
  await expect(page.locator(".uatu-outline")).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(page.locator(".uatu-outline")).toBeHidden();
  await expect(page.locator("#outline-toggle")).toHaveAttribute("aria-pressed", "false");
});

test("the outline follows the Preview in Tab order and gives the focus back", async ({ page }) => {
  await openTreeFile(page, "links-demo.md");
  const toggle = page.locator("#outline-toggle");
  await toggle.click();
  await expect(page.locator(`#${await toggle.getAttribute("aria-controls")}`)).toBeVisible();

  // From the last heading, Tab goes on to Chat instead of skipping back.
  await page.locator(".uatu-outline-link").last().focus();
  await page.keyboard.press("Tab");
  await expect(page.locator("#chat-expand")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(page.locator(".uatu-outline-link").last()).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(page.locator(".uatu-outline")).toBeHidden();
  await expect(toggle).toBeFocused();
});

test("clicking an entry scrolls to the heading and marks it active", async ({ page }) => {
  await openTreeFile(page, "asciidoc-cheatsheet.adoc");
  await page.locator("#outline-toggle").click();
  await expect(page.locator(".uatu-outline")).toBeVisible();

  const tablesLink = page.locator(".uatu-outline-link", { hasText: "Tables" });
  await tablesLink.click();
  await expect(tablesLink).toHaveClass(/is-active/);

  // The "Tables" heading should settle near the top of the scroll viewport.
  // Smooth-scroll is async, so poll until it lands in the upper region (the
  // sticky preview-header occupies the very top, so allow for its offset).
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const heading = Array.from(document.querySelectorAll<HTMLElement>("#preview h2")).find(
          h => (h.textContent ?? "").trim() === "Tables",
        );
        const shell = document.querySelector<HTMLElement>(".preview-shell");
        if (!heading || !shell) return Number.POSITIVE_INFINITY;
        const hr = heading.getBoundingClientRect();
        const sr = shell.getBoundingClientRect();
        return hr.top - sr.top;
      }),
    )
    .toBeLessThan(150);
  // …and once it has landed, the scroll-spy agrees: the clicked entry stays
  // active instead of settling on the heading before it.
  await expect(tablesLink).toHaveClass(/is-active/);
  await expect(page.locator(".uatu-outline-link.is-active")).toHaveCount(1);
  await expect(tablesLink).toHaveAttribute("aria-current", "location");
  await expect(page.locator(".uatu-outline-link[aria-current]")).toHaveCount(1);
});

test("scroll-spy highlights the heading scrolled into view", async ({ page }) => {
  await openTreeFile(page, "asciidoc-cheatsheet.adoc");
  await page.locator("#outline-toggle").click();
  await expect(page.locator(".uatu-outline")).toBeVisible();

  await page.evaluate(() => {
    const shell = document.querySelector<HTMLElement>(".preview-shell");
    shell?.scrollTo({ top: shell.scrollHeight });
  });

  // Scrolled to the very bottom, the *last* heading must be active. The closing
  // sections live in the final screenful with no scroll runway to push them to
  // a top trigger band, so a naive observer would leave the highlight stuck on
  // an earlier heading — this guards that regression.
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const links = Array.from(document.querySelectorAll(".uatu-outline-link"));
        const activeIndex = links.findIndex(link => link.classList.contains("is-active"));
        return activeIndex === links.length - 1;
      }),
    )
    .toBe(true);

  // Back at the top, the first heading is active again.
  await page.evaluate(() => {
    const shell = document.querySelector<HTMLElement>(".preview-shell");
    shell?.scrollTo({ top: 0 });
  });
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const links = Array.from(document.querySelectorAll(".uatu-outline-link"));
        return links.findIndex(link => link.classList.contains("is-active"));
      }),
    )
    .toBe(0);
});

test("filter narrows the visible entries without losing tracking", async ({ page }) => {
  await openTreeFile(page, "asciidoc-cheatsheet.adoc");
  await page.locator("#outline-toggle").click();
  await expect(page.locator(".uatu-outline")).toBeVisible();

  await page.locator(".uatu-outline-filter").fill("tables");
  const visibleLinks = page.locator(".uatu-outline-link:not([hidden])");
  await expect(visibleLinks).toHaveCount(1);
  await expect(visibleLinks.first()).toHaveText("Tables");

  // Clearing the filter restores every entry.
  await page.locator(".uatu-outline-filter").fill("");
  await expect.poll(() => page.locator(".uatu-outline-link:not([hidden])").count()).toBeGreaterThan(5);
});

async function panelSize(page: import("@playwright/test").Page): Promise<{ w: number; h: number }> {
  const box = await page.locator(".uatu-outline").boundingBox();
  if (!box) throw new Error("outline panel not visible");
  return { w: Math.round(box.width), h: Math.round(box.height) };
}

test("outline docks: reflows the document and stays inside the preview", async ({ page }) => {
  await openTreeFile(page, "asciidoc-cheatsheet.adoc");
  await page.locator("#outline-toggle").click();
  await expect(page.locator(".uatu-outline")).toBeVisible();

  // Always docked — the preview reserves a gutter so content clears the panel.
  await expect(page.locator(".preview-shell")).toHaveClass(/is-outline-docked/);
  const layout = await page.evaluate(() => {
    const panel = document.querySelector(".uatu-outline")?.getBoundingClientRect();
    const shell = document.querySelector(".preview-shell")?.getBoundingClientRect();
    const heading = document.querySelector<HTMLElement>("#preview h1, #preview h2");
    if (!panel || !shell || !heading) return null;
    return {
      clears: heading.getBoundingClientRect().right <= panel.left + 1,
      insideShell: panel.top >= shell.top && panel.bottom <= shell.bottom + 1,
    };
  });
  expect(layout).not.toBeNull();
  expect(layout!.clears).toBe(true);
  expect(layout!.insideShell).toBe(true);
});

test("left-edge resizer changes the width (docked edge fixed); width persists", async ({ page }) => {
  await openTreeFile(page, "asciidoc-cheatsheet.adoc");
  await page.locator("#outline-toggle").click();
  await expect(page.locator(".uatu-outline")).toBeVisible();
  const before = await panelSize(page);
  const rightBefore = await page.evaluate(
    () => document.querySelector(".uatu-outline")!.getBoundingClientRect().right,
  );

  const handle = page.locator(".uatu-outline-resizer");
  const hb = (await handle.boundingBox())!;
  // Drag the left edge leftward → wider; the docked right edge must not move.
  await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
  await page.mouse.down();
  await page.mouse.move(hb.x - 120, hb.y + hb.height / 2, { steps: 8 });
  await page.mouse.up();

  const after = await panelSize(page);
  expect(after.w).toBeGreaterThan(before.w + 80);
  const rightAfter = await page.evaluate(
    () => document.querySelector(".uatu-outline")!.getBoundingClientRect().right,
  );
  expect(Math.round(rightAfter)).toBe(Math.round(rightBefore));

  // Width persists across reload.
  await page.reload();
  await expect(treeRow(page, "README.md")).toBeVisible();
  await openTreeFile(page, "asciidoc-cheatsheet.adoc");
  await page.locator("#outline-toggle").click();
  await expect(page.locator(".uatu-outline")).toBeVisible();
  const reloaded = await panelSize(page);
  expect(Math.abs(reloaded.w - after.w)).toBeLessThan(6);
});

test("closing the outline releases the document gutter", async ({ page }) => {
  await openTreeFile(page, "asciidoc-cheatsheet.adoc");
  await page.locator("#outline-toggle").click();
  await expect(page.locator(".preview-shell")).toHaveClass(/is-outline-docked/);

  await page.locator("#outline-toggle").click();
  await expect(page.locator(".uatu-outline")).toBeHidden();
  await expect(page.locator(".preview-shell")).not.toHaveClass(/is-outline-docked/);
});

test("outline stays over the preview when the terminal is right-docked", async ({ page }) => {
  await openTreeFile(page, "asciidoc-cheatsheet.adoc");

  // Right-dock the terminal first — this turns .main-stack into a row with the
  // terminal occupying the right side, where the overlay used to wrongly anchor.
  // (Dock before opening the outline so the overlay doesn't cover the dock
  // toggle during setup.)
  await page.locator("#terminal-toggle").click();
  await expect(page.locator("#terminal-panel")).toBeVisible();
  await page.locator("#terminal-dock-toggle").click();
  await expect(page.locator("#terminal-panel")).toHaveAttribute("data-dock", "right");

  await page.locator("#outline-toggle").click();
  await expect(page.locator(".uatu-outline")).toBeVisible();

  // The overlay must anchor inside the preview-shell and clear the terminal.
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const panel = document.querySelector(".uatu-outline")?.getBoundingClientRect();
        const shell = document.querySelector(".preview-shell")?.getBoundingClientRect();
        const term = document.querySelector("#terminal-panel")?.getBoundingClientRect();
        if (!panel || !shell || !term) return false;
        const withinShell = panel.right <= shell.right + 1 && panel.left >= shell.left - 1;
        const clearOfTerminal = panel.right <= term.left + 1;
        return withinShell && clearOfTerminal;
      }),
    )
    .toBe(true);
});

test("Source keeps Copy, and shows the outline as unavailable", async ({ page }) => {
  await openTreeFile(page, "asciidoc-cheatsheet.adoc");
  await expect(page.locator("#outline-toggle")).toBeVisible();
  await expect(page.locator("#copy-source-action")).toBeVisible();

  // Source has no headings to list. The actions keep their places, so nothing
  // moves under the pointer when the view changes.
  await chooseView(page, "source");
  await expect(page.locator("#outline-toggle")).toBeDisabled();
  await expect(page.locator("#copy-source-action")).toBeEnabled();

  await chooseView(page, "rendered");
  await expect(page.locator("#outline-toggle")).toBeEnabled();
});

test("copy-source copies the raw document text to the clipboard", async ({ page }) => {
  await installClipboardMock(page);
  await openTreeFile(page, "asciidoc-cheatsheet.adoc");
  // Wait for the document SWITCH, not just the button: #copy-source-action
  // is already visible for the initially-loaded README, and copying before
  // the switch lands grabs the wrong document (recurring CI flake).
  await expect(page.locator("#preview-title")).toHaveText("AsciiDoc Cheat Sheet");
  await expect(page.locator("#copy-source-action")).toBeVisible();

  await page.locator("#copy-source-action").click();
  await expect(page.locator("#copy-source-action")).toHaveClass(/is-copied/);

  const clipboard = await readClipboardMock(page);
  expect(clipboard).toContain("= AsciiDoc Cheat Sheet");
  expect(clipboard).toContain(":toc:");
});

test("closing the outline keeps the reading position", async ({ page }) => {
  // Where the "Tables" heading sits in the viewport.
  const top = () => page.locator("#preview h2", { hasText: "Tables" }).first().evaluate(heading => heading.getBoundingClientRect().top);
  // A real click where the toggle is: click() would first scroll the pinned
  // header to its static place.
  const toggle = async () => {
    const box = (await page.locator("#outline-toggle").boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  };
  await openTreeFile(page, "asciidoc-cheatsheet.adoc");
  await page.locator("#outline-toggle").click();
  await page.locator(".uatu-outline-link", { hasText: "Tables" }).click();
  await expect.poll(top).toBeLessThan(220);
  // Close mid-scroll or after it, the heading asked for is what stays.
  await page.keyboard.press("Escape");
  await expect(page.locator(".uatu-outline")).toBeHidden();
  await expect.poll(top).toBeLessThan(220);
  expect(await top()).toBeGreaterThan(0);

  const before = await top();
  await toggle();
  await expect(page.locator(".uatu-outline")).toBeVisible();
  await expect.poll(async () => Math.abs((await top()) - before)).toBeLessThan(2);
  await toggle();
  await expect(page.locator(".uatu-outline")).toBeHidden();
  await expect.poll(async () => Math.abs((await top()) - before)).toBeLessThan(2);
});

test("Enter in the filter opens the first match, and the filter is empty when the outline opens again", async ({ page }) => {
  await openTreeFile(page, "asciidoc-cheatsheet.adoc");
  await page.locator("#outline-toggle").click();
  const filter = page.locator(".uatu-outline input");
  // With nothing typed Enter goes nowhere: the document stays scrolled.
  const shell = page.locator(".preview-shell");
  await shell.evaluate(element => { element.scrollTop = 600; });
  await filter.press("Enter");
  await page.waitForTimeout(400);
  expect(await shell.evaluate(element => element.scrollTop)).toBe(600);
  await expect(filter).toBeFocused();
  const top = (heading: string) => page.locator("#preview :is(h2, h3)", { hasText: heading }).first().evaluate(element => element.getBoundingClientRect().top);
  // Lists, Checklist and Source Listings.
  await filter.fill("list");
  await filter.press("Enter");
  await expect.poll(() => top("Lists")).toBeLessThan(220);
  await page.keyboard.press("Escape");
  await expect(page.locator(".uatu-outline")).toBeHidden();
  await page.locator("#outline-toggle").click();
  await expect(filter).toHaveValue("");
  await expect(page.locator(".uatu-outline-link:visible")).not.toHaveCount(3);
  await page.keyboard.type("tables");
  await page.keyboard.press("Enter");
  await expect.poll(() => top("Tables")).toBeLessThan(220);
});

test("after choosing a heading by keyboard, Tab goes on from it; Escape without a choice returns to the button", async ({ page, request }) => {
  const sections = Array.from({ length: 12 }, (_, n) => `## Part ${n}\n\n[Link ${n}](#part-0)\n\n${"Text.\n\n".repeat(12)}`).join("\n");
  await request.post("/__e2e/reset", { data: { extras: { "parts.md": `---\ntitle: Parts\n---\n\n# Parts\n\n${sections}` } } });
  const toggle = page.locator("#outline-toggle");
  const heading = page.locator("#preview h2", { hasText: "Part 7" });
  const top = () => page.locator(".preview-shell").evaluate(shell => shell.scrollTop);
  // The rail stays open, the popover closes: the focus goes to the heading in both.
  for (const width of [1440, 760]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/parts.md");
    await expect(heading).toBeAttached();
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator(".uatu-outline-filter")).toBeFocused();
    await page.keyboard.type("part 7");
    await page.keyboard.press("Enter");
    await expect(heading).toBeFocused();
    await expect(heading).toBeInViewport();
    // The jump glides there: wait for it to rest.
    let last = -1;
    await expect.poll(async () => { const now = await top(); const rest = now === last && now > 0; last = now; return rest; }, { intervals: [150] }).toBe(true);
    await page.keyboard.press("Tab");
    await expect(page.locator("#preview a", { hasText: "Link 7" })).toBeFocused();
    expect(Math.abs(await top() - last)).toBeLessThan(2);
    // The heading is no tab stop, nor marked, once it is left.
    await expect(heading).not.toHaveAttribute("tabindex");
  }
  await toggle.click();
  await page.keyboard.press("Escape");
  await expect(toggle).toBeFocused();
});

test("a followed link in the document moves the focus along", async ({ page, request }) => {
  await request.post("/__e2e/reset", { data: { extras: { "toc.adoc": `= Toc\n\n<<end,Go>>\n\nlink:README.md[Other]\n\n${"Text.\n\n".repeat(60)}[#end]\n== End\n\nlink:README.md[Last]\n` } } });
  await page.goto("/toc.adoc");
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");
  await page.locator("#preview a", { hasText: "Go" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#preview h2", { hasText: "End" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.locator("#preview a", { hasText: "Last" })).toBeFocused();
});
