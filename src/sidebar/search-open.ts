// Opening a search result: navigate to the document, then reveal the match.
//
// The awkward part of project search is that the corpus is *source* text while
// the reading surface is usually *rendered*. Roughly any match inside link
// syntax, heading markers, or a code fence exists in the file but not in the
// rendered DOM, so landing blindly would scroll to nothing.
//
// The rule: land in the view the reader is already in, and fall back to Source
// only when the match cannot be found there. Source is where the match always
// exists, because that is what was searched.

import { applyUserRowClick } from "../shell/follow";
import { showSourceOnce } from "../preview/view-mode";
import { appState } from "../shell/state";
import { clearExternalMatch, countOccurrences, keepMarked, revealDiagram, revealExternalMatch, type MarkAgain } from "../find/reveal";
import { documentSource } from "../preview/mount";
import { blockSpans } from "../preview/source-map";
import { refreshServerStateForContext } from "../shell/events";
import { setClientScope } from "../shell/watch-context";

export type SearchResultTarget = {
  documentId: string;
  // 1-based, as the search reports it.
  line: number;
  start: number;
  end: number;
  query: string;
};

export type OpenOptions = {
  // The literal text that matched. For a literal query that is the query
  // itself; under a regex it varies per hit, so the row carries its own slice.
  matchText: string;
  // Which occurrence of `matchText` within the document this row is, counted
  // from zero in source order. Without it every row for a repeated string
  // would reveal the first one.
  occurrence: number;
  // Total literal occurrences of `matchText` in the source document. Lets the
  // reveal verify that the view it lands in holds the same occurrences the
  // source does — the only condition under which a source ordinal picks out
  // the right one.
  sourceTotal?: number;
  // Whether the result came from a search that deliberately ignored the
  // session scope.
  fromAllRoots: boolean;
};

// A file id cannot distinguish two hits in the same file. Retire pending
// reveals as well as the visible mark when Search is cleared or hidden.
let activation = 0;

export function clearSearchReveal(): void {
  activation++;
  clearExternalMatch();
}

export async function openSearchResult(
  target: SearchResultTarget,
  options?: Partial<OpenOptions>,
): Promise<void> {
  clearSearchReveal();
  const owner = activation;
  const isCurrent = () => owner === activation && appState.selectedId === target.documentId
    && appState.previewMode.kind === "document";
  const matchText = options?.matchText ?? target.query;
  const occurrence = options?.occurrence ?? 0;

  // A widened search can return documents the session's scope excludes. The
  // client cannot find them in `appState.roots` and `/api/document` resolves
  // against the scoped roots too, so opening one would 404 into "Document
  // unavailable" — the escape hatch would surface results it cannot open.
  // Widening the session first is the honest reading of "search all roots":
  // the user already opted out of the scope to find this.
  if (options?.fromAllRoots && !isDocumentInScope(target.documentId)) {
    await widenSessionScope();
    if (owner !== activation) return;
  }

  // Rule A: this is a user navigation, so Follow turns off and history gets an
  // entry, exactly as a tree click would.
  // A load that did not land may leave an older render on screen, where this
  // hit's ordinal can point at a different occurrence. Reveal nothing then.
  const presented = await applyUserRowClick(target.documentId);

  if (!presented || !isCurrent() || matchText.length === 0) {
    return;
  }

  const reveal = (markAgain?: MarkAgain) => revealHere(target, matchText, occurrence, options?.sourceTotal, isCurrent, markAgain);
  const keepMarkedHere = () => keepMarked(markAgain => {
    if (isCurrent()) void reveal(markAgain);
  });
  const revealed = await reveal();
  if (!isCurrent() || revealed === null) return;
  if (revealed) {
    keepMarkedHere();
    return;
  }

  // Not visible here — Source is where the searched text lives, and where the
  // occurrence ordinal is exact.
  if (appState.viewMode !== "source") {
    // Observe before triggering: when the source payload is already cached,
    // `showSourceOnce` swaps the preview synchronously, and an observer
    // installed afterward would miss the mutation and sit out the full
    // fallback timeout.
    const mounted = nextMount();
    showSourceOnce();
    await mounted;
    if (isCurrent() && revealExternalMatch(matchText, occurrence)) keepMarkedHere();
  }
}

// Reveals the hit in the view on screen. False where that view does not show
// it, null where the activation was superseded. With `markAgain` it only
// marks one that was revealed before, and leaves the reader where they are.
async function revealHere(
  target: SearchResultTarget,
  matchText: string,
  occurrence: number,
  sourceTotal: number | undefined,
  isCurrent: () => boolean,
  markAgain?: MarkAgain,
): Promise<boolean | null> {
  // A diagram shows none of its source: a match in one is that diagram.
  const beside = await besideDiagrams(target, matchText);
  if (!isCurrent()) return null;
  const again = markAgain !== undefined;
  const reveal = (): boolean => {
    if (beside?.diagram) {
      // Source, where it is on screen as well, marks the text itself.
      const inSource = document.querySelector("#preview .preview-pane-source") !== null
        && revealExternalMatch(matchText, occurrence, sourceTotal, again);
      revealDiagram(beside.diagram, inSource, again);
      return true;
    }
    // Try where the reader already is. Forcing Rendered would override a
    // deliberate global preference on every single result click.
    //
    // `sourceTotal` makes the attempt honest: the ordinal is a *source* ordinal,
    // and rendering can drop occurrences (a match inside a link URL exists in
    // the file but not in the rendered DOM). If an earlier occurrence was the
    // dropped one, ordinal n would land on a *different* visible occurrence and
    // silently highlight the wrong place — so the reveal first checks that the
    // view holds exactly as many occurrences as the source, and refuses when it
    // does not. The refusal falls through to Source, where the ordinal is
    // exact because source is what was searched. An extra view flip when the
    // counts diverge is the price of never lying about which hit was opened.
    return beside && sourceTotal !== undefined
      ? revealExternalMatch(matchText, occurrence - beside.before, sourceTotal - beside.total, again)
      : revealExternalMatch(matchText, occurrence, sourceTotal, again);
  };
  if (!markAgain) return reveal();
  markAgain(reveal);
  return true;
}

// The drawn diagram that holds the hit or, for a hit beside diagrams, how many
// occurrences their sources hold before it and altogether: the page shows none
// of those, so they are not counted there. Null where no diagram on screen
// holds the text.
async function besideDiagrams(
  target: SearchResultTarget,
  matchText: string,
): Promise<{ diagram: HTMLElement | null; before: number; total: number } | null> {
  const preview = document.querySelector<HTMLElement>("#preview");
  const diagrams = [...preview?.querySelectorAll<HTMLElement>(".mermaid") ?? []];
  const sources = diagrams.map(diagram => diagram.dataset.mermaidSource ?? diagram.textContent ?? "");
  if (!sources.some(source => source.includes(matchText))) return null;
  const text = await documentSource(target.documentId);
  if (text === null) return null;
  const lines = text.split("\n");
  const spans = blockSpans(lines, sources);
  const at = spans.findIndex(span => span !== null && span.start <= target.line && target.line <= span.end);
  if (at >= 0) return { diagram: diagrams[at]!, before: 0, total: 0 };
  // In a split the Source pane is searched, and shows them all.
  if (preview?.querySelector(".preview-pane-source")) return null;
  let before = 0;
  let total = 0;
  for (const span of spans) {
    if (!span) continue;
    const held = countOccurrences(lines.slice(span.start - 1, span.end).join("\n"), matchText);
    total += held;
    if (span.end < target.line) before += held;
  }
  return { diagram: null, before, total };
}

function isDocumentInScope(documentId: string): boolean {
  return appState.roots.some(root => root.docs.some(doc => doc.id === documentId));
}

// Drop only this client back to folder scope, then replace its contextual
// state/SSE stream before navigating to the widened result.
async function widenSessionScope(): Promise<void> {
  try {
    setClientScope({ kind: "folder" });
    await refreshServerStateForContext();
  } catch {
    // Offline or refused — the navigation below will surface the failure.
  }
}

// Resolve once the preview's children have been replaced, or after a short
// grace period if the swap already happened. Cheaper and less brittle than
// threading a completion signal through the view-mode module.
function nextMount(timeoutMs = 1500): Promise<void> {
  const preview = document.querySelector("#preview");
  if (!preview) {
    return Promise.resolve();
  }
  return new Promise(resolve => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      observer.disconnect();
      window.clearTimeout(timer);
      // One frame for the mount's own follow-up work (line numbers, wrap).
      requestAnimationFrame(() => resolve());
    };
    const observer = new MutationObserver(finish);
    observer.observe(preview, { childList: true });
    const timer = window.setTimeout(finish, timeoutMs);
  });
}
