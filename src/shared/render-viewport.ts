// Render page viewports (add-html-view-and-agent-render D7): the sizes an
// agent's render_open may ask for, shared by the render tool, which resolves
// the argument, and the browser's render performer, which sizes the frame.

export const RENDER_VIEWPORTS = {
  desktop: { width: 1280, height: 800 },
  phone: { width: 390, height: 844 },
} as const;

// Explicit sizes, in CSS pixels, both edges.
export const RENDER_VIEWPORT_MIN = 240;
export const RENDER_VIEWPORT_MAX = 2560;

export type RenderViewport = { width: number; height: number };

export function isRenderViewport(value: unknown): value is RenderViewport {
  if (typeof value !== "object" || value === null) return false;
  const { width, height } = value as Record<string, unknown>;
  const edge = (edge: unknown) => typeof edge === "number" && Number.isInteger(edge) && edge >= RENDER_VIEWPORT_MIN && edge <= RENDER_VIEWPORT_MAX;
  return edge(width) && edge(height);
}
