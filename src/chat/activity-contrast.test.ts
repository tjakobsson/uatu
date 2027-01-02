import { describe, expect, test } from "bun:test";
import path from "node:path";

import { contrast, lightDark } from "../../tests/contrast";

// The activity chrome's colour is chosen for contrast, and a retune of one
// theme's value would silently undo it. Hold the ratio here, against every
// surface the chrome sits on, so the stylesheet cannot drift below it.

describe("activity chrome contrast", () => {
  test("--chat-activity-fg reads at 7:1 or better on both surfaces in both themes, and stays quieter than prose", async () => {
    const css = await Bun.file(path.resolve(import.meta.dir, "../styles.css")).text();
    const chrome = lightDark(css, "chat-activity-fg");
    const subtle = lightDark(css, "text-subtle");
    const strong = lightDark(css, "text-strong");
    const surfaces = [lightDark(css, "surface"), lightDark(css, "surface-raised")];
    for (const theme of [0, 1] as const) {
      for (const surface of surfaces) {
        expect(contrast(chrome[theme], surface[theme])).toBeGreaterThanOrEqual(7);
        // Stronger than the secondary-label colour, quieter than prose.
        expect(contrast(chrome[theme], surface[theme])).toBeGreaterThan(contrast(subtle[theme], surface[theme]));
        expect(contrast(chrome[theme], surface[theme])).toBeLessThan(contrast(strong[theme], surface[theme]));
      }
    }
  });

  test("the shell block and the ansi classes draw only from the terminal variables", async () => {
    const css = await Bun.file(path.resolve(import.meta.dir, "../styles.css")).text();
    const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)];
    const rule = rules.find(match => match[1]!.split(",").map(selector => selector.trim()).includes(".chat-activity pre.chat-tool-terminal"));
    expect(rule).toBeDefined();
    expect(rule![1]!.split(",").map(selector => selector.trim())).toContain(".chat-shell-output pre.chat-tool-terminal");
    const block = rule![2]!;
    expect(block).toContain("font-family: var(--terminal-font-family)");
    expect(block).toContain("background: var(--terminal-bg)");
    expect(block).toContain("color: var(--terminal-fg)");
    expect(block).toContain("white-space: pre");
    const ansiRules = css.match(/^\.ansi-[^\n]*$/gm) ?? [];
    expect(ansiRules.length).toBeGreaterThanOrEqual(34);
    for (const rule of ansiRules) expect(rule).not.toMatch(/#[0-9a-fA-F]{3,6}/);
    for (let index = 0; index < 16; index += 1) {
      expect(css).toContain(`.ansi-fg-${index}`);
      expect(css).toContain(`.ansi-bg-${index}`);
    }
  });
});
