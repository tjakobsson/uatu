// Document render dispatch: given the current root index and a document id,
// produce the HTML payload for /api/document. Chooses the renderer by file
// kind and requested view (rendered / source), and extracts a display title
// from the rendered output.

import { readContainedFile, UNCONTAINED } from "../document/contained-file";
import { collectFileFacts } from "../document/file-facts";
import { type DocumentMetadata, sanitizeMetadata } from "../document/metadata";
import { languageForName } from "../document/languages";
import { renderAsciidocToHtml } from "../render/asciidoc";
import { renderCodeAsHtml, renderMarkdownToHtml } from "../render/markdown";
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
  const rendered = await renderDocumentSource({
    id: document.id,
    name: document.name,
    relativePath: document.relativePath,
    kind: document.kind,
    source,
  }, options.view, { frameUrl: options.frameUrl });
  const fileFacts = await fileFactsPromise;
  return { ...rendered, ...(fileFacts ? { fileFacts } : {}) };
}

// A document's text, from wherever it came: the workspace file above, or a
// blob at a pull request's head or base (src/github/http.ts). One pipeline,
// so both previews render, sanitize and title documents the same way.
export type DocumentSource = {
  id: string;
  name: string;
  relativePath: string;
  kind: RenderedDocument["kind"];
  source: string;
};

export async function renderDocumentSource(
  input: DocumentSource,
  requestedView: ViewMode = "rendered",
  options: {
    // Only the workspace can mint frames. HTML blobs in a pull request
    // always use the source path, even if the request asks for Rendered.
    frameUrl?: RenderDocumentOptions["frameUrl"];
    // Add `data-source-line` to rendered blocks for review thread markers.
    sourceLines?: boolean;
  } = {},
): Promise<RenderedDocument> {
  const rendersHtmlFrame = input.kind === "html" && options.frameUrl !== undefined;
  const effectiveView: ViewMode =
    input.kind === "markdown" || input.kind === "asciidoc" || rendersHtmlFrame
      ? requestedView
      : "source";

  if (input.kind === "html" && effectiveView === "rendered" && options.frameUrl) {
    return {
      id: input.id,
      path: input.relativePath,
      title: input.name,
      html: "",
      kind: "html",
      view: "rendered",
      language: null,
      frameUrl: options.frameUrl(input.id),
    };
  }

  let html: string;
  let metadata: DocumentMetadata | undefined;
  let language: string | null;
  let title: string;

  if (effectiveView === "source" || input.kind === "text" || input.kind === "html") {
    // Whole-file source rendering: `<pre class="uatu-source-pre"><code>...`,
    // syntax-highlighted by file kind. Markdown / AsciiDoc files highlight
    // as their own markup languages (see file-languages.ts).
    language = languageForName(input.name) ?? null;
    html = renderCodeAsHtml(input.source, language ?? undefined);
    metadata = undefined;
    title = input.name;
  } else {
    const renderOptions = { sourceLines: options.sourceLines };
    const rendered = input.kind === "markdown"
      ? renderMarkdownToHtml(input.source, renderOptions)
      : await renderAsciidocToHtml(input.source, renderOptions);
    html = rendered.html;
    metadata = sanitizeMetadata(rendered.metadata);
    language = null;
    title = rendered.heading || input.name.replace(/\.(md|markdown|adoc|asciidoc)$/i, "");
  }

  return {
    id: input.id,
    path: input.relativePath,
    title,
    html,
    kind: input.kind,
    view: effectiveView,
    language,
    ...(metadata ? { metadata } : {}),
  };
}
