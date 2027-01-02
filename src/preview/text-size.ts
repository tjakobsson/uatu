// Preview text-size stepper (touch devices). Pinch zoom scales the whole
// layout; this is a text-size change — the scale lands on .markdown-body's
// absolute 16px base (styles.css) so the document reflows to the viewport.
// Steps are a bounded ladder persisted per device; chrome is untouched.
//
// The step math is pure so bounds/persistence are unit-testable; the init
// half wires the action bar's Text size button and the two steps under it
// (CSS-shown in touch mode and on coarse pointers).

import { presentationLocalStorage } from "../shell/presentation-storage";

export const PREVIEW_TEXT_SIZE_KEY = "uatu:preview-text-step";

// ~85% to ~150% in seven steps; index 2 (1.0) is the default.
export const PREVIEW_TEXT_SCALES: readonly number[] = [0.85, 0.92, 1, 1.1, 1.2, 1.35, 1.5];
export const PREVIEW_TEXT_DEFAULT_STEP = PREVIEW_TEXT_SCALES.indexOf(1);

export function clampPreviewTextStep(step: number): number {
  if (!Number.isFinite(step)) return PREVIEW_TEXT_DEFAULT_STEP;
  return Math.max(0, Math.min(PREVIEW_TEXT_SCALES.length - 1, Math.round(step)));
}

export function readPreviewTextStep(storage: {
  getItem(key: string): string | null;
} | null): number {
  try {
    const raw = storage?.getItem(PREVIEW_TEXT_SIZE_KEY);
    if (raw === null || raw === undefined) return PREVIEW_TEXT_DEFAULT_STEP;
    return clampPreviewTextStep(Number(raw));
  } catch {
    return PREVIEW_TEXT_DEFAULT_STEP;
  }
}

export function initPreviewTextSize(): void {
  const preview = document.getElementById("preview");
  const decrease = document.getElementById("preview-text-decrease") as HTMLButtonElement | null;
  const increase = document.getElementById("preview-text-increase") as HTMLButtonElement | null;
  const reset = document.getElementById("preview-text-reset") as HTMLButtonElement | null;
  if (!preview || !decrease || !increase || !reset) return;

  let step = readPreviewTextStep(presentationLocalStorage());

  function apply(): void {
    const scale = PREVIEW_TEXT_SCALES[step]!;
    if (scale === 1) {
      preview!.style.removeProperty("--preview-text-scale");
    } else {
      preview!.style.setProperty("--preview-text-scale", String(scale));
    }
    // At-limit state: disabled communicates it to both pointer and AT users.
    const percent = `${Math.round(scale * 100)}%`;
    reset!.textContent = percent;
    reset!.setAttribute("aria-label", step === PREVIEW_TEXT_DEFAULT_STEP ? `Text size ${percent}` : `Text size ${percent}, reset to 100%`);
    // Not disabled at 100%: it has the focus of the reader who just pressed it.
    reset!.setAttribute("aria-disabled", String(step === PREVIEW_TEXT_DEFAULT_STEP));
    decrease!.disabled = step === 0;
    increase!.disabled = step === PREVIEW_TEXT_SCALES.length - 1;
  }

  function stepBy(delta: number): void {
    const next = clampPreviewTextStep(step + delta);
    if (next === step) return;
    step = next;
    apply();
    try {
      presentationLocalStorage()?.setItem(PREVIEW_TEXT_SIZE_KEY, String(step));
    } catch {
      // Ignore storage failures (private mode, quota, etc.).
    }
  }

  decrease.addEventListener("click", () => stepBy(-1));
  increase.addEventListener("click", () => stepBy(1));
  reset.addEventListener("click", () => stepBy(PREVIEW_TEXT_DEFAULT_STEP - step));
  initSteps();
  apply();
}

// The steps open under their button and stay open while the reader tries
// sizes: a press elsewhere, Escape or focus moving on closes them.
function initSteps(): void {
  const toggle = document.getElementById("preview-text-size");
  const steps = document.getElementById("preview-text-steps");
  const control = toggle?.parentElement;
  if (!toggle || !steps || !control) return;
  const setOpen = (open: boolean): void => {
    steps.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
  };
  toggle.addEventListener("click", () => setOpen(steps.hasAttribute("hidden")));
  control.addEventListener("keydown", event => {
    if (event.key !== "Escape" || steps.hidden) return;
    event.stopPropagation();
    setOpen(false);
    toggle.focus({ preventScroll: true });
  });
  control.addEventListener("focusout", event => {
    if (event.relatedTarget instanceof Node && !control.contains(event.relatedTarget)) setOpen(false);
  });
  document.addEventListener("pointerdown", event => {
    if (!steps.hidden && !control.contains(event.target as Node)) setOpen(false);
  }, true);
}
