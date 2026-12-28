import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { REVIEW_COMMENT_MAX_ANCHORS, REVIEW_COMMENT_MAX_BYTES, reviewAnchors, type ReviewComment } from "../shared/review-comments";
import { formatQuote, formatQuoteSet, QUOTE_TEXT_LIMIT, quotedPrompt, splitQuotedPrompt } from "./quote";
import {
  htmlSourceTextAt, inDocumentOrder, outdatedAnchors, pinnedComment, quoteAppearsIn, refusalMessage, renderedTextAt, REVIEW_NOTE_RESERVE_BYTES,
  reviewQuotes, reviewSections,
} from "./review-model";

const comment = (id: string, path: string, start: number | null, quote = id, note = ""): ReviewComment => ({
  id, path, quote, note, updatedAt: 1, ...(start === null ? {} : { lines: { start, end: start + 1 } }),
});

describe("review order", () => {
  test("document order is by first line, unlined last, ties keep pinning order", () => {
    const list = [comment("c", "a.md", 9), comment("x", "a.md", null), comment("a", "a.md", 2), comment("b", "a.md", 2)];
    expect(inDocumentOrder(list).map(item => item.id)).toEqual(["a", "b", "c", "x"]);
  });

  test("the shown document's comments come first, in document order; the other files follow by path", () => {
    const list = [comment("1", "z.md", 1), comment("2", "b.md", 5), comment("3", "m.md", 9), comment("4", "b.md", 1), comment("5", "m.md", 2)];
    const sections = reviewSections(list, "m.md");
    expect(sections.shown.map(item => item.id)).toEqual(["5", "3"]);
    expect(sections.others.map(group => [group.path, group.comments.map(item => item.id)])).toEqual([["b.md", ["4", "2"]], ["z.md", ["1"]]]);
  });

  test("with no comment on the shown document, or none shown, every file is another file", () => {
    const list = [comment("1", "z.md", 1), comment("2", "b.md", 1)];
    expect(reviewSections(list, "m.md")).toEqual({ shown: [], others: [{ path: "b.md", comments: [list[1]!] }, { path: "z.md", comments: [list[0]!] }] });
    expect(reviewSections(list, null).others.map(group => group.path)).toEqual(["b.md", "z.md"]);
    expect(reviewSections([], "m.md")).toEqual({ shown: [], others: [] });
  });
});

describe("reviewQuotes", () => {
  test("a comment on several elements becomes one combined quote followed by its note", () => {
    const multi: ReviewComment = {
      ...comment("m", "docs/page.html", 7, "Choose your plan", "Make these consistent."),
      elementPath: "h2#plans",
      moreAnchors: [{ lines: { start: 12, end: 12 }, elementPath: "p#lede", quote: "Plans for every team." }],
    };
    expect(reviewQuotes([multi, comment("1", "docs/page.html", 1, "Title", "")], "docs/page.html")).toEqual([
      "In `docs/page.html` lines 1–2:\n> Title",
      [
        "In `docs/page.html`, 2 elements:",
        "Element `h2#plans`, lines 7–8:\n> Choose your plan",
        "Element `p#lede`, line 12:\n> Plans for every team.",
        "Make these consistent.",
      ].join("\n\n"),
    ]);
  });

  test("sends only the shown document's comments", () => {
    const list = [comment("1", "docs/a.md", 3, "Kept here", "Note a"), comment("2", "docs/b.md", 1, "Other file", "Note b")];
    expect(reviewQuotes(list, "docs/a.md")).toEqual(["In `docs/a.md` lines 3–4:\n> Kept here\n\nNote a"]);
    expect(reviewQuotes(list, "docs/c.md")).toEqual([]);
  });

  test("lists every quote followed by its note, in document order", () => {
    const list = [
      { ...comment("2", "docs/a.md", 10, "Second paragraph.", "Shorten this."), elementPath: "p" },
      comment("1", "docs/a.md", 1, "Title", "  Rename  "),
      comment("3", "docs/a.md", null, "Loose", ""),
    ];
    const quotes = reviewQuotes(list, "docs/a.md");
    expect(quotes).toEqual([
      "In `docs/a.md` lines 1–2:\n> Title\n\nRename",
      "In `docs/a.md` lines 10–11 (`p`):\n> Second paragraph.\n\nShorten this.",
      "In `docs/a.md`:\n> Loose",
    ]);
    // Sent after the user's words, each comment reads back as its own quote.
    expect(splitQuotedPrompt(quotedPrompt("See my review.", quotes))).toEqual({ text: "See my review.", quotes });
  });
});

describe("pinned comments", () => {
  test("one quote pins a comment with one anchor in its own fields", () => {
    expect(pinnedComment({ path: "a.md", parts: [{ lines: { start: 3, end: 4 }, elementPath: "p", text: "  Hello\n" }] }, "c1", 7))
      .toEqual({ id: "c1", path: "a.md", lines: { start: 3, end: 4 }, elementPath: "p", quote: "Hello", note: "", updatedAt: 7 });
    // A selection without lines or element path.
    expect(pinnedComment({ path: "a.md", parts: [{ lines: null, elementPath: null, text: "Hi" }] }, "c2", 7))
      .toEqual({ id: "c2", path: "a.md", quote: "Hi", note: "", updatedAt: 7 });
  });

  test("a set pins one comment: its first element in the comment's fields, the others in moreAnchors", () => {
    const comment = pinnedComment({
      path: "page.html",
      parts: [
        { lines: { start: 7, end: 7 }, elementPath: "h2#plans", text: "Choose your plan" },
        { lines: { start: 8, end: 8 }, elementPath: "p#lede", text: "Plans for every team." },
        { lines: null, elementPath: "div", text: "Footer" },
      ],
    }, "c1", 7);
    expect(comment).toEqual({
      id: "c1", path: "page.html", lines: { start: 7, end: 7 }, elementPath: "h2#plans", quote: "Choose your plan",
      moreAnchors: [{ lines: { start: 8, end: 8 }, elementPath: "p#lede", quote: "Plans for every team." }, { elementPath: "div", quote: "Footer" }],
      note: "", updatedAt: 7,
    });
    expect(reviewAnchors(comment).map(anchor => anchor.quote)).toEqual(["Choose your plan", "Plans for every team.", "Footer"]);
  });

  test("long quotes are shortened until the comment leaves room for its note", () => {
    const parts = Array.from({ length: REVIEW_COMMENT_MAX_ANCHORS + 2 }, (_, index) => ({ elementPath: `p.n${index}`, lines: { start: index + 1, end: index + 1 }, text: `START ${"x".repeat(2_000)} END` }));
    const comment = pinnedComment({ path: "a.md", parts }, "c1", 7);
    expect(reviewAnchors(comment)).toHaveLength(REVIEW_COMMENT_MAX_ANCHORS);
    expect(new TextEncoder().encode(JSON.stringify(comment)).length).toBeLessThanOrEqual(REVIEW_COMMENT_MAX_BYTES - REVIEW_NOTE_RESERVE_BYTES);
    for (const anchor of reviewAnchors(comment)) expect(quoteAppearsIn(anchor.quote, parts[0]!.text)).toBe(true);
    // A single short-enough quote keeps the quote length limit.
    const single = pinnedComment({ path: "a.md", parts: [{ text: "y".repeat(QUOTE_TEXT_LIMIT + 10) }] }, "c2", 7);
    expect(single.quote.length).toBe(QUOTE_TEXT_LIMIT + " … ".length);
  });
});

describe("outdated detection", () => {
  test("each anchor of a comment is checked at its own lines", () => {
    const multi: ReviewComment = { ...comment("m", "a.md", 1, "Alpha"), moreAnchors: [{ lines: { start: 5, end: 5 }, quote: "Beta" }, { lines: { start: 9, end: 9 }, quote: "Gamma" }] };
    const text: Record<number, string> = { 1: "Alpha here", 5: "Bet rewritten", 9: "Gamma" };
    expect(outdatedAnchors(multi, lines => text[lines?.start ?? 0] ?? "")).toEqual([1]);
    expect(outdatedAnchors(comment("s", "a.md", 1, "Alpha"), () => "Alpha")).toEqual([]);
  });

  test("a quote appears across whitespace differences, and a shortened one by its parts", () => {
    expect(quoteAppearsIn("First paragraph line one continues", "First paragraph line one\ncontinues on line four.")).toBe(true);
    expect(quoteAppearsIn("Start … end", "Start of a long text and its end")).toBe(true);
    expect(quoteAppearsIn("Cut short …", "Cut short here")).toBe(true);
    expect(quoteAppearsIn("Removed sentence", "Something else")).toBe(false);
  });

  test("rendered text at lines takes overlapping outer elements only", () => {
    const elements = [
      { lines: { start: 1, end: 1 }, text: "Heading", nested: false },
      { lines: { start: 3, end: 6 }, text: "List one two", nested: false },
      { lines: { start: 4, end: 4 }, text: "one", nested: true },
      { lines: { start: 8, end: 8 }, text: "Tail", nested: false },
    ];
    expect(renderedTextAt(elements, { start: 4, end: 4 })).toBe("List one two");
    expect(renderedTextAt(elements, { start: 1, end: 3 })).toBe("Heading List one two");
  });

  test("HTML source text at lines drops markup and decodes entities", () => {
    const source = "<html>\n<body>\n<h2 id=\"x\">Choose &amp; <em>pick</em></h2>\n<script>var a = '<p>no</p>';</script>\n</body>";
    expect(htmlSourceTextAt(source, { start: 3, end: 3 }).replace(/\s+/g, " ").trim()).toBe("Choose & pick");
    expect(htmlSourceTextAt(source, { start: 4, end: 4 }).trim()).toBe("");
  });
});

test("refusals name the limits", () => {
  expect(refusalMessage("too-many-comments")).toContain("200");
  expect(refusalMessage("comment-too-large")).toContain("4096 bytes");
  expect(refusalMessage("workspace-replaced")).toBe("This page belongs to a workspace that was removed. Reopen the workspace from the Hub.");
});

// docs/CHAT.md shows a quote and a review message; both must be what the
// formatter writes.
describe("docs/CHAT.md examples", () => {
  const doc = readFileSync(path.join(import.meta.dir, "..", "..", "docs", "CHAT.md"), "utf8");
  const example = (marker: string) => {
    const match = new RegExp(`<!-- ${marker}:[^>]*-->\\n\`\`\`text\\n([\\s\\S]*?)\\n\`\`\``).exec(doc);
    if (!match) throw new Error(`docs/CHAT.md has no ${marker} block`);
    return match[1];
  };

  test("the quote example is formatQuote's output", () => {
    expect(example("quote-example")).toBe(formatQuote({
      path: "docs/page.html",
      lines: { start: 42, end: 57 },
      elementPath: "main > section.pricing > h2",
      text: "Choose your plan",
    }));
  });

  test("the combined quote example is formatQuoteSet's output", () => {
    expect(example("quote-set-example")).toBe(formatQuoteSet({
      path: "docs/page.html",
      parts: [
        { lines: { start: 42, end: 57 }, elementPath: "main > section.pricing > h2", text: "Choose your plan" },
        { lines: { start: 58, end: 58 }, elementPath: "p#lede", text: "Plans for every team." },
      ],
    }));
  });

  test("the review example is the review's quotes as sent", () => {
    const comments: ReviewComment[] = [
      { id: "b", path: "docs/guide.md", lines: { start: 12, end: 14 }, elementPath: "p", quote: "Run the installer and follow the prompts.", note: "Mention the macOS permission prompt.", updatedAt: 1 },
      { id: "a", path: "docs/guide.md", lines: { start: 3, end: 3 }, elementPath: "h2", quote: "Install", note: "Rename to \"Getting started\".", updatedAt: 1 },
    ];
    expect(example("review-example")).toBe(quotedPrompt("", reviewQuotes(comments, "docs/guide.md")));
  });
});
