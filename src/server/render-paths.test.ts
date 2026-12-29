import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { DocumentMeta } from "../shared/types";
import { renderKindOf, resolveRenderPath, type RenderPathSession } from "./render-paths";
import type { WatchEntry } from "./roots";

let root: string;
let outside: string;
let session: RenderPathSession;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "uatu-render-paths-"));
  outside = await mkdtemp(path.join(os.tmpdir(), "uatu-render-paths-out-"));
  await mkdir(path.join(root, "site"));
  await writeFile(path.join(root, "site", "index.html"), "<h1>Hi</h1>");
  await writeFile(path.join(root, "guide.md"), "# Guide");
  await writeFile(path.join(root, "flow.svg"), "<svg/>");
  await writeFile(path.join(root, "notes.txt"), "text");
  await writeFile(path.join(root, "private.html"), "<p>ignored</p>");
  await writeFile(path.join(root, ".uatu.json"), JSON.stringify({ ignore: { exclude: ["private.html"] } }));
  await writeFile(path.join(outside, "page.html"), "<p>outside</p>");
  const entries: WatchEntry[] = [{ kind: "dir", absolutePath: root }];
  session = {
    getStaticFilePolicy: () => ({ entries }),
    ensureDocument: async id => ({ id, name: path.basename(id), relativePath: path.relative(root, id).split(path.sep).join("/"), mtimeMs: 0, rootId: root, kind: "text" } as DocumentMeta),
  };
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

describe("render paths", () => {
  test("a symlinked root looks up the watched document id, not its real path", async () => {
    const alias = path.join(outside, "watched");
    await symlink(root, alias, "dir");
    const id = path.join(alias, "guide.md");
    const linked: RenderPathSession = {
      getStaticFilePolicy: () => ({ entries: [{ kind: "dir", absolutePath: alias }] }),
      ensureDocument: async candidate => candidate === id ? { id, relativePath: "guide.md" } as DocumentMeta : undefined,
    };
    expect(await resolveRenderPath(linked, "guide.md")).toEqual({ ok: true, id, path: "guide.md", kind: "markdown" });
  });

  test("a workspace file resolves to its document, path and render kind", async () => {
    expect(await resolveRenderPath(session, "site/index.html")).toEqual({ ok: true, id: path.join(root, "site", "index.html"), path: "site/index.html", kind: "html" });
    expect(await resolveRenderPath(session, "./guide.md")).toMatchObject({ ok: true, path: "guide.md", kind: "markdown" });
    expect(await resolveRenderPath(session, path.join(root, "flow.svg"))).toMatchObject({ ok: true, path: "flow.svg", kind: "svg" });
  });

  test("missing, ignored, denied, outside and unrenderable paths are refused", async () => {
    for (const input of ["missing.html", "private.html", ".git/index.html", "../page.html", path.join(outside, "page.html"), "notes.txt", "", "a\0.html"]) {
      const resolved = await resolveRenderPath(session, input);
      expect(resolved.ok, input).toBe(false);
      if (!resolved.ok) expect(resolved.error).toContain("cannot be rendered");
    }
  });

  test("render kinds by name", () => {
    expect(renderKindOf("a.HTM")).toBe("html");
    expect(renderKindOf("a.adoc")).toBe("asciidoc");
    expect(renderKindOf("a.png")).toBeNull();
  });
});
