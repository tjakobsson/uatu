import { describe, expect, test } from "bun:test";

import { srcsetCandidates } from "./srcset";

// What the HTML srcset parsing algorithm leaves as eligible candidates: a URL
// (which may hold commas; it ends at whitespace, and trailing commas end the
// candidate) with no descriptor, one positive integer width, or one positive
// density. Any other descriptor drops that candidate only.
describe("srcset candidates", () => {
  const cases: [string, string[]][] = [
    ["./a.png", ["./a.png"]],
    ["./a.png 1x, ./b.png 2x", ["./a.png", "./b.png"]],
    ["./a.png 480w,./b.png 960w", ["./a.png", "./b.png"]],
    ["./a.png 1.5x", ["./a.png"]],
    ["./a.png .5x", ["./a.png"]],
    ["./a.png 1e1x", ["./a.png"]],
    ["  ,, ./a.png 1x ,  ", ["./a.png"]],
    ["./a.png 0w", []],
    ["./a.png 0x", []],
    ["./a.png -2x", []],
    // A density too large for a number is no density.
    ["./a.png 1e999x", []],
    ["./a.png 1e-999x", []],
    ["./a.png -480w", []],
    ["./a.png 1.5w", []],
    ["./a.png nonsense", []],
    ["./a.png 1x 2x", []],
    ["./a.png 480w 1x", []],
    // A comma inside a URL belongs to it.
    ["./photo,wide.png 2x", ["./photo,wide.png"]],
    ["./photo,wide.png nonsense", []],
    ["./photo,wide.png", ["./photo,wide.png"]],
    // A trailing comma ends the candidate, with no descriptors.
    ["./a.png, ./b.png 0x", ["./a.png"]],
    ["./a.png,", ["./a.png"]],
    // An invalid candidate drops only itself.
    ["./a.png nonsense, ./b.png 2x", ["./b.png"]],
    ["./a.png 0w, ./b.png 480w, ./c.png", ["./b.png", "./c.png"]],
    // Parentheses group a descriptor (future syntax): a comma inside does not
    // end the candidate, and the descriptor is not one this accepts.
    ["./a.png (1x, 2x), ./b.png", ["./b.png"]],
    ["", []],
  ];
  for (const [srcset, urls] of cases) {
    test(JSON.stringify(srcset), () => {
      expect(srcsetCandidates(srcset).map(candidate => candidate.url)).toEqual(urls);
    });
  }
});
