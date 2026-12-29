import { expect, test } from "bun:test";
import { IdNumbers, IdTable } from "./transcript-ids";

test("an id's index is among its candidates, however many ids there are", () => {
  const table = new IdTable();
  const ids = Array.from({ length: 5_000 }, (_, n) => `message:${n}`);
  for (const id of ids) table.add(id);
  for (const [n, id] of ids.entries()) expect(table.candidates(id)).toContain(n);
  expect(table.candidates("message:absent").length).toBeLessThan(2);
});

/** Two ids with one 32-bit hash: they turn up among some 100,000. */
function sharingHash(): [string, string] {
  const byHash = new Map<number, string>();
  for (let n = 0; ; n++) {
    const id = `tool:${n}`;
    const hash = Bun.hash.xxHash32(id);
    const other = byHash.get(hash);
    if (other !== undefined) return [other, id];
    byHash.set(hash, id);
  }
}

test("ids that share a hash, and an id added twice, are all candidates", () => {
  const pair = sharingHash();
  const table = new IdTable();
  for (const id of [pair[0], "between", pair[1], pair[0]]) table.add(id);
  expect(table.candidates(pair[0]).sort()).toEqual([0, 2, 3]);
  expect(table.candidates(pair[1]).sort()).toEqual([0, 2, 3]);
  expect(table.candidates("between")).toEqual([1]);
});

test("ids are numbered in the order they first appear, also when they share a hash", () => {
  const [one, other] = sharingHash();
  const numbers = new IdNumbers();
  expect([one, "between", other, one, other, "between"].map(id => numbers.of(id))).toEqual([0, 1, 2, 0, 2, 1]);
  for (let n = 3; n < 5_000; n++) expect(numbers.of(`message:${n}`)).toBe(n);
  expect(numbers.of("message:3")).toBe(3);
});
