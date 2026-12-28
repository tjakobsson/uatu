import { expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { createCapabilityControl } from "./capability-control";

test("a control leaves the page and returns to its place, shown unless its renderer governs that", () => {
  const { document } = parseHTML('<html><body><p><i></i><button hidden></button><b></b></p></body></html>');
  const button = document.querySelector<HTMLButtonElement>("button")!;
  const present = createCapabilityControl(button);
  present(false);
  expect(document.querySelector("button")).toBeNull();
  present(true);
  expect(button.nextSibling).toBe(document.querySelector("b"));
  expect(button.hidden).toBe(false);
  button.hidden = true;
  createCapabilityControl(button, false)(true);
  expect(button.hidden).toBe(true);
  expect(() => createCapabilityControl(null)(false)).not.toThrow();
});
