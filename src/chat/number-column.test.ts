import { expect, test } from "bun:test";
import { NumberColumn } from "./number-column";

test("a column holds what was added and set, across page borders", () => {
  const column = new NumberColumn(Float64Array);
  const expected: number[] = [];
  for (let n = 0; n < 20_000; n++) {
    column.push(n * 2 ** 33);
    expected.push(n * 2 ** 33);
  }
  for (const index of [0, 15, 16, 8_191, 8_192, 19_999]) column.set(index, expected[index] = -index - 0.5);
  expect(column.length).toBe(20_000);
  expect(expected.every((value, index) => column.at(index) === value)).toBe(true);
});

test("an unsigned column keeps the top bit", () => {
  const column = new NumberColumn(Uint32Array);
  column.push(0xffff_ffff);
  expect(column.at(0)).toBe(0xffff_ffff);
});
