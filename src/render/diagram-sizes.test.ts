import { afterEach, beforeEach, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { __resetDiagramSizesForTests, knownDiagramSize, rememberDiagramSize } from "./diagram-sizes";

const { document } = parseHTML("<html><body></body></html>");
const stored = new Map<string, string>();
const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

function drawing(viewBox: string, width?: string): SVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg") as unknown as SVGElement;
  svg.setAttribute("viewBox", viewBox);
  if (width) svg.setAttribute("width", width);
  return svg;
}

beforeEach(() => {
  stored.clear();
  __resetDiagramSizesForTests();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) },
  });
});

afterEach(() => {
  __resetDiagramSizesForTests();
  if (original) Object.defineProperty(globalThis, "localStorage", original);
  else delete (globalThis as { localStorage?: unknown }).localStorage;
});

test("a drawing's size is known again on the next page, without its source being stored", () => {
  rememberDiagramSize("graph TD\n  secret --> b", drawing("0 0 200 600", "100"));
  __resetDiagramSizesForTests();
  expect(knownDiagramSize("graph TD\n  secret --> b")).toEqual([100, 300]);
  expect(knownDiagramSize("graph TD\n  other --> b")).toBeNull();
  expect([...stored.values()].join()).not.toContain("secret");
});

test("a drawing without a shape and a damaged store give no size", () => {
  rememberDiagramSize("a", drawing(""));
  expect(knownDiagramSize("a")).toBeNull();
  stored.set("uatu:diagram-sizes", "[[1,2],[\"k\",[0,\"x\"]]]");
  __resetDiagramSizesForTests();
  expect(knownDiagramSize("a")).toBeNull();
});

test("the oldest sizes make room for new ones", () => {
  for (let index = 0; index <= 300; index += 1) rememberDiagramSize(`d${index}`, drawing("0 0 10 20"));
  expect(knownDiagramSize("d0")).toBeNull();
  expect(knownDiagramSize("d300")).toEqual([10, 20]);
});
