// Token-path resources and frame navigation in both browser engines.
import { promises as fs } from "node:fs";
import { brokerWorkspaceCookie, pngSize, refFor, RENDER_FIXTURES, renderTool, resultImage, resultText } from "./agent-render-helpers";
import { workspacePath } from "./config";
import { expect, standardBeforeEach, test as base } from "./fixtures";
import { attachPageDiagnosticsOnFailure, withEngineBrowsers } from "./page-diagnostics";
import { openTreeFile } from "./tree-helpers";

const test = withEngineBrowsers(base);
attachPageDiagnosticsOnFailure(test);

// Text in a workspace font, declared in a stylesheet the linked one imports.
// Eight 80px "i"s reach about 385px in the monospace font, 180px in a serif.
const FONT_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Font fixture</title><link rel="stylesheet" href="type/main.css">
<style>body { margin: 0; background: #fff; color: #000; } p { margin: 0; font: 80px/1.2 "Fixture Mono", serif; }</style></head>
<body><p>iiiiiiii</p></body></html>
`;

const paragraphs = "A paragraph to put the destination below the fold.\n\n".repeat(40);
const FIXTURES = {
  ...RENDER_FIXTURES,
  "site/data.txt": "Local data",
  "site/data.html": `<!doctype html><title>Data</title><p>Loading</p>
    <script>fetch("data.txt").then(r => r.text()).then(text => document.querySelector("p").textContent = text,
      () => document.querySelector("p").textContent = "Fetch failed");</script>`,
  "site/link.html": '<!doctype html><title>Link</title><a href="https://outside.invalid/page">Leave</a><a href="../docs/image.md">Guide</a>',
  "site/controls.html": `<!doctype html><title>Controls</title><h1>Controls</h1>
    <a href="#">Plain</a>
    <a href="#" onclick="document.querySelector('h1').textContent = 'Clicked'">Tab</a>
    <a href="">Reload</a>
    <a href="other.html" onclick="document.querySelector('h1').textContent = 'Inline ran'; return false">Inline</a>
    <a href="other.html" id="assigned">Assigned</a>
    <a href="other.html" id="rewrite">Rewrite</a>
    <script>
      document.getElementById("assigned").onclick = function(event) {
        event.stopPropagation();
        document.querySelector("h1").textContent = this.textContent + " ran";
        return false;
      };
      document.getElementById("rewrite").onclick = function(event) {
        this.href = "data.html";
        event.stopPropagation();
      };
    </script>`,
  "docs/image.md": "# Image\n\n![Remote](https://outside.invalid/image.png)\n",
  "docs/image.adoc": "= Image\n\nimage::https://outside.invalid/image.png[Remote]\n",
  "docs/jump.md": '# Guide\n\n[Details](#details)\n\n[Missing](#missing)\n\n<h2 id="details">Details</h2>\n',
  "docs/jump.adoc": "= Guide\n:toc:\n\n[[details]]\n== Details\n\nText.\n",
  "docs/from.adoc": "= Links\n\nxref:other.adoc#_details[Details]\n",
  "docs/other.adoc": `= Other\n\n${paragraphs}== Details\n\n${paragraphs}`,
  "docs/from.md": "# Links\n\n[Details](other.md#details)\n",
  "docs/other.md": `# Other\n\n${paragraphs}<h2 id="details">Details</h2>\n\n${paragraphs}`,
  "site/font.html": FONT_PAGE,
  "site/type/main.css": '@import "faces/mono.css";\n',
  "site/type/faces/mono.css": '@font-face { font-family: "Fixture Mono"; src: url("mono.woff2") format("woff2"); }\n',
};

for (const engine of ["chromium", "webkit"] as const) {
  test.describe(`render resources in ${engine}`, () => {
    test.use({ page: async ({ launchBrowser, baseURL }, use) => {
      const browser = await launchBrowser(engine);
      await use(await browser.newPage({ baseURL, viewport: { width: 1280, height: 900 } }));
      await browser.close();
    } });

    test.beforeEach(async ({ page, request }) => {
      await standardBeforeEach(page, request, { extras: FIXTURES });
      await brokerWorkspaceCookie(page, request);
    });

    test("Preview can fetch a sibling workspace file", async ({ page }) => {
      await openTreeFile(page, "site/data.html");
      const paragraph = page.frameLocator("#preview iframe").locator("p");
      await expect(paragraph).not.toHaveText("Loading");
      await expect(paragraph).toHaveText("Local data");
    });

    test("empty fragment controls finish without a load and empty href still reloads", async ({ request }) => {
      await renderTool(request, "render_open", { path: "site/controls.html" });
      const snapshot = resultText(await renderTool(request, "render_snapshot"));
      for (const name of ["Plain", "Tab"]) {
        const click = await renderTool(request, "render_click", { ref: refFor(snapshot, new RegExp(`link "${name}"`)) });
        expect(click.isError, resultText(click)).toBeUndefined();
        expect(resultText(click)).toContain("moved to #");
      }
      expect(resultText(await renderTool(request, "render_snapshot"))).toContain('heading 1 "Clicked"');
      const reload = await renderTool(request, "render_click", { ref: refFor(snapshot, /link "Reload"/) });
      expect(reload.isError, resultText(reload)).toBeUndefined();
      expect(resultText(await renderTool(request, "render_snapshot"))).toContain('heading 1 "Controls"');
    });

    for (const name of ["Inline", "Assigned"]) {
      test(`${name} onclick returning false keeps the page and its changes`, async ({ request }) => {
        await renderTool(request, "render_open", { path: "site/controls.html" });
        const snapshot = resultText(await renderTool(request, "render_snapshot"));
        const click = await renderTool(request, "render_click", { ref: refFor(snapshot, new RegExp(`link "${name}"`)) });
        expect(click.isError, resultText(click)).toBeUndefined();
        expect(resultText(click)).not.toContain("Navigating");
        expect(resultText(await renderTool(request, "render_snapshot"))).toContain(`heading 1 "${name} ran"`);
        // A non-cancelling handler may not redirect the manual follow.
        const next = await renderTool(request, "render_click", { ref: refFor(snapshot, /link "Rewrite"/) });
        expect(resultText(next)).toContain("Navigating to site/other.html");
        expect(resultText(await renderTool(request, "render_snapshot"))).toContain('heading 1 "Another page"');
      });
    }

    for (const surface of ["Preview link", "agent page script"]) {
      test(`${surface} cannot navigate a frame to another origin`, async ({ page, request }) => {
        const requests: string[] = [];
        await page.context().route("https://outside.invalid/**", route => {
          requests.push(route.request().url());
          return route.fulfill({ contentType: "text/html", body: "Outside" });
        });
        await page.evaluate(() => {
          document.addEventListener("securitypolicyviolation", event => {
            if (event.effectiveDirective === "frame-src") document.body.dataset.frameBlocked = "yes";
          });
        });
        if (surface === "Preview link") {
          await openTreeFile(page, "site/link.html");
          await page.locator("#html-external-toggle").click();
          await expect(page.locator("#preview iframe")).toHaveAttribute("src", /\/x\/0\/site\/link.html$/);
          await page.frameLocator("#preview iframe").getByRole("link", { name: "Leave" }).click();
        } else {
          await renderTool(request, "render_open", { path: "site/link.html" });
          await page.frameLocator("#render-frames iframe").locator("body").evaluate(() => {
            location.href = "https://outside.invalid/page";
          });
        }
        await expect.poll(async () => requests.length ? "requested" : page.locator("body").getAttribute("data-frame-blocked")).not.toBeNull();
        expect(requests).toEqual([]);
        expect(page.context().pages()).toEqual([page]);
      });
    }

    test("Markdown and AsciiDoc wrappers do not request external images", async ({ page, request }) => {
      const requests: string[] = [];
      await page.route("https://outside.invalid/**", route => {
        requests.push(route.request().url());
        return route.abort();
      });
      for (const path of ["docs/image.md", "docs/image.adoc"]) {
        const opened = await renderTool(request, "render_open", { path });
        expect(opened.isError, resultText(opened)).toBeUndefined();
        const frame = page.frameLocator("#render-frames iframe");
        const image = frame.locator('img[src="https://outside.invalid/image.png"]');
        await expect(image).toHaveJSProperty("complete", true);
        expect(requests).toEqual([]);
      }
    });

    test("a linked Markdown wrapper does not inherit the HTML page's external allowance", async ({ page, request }) => {
      await openTreeFile(page, "site/link.html");
      await page.locator("#html-external-toggle").click();
      const opened = await renderTool(request, "render_open", { path: "site/link.html" });
      expect(resultText(opened)).toContain("external resources allowed");
      const requests: string[] = [];
      await page.route("https://outside.invalid/**", route => {
        requests.push(route.request().url());
        return route.abort();
      });
      const snapshot = resultText(await renderTool(request, "render_snapshot"));
      const clicked = await renderTool(request, "render_click", { ref: refFor(snapshot, /link "Guide"/) });
      expect(resultText(clicked)).toContain("Navigating to docs/image.md");
      const image = page.frameLocator("#render-frames iframe").locator('img[src="https://outside.invalid/image.png"]');
      await expect(image).toHaveJSProperty("complete", true);
      expect(requests).toEqual([]);
    });

    for (const extension of ["md", "adoc"]) {
      test(`a cross-document ${extension} fragment is in view when render_click returns`, async ({ page, request }) => {
        await renderTool(request, "render_open", { path: `docs/from.${extension}` });
        const snapshot = resultText(await renderTool(request, "render_snapshot"));
        const clicked = await renderTool(request, "render_click", { ref: refFor(snapshot, /link "Details"/) });
        expect(clicked.isError, resultText(clicked)).toBeUndefined();
        expect(resultText(clicked)).toContain(`docs/other.${extension}`);
        const target = page.frameLocator("#render-frames iframe").locator("h2");
        const position = await target.evaluate(element => {
          const box = element.getBoundingClientRect();
          return { top: box.top, bottom: box.bottom, height: innerHeight, scroll: scrollY };
        });
        expect(position.scroll).toBeGreaterThan(0);
        expect(position.top).toBeGreaterThanOrEqual(-1);
        expect(position.bottom).toBeLessThanOrEqual(position.height);
        expect(resultText(await renderTool(request, "render_snapshot"))).toContain('heading 2 "Details"');
      });
    }

    for (const path of ["docs/jump.md", "docs/jump.adoc"]) {
      test(`fragment clicks keep ${path} open for the agent and browser`, async ({ page, request }) => {
        await renderTool(request, "render_open", { path });
        const snapshot = resultText(await renderTool(request, "render_snapshot"));
        expect(snapshot).not.toContain("/html-view/");
        const wrapper = page.frames().find(frame => frame.url().includes("/__uatu/render?"))!;
        const initial = wrapper.url();
        const clicked = await renderTool(request, "render_click", { ref: refFor(snapshot, /link "Details"/) });
        expect(clicked.isError, resultText(clicked)).toBeUndefined();
        expect(await wrapper.evaluate(() => location.hash)).toBe("#user-content-details");
        if (path.endsWith(".md")) {
          const missing = await renderTool(request, "render_click", { ref: refFor(snapshot, /link "Missing"/) });
          expect(missing.isError, resultText(missing)).toBeUndefined();
        }
        expect(resultText(await renderTool(request, "render_snapshot"))).toContain('heading 1 "Guide"');

        // A real click in a standalone wrapper uses the browser's link
        // behavior, not render_click's navigation guard.
        await page.goto(initial);
        await page.getByRole("link", { name: "Details" }).click();
        await expect.poll(() => new URL(page.url()).hash).toBe("#user-content-details");
        expect(page.url().split("#")[0] === initial).toBe(true);
        await expect(page.locator("h2:target")).toHaveText("Details");
      });
    }

    test("a workspace font from an imported stylesheet is drawn in the capture", async ({ page, request }) => {
      await fs.copyFile("src/assets/fonts/HackNerdFontMono-Regular.woff2", workspacePath("site/type/faces/mono.woff2"));
      await renderTool(request, "render_open", { path: "site/font.html" });
      const shot = await renderTool(request, "render_screenshot");
      expect(shot.isError, resultText(shot)).toBeUndefined();
      const inkEnd = await page.evaluate(async base64 => {
        const image = new Image();
        image.src = `data:image/png;base64,${base64}`;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const context = canvas.getContext("2d")!;
        context.drawImage(image, 0, 0);
        const { data } = context.getImageData(0, 0, image.width, 100);
        let end = 0;
        for (let index = 0; index < data.length; index += 4) if (data[index]! < 128) end = Math.max(end, (index / 4) % image.width);
        return end;
      }, resultImage(shot)!);
      expect(inkEnd).toBeGreaterThan(300);
    });

    test("Markdown renders as the preview shows it and SVG as an inert image", async ({ request }) => {
      const markdown = await renderTool(request, "render_open", { path: "docs/guide.md" });
      expect(resultText(markdown)).toContain('title "Render guide"');
      const outline = resultText(await renderTool(request, "render_snapshot"));
      expect(outline).toMatch(/heading 2 "Second section" \[ref=[a-z0-9]+\] \(lines 5-5\)/);
      expect(outline).toContain('listitem "two"');

      const svg = await renderTool(request, "render_open", { path: "diagrams/flow.svg" });
      expect(resultText(svg)).toContain("shown as an image; its scripts do not run");
      expect(resultText(await renderTool(request, "render_snapshot"))).toContain('img "flow.svg"');
      expect(pngSize(resultImage(await renderTool(request, "render_screenshot"))!)).toEqual({ width: 1280, height: 800 });
    });
  });
}
