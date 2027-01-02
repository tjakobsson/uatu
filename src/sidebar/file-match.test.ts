import { describe, expect, test } from "bun:test";

import { matchInSegment } from "./file-match";

// The part of `path`'s file name that `query` marks.
function inName(path: string, query: string): string | null {
  const start = path.lastIndexOf("/") + 1;
  const match = matchInSegment(path, start, path.length - start, query);
  return match && path.slice(start).slice(...match);
}

describe("matchInSegment", () => {
  test("marks the query in the name, whatever its case", () => {
    expect(inName("docs/Setup-Guide.md", "guide")).toBe("Guide");
    expect(inName("docs/setup-guide.md", "  GUIDE ")).toBe("guide");
  });

  test("marks the part of a match across folders that lies in the name", () => {
    expect(inName("guides/setup.md", "guides/set")).toBe("set");
    expect(matchInSegment("guides/setup.md", 0, "guides/".length, "guides/set")).toEqual([0, 7]);
  });

  test("a match in the folders alone marks nothing in the name, and the folders where they are shown", () => {
    expect(inName("guides/setup.md", "guide")).toBeNull();
    expect(matchInSegment("guides/setup.md", 0, "guides".length, "guide")).toEqual([0, 5]);
  });

  test("prefers the match in the name when a folder has one too", () => {
    expect(inName("log/audit-log.md", "log")).toBe("log");
    expect(matchInSegment("log/audit-log.md", 0, 3, "log")).toEqual([0, 3]);
  });

  test("no query, no match, and a name whose lower case has another length mark nothing", () => {
    expect(inName("README.md", "")).toBeNull();
    expect(inName("README.md", "xyz")).toBeNull();
    expect(inName("\u0130stanbul.md", "stan")).toBeNull();
  });
});
