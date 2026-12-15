import { describe, expect, test } from "bun:test";

import { formatQuote, QUOTE_TEXT_LIMIT, quotedText, shortenQuoteText } from "./quote";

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
