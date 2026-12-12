import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { whileInert } from "./while-inert";

describe("whileInert", () => {
  test("an element is inert only while the work runs, and one already inert stays so", () => {
    const { document } = parseHTML("<div id=a></div><div id=b inert></div>");
    const a = document.getElementById("a")!;
    const b = document.getElementById("b")!;
    expect(whileInert(a, () => a.hasAttribute("inert"))).toBe(true);
    expect(a.hasAttribute("inert")).toBe(false);
    whileInert(b, () => {});
    expect(b.hasAttribute("inert")).toBe(true);
  });

  test("the inert state is given back even when the work throws", () => {
    const { document } = parseHTML("<div id=a></div>");
    const a = document.getElementById("a")!;
    expect(() => whileInert(a, () => { throw new Error("boom"); })).toThrow("boom");
    expect(a.hasAttribute("inert")).toBe(false);
  });
});
