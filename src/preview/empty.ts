// Empty-state preview renderer — title chip, path label, and the empty
// message body shown when there is no document to preview (e.g. waiting
// for files, deleted file, direct-link miss, etc.). Extracted from
// `app.ts` so the preview/ feature folder owns this small renderer
// alongside the other preview body writers.

import { escapeHtml } from "../shared/html";
import { previewBusy, previewSettled } from "./busy";
import { clearPreviewType, setPreviewHeading } from "./header";
import { releasePreviewZoom } from "./media-zoom";
import { hideViewToggle } from "./view-mode";
import { clearUpdateSignal, syncFileFactsStrip } from "./file-facts-strip";
import { mountLayoutToolbar, syncLayoutChooser } from "./layout";
import { refreshOutline } from "./outline";
import { cancelDiffPresentation } from "./diff";
import { releaseMediaPreview } from "../media/preview";
import { setReloadNotice } from "./presented-render";
import { appState } from "../shell/state";
import { leaveShownDocument } from "./scroll-memory";
import { whyNoDocument } from "./no-document";

const previewElementMaybe = document.querySelector<HTMLElement>("#preview");

if (!previewElementMaybe) {
  throw new Error("uatu UI failed to initialize (preview/empty)");
}

// Locally-scoped non-null aliases. TypeScript's narrowing from the
// throw-if-null guard above doesn't survive into function bodies (the
// hoisted function declarations sit outside the if-block's control-flow
// scope), so we re-alias to `T` here.
const previewElement: HTMLElement = previewElementMaybe;

/** `detail` is the header's line under the title, for what the body does not say already. */
export function renderEmptyPreview(title: string, body: string, detail = "\u00a0") {
  leaveShownDocument();
  releaseMediaPreview();
  cancelDiffPresentation();
  releasePreviewZoom();
  previewSettled();
  setPreviewHeading(title, detail);
  clearPreviewType();
  hideViewToggle();
  clearUpdateSignal();
  setReloadNotice("hidden");
  syncFileFactsStrip({ kind: "hidden" });
  mountLayoutToolbar(false);
  syncLayoutChooser(null);
  refreshOutline(null);
  previewElement.classList.remove("is-split", "is-split-h", "is-split-v");
  previewElement.removeAttribute("data-auto-stack");
  previewElement.classList.add("empty");
  previewElement.innerHTML = `<p>${escapeHtml(body)}</p>`;
  previewElement.classList.remove("is-new-workspace");
  // Any prior selection rooted in document content is now invalid and the
  // preview is no longer in document mode — clear the inspector pane.
}

// An address with no file behind it: a stale link, or a file since moved. The
// buttons are wired in shell/skip-links.ts.
export function renderDocumentNotFound(path: string): void {
  // It stands while other files change: drawn anew, its buttons would lose
  // focus or a press under way.
  if (previewElement.querySelector<HTMLElement>(":scope > .empty-message")?.dataset.missing === path) return;
  renderEmptyPreview("Document not found", "", path);
  const name = escapeHtml(path.split("/").filter(Boolean).pop() ?? path);
  previewElement.innerHTML = `<div class="empty-message" data-missing="${escapeHtml(path)}">
    <p>There is no document at this path. It may have been moved, renamed or deleted.</p>
    <div class="empty-actions">
      <button type="button" data-find-file="${name}">Find ${name} in Files</button>
      <button type="button" data-search-text="${name}">Search in files</button>
    </div>
  </div>`;
}

// Nothing is selected: because nothing is there yet, which is no fault, or
// because the reader has not chosen, or the list is still being read.
export function renderNoDocumentPreview(): void {
  const why = whyNoDocument(appState.discovery.status, appState.roots.some(root => root.docs.length > 0));
  if (why === "reading") {
    renderEmptyPreview("Loading…", "Reading the file list");
    previewBusy();
    return;
  }
  if (why === "not-chosen") {
    renderEmptyPreview("No document selected", "Choose a file to open it here.");
    return;
  }
  // The Files pane says why and offers the retry (shell/index-status.ts).
  if (why === "unreadable") {
    renderEmptyPreview("The file list could not be read", "Retry indexing in Files.");
    return;
  }
  renderEmptyPreview("No files yet", "", "This workspace is ready");
  previewElement.classList.add("is-new-workspace");
  // The buttons are the skip links' own actions (shell/skip-links.ts).
  const terminal = document.querySelector<HTMLElement>('.skip-links [data-skip-to="terminal"]')?.hidden === false;
  previewElement.innerHTML = `<div class="empty-message">
    <p>New files appear here by themselves. Ask for one in Chat${terminal ? ", or create one in the terminal" : ""}.</p>
    <div class="empty-actions">
      <button type="button" data-skip-to="chat">Open Chat</button>
      ${terminal ? `<button type="button" data-skip-to="terminal">Open Terminal</button>` : ""}
    </div>
  </div>`;
}
