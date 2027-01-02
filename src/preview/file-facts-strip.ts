// File facts strip — the one-line repo-derived summary framing all document
// views. Rendered and Source share the document variant; Diff adds comparison
// facts. Also owns the on-disk-change signal: a pulse on the strip's freshness
// segment, with a transient "Updated" chip as a no-facts fallback.
//
// Pure HTML builders and formatters are exported for unit tests; DOM lookups
// happen lazily inside the sync functions so importing this module doesn't
// require the full page skeleton.

import { ageNow, onAgeTick } from "../shared/age-clock";
import { escapeHtml, escapeHtmlAttribute } from "../shared/html";
import { formatAbsoluteDate, formatRelativeTime } from "../shared/relative-time";
import type { FileFacts } from "../shared/types";

export type FactsStripState =
  | { kind: "hidden" }
  // Rendered / Source — facts may be missing if server-side collection failed.
  | { kind: "document"; facts: FileFacts | undefined }
  // Diff view — counts are null for unchanged/binary/no-git diff payloads.
  | {
      kind: "diff";
      facts: FileFacts | undefined;
      baseRef: string | null;
      added: number | null;
      deleted: number | null;
    };

// --- formatting -------------------------------------------------------------

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ["KB", "MB", "GB"];
  let value = bytes;
  let unit = "B";
  for (const next of units) {
    if (value < 1024) break;
    value /= 1024;
    unit = next;
  }
  const rounded = value < 10 ? Math.round(value * 10) / 10 : Math.round(value);
  return `${rounded} ${unit}`;
}

// The formatters moved to shared/relative-time so the Git Log can share
// them; re-exported for existing importers.
export { formatAbsoluteDate, formatRelativeTime } from "../shared/relative-time";

// --- pure HTML builder ------------------------------------------------------

function segment(html: string, extraClass = ""): string {
  const classAttr = extraClass ? ` class="${extraClass}"` : "";
  return `<span${classAttr}>${html}</span>`;
}

// Each after the first carries its separator, so one that has no room on the
// line leaves with it.
function joinSegments(segments: string[]): string {
  return segments.filter(Boolean)
    .map((html, index) => index === 0 ? html : `<span class="file-facts-part"><span class="file-facts-sep">·</span>${html}</span>`)
    .join("");
}

function modifiedText(mtime: string, nowMs: number): string {
  return `modified ${formatRelativeTime(mtime, nowMs)}`;
}

// The freshness segment: last-commit date when clean, "modified <rel> ·
// uncommitted" when the working tree differs from HEAD (or the file was
// never committed). Wrapped in a stable class so the update signal can
// target it.
function freshnessSegment(facts: FileFacts, nowMs: number): string {
  const git = facts.git;
  if (git && !git.dirty && git.authoredAt) {
    return segment(formatAbsoluteDate(git.authoredAt), "file-facts-freshness");
  }
  const marker = git ? ` <span class="file-facts-uncommitted">uncommitted</span>` : "";
  return segment(
    `<time class="file-facts-age" datetime="${escapeHtmlAttribute(facts.mtime)}">${modifiedText(facts.mtime, nowMs)}</time>${marker}`,
    "file-facts-freshness",
  );
}

// What Git is still working on. styles.css shows a pending or repeated read
// only once it has taken a moment, so an ordinary save shows nothing.
function gitStatusHtml(state: FileFacts["gitState"]): string {
  const text = state === "pending" ? "Reading Git…" : state === "stale" ? "Refreshing Git…" : state === "unavailable" ? "Git unavailable" : "";
  if (!text) return "";
  const waiting = state === "unavailable" ? "" : " is-waiting";
  return `<span class="file-facts-git-status${waiting}">${text}</span>`;
}

// Server-side facts strings (author, sha) arrive pre-escaped; everything
// composed client-side (baseRef, numbers, formatted dates) is escaped or
// numeric here.
export function renderFileFactsStripHtml(state: FactsStripState, nowMs: number): string {
  if (state.kind === "hidden") {
    return "";
  }

  if (state.kind === "document") {
    const facts = state.facts;
    if (!facts) {
      return "";
    }
    const git = facts.git;
    const lines =
      facts.lines !== null ? `${facts.lines} ${facts.lines === 1 ? "line" : "lines"}` : "";
    const size = formatByteSize(facts.bytes);
    return joinSegments([
      git?.author ? segment(git.author, "file-facts-author") : "",
      freshnessSegment(facts, nowMs),
      git?.shortSha ? segment(git.shortSha, "file-facts-sha") : "",
      lines ? segment(lines) : "",
      segment(size),
    ]) + gitStatusHtml(facts.gitState);
  }

  const facts = state.facts;
  const counts =
    state.added !== null && state.deleted !== null
      ? `<span class="file-facts-added">+${state.added}</span> <span class="file-facts-removed">−${state.deleted}</span>`
      : "";
  // The update signal's CSS targets `.file-facts-freshness`. In the diff
  // variant that class lands on the +/− counts (the numbers a live reload
  // just changed), falling back to the base segment for count-less payloads
  // (binary / no-git) so a Diff-view reload always has a visible pulse target.
  return joinSegments([
    counts ? segment(counts, "file-facts-freshness") : "",
    state.baseRef
      ? segment(`vs ${escapeHtml(state.baseRef)}`, counts ? "" : "file-facts-freshness")
      : "",
    facts?.git?.author ? segment(facts.git.author, "file-facts-author") : "",
    facts?.git?.shortSha ? segment(facts.git.shortSha, "file-facts-sha") : "",
  ]);
}

// --- DOM sync ---------------------------------------------------------------

function stripElement(): HTMLElement | null {
  return document.querySelector<HTMLElement>("#file-facts-strip");
}

function updatedChipElement(): HTMLElement | null {
  return document.querySelector<HTMLElement>("#preview-updated");
}

export function syncFileFactsStrip(state: FactsStripState): void {
  const strip = stripElement();
  if (!strip) {
    return;
  }
  const html = renderFileFactsStripHtml(state, ageNow());
  if (!html) {
    strip.hidden = true;
    strip.innerHTML = "";
    stripVisible = false;
  } else {
    strip.innerHTML = html;
    strip.hidden = false;
    stripVisible = true;
  }
  // A view flip can move the signal's home mid-burst (strip pulse ↔ header
  // chip); re-derive the presentation from the new strip visibility.
  refreshSignalPresentation();
}

// Rewritten in place, not rendered again: a Git status that is waiting to show
// would start its wait over.
export function startFileFactsAges(): void {
  onAgeTick(() => {
    const age = stripElement()?.querySelector<HTMLTimeElement>(".file-facts-age");
    if (age) age.textContent = modifiedText(age.dateTime, ageNow());
  });
}

export function hideFileFactsStrip(): void {
  const strip = stripElement();
  if (strip) {
    strip.hidden = true;
    strip.innerHTML = "";
  }
  stripVisible = false;
  clearUpdateSignal();
}

// --- on-disk-change signal --------------------------------------------------

// How long the signal stays lit after the LAST file event. Trailing-edge:
// every event resets the timer, so rapid successive writes keep the signal
// continuously lit (no strobing) and it settles once events stop.
export const UPDATE_SIGNAL_MS = 3000;

export type TrailingSignal = {
  fire(): void;
  clear(): void;
};

// Small trailing-edge latch, extracted for unit testing. `onChange(true)`
// fires on the first event of a burst; `onChange(false)` fires once the
// burst has been quiet for `durationMs` (or on clear()).
export function createTrailingSignal(
  durationMs: number,
  onChange: (active: boolean) => void,
  // Arrow wrappers, not bare references: browsers require setTimeout to be
  // invoked with `this === window`, and `schedule.set(...)` would otherwise
  // call it with `this === schedule` — an Illegal invocation TypeError.
  schedule: { set: typeof setTimeout; clear: typeof clearTimeout } = {
    set: ((callback: () => void, ms: number) => setTimeout(callback, ms)) as typeof setTimeout,
    clear: ((id?: number) => clearTimeout(id)) as typeof clearTimeout,
  },
): TrailingSignal {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let active = false;
  return {
    fire() {
      if (timer !== null) {
        schedule.clear(timer);
      }
      if (!active) {
        active = true;
        onChange(true);
      }
      timer = schedule.set(() => {
        timer = null;
        active = false;
        onChange(false);
      }, durationMs);
    },
    clear() {
      if (timer !== null) {
        schedule.clear(timer);
        timer = null;
      }
      if (active) {
        active = false;
        onChange(false);
      }
    },
  };
}

// Whether the strip currently has visible content — maintained by the sync
// functions above. This, not `appState.viewMode`, decides where the update
// signal shows. Deriving this from rendered content also covers no-facts
// payloads and avoids coupling signal presentation to persisted view state.
let stripVisible = false;
let signalActive = false;

function refreshSignalPresentation(): void {
  const strip = stripElement();
  if (strip) {
    strip.classList.toggle("is-updated", signalActive && stripVisible);
  }
  const chip = updatedChipElement();
  if (chip) {
    // The chip covers no-facts / strip-less states; when the strip is on
    // screen its pulse is the signal instead.
    chip.hidden = !(signalActive && !stripVisible);
  }
}

const updateSignal = createTrailingSignal(UPDATE_SIGNAL_MS, active => {
  signalActive = active;
  refreshSignalPresentation();
});

// Called from the SSE file-event path after the active document reloaded in
// place. The class lands on the strip container (not its innerHTML), so the
// re-render that accompanies the reload doesn't wipe an in-flight signal.
export function signalActiveDocumentUpdated(): void {
  updateSignal.fire();
}

export function clearUpdateSignal(): void {
  updateSignal.clear();
}
