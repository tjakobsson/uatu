// Path policy for the render tools' render_open (add-html-view-and-agent-
// render D7): which workspace file an agent's path names, under the same
// rules as every other workspace file delivery. A path that is missing,
// denied, ignored or outside the watched roots is refused before anything
// is asked of the user's tab, and so is a file the render page cannot show.

import path from "node:path";

import { isAsciidocPath, isHtmlPath, isMarkdownPath } from "../document/classify";
import type { DocumentMeta } from "../shared/types";
import { htmlViewRootDirectory } from "./html-view";
import type { WatchEntry } from "./roots";
import { resolveStaticFileRequest } from "./static-files";

export type RenderKind = "html" | "markdown" | "asciidoc" | "svg";

export type RenderPathResolution =
  | { ok: true; id: string; path: string; kind: RenderKind }
  | { ok: false; error: string };

export type RenderPathSession = {
  getStaticFilePolicy(): { entries: WatchEntry[]; respectGitignore?: boolean };
  ensureDocument(id: string): Promise<DocumentMeta | undefined>;
};

export function renderKindOf(filePath: string): RenderKind | null {
  if (isHtmlPath(filePath)) return "html";
  if (isMarkdownPath(filePath)) return "markdown";
  if (isAsciidocPath(filePath)) return "asciidoc";
  if (/\.svg$/i.test(filePath)) return "svg";
  return null;
}

// `input` relative to a watched root's directory (or absolute inside one).
export async function resolveRenderPath(session: RenderPathSession, input: string): Promise<RenderPathResolution> {
  const refused = (why: string): RenderPathResolution => ({ ok: false, error: `${input} cannot be rendered: ${why}` });
  const trimmed = input.trim();
  if (!trimmed || trimmed.includes("\0")) return refused("the path is empty or invalid.");
  const kind = renderKindOf(trimmed);
  if (!kind) return refused("render_open shows HTML, SVG, Markdown and AsciiDoc files only.");
  const { entries, respectGitignore } = session.getStaticFilePolicy();
  for (const entry of entries) {
    const directory = htmlViewRootDirectory(entry);
    const relative = path.isAbsolute(trimmed) ? path.relative(directory, trimmed) : path.normalize(trimmed.replace(/^\.\/+/, ""));
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) continue;
    const urlPath = `/${relative.split(path.sep).map(encodeURIComponent).join("/")}`;
    const resolved = await resolveStaticFileRequest(urlPath, [entry], { respectGitignore });
    if (resolved.status !== "found") continue;
    const document = await session.ensureDocument(resolved.documentPath);
    if (!document) continue;
    return { ok: true, id: document.id, path: document.relativePath, kind };
  }
  return refused("it is missing, denied, ignored or outside the workspace.");
}
