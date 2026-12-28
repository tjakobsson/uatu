import { describe, expect, test } from "bun:test";

import { externalBlockedHost, htmlViewMode, htmlViewPrefsKey, readHtmlViewPrefs, writeHtmlViewPrefs } from "./html-view-prefs";

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
}

describe("htmlViewMode", () => {
  test("maps the two switches to the token-route mode segment", () => {
    expect(htmlViewMode({ external: false, scriptsOff: false })).toBe("w");
    expect(htmlViewMode({ external: true, scriptsOff: false })).toBe("x");
    expect(htmlViewMode({ external: false, scriptsOff: true })).toBe("wn");
    expect(htmlViewMode({ external: true, scriptsOff: true })).toBe("xn");
  });
});

describe("html view prefs storage", () => {
  test("round-trips per document and removes the key when both are off", () => {
    const storage = memoryStorage();
    writeHtmlViewPrefs(storage, "/w/a.html", { external: true, scriptsOff: false });
    expect(readHtmlViewPrefs(storage, "/w/a.html")).toEqual({ external: true, scriptsOff: false });
    expect(readHtmlViewPrefs(storage, "/w/b.html")).toEqual({ external: false, scriptsOff: false });
    writeHtmlViewPrefs(storage, "/w/a.html", { external: false, scriptsOff: false });
    expect(storage.map.has(htmlViewPrefsKey("/w/a.html"))).toBe(false);
  });

  test("reads malformed or missing storage as both off", () => {
    const storage = memoryStorage();
    storage.setItem(htmlViewPrefsKey("/w/a.html"), "{not json");
    expect(readHtmlViewPrefs(storage, "/w/a.html")).toEqual({ external: false, scriptsOff: false });
    storage.setItem(htmlViewPrefsKey("/w/a.html"), JSON.stringify({ external: "yes", scriptsOff: true }));
    expect(readHtmlViewPrefs(storage, "/w/a.html")).toEqual({ external: false, scriptsOff: true });
    expect(readHtmlViewPrefs(null, "/w/a.html")).toEqual({ external: false, scriptsOff: false });
  });
});

describe("externalBlockedHost", () => {
  const origin = "http://127.0.0.1:4711";
  const off = { external: false, scriptsOff: false };

  test("names the host of a blocked resource on another origin", () => {
    expect(externalBlockedHost({ directive: "style-src-elem", blockedUrl: "https://cdn.example/x.css" }, origin, off)).toBe("cdn.example");
    expect(externalBlockedHost({ directive: "img-src", blockedUrl: "http://localhost:4711/a.png" }, origin, off)).toBe("localhost:4711");
    expect(externalBlockedHost({ directive: "script-src-elem", blockedUrl: "https://cdn.example/x.js" }, origin, off)).toBe("cdn.example");
  });

  test("ignores inline, eval, data and Uatu's own origin", () => {
    for (const blockedUrl of ["inline", "eval", "data", "blob", "unknown"]) {
      expect(externalBlockedHost({ directive: "script-src-elem", blockedUrl }, origin, off)).toBeNull();
    }
    expect(externalBlockedHost({ directive: "connect-src", blockedUrl: `${origin}/api/state` }, origin, off)).toBeNull();
    expect(externalBlockedHost({ directive: "connect-src", blockedUrl: "ws://127.0.0.1:4711/x" }, origin, off)).toBeNull();
  });

  test("reports nothing once external resources are allowed", () => {
    expect(externalBlockedHost({ directive: "img-src", blockedUrl: "https://cdn.example/a.png" }, origin, { external: true, scriptsOff: false })).toBeNull();
  });

  test("with scripts disabled, a blocked external script is not an external-resource block", () => {
    const scriptsOff = { external: false, scriptsOff: true };
    expect(externalBlockedHost({ directive: "script-src-elem", blockedUrl: "https://cdn.example/x.js" }, origin, scriptsOff)).toBeNull();
    expect(externalBlockedHost({ directive: "img-src", blockedUrl: "https://cdn.example/a.png" }, origin, scriptsOff)).toBe("cdn.example");
  });
});
