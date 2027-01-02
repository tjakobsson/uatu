// The one clock behind the ages of written files. Everything that shows such an
// age (the tree, Recent, the preview header) reads the time from here and is
// told together when it moves on, so two ages of one file never disagree.

export const AGE_TICK_MS = 30_000;

const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;
let tickedAt = 0;

/** The time to reckon ages from: that of the last tick, unless ticks have stopped. */
export function ageNow(): number {
  const now = Date.now();
  return timer !== null && now >= tickedAt && now - tickedAt <= AGE_TICK_MS ? tickedAt : now;
}

function tick(): void {
  if (typeof document !== "undefined" && document.hidden) return;
  tickedAt = Date.now();
  for (const listener of listeners) listener();
}

/** Call `listener` when ages may have changed, also as the page is shown again. */
export function onAgeTick(listener: () => void): () => void {
  if (timer === null) {
    tickedAt = Date.now();
    timer = setInterval(tick, AGE_TICK_MS);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", tick);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0 || timer === null) return;
    clearInterval(timer);
    timer = null;
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", tick);
  };
}
