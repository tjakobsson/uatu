import { describe, expect, test } from "bun:test";

import { withoutRevision, withRevisionParam } from "./revision-url";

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

  test("splits the query from the fragment where the URL does: an empty fragment, or a fragment with no query", () => {
    expect(withoutRevision("./fig.svg?revision=7&x=1#", BASE)).toBe("http://localhost:4711/docs/fig.svg?x=1#");
    expect(withoutRevision("./fig.svg?revision=7#", BASE)).toBe("http://localhost:4711/docs/fig.svg#");
    expect(withoutRevision("./fig.svg#part", BASE)).toBe("http://localhost:4711/docs/fig.svg#part");
    expect(withoutRevision("./fig.svg#a?revision=1", BASE)).toBe("http://localhost:4711/docs/fig.svg#a?revision=1");
  });

  test("two revisions of one file share an identity", () => {
    expect(withoutRevision("./a.png?revision=1", BASE)).toBe(withoutRevision("./a.png?revision=2", BASE));
  });
});

describe("a URL with its revision set", () => {
  test("adds the revision after the query as written, and replaces an earlier one where it stands", () => {
    expect(withRevisionParam("./a.png", "e1:7")).toBe("./a.png?revision=e1%3A7");
    expect(withRevisionParam("./shot%20%232.png", "e1:42")).toBe("./shot%20%232.png?revision=e1%3A42");
    expect(withRevisionParam("./a.png?q=a%20b", "e1:7")).toBe("./a.png?q=a%20b&revision=e1%3A7");
    expect(withRevisionParam("./a.png?q=a+b", "e1:7")).toBe("./a.png?q=a+b&revision=e1%3A7");
    expect(withRevisionParam("./a.png?revision=1&q=a%20b#top", "e1:7")).toBe("./a.png?revision=e1%3A7&q=a%20b#top");
    expect(withRevisionParam("./a.png?revision=1&q=1&revision=2", "e1:7")).toBe("./a.png?revision=e1%3A7&q=1");
  });

  test("keeps an empty fragment and a fragment that holds a ?", () => {
    expect(withRevisionParam("./a.png#", "e1:7")).toBe("./a.png?revision=e1%3A7#");
    expect(withRevisionParam("./a.png#x?y", "e1:7")).toBe("./a.png?revision=e1%3A7#x?y");
  });
});
