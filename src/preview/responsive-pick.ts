// A responsive image's pick: which source a <picture>'s browser selects
// from, what it picks, and when the page knows it has picked. The browser
// names its pick only as `currentSrc`, which no event announces (on a slow
// connection long before the load), and can go on naming an earlier
// selection's pick while a new one loads; this module decides what counts
// as the pick of the selection the picture has now. Preview-local: the
// Preview's media zoom (media-zoom.ts) opens and follows the viewer by it.

import { srcsetCandidates, type SrcsetCandidate } from "../shared/srcset";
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
// source is usable and for what it names. Its edges are stripped as the URL
// parser strips them, C0 controls and ASCII spaces only: other whitespace,
// such as a no-break space, is part of the URL.
export function resolvedUrl(source: string, base: string): string | null {
  const trimmed = source.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "");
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
// browser reads them (srcsetCandidates), resolved.
export function pictureCandidate(image: HTMLImageElement): string | null {
  return matchingSources(image)[0]?.candidates[0]?.url ?? null;
}

// The <source> a <picture>'s browser selects from now, as pictureCandidate
// reads it; null for none (the fallback).
function matchedSource(image: HTMLImageElement): Element | null {
  return matchingSources(image)[0]?.source ?? null;
}

// Candidates with their URLs resolved against the image's base, each carried
// with the descriptor it was offered with.
function resolvedCandidates(candidates: SrcsetCandidate[], base: string): SrcsetCandidate[] {
  return candidates
    .map(candidate => ({ ...candidate, url: resolvedUrl(candidate.url, base) }))
    .filter((candidate): candidate is SrcsetCandidate => candidate.url !== null);
}

// A <source> the browser may select from, with its usable candidates and
// whether the browser takes its `type`: true, or null where it has not
// answered yet (typeSupport); one it rejects is never a MatchingSource.
type MatchingSource = { source: Element; candidates: SrcsetCandidate[]; typeSupported: true | null };

// A <picture>'s <source> elements the browser may select from now, in
// order, each with its usable candidates, resolved: those whose `media`
// matches, whose `srcset` offers at least one candidate, and whose `type`
// the browser does not reject (typeSupport), as the browser's "update the
// source set" passes over the others. Where the search stops is each
// caller's own (matchedSource: the first; possibleSelections: the first the
// browser surely takes).
function matchingSources(image: HTMLImageElement): MatchingSource[] {
  if (!pictureOf(image)) return [];
  const matching: MatchingSource[] = [];
  for (const source of sourcesBefore(image)) {
    if (!source.hasAttribute("srcset") || !mediaMatches(source.getAttribute("media"))) continue;
    const type = source.getAttribute("type");
    const supported = type === null || !type.trim() ? true : typeSupport(image.ownerDocument, type.trim());
    if (supported === false) continue;
    const candidates = resolvedCandidates(srcsetCandidates(source.getAttribute("srcset") ?? ""), image.baseURI);
    if (candidates.length > 0) matching.push({ source, candidates, typeSupported: supported });
  }
  return matching;
}

// Whether the browser supports an image `type`, as its own selection does:
// asked once per type and document, of a detached <picture> whose <source>
// of that type offers one URL and whose <img> another; the URL the image
// then names (`currentSrc`, by the time its load or error fires) says which
// it took. Null until it has answered (or where it cannot: no such browser),
// which callers treat as the type the browser might take.
const typeAnswers = new WeakMap<Document, Map<string, boolean | null>>();
function typeSupport(document: Document, type: string): boolean | null {
  let answers = typeAnswers.get(document);
  if (!answers) typeAnswers.set(document, (answers = new Map()));
  if (answers.has(type)) return answers.get(type)!;
  answers.set(type, null);
  const picture = document.createElement("picture");
  const source = document.createElement("source");
  const probe = document.createElement("img");
  const offered = "data:,uatu-type-probe-source";
  source.setAttribute("type", type);
  source.setAttribute("srcset", offered);
  probe.setAttribute("src", "data:,uatu-type-probe-fallback");
  const answer = () => {
    const named = probe.currentSrc;
    if (named) answers.set(type, named === offered);
  };
  probe.addEventListener("load", answer, { once: true });
  probe.addEventListener("error", answer, { once: true });
  picture.append(source, probe);
  return null;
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
// from, resolved. It takes the first <source> whose `media` matches and
// whose `type` it supports (matchingSources passes over a type it rejects);
// a type it has not answered for yet may be taken or not, so every matching
// <source> up to the first it surely takes (no `type`, or one it supports)
// may be the one, and the <img>'s own `srcset` candidates only when no such
// <source> stops the search before it. Its source (the one it holds, a
// placeholder included, and its real one) joins them as a `1x` candidate
// only as the HTML rules add it: when that `srcset` describes no widths and
// offers no `1x` of its own.
function possibleSelections(image: HTMLImageElement): { selections: SrcsetCandidate[][]; mayUseImgCandidates: boolean } {
  const selections: SrcsetCandidate[][] = [];
  for (const { candidates, typeSupported } of matchingSources(image)) {
    selections.push(candidates);
    if (typeSupported === true) return { selections, mayUseImgCandidates: false };
  }
  const offered = srcsetCandidates(image.getAttribute("srcset") ?? "");
  const srcJoins = !offered.some(candidate => candidate.width !== null || candidate.density === 1);
  const own = srcJoins ? [image.getAttribute("src") ?? "", previewImageSource(image)].map(url => ({ url, density: 1, width: null, descriptor: null })) : [];
  selections.push(resolvedCandidates([...offered, ...own], image.baseURI));
  return { selections, mayUseImgCandidates: true };
}

// What a responsive image's pick is made from, as far as the page can tell
// without the browser naming it: the <source> it selects from (that very
// element, matchedSource) with all of its selection inputs, the <img>'s
// own, and what turns widths and densities into a pick: the viewport's
// width and height (which `sizes` and `media` can read) and the device pixel
// ratio.
// Anything that makes them differ is another selection, and a pick settled
// for one selection says nothing about the next.
export type PickSelection = { source: Element | null; inputs: string };
export function pickSelection(image: HTMLImageElement): PickSelection {
  const source = matchedSource(image);
  const read = (element: Element | null, names: string[]) => names.map(name => element?.getAttribute(name) ?? null);
  return {
    source,
    inputs: JSON.stringify([
      read(source, ["srcset", "sizes", "type", "media"]),
      read(image, ["srcset", "sizes"]),
      previewImageSource(image),
      image.ownerDocument.defaultView?.innerWidth ?? null,
      image.ownerDocument.defaultView?.innerHeight ?? null,
      image.ownerDocument.defaultView?.devicePixelRatio ?? null,
    ]),
  };
}

export function samePickSelection(a: PickSelection, b: PickSelection): boolean {
  return a.source === b.source && a.inputs === b.inputs;
}

// The selection whose pick the page has seen end in a load or an error, with
// the `currentSrc` the browser named then, admitted for the surface that
// owns the image (see admitPickOutcome). It is that selection's only: once
// the browser selects again (a <source> changed, another one matching), the
// new pick is still to come, and that `currentSrc`, still reported, is no
// pick of the new selection unless the new selection could pick nothing
// else (see namedPick).
type PickOutcome = { selection: PickSelection; src: string };
const settledPicks = new WeakMap<HTMLImageElement, PickOutcome>();

// What the element itself has seen: its last load or error that belongs to
// the selection current when it came, recorded presented or not (an error
// does not fire again when its body is presented again). Only the
// surface's ownership check admits it to the settled picks a wait reads.
const observedOutcomes = new WeakMap<HTMLImageElement, PickOutcome>();

// A load or an error of the image, as it happens. It belongs to the current
// selection only where that selection may pick the URL it names
// (outcomeBelongs); one for a URL the selection does not offer (a request
// of an earlier selection finishing late) is stale: it is not recorded, so
// it never settles or names a pick. Returns whether it belongs, for the
// surface's own handling of the outcome.
export function observePickOutcome(image: HTMLImageElement): boolean {
  if (!outcomeBelongs(image)) return false;
  observedOutcomes.set(image, { selection: pickSelection(image), src: image.currentSrc });
  return true;
}

// Whether the image's load or error now is its current source's: an outcome
// naming nothing (the current pick failing); in a <picture>, one naming a
// URL the current selection may pick; any other image's, one naming its
// current source (its current revision, after a refresh in place), or the
// visibility loader's placeholder, which the loader itself put there. A
// late outcome for an earlier revision or selection belongs to none. The one
// admission test: the record (observePickOutcome), a wait's end (awaitPick)
// and the surface's own handling of a load (the preview's, and inline
// zoom's through `loadBelongs`) all read it.
export function outcomeBelongs(image: HTMLImageElement): boolean {
  const shown = image.currentSrc;
  if (!shown) return true;
  if (pictureOf(image)) return selectionMayPick(image, shown);
  return showsPreviewPlaceholder(image) || resolvedUrl(shown, image.baseURI) === resolvedUrl(previewImageSource(image), image.baseURI);
}

// The surface owns the image now (presents it): what it observed counts as
// its selection's settled pick.
export function admitPickOutcome(image: HTMLImageElement): void {
  const observed = observedOutcomes.get(image);
  if (observed) settledPicks.set(image, observed);
}

function notePickSettled(image: HTMLImageElement): void {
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
// candidate). That holds for a pick named before it loaded as much as for
// one that loaded or failed: reading a pick records it, the first time it
// is read, with the selection it was named under (namedPicks), so it stays
// that selection's. Which candidate a browser takes at a density is its own
// choice (Blink's geometric mean, a cached copy preferred), so it is never
// predicted: a selection the browser answers with the image already shown
// (two <source>s picking one URL alike, no load following) is taken by the
// settle bound alone (see awaitPick), whose record for the current
// selection then names it. Empty for none; any other image's `currentSrc`
// as is.
export function namedPick(image: HTMLImageElement): string {
  const current = image.currentSrc;
  if (!current || !pictureOf(image)) return current;
  if (!selectionMayPick(image, current)) return "";
  const selection = pickSelection(image);
  const earlier = [settledPicks.get(image), namedPicks.get(image)].filter(pick => pick?.src === current) as PickOutcome[];
  if (earlier.some(pick => samePickSelection(pick.selection, selection))) return current;
  if (earlier.length > 0) return "";
  namedPicks.set(image, { selection, src: current });
  return current;
}

// The pick last named for a responsive image, with the selection current
// when namedPick first read it: named, not yet loaded or failed.
const namedPicks = new WeakMap<HTMLImageElement, PickOutcome>();

// Whether `url` is one the image's current selection may pick: one of its
// candidates, or the visibility loader's placeholder where it may be the
// fallback.
function selectionMayPick(image: HTMLImageElement, url: string): boolean {
  const { selections, mayUseImgCandidates } = possibleSelections(image);
  return selections.some(candidates => candidates.some(candidate => candidate.url === url)) || (mayUseImgCandidates && showsPreviewPlaceholder(image));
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
// PICK_SETTLE_MS has passed since the selection last changed (each change
// starts it again, looked for each frame) with an image shown (`currentSrc`) that the
// current selection may pick, and no new pick named, the image shown is
// taken as the pick (notePickSettled): showing the image the browser
// displays beats never opening. An image the current selection cannot pick
// (an old URL it no longer offers) is no pick: it is not recorded, and the
// wait goes on for the load or error, a pick named, or `wanted` saying no.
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
  // A load or an error ends the wait only where it settles the current
  // selection: one for a URL that selection no longer offers (a stale
  // request finishing late) leaves it waiting. An error that names nothing
  // is the current pick failing.
  const outcome = () => {
    if (outcomeBelongs(image)) once();
  };
  image.addEventListener("load", outcome, { signal: waiting.signal });
  image.addEventListener("error", outcome, { signal: waiting.signal });
  // The settle bound, started again by every selection change while the
  // wait lasts: a selection the browser answers with the image it shows gets
  // its own half second, whatever the ones before it came to.
  // Each bound is armed for the selection current then (`selection`): one
  // that passes for a selection no longer current starts again for the one
  // that is, rather than settling, whether or not a frame has seen the
  // change yet.
  let settle: ReturnType<typeof setTimeout> | undefined;
  let selection = pickSelection(image);
  const startSettle = () => {
    clearTimeout(settle);
    selection = pickSelection(image);
    settle = setTimeout(() => {
      if (waiting.signal.aborted || !wanted()) return;
      if (!samePickSelection(pickSelection(image), selection)) {
        startSettle();
        return;
      }
      const shown = image.currentSrc;
      if (!shown || !selectionMayPick(image, shown)) return;
      notePickSettled(image);
      if (namedPick(image)) once();
    }, PICK_SETTLE_MS);
  };
  startSettle();
  waiting.signal.addEventListener("abort", () => clearTimeout(settle), { once: true });
  const checkForPickedSource = () => {
    if (waiting.signal.aborted) return;
    if (!wanted()) {
      waiting.abort();
      return;
    }
    if (namedPick(image)) {
      once();
      return;
    }
    if (!samePickSelection(pickSelection(image), selection)) startSettle();
    requestAnimationFrame(checkForPickedSource);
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
