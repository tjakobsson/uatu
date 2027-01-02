import { expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { renderedBlocks, sourceStops } from "./source-stops";

test("a heading that can be folded away helps to match lines and is no stop", () => {
  const { document } = parseHTML("<main><h2>One</h2><details><summary>More</summary><h2>Folded</h2><p>Text</p></details><h2>Two</h2></main>");
  const lines = ["## One", "", "<details><summary>More</summary>", "", "## Folded", "", "Text", "", "</details>", "", "## Two"];
  const stops = sourceStops("markdown", lines, renderedBlocks(document.querySelector("main")!));
  expect(stops.map(({ line, element }) => [line, element.textContent])).toEqual([[1, "One"], [11, "Two"]]);
});
