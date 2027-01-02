// The find engine for the preview: match over the flattened document text,
// paint with the Custom Highlight API, scroll whatever is scrolling.
//
// Holds no DOM references across a content swap. The preview is replaced
// wholesale on every live reload and view-mode switch, so every run rebuilds
// the index from scratch.

import {
  clearHighlights,
  ensureShadowHighlightStyles,
  paintMatches,
  revealRange,
} from "./highlight";
import type { FindEngine, FindOutcome } from "./engine";
import { previewScrollRootOf } from "../shell/preview-scroll-root";
import { revealPreviewSurface } from "../shell/tab-bar";
import { findMatches, nearestSpan, stepIndex, type MatchOptions } from "./matcher";
import { buildTextIndex, FIND_SKIP_ATTRIBUTE, locateSpan, toRange, type TextSpan } from "./text-index";

// Whether a mutated node sits inside chrome the index skips.
export function insideSkipped(node: Node): boolean {
  const element = node.nodeType === 1 ? node as Element : node.parentElement;
  return !!element?.closest(`[${FIND_SKIP_ATTRIBUTE}]`);
}

export function createPreviewEngine(
  previewElement: HTMLElement,
  shellElement: HTMLElement,
  barSlot: HTMLElement,
  config: {
    label?: string;
    revealSurface?: () => void;
    prepareIndex?: () => void;
    prepareReveal?: (range: Range) => void;
    target?: () => HTMLElement;
    barHost?: () => HTMLElement;
    focusTarget?: () => HTMLElement;
    /** Return true when the handler has fully revealed the match. */
    revealMatch?: (range: Range) => boolean;
    watchRoot?: HTMLElement;
    includeClosedDetails?: boolean;
  } = {},
): FindEngine {
  let spans: TextSpan[] = [];
  let ranges: Range[] = [];
  let currentIndex = -1;
  let truncated = false;
  let onOutcome: ((outcome: FindOutcome) => void) | null = null;
  let observer: MutationObserver | null = null;
  let indexedTarget: HTMLElement | null = null;

  const revealMatch = (range: Range): void => {
    config.prepareReveal?.(range);
    if (!config.revealMatch?.(range)) {
      revealRange(range, previewScrollRootOf(range.startContainer));
    }
  };

  const emit = (error: string | null): void => {
    onOutcome?.({ total: spans.length, index: currentIndex, truncated, error });
  };

  const paint = (reveal: boolean): void => {
    paintMatches(ranges, currentIndex);
    if (reveal && currentIndex >= 0) {
      // Resolved per call rather than using the captured `shellElement`: the
      // shell stops being the scroller in touch mode and the stacked layout,
      // where scrolling it is a silent no-op.
      revealMatch(ranges[currentIndex]!);
    }
  };

  const reset = (): void => {
    spans = [];
    ranges = [];
    currentIndex = -1;
    truncated = false;
  };

  return {
    barHost: () => config.barHost?.() ?? barSlot,
    label: config.label ?? "document",

    run(query, options, opts) {
      config.prepareIndex?.();
      const target = config.target?.() ?? previewElement;
      if (target !== indexedTarget) reset();
      indexedTarget = target;
      // Where the reader currently is, so a re-run after a live reload lands
      // near it rather than snapping to the top of the document.
      const anchor = currentIndex >= 0 ? spans[currentIndex]?.start ?? null : null;
      const selectedRange = currentIndex >= 0 ? ranges[currentIndex] : undefined;
      // Indexing `#preview` covers split layouts for free: both panes are its
      // children, so their text concatenates in document order and matches
      // come out as one ordered sequence across the pair.
      const index = buildTextIndex(target, config);
      const result = findMatches(index.text, query, options);

      if (!result.ok) {
        reset();
        clearHighlights();
        emit(result.error);
        return;
      }

      reset();
      // Matches inside a shadow tree (the Diff view renders into one) need the
      // highlight rules present in that tree to paint at all.
      ensureShadowHighlightStyles(index.shadowRoots);
      truncated = result.truncated;
      for (const span of result.spans) {
        const located = locateSpan(index, span);
        if (located) {
          spans.push(span);
          ranges.push(toRange(located, target.ownerDocument));
        }
      }
      // Showing a control above retained output shifts flat offsets. Prefer the
      // same text range so revealing a match cannot move Find to another one.
      const retainedIndex = selectedRange ? ranges.findIndex(range => range.startContainer === selectedRange.startContainer
        && range.startOffset === selectedRange.startOffset && range.endContainer === selectedRange.endContainer
        && range.endOffset === selectedRange.endOffset) : -1;
      currentIndex = retainedIndex >= 0 ? retainedIndex : spans.length === 0 ? -1 : nearestSpan(spans, anchor ?? 0);
      paint(opts.reveal);
      emit(null);
    },

    step(delta) {
      if (spans.length === 0) {
        return;
      }
      currentIndex = stepIndex(currentIndex, spans.length, delta);
      paint(true);
      emit(null);
    },

    clear() {
      reset();
      clearHighlights();
    },

    // Touch mode renders only the active tab's surface. Invoking preview find
    // from the Files tab must bring the preview forward or the bar mounts
    // where nobody can see it (#191). So must a split whose Preview pane the
    // keyboard has hidden: the query cannot take focus in a hidden pane. A
    // no-op in desktop mode, where the preview is always rendered.
    revealSurface() {
      (config.revealSurface ?? revealPreviewSurface)();
    },

    focusSurface() {
      const landing = currentIndex >= 0 ? ranges[currentIndex] ?? null : null;
      // Focus stays on the shell — it is the focusable surface whether or not
      // it is the scrolling one — while the reveal targets the real scroller.
      (config.focusTarget?.() ?? shellElement).focus({ preventScroll: true });
      if (landing) {
        revealMatch(landing);
      }
    },

    setOnOutcome(listener) {
      onOutcome = listener;
    },

    // Watch for the preview being replaced.
    //
    // The design originally called for hooking the mount lifecycle directly,
    // assuming one mount point. There are eight — the single and split
    // document paths plus diff, image, binary, empty, commit-message, and the
    // commit preview — and each would have to import find and
    // remember to call it. One observer cannot be forgotten by a ninth, and it
    // is connected only while the bar is open.
    watch(onChanged) {
      if (observer) {
        return;
      }
      observer = new MutationObserver(records => {
        const target = config.target?.() ?? previewElement;
        // A change confined to skipped chrome (a day separator relabelling
        // at midnight) cannot change the matches: no re-run.
        if (target === indexedTarget && !records.some(record => target.contains(record.target) && !insideSkipped(record.target))) return;
        // `diff.ts` clears then appends: two records, one logical swap.
        queueMicrotask(onChanged);
      });
      // Subtree-wide, and `open` toggles specifically: the index excludes the
      // collapsed body of a closed `<details>` (metadata card), so disclosing
      // one changes what is searchable and the run must repeat. Re-running
      // paints via `CSS.highlights` without touching the DOM, so the observer
      // cannot feed itself.
      observer.observe(config.watchRoot ?? previewElement, {
        childList: true,
        characterData: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["open", "hidden", "data-chat-drilldown"],
      });
    },

    unwatch() {
      observer?.disconnect();
      observer = null;
    },
  };
}

export type { MatchOptions };
