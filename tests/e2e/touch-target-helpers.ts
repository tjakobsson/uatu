// Layout checks the touch suites share: what has focus, hit tests at a
// control's centre, 44px targets, and a real tap where a control is now.

import type { Locator, Page } from "@playwright/test";

import { expect } from "./fixtures";

// What has focus, through open shadow roots, described for an assertion.
export async function focusedElement(page: Page): Promise<{ tag: string; label: string; data: string[]; text: string; inside: (selector: string) => Promise<boolean> }> {
  const described = await page.evaluate(() => {
    let element: Element | null = document.activeElement;
    while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
    const html = element as HTMLElement | null;
    return {
      tag: html?.tagName.toLowerCase() ?? "",
      label: html?.getAttribute("aria-label") ?? "",
      data: html ? Object.keys(html.dataset) : [],
      text: (html?.textContent ?? "").trim().slice(0, 60),
    };
  });
  return { ...described, inside: (selector: string) => page.evaluate(sel => Boolean(document.activeElement?.closest(sel)), selector) };
}

// Where a tap at the control's centre lands, as the browser hit-tests it:
// null when on the control (or inside it), else what covers it.
export async function centreMiss(target: Locator): Promise<string | null> {
  return target.evaluate(element => {
    const box = element.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) return "not rendered";
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return `outside the viewport at ${Math.round(x)},${Math.round(y)}`;
    const hit = document.elementFromPoint(x, y);
    if (hit === element || element.contains(hit)) return null;
    // A shadow host answers for its own shadow tree.
    if (hit && hit.shadowRoot && hit.shadowRoot.contains(element)) return null;
    return `covered by ${hit?.tagName.toLowerCase()}.${(hit as HTMLElement | null)?.className ?? ""}`;
  });
}

// A touch control: at least 44×44 CSS pixels and taken at its centre (after
// the scroll a tap into view would do).
export async function expectTouchTarget(target: Locator, name: string, minimum = { width: 44, height: 44 }): Promise<void> {
  await target.evaluate(element => element.scrollIntoView({ block: "nearest", inline: "nearest" }));
  const box = await target.evaluate(element => { const rect = element.getBoundingClientRect(); return { width: rect.width, height: rect.height }; });
  expect(box.width, `${name} is ${Math.round(box.width)}px wide`).toBeGreaterThanOrEqual(minimum.width - 0.5);
  expect(box.height, `${name} is ${Math.round(box.height)}px tall`).toBeGreaterThanOrEqual(minimum.height - 0.5);
  expect(await centreMiss(target), `${name} at its centre`).toBeNull();
}

// A real tap at the control's centre, where it is on screen now (Playwright's
// tap() would first scroll a pinned control to its static place).
export async function tapCentre(page: Page, target: Locator): Promise<void> {
  const box = await target.boundingBox();
  expect(box, "the control is on screen").not.toBeNull();
  await page.touchscreen.tap(box!.x + box!.width / 2, box!.y + box!.height / 2);
}

// A diff's line-number column as Pierre renders it in its shadow root,
// measured on an added line: the cell's width, the number's font size, the
// digit box and the cell's paddings in `ch` of that font, the digits it
// holds, and the width of the change bar beside it.
export async function diffNumberColumn(page: Page): Promise<{ cellPx: number; fontPx: number; digits: number; boxCh: number; padStartCh: number; padEndCh: number; barPx: number }> {
  const cell = page.locator('[data-column-number][data-line-type="change-addition"]').first();
  await expect(cell).toBeVisible();
  return cell.evaluate(element => {
    const style = getComputedStyle(element);
    const content = element.querySelector<HTMLElement>("[data-line-number-content]") ?? element as HTMLElement;
    const context = document.createElement("canvas").getContext("2d")!;
    context.font = `${style.fontSize} ${style.fontFamily}`;
    const ch = context.measureText("0").width;
    return {
      cellPx: element.getBoundingClientRect().width,
      fontPx: parseFloat(style.fontSize),
      digits: (content.textContent ?? "").trim().length,
      boxCh: content.getBoundingClientRect().width / ch,
      padStartCh: parseFloat(style.paddingLeft) / ch,
      padEndCh: parseFloat(style.paddingRight) / ch,
      barPx: parseFloat(getComputedStyle(element, "::before").width),
    };
  });
}
