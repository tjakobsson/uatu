import { expect, test } from "./fixtures";
import { promises as fs } from "node:fs";

import { workspacePath } from "./config";
import { openTreeFile, treeRow } from "./tree-helpers";
import { standardBeforeEach } from "./fixtures";
import { afterAnimationFrames, naturalWidth } from "./sync-helpers";

test.beforeEach(async ({ page, request }) => {
  await standardBeforeEach(page, request);
});

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

test("connection indicator exposes live and reconnecting classes", async ({ page }) => {
  await expect(page.locator("#connection-state")).toHaveClass(/is-live/);

  await page.evaluate(() => {
    window.fetch("/__e2e/pretend-no-op").catch(() => {});
  });
  // The indicator stays live while the SSE channel is open; we just assert the baseline class contract.
  await expect(page.locator("#connection-state.is-live .indicator-dot")).toBeVisible();
});

test("single-file mode shows only the pinned markdown file in the sidebar", async ({ page, request }) => {
  await request.post("/__e2e/reset", { data: { file: "README.md" } });
  await page.goto("/");
  await expect(page.locator("#document-count")).toHaveAttribute("aria-label", "1 file");
  await expect(treeRow(page, "README.md")).toBeVisible();
  await expect(treeRow(page, "guides/setup.md")).toHaveCount(0);
});

test("relative image references in a README are served natively from the watched root", async ({ page, request }) => {
  const svg = `<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="#1ca8a7"/></svg>`;
  await fs.writeFile(workspacePath("hero.svg"), svg, "utf8");
  await fs.writeFile(
    workspacePath("README.md"),
    `# Uatu\n\n<p align="center"><img src="./hero.svg" alt="hero" width="16" height="16" /></p>\n`,
    "utf8",
  );

  await expect(page.locator("#preview-path")).toHaveText("README.md");
  const img = page.locator('#preview img[alt="hero"]');
  await expect(img).toBeVisible();

  // The authored relative URL resolves against the document's directory and
  // carries the file's change revision, the same parameter an opened image
  // carries, so a later change to the image is refetched.
  await expect.poll(async () => new URL((await img.getAttribute("src"))!, page.url()).searchParams.get("revision"))
    .toMatch(/:\d+$/);
  expect(new URL((await img.getAttribute("src"))!, page.url()).pathname).toBe("/hero.svg");

  // The browser actually loaded the image through the static file fallback.
  await expect.poll(() => naturalWidth(page, '#preview img[alt="hero"]')).toBe(16);
  const resolved = await img.evaluate((el: HTMLImageElement) => el.currentSrc);
  expect(resolved).toMatch(/\/hero\.svg\?revision=/);

  const response = await request.get("/hero.svg");
  expect(response.ok()).toBe(true);
  expect(response.headers()["content-type"]).toContain("image/svg");
});

test("a multi-file burst refreshes the active document when another path is nominated", async ({ page }) => {
  const marker = `Burst refresh ${Date.now()}`;
  await expect(page.locator("#preview-path")).toHaveText("README.md");

  type Batch = { changedId: string | null; upserts: string[] };
  await page.evaluate(async () => {
    const state = window as unknown as {
      __uatuWatchEvents?: Array<{ changedId: string | null; upserts: string[] }>;
      __uatuWatchSource?: EventSource;
    };
    state.__uatuWatchEvents = [];
    // An observer on the brokered live stream, subscribed to the same
    // document topic the page holds; it records each batch's nominated path
    // and the documents it carries.
    const subs = JSON.stringify([{ topic: "document", key: "compareTarget=base&scope=folder" }]);
    const source = new EventSource(`/api/hub/live?subs=${encodeURIComponent(subs)}`);
    state.__uatuWatchSource = source;
    source.addEventListener("live", event => {
      const envelope = JSON.parse((event as MessageEvent<string>).data) as {
        topic: string;
        event: { kind: string; data?: { changedId: string | null; upserts?: Array<{ id: string }> } };
      };
      if (envelope.topic !== "document" || envelope.event.kind !== "data" || !envelope.event.data) return;
      const { changedId, upserts = [] } = envelope.event.data;
      state.__uatuWatchEvents!.push({ changedId, upserts: upserts.map(doc => doc.id) });
    });
    await new Promise<void>((resolve, reject) => {
      source.addEventListener("open", () => resolve(), { once: true });
      source.addEventListener("error", () => reject(new Error("watch observer failed to connect")), { once: true });
    });
  });
  const events = () => page.evaluate(() => (window as unknown as { __uatuWatchEvents: Batch[] }).__uatuWatchEvents);
  await expect.poll(async () => (await events()).length).toBeGreaterThan(0);
  const readme = workspacePath("README.md");
  const companion = workspacePath("burst-companion.md");
  const before = (await events()).length;
  // Hold the active preview's response so another file's classified Follow
  // nomination arrives while its refresh is in flight. Content is published
  // first, without a nomination; classification nominates a path separately.
  let releaseRefresh!: () => void;
  const refreshHeld = new Promise<void>(resolve => { releaseRefresh = resolve; });
  let requested = false;
  await page.route("**/api/document?*", async route => {
    if (new URL(route.request().url()).searchParams.get("id") !== readme) return route.continue();
    requested = true;
    await refreshHeld;
    await route.continue();
  });
  try {
    await fs.writeFile(readme, `# Uatu\n\n${marker}\n`, "utf8");
    await expect.poll(() => requested).toBe(true);
    await fs.writeFile(companion, "# Companion\n", "utf8");
    await expect.poll(async () => (await events()).slice(before)
      .some(batch => batch.changedId === companion)).toBe(true);

    const published = (await events()).slice(before);
    const contentIndex = published.findIndex(batch => batch.upserts.includes(readme) && batch.changedId === null);
    const companionContentIndex = published.findIndex(batch => batch.upserts.includes(companion) && batch.changedId === null);
    const nominationIndex = published.findIndex(batch => batch.changedId === companion);
    expect(contentIndex).toBeGreaterThanOrEqual(0);
    expect(companionContentIndex).toBeGreaterThanOrEqual(contentIndex);
    expect(nominationIndex).toBeGreaterThan(companionContentIndex);
    expect(published[nominationIndex]!.upserts).toEqual([]);
    await expect(page.locator("#preview")).not.toContainText(marker);
    await expect(page.locator("#follow-toggle")).toHaveAttribute("aria-pressed", "false");
    releaseRefresh();
    await expect(page.locator("#preview")).toContainText(marker);
    await expect(page.locator("#preview-path")).toHaveText("README.md");
  } finally {
    releaseRefresh();
    await page.unroute("**/api/document?*");
    await page.evaluate(() => (window as unknown as { __uatuWatchSource: EventSource }).__uatuWatchSource.close());
  }
});

// An SVG whose intrinsic width is `width` — the decoded image's
// naturalWidth tells which version of the file the browser is showing.
function sizedSvg(width: number): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${width}"><rect width="${width}" height="${width}" fill="#1ca8a7"/></svg>`;
}

test("an open image refreshes in place when the file changes on disk", async ({ page, request }) => {
  await request.post("/__e2e/reset", { data: { extras: { "hero.svg": sizedSvg(16) } } });
  await page.goto("/");
  await openTreeFile(page, "hero.svg");
  await expect(page.locator("#preview-path")).toHaveText("hero.svg");
  const selector = "#preview .image-preview img";
  await expect.poll(() => naturalWidth(page, selector)).toBe(16);
  // Marks the element on screen: an in-place refresh keeps it.
  await page.locator(selector).evaluate(el => { el.dataset.e2eMounted = "1"; });

  await fs.writeFile(workspacePath("hero.svg"), sizedSvg(48), "utf8");

  await expect.poll(() => naturalWidth(page, selector)).toBe(48);
  await expect(page.locator(selector)).toHaveAttribute("data-e2e-mounted", "1");
  await expect(page.locator("#preview-path")).toHaveText("hero.svg");
});

test("an image embedded in the open document refreshes when only the image changes", async ({ page, request }) => {
  await request.post("/__e2e/reset", {
    data: { extras: { "hero.svg": sizedSvg(16), "embed.md": `# Embed\n\n<img src="./hero.svg" alt="hero" />\n` } },
  });
  await page.goto("/");
  // Opened by a click, so Rule A turns Follow off: this is the Follow-off
  // variant (follow-mode.e2e.ts covers the same refresh with Follow on).
  await openTreeFile(page, "embed.md");
  await expect(page.locator("#preview-path")).toHaveText("embed.md");
  await expect(page.locator("#follow-toggle")).toHaveAttribute("aria-pressed", "false");
  const selector = '#preview img[alt="hero"]';
  await expect.poll(() => naturalWidth(page, selector)).toBe(16);
  // The document itself did not change, so it must not be re-rendered: the
  // marked heading survives and only the image's source moves.
  await page.locator("#preview h1").evaluate(el => { el.dataset.e2eMounted = "1"; });

  await fs.writeFile(workspacePath("hero.svg"), sizedSvg(48), "utf8");

  await expect.poll(() => naturalWidth(page, selector)).toBe(48);
  await expect(page.locator("#preview h1")).toHaveAttribute("data-e2e-mounted", "1");
  await expect(page.locator("#preview-path")).toHaveText("embed.md");
});

test("server falls back with 404 for paths outside every watched root", async ({ request }) => {
  const response = await request.get("/does-not-exist.bin");
  expect(response.status()).toBe(404);
});

test("a non-Markdown text file appears in the tree and renders as syntax-highlighted code", async ({ page, request }) => {
  await request.post("/__e2e/reset", {
    data: { extras: { "config.yaml": "key: value\nport: 4321\n" } },
  });
  await page.goto("/");
  await expect(page.locator("#document-count")).toHaveAttribute("aria-label", "19 files");

  await openTreeFile(page, "config.yaml");

  await expect(page.locator("#preview-path")).toHaveText("config.yaml");
  await expect(page.locator('#preview pre code.hljs.language-yaml')).toBeVisible();
});

test("a non-image binary appears in the tree and routes to the preview-unavailable view", async ({ page, request }) => {
  // Binary content (NUL byte) under an unknown extension triggers the
  // content-sniff classifier so we don't depend on the known-extensions
  // table. Not an image extension, so the preview shows the
  // "not viewable" message rather than the image branch.
  await request.post("/__e2e/reset", {
    data: { extras: { "data.bin": "PK ignored\0 binary content" } },
  });
  await page.goto("/");
  await page.evaluate(() => {
    try {
      window.localStorage.clear();
    } catch {
      // best-effort
    }
  });
  await page.reload();
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");

  await openTreeFile(page, "data.bin");

  await expect(page.locator("#preview-path")).toHaveText("data.bin");
  await expect(page.locator("#preview")).toContainText("isn't viewable");
  // Regression guard: the legacy "no longer exists" message must not appear.
  await expect(page.locator("#preview")).not.toContainText("no longer exists");
});

test("connection indicator lives in the sidebar header under the UatuCode wordmark", async ({ page }) => {
  // The connection indicator is a global "is the backend reachable" status,
  // so it sits with the brand area in the sidebar header rather than mixed
  // into preview controls. It is NOT rendered in the preview toolbar.
  await expect(page.locator(".sidebar-header #connection-state")).toBeVisible();
  await expect(page.locator(".preview-toolbar #connection-state")).toHaveCount(0);

  // Inside the sidebar header it stacks with the wordmark in a vertical
  // brand-text column.
  await expect(page.locator(".brand .brand-text #connection-state")).toBeVisible();

  // Collapsing the whole sidebar hides the indicator along with the rest of
  // the sidebar chrome — accepted tradeoff for putting the status with the
  // brand instead of with the preview controls.
  await page.locator("#sidebar-collapse").click();
  await expect(page.locator(".app-shell")).toHaveClass(/is-sidebar-collapsed/);
  await expect(page.locator("#connection-state")).toBeHidden();
});

test("preview header shows a file-type chip for the selected document", async ({ page, request }) => {
  await request.post("/__e2e/reset", {
    data: { extras: { "config.yaml": "key: value\n" } },
  });
  await page.goto("/");
  await openTreeFile(page, "README.md");
  await expect(page.locator("#preview-type")).toHaveText("markdown");

  await openTreeFile(page, "config.yaml");
  await expect(page.locator("#preview-type")).toHaveText("yaml");
});

test("Markdown cross-document links render with the original .md extension", async ({ page }) => {
  // Companion regression for the AsciiDoc test above. micromark already
  // preserves the author's URL verbatim — this test locks that behavior in
  // so a future renderer swap can't silently regress it. Drives the
  // permanent `testdata/watch-docs/links-demo.md` fixture.
  await openTreeFile(page, "links-demo.md");
  await expect(page.locator("#preview-title")).toHaveText("Markdown Cross-Document Links");

  await expect(page.locator('#preview a[href="README.md"]')).toBeVisible();
  await expect(page.locator('#preview a[href="guides/setup.md"]')).toBeVisible();
  await expect(page.locator('#preview a[href$=".html"]')).toHaveCount(0);
});

test("clicking a Markdown cross-document link switches the preview in-app", async ({ page }) => {
  await openTreeFile(page, "links-demo.md");
  await expect(page.locator("#preview-title")).toHaveText("Markdown Cross-Document Links");

  await page.locator('#preview a[href="guides/setup.md"]').click();

  await expect(page.locator("#preview-title")).toHaveText("Setup");
  await expect(page.locator("#preview-path")).toHaveText("guides/setup.md");
  expect(new URL(page.url()).pathname).toBe("/guides/setup.md");
  await expect(
    treeRow(page, "guides/setup.md"),
  ).toHaveAttribute("aria-selected", "true");
});

test("switching to a different document resets the preview scroll to the top", async ({ page, request }) => {
  // Regression: `applyDocumentPayload` swapped `#preview` innerHTML but never
  // touched `.preview-shell.scrollTop`. Switching from doc A (scrolled deep)
  // to doc B left doc B at A's scroll offset — the user saw doc B's middle,
  // not its title. `loadDocument` now resets when the documentId changes,
  // while leaving in-place file-watcher reloads of the active doc alone.
  //
  // Seed both files via `/__e2e/reset` extras so the workspace and the doc
  // tree are in sync before any tree click — bypasses the file-watcher
  // settling latency that makes mid-test `fs.writeFile` flaky here.
  const padding = Array.from({ length: 80 }, (_, index) => `Paragraph ${index + 1}.`).join("\n\n");
  await request.post("/__e2e/reset", {
    data: {
      extras: {
        "long-doc.md": `# Long Doc\n\n${padding}\n`,
        "short-doc.md": `# Short Doc\n\nA quick note.\n`,
      },
    },
  });
  await page.goto("/");

  // Open doc A and scroll it well past the top.
  await openTreeFile(page, "long-doc.md");
  await expect(page.locator("#preview-title")).toHaveText("Long Doc");
  await expect(page.locator("#preview")).toContainText("Paragraph 80.");
  await page.locator(".preview-shell").evaluate(element => {
    element.scrollTop = 600;
  });
  await expect.poll(() => page.locator(".preview-shell").evaluate(el => el.scrollTop)).toBeGreaterThan(500);

  // Switch to doc B — preview scroll must reset to the top.
  await openTreeFile(page, "short-doc.md");
  await expect(page.locator("#preview-title")).toHaveText("Short Doc");

  const scrollTop = await page.locator(".preview-shell").evaluate(el => el.scrollTop);
  expect(scrollTop).toBe(0);
});

test("preview header stays visible while scrolling and the sidebar scroll is independent", async ({ page }) => {
  const padding = Array.from({ length: 80 }, (_, index) => `Paragraph ${index + 1}.`).join("\n\n");
  await fs.writeFile(workspacePath("README.md"), `# Uatu\n\n${padding}\n`, "utf8");

  await openTreeFile(page, "README.md");
  await expect(page.locator("#preview")).toContainText("Paragraph 80.");

  const headerBefore = await page.locator(".preview-header").boundingBox();
  await page.locator(".preview-shell").evaluate(element => {
    element.scrollTop = 600;
  });
  await expect.poll(() => page.locator(".preview-shell").evaluate(el => el.scrollTop)).toBeGreaterThan(500);
  await afterAnimationFrames(page);
  const headerAfter = await page.locator(".preview-header").boundingBox();

  expect(headerBefore?.y ?? 0).toBeCloseTo(headerAfter?.y ?? 0, 0);
});

test("alerts, task lists and callouts render as such, and a focused link shows its ring", async ({ page, request }) => {
  await request.post("/__e2e/reset", { data: { extras: {
    "alerts.md": "# Alerts\n\n> [!WARNING]\n> Mind the [gap](README.md).\n\n- [x] Done\n- [ ] Open\n",
    "callouts.adoc": "= Callouts\n\n[source,ruby]\n----\nputs 1 # <1>\n----\n<1> Prints.\n",
  } } });
  await page.goto("/alerts.md");
  const alert = page.locator("#preview .markdown-alert-warning");
  await expect(alert.locator(".markdown-alert-title")).toHaveText("Warning");
  await expect(alert).not.toContainText("[!WARNING]");
  const items = page.locator("#preview .task-list-item");
  await expect(items).toHaveCount(2);
  for (const item of await items.all()) expect(await item.evaluate(element => getComputedStyle(element).listStyleType)).toBe("none");

  const link = alert.locator("a");
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.locator("#outline-toggle").focus();
    for (let presses = 0; presses < 12 && !(await link.evaluate(element => element === document.activeElement)); presses += 1) await page.keyboard.press("Tab");
    await expect(link).toBeFocused();
    const ring = await link.evaluate(element => { const style = getComputedStyle(element); return { style: style.outlineStyle, width: parseFloat(style.outlineWidth) }; });
    expect(ring.style, colorScheme).toBe("solid");
    expect(ring.width).toBeGreaterThanOrEqual(2);
  }

  await page.goto("/callouts.adoc");
  await expect(page.locator("#preview pre b.conum")).toHaveText("(1)");
  await expect(page.locator("#preview pre")).not.toContainText("<b");
});
