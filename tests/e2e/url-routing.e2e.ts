import { expect, test } from "./fixtures";
import { promises as fs } from "node:fs";

import { workspacePath } from "./config";
import { openTreeFile, treeRow } from "./tree-helpers";
import { standardBeforeEach } from "./fixtures";
import { recordDocumentFrames, waitForAppliedDocumentFrame } from "./sync-helpers";

test.beforeEach(async ({ page, request }) => {
  await recordDocumentFrames(page);
  await standardBeforeEach(page, request);
});

test.afterEach(async ({ request }) => {
  await request.post("/__e2e/reset");
});

test("typing a doc URL boots the SPA on that document with follow off", async ({ page }) => {
  await page.goto("/guides/setup.md");

  // Rendered preview, not raw markdown — `#preview-title` only exists in the
  // SPA shell, and a heading inside the preview confirms the renderer ran.
  await expect(page.locator("#preview-title")).toHaveText("Setup");
  await expect(page.locator("#preview-path")).toHaveText("guides/setup.md");
  await expect(page.locator("#preview h1")).toBeVisible();
  // Direct-link arrival forces follow off regardless of CLI default (D3).
  await expect(page.locator("#follow-toggle")).toHaveAttribute("aria-pressed", "false");
  // Sidebar selection follows the URL.
  await expect(
    treeRow(page, "guides/setup.md"),
  ).toHaveAttribute("aria-selected", "true");
});

test("in-app cross-doc clicks push history; back restores the previous document", async ({ page }) => {
  // Start on the markdown links demo and click into another doc.
  await openTreeFile(page, "links-demo.md");
  await expect(page.locator("#preview-path")).toHaveText("links-demo.md");

  await page.locator('#preview a[href="guides/setup.md"]').click();
  await expect(page.locator("#preview-path")).toHaveText("guides/setup.md");
  expect(new URL(page.url()).pathname).toBe("/guides/setup.md");

  await page.goBack();
  await expect(page.locator("#preview-path")).toHaveText("links-demo.md");
  expect(new URL(page.url()).pathname).toBe("/links-demo.md");
  await expect(
    treeRow(page, "links-demo.md"),
  ).toHaveAttribute("aria-selected", "true");
});

test("browser back disables follow mode so the next file change does not undo the navigation", async ({ page }) => {
  // Build a back stack: README → links-demo → README (the second README entry
  // comes from clicking Follow, which catches up to the most recently
  // modified file — README.md — and pushes its URL).
  await openTreeFile(page, "links-demo.md");
  await expect(page.locator("#preview-path")).toHaveText("links-demo.md");
  await page.locator("#follow-toggle").click();
  await expect(page.locator("#follow-toggle")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#preview-path")).toHaveText("README.md");

  // Pressing back must drop follow off so a subsequent file change does not
  // yank the preview back to the latest changed file.
  await page.goBack();
  await expect(page.locator("#preview-path")).toHaveText("links-demo.md");
  await expect(page.locator("#follow-toggle")).toHaveAttribute("aria-pressed", "false");

  // A file change must NOT switch the preview now that follow is off.
  await fs.writeFile(workspacePath("guides", "setup.md"), "# Setup\n\nNo auto-switch please.\n", "utf8");
  // Wait for the change to reach the page, then check it moved nothing. The
  // selection (and the URL with it) would move synchronously with the frame;
  // the preview path only after a document load.
  await waitForAppliedDocumentFrame(page, { changed: "guides/setup.md" });
  expect(await page.evaluate(() => window.location.pathname)).toBe("/links-demo.md");
  await expect(page.locator("#preview-path")).toHaveText("links-demo.md");
});

test("forward button restores a document the user just stepped back from", async ({ page }) => {
  await treeRow(page, "links-demo.md").click();
  await page.locator('#preview a[href="guides/setup.md"]').click();
  await expect(page.locator("#preview-path")).toHaveText("guides/setup.md");

  await page.goBack();
  await expect(page.locator("#preview-path")).toHaveText("links-demo.md");

  await page.goForward();
  await expect(page.locator("#preview-path")).toHaveText("guides/setup.md");
  expect(new URL(page.url()).pathname).toBe("/guides/setup.md");
});

test("refreshing a deep-linked URL re-renders the same document", async ({ page }) => {
  await page.goto("/guides/setup.md");
  await expect(page.locator("#preview-path")).toHaveText("guides/setup.md");

  await page.reload();
  await expect(page.locator("#preview-path")).toHaveText("guides/setup.md");
  expect(new URL(page.url()).pathname).toBe("/guides/setup.md");
});

test("follow auto-switch updates the URL via replaceState (back stack does not grow)", async ({ page }) => {
  // beforeEach already clicked README, which set follow=off and pushed a
  // history entry for /README.md. Re-enable follow, snapshot history.length,
  // then make a file-system change and assert the URL updates without
  // growing the back stack — that's the replaceState contract.
  await page.locator("#follow-toggle").click();
  await expect(page.locator("#follow-toggle")).toHaveAttribute("aria-pressed", "true");

  const initialDepth = await page.evaluate(() => window.history.length);

  await fs.writeFile(
    workspacePath("guides", "setup.md"),
    "# Setup\n\nFollow auto-switch trigger.\n",
    "utf8",
  );

  await expect(page.locator("#preview-path")).toHaveText("guides/setup.md");
  await expect.poll(() => new URL(page.url()).pathname).toBe("/guides/setup.md");

  const finalDepth = await page.evaluate(() => window.history.length);
  expect(finalDepth).toBe(initialDepth);
});

test("a fragment belongs to its document: Follow moving to another document drops it from the URL", async ({ page, request }) => {
  // setup.md is the newest file, so re-enabling Follow stays on it.
  await fs.writeFile(workspacePath("guides", "setup.md"), "# Setup\n\nFreshly touched.\n", "utf8");
  const fresher = new Date(Date.now() + 30_000);
  await fs.utimes(workspacePath("guides", "setup.md"), fresher, fresher);
  await expect.poll(async () => {
    const state = await request.get("/api/state").then(response => response.json());
    const docs = state.roots.flatMap((root: { docs: { id: string; relativePath: string }[] }) => root.docs);
    return docs.find((doc: { id: string }) => doc.id === state.defaultDocumentId)?.relativePath;
  }).toBe("guides/setup.md");

  // Arrive at a section of setup.md, then turn Follow on: same document, so
  // the fragment stays.
  await page.goto("/guides/setup.md#setup");
  await expect(page.locator("#preview-path")).toHaveText("guides/setup.md");
  await page.locator("#follow-toggle").click();
  await expect(page.locator("#follow-toggle")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#preview-path")).toHaveText("guides/setup.md");
  expect(new URL(page.url()).hash).toBe("#setup");

  // Another document changes and Follow switches to it: setup.md's
  // fragment does not travel with it (a reload, or the Hub's Back, would
  // open README.md at a section that is not its own).
  await fs.writeFile(workspacePath("README.md"), "# README\n\nFollow switches here.\n", "utf8");
  await expect(page.locator("#preview-path")).toHaveText("README.md");
  await expect.poll(() => new URL(page.url()).pathname).toBe("/README.md");
  expect(new URL(page.url()).hash).toBe("");
});

test("direct-link to a doc outside the file-scoped session renders the single-file message", async ({ page, request }) => {
  // Inject one client's explicit request context without mutating the shared
  // child. Both navigations boot against the same one-file client view.
  await request.post("/__e2e/reset");
  await page.addInitScript(documentId => {
    const originalFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), window.location.origin);
      if (url.pathname === "/api/state") {
        url.searchParams.set("scope", "file");
        url.searchParams.set("documentId", documentId);
        input = input instanceof Request ? new Request(url, input) : url;
      }
      return originalFetch(input, init);
    };
  }, workspacePath("README.md"));
  await page.goto("/");
  await expect(page.locator("#document-count")).toHaveAttribute("aria-label", "1 file");

  // Now navigate to a doc outside the file-scope. The server returns the
  // SPA shell because the doc exists in the unscoped index (the original
  // folder watch); the SPA boots, sees scope.kind === "file" with a
  // different documentId, and renders the empty-preview state with a
  // single-file-session message.
  await page.goto("/guides/setup.md");

  await expect(page.locator("#preview-title")).toHaveText("Single-file session");
  await expect(page.locator("#preview")).toContainText("scoped to README.md");
  await expect(page.locator("#preview")).toHaveClass(/empty/);

  // Sidebar still shows only the scoped file.
  await expect(page.locator("#document-count")).toHaveAttribute("aria-label", "1 file");
  await expect(treeRow(page, "README.md")).toBeVisible();
  await expect(treeRow(page, "guides/setup.md")).toHaveCount(0);
});

test("direct-link with a fragment scrolls the matching heading into view", async ({ page, request }) => {
  // Use AsciiDoc — it generates `user-content-*` heading ids the SPA's
  // `scrollToFragment` is built around. The doc is intentionally long so the
  // bottom heading starts below the fold and the scroll has somewhere to go.
  const padding = Array.from({ length: 80 }, (_, i) => `Paragraph ${i + 1} of filler text.`).join("\n\n");
  await request.post("/__e2e/reset", {
    data: {
      extras: {
        "deep.adoc": `= Deep Doc\n\n${padding}\n\n== Bottom\n\nThe bottom heading.\n`,
      },
    },
  });

  await page.goto("/deep.adoc#_bottom");
  await expect(page.locator("#preview-title")).toHaveText("Deep Doc");

  // The heading id in the rendered HTML is `user-content-_bottom` (sanitize
  // prefix + asciidoctor's own underscore-prefixed slug). The SPA's
  // `scrollToFragment` mirrors the `user-content-` prefix automatically.
  const target = page.locator("#preview h2[id='user-content-_bottom']");
  await expect(target).toBeInViewport();
});

test("direct link to an unknown path serves the SPA shell so the SPA can render its own empty state", async ({ request }) => {
  // Browser-style Accept header. The server returns the SPA shell for any
  // HTML-preferring navigation, including unknown paths — letting the SPA
  // render its own "Document not found" empty state while keeping any
  // SPA-owned WebSockets (notably the embedded terminal's) attached. The
  // older static-fallback 404 behavior tore down the SPA on every typo or
  // renamed-link click.
  const response = await request.get("/typo-not-a-real-doc.md", {
    headers: {
      accept:
        "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
    },
  });
  expect(response.status()).toBe(200);
  const body = await response.text();
  expect(body).toContain('id="preview"');
});

test("direct link to an unknown path with Accept: */* still returns 404", async ({ request }) => {
  // Non-HTML-preferring requests (curl, sub-resource fetches) still get a
  // plain 404 so the SPA shell isn't accidentally returned to non-browser
  // clients.
  const response = await request.get("/typo-not-a-real-doc.md", {
    headers: { accept: "*/*" },
  });
  expect(response.status()).toBe(404);
  const body = await response.text();
  expect(body).not.toContain('id="preview"');
});

test("popstate to a deleted document renders the document-not-found empty preview", async ({ page }) => {
  // Build a back stack: /README.md (boot) → /links-demo.md (sidebar click).
  await openTreeFile(page, "links-demo.md");
  await expect(page.locator("#preview-path")).toHaveText("links-demo.md");

  // Delete README.md from disk; wait for the SSE-driven sidebar refresh.
  await fs.rm(workspacePath("README.md"));
  await expect(treeRow(page, "README.md")).toHaveCount(0);

  // Press back — URL goes to /README.md but the doc no longer exists. The
  // popstate handler must fall through to the not-found empty preview.
  await page.goBack();
  await expect(page.locator("#preview-title")).toHaveText("Document not found");
  await expect(page.locator("#preview-path")).toHaveText("README.md");
  await expect(page.locator("#preview")).toHaveClass(/empty/);
});

test("an address without a document says so once and helps to look for it", async ({ page, request }) => {
  await request.post("/__e2e/reset", { data: { extras: { "notes/moved.md": "# Moved\n", "index.md": "# Index\n\nSee moved.md for more.\n" } } });
  await page.goto("/docs/moved.md");
  await expect(page.locator("#preview-title")).toHaveText("Document not found");
  await expect(page.locator("#preview-path")).toHaveText("docs/moved.md");
  await expect(page.locator("#preview p")).toHaveText("There is no document at this path. It may have been moved, renamed or deleted.");

  // Its text, in every file.
  await page.getByRole("button", { name: "Search in files", exact: true }).and(page.locator("#preview button")).click();
  await expect(page.locator("#search-query")).toHaveValue("moved.md");
  await expect(page.locator('[data-pane-id="search"]')).toContainText("index.md");

  // Its name, in the tree.
  await page.getByRole("button", { name: "Find moved.md in Files" }).click();
  await expect(page.locator("#files-query")).toHaveValue("moved.md");
  await expect(page.locator("#files-query")).toBeFocused();
  await expect(treeRow(page, "README.md")).toHaveCount(0);
  await treeRow(page, "notes/moved.md").click();
  await expect(page.locator("#preview-title")).toHaveText("Moved");
});

test("the page of a missing document stands while other files change", async ({ page }) => {
  await page.goto("/docs/moved.md");
  const search = page.locator("#preview button[data-search-text]");
  await search.focus();
  await fs.writeFile(workspacePath("guides", "setup.md"), "# Setup\n\nChanged elsewhere.\n", "utf8");
  await waitForAppliedDocumentFrame(page, { changed: "guides/setup.md" });
  await expect(search).toBeFocused();
});

test("on a phone a missing document's name is looked for in the Files tab", async ({ page, request }) => {
  await request.post("/__e2e/reset", { data: { extras: { "notes/moved.md": "# Moved\n" } } });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/docs/moved.md");
  await page.locator("#preview button[data-find-file]").click();
  await expect(page.locator("#files-query")).toHaveValue("moved.md");
  await expect(treeRow(page, "notes/moved.md")).toBeVisible();
});

test("URL pathname percent-encodes path segments with spaces", async ({ page, request }) => {
  await request.post("/__e2e/reset", {
    data: { extras: { "hello world.md": "# Hello World\n" } },
  });
  await page.goto("/");

  await openTreeFile(page, "hello world.md");
  await expect(page.locator("#preview-path")).toHaveText("hello world.md");
  expect(new URL(page.url()).pathname).toBe("/hello%20world.md");

  // The encoded URL must round-trip cleanly: refreshing it boots back into
  // the same document via the per-segment decode in the boot path.
  await page.reload();
  await expect(page.locator("#preview-path")).toHaveText("hello world.md");
});

test("user can re-enable follow after a direct-link arrival and catch up to the latest file", async ({ page, request }) => {
  // Make setup.md strictly newer than every other file so the follow catch-up
  // has an unambiguous target.
  await fs.writeFile(workspacePath("guides", "setup.md"), "# Setup\n\nFreshly touched.\n", "utf8");
  const fresher = new Date(Date.now() + 30_000);
  await fs.utimes(workspacePath("guides", "setup.md"), fresher, fresher);
  // The catch-up reads the page's own index, so the bumped mtime must be in
  // it: wait for the server to report setup.md as the newest document, so the
  // page below boots from that state.
  await expect.poll(async () => {
    const state = await request.get("/api/state").then(response => response.json());
    const docs = state.roots.flatMap((root: { docs: { id: string; relativePath: string }[] }) => root.docs);
    return docs.find((doc: { id: string }) => doc.id === state.defaultDocumentId)?.relativePath;
  }).toBe("guides/setup.md");

  // Arrive via a direct link to a different doc; follow must be off (per D3).
  await page.goto("/links-demo.md");
  await expect(page.locator("#preview-path")).toHaveText("links-demo.md");
  await expect(page.locator("#follow-toggle")).toHaveAttribute("aria-pressed", "false");

  // Re-enable follow — must catch up to setup.md immediately.
  await page.locator("#follow-toggle").click();
  await expect(page.locator("#follow-toggle")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#preview-path")).toHaveText("guides/setup.md");
});

test("Back and Forward return to each document's scroll position", async ({ page, request }) => {
  await request.post("/__e2e/reset", { data: { extras: { "long.md": `# Long\n\n${"A paragraph.\n\n".repeat(80)}` } } });
  await page.reload();
  const shell = page.locator(".preview-shell");
  const scrollTop = () => shell.evaluate(element => element.scrollTop);
  await openTreeFile(page, "asciidoc-cheatsheet.adoc");
  await expect(page.locator("#preview-title")).toHaveText("AsciiDoc Cheat Sheet");
  await shell.evaluate(element => element.scrollTo(0, 900));
  await expect.poll(scrollTop).toBe(900);

  await openTreeFile(page, "long.md");
  await expect(page.locator("#preview-path")).toHaveText("long.md");
  await expect.poll(scrollTop).toBe(0);
  await shell.evaluate(element => element.scrollTo(0, 120));
  await expect.poll(scrollTop).toBe(120);

  await page.goBack();
  await expect(page.locator("#preview-path")).toHaveText("asciidoc-cheatsheet.adoc");
  await expect.poll(async () => Math.abs((await scrollTop()) - 900)).toBeLessThan(5);
  await page.goForward();
  await expect(page.locator("#preview-path")).toHaveText("long.md");
  await expect.poll(async () => Math.abs((await scrollTop()) - 120)).toBeLessThan(5);

  // Opening a document anew starts at its top.
  await openTreeFile(page, "asciidoc-cheatsheet.adoc");
  await expect(page.locator("#preview-title")).toHaveText("AsciiDoc Cheat Sheet");
  await expect.poll(scrollTop).toBe(0);
});
