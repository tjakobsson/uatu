import { describe, expect, test } from "bun:test";

import { blockLines, blockSpans, headingLines } from "./source-map";

const lines = (text: string) => text.split("\n");

describe("headingLines", () => {
  test("front matter, fenced code and comments in it name no heading", () => {
    const source = lines("---\ntitle: x\n---\n# One\n\n```sh\n# Two\n```\n\n~~~~\n~~~\n## Two\n~~~~\n\n## Two");
    expect(headingLines("markdown", source, [{ level: 1, text: "One" }, { level: 2, text: "Two" }])).toEqual([4, 15]);
  });

  test("a repeated heading is told apart by its place", () => {
    const source = lines("## Setup\n\ntext\n\n## Setup");
    expect(headingLines("markdown", source, [{ level: 2, text: "Setup" }, { level: 2, text: "Setup" }])).toEqual([1, 5]);
  });

  test("a TOML comment cannot take the place of a heading or paragraph", () => {
    const source = lines("+++\n# Guide\n# Welcome\n+++\nWelcome\n\n# Guide");
    expect(blockLines("markdown", source, [{ level: null, text: "Welcome" }, { level: 1, text: "Guide" }])).toEqual([5, 7]);
    expect(headingLines("markdown", lines("+++\n# Guide\n---\n# Guide"), [{ level: 1, text: "Guide" }])).toEqual([2]);
  });

  test("markup, closing hashes, underlines and quotes", () => {
    const source = lines("Title\n=====\n\n## The `run` [command](x.md) ##\n\n> ### Quoted\n\n<h2 align=\"center\">Raw</h2>\n\n- a\n- b\n\n---");
    const headings = [{ level: 1, text: "Title" }, { level: 2, text: "The run command" }, { level: 3, text: "Quoted" }, { level: 2, text: "Raw" }];
    expect(headingLines("markdown", source, headings)).toEqual([1, 4, 6, 8]);
  });

  test("a heading the source does not name has no line, and its neighbours keep theirs", () => {
    const source = lines("# A\n\n## B");
    expect(headingLines("markdown", source, [{ level: 1, text: "A" }, { level: 3, text: "Made up" }, { level: 2, text: "B" }])).toEqual([1, null, 3]);
  });

  test("AsciiDoc sections, outside its delimited blocks", () => {
    const source = lines("= Guide\n\n----\n== Not one\n----\n\n== {product} start\n\n=== Deep");
    const headings = [{ level: 1, text: "Guide" }, { level: 2, text: "Uatu start" }, { level: 3, text: "Deep" }];
    expect(headingLines("asciidoc", source, headings)).toEqual([1, 7, 9]);
  });
});

describe("blockLines", () => {
  const block = (text: string, level: number | null = null) => ({ level, text });

  test("paragraphs, items, table rows and code go by their first words", () => {
    const source = lines("# Guide\n\nThe **gateway** reads [its file](x.md)\nand starts.\n\n1. First step\n2. Second step\n\n| a | b |\n| - | - |\n| one | two |\n\n```sh\nbun run dev\n```");
    const blocks = [block("Guide", 1), block("The gateway reads its file\nand starts."), block("First step"), block("Second step"), block("a\nb"), block("one\ntwo"), block("bun run dev\n")];
    expect(blockLines("markdown", source, blocks)).toEqual([1, 3, 6, 7, 9, 11, 14]);
  });

  test("the same words in another section are not taken for a block that is not found", () => {
    const source = lines("## One\n\ntext\n\n## Two\n\nSee below.");
    expect(blockLines("markdown", source, [block("One", 2), block("See below."), block("Two", 2), block("See below.")])).toEqual([1, null, 5, 7]);
  });

  test("AsciiDoc items keep their order when they repeat", () => {
    const source = lines("== List\n\n* same\n* same\n** deeper item");
    expect(blockLines("asciidoc", source, [block("List", 2), block("same"), block("same"), block("deeper item")])).toEqual([1, 3, 4, 5]);
  });
});

test("blockSpans finds each diagram's lines, a repeated first line included", () => {
  const source = lines("a\n\n```mermaid\na --> b\n```\n\n- x\n  ```mermaid\n  a --> b\n  c --> d\n  ```");
  expect(blockSpans(source, ["a --> b", "a --> b\nc --> d", "gone"])).toEqual([{ start: 4, end: 4 }, { start: 9, end: 10 }, null]);
});
