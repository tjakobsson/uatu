// Which view a file opens in. The reader's choice is two things: the view for
// documents (Rendered or Source) and whether to read diffs. A code file has no
// Rendered view, so its Source says nothing about documents; and a file
// without changes has no diff to read, so it opens as itself.
import type { DocumentMeta, ViewMode } from "../shared/types";

export type ViewChoice = { document: Exclude<ViewMode, "diff">; diff: boolean };
export type FileChange = "changed" | "unchanged" | "unknown";

/** The choice after the reader picked `next` while a file of `kind` was shown. */
export function chooseView(choice: ViewChoice, next: ViewMode, kind: DocumentMeta["kind"] | null): ViewChoice {
  if (next === "diff") return { ...choice, diff: true };
  return { document: kind === "text" ? choice.document : next, diff: false };
}

/** The one value stored for a choice, and the choice a stored value stands for.
 *  "diff" says nothing about documents: `document` is their view as this
 *  device last knew it. */
export function storedView(choice: ViewChoice): ViewMode {
  return choice.diff ? "diff" : choice.document;
}
export function restoredChoice(stored: ViewMode, document: ViewMode = "rendered"): ViewChoice {
  return stored === "diff" ? { document: document === "source" ? "source" : "rendered", diff: true } : { document: stored, diff: false };
}

/** The view a file shows when its diff is not what is read. */
export function documentView(choice: ViewChoice, kind: DocumentMeta["kind"]): Exclude<ViewMode, "diff"> {
  return kind === "text" ? "source" : choice.document;
}

/** The view a newly selected file opens in. An unknown change opens as Diff:
 *  the diff itself then says whether there is one (preview/diff.ts). */
export function openingView(choice: ViewChoice, kind: DocumentMeta["kind"], change: FileChange): ViewMode {
  return choice.diff && kind !== "binary" && change !== "unchanged" ? "diff" : documentView(choice, kind);
}
