import { describe, expect, test } from "bun:test";

import { withoutRevision } from "./revision-url";

const BASE = "http://localhost:4711/docs/guide.md";

describe("a watched file URL without its revision", () => {
  test("is the resolved URL with the revision parameter removed", () => {
    expect(withoutRevision("./shot.png?revision=abc123", BASE)).toBe("http://localhost:4711/docs/shot.png");
    expect(withoutRevision("../img/a.svg", BASE)).toBe("http://localhost:4711/img/a.svg");
  });

  test("is the source itself when the source is no URL", () => {
    expect(withoutRevision("http://[bad", BASE)).toBe("http://[bad");
  });

  test("keeps every other query parameter", () => {
    expect(withoutRevision("./chart.png?w=2&revision=9&h=3", BASE)).toBe("http://localhost:4711/docs/chart.png?w=2&h=3");
  });

  test("keeps encoded # and ? that belong to the file name", () => {
    expect(withoutRevision("./screenshot%232.png?revision=1", BASE)).toBe(
      "http://localhost:4711/docs/screenshot%232.png",
    );
    expect(withoutRevision("./what%3F.png?revision=1", BASE)).toBe("http://localhost:4711/docs/what%3F.png");
  });

  test("two revisions of one file share an identity", () => {
    expect(withoutRevision("./a.png?revision=1", BASE)).toBe(withoutRevision("./a.png?revision=2", BASE));
  });
});
