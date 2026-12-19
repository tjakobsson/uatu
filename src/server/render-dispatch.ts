// Document render dispatch: given the current root index and a document id,
// produce the HTML payload for /api/document. Chooses the renderer by file
// kind and requested view (rendered / source), and extracts a display title
// from the rendered output.

import { readContainedFile, UNCONTAINED } from "../document/contained-file";
import { collectFileFacts } from "../document/file-facts";
import { type DocumentMetadata, sanitizeMetadata } from "../document/metadata";
import { languageForName } from "../document/languages";
import { renderAsciidocToHtml } from "../render/asciidoc";
import { decodeHtmlEntities, renderCodeAsHtml, renderMarkdownToHtml } from "../render/markdown";
import { findDocument, type FileFacts, type RootGroup, type ViewMode } from "../shared/types";

export type RenderedDocument = {
  id: string;
  title: string;
  path: string;
  // Empty for a rendered HTML document, which carries `frameUrl` instead:
  // its page runs in a sandboxed frame, never inline in the preview.
  html: string;
  kind: "markdown" | "asciidoc" | "html" | "text";
  // The rendering applied for this response. "rendered" runs Markdown /
  // AsciiDoc through their full pipelines; "source" returns the file's
  // verbatim text in a `<pre class="uatu-source-pre"><code>` block. Text /
  // source files (kind === "text") are always rendered as "source" since they
  // have no separate rendered representation.
  view: ViewMode;
  language: string | null;
  metadata?: DocumentMetadata;
  // Repo-derived facts (lines, bytes, mtime, last-commit) — attached to every
  // payload regardless of view so the per-view client cache keeps one shape;
  // the client gates display on view mode. Absent only if collection failed
  // outright (stat error).
  fileFacts?: FileFacts;
  // Rendered HTML only: the token-route URL of the page (see
  // server/html-view.ts), in workspace-only mode with scripts enabled.
  frameUrl?: string;
};

export type RenderDocumentOptions = {
  view?: ViewMode;
  // Mints the frame URL for a rendered HTML document. Without it an HTML
  // document falls back to source, as text does.
  frameUrl?: (documentId: string) => string;
};

// The HTTP status `/api/document` answers a `renderDocument` failure with.
// A failure that will not clear on its own is a final 4xx, so the client
// shows one notice instead of retrying:
// - 404: the index does not hold the id, or the indexed path no longer
//   resolves to a readable file (ENOENT, ENOTDIR, EISDIR, ELOOP,
//   ENAMETOOLONG), or reaching it would cross a symbolic link below its
//   watch root (UNCONTAINED; the outside file is never read). The watcher
//   reports the change that caused it.
// - 403: the process is not allowed to read the file (EACCES, EPERM; macOS
//   privacy protection surfaces as EPERM). Stable until someone changes the
//   permissions.
// - 415: a binary document.
// Anything else (a renderer that throws, EMFILE, ENFILE, EAGAIN, EBUSY, EIO,
// an unrecognized error) is the server failing or a condition that may
// clear: a 500, which the client retries on its bounded schedule.
const NOT_FOUND_CODES = new Set(["ENOENT", "ENOTDIR", "EISDIR", "ELOOP", "ENAMETOOLONG", UNCONTAINED]);
const NOT_READABLE_CODES = new Set(["EACCES", "EPERM"]);

export function documentErrorStatus(error: unknown): 403 | 404 | 415 | 500 {
  const message = error instanceof Error ? error.message : "";
  if (message === "document not found") return 404;
  if (message === "document is binary") return 415;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string") {
    if (NOT_FOUND_CODES.has(code)) return 404;
    if (NOT_READABLE_CODES.has(code)) return 403;
  }
  return 500;
}

export async function renderDocument(
  roots: RootGroup[],
  documentId: string,
  options: RenderDocumentOptions = {},
): Promise<RenderedDocument> {
  const document = findDocument(roots, documentId);
  if (!document) {
    throw new Error("document not found");
  }

  if (document.kind === "binary") {
    throw new Error("document is binary");
  }

  // The root group always exists for a found document; without it there is
  // no root to prove containment against.
  const rootPath = roots.find(root => root.id === document.rootId)?.path;
  if (rootPath === undefined) throw new Error("document not found");
  // Read through the handle whose path was proven link-free below the root.
  // The facts reuse that handle's metadata instead of statting the path again.
  const { text, stats } = await readContainedFile(rootPath, document.id);
  const source = text ?? "";
  // Filesystem facts overlap rendering. Git provenance is requested by the
  // browser independently and cannot delay this content response.
  const fileFactsPromise = collectFileFacts({
    absolutePath: document.id,
    rootPath,
    source,
    stats,
    includeGit: false,
  });
  const requestedView: ViewMode = options.view ?? "rendered";
  // Text / source files have no separate rendered representation, so a
  // request for "rendered" still produces source rendering. Markdown,
  // AsciiDoc and HTML honor the requested view.
  const rendersHtmlFrame = document.kind === "html" && options.frameUrl !== undefined;
  const effectiveView: ViewMode =
    document.kind === "markdown" || document.kind === "asciidoc" || rendersHtmlFrame
      ? requestedView
      : "source";

  if (document.kind === "html" && effectiveView === "rendered") {
    const frameUrl = options.frameUrl!(document.id);
    const fileFacts = await fileFactsPromise;
    return {
      id: document.id,
      path: document.relativePath,
      title: document.name,
      html: "",
      kind: "html",
      view: "rendered",
      language: null,
      frameUrl,
      ...(fileFacts ? { fileFacts } : {}),
    };
  }

  let html: string;
  let metadata: DocumentMetadata | undefined;
  let language: string | null;
  let title: string;

  if (effectiveView === "source") {
    // Whole-file source rendering: `<pre class="uatu-source-pre"><code>...`,
    // syntax-highlighted by file kind. Markdown / AsciiDoc files highlight
    // as their own markup languages (see file-languages.ts).
    language = languageForName(document.name) ?? null;
    html = renderCodeAsHtml(source, language ?? undefined);
    metadata = undefined;
    title = document.name;
  } else if (document.kind === "markdown") {
    const rendered = renderMarkdownToHtml(source);
    html = rendered.html;
    metadata = sanitizeMetadata(rendered.metadata);
    language = null;
    title = extractTitle(html, document.name);
  } else if (document.kind === "asciidoc") {
    const rendered = await renderAsciidocToHtml(source);
    html = rendered.html;
    metadata = sanitizeMetadata(rendered.metadata);
    language = null;
    title = extractTitle(html, document.name);
  } else {
    // `effectiveView === "rendered"` was forced to "source" above for any
    // non-markdown/non-asciidoc kind, so this branch is unreachable. Kept as
    // an exhaustive guard for the type-checker.
    language = languageForName(document.name) ?? null;
    html = renderCodeAsHtml(source, language ?? undefined);
    metadata = undefined;
    title = document.name;
  }

  const fileFacts = await fileFactsPromise;

  return {
    id: document.id,
    path: document.relativePath,
    title,
    html,
    kind: document.kind,
    view: effectiveView,
    language,
    ...(metadata ? { metadata } : {}),
    ...(fileFacts ? { fileFacts } : {}),
  };
}

// Pull the title from the FIRST `<h1>` in the rendered HTML rather than from
// the raw Markdown source. Two reasons:
//   1) The previous source-side regex was unaware of fenced code blocks, so a
//      `# Lockfiles` comment inside a fenced ` ```gitignore ` block would win
//      over the actual document heading.
//   2) Working off rendered HTML lets us pick up GitHub-style centered hero
//      headings (`<h1 align="center">…</h1>`), which Markdown source regex
//      can't see.
// The HTML is already sanitized — `<h1>` survives, `<script>`/etc. don't.
function extractTitle(html: string, fallbackName: string): string {
  const match = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  if (match?.[1]) {
    const text = decodeHtmlEntities(match[1].replace(/<[^>]+>/g, "")).trim();
    if (text) {
      return text;
    }
  }

  return fallbackName.replace(/\.(md|markdown|adoc|asciidoc)$/i, "");
}
