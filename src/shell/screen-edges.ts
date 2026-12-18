// What the screen's edges ask of touch mode, as a pure rule: where the tab
// bar goes, how far a rounded corner pushes the top of the usable area down,
// and whether the system's status is a cluster in a corner with free room
// beside it. shell/screen-edges-stamp.ts measures the page, calls this, and
// writes the answer to <html>.
//
// Everything is judged in screen points, the size on the glass, because that
// is what the device's own furniture is sized in. A page that rests below
// scale 1 lays out in more CSS pixels than the screen has points (an iPhone
// Duo rests at 0.75), so sizes come in as CSS pixels with the resting scale
// and go out as CSS pixels again.

import { cornerTopAllowance } from "../shared/corner-allowance";
import type { SplitInsets, TabBarPlacement } from "./split-layout";

/** A side inset this wide holds the tabs: an iPhone Duo's status column is 84, a landscape iPhone's inset 59. */
export const RAIL_INSET = 72;
/** A top inset this tall on a wide display is a band with the status cluster at one end of it. */
export const STATUS_BAND_INSET = 72;
/** The display width a status band needs before its cluster is taken to sit in a corner. */
export const STATUS_BAND_WIDTH = 600;
/** The room kept free for that cluster: its 96 points, the 24 beside the edge, and 30 beside it. */
export const STATUS_CORNER_WIDTH = 150;
/** How far below the top edge the surfaces start beside that cluster, where the top left corner is theirs to
 *  clear. The allowance `cornerTopAllowance` (shared/corner-allowance.ts) gives a bare corner. */
export const CORNER_TOP = 18;

export type ScreenEdgesInput = {
  /** The layout viewport, CSS pixels. */
  viewport: { width: number; height: number };
  /** The safe-area insets, CSS pixels (already divided by the resting scale). */
  insets: SplitInsets;
  /** The scale the page rests at: 1 on most devices, 0.75 on an iPhone Duo. */
  restScale: number;
  /** The page is an installed app: its edges are the screen's. */
  installed: boolean;
};

export type ScreenEdges = {
  tabBar: TabBarPlacement;
  /** What a bare rounded corner adds to the top of the usable area, CSS pixels. 0 where none is bare. */
  cornerTop: number;
  /** The status cluster's box in the top right corner, CSS pixels, where the surfaces use the band beside it. */
  statusCorner: { width: number; height: number; surfaceTop: number } | null;
};

/** Which side inset holds the tabs, if either is wide enough. Insets in screen points. */
export function tabBarPlacement(points: Pick<SplitInsets, "left" | "right">): TabBarPlacement {
  const right = points.right >= RAIL_INSET;
  const left = points.left >= RAIL_INSET;
  if (right && (!left || points.right >= points.left)) return "rail-right";
  return left ? "rail-left" : "bottom";
}

export function screenEdges(input: ScreenEdgesInput): ScreenEdges {
  const scale = input.restScale > 0 ? input.restScale : 1;
  // A hair of tolerance: 84 points measured as 112 px at 0.75 must not fall under a threshold by rounding.
  const points = (px: number) => Math.max(0, px) * scale + 0.01;
  const px = (value: number) => Math.round((value / scale) * 100) / 100;
  const top = points(input.insets.top);
  const right = points(input.insets.right);
  const bottom = points(input.insets.bottom);
  const left = points(input.insets.left);
  const width = points(input.viewport.width);
  const height = points(input.viewport.height);

  const tabBar = tabBarPlacement({ left, right });

  // A band along the top with the cluster at its right end: the surfaces
  // start at the corner allowance and their headers keep the cluster's box.
  const statusCorner = top >= STATUS_BAND_INSET && width >= STATUS_BAND_WIDTH
    ? { width: px(STATUS_CORNER_WIDTH), height: Math.max(0, input.insets.top), surfaceTop: px(CORNER_TOP) }
    : null;

  // A top corner with no inset on either of its edges is under the glass's curve.
  const cornerTop = px(cornerTopAllowance({ width, height, top, right, bottom, left, installed: input.installed }));

  return { tabBar, cornerTop, statusCorner };
}
