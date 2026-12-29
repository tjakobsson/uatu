import { describe, expect, test } from "bun:test";

import { createHtmlViewTokenTable, HTML_VIEW_TOKEN_IDLE_MS } from "./html-view-tokens";

function clock(start = 1_000_000) {
  let current = start;
  return { now: () => current, advance: (ms: number) => { current += ms; } };
}

describe("html view tokens", () => {
  test("mints distinct 32-byte base64url tokens bound to a root", () => {
    const table = createHtmlViewTokenTable();
    const first = table.mint(0, "w");
    const second = table.mint(0, "w");
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(first, "base64url").byteLength).toBe(32);
    expect(second).not.toBe(first);
    expect(table.accept(first, 0, "w")).toBe(true);
    expect(table.accept(second, 0, "w")).toBe(true);
    expect(table.size).toBe(2);
  });

  test("refuses unknown tokens and a token presented for another root", () => {
    const table = createHtmlViewTokenTable();
    const token = table.mint(1, "w");
    expect(table.accept("not-a-minted-token", 1, "w")).toBe(false);
    expect(table.accept(token, 0, "w")).toBe(false);
    expect(table.accept(token, 1, "w")).toBe(true);
  });

  test("refuses a token presented for another mode, on every check", () => {
    const time = clock();
    const table = createHtmlViewTokenTable({ now: time.now });
    const token = table.mint(1, "wn");
    expect(table.accept(token, 1, "w")).toBe(false);
    expect(table.acceptAnyRoot(token, "xn")).toBe(false);
    expect(table.acceptedRoot(token, "x")).toBeNull();
    time.advance(HTML_VIEW_TOKEN_IDLE_MS - 1);
    expect(table.accept(token, 1, "wn")).toBe(true);
    expect(table.acceptAnyRoot(token, "wn")).toBe(true);
    expect(table.acceptedRoot(token, "wn")).toBe(1);
  });

  test("expires after an hour without use and each accepted request slides it", () => {
    const time = clock();
    const table = createHtmlViewTokenTable({ now: time.now });
    const token = table.mint(0, "w");
    time.advance(HTML_VIEW_TOKEN_IDLE_MS - 1);
    expect(table.accept(token, 0, "w")).toBe(true);
    // A full hour after mint, but less than an hour after the last use.
    time.advance(HTML_VIEW_TOKEN_IDLE_MS - 1);
    expect(table.accept(token, 0, "w")).toBe(true);
    time.advance(HTML_VIEW_TOKEN_IDLE_MS);
    expect(table.accept(token, 0, "w")).toBe(false);
    expect(table.size).toBe(0);
  });

  test("a wrong-root presentation does not slide the expiry", () => {
    const time = clock();
    const table = createHtmlViewTokenTable({ now: time.now });
    const token = table.mint(0, "w");
    time.advance(HTML_VIEW_TOKEN_IDLE_MS - 1);
    expect(table.accept(token, 3, "w")).toBe(false);
    time.advance(1);
    expect(table.accept(token, 0, "w")).toBe(false);
  });

  test("acceptAnyRoot takes a live token of any root, slides it, and refuses expired ones", () => {
    const time = clock();
    const table = createHtmlViewTokenTable({ now: time.now });
    const token = table.mint(2, "w");
    expect(table.acceptAnyRoot("not-a-minted-token", "w")).toBe(false);
    time.advance(HTML_VIEW_TOKEN_IDLE_MS - 1);
    expect(table.acceptAnyRoot(token, "w")).toBe(true);
    time.advance(HTML_VIEW_TOKEN_IDLE_MS - 1);
    expect(table.accept(token, 2, "w")).toBe(true);
    time.advance(HTML_VIEW_TOKEN_IDLE_MS);
    expect(table.acceptAnyRoot(token, "w")).toBe(false);
    expect(table.size).toBe(0);
  });

  test("acceptedRoot names a live token's root, slides it, and refuses expired ones", () => {
    const time = clock();
    const table = createHtmlViewTokenTable({ now: time.now });
    const token = table.mint(3, "w");
    expect(table.acceptedRoot("not-a-minted-token", "w")).toBeNull();
    time.advance(HTML_VIEW_TOKEN_IDLE_MS - 1);
    expect(table.acceptedRoot(token, "w")).toBe(3);
    time.advance(HTML_VIEW_TOKEN_IDLE_MS - 1);
    expect(table.accept(token, 3, "w")).toBe(true);
    time.advance(HTML_VIEW_TOKEN_IDLE_MS);
    expect(table.acceptedRoot(token, "w")).toBeNull();
  });

  test("evicts the oldest-idle token at the bound", () => {
    const time = clock();
    const table = createHtmlViewTokenTable({ now: time.now, capacity: 3 });
    const a = table.mint(0, "w"); time.advance(1);
    const b = table.mint(0, "w"); time.advance(1);
    const c = table.mint(0, "w"); time.advance(1);
    // Using `a` makes `b` the oldest-idle entry.
    expect(table.accept(a, 0, "w")).toBe(true);
    const d = table.mint(0, "w");
    expect(table.size).toBe(3);
    expect(table.accept(b, 0, "w")).toBe(false);
    for (const live of [a, c, d]) expect(table.accept(live, 0, "w")).toBe(true);
  });

  test("minting sweeps expired tokens before evicting live ones", () => {
    const time = clock();
    const table = createHtmlViewTokenTable({ now: time.now, capacity: 2 });
    table.mint(0, "w");
    time.advance(HTML_VIEW_TOKEN_IDLE_MS);
    const live = table.mint(0, "w");
    expect(table.size).toBe(1);
    table.mint(0, "w");
    expect(table.accept(live, 0, "w")).toBe(true);
  });

  test("a new table knows none of another table's tokens (restart revokes)", () => {
    const token = createHtmlViewTokenTable().mint(0, "w");
    expect(createHtmlViewTokenTable().accept(token, 0, "w")).toBe(false);
  });
});
