import { expect, test } from "bun:test";
import { IdTable } from "./transcript-ids";

test("an id's index is among its candidates, however many ids there are", () => {
  const table = new IdTable();
  const ids = Array.from({ length: 5_000 }, (_, n) => `message:${n}`);
  for (const id of ids) table.add(id);
  for (const [n, id] of ids.entries()) expect(table.candidates(id)).toContain(n);
  expect(table.candidates("message:absent").length).toBeLessThan(2);
});

test("ids that share a hash, and an id added twice, are all candidates", () => {
  // Two ids with one 32-bit hash turn up among some 100,000.
  const byHash = new Map<number, string>();
  let pair: [string, string] | undefined;
  for (let n = 0; !pair; n++) {
    const id = `tool:${n}`;
    const hash = Bun.hash.xxHash32(id);
    const other = byHash.get(hash);
    if (other !== undefined) pair = [other, id];
    byHash.set(hash, id);
  }
  const table = new IdTable();
  for (const id of [pair[0], "between", pair[1], pair[0]]) table.add(id);
  expect(table.candidates(pair[0]).sort()).toEqual([0, 2, 3]);
  expect(table.candidates(pair[1]).sort()).toEqual([0, 2, 3]);
  expect(table.candidates("between")).toEqual([1]);
});
