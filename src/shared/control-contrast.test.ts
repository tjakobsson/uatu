import { expect, test } from "bun:test";
import path from "node:path";

import { contrast, lightDark } from "../../tests/contrast";

const read = (file: string) => Bun.file(path.resolve(import.meta.dir, "..", file)).text();
const THUMB = "#ffffff";

// A control's state is told by its shape, not by the colour of its text alone:
// the edge of the selected segment and the track of a switch that is off.
for (const file of ["styles.css", "hub/pages.ts"]) {
  test(`${file} tells a control's state at 3:1 against every surface, in both themes`, async () => {
    const css = await read(file);
    const edge = lightDark(css, "control-edge");
    expect(edge).toEqual(lightDark(await read("styles.css"), "control-edge"));
    for (const surface of ["surface", "surface-raised", "surface-subtle", "surface-muted"]) {
      const colours = lightDark(css, surface);
      for (const theme of [0, 1] as const) expect(contrast(edge[theme], colours[theme]), `${surface}, theme ${theme}`).toBeGreaterThanOrEqual(3);
    }
    for (const theme of [0, 1] as const) expect(contrast(edge[theme], THUMB), `thumb, theme ${theme}`).toBeGreaterThanOrEqual(3);
  });
}

test("every selected segment and both switches are drawn with that colour", async () => {
  const css = await read("styles.css");
  expect(css).toContain("--segment-selected-shadow: 0 0 0 1px var(--control-edge)");
  // Wherever the selected look's fill is used, its edge is too, or an edge of its own.
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*background: var\(--segment-selected-bg\)[^{}]*)\}/g)];
  expect(rules.length).toBeGreaterThan(4);
  for (const [, selector, body] of rules) expect(body, selector!.trim()).toMatch(/var\(--segment-selected-shadow\)|border-color: var\(--accent\)/);
  expect(css).toMatch(/\.follow-switch-track \{[^}]*background: var\(--control-edge\)/);
  expect(await read("hub/pages.ts")).toMatch(/\.personal-chat-switch input::before \{[^}]*background: var\(--control-edge\)/);
});
