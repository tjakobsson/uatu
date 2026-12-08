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

  test("leaves every other byte of the query as written: a space as %20 and as + stay two URLs", () => {
    const spaced = withoutRevision("./chart.png?q=a%20b&revision=1", BASE);
    const plus = withoutRevision("./chart.png?q=a+b&revision=1", BASE);
    expect(spaced).toBe("http://localhost:4711/docs/chart.png?q=a%20b");
    expect(plus).toBe("http://localhost:4711/docs/chart.png?q=a+b");
    expect(withoutRevision("./chart.png?b=2&a=1&c=%2F", BASE)).toBe("http://localhost:4711/docs/chart.png?b=2&a=1&c=%2F");
  });

  test("drops the revision wherever it is in the query, and keeps a fragment", () => {
    expect(withoutRevision("./a.png?revision=1&w=2&h=3", BASE)).toBe("http://localhost:4711/docs/a.png?w=2&h=3");
    expect(withoutRevision("./a.png?w=2&revision=1&h=3", BASE)).toBe("http://localhost:4711/docs/a.png?w=2&h=3");
    expect(withoutRevision("./a.png?w=2&h=3&revision=1", BASE)).toBe("http://localhost:4711/docs/a.png?w=2&h=3");
    expect(withoutRevision("./a.png?revision=1#part", BASE)).toBe("http://localhost:4711/docs/a.png#part");
    // Only the parameter itself: a longer name is another parameter.
    expect(withoutRevision("./a.png?revisions=1", BASE)).toBe("http://localhost:4711/docs/a.png?revisions=1");
  });

  test("two revisions of one file share an identity", () => {
    expect(withoutRevision("./a.png?revision=1", BASE)).toBe(withoutRevision("./a.png?revision=2", BASE));
  });
});
