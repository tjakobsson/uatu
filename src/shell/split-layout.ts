// Touch mode's split view, as a pure rule (touch-split-view).
//
// On a roomy viewport Preview shows beside the active surface: Files, Chat or
// Terminal in the primary pane, Preview in the other. Side by side the
// primary pane is on the left. Stacked, Preview is on top. This module says
// which arrangement a viewport gets and where the two panes are. shell/split.ts
// measures the page, calls it, and writes the answer to <html>.
//
// Rectangles are in CSS pixels of the layout viewport. "Roomy" is judged in
// screen points, the size on the glass: a page that rests below scale 1 has
// more pixels than the screen has points (an iPhone Duo's folded display is
// 904 px wide in landscape and 678 points), and what fits beside what is a
// question of physical room.

import type { TouchTab } from "./state";
import type { UiMode } from "./ui-mode";

export type SplitArrangement = "side" | "stacked";
export type SplitChoice = Record<SplitArrangement, boolean>;
export type SplitRatios = Record<SplitArrangement, number>;
export type TabBarPlacement = "bottom" | "rail-right" | "rail-left";
export type SplitRect = { left: number; top: number; width: number; height: number };
export type SplitInsets = { top: number; right: number; bottom: number; left: number };

/** On by default side by side, off by default stacked: two stacked panes on
 *  an unfolded phone are each about a third header. The divider starts on the
 *  viewport's centre line, which is where a foldable folds. */
export const SPLIT_DEFAULT_CHOICE: SplitChoice = { side: true, stacked: false };
export const SPLIT_DEFAULT_RATIOS: SplitRatios = { side: 0.5, stacked: 0.5 };

/** Neither pane gets smaller than this along the split axis. A surface that
 *  works only in a taller one asks for more (`SplitInput.primaryMinHeight`). */
export const SPLIT_MIN_PANE = 320;
/** While typing in a stacked split, both panes keep this or Preview hides. */
export const SPLIT_MIN_TYPING_PANE = 300;
/** A divider released this close to the centre line lands on it. */
export const SPLIT_SNAP_DISTANCE = 16;

export type SplitInput = {
  mode: UiMode;
  activeTab: TouchTab;
  viewport: { width: number; height: number };
  /** Where content may not go, in CSS pixels (already corrected for the resting scale). */
  insets: SplitInsets;
  /** The scale the page rests at: 1 on most devices, 0.75 on an iPhone Duo. */
  restScale: number;
  /**
   * `size` is the bar's whole height at the bottom as it shows now, its
   * safe-area padding included: 0 while Chat hides the bar for a focused
   * input. `restSize` is what the bar reserves when it shows, which is what
   * "roomy" is judged on. A rail sits inside the side inset and takes nothing more.
   */
  tabBar: { placement: TabBarPlacement; size: number; restSize?: number };
  choice: SplitChoice;
  /** The divider's place as a fraction of the viewport along the split axis. */
  ratios: SplitRatios;
  /** The least height the active surface works in, at rest under Preview. Preview's own minimum comes first. */
  primaryMinHeight?: number;
  /** The bottom edge of the visible area while the software keyboard is open, measured from the visible area's top. Absent with no keyboard. */
  keyboardTop?: number;
  /** Which pane holds the field the keyboard is open for. Absent with no keyboard, and read as the active surface. */
  typingIn?: "primary" | "preview";
  /** The viewport's segments where the platform reports a fold, measured from the same top as `keyboardTop`. */
  segments?: readonly SplitRect[];
  /**
   * The media dock's height, 0 or absent with nothing docked. It sits on what
   * the tab bar reserves at the bottom (`tabBar.size`, whatever the bar's
   * placement), or on the keyboard, and the panes end at its top.
   */
  dock?: number;
};

export type SplitDivider = {
  /** The line between the panes: an x for a side-by-side split, a y for a stacked one. */
  position: number;
  /** How far the user may move it. */
  min: number;
  max: number;
  /** The viewport's centre line, where it snaps. */
  centre: number;
  /**
   * It cannot be moved, and the stored ratio is left as it is: a fold holds
   * it, or the room left is under two minimum panes and it sits in the middle.
   */
  held: boolean;
};

export type SplitLayout = {
  /** The arrangement this viewport can take, or null where the split does not apply. */
  roomy: SplitArrangement | null;
  /** The user's choice for that arrangement: the split control's pressed state. */
  on: boolean;
  /** What shows now. "off" is one surface filling the usable area. */
  arrangement: SplitArrangement | "off";
  /** Why a split that is on shows one surface. "fold": a hinge the panes may not cross leaves one of them less than its minimum. */
  single: "preview-tab" | "keyboard" | "fold" | null;
  /** The layout viewport minus insets and the tab bar, and minus the keyboard while it is open. */
  usable: SplitRect;
  /** Where Files, Chat or Terminal goes. The usable area when there is no split. */
  primary: SplitRect;
  /** Where Preview goes in a split. */
  preview: SplitRect | null;
  divider: SplitDivider | null;
  /**
   * A stacked split with the keyboard open for a field in Preview and no room
   * for two panes: Preview has the visible area and the surface under it
   * waits, out of sight, for the keyboard to close.
   */
  primaryHidden?: boolean;
};

const right = (rect: SplitRect) => rect.left + rect.width;
const bottom = (rect: SplitRect) => rect.top + rect.height;

/** The usable area: the layout viewport minus the insets and a bottom tab bar. */
export function usableArea(input: Pick<SplitInput, "viewport" | "insets" | "tabBar">): SplitRect {
  const left = Math.max(0, input.insets.left);
  const top = Math.max(0, input.insets.top);
  const bar = input.tabBar.placement === "bottom" ? input.tabBar.size : 0;
  const rightEdge = input.viewport.width - Math.max(0, input.insets.right);
  const bottomEdge = input.viewport.height - Math.max(0, input.insets.bottom, bar);
  return { left, top, width: Math.max(0, rightEdge - left), height: Math.max(0, bottomEdge - top) };
}

/** Which arrangement a usable area has room for, judged in screen points. The keyboard never changes it. */
export function roomyArrangement(usable: SplitRect, restScale: number): SplitArrangement | null {
  const scale = restScale > 0 ? restScale : 1;
  // A hair of tolerance: 951.5 points measured as 1268 px at 0.75 must not fall under a threshold by rounding.
  const width = usable.width * scale + 0.5;
  const height = usable.height * scale + 0.5;
  // Safari's bars can leave just 461 points on the unfolded Duo.
  if (width >= 720 && height >= 460 && width >= height) return "side";
  if (width >= 600 && height >= 720 && height > width) return "stacked";
  return null;
}

/** Two segments side by side or one above the other, as the arrangement they call for. */
function foldOf(segments: readonly SplitRect[] | undefined): { arrangement: SplitArrangement; start: number; end: number } | null {
  if (!segments || segments.length !== 2) return null;
  const [first, second] = [...segments].sort((a, b) => a.left - b.left || a.top - b.top);
  if (!first || !second) return null;
  if (second.left >= right(first) - 0.5 && second.left > first.left) return { arrangement: "side", start: right(first), end: second.left };
  if (second.top >= bottom(first) - 0.5 && second.top > first.top) return { arrangement: "stacked", start: bottom(first), end: second.top };
  return null;
}

/**
 * The platform reports a fold in the layout viewport's coordinates. With a
 * keyboard up the panes are laid out from the visible area's top instead, so
 * the segments move up by as far as the keyboard moved that area down.
 */
export function segmentsFromVisibleTop(segments: readonly SplitRect[] | undefined, visualTop: number): SplitRect[] | undefined {
  return segments?.map(segment => ({ ...segment, top: segment.top - visualTop }));
}

function clampDivider(position: number, min: number, max: number): number {
  // An area too small for two minimum panes: split it down the middle.
  if (max < min) return (min + max) / 2;
  return Math.min(max, Math.max(min, position));
}

export function splitLayout(input: SplitInput): SplitLayout {
  const usable = usableArea(input);
  const keyboardTop = input.keyboardTop === undefined ? undefined : Math.max(usable.top, Math.min(input.keyboardTop, input.viewport.height));
  // The keyboard covers the tab bar: the visible area runs down to it. A
  // docked player sits on the keyboard, or on the bar's room at rest, and the
  // panes end where it starts.
  const dock = Math.max(0, input.dock ?? 0);
  const visibleBottom = keyboardTop !== undefined ? keyboardTop - dock
    : dock > 0 ? Math.min(bottom(usable), input.viewport.height - Math.max(0, input.tabBar.size) - dock)
    : bottom(usable);
  const visible: SplitRect = { ...usable, height: Math.max(0, visibleBottom - usable.top) };
  const single = (roomy: SplitArrangement | null, on: boolean, why: SplitLayout["single"]): SplitLayout =>
    ({ roomy, on, arrangement: "off", single: why, usable: visible, primary: visible, preview: null, divider: null });

  if (input.mode !== "touch") return single(null, false, null);
  const fold = foldOf(input.segments);
  // Judged with the tab bar in place: hiding the bar for a focused input must
  // not make a window roomy that is not roomy at rest.
  const resting = usableArea({ ...input, tabBar: { ...input.tabBar, size: input.tabBar.restSize ?? input.tabBar.size } });
  const room = roomyArrangement(resting, input.restScale);
  const roomy = room === null ? null : fold?.arrangement ?? room;
  if (roomy === null) return single(null, false, null);
  const on = input.choice[roomy];
  if (!on) return single(roomy, false, null);
  if (input.activeTab === "preview") return single(roomy, true, "preview-tab");

  if (roomy === "side") {
    const centre = input.viewport.width / 2;
    const min = usable.left + SPLIT_MIN_PANE;
    const max = right(usable) - SPLIT_MIN_PANE;
    const hinge = fold?.arrangement === "side" ? fold : null;
    // The panes never cross a hinge, so a hinge with less than a pane's
    // minimum on either side of it leaves one surface, as a narrow window does.
    if (hinge !== null && (hinge.start - usable.left < SPLIT_MIN_PANE || right(usable) - hinge.end < SPLIT_MIN_PANE)) return single(roomy, true, "fold");
    const primaryEnd = hinge ? hinge.start : clampDivider(input.ratios.side * input.viewport.width, min, max);
    const previewStart = hinge ? hinge.end : primaryEnd;
    return {
      roomy, on, arrangement: "side", single: null, usable: visible,
      primary: { left: visible.left, top: visible.top, width: Math.max(0, primaryEnd - visible.left), height: visible.height },
      preview: { left: previewStart, top: visible.top, width: Math.max(0, right(visible) - previewStart), height: visible.height },
      // A held divider has one place to be: its range is that place.
      divider: { position: primaryEnd, min: hinge ? primaryEnd : min, max: hinge ? primaryEnd : max, centre, held: hinge !== null },
    };
  }

  // Stacked: Preview on top, the active surface under it, next to the tab bar and the keyboard.
  const centre = input.viewport.height / 2;
  const floor = keyboardTop === undefined ? SPLIT_MIN_PANE : SPLIT_MIN_TYPING_PANE;
  const hinge = fold?.arrangement === "stacked" ? fold : null;
  // The panes never cross a hinge. Where either side of one has less than a
  // pane's floor, a short segment or one a docked player has taken, there is
  // no room for a pane in each: the active surface takes what there is, as it
  // does beside a narrow side segment.
  if (keyboardTop === undefined && hinge !== null && (hinge.start - visible.top < floor || bottom(visible) - hinge.end < floor)) return single(roomy, true, "fold");
  // A reported fold holds the divider while typing too, as long as each pane
  // keeps its floor on its own side of the hinge.
  const cramped = keyboardTop !== undefined
    && (visible.height < floor * 2 || (hinge !== null && (hinge.start - visible.top < floor || bottom(visible) - hinge.end < floor)));
  if (cramped && input.typingIn === "preview") {
    // The field is Preview's own, its find bar: Preview is the surface to keep.
    const edge = bottom(visible);
    return {
      roomy, on, arrangement: "stacked", single: null, usable: visible, primaryHidden: true,
      primary: { left: visible.left, top: edge, width: visible.width, height: 0 },
      preview: visible,
      divider: { position: edge, min: edge, max: edge, centre, held: true },
    };
  }
  if (cramped) return single(roomy, true, "keyboard");
  const min = visible.top + floor;
  // At rest the active surface gets the height it works in, as far as Preview
  // keeps its own minimum.
  const primaryFloor = keyboardTop === undefined ? Math.max(floor, Math.min(input.primaryMinHeight ?? 0, visible.height - floor)) : floor;
  const max = bottom(visible) - primaryFloor;
  // Under two floors, as under an expanded player, the middle is the only
  // place for it, and at exactly two floors the one place is where it is:
  // there is nowhere to move it to, so a drag must not begin and store it.
  const held = hinge !== null || max <= min;
  const previewEnd = hinge ? hinge.start : clampDivider(input.ratios.stacked * input.viewport.height, min, max);
  const primaryStart = hinge ? hinge.end : previewEnd;
  return {
    roomy, on, arrangement: "stacked", single: null, usable: visible,
    primary: { left: visible.left, top: primaryStart, width: visible.width, height: Math.max(0, bottom(visible) - primaryStart) },
    preview: { left: visible.left, top: visible.top, width: visible.width, height: Math.max(0, previewEnd - visible.top) },
    divider: { position: previewEnd, min: held ? previewEnd : min, max: held ? previewEnd : max, centre, held },
  };
}

/** The ratio to store for a divider released at `position`: snapped to the centre line when close, kept inside the minimum panes. */
export function ratioForDivider(position: number, divider: Pick<SplitDivider, "min" | "max" | "centre">, extent: number): number {
  if (!(extent > 0)) return 0.5;
  const clamped = clampDivider(position, divider.min, divider.max);
  const snapped = Math.abs(clamped - divider.centre) <= SPLIT_SNAP_DISTANCE && divider.centre >= divider.min && divider.centre <= divider.max ? divider.centre : clamped;
  return snapped / extent;
}

/** A stored value read back: the default for anything that is not a usable choice or ratio. */
export function readSplitChoice(raw: string | null | undefined): SplitChoice {
  try {
    const value = JSON.parse(raw ?? "") as Partial<SplitChoice> | null;
    if (value && typeof value === "object") {
      return {
        side: typeof value.side === "boolean" ? value.side : SPLIT_DEFAULT_CHOICE.side,
        stacked: typeof value.stacked === "boolean" ? value.stacked : SPLIT_DEFAULT_CHOICE.stacked,
      };
    }
  } catch {
    // Not JSON: the default.
  }
  return { ...SPLIT_DEFAULT_CHOICE };
}

export function readSplitRatios(raw: string | null | undefined): SplitRatios {
  const usable = (value: unknown, fallback: number) => typeof value === "number" && Number.isFinite(value) && value > 0 && value < 1 ? value : fallback;
  try {
    const value = JSON.parse(raw ?? "") as Partial<SplitRatios> | null;
    if (value && typeof value === "object") {
      return { side: usable(value.side, SPLIT_DEFAULT_RATIOS.side), stacked: usable(value.stacked, SPLIT_DEFAULT_RATIOS.stacked) };
    }
  } catch {
    // Not JSON: the default.
  }
  return { ...SPLIT_DEFAULT_RATIOS };
}
