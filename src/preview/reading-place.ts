// The reader's place, kept from one view of a document to the next: the source
// line at the top of what they read. Rendered, Source, Diff and each pane of
// Both show the same line at different heights, so the line is what is carried.
//
// Only a change of view moves the place. A reload of the view on screen leaves
// a scroller where it is; Both's panes are new elements, so theirs is put back.

import type { DocumentMeta } from "../shared/types";
import { previewScrollRoot } from "../shell/preview-scroll-root";
import { readingLine, readingPlaced } from "../shell/reading-anchor";
import { findDocumentById } from "../shell/storage";
import { leadingPane } from "./link-scroll";
import { documentDiffCache, documentSource } from "./mount";
import { carryShare, lastAt, renderedBlocks, sourceStops, type SourceStop } from "./source-stops";

type Shown = "rendered" | "source" | "diff" | "both";
/** A source line from 1, with how far into it; null for the top of the document. */
type Line = number | null;
/** Rendered text names its lines only once the source is at hand. */
type Place = (lines: readonly string[]) => Line;

export type LeftView = {
  documentId: string;
  view: Shown;
  layout: string;
  source: Place;
  rendered: Place;
  /** Which of the two the reader was reading. */
  leading: "source" | "rendered";
  /** Both's own offsets, for a reload that changes nothing else. */
  tops: { source: number; rendered: number } | null;
  /** The source, where the view that was left shows it. */
  lines: readonly string[] | null;
};

const preview = document.querySelector<HTMLElement>("#preview")!;
const pane = (side: "source" | "rendered") => preview.querySelector<HTMLElement>(`:scope > .preview-pane-${side}`);

let shown: { documentId: string; body: Node | null } | null = null;
// Where the last change of view put the reader. While a scroller is still
// there, the line it was put at is the place, not the nearest one it could
// show: a short view cannot scroll as far as a long one.
let put: { scroller: HTMLElement; top: number; line: Line }[] = [];

function shownView(): Shown {
  if (preview.classList.contains("is-split")) return "both";
  if (preview.querySelector(":scope > .uatu-diff-host")) return "diff";
  return preview.querySelector(":scope > pre.uatu-source-pre") ? "source" : "rendered";
}

const onScreen = (element: Element): boolean => element.getClientRects().length > 0;
const topOf = (element: Element): number => element.getBoundingClientRect().top;
const textLines = (content: Element): string[] => (content.querySelector(".uatu-source-pre > code")?.textContent ?? "").replace(/\n$/, "").split("\n");

function sourceStopsOf(content: Element): SourceStop[] {
  return [...content.querySelectorAll<HTMLElement>(".uatu-cl")].map((element, index) => ({ line: index + 1, element }));
}

function diffStopsOf(content: Element): SourceStop[] {
  const root = content.querySelector("diffs-container")?.shadowRoot;
  return [...root?.querySelectorAll<HTMLElement>("[data-code]:not([data-deletions]) [data-line]:not([data-line-type=change-deletion])") ?? []]
    .map(element => ({ line: Number(element.dataset.line), element }));
}

/** The line at height `at`, between the stops around it. */
function lineAt(at: number, stops: SourceStop[], top: (element: Element) => number, [start, end]: [number, number], count: number): number {
  const index = lastAt(stops.length, at, stop => top(stops[stop]!.element));
  const [before, after] = [stops[index], stops[index + 1]];
  return carryShare(at, [before ? top(before.element) : start, after ? top(after.element) : end], [before?.line ?? 1, after?.line ?? count + 1]);
}

/** The height `line` is at, the same way round. */
function heightAt(line: number, stops: SourceStop[], [start, end]: [number, number], count: number): number {
  const index = lastAt(stops.length, line, stop => stops[stop]!.line);
  const [before, after] = [stops[index], stops[index + 1]];
  return carryShare(line, [before?.line ?? 1, after?.line ?? Math.max(count, before?.line ?? 1) + 1], [before ? topOf(before.element) : start, after ? topOf(after.element) : end]);
}

/** Where the content starts and ends: a pane of Both scrolls its own. */
function span(content: HTMLElement): [number, number] {
  const { top, bottom } = content.getBoundingClientRect();
  if (!content.classList.contains("preview-pane")) return [top, bottom];
  return [top - content.scrollTop, top - content.scrollTop + content.scrollHeight];
}

function placeIn(scroller: HTMLElement, measure: (at: number) => Place): Place {
  const kept = put.find(entry => entry.scroller === scroller);
  if (kept && Math.abs(kept.top - scroller.scrollTop) < 2) return () => kept.line;
  return scroller.scrollTop <= 0 ? () => null : measure(readingLine(scroller));
}

function numberedPlace(scroller: HTMLElement, content: HTMLElement, stops: SourceStop[]): Place {
  return placeIn(scroller, at => {
    const line = lineAt(at, stops, topOf, span(content), stops.at(-1)?.line ?? 1);
    return () => line;
  });
}

function renderedPlace(scroller: HTMLElement, content: HTMLElement, kind: DocumentMeta["kind"]): Place {
  return placeIn(scroller, at => {
    // Measured while it is laid out, matched with its source once that is here.
    const blocks = renderedBlocks(content);
    const tops = new Map<Element, number>(blocks.map(({ element }) => [element, topOf(element)]));
    const bounds = span(content);
    return lines => lineAt(at, sourceStops(kind, lines, blocks), element => tops.get(element)!, bounds, lines.length);
  });
}

/** Another render of `documentId`, as `next`, is about to replace the one on screen: note what the reader is at. */
export function leaveView(documentId: string, next: Shown, nextLayout = ""): LeftView | null {
  const kind = findDocumentById(documentId)?.kind;
  if (!kind || shown?.documentId !== documentId || !shown.body || shown.body.parentNode !== preview) return null;
  // A hidden Preview has no place to measure.
  if (!onScreen(preview)) return null;
  const view = shownView();
  if (view === next && view !== "both") return null;
  if (view === "both" && next === "both" && splitLayout() === nextLayout) {
    const [source, rendered] = [pane("source"), pane("rendered")];
    if (!source || !rendered) return null;
    const tops = { source: source.scrollTop, rendered: rendered.scrollTop };
    const leading = leadingPane() === source ? "source" : "rendered";
    return { documentId, view, layout: nextLayout, source: () => null, rendered: () => null, leading, tops, lines: null };
  }
  return measure(documentId, kind, view);
}

/** The reader's place in the document on screen, or null where there is none to measure. */
export function readerPlace(): LeftView | null {
  const kind = shown ? findDocumentById(shown.documentId)?.kind : null;
  if (!shown || !kind || !shown.body || shown.body.parentNode !== preview || !onScreen(preview)) return null;
  return measure(shown.documentId, kind, shownView());
}

const splitLayout = (): string => preview.classList.contains("is-split-v") ? "split-v" : "split-h";

function measure(documentId: string, kind: DocumentMeta["kind"], view: Shown): LeftView | null {
  const left = { documentId, view, layout: "", tops: null, lines: null };
  const [sourcePane, renderedPane] = [pane("source"), pane("rendered")];
  if (view === "both") {
    if (!sourcePane || !renderedPane) return null;
    const tops = { source: sourcePane.scrollTop, rendered: renderedPane.scrollTop };
    // Where there is room for one pane only, the other is hidden and has no
    // place of its own.
    const source = onScreen(sourcePane) ? numberedPlace(sourcePane, sourcePane, sourceStopsOf(sourcePane)) : null;
    const rendered = onScreen(renderedPane) ? renderedPlace(renderedPane, renderedPane, kind) : source;
    if (!rendered) return null;
    return {
      ...left,
      layout: splitLayout(),
      source: source ?? rendered,
      rendered,
      leading: leadingPane() === sourcePane ? "source" : "rendered",
      tops,
      lines: textLines(sourcePane),
    };
  }
  const scroller = previewScrollRoot();
  const place = view === "rendered" ? renderedPlace(scroller, preview, kind)
    : numberedPlace(scroller, preview, view === "source" ? sourceStopsOf(preview) : diffStopsOf(preview));
  return { ...left, source: place, rendered: place, leading: view === "rendered" ? "rendered" : "source", lines: view === "source" ? textLines(preview) : null };
}

/** The new render is on screen, header and all: put the reader back where they were. */
export function arriveInView(documentId: string, left: LeftView | null): void {
  shown = { documentId, body: preview.firstChild };
  put = [];
  const kind = findDocumentById(documentId)?.kind;
  if (!kind) return;
  const view = shownView();
  if (!left) {
    openHere(documentId, view, kind);
    return;
  }
  if (view === left.view) {
    // The single views' scroller is the pane itself, which has not moved.
    if (view !== "both" || !left.tops) return;
    if (preview.classList.contains(`is-${left.layout}`)) {
      pane("source")!.scrollTop = left.tops.source;
      pane("rendered")!.scrollTop = left.tops.rendered;
      readingPlaced();
      return;
    }
  }
  withLines(documentId, view, left.lines, lines => putReader(left, view, kind, lines));
}

// Where the page's first document is to open, until one is on screen.
let opening: { documentId: string; find: (lines: readonly string[]) => Line } | null = null;

/** The first render to arrive, if it is of `documentId`, opens at the line `find` names in its source. Null is its top. */
export function openAt(documentId: string, find: (lines: readonly string[]) => Line): void {
  opening = { documentId, find };
}

function openHere(documentId: string, view: Shown, kind: DocumentMeta["kind"]): void {
  const wanted = opening;
  opening = null;
  if (wanted?.documentId !== documentId) return;
  withLines(documentId, view, null, lines => {
    const line = wanted.find(lines);
    const place = (): Line => line;
    if (line !== null) putReader({ documentId, view, layout: "", source: place, rendered: place, leading: "rendered", tops: null, lines }, view, kind, lines);
  });
}

/** Hands `then` the document's source: at once where the page has it, else when the server answers and the reader has not moved. */
function withLines(documentId: string, view: Shown, known: readonly string[] | null, then: (lines: readonly string[]) => void): void {
  const diff = documentDiffCache.get(documentId);
  const lines = known
    ?? (view === "source" || view === "both" ? textLines(preview) : null)
    ?? (diff?.kind === "text" && diff.newContents !== undefined ? diff.newContents.split("\n") : null);
  if (lines) {
    then(lines);
    return;
  }
  const scroller = previewScrollRoot();
  const { scrollTop } = scroller;
  const body = shown?.body;
  void documentSource(documentId).then(source => {
    if (source !== null && shown?.body === body && scroller.scrollTop === scrollTop) then(source.split("\n"));
  });
}

/** Another pane of Both takes the room of the one on screen: it opens where that one was. */
export function keepPlaceBetweenPanes(change: () => void): void {
  const left = shown ? leaveView(shown.documentId, "both") : null;
  const kind = shown ? findDocumentById(shown.documentId)?.kind : null;
  change();
  if (left?.lines && kind) putReader(left, "both", kind, left.lines);
}

function putReader(left: LeftView, view: Shown, kind: DocumentMeta["kind"], lines: readonly string[]): void {
  const go = (scroller: HTMLElement, content: HTMLElement, stops: SourceStop[], line: Line): void => {
    // Twice: a stacked header in touch mode is shorter once scrolled.
    for (let pass = 0; pass < 2; pass += 1) {
      if (line === null) scroller.scrollTop = 0;
      else scroller.scrollTop += heightAt(line, stops, span(content), lines.length) - readingLine(scroller);
    }
    put.push({ scroller, top: scroller.scrollTop, line });
  };
  if (view === "both") {
    const [source, rendered] = [pane("source")!, pane("rendered")!];
    if (onScreen(source)) go(source, source, sourceStopsOf(source), left.source(lines));
    if (onScreen(rendered)) go(rendered, rendered, sourceStops(kind, lines, renderedBlocks(rendered)), left.rendered(lines));
    readingPlaced();
    return;
  }
  // From Both, a pane's own place where it is the view chosen; for Diff, the
  // pane read last.
  const line = view === "rendered" || (view === "diff" && left.leading === "rendered") ? left.rendered(lines) : left.source(lines);
  go(previewScrollRoot(), preview, view === "rendered" ? sourceStops(kind, lines, renderedBlocks(preview)) : view === "source" ? sourceStopsOf(preview) : diffStopsOf(preview), line);
  readingPlaced();
}
