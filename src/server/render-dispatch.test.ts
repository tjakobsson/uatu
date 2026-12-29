import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { documentErrorStatus, renderDocument } from "./render-dispatch";
import { resolveWatchRoots, scanRoots } from "./roots";
import { setGitMetricsSink } from "../document/git-data";

const tempDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

describe("renderDocument", () => {
  test("source and rendered content do not start or await Git work", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "uatu-render-independent-"));
    tempDirectories.push(directory);
    const file = path.join(directory, "README.md");
    await writeFile(file, "# Fresh bytes\n");
    const roots = await scanRoots([{ kind: "dir", absolutePath: directory }]);
    let commands = 0;
    setGitMetricsSink({ inc: name => { if (name === "git.execs_total") commands++; } });
    try {
      for (const view of ["source", "rendered"] as const) {
        const payload = await renderDocument(roots, file, { view });
        expect(payload.html).toContain("Fresh bytes");
        expect(payload.fileFacts).toMatchObject({ lines: 1, bytes: 14, gitState: "pending" });
      }
      expect(commands).toBe(0);
    } finally { setGitMetricsSink(null); }
  });
  test("renders a markdown document through the markdown pipeline", async () => {
    const tempDirectory = await mkdtemp(path.join(os.tmpdir(), "uatu-render-md-"));
    tempDirectories.push(tempDirectory);
    const filePath = path.join(tempDirectory, "README.md");
    await writeFile(filePath, "# Hello\n\nworld\n");

    const roots = await scanRoots([{ kind: "dir", absolutePath: tempDirectory }]);
    const rendered = await renderDocument(roots, filePath);
    expect(rendered.title).toBe("Hello");
    expect(rendered.html).toMatch(/<p(?: data-uatu-lines="\d+-\d+")?>world<\/p>/);
  });

  test("renders a non-markdown text document as syntax-highlighted code", async () => {
    const tempDirectory = await mkdtemp(path.join(os.tmpdir(), "uatu-render-code-"));
    tempDirectories.push(tempDirectory);
    const filePath = path.join(tempDirectory, "config.yaml");
    await writeFile(filePath, "key: value\n");

    const roots = await scanRoots([{ kind: "dir", absolutePath: tempDirectory }]);
    const rendered = await renderDocument(roots, filePath);
    expect(rendered.title).toBe("config.yaml");
    expect(rendered.html).toContain('<pre class="uatu-source-pre"><code class="hljs language-yaml">');
    expect(rendered.kind).toBe("text");
    expect(rendered.view).toBe("source");
    expect(rendered.language).toBe("yaml");
  });

  test("renders an asciidoc document through the asciidoc pipeline", async () => {
    const tempDirectory = await mkdtemp(path.join(os.tmpdir(), "uatu-render-adoc-"));
    tempDirectories.push(tempDirectory);
    const filePath = path.join(tempDirectory, "README.adoc");
    await writeFile(filePath, "= Hello\n\nworld\n\nNOTE: heads up\n");

    const roots = await scanRoots([{ kind: "dir", absolutePath: tempDirectory }]);
    const rendered = await renderDocument(roots, filePath);
    expect(rendered.kind).toBe("asciidoc");
    expect(rendered.language).toBeNull();
    expect(rendered.title).toBe("Hello");
    expect(rendered.html).toContain("admonitionblock");
    expect(rendered.html).toMatch(/<p(?: data-uatu-lines="\d+-\d+")?>world<\/p>/);
  });

  test("emits markdown kind and null language for a Markdown document", async () => {
    const tempDirectory = await mkdtemp(path.join(os.tmpdir(), "uatu-render-md-kind-"));
    tempDirectories.push(tempDirectory);
    const filePath = path.join(tempDirectory, "README.md");
    await writeFile(filePath, "# Hello\n");

    const roots = await scanRoots([{ kind: "dir", absolutePath: tempDirectory }]);
    const rendered = await renderDocument(roots, filePath);
    expect(rendered.kind).toBe("markdown");
    expect(rendered.language).toBeNull();
  });

  test("title extraction ignores `#` lines inside fenced code blocks", async () => {
    const tempDirectory = await mkdtemp(path.join(os.tmpdir(), "uatu-title-fence-"));
    tempDirectories.push(tempDirectory);
    const filePath = path.join(tempDirectory, "README.md");
    // No real heading — the only `#` lines live inside a fenced code block.
    // The title should fall back to the filename, NOT pick up "Lockfiles".
    await writeFile(
      filePath,
      "Some intro text.\n\n```gitignore\n# Lockfiles\n*.lock\n```\n",
    );

    const roots = await scanRoots([{ kind: "dir", absolutePath: tempDirectory }]);
    const rendered = await renderDocument(roots, filePath);
    expect(rendered.title).toBe("README");
  });

  test("title extraction picks up an HTML <h1> heading", async () => {
    const tempDirectory = await mkdtemp(path.join(os.tmpdir(), "uatu-title-html-"));
    tempDirectories.push(tempDirectory);
    const filePath = path.join(tempDirectory, "README.md");
    await writeFile(
      filePath,
      `<h1 align="center">uatu</h1>\n\nSome content.\n\n\`\`\`gitignore\n# Lockfiles\n*.lock\n\`\`\`\n`,
    );

    const roots = await scanRoots([{ kind: "dir", absolutePath: tempDirectory }]);
    const rendered = await renderDocument(roots, filePath);
    expect(rendered.title).toBe("uatu");
  });

  test("title extraction reads the first heading's text, not its attributes or markup", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "uatu-title-text-"));
    tempDirectories.push(directory);
    const file = path.join(directory, "README.md");
    await writeFile(file, `<div>
<h1 align="center"> A <a href="intro" title="1 > 0">link</a> &amp; <code>&lt;T&gt;</code> </h1>
</div>

# Later heading
`);
    const roots = await scanRoots([{ kind: "dir", absolutePath: directory }]);
    expect((await renderDocument(roots, file)).title).toBe("A link & <T>");
  });

  test("title extraction decodes entities once and falls back for an empty first heading", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "uatu-title-entities-"));
    tempDirectories.push(directory);
    const file = path.join(directory, "Guide.md");
    await writeFile(file, "# Writing `&amp;` in **HTML**\n");
    const roots = await scanRoots([{ kind: "dir", absolutePath: directory }]);
    expect((await renderDocument(roots, file)).title).toBe("Writing &amp; in HTML");
    await writeFile(file, "<h1>   </h1>\n\n# Later heading\n");
    expect((await renderDocument(roots, file)).title).toBe("Guide");
  });

  test("an AsciiDoc title uses the rendered heading's plain text", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "uatu-title-adoc-"));
    tempDirectories.push(directory);
    const file = path.join(directory, "Guide.adoc");
    await writeFile(file, "= A *bold* title & text\n\nBody\n");
    const roots = await scanRoots([{ kind: "dir", absolutePath: directory }]);
    expect((await renderDocument(roots, file)).title).toBe("A bold title & text");
  });

  test("title extraction prefers a Markdown `# Heading` over later content", async () => {
    const tempDirectory = await mkdtemp(path.join(os.tmpdir(), "uatu-title-md-"));
    tempDirectories.push(tempDirectory);
    const filePath = path.join(tempDirectory, "doc.md");
    await writeFile(filePath, "# Real Title\n\nBody.\n\n```bash\n# comment in code\n```\n");

    const roots = await scanRoots([{ kind: "dir", absolutePath: tempDirectory }]);
    const rendered = await renderDocument(roots, filePath);
    expect(rendered.title).toBe("Real Title");
  });

  test("rejects a binary document with an error", async () => {
    const tempDirectory = await mkdtemp(path.join(os.tmpdir(), "uatu-render-binary-"));
    tempDirectories.push(tempDirectory);
    const filePath = path.join(tempDirectory, "logo.png");
    await writeFile(filePath, "not really png");

    const roots = await scanRoots([{ kind: "dir", absolutePath: tempDirectory }]);
    expect(roots[0]?.docs.find(doc => doc.id === filePath)?.kind).toBe("binary");
    await expect(renderDocument(roots, filePath)).rejects.toThrow("document is binary");
  });

  test("rejects an unknown id with not-found", async () => {
    await expect(renderDocument([], "/nope")).rejects.toThrow("document not found");
  });

  test("source view of a markdown document returns verbatim text in a uatu-source-pre block", async () => {
    const tempDirectory = await mkdtemp(path.join(os.tmpdir(), "uatu-render-md-source-"));
    tempDirectories.push(tempDirectory);
    const filePath = path.join(tempDirectory, "README.md");
    const verbatim = "# Hello\n\nworld\n";
    await writeFile(filePath, verbatim);

    const roots = await scanRoots([{ kind: "dir", absolutePath: tempDirectory }]);
    const rendered = await renderDocument(roots, filePath, { view: "source" });
    expect(rendered.title).toBe("README.md");
    expect(rendered.kind).toBe("markdown");
    expect(rendered.view).toBe("source");
    expect(rendered.language).toBe("markdown");
    expect(rendered.html).toContain('<pre class="uatu-source-pre">');
    // Verbatim source must be present (entity-encoded) — markdown markup is
    // displayed, not parsed.
    expect(rendered.html).toContain("# Hello");
    // Rendered HTML for the markdown body MUST NOT appear in source view.
    expect(rendered.html).not.toContain("<p>world</p>");
  });

  test("source view of an asciidoc document returns verbatim text in a uatu-source-pre block", async () => {
    const tempDirectory = await mkdtemp(path.join(os.tmpdir(), "uatu-render-adoc-source-"));
    tempDirectories.push(tempDirectory);
    const filePath = path.join(tempDirectory, "README.adoc");
    await writeFile(filePath, "= Hello\n\nworld\n\nNOTE: heads up\n");

    const roots = await scanRoots([{ kind: "dir", absolutePath: tempDirectory }]);
    const rendered = await renderDocument(roots, filePath, { view: "source" });
    expect(rendered.title).toBe("README.adoc");
    expect(rendered.kind).toBe("asciidoc");
    expect(rendered.view).toBe("source");
    expect(rendered.language).toBe("asciidoc");
    expect(rendered.html).toContain('<pre class="uatu-source-pre">');
    expect(rendered.html).toContain("= Hello");
  });

  test("rendered view of a markdown document returns parsed HTML and the rendered view marker", async () => {
    const tempDirectory = await mkdtemp(path.join(os.tmpdir(), "uatu-render-md-rendered-"));
    tempDirectories.push(tempDirectory);
    const filePath = path.join(tempDirectory, "README.md");
    await writeFile(filePath, "# Hello\n\nworld\n");

    const roots = await scanRoots([{ kind: "dir", absolutePath: tempDirectory }]);
    const rendered = await renderDocument(roots, filePath, { view: "rendered" });
    expect(rendered.kind).toBe("markdown");
    expect(rendered.view).toBe("rendered");
    expect(rendered.html).toMatch(/<p(?: data-uatu-lines="\d+-\d+")?>world<\/p>/);
    expect(rendered.html).not.toContain("uatu-source-pre");
  });

  test("source view forced for text/source files even when rendered is requested", async () => {
    // Text/source files have no separate rendered representation, so a
    // request for view=rendered still produces source rendering.
    const tempDirectory = await mkdtemp(path.join(os.tmpdir(), "uatu-render-text-rendered-"));
    tempDirectories.push(tempDirectory);
    const filePath = path.join(tempDirectory, "config.yaml");
    await writeFile(filePath, "key: value\n");

    const roots = await scanRoots([{ kind: "dir", absolutePath: tempDirectory }]);
    const rendered = await renderDocument(roots, filePath, { view: "rendered" });
    expect(rendered.kind).toBe("text");
    expect(rendered.view).toBe("source");
    expect(rendered.html).toContain('<pre class="uatu-source-pre">');
  });

  test("an HTML document's rendered view is a frame URL, never inline HTML; Source stays on the code path", async () => {
    const tempDirectory = await mkdtemp(path.join(os.tmpdir(), "uatu-render-html-"));
    tempDirectories.push(tempDirectory);
    const filePath = path.join(tempDirectory, "index.html");
    await writeFile(filePath, "<!doctype html><title>T</title><script>alert(1)</script><h1>Page</h1>\n");
    const roots = await scanRoots([{ kind: "dir", absolutePath: tempDirectory }]);
    const minted: string[] = [];
    const frameUrl = (id: string) => { minted.push(id); return "/html-view/token/w/0/index.html"; };

    const rendered = await renderDocument(roots, filePath, { view: "rendered", frameUrl });
    expect(rendered).toMatchObject({ kind: "html", view: "rendered", frameUrl: "/html-view/token/w/0/index.html", html: "", title: "index.html", language: null });
    expect(rendered.fileFacts).toMatchObject({ lines: 1 });
    expect(minted).toEqual([filePath]);

    for (const view of ["source", "diff"] as const) {
      const other = await renderDocument(roots, filePath, { view, frameUrl });
      expect(other.kind).toBe("html");
      expect(other.view).toBe(view);
      expect(other.frameUrl).toBeUndefined();
      expect(other.language).toBe("html");
      expect(other.html).toContain('<pre class="uatu-source-pre">');
      expect(other.html).not.toContain("<script>");
    }
    expect(minted).toHaveLength(1);

    // Without a minter there is no frame to point at: source, as for text.
    const fallback = await renderDocument(roots, filePath, { view: "rendered" });
    expect(fallback.view).toBe("source");
    expect(fallback.frameUrl).toBeUndefined();
  });

  test("payloads carry fileFacts for both rendered and source views", async () => {
    const tempDirectory = await mkdtemp(path.join(os.tmpdir(), "uatu-render-facts-"));
    tempDirectories.push(tempDirectory);
    const filePath = path.join(tempDirectory, "README.md");
    await writeFile(filePath, "# Hello\n\nworld\n");

    const roots = await scanRoots([{ kind: "dir", absolutePath: tempDirectory }]);
    const rendered = await renderDocument(roots, filePath, { view: "rendered" });
    const source = await renderDocument(roots, filePath, { view: "source" });

    for (const payload of [rendered, source]) {
      expect(payload.fileFacts).toBeDefined();
      expect(payload.fileFacts?.lines).toBe(3);
      expect(payload.fileFacts?.bytes).toBeGreaterThan(0);
      expect(Date.parse(payload.fileFacts?.mtime ?? "")).not.toBeNaN();
    }
  });
});

describe("documentErrorStatus", () => {
  async function scannedMarkdown(prefix: string) {
    const tempDirectory = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirectories.push(tempDirectory);
    const filePath = path.join(tempDirectory, "notes.md");
    await writeFile(filePath, "# Notes\n");
    const roots = await scanRoots([{ kind: "dir", absolutePath: tempDirectory }]);
    return { filePath, roots };
  }

  async function statusOf(promise: Promise<unknown>): Promise<number> {
    try {
      await promise;
    } catch (error) {
      return documentErrorStatus(error);
    }
    throw new Error("expected renderDocument to reject");
  }

  test("an id the index does not hold is not found", async () => {
    expect(await statusOf(renderDocument([], "/nope"))).toBe(404);
  });

  test("a file that vanished from disk after indexing is not found", async () => {
    const { filePath, roots } = await scannedMarkdown("uatu-render-vanished-");
    await rm(filePath);
    expect(await statusOf(renderDocument(roots, filePath))).toBe(404);
  });

  test("a binary document is not viewable", async () => {
    const tempDirectory = await mkdtemp(path.join(os.tmpdir(), "uatu-render-binary-status-"));
    tempDirectories.push(tempDirectory);
    const filePath = path.join(tempDirectory, "logo.png");
    await writeFile(filePath, "not really png");
    const roots = await scanRoots([{ kind: "dir", absolutePath: tempDirectory }]);
    expect(await statusOf(renderDocument(roots, filePath))).toBe(415);
  });

  test("an indexed file replaced by a directory of the same name is not found", async () => {
    const { filePath, roots } = await scannedMarkdown("uatu-render-eisdir-");
    await rm(filePath);
    await mkdir(filePath);
    expect(await statusOf(renderDocument(roots, filePath))).toBe(404);
  });

  async function outsideFile(name: string, contents: string) {
    const outside = await mkdtemp(path.join(os.tmpdir(), "uatu-render-outside-"));
    tempDirectories.push(outside);
    await writeFile(path.join(outside, name), contents);
    return outside;
  }

  test("a document whose directory became a link out of the root is not found", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "uatu-render-dir-link-"));
    tempDirectories.push(root);
    const filePath = path.join(root, "docs", "in.md");
    await mkdir(path.dirname(filePath));
    await writeFile(filePath, "# Inside\n");
    const roots = await scanRoots([{ kind: "dir", absolutePath: root }]);
    const outside = await outsideFile("in.md", "# OUTSIDE SECRET\n");
    await rm(path.dirname(filePath), { recursive: true });
    await symlink(outside, path.dirname(filePath));

    expect(await statusOf(renderDocument(roots, filePath))).toBe(404);
    if (process.getuid?.() !== 0) {
      // Outside permissions must not turn a missing document into a 403.
      await chmod(path.join(outside, "in.md"), 0o000);
      expect(await statusOf(renderDocument(roots, filePath))).toBe(404);
    }
  });

  test("a document that became a link itself is not found", async () => {
    const { filePath, roots } = await scannedMarkdown("uatu-render-file-link-");
    const outside = await outsideFile("secret.md", "# OUTSIDE SECRET\n");
    await rm(filePath);
    await symlink(path.join(outside, "secret.md"), filePath);
    expect(await statusOf(renderDocument(roots, filePath))).toBe(404);
  });

  test("a document under a root given as a symlink still renders", async () => {
    const real = await mkdtemp(path.join(os.tmpdir(), "uatu-render-real-root-"));
    tempDirectories.push(real);
    await mkdir(path.join(real, "docs"));
    await writeFile(path.join(real, "docs", "guide.md"), "# Guide\n");
    const holder = await mkdtemp(path.join(os.tmpdir(), "uatu-render-root-link-"));
    tempDirectories.push(holder);
    const linkedRoot = path.join(holder, "root");
    await symlink(real, linkedRoot);
    const [entry] = await resolveWatchRoots([linkedRoot], holder);
    const roots = await scanRoots([entry!]);
    const rendered = await renderDocument(roots, path.join(linkedRoot, "docs", "guide.md"));
    expect(rendered.title).toBe("Guide");
    expect(rendered.fileFacts).toMatchObject({ lines: 1, bytes: 8 });
  });

  // chmod 0o000 cannot deny root a read, so as root this case would render
  // the file and prove nothing.
  test.skipIf(process.getuid?.() === 0)(
    "a file that exists but cannot be read is forbidden, not missing and not a server failure (skipped as root: chmod cannot deny root a read)",
    async () => {
      const { filePath, roots } = await scannedMarkdown("uatu-render-unreadable-");
      await chmod(filePath, 0o000);
      try {
        expect(await statusOf(renderDocument(roots, filePath))).toBe(403);
      } finally {
        await chmod(filePath, 0o644);
      }
    },
  );

  const errno = (code: string) => Object.assign(new Error(code), { code });

  test.each([
    ["ENOENT", 404],
    ["ENOTDIR", 404],
    ["EISDIR", 404],
    ["ELOOP", 404],
    ["ENAMETOOLONG", 404],
    ["EUNCONTAINED", 404],
    ["EACCES", 403],
    ["EPERM", 403],
    ["EMFILE", 500],
    ["ENFILE", 500],
    ["EAGAIN", 500],
    ["EBUSY", 500],
    ["EIO", 500],
    ["EUNKNOWNCODE", 500],
  ] as const)("a read failing with %s answers %d", (code, status) => {
    expect(documentErrorStatus(errno(code))).toBe(status);
  });

  test("errors that say nothing about the document itself are server failures", () => {
    expect(documentErrorStatus(new Error("asciidoctor exploded"))).toBe(500);
    expect(documentErrorStatus("not an error")).toBe(500);
    expect(documentErrorStatus(null)).toBe(500);
  });
});
