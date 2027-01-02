// The one look of a line that goes on past an edge, in Chat, a document, Source
// and a diff: a hairline at the cut, over the fade.

import { expect, type Locator, type Page } from "@playwright/test";

import { paintedColour } from "./foldable-helpers";

/** The line is at the block's right edge. */
export async function expectLineAtCut(page: Page, block: Locator, up?: number): Promise<void> {
  expect(await cutColour(page, block, up)).toBe(await lineColour(page));
}

/** What is painted at the block's right edge, `up` px above its bottom: clear of its text, its round corner, or a scrollbar's room. */
async function cutColour(page: Page, block: Locator, up = 9): Promise<string> {
  await block.evaluate(element => element.scrollIntoView({ block: "center" }));
  const point = await block.evaluate((element, up) => {
    const box = element.getBoundingClientRect();
    return { x: Math.round(box.right - parseFloat(getComputedStyle(element).borderRightWidth)) - 1, y: Math.floor(Math.min(box.top + element.clientTop + element.clientHeight, innerHeight) - up) };
  }, up);
  // Chat's cue is a scroll-driven animation, which "disabled" would take away.
  return paintedColour(page, point.x, point.y, "allow");
}

/** `--overflow-line-color` as the browser computes it. */
function lineColour(page: Page): Promise<string> {
  return page.evaluate(() => {
    const probe = document.body.appendChild(document.createElement("i"));
    probe.style.color = "var(--overflow-line-color)";
    const colour = getComputedStyle(probe).color;
    probe.remove();
    return colour;
  });
}
