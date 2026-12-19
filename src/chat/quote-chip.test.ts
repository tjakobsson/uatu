import { describe, expect, test } from "bun:test";

import { formatQuote, formatQuoteSet } from "../preview/quote";
import { attachmentCountLabel, quoteChipLabel, quoteChipMarkup, shortenElementPath, shortenMiddle } from "./quote-chip";

describe("quoteChipLabel", () => {
  test("names the file and the lines with the element path", () => {
    expect(quoteChipLabel(formatQuote({ path: "docs/page.html", lines: { start: 42, end: 57 }, elementPath: "main > h2", text: "x" })))
      .toEqual({
        file: "page.html", path: "docs/page.html", place: "lines 42–57 (main > h2)",
        shortFile: "page.html", shortPlace: "lines 42–57 (main > h2)",
        note: false, name: "Quote from page.html, lines 42–57 (main > h2)",
      });
  });

  test("a long file name and element path shorten in the middle; the name keeps both whole", () => {
    const elementPath = "html > body > main > section.pricing > div.card > h2.title";
    const label = quoteChipLabel(`${formatQuote({ path: "docs/a-very-long-generated-report-name-2026.html", lines: { start: 4, end: 9 }, elementPath, text: "x" })}\n\nFix this`);
    expect(label.shortFile).toBe("a-very-long-ge…ame-2026.html");
    expect(label.shortPlace).toBe("lines 4–9 (html > body > … > h2.title)");
    expect(label.note).toBe(true);
    expect(label.name).toBe(`Quote from a-very-long-generated-report-name-2026.html, lines 4–9 (${elementPath}), with note`);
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

describe("shortening", () => {
  test("shortenMiddle keeps the start and end", () => {
    expect(shortenMiddle("short.md", 28)).toBe("short.md");
    expect(shortenMiddle("abcdefghij", 5)).toBe("ab…ij");
    expect(Array.from(shortenMiddle("x".repeat(100), 28))).toHaveLength(28);
  });

  test("shortenElementPath keeps the first and last steps", () => {
    expect(shortenElementPath("main > h2", 28)).toBe("main > h2");
    expect(shortenElementPath("html > body > main > section.pricing > h2", 28)).toBe("html > body > main > … > h2");
    expect(shortenElementPath("section.a-really-long-class-name > p", 20)).toBe("… > p");
    expect(shortenElementPath("div.an-extremely-long-single-step-name", 20)).toBe("div.an-ext…step-name");
    for (const path of ["a > b > c > d > e > f > g > h > i > j", "section.x > div.yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy"]) {
      expect(Array.from(shortenElementPath(path, 20)).length).toBeLessThanOrEqual(20);
    }
  });
});

describe("quoteChipMarkup", () => {
  test("puts the file on one line and the place with its note on the next", () => {
    const quote = `${formatQuote({ path: "d/p.html", lines: { start: 3, end: 3 }, elementPath: "p", text: "x" })}\n\nA note`;
    const host = quoteChipMarkup(quote);
    expect(host).toContain(`<span class="chat-quote-chip-file">p.html</span><span class="chat-quote-chip-detail"><span class="chat-quote-chip-place">line 3 (p)</span><span class="chat-quote-chip-note">· with note</span></span>`);
    expect(host).toContain(`title="Quote from d/p.html, line 3 (p), with note"`);
    expect(quoteChipMarkup(formatQuote({ path: "a.md", text: "x" }))).not.toContain("chat-quote-chip-detail");
  });

  test("a path with $ patterns keeps them in the title", () => {
    expect(quoteChipMarkup(formatQuote({ path: "docs/$'price/$$a.md", text: "x" }))).toContain(`title="Quote from docs/$&#39;price/$$a.md"`);
  });
});

describe("attachmentCountLabel", () => {
  test("names images and quotes separately", () => {
    expect(attachmentCountLabel(2, 0)).toBe("2 images");
    expect(attachmentCountLabel(1, 2)).toBe("1 image, 2 quotes");
    expect(attachmentCountLabel(0, 1)).toBe("1 quote");
  });
});
