// Why the preview has no document to show, from what is known of the file list.

import type { AppState } from "../shell/state";

export type NoDocument = "reading" | "not-chosen" | "unreadable" | "no-files";

export function whyNoDocument(status: AppState["discovery"]["status"], listed: boolean): NoDocument {
  if (status === "indexing" || (status === "recovering" && !listed)) return "reading";
  if (listed) return "not-chosen";
  return status === "error" ? "unreadable" : "no-files";
}
