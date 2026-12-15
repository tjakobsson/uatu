import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import type { ReviewComment } from "../shared/review-comments";
import { formatQuote } from "./quote";
import { htmlSourceTextAt, inDocumentOrder, quoteAppearsIn, refusalMessage, renderedTextAt, reviewGroups, reviewMessage } from "./review-model";

const comment = (id: string, path: string, start: number | null, quote = id, note = ""): ReviewComment => ({
  id, path, quote, note, updatedAt: 1, ...(start === null ? {} : { lines: { start, end: start + 1 } }),
});

describe("review order", () => {
  test("document order is by first line, unlined last, ties keep pinning order", () => {
    const list = [comment("c", "a.md", 9), comment("x", "a.md", null), comment("a", "a.md", 2), comment("b", "a.md", 2)];
    expect(inDocumentOrder(list).map(item => item.id)).toEqual(["a", "b", "c", "x"]);
  });

  test("the shown document's group comes first, then the others by path", () => {
    const list = [comment("1", "z.md", 1), comment("2", "b.md", 1), comment("3", "m.md", 1)];
    expect(reviewGroups(list, "m.md").map(group => group.path)).toEqual(["m.md", "b.md", "z.md"]);
  });
});

describe("reviewMessage", () => {
  test("lists every quote followed by its note, in document order", () => {
    const list = [
      { ...comment("2", "docs/a.md", 10, "Second paragraph.", "Shorten this."), elementPath: "p" },
      comment("1", "docs/a.md", 1, "Title", "  Rename  "),
      comment("3", "docs/a.md", null, "Loose", ""),
    ];
    expect(reviewMessage(list, "docs/a.md")).toBe([
      "In `docs/a.md` lines 1–2:\n> Title\n\nRename",
      "In `docs/a.md` lines 10–11 (`p`):\n> Second paragraph.\n\nShorten this.",
      "In `docs/a.md`:\n> Loose",
    ].join("\n\n"));
  });
});

describe("outdated detection", () => {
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

  test("the review example is reviewMessage's output", () => {
    const comments: ReviewComment[] = [
      { id: "b", path: "docs/guide.md", lines: { start: 12, end: 14 }, elementPath: "p", quote: "Run the installer and follow the prompts.", note: "Mention the macOS permission prompt.", updatedAt: 1 },
      { id: "a", path: "docs/guide.md", lines: { start: 3, end: 3 }, elementPath: "h2", quote: "Install", note: "Rename to \"Getting started\".", updatedAt: 1 },
    ];
    expect(example("review-example")).toBe(reviewMessage(comments, "docs/guide.md"));
  });
});
