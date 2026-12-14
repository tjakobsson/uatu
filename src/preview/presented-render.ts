// Which document render the preview is showing, so a reload of that same
// render that fails transiently can leave it on screen while the retry
// schedule runs (#468) instead of blanking the content, outline and facts
// strip.
//
// The render is identified by document, view and layout, and it counts as
// shown only while the top-level nodes it mounted are still in the preview.
// Every other preview body (the empty state, a diff, a binary or image
// notice, a commit message) replaces those nodes, so none of those writers
// has to report to the tracker. In-place decoration of single nodes (Mermaid
// diagrams) leaves the rest mounted, so the render still counts as shown.

import type { ViewLayout, ViewMode } from "../shared/types";

export type PresentedRenderKey = {
  documentId: string;
  view: ViewMode;
  layout: ViewLayout;
};

export type PresentedRender = {
  // A document render was just mounted into the container.
  note(key: PresentedRenderKey): void;
  // Whether the container still shows the render noted for `key`.
  shows(key: PresentedRenderKey): boolean;
  // Whether the container still shows a render that puts what `key` asks
  // for on screen (see rendersCover).
  covers(key: PresentedRenderKey): boolean;
};

// Whether a render shown for `shown` has the document `wanted` asks for on
// screen, so a failed reload of `wanted` may keep it (#468, #697):
// - the same document, view and layout;
// - a split, which shows Rendered and Source together, for either view in
//   either orientation or in the single layout;
// - the single pane a split fell back to, for that view in a split.
export function rendersCover(shown: PresentedRenderKey, wanted: PresentedRenderKey): boolean {
  if (shown.documentId !== wanted.documentId) return false;
  if (shown.layout !== "single") return wanted.view === "rendered" || wanted.view === "source";
  return shown.view === wanted.view;
}

export function createPresentedRender(container: HTMLElement): PresentedRender {
  let presented: { key: PresentedRenderKey; nodes: ChildNode[] } | null = null;
  const onScreen = () => presented !== null && presented.nodes.some(node => node.parentNode === container);
  return {
    note(key) {
      presented = { key: { ...key }, nodes: Array.from(container.childNodes) };
    },
    shows(key) {
      if (!presented || !onScreen()) return false;
      const shown = presented.key;
      return shown.documentId === key.documentId
        && shown.view === key.view
        && shown.layout === key.layout;
    },
    covers(key) {
      return presented !== null && onScreen() && rendersCover(presented.key, key);
    },
  };
}

// The header notice for a reload of the render on screen that failed:
// "retrying" while the schedule has another attempt pending, "gave-up" once
// it is used up (with a Retry button; mount.ts wires its click), "hidden"
// otherwise. Looked up per call so importing this module needs no DOM.
// The notice, unlike the tracker, must be taken down by whatever replaces the
// kept render: mount.ts does it for document loads (including the binary,
// image and media bodies they mount, which the same id can turn into),
// empty.ts and commit-message.ts do it
// for the bodies they mount outside a document load, and diff.ts does it as
// soon as a diff is asked for.
export type ReloadNoticeState = "hidden" | "retrying" | "gave-up";

const RELOAD_NOTICE_MESSAGES: Record<Exclude<ReloadNoticeState, "hidden">, string> = {
  retrying: "This file couldn't be reloaded. Retrying…",
  "gave-up": "This file couldn't be reloaded.",
};
// What the status region announces: the message, plus the Retry button the
// notice now shows beside it, which a screen reader would not otherwise hear
// about (#700).
const RELOAD_STATUS_MESSAGES: Record<Exclude<ReloadNoticeState, "hidden">, string> = {
  retrying: RELOAD_NOTICE_MESSAGES.retrying,
  "gave-up": `${RELOAD_NOTICE_MESSAGES["gave-up"]} Retry is available.`,
};

export function setReloadNotice(state: ReloadNoticeState): void {
  const notice = document.querySelector<HTMLElement>("#preview-reload-notice");
  if (!notice) return;
  const message = notice.querySelector<HTMLElement>(".preview-reload-message");
  const retry = notice.querySelector<HTMLButtonElement>(".preview-reload-retry");
  // A keyboard user on Retry would otherwise lose focus to the page when the
  // button disappears; hand it to the preview they were reading.
  if (retry && state !== "gave-up" && document.activeElement === retry) {
    document.querySelector<HTMLElement>(".preview-shell")?.focus({ preventScroll: true });
  }
  notice.hidden = state === "hidden";
  if (message && state !== "hidden") message.textContent = RELOAD_NOTICE_MESSAGES[state];
  // Screen readers hear the notice through a status region that is always
  // exposed: one revealed and filled in the same step can go unannounced.
  const status = document.querySelector<HTMLElement>("#preview-reload-status");
  if (status) status.textContent = state === "hidden" ? "" : RELOAD_STATUS_MESSAGES[state];
  if (retry) retry.hidden = state !== "gave-up";
}

// Whether the notice is up, i.e. the render on screen is one a failed reload
// kept.
export function reloadNoticeShown(): boolean {
  const notice = document.querySelector<HTMLElement>("#preview-reload-notice");
  return notice !== null && !notice.hidden;
}

// Whether the notice offers Retry, i.e. the retry schedule gave up.
export function reloadNoticeOffersRetry(): boolean {
  const retry = document.querySelector<HTMLElement>("#preview-reload-notice .preview-reload-retry");
  return reloadNoticeShown() && retry !== null && !retry.hidden;
}

// What the index says about a file, to tell whether a load that lands after
// a failed reload brings an on-disk change (and so pulses Updated).
export type FileStamp = { epoch: string | null; revision: number | undefined; mtimeMs: number };

// Within one session the index revision advances with every change, even one
// that kept the modification time. A restarted session starts its revision
// counter over, so across sessions only the modification time can tell.
export function fileChanged(shown: FileStamp | null, now: FileStamp | null): boolean {
  if (!shown || !now) return shown !== now;
  if (shown.epoch === now.epoch) return shown.revision !== now.revision;
  return shown.mtimeMs !== now.mtimeMs;
}
