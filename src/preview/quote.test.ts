import { describe, expect, test } from "bun:test";

import { formatQuote, formatQuoteSet, parseQuote, QUOTE_SET_BYTES, QUOTE_TEXT_LIMIT, QUOTE_BOUNDARY, quotedPrompt, quotedText, shortenQuoteText, splitQuotedPrompt } from "./quote";

describe("formatQuote", () => {
  test("names the path, line range and element path", () => {
    expect(formatQuote({
      path: "docs/page.html",
      lines: { start: 42, end: 57 },
      elementPath: "main > section.pricing > h2",
      text: "Choose your plan",
    })).toBe("In `docs/page.html` lines 42–57 (`main > section.pricing > h2`):\n> Choose your plan");
  });

  test("a single line says line N", () => {
    expect(formatQuote({ path: "README.md", lines: { start: 3, end: 3 }, text: "Hello" })).toBe("In `README.md` line 3:\n> Hello");
  });

  test("unknown lines and no element path are omitted", () => {
    expect(formatQuote({ path: "README.md", text: "Hello" })).toBe("In `README.md`:\n> Hello");
    expect(formatQuote({ path: "README.md", lines: null, elementPath: "p", text: "Hello" })).toBe("In `README.md` (`p`):\n> Hello");
  });

  test("every line of multi-line text is quoted, blank lines included", () => {
    expect(formatQuote({ path: "a.md", lines: { start: 1, end: 4 }, text: "  First\r\nsecond  \n\n\n\nthird\n" }))
      .toBe("In `a.md` lines 1–4:\n> First\n> second\n>\n> third");
  });

  test("backticks in names keep the code span intact", () => {
    expect(formatQuote({ path: "odd`name.md", elementPath: "`x`", text: "t" })).toBe("In ``odd`name.md`` (`` `x` ``):\n> t");
  });

  test("long text keeps its start and end, marks the omission, and keeps the full line range", () => {
    const text = `START ${"x".repeat(QUOTE_TEXT_LIMIT * 2)} END`;
    const quote = formatQuote({ path: "a.md", lines: { start: 10, end: 400 }, text });
    expect(quote.startsWith("In `a.md` lines 10–400:\n> START x")).toBe(true);
    expect(quote.endsWith("x END")).toBe(true);
    expect(quote).toContain(" … ");
    expect(quote.length).toBeLessThan(QUOTE_TEXT_LIMIT + 100);
  });
});

describe("shortenQuoteText", () => {
  test("short text is unchanged", () => {
    expect(shortenQuoteText("short", false, 10)).toBe("short");
  });

  test("text already cut by its source keeps only its start", () => {
    expect(shortenQuoteText("abcdefghijkl", true, 5)).toBe("abcde …");
    expect(shortenQuoteText("abc", true, 5)).toBe("abc …");
  });

  test("over the limit keeps both ends", () => {
    expect(shortenQuoteText("abcdefghijkl", false, 6)).toBe("abc … jkl");
  });
});

describe("quotedText and pre-shortened quotes", () => {
  test("a stored, already shortened quote is not shortened again", () => {
    const stored = quotedText(`START ${"x".repeat(QUOTE_TEXT_LIMIT * 2)} END`);
    expect(stored.length).toBeGreaterThan(QUOTE_TEXT_LIMIT);
    expect(formatQuote({ path: "a.md", text: stored, shortened: true })).toBe(`In \`a.md\`:\n> ${stored}`);
  });
});

describe("formatQuoteSet", () => {
  test("one element is the single quote", () => {
    expect(formatQuoteSet({ path: "docs/page.html", parts: [{ lines: { start: 7, end: 7 }, elementPath: "h2#plans", text: "Choose your plan" }] }))
      .toBe("In `docs/page.html` line 7 (`h2#plans`):\n> Choose your plan");
  });

  test("several elements name the path once, then each element with its path and lines, in the order given", () => {
    expect(formatQuoteSet({
      path: "docs/page.html",
      parts: [
        { lines: { start: 7, end: 7 }, elementPath: "h2#plans", text: "Choose your plan" },
        { lines: { start: 8, end: 12 }, elementPath: "ul", text: "One\nTwo" },
        { lines: null, elementPath: "div.card", text: "" },
      ],
    })).toBe([
      "In `docs/page.html`, 3 elements:",
      "Element `h2#plans`, line 7:\n> Choose your plan",
      "Element `ul`, lines 8–12:\n> One\n> Two",
      "Element `div.card`:\n>",
    ].join("\n\n"));
  });

  test("long texts are shortened to keep the quote within its byte limit", () => {
    const parts = Array.from({ length: 10 }, (_, index) => ({ elementPath: `p.n${index}`, text: `START${index} ${"日本".repeat(1_000)} END${index}` }));
    const quote = formatQuoteSet({ path: "a.md", parts });
    expect(new TextEncoder().encode(quote).length).toBeLessThanOrEqual(QUOTE_SET_BYTES);
    for (let index = 0; index < 10; index++) {
      expect(quote).toContain(`START${index}`);
      expect(quote).toContain(`END${index}`);
    }
    expect(quote).toContain(" … ");
    expect(quote).not.toContain("not quoted");
    // Within the limit, each element keeps the single quote's length.
    const roomy = formatQuoteSet({ path: "a.md", parts: parts.slice(0, 2) }, Infinity);
    expect(roomy).toContain(quotedText(parts[0]!.text));
  });

  test("elements that cannot fit even shortened are left out with a marker", () => {
    const parts = Array.from({ length: 4 }, (_, index) => ({ elementPath: `${"x".repeat(900)}${index}`, text: "t" }));
    const quote = formatQuoteSet({ path: "a.md", parts }, 2_000);
    expect(new TextEncoder().encode(quote).length).toBeLessThanOrEqual(2_000);
    expect(quote.startsWith("In `a.md`, 4 elements:")).toBe(true);
    expect(quote.endsWith("(2 more elements not quoted: the quote reached its size limit.)")).toBe(true);
  });

  test("already shortened parts are not cut again", () => {
    const stored = quotedText(`START ${"x".repeat(QUOTE_TEXT_LIMIT * 2)} END`);
    const quote = formatQuoteSet({ path: "a.md", parts: [{ text: stored, shortened: true }, { text: "b", shortened: true }] }, Infinity);
    expect(quote).toBe(`In \`a.md\`, 2 elements:\n\nElement:\n> ${stored}\n\nElement:\n> b`);
  });
});

describe("parseQuote", () => {
  test("reads back where a single quote was taken", () => {
    expect(parseQuote(formatQuote({ path: "docs/page.html", lines: { start: 42, end: 57 }, elementPath: "main > section.pricing > h2", text: "Choose\n\nyour plan" })))
      .toEqual({ path: "docs/page.html", lines: { start: 42, end: 57 }, elementPath: "main > section.pricing > h2", elements: null, note: null });
    expect(parseQuote(formatQuote({ path: "README.md", lines: { start: 3, end: 3 }, text: "Hello" })))
      .toEqual({ path: "README.md", lines: { start: 3, end: 3 }, elementPath: null, elements: null, note: null });
    expect(parseQuote(formatQuote({ path: "README.md", text: "" })))
      .toEqual({ path: "README.md", lines: null, elementPath: null, elements: null, note: null });
  });

  test("backticks in the path and element path survive", () => {
    expect(parseQuote(formatQuote({ path: "odd`name.md", elementPath: "`x`", text: "t" })))
      .toMatchObject({ path: "odd`name.md", elementPath: "`x`" });
    expect(parseQuote(formatQuote({ path: " spaced ", text: "t" }))).toMatchObject({ path: " spaced " });
  });

  test("a path or element path with spaces beside backticks reads back unchanged", () => {
    expect(parseQuote(formatQuote({ path: " `a` ", elementPath: " `p` ", text: "t" })))
      .toMatchObject({ path: " `a` ", elementPath: " `p` " });
  });

  test("every mix of spaces, backticks and letters round-trips through a header", () => {
    const pieces = [" ", "`", "``", "a", "\t"];
    const values: string[] = [];
    const build = (prefix: string, depth: number) => {
      if (prefix) values.push(prefix);
      if (depth === 0) return;
      for (const piece of pieces) build(prefix + piece, depth - 1);
    };
    build("", 5);
    for (const value of values) {
      const single = formatQuote({ path: value, lines: { start: 1, end: 1 }, elementPath: value, text: "t" });
      expect(parseQuote(single)).toMatchObject({ path: value, elementPath: value });
      const set = formatQuoteSet({ path: value, parts: [{ elementPath: value, text: "A" }, { elementPath: "p", text: "B" }] });
      expect(parseQuote(set)).toMatchObject({ path: value, elements: 2 });
    }
  });

  test("a file name with line breaks or backslashes keeps the header on one line and reads back whole", () => {
    for (const path of ["odd\nname.md", "two\r\nbreaks\n.md", "back\\slash.md", "literal\\n.md", "end\\"]) {
      const single = formatQuote({ path, lines: { start: 2, end: 3 }, elementPath: "p", text: "Body" });
      expect(single.split("\n")[0]).toMatch(/^In `.*` lines 2–3 \(`p`\):$/);
      expect(parseQuote(single)).toMatchObject({ path, lines: { start: 2, end: 3 }, elementPath: "p" });
      const set = formatQuoteSet({ path, parts: [{ elementPath: "h2", text: "A" }, { elementPath: "p", text: "B" }] });
      expect(set.split("\n")[0]).toMatch(/^In `.*`, 2 elements:$/);
      expect(parseQuote(set)).toMatchObject({ path, elements: 2 });
      expect(splitQuotedPrompt(quotedPrompt("Look", [single, set]))).toEqual({ text: "Look", quotes: [single, set] });
    }
  });

  test("an element path with line breaks or backslashes keeps the header on one line and reads back whole", () => {
    for (const elementPath of ["p#odd\nid", "div#a\r\nb > p", "p#back\\slash", "p#literal\\n"]) {
      const single = formatQuote({ path: "a.html", lines: { start: 2, end: 2 }, elementPath, text: "Body" });
      expect(single.split("\n")[0]).toMatch(/^In `a\.html` line 2 \(`.*`\):$/);
      expect(parseQuote(single)).toMatchObject({ path: "a.html", elementPath });
      const set = formatQuoteSet({ path: "a.html", parts: [{ elementPath, lines: { start: 2, end: 2 }, text: "A" }, { elementPath: "p", text: "B" }] });
      expect(set.split("\n\n")[1]!.split("\n")[0]).toMatch(/^Element `.*`, line 2:$/);
      expect(parseQuote(set)).toMatchObject({ path: "a.html", elements: 2 });
      expect(splitQuotedPrompt(quotedPrompt("Look", [single, set]))).toEqual({ text: "Look", quotes: [single, set] });
    }
  });

  test("reads a combined quote's element count, also with elements left out", () => {
    const parts = [{ lines: { start: 7, end: 7 }, elementPath: "h2", text: "A" }, { lines: null, elementPath: "div.card", text: "" }, { text: "C" }];
    expect(parseQuote(formatQuoteSet({ path: "p.html", parts }))).toEqual({ path: "p.html", lines: null, elementPath: null, elements: 3, note: null });
    const many = Array.from({ length: 4 }, (_, index) => ({ elementPath: `${"x".repeat(900)}${index}`, text: "t" }));
    expect(parseQuote(formatQuoteSet({ path: "a.md", parts: many }, 2_000))).toMatchObject({ elements: 4 });
  });

  test("a note after the quote is read with it", () => {
    expect(parseQuote("In `a.md` line 5 (`p`):\n> Second\n\nNote two")).toMatchObject({ path: "a.md", note: "Note two" });
  });

  test("text that is not a quote is refused", () => {
    for (const text of ["", "Hello", "In `a.md`:", "In `a.md`:\nnot quoted", "In a.md:\n> x", "In `a.md` lines 3:\n> x", "In `a.md`, 2 elements:\n\nElement:\n> one"]) {
      expect(parseQuote(text)).toBeNull();
    }
  });
});

describe("quotedPrompt and splitQuotedPrompt", () => {
  const single = formatQuote({ path: "docs/page.html", lines: { start: 8, end: 8 }, elementPath: "p#lede", text: "Plans for every team." });
  const set = formatQuoteSet({ path: "docs/page.html", parts: [{ lines: { start: 7, end: 7 }, elementPath: "h2", text: "Choose" }, { lines: { start: 9, end: 12 }, elementPath: "ul", text: "One\n\nTwo" }] });
  const reviewed = `${formatQuote({ path: "notes.md", lines: { start: 5, end: 5 }, elementPath: "p", text: "Second" })}\n\nMake this shorter.\n\nAnd friendlier.`;

  test("the quotes follow the user's words, in the order added", () => {
    expect(quotedPrompt("Please fix these:\n", [single, set])).toBe(`Please fix these:\n\n${QUOTE_BOUNDARY}\n${single}\n\n${QUOTE_BOUNDARY}\n${set}`);
  });

  test("without typed text the prompt is only the quotes", () => {
    expect(quotedPrompt("  \n", [single])).toBe(`${QUOTE_BOUNDARY}\n${single}`);
  });

  test("without quotes the text is sent exactly as typed", () => {
    expect(quotedPrompt("  hello \n", [])).toBe("  hello \n");
  });

  test("round trip: the prompt splits back into the user's words and each quote", () => {
    for (const [text, quotes] of [
      ["Please fix these:", [single, set, reviewed]],
      ["", [reviewed, single]],
      ["Line one\n\n> my own block quote\n\nIn the end", [set]],
      ["Just text", []],
    ] as const) {
      expect(splitQuotedPrompt(quotedPrompt(text, quotes))).toEqual({ text, quotes: [...quotes] });
    }
  });

  test("round trip: a combined quote's note may start with a line that reads like an element line", () => {
    for (const note of ["Element:\nthe heading is wrong", "Element:\n> as quoted here", "Element `h2`, line 7:\n> Choose"]) {
      const commented = `${set}\n\n${note}`;
      expect(parseQuote(commented)).toMatchObject({ elements: 2, note });
      expect(splitQuotedPrompt(quotedPrompt("Fix", [commented, single]))).toEqual({ text: "Fix", quotes: [commented, single] });
    }
  });

  test("a combined quote's note may start with a line that reads like the omission line", () => {
    const note = "(1 more element not quoted: the quote reached its size limit.)\nthat is what the agent saw";
    const commented = `${set}\n\n${note}`;
    expect(parseQuote(commented)).toMatchObject({ elements: 2, note });
    expect(splitQuotedPrompt(quotedPrompt("Fix", [commented]))).toEqual({ text: "Fix", quotes: [commented] });
  });

  test("round trip: a pasted quote in the typed text or in a note stays where it was written", () => {
    const pasted = "In `other.md` line 2 (`p`):\n> pasted";
    const note = `${single}\n\nCompare with:\n\n${pasted}\n\nThanks`;
    for (const [text, quotes] of [
      [`See this:\n\n${pasted}`, [single]],
      [`See this:\n\n${pasted}`, []],
      [pasted, []],
      ["Fix", [note, set]],
      ["", [note]],
    ] as const) {
      expect(splitQuotedPrompt(quotedPrompt(text, quotes))).toEqual({ text, quotes: [...quotes] });
    }
    expect(parseQuote(note)).toMatchObject({ path: "docs/page.html", note: `Compare with:\n\n${pasted}\n\nThanks` });
  });

  test("round trip: the quote boundary written as text is kept as text", () => {
    const boundary = QUOTE_BOUNDARY;
    for (const [text, quotes] of [
      [`${boundary}\nnot a quote`, []],
      [`a\n\\${boundary}\nb`, [single]],
      ["Fix", [`${single}\n\n${boundary}\n\\\\${boundary}`]],
      [`\\${boundary}\nnot a quote`, []],
      [`${boundary}\n${single}`, []],
      [`\\${boundary}\n${single}`, []],
      [`Intro\n\\\\${boundary}\n${single}\n\n${boundary}`, []],
    ] as const) {
      expect(splitQuotedPrompt(quotedPrompt(text, quotes))).toEqual({ text, quotes: [...quotes] });
    }
  });

  test("a boundary line typed straight to the agent, with no quote after it, stays text", () => {
    const boundary = QUOTE_BOUNDARY;
    for (const prompt of [
      `${boundary}\nplease keep this prose`,
      `Intro\n\n${boundary}\nIn \`a.md\` there is a typo`,
      `${boundary}`,
      `${boundary}\n${boundary}\nstill prose`,
    ]) expect(splitQuotedPrompt(prompt)).toEqual({ text: prompt, quotes: [] });
    // A stray boundary before a real one stays with the text before it.
    expect(splitQuotedPrompt(`Look\n${boundary}\nprose\n\n${boundary}\n${single}`)).toEqual({ text: `Look\n${boundary}\nprose`, quotes: [single] });
    // One after a quote stays in that quote's text (its note).
    expect(splitQuotedPrompt(`${boundary}\n${single}\n\n${boundary}\nprose`)).toEqual({ text: "", quotes: [`${single}\n\n${boundary}\nprose`] });
  });

  test("a message typed straight to the agent with an escaped-looking boundary line and no quote reads back unchanged", () => {
    const boundary = QUOTE_BOUNDARY;
    for (const prompt of [`\\${boundary}`, `Intro\n\\${boundary}\nmore`, `\\\\${boundary}\nprose\n${boundary}`]) {
      expect(splitQuotedPrompt(prompt)).toEqual({ text: prompt, quotes: [] });
    }
  });

  test("a message without a quote is all text", () => {
    expect(splitQuotedPrompt("In `a.md` there is a typo")).toEqual({ text: "In `a.md` there is a typo", quotes: [] });
    expect(splitQuotedPrompt("Look:\nIn `a.md`:\n> mid-paragraph")).toEqual({ text: "Look:\nIn `a.md`:\n> mid-paragraph", quotes: [] });
  });
});
