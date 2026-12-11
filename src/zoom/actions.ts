import { ZOOM_STEP } from "./transform";

// The zoom actions both toolbars offer, inline and in the viewer: each is one
// `data-zoom-action`, which also picks its icon (styles.css), and one name.
// Where a surface names an action its own way, it says so here (`viewer`).
// Each surface still builds its own toolbar: inline as HTML (it can be
// rendered as a string), the viewer as elements.
export const ZOOM_ACTIONS = {
  "zoom-out": { label: "Zoom out" },
  "zoom-in": { label: "Zoom in" },
  fit: { label: "Fit", viewer: "Fit to screen" },
  expand: { label: "Open fullscreen viewer" },
  "actual-pixels": { label: "1:1 actual pixels" },
  "open-link": { label: "Open link" },
  close: { label: "Close viewer" },
} as const;

export type ZoomAction = keyof typeof ZOOM_ACTIONS;

// The zoom factor a step action applies, on both surfaces: one ZOOM_STEP
// in, its inverse out.
export type ZoomStepAction = "zoom-in" | "zoom-out";
export function zoomStepFactor(action: ZoomStepAction): number {
  return action === "zoom-in" ? ZOOM_STEP : 1 / ZOOM_STEP;
}

// An action's name as the viewer shows it.
export function viewerActionLabel(action: ZoomAction): string {
  const meta: { label: string; viewer?: string } = ZOOM_ACTIONS[action];
  return meta.viewer ?? meta.label;
}
