// Measurements of a diff as Pierre renders it, shared by the diff suites.

import type { Page } from "@playwright/test";

import { expect } from "./fixtures";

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
