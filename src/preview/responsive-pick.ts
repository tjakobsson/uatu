// A responsive image's pick: which source a <picture>'s browser selects
// from, what it picks, and when the page knows it has picked. The browser
// names its pick only as `currentSrc`, which no event announces (on a slow
// connection long before the load), and can go on naming an earlier
// selection's pick while a new one loads; this module decides what counts
// as the pick of the selection the picture has now. Preview-local: the
// Preview's media zoom (media-zoom.ts) opens and follows the viewer by it.

import { srcsetCandidates, type SrcsetCandidate } from "./srcset";
import { previewImageSource, showsPreviewPlaceholder } from "./svg-images";

export function pictureOf(image: HTMLImageElement): HTMLElement | null {
  const parent = image.parentElement;
  return parent?.tagName === "PICTURE" ? parent : null;
}

// A picture's <source> elements the browser considers for its <img>: those
// before it, in order (a <source> after the <img> is ignored).
export function sourcesBefore(image: HTMLImageElement): Element[] {
  const sources: Element[] = [];
  for (let node = image.parentElement?.firstElementChild ?? null; node && node !== image; node = node.nextElementSibling) {
    if (node.tagName === "SOURCE") sources.push(node);
  }
  return sources;
}

// A source as the browser resolves it against `base`: its absolute URL, or
// null for none (empty, or no URL at all). The one resolver for whether a
// source is usable and for what it names.
export function resolvedUrl(source: string, base: string): string | null {
  const trimmed = source.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed, base).href;
  } catch {
    return null;
  }
}

// The first usable candidate URL a <picture>'s <source> elements offer, in
// order: what the image shows until the browser reports its pick, when its
// fallback has no source of its own. As the browser picks, a <source> whose
// `media` does not match is passed over, and candidates are read as the
// browser reads them (srcsetCandidateUrls).
export function pictureCandidate(image: HTMLImageElement): string | null {
  return matchingSources(image)[0]?.candidates[0]?.url ?? null;
}

// The <source> a <picture>'s browser selects from now, as pictureCandidate
// reads it; null for none (the fallback).
function matchedSource(image: HTMLImageElement): Element | null {
  return matchingSources(image)[0]?.source ?? null;
}

// A <picture>'s <source> elements the browser may select from now, in
// order, each with its usable candidates: those whose `media` matches and
// whose `srcset` offers at least one candidate, as the browser's "update the
// source set" passes over the others. Where the search stops is each
// caller's own (matchedSource: the first; possibleSelections: the first with
// no `type`).
function matchingSources(image: HTMLImageElement): { source: Element; candidates: SrcsetCandidate[] }[] {
  if (!pictureOf(image)) return [];
  const matching: { source: Element; candidates: SrcsetCandidate[] }[] = [];
  for (const source of sourcesBefore(image)) {
    if (!source.hasAttribute("srcset") || !mediaMatches(source.getAttribute("media"))) continue;
    const candidates = srcsetCandidates(source.getAttribute("srcset") ?? "").filter(candidate => resolvedUrl(candidate.url, image.baseURI) !== null);
    if (candidates.length > 0) matching.push({ source, candidates });
  }
  return matching;
}

// Whether a <source>'s `media` condition holds now: no condition always
// does, and without matchMedia (no layout) every condition is taken to.
function mediaMatches(media: string | null): boolean {
  const query = media?.trim();
  if (!query) return true;
  const match = typeof window.matchMedia === "function" ? window.matchMedia(query) : null;
  return match ? match.matches : true;
}

// The selections the browser may make now, each as the candidates it picks
// from. It takes the first <source> whose `media` matches and whose `type` it
// supports; which types it supports the page cannot tell, so every matching
// <source> up to the first with no `type` (supported whatever the browser)
// may be the one, and the <img>'s own `srcset` candidates and its source
// (`1x`, the one it holds, a placeholder included, and its real one) only
// when no such <source> stops the search before it.
function possibleSelections(image: HTMLImageElement): { selections: SrcsetCandidate[][]; fallback: boolean } {
  const selections: SrcsetCandidate[][] = [];
  for (const { source, candidates } of matchingSources(image)) {
    selections.push(candidates);
    if (!source.hasAttribute("type")) return { selections, fallback: false };
  }
  const own = [image.getAttribute("src") ?? "", previewImageSource(image)].map(url => ({ url, density: 1, width: null }));
  selections.push([...srcsetCandidates(image.getAttribute("srcset") ?? ""), ...own]);
  return { selections, fallback: true };
}

// What a responsive image's pick is made from, as far as the page can tell
// without the browser naming it: the <source> it selects from (that very
// element, matchedSource) with all of its selection inputs, the <img>'s
// own, and what turns widths and densities into a pick: the viewport's
// width (which `sizes` is read against) and the device pixel ratio.
// Anything that makes them differ is another selection, and a pick settled
// for one selection says nothing about the next.
type PickSelection = { source: Element | null; inputs: string };
function pickSelection(image: HTMLImageElement): PickSelection {
  const source = matchedSource(image);
  const read = (element: Element | null, names: string[]) => names.map(name => element?.getAttribute(name) ?? null);
  return {
    source,
    inputs: JSON.stringify([
      read(source, ["srcset", "sizes", "type", "media"]),
      read(image, ["srcset", "sizes"]),
      previewImageSource(image),
      image.ownerDocument.defaultView?.innerWidth ?? null,
      image.ownerDocument.defaultView?.devicePixelRatio ?? null,
    ]),
  };
}

function samePickSelection(a: PickSelection, b: PickSelection): boolean {
  return a.source === b.source && a.inputs === b.inputs;
}

// The selection whose pick the page has seen end in a load or an error, with
// the `currentSrc` the browser named then (see notePickSettled). It is that
// selection's only: once the browser selects again (a <source> changed,
// another one matching), the new pick is still to come, and that
// `currentSrc`, still reported, is no pick of the new selection unless the
// new selection could pick nothing else (see namedPick).
const settledPicks = new WeakMap<HTMLImageElement, { selection: PickSelection; src: string }>();

// A load or an error of the image: its current selection's pick has settled.
// Kept whether or not the surface presents the image: it is that image's own
// fact, and an error does not fire again when it is presented again.
export function notePickSettled(image: HTMLImageElement): void {
  settledPicks.set(image, { selection: pickSelection(image), src: image.currentSrc });
}

function settledForCurrentSelection(image: HTMLImageElement): boolean {
  const settled = settledPicks.get(image);
  return settled !== undefined && samePickSelection(settled.selection, pickSelection(image));
}

// The pick the browser names for a responsive image's current selection:
// `currentSrc` only when it is one of the URLs that selection may pick from,
// or the visibility loader's placeholder where that selection may be the
// fallback, which the loader holds there (its own swap of the fallback's
// source, not another selection). After the picture selects again (a
// resize), the browser can still report the previous pick while the new one
// loads: that names nothing yet, even where the new selection offers the
// same URL (`small.png 1x` in both, a 2x display picking the new 2x
// candidate), unless that URL is the only one the new selection could pick
// at the display's density (two <source>s picking one URL alike: no load
// follows, the pick is already shown). Empty for none; any other image's
// `currentSrc` as is.
export function namedPick(image: HTMLImageElement): string {
  const current = image.currentSrc;
  if (!current || !pictureOf(image)) return current;
  const settled = settledPicks.get(image);
  if (settled && settled.src === current && !samePickSelection(settled.selection, pickSelection(image))) {
    return onlyPickAtDensity(image) === current ? current : "";
  }
  const { selections, fallback } = possibleSelections(image);
  const urls = new Set(selections.flat().map(candidate => resolvedUrl(candidate.url, image.baseURI)));
  return urls.has(current) || (fallback && showsPreviewPlaceholder(image)) ? current : "";
}

// The one URL the image's current selection could pick at the display's
// density, resolved, where the page can tell: every selection it may make
// (possibleSelections) picks it. Null where any of them could pick another,
// or picks by width (which only `sizes` and the layout turn into a density).
function onlyPickAtDensity(image: HTMLImageElement): string | null {
  const ratio = image.ownerDocument.defaultView?.devicePixelRatio || 1;
  const picks = possibleSelections(image).selections.map(candidates => pickAtDensity(candidates, ratio, image.baseURI));
  const first = picks[0] ?? null;
  return first !== null && picks.every(pick => pick === first) ? first : null;
}

// The candidate a selection picks at `ratio` device pixels per CSS pixel:
// the least dense one at least that dense, else the densest; null where
// some candidate is described by width. One URL offered alone is picked
// whatever its descriptor.
function pickAtDensity(candidates: SrcsetCandidate[], ratio: number, base: string): string | null {
  const resolved = candidates
    .map(candidate => ({ ...candidate, url: resolvedUrl(candidate.url, base) }))
    .filter((candidate): candidate is SrcsetCandidate => candidate.url !== null);
  if (resolved.length === 0) return null;
  if (resolved.every(candidate => candidate.url === resolved[0]!.url)) return resolved[0]!.url;
  if (resolved.some(candidate => candidate.density === null)) return null;
  const byDensity = [...resolved].sort((a, b) => a.density! - b.density!);
  return (byDensity.find(candidate => candidate.density! >= ratio) ?? byDensity[byDensity.length - 1]!).url;
}

// Wait for the browser to pick a responsive image's source: `picked` runs
// once, as soon as the pick is named (namedPick), which no event announces
// (on a slow connection long before the load), so it is looked for each
// animation frame while the wait lasts; or on the load or error that ends
// the wait in any case. A pick already settled before the wait began (named,
// or a load or an error the page has seen for the selection it still has)
// has nothing left to wait for: `picked` runs at once, and never polls past
// it. `complete` alone says nothing: an <img> with no source of its own reads
// complete in Firefox while its <picture> is still picking. Aborting
// `signal` ends the wait, and so does `wanted` once it says no (the caller's
// bound: the viewer opened or closed, the activation gone), so a pick that
// never resolves is not looked for forever; `picked` then never runs.
// A new selection the browser answers with the image it already shows
// loads nothing and names nothing new: nothing would end the wait. So once
// PICK_SETTLE_MS has passed with an image shown (`currentSrc`) and no new
// pick named, the image shown is taken as the pick (notePickSettled):
// showing the image the browser displays beats never opening.
export function awaitPick(image: HTMLImageElement, signal: AbortSignal, wanted: () => boolean, picked: () => void): void {
  if (signal.aborted) return;
  if (namedPick(image) || settledForCurrentSelection(image)) {
    picked();
    return;
  }
  const waiting = new AbortController();
  signal.addEventListener("abort", () => waiting.abort(), { once: true });
  const once = () => {
    if (waiting.signal.aborted) return;
    waiting.abort();
    picked();
  };
  image.addEventListener("load", once, { signal: waiting.signal });
  image.addEventListener("error", once, { signal: waiting.signal });
  const settle = setTimeout(() => {
    if (waiting.signal.aborted || !wanted() || !image.currentSrc) return;
    notePickSettled(image);
    if (namedPick(image)) once();
  }, PICK_SETTLE_MS);
  waiting.signal.addEventListener("abort", () => clearTimeout(settle), { once: true });
  const checkForPickedSource = () => {
    if (waiting.signal.aborted) return;
    if (!wanted()) waiting.abort();
    else if (namedPick(image)) once();
    else requestAnimationFrame(checkForPickedSource);
  };
  requestAnimationFrame(checkForPickedSource);
}

// How long a wait for a new pick goes with nothing named before the image
// shown is taken as the pick (see awaitPick). A browser that picks another
// URL starts loading it at once, and names it as `currentSrc` when that
// request completes (it keeps the old image shown meanwhile, so nothing
// flickers): on a local Uatu session that is well under this. Half a second
// is long enough not to take a slow new pick's predecessor, short enough
// that an activation the browser will never answer still opens promptly.
const PICK_SETTLE_MS = 500;

// The image's own source, or, in a <picture>, any candidate its <source>
// elements offer (the browser can show one even with no fallback source).
export function hasUsableSource(image: HTMLImageElement): boolean {
  return resolvedUrl(previewImageSource(image), image.baseURI) !== null || pictureCandidate(image) !== null;
}

