import { expect, test } from "bun:test";

import { whyNoDocument } from "./no-document";

test("without a document the preview is reading only while the file list is", () => {
  expect(whyNoDocument("indexing", false)).toBe("reading");
  expect(whyNoDocument("indexing", true)).toBe("reading");
  expect(whyNoDocument("recovering", false)).toBe("reading");
  expect(whyNoDocument("recovering", true)).toBe("not-chosen");
  expect(whyNoDocument("error", false)).toBe("unreadable");
  expect(whyNoDocument("error", true)).toBe("not-chosen");
  expect(whyNoDocument("ready", false)).toBe("no-files");
  expect(whyNoDocument("ready", true)).toBe("not-chosen");
});
