// What iOS zooms for: a text control whose text is under 16 CSS px takes the
// page's zoom with it on focus, and iOS never zooms back. These helpers list a
// page's text controls with their computed text size, so a spec can say none
// is under the line (touch-navigation: "Focusing a text control never zooms
// the page").

import type { Page } from "@playwright/test";

/** The size below which iOS zooms the page on focus, on a page that rests at scale 1. */
export const ZOOM_FREE_TEXT_SIZE = 16;

/**
 * An iPhone Duo's pages rest at scale 0.75, in Safari and installed: the
 * layout viewport is a third larger than the screen and the whole of it is
 * visible. iOS wants 16 points on the glass, so the line there is 16 / 0.75.
 */
export const DUO_REST_SCALE = 0.75;
export const DUO_ZOOM_FREE_TEXT_SIZE = 16 / DUO_REST_SCALE;
/** The folded Duo's installed-app layout viewport, as its probe page reported it. */
export const DUO_FOLDED = { width: 621, height: 794 };

/**
 * Make every page of this context rest at `scale`: a `visualViewport` that
 * shows the whole layout viewport at a scale that is not 1. No browser here
 * can be put in that state, so a stand-in reports it.
 */
export async function restAtScale(page: Page, scale: number): Promise<void> {
  await page.addInitScript(scale => {
    const viewport = Object.assign(new EventTarget(), { offsetTop: 0, offsetLeft: 0, pageTop: 0, pageLeft: 0, scale });
    Object.defineProperty(viewport, "width", { configurable: true, get: () => Math.max(window.innerWidth, document.documentElement.clientWidth) });
    Object.defineProperty(viewport, "height", { configurable: true, get: () => window.innerHeight });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
  }, scale);
}

export type TextControl = { name: string; size: number; rendered: boolean };

/**
 * Every text control in the document and in the open shadow roots under it,
 * rendered or not: a control inside a closed dialog has a computed text size
 * too, and it is the one it will have when the dialog opens. Buttons, checkboxes, sliders and file pickers take no
 * keyboard and are left out.
 */
export function textControls(page: Page): Promise<TextControl[]> {
  return page.evaluate(() => {
    const selector = [
      "input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=file]):not([type=button])"
        + ":not([type=submit]):not([type=reset]):not([type=color]):not([type=image]):not([type=hidden])",
      "textarea",
      "select",
      "[contenteditable]:not([contenteditable=false])",
    ].join(", ");
    // A dialog that renders in a shadow root has fields too, and no page rule reaches them.
    const within = (root: Document | ShadowRoot): HTMLElement[] => [
      ...root.querySelectorAll<HTMLElement>(selector),
      ...[...root.querySelectorAll<HTMLElement>("*")].flatMap(element => element.shadowRoot ? within(element.shadowRoot) : []),
    ];
    return within(document).map(element => {
      const tag = element.tagName.toLowerCase();
      const classes = typeof element.className === "string" && element.className.trim()
        ? `.${element.className.trim().split(/\s+/).join(".")}` : "";
      const field = element.getAttribute("name");
      const marker = [...element.attributes].find(attribute => attribute.name.startsWith("data-") && attribute.value === "")?.name;
      return {
        name: element.id ? `#${element.id}` : `${tag}${classes}${marker ? `[${marker}]` : ""}${!classes && !marker && field ? `[name=${field}]` : ""}`,
        size: Number.parseFloat(getComputedStyle(element).fontSize),
        rendered: element.getClientRects().length > 0,
      };
    });
  });
}

/** A walk over several states of one page: the last reading of each control wins. */
export class TextControlWalk {
  private readonly seen = new Map<string, TextControl>();

  async collect(page: Page): Promise<void> {
    for (const control of await textControls(page)) {
      const known = this.seen.get(control.name);
      // Keep the smallest size seen: a control must clear the line in every state.
      if (!known || control.size < known.size) this.seen.set(control.name, { ...control, rendered: control.rendered || !!known?.rendered });
      else if (control.rendered) known.rendered = true;
    }
  }

  names(): string[] {
    return [...this.seen.keys()].sort();
  }

  size(name: string): number | undefined {
    return this.seen.get(name)?.size;
  }

  /** `name size` for every control under the line, for a readable failure. */
  undersized(line = ZOOM_FREE_TEXT_SIZE): string[] {
    return [...this.seen.values()].filter(control => control.size < line - 0.005)
      .map(control => `${control.name} ${control.size}px`).sort();
  }
}
