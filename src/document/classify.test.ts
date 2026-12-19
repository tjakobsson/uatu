import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { classifyFile, classifyFileName, isAsciidocPath, isHtmlPath, isMarkdownPath } from "./classify";
import { isUncontained } from "./contained-file";

const tempDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })),
  );
});

async function makeTempFile(name: string, contents: Buffer | string): Promise<string> {
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), "uatu-classify-"));
  tempDirectories.push(tempDirectory);
  const filePath = path.join(tempDirectory, name);
  await writeFile(filePath, contents);
  return filePath;
}

describe("isMarkdownPath", () => {
  test("matches .md and .markdown extensions case-insensitively", () => {
    expect(isMarkdownPath("README.md")).toBe(true);
    expect(isMarkdownPath("guide.MARKDOWN")).toBe(true);
    expect(isMarkdownPath("script.py")).toBe(false);
    expect(isMarkdownPath("logo.png")).toBe(false);
  });
});

describe("isAsciidocPath", () => {
  test("matches .adoc and .asciidoc extensions case-insensitively", () => {
    expect(isAsciidocPath("README.adoc")).toBe(true);
    expect(isAsciidocPath("guide.ASCIIDOC")).toBe(true);
    expect(isAsciidocPath("script.py")).toBe(false);
    expect(isAsciidocPath("README.md")).toBe(false);
  });

  // Deliberate divergence from GitHub: `.asc` is dominantly PGP
  // ASCII-armored content (signatures, keys), and rendering a release
  // signature as AsciiDoc would produce garbled output.
  test("does NOT match .asc (PGP collision)", () => {
    expect(isAsciidocPath("release-1.0.tar.gz.asc")).toBe(false);
    expect(isAsciidocPath("public-key.asc")).toBe(false);
  });
});

describe("classifyFile", () => {
  test("classifies known-markdown extensions as markdown", async () => {
    const filePath = await makeTempFile("README.md", "# Hello\n");
    expect(await classifyFile(filePath)).toBe("markdown");
  });

  test("classifies known-asciidoc extensions as asciidoc", async () => {
    const adocPath = await makeTempFile("README.adoc", "= Hello\n");
    expect(await classifyFile(adocPath)).toBe("asciidoc");
    const longPath = await makeTempFile("guide.asciidoc", "= Guide\n");
    expect(await classifyFile(longPath)).toBe("asciidoc");
  });

  test("does NOT classify .asc as asciidoc — PGP ASCII-armored takes precedence", async () => {
    const filePath = await makeTempFile(
      "signature.asc",
      "-----BEGIN PGP SIGNATURE-----\nVersion: GnuPG v1\n\nabc\n-----END PGP SIGNATURE-----\n",
    );
    expect(await classifyFile(filePath)).not.toBe("asciidoc");
  });

  test("classifies .html and .htm as html, ahead of the text fallback", async () => {
    expect(await classifyFile(await makeTempFile("index.html", "<!doctype html><p>hi</p>\n"))).toBe("html");
    expect(await classifyFile(await makeTempFile("legacy.HTM", "<p>hi</p>\n"))).toBe("html");
    expect(classifyFileName("page.Html")).toBe("html");
    expect(isHtmlPath("page.xhtml")).toBe(false);
  });

  test("keeps .svg on the binary image path and .txt as text", async () => {
    expect(await classifyFile(await makeTempFile("diagram.svg", "<svg xmlns=\"http://www.w3.org/2000/svg\"/>"))).toBe("binary");
    expect(isHtmlPath("diagram.svg")).toBe(false);
    expect(await classifyFile(await makeTempFile("notes.txt", "<html>not html</html>\n"))).toBe("text");
  });

  test("classifies known-text extensions as text", async () => {
    const filePath = await makeTempFile("config.yaml", "key: value\n");
    expect(await classifyFile(filePath)).toBe("text");
  });

  test("classifies known-binary extensions as binary without reading", async () => {
    // Contents are irrelevant — extension wins.
    const filePath = await makeTempFile("logo.png", "definitely not png");
    expect(await classifyFile(filePath)).toBe("binary");
  });

  test("classifies extensionless ASCII Makefile as text via filename match", async () => {
    const filePath = await makeTempFile("Makefile", "all:\n\techo hi\n");
    expect(await classifyFile(filePath)).toBe("text");
  });

  test("sniffs unknown extension with NUL byte as binary", async () => {
    const blob = Buffer.from([0x68, 0x65, 0x00, 0x6c, 0x6c, 0x6f]);
    const filePath = await makeTempFile("payload.unknown", blob);
    expect(await classifyFile(filePath)).toBe("binary");
  });

  test("sniffs unknown extension with high non-printable ratio as binary", async () => {
    const bytes = Buffer.alloc(64);
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = i % 0x1f === 0 ? 0x41 : 0x01;
    }
    const filePath = await makeTempFile("blob.weirdtype", bytes);
    expect(await classifyFile(filePath)).toBe("binary");
  });

  test("sniffs unknown extension with plain UTF-8 text as text", async () => {
    const filePath = await makeTempFile(
      "notes.weirdtype",
      "Hello, world!\nMulti-byte: café\n",
    );
    expect(await classifyFile(filePath)).toBe("text");
  });

  test("treats empty files as text", async () => {
    const filePath = await makeTempFile("empty.weirdtype", "");
    expect(await classifyFile(filePath)).toBe("text");
  });
});

describe("classifyFile below a watch root", () => {
  test("sniffs a contained file", async () => {
    const filePath = await makeTempFile("notes.weirdtype", "plain text\n");
    expect(await classifyFile(filePath, undefined, path.dirname(filePath))).toBe("text");
  });

  test.each(["secret.weirdtype", "missing.weirdtype"])("refuses a directory link before sniffing %s", async name => {
    const outsidePath = await makeTempFile("secret.weirdtype", "\0binary\0");
    const root = await mkdtemp(path.join(os.tmpdir(), "uatu-classify-root-"));
    tempDirectories.push(root);
    const linked = path.join(root, "docs");
    await symlink(path.dirname(outsidePath), linked);
    const failure = await classifyFile(path.join(linked, name), undefined, root)
      .then(() => null, (error: unknown) => error);
    expect(isUncontained(failure)).toBe(true);
  });
});
