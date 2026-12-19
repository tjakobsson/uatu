// The preview header's "Agent is viewing this file" badge (add-html-view-
// and-agent-render D7): shown while the selected conversation's render page
// is the file the preview shows, with Watch beside it under the composer's
// rule (only in the tab that holds the page). It reads the composer
// indicator's state (chat/render-indicator.ts), so the two never disagree.
//
// Both sides name a file the same way: relative to its watched root's folder
// (the folder itself, or a single-file root's parent). A render page's path
// carries no root, so with several roots holding the same relative path the
// badge shows on each of them.

import { onRenderPageViewChange, renderPageView, watchRenderPage } from "../chat/render-indicator";
import { appState } from "../shell/state";
import { findDocumentById } from "../shell/storage";
import { currentHtmlFramePage, htmlFrameOutsideWorkspace, onHtmlFramePageChange } from "./html-frame";

// The workspace path of the document the preview shows, or null: for
// rendered HTML, the page in the frame, which a followed link may have
// changed from the selected file.
function previewedPath(): string | null {
  if (appState.previewMode.kind !== "document" || !appState.selectedId) return null;
  if (htmlFrameOutsideWorkspace()) return null;
  return currentHtmlFramePage()?.path ?? findDocumentById(appState.selectedId)?.relativePath ?? null;
}

export function initPreviewRenderBadge(): void {
  const badge = document.querySelector<HTMLElement>("#preview-render-page");
  const watch = document.querySelector<HTMLButtonElement>("#preview-render-watch");
  const previewPath = document.querySelector<HTMLElement>("#preview-path");
  if (!badge || !watch || !previewPath) return;

  const paint = () => {
    const view = renderPageView();
    const shown = view !== null && view.path === previewedPath();
    badge.hidden = !shown;
    watch.hidden = !shown || !view.watchable;
  };

  watch.addEventListener("click", watchRenderPage);
  onRenderPageViewChange(paint);
  // Every presenter (document, image, binary, diff, commit, empty) writes the
  // header's path line when the preview changes what it shows, so the badge
  // follows the line rather than each presenter.
  new MutationObserver(paint).observe(previewPath, { childList: true, characterData: true, subtree: true });
  onHtmlFramePageChange(paint);
  paint();
}
