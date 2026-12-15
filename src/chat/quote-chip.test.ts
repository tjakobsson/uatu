import { describe, expect, test } from "bun:test";

import { formatQuote, formatQuoteSet } from "../preview/quote";
import { attachmentCountLabel, quoteChipLabel } from "./quote-chip";

describe("quoteChipLabel", () => {
  test("names the file and the lines with the element path", () => {
    expect(quoteChipLabel(formatQuote({ path: "docs/page.html", lines: { start: 42, end: 57 }, elementPath: "main > h2", text: "x" })))
      .toEqual({ file: "page.html", path: "docs/page.html", place: "lines 42–57 (main > h2)", note: false, name: "Quote from page.html, lines 42–57 (main > h2)" });
  });

  test("a quote with only an element path, or with neither, names what it has", () => {
    expect(quoteChipLabel(formatQuote({ path: "a.md", elementPath: "p", text: "x" })).name).toBe("Quote from a.md, p");
    expect(quoteChipLabel(formatQuote({ path: "a.md", lines: { start: 3, end: 3 }, text: "x" })).name).toBe("Quote from a.md, line 3");
    expect(quoteChipLabel(formatQuote({ path: "a.md", text: "x" })).name).toBe("Quote from a.md");
  });

  test("a set names its element count; a review comment says it has a note", () => {
    const set = formatQuoteSet({ path: "d/p.html", parts: [{ elementPath: "h2", text: "a" }, { elementPath: "p", text: "b" }] });
    expect(quoteChipLabel(set).name).toBe("Quote from p.html, 2 elements");
    expect(quoteChipLabel(`${set}\n\nAlign these`).name).toBe("Quote from p.html, 2 elements, with note");
  });

  test("text that is not a quote is still a chip", () => {
    expect(quoteChipLabel("loose text").name).toBe("Quote");
  });
});

describe("attachmentCountLabel", () => {
  test("names images and quotes separately", () => {
    expect(attachmentCountLabel(2, 0)).toBe("2 images");
    expect(attachmentCountLabel(1, 2)).toBe("1 image, 2 quotes");
    expect(attachmentCountLabel(0, 1)).toBe("1 quote");
  });
});
