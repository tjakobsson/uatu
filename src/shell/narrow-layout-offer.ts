// A desktop-layout window narrowed to phone width while a preview is open
// (a resized browser, a split screen) offers touch layout, which suits that
// width better, with one small, non-blocking bar: "Switch to touch layout?"
// with Switch and Not now. The preview ends above the bar. An explicit desktop choice (the layout
// toggle) is respected: no offer then. Not now holds for the page. Switch
// lasts while the window is narrow: it stores no choice, so widening the
// window returns to desktop, and so does a reload. A choice made with the
// layout toggle is stored as always.

import { appState } from "./state";
import { presentationLocalStorage } from "./presentation-storage";
import { onUiModeChange, readUiModeOverride, setUiMode, uiMode, type UiMode } from "./ui-mode";

// Phone width: the same breakpoint as styles.css's `(max-width: 640px)`
// media queries; change both together.
export const NARROW_QUERY = "(max-width: 640px)";

export function shouldOfferTouchLayout(input: {
  mode: UiMode;
  override: UiMode | null;
  narrow: boolean;
  previewShown: boolean;
  dismissed: boolean;
}): boolean {
  return input.mode === "desktop" && input.override !== "desktop" && input.narrow && input.previewShown && !input.dismissed;
}

let dismissed = false;
// Touch mode taken from the offer, not chosen with the layout toggle.
let switchedForNarrow = false;
let bar: HTMLElement | null = null;

const previewShown = () => appState.previewMode.kind !== "empty" && !document.querySelector(".preview")?.classList.contains("empty");

function hideOffer(): void {
  bar?.remove();
  bar = null;
  window.removeEventListener("resize", reserveRoom);
  const root = document.documentElement;
  root.removeAttribute("data-layout-offer");
  root.style.removeProperty("--layout-offer-reserve");
}

// The viewport height the bar covers, from its top down: the preview ends
// above it (styles.css, `html[data-layout-offer]`).
function reserveRoom(): void {
  if (!bar?.isConnected) return;
  const reserve = Math.max(0, Math.ceil(window.innerHeight - bar.getBoundingClientRect().top));
  const root = document.documentElement;
  root.style.setProperty("--layout-offer-reserve", `${reserve}px`);
  root.setAttribute("data-layout-offer", "");
}

function showOffer(): void {
  if (bar?.isConnected) return;
  bar = document.createElement("div");
  bar.className = "layout-offer";
  bar.setAttribute("role", "region");
  bar.setAttribute("aria-label", "Layout suggestion");
  bar.innerHTML = `<span class="layout-offer-text">Narrow window: switch to touch layout?</span>
    <button type="button" class="layout-offer-switch" data-layout-offer-switch>Switch</button>
    <button type="button" class="layout-offer-dismiss" data-layout-offer-dismiss>Not now</button>`;
  bar.querySelector("[data-layout-offer-switch]")!.addEventListener("click", () => {
    hideOffer();
    switchedForNarrow = true;
    setUiMode("touch", { persist: false });
  });
  bar.querySelector("[data-layout-offer-dismiss]")!.addEventListener("click", () => {
    dismissed = true;
    hideOffer();
  });
  document.body.append(bar);
  reserveRoom();
  window.addEventListener("resize", reserveRoom);
}

export function initNarrowLayoutOffer(): void {
  if (typeof matchMedia !== "function") return;
  const narrow = matchMedia(NARROW_QUERY);
  const sync = (entered: boolean) => {
    // Wider than phone width again: the offer's touch layout ends, unless a
    // layout choice has been stored since.
    if (switchedForNarrow && !narrow.matches) {
      switchedForNarrow = false;
      if (uiMode() === "touch" && readUiModeOverride(presentationLocalStorage()) === null) {
        setUiMode("desktop", { persist: false });
      }
    }
    const offer = shouldOfferTouchLayout({
      mode: uiMode(),
      override: readUiModeOverride(presentationLocalStorage()),
      narrow: narrow.matches,
      previewShown: previewShown(),
      dismissed,
    });
    if (!offer) { hideOffer(); return; }
    // Only on the way into phone width: a page loaded narrow is laid out
    // for it from the start.
    if (!entered) return;
    showOffer();
  };
  narrow.addEventListener("change", event => sync(event.matches));
  onUiModeChange(mode => {
    if (mode === "desktop") switchedForNarrow = false;
    sync(false);
  });
}
