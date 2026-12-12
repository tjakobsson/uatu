import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { reconcileCheckoutEntries } from "./switcher-checkouts";

describe("reconcileCheckoutEntries", () => {
  // Builds entries as the switcher keys them: a row's item by its workspace
  // (`data-row-for`), a repository group by its key (`data-repository`).
  function fixture() {
    const { document } = parseHTML("<div id=menu></div><div id=other></div>");
    const container = document.querySelector("#menu")!;
    const other = document.querySelector("#other")!;
    const row = (id: string, text = id) => {
      const node = document.createElement("div");
      node.setAttribute("data-row-for", id);
      node.textContent = text;
      return node;
    };
    const group = (key: string) => {
      const node = document.createElement("div");
      node.setAttribute("data-repository", key);
      return node;
    };
    return { container, other, row, group };
  }
  const same = (actual: Element[], expected: Element[]) =>
    actual.length === expected.length && actual.every((node, index) => node === expected[index]);

  test("a pure reorder keeps every node and ends in exactly the new order", () => {
    const { container, row, group } = fixture();
    const initial = [group("r"), row("a"), row("b"), row("c"), row("d")];
    initial.forEach(node => container.appendChild(node));
    const [r, a, b, c, d] = initial;
    reconcileCheckoutEntries(container, [row("d"), row("b"), group("r"), row("a"), row("c")]);
    expect(same([...container.children], [d!, b!, r!, a!, c!])).toBe(true);
  });

  test("vanished entries are removed and new ones inserted; a listed entry keeps the node on screen", () => {
    const { container, row } = fixture();
    const initial = [row("a"), row("x"), row("gone")];
    initial.forEach(node => container.appendChild(node));
    const [a, x, gone] = initial;
    const added = row("new");
    reconcileCheckoutEntries(container, [added, row("a", "renamed"), row("x")]);
    expect(same([...container.children], [added, a!, x!])).toBe(true);
    expect(gone!.isConnected).toBe(false);
  });

  test("an entry kept elsewhere moves in as the same node", () => {
    const { container, other, row } = fixture();
    const moved = row("m");
    other.appendChild(moved);
    container.appendChild(row("a"));
    const [a] = [...container.children];
    reconcileCheckoutEntries(container, [row("m"), row("a")], [moved]);
    expect(same([...container.children], [moved, a!])).toBe(true);
    expect(other.children).toHaveLength(0);
  });
});
