import { expect, test } from "bun:test";
import { promptSnippet } from "./prompt-snippet";

test("a prompt is named by its opening words", () => {
  expect(promptSnippet("  Fix\n the  build ")).toBe("Fix the build");
  expect(promptSnippet("Summarize the gateway architecture", 24)).toBe("Summarize the gateway…");
  expect(promptSnippet("Summarize the gateway now", 22)).toBe("Summarize the gateway…");
  expect(promptSnippet("https://example.test/a/very/long/path", 16)).toBe("https://example…");
  expect(promptSnippet("exactly ten", 11)).toBe("exactly ten");
});
