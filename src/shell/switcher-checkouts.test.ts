import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { reconcileCheckoutEntries } from "./switcher-checkouts";

describe("reconcileCheckoutEntries", () => {
  // Builds entries as the switcher does: a node plus the signature it was
  // rendered with.
  function fixture() {
    const { document } = parseHTML("<div id=menu></div>");
    const container = document.querySelector("#menu")!;
    const signatures = new WeakMap<Element, string>();
    const row = (id: string, text = id) => {
      const node = document.createElement("a");
      node.setAttribute("data-workspace-id", id);
      node.textContent = text;
      signatures.set(node, node.outerHTML);
      return node;
    };
    const header = (id: string) => {
      const node = document.createElement("div");
      node.setAttribute("data-repository", id);
      signatures.set(node, node.outerHTML);
      return node;
    };
    const divider = () => {
      const node = document.createElement("hr");
      signatures.set(node, node.outerHTML);
      return node;
    };
    return { container, signatures, row, header, divider };
  }
  const same = (actual: Element[], expected: Element[]) =>
    actual.length === expected.length && actual.every((node, index) => node === expected[index]);

  test("a pure reorder keeps every node and ends in exactly the new order", () => {
    const { container, signatures, row, header, divider } = fixture();
    const initial = [header("r"), row("a"), row("b"), divider(), row("c"), row("d")];
    initial.forEach(node => container.appendChild(node));
    const [r, a, b, hr, c, d] = initial;
    reconcileCheckoutEntries(container, [row("d"), divider(), row("b"), header("r"), row("a"), row("c")], signatures);
    expect(same([...container.children], [d!, hr!, b!, r!, a!, c!])).toBe(true);
  });

  test("changed entries are replaced, vanished ones removed, new ones inserted, duplicates paired in order", () => {
    const { container, signatures, row, divider } = fixture();
    const initial = [row("a"), divider(), row("x", "first"), row("x", "second"), divider(), row("gone")];
    initial.forEach(node => container.appendChild(node));
    const [a, hr1, x1, x2, hr2] = initial;
    const changed = row("a", "renamed");
    const added = row("new");
    reconcileCheckoutEntries(container, [added, changed, divider(), row("x", "first"), row("x", "second"), divider()], signatures);
    expect(same([...container.children], [added, changed, hr1!, x1!, x2!, hr2!])).toBe(true);
    expect([...container.children].includes(a!)).toBe(false);
  });
});
