import { describe, expect, test } from "bun:test";
import path from "node:path";

import { contrast, lightDark } from "../../tests/contrast";
import { DIFF_THEMES } from "./diff-view";

// Syntax colours come from vendored themes and sit on backgrounds the app
// chooses, so an upgrade of one or a retune of the other can make code
// unreadable without any test noticing. Every pair is computed here.

const root = path.resolve(import.meta.dir, "../..");
const read = (file: string) => Bun.file(path.join(root, file)).text();
const AA = 4.5;
const long = (hex: string) => (hex.length === 4 ? `#${[...hex.slice(1)].map(digit => digit + digit).join("")}` : hex.slice(0, 7)).toLowerCase();

function failures(pairs: Iterable<[string, string, string]>): string[] {
  const low: string[] = [];
  for (const [name, color, background] of pairs) {
    const ratio = contrast(color, background);
    if (ratio < AA) low.push(`${name}: ${color} on ${background} is ${ratio.toFixed(2)}:1`);
  }
  return low;
}

describe("diff syntax contrast", () => {
  const overrides = {
    "diff-context-bg": "bg-context",
    "diff-added-bg": "bg-addition",
    "diff-deleted-bg": "bg-deletion",
    "diff-added-word-bg": "bg-addition-emphasis",
    "diff-deleted-word-bg": "bg-deletion-emphasis",
  };

  test("Pierre paints its rows with the app's opaque tokens", async () => {
    const [css, pierre] = [await read("src/styles.css"), await read("node_modules/@pierre/diffs/dist/style.js")];
    for (const [token, name] of Object.entries(overrides)) {
      expect(css).toContain(`--diffs-${name}-override: var(--${token});`);
      expect(pierre).toContain(`--diffs-${name}:var(--diffs-${name}-override,`);
    }
    // ROW_COLORS_CSS turns Pierre's dilution off; diff-view.e2e.ts checks the
    // painted result.
    expect(pierre).toContain("--mix-light");
  });

  test.each([["light", 0], ["dark", 1]] as const)("every token of the %s theme reads at 4.5:1 on every row background", async (mode, at) => {
    const css = await read("src/styles.css");
    const { resolveTheme } = await import("@pierre/diffs");
    const theme = await resolveTheme(DIFF_THEMES[mode]) as unknown as { bg: string; fg: string; textmate: { settings: { scope?: string | string[]; settings: { foreground?: string; background?: string } }[] } };
    const backgrounds = [long(theme.bg), ...Object.keys(overrides).map(token => lightDark(css, token)[at])];
    const tokens = [{ scope: "default", settings: { foreground: theme.fg } }, ...theme.textmate.settings]
      // `carriage-return` paints a visible ^M, which no grammar here emits.
      .filter(({ scope, settings }) => settings.foreground && scope !== "carriage-return");
    expect(tokens.length).toBeGreaterThan(20);
    const pairs = tokens.flatMap(({ scope, settings }) =>
      // A token with a background of its own is painted on that one.
      (settings.background ? [long(settings.background)] : backgrounds)
        .map(background => [String(scope), long(settings.foreground!), background] as [string, string, string]));
    expect(failures(pairs)).toEqual([]);
  });

  test("line numbers and the +/- counters read at 4.5:1", async () => {
    const css = await read("src/styles.css");
    for (const at of [0, 1] as const) {
      expect(failures([
        ["added number", lightDark(css, "diffs-fg-number-addition-override")[at], lightDark(css, "diff-added-bg")[at]],
        ["deleted number", lightDark(css, "diffs-fg-number-deletion-override")[at], lightDark(css, "diff-deleted-bg")[at]],
        ["added counter", lightDark(css, "success-strong")[at], lightDark(css, "surface")[at]],
        ["updated chip", lightDark(css, "success-strong")[at], lightDark(css, "diff-added-bg")[at]],
        ["removed counter", lightDark(css, "danger")[at], lightDark(css, "surface")[at]],
      ])).toEqual([]);
    }
    const counter = (name: string) => css.match(new RegExp(`\\.file-facts-${name} \\{[^}]*?color: var\\(--([a-z-]+)\\)`))?.[1];
    expect([counter("added"), counter("removed")]).toEqual(["success-strong", "danger"]);
  });
});

describe("code block syntax contrast", () => {
  type Rule = { color?: string; background?: string };

  // The colours a stylesheet gives each highlight.js selector.
  function hljsRules(css: string, at: 0 | 1): Map<string, Rule> {
    const rules = new Map<string, Rule>();
    for (const [, selectors, body] of css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const value = (property: string) => {
        const found = body!.match(new RegExp(`(?:^|[;\\s])${property}:\\s*(?:light-dark\\((#\\w+), (#\\w+)\\)|(#\\w+))`));
        return found && long(found[3] ?? found[at + 1]!);
      };
      for (const selector of selectors!.split(",").map(part => part.trim())) {
        if (!selector.startsWith(".hljs")) continue;
        const color = value("color");
        const background = value("background(?:-color)?");
        rules.set(selector, { ...rules.get(selector), ...(color && { color }), ...(background && { background }) });
      }
    }
    return rules;
  }

  test.each([["light", 0], ["dark", 1]] as const)("every %s token reads at 4.5:1 on the surfaces code sits on", async (mode, at) => {
    const css = await read("src/styles.css");
    const theme = hljsRules(await read(`node_modules/highlight.js/styles/github${mode === "dark" ? "-dark" : ""}.css`), at);
    for (const [selector, rule] of hljsRules(css, at)) theme.set(selector, { ...theme.get(selector), ...rule });
    const markdown = await read(`node_modules/github-markdown-css/github-markdown-${mode}.css`);
    const block = markdown.match(/\.markdown-body pre \{[^}]*background-color: (#\w{6})/)![1]!;
    const surfaces = [block, lightDark(css, "surface")[at], lightDark(css, "surface-muted")[at], lightDark(css, "surface-raised")[at]];
    expect(theme.size).toBeGreaterThan(30);
    const pairs: [string, string, string][] = [];
    for (const [selector, { color, background }] of theme) {
      if (!color) continue;
      // `.hljs` itself names a background a Markdown block does not use.
      for (const surface of background && selector !== ".hljs" ? [background] : surfaces) pairs.push([selector, color, surface]);
    }
    expect(failures(pairs)).toEqual([]);
  });
});
