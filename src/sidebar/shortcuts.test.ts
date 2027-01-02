import { describe, expect, test } from "bun:test";

import { shortcutsHtml } from "./shortcuts";

describe("shortcutsHtml", () => {
  test("names each platform's keys", () => {
    expect(shortcutsHtml({ mac: false, terminal: true })).toContain("<dt>Search in files</dt><dd><kbd>Ctrl+Shift+F</kbd></dd>");
    expect(shortcutsHtml({ mac: true, terminal: true })).toContain("<dt>Search in files</dt><dd><kbd>⇧⌘F</kbd></dd>");
  });

  test("leaves the terminal's out where there is none", () => {
    expect(shortcutsHtml({ mac: false, terminal: true })).toContain("Split the terminal");
    expect(shortcutsHtml({ mac: false, terminal: false })).not.toContain("the terminal</dt>");
  });

  test("groups them by area", () => {
    const areas = (terminal: boolean) => [...shortcutsHtml({ mac: false, terminal }).matchAll(/<h4>(.*?)<\/h4>/g)].map(match => match[1]);
    expect(areas(true)).toEqual(["Everywhere", "Files", "Preview", "Chat", "Terminal"]);
    expect(areas(false)).toEqual(["Everywhere", "Files", "Preview", "Chat"]);
  });
});
