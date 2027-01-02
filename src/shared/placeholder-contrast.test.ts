import { expect, test } from "bun:test";
import path from "node:path";

import { contrast, lightDark } from "../../tests/contrast";

const read = (file: string) => Bun.file(path.resolve(import.meta.dir, "..", file)).text();

// One colour for every field: a rule of a component's own would be the way
// back to the unreadable one.
for (const file of ["styles.css", "hub/pages.ts"]) {
  test(`${file} draws every placeholder in one colour that reads at 4.5:1`, async () => {
    const css = await read(file);
    const rules = [...css.matchAll(/([^{}\n]*::placeholder[^{}]*)\{([^{}]*)\}/g)];
    expect(rules).toHaveLength(1);
    expect(rules[0]![2]).toContain("color: var(--placeholder-text)");
    expect(rules[0]![2]).toContain("opacity: 1");
    expect(css).toContain("--placeholder-text: var(--text-subtle);");
    const text = lightDark(css, "text-subtle");
    const surfaces = [...css.matchAll(/--(surface[a-z-]*): light-dark\(#/g)].map(match => match[1]!);
    expect(surfaces.length).toBeGreaterThan(0);
    for (const surface of surfaces) {
      const colours = lightDark(css, surface);
      for (const theme of [0, 1] as const) expect(contrast(text[theme], colours[theme]), `${surface}, theme ${theme}`).toBeGreaterThanOrEqual(4.5);
    }
  });
}
