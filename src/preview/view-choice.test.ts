import { describe, expect, test } from "bun:test";
import { chooseView, openingView, restoredChoice, storedView } from "./view-choice";

const rendered = restoredChoice("rendered");

describe("the reader's choice of view", () => {
  test("Source on a code file leaves the documents' view alone", () => {
    expect(chooseView(rendered, "source", "text")).toEqual({ document: "rendered", diff: false });
    expect(chooseView(rendered, "source", "markdown")).toEqual({ document: "source", diff: false });
  });

  test("Diff keeps the documents' view, and leaving it on a code file returns to that", () => {
    const reading = chooseView(restoredChoice("source"), "diff", "markdown");
    expect(reading).toEqual({ document: "source", diff: true });
    expect(storedView(reading)).toBe("diff");
    expect(storedView(chooseView(reading, "source", "text"))).toBe("source");
    expect(storedView(chooseView(reading, "rendered", "asciidoc"))).toBe("rendered");
  });
});

test("a stored Diff comes back with the documents' view the device knew; any other value is that view", () => {
  expect(restoredChoice("diff", "source")).toEqual({ document: "source", diff: true });
  expect(restoredChoice("diff", "diff")).toEqual({ document: "rendered", diff: true });
  expect(restoredChoice("rendered", "source")).toEqual({ document: "rendered", diff: false });
});

describe("the view a file opens in", () => {
  const diff = chooseView(rendered, "diff", "markdown");
  test("Diff goes to changed files, and to files whose change is not known", () => {
    expect(openingView(diff, "markdown", "changed")).toBe("diff");
    expect(openingView(diff, "text", "unknown")).toBe("diff");
  });
  test("an unchanged file opens as itself", () => {
    expect(openingView(diff, "asciidoc", "unchanged")).toBe("rendered");
    expect(openingView(diff, "text", "unchanged")).toBe("source");
    expect(openingView(diff, "binary", "changed")).toBe("rendered");
  });
  test("code opens in Source whatever documents open in", () => {
    expect(openingView(rendered, "text", "changed")).toBe("source");
  });
});
