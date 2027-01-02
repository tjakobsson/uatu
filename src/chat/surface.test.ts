import { describe, expect, test } from "bun:test";

import {
  CHAT_PANEL_DEFAULT_FRACTION,
  CHAT_PANEL_KEY,
  CHAT_PANEL_MIN_WIDTH,
  CHAT_PREVIEW_MIN_WIDTH,
  CHAT_ROW_COMFORTABLE_WIDTH,
  chatMinimumHeight,
  chatIsTight,
  chatUsefulHeight,
  chatViewportFits,
  clampChatFraction,
  readChatPanelPreference,
  resolveChatLayout,
  writeChatPanelPreference,
} from "./surface";

function storageOf(store: Map<string, string> = new Map()): Pick<Storage, "getItem" | "setItem"> {
  return {
    getItem: key => store.get(key) ?? null,
    setItem: (key, value) => void store.set(key, value),
  };
}

describe("chat panel preference", () => {
  test("defaults to collapsed at the default fraction", () => {
    // Collapsed by default: the strip keeps Chat one click away without
    // forcing 40% of a fresh workspace onto an unavailable-state card.
    expect(readChatPanelPreference(null)).toEqual({ open: false, fraction: CHAT_PANEL_DEFAULT_FRACTION });
    expect(readChatPanelPreference(storageOf())).toEqual({ open: false, fraction: CHAT_PANEL_DEFAULT_FRACTION });
  });

  test("round-trips through write and read", () => {
    const storage = storageOf();
    writeChatPanelPreference(storage, { open: true, fraction: 0.55 });
    expect(readChatPanelPreference(storage)).toEqual({ open: true, fraction: 0.55 });
  });

  test("malformed or wrongly-typed storage keeps the defaults", () => {
    for (const raw of ["not json", "42", '"chat"', '{"open":"yes","fraction":"wide"}', '{"fraction":null}']) {
      const storage = storageOf(new Map([[CHAT_PANEL_KEY, raw]]));
      expect(readChatPanelPreference(storage)).toEqual({ open: false, fraction: CHAT_PANEL_DEFAULT_FRACTION });
    }
  });

  test("a persisted fraction is bounded on read", () => {
    const wild = storageOf(new Map([[CHAT_PANEL_KEY, '{"open":true,"fraction":7}']]));
    expect(readChatPanelPreference(wild).fraction).toBeLessThanOrEqual(0.85);
    const sliver = storageOf(new Map([[CHAT_PANEL_KEY, '{"open":true,"fraction":0.001}']]));
    expect(readChatPanelPreference(sliver).fraction).toBeGreaterThanOrEqual(0.15);
    const infinite = storageOf(new Map([[CHAT_PANEL_KEY, '{"open":true,"fraction":null}']]));
    expect(readChatPanelPreference(infinite).fraction).toBe(CHAT_PANEL_DEFAULT_FRACTION);
  });

  test("a throwing storage degrades to the defaults", () => {
    const throwing = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    };
    expect(readChatPanelPreference(throwing)).toEqual({ open: false, fraction: CHAT_PANEL_DEFAULT_FRACTION });
    expect(() => writeChatPanelPreference(throwing, { open: true, fraction: 0.4 })).not.toThrow();
  });
});

describe("clampChatFraction", () => {
  test("keeps chat at its minimum width on a fitting row", () => {
    const width = 1400;
    expect(clampChatFraction(0.01, width)).toBeCloseTo(CHAT_PANEL_MIN_WIDTH / width);
  });

  test("leaves preview its minimum width on a fitting row", () => {
    const width = 1400;
    expect(clampChatFraction(0.99, width)).toBeCloseTo(1 - CHAT_PREVIEW_MIN_WIDTH / width);
  });

  test("passes through an in-bounds fraction unchanged", () => {
    expect(clampChatFraction(0.4, 1400)).toBe(0.4);
  });

  test("falls back to storage bounds when the row cannot fit both minimums", () => {
    // The guard is about to collapse the panel anyway; the fraction only
    // needs to stay sane for the next fitting viewport.
    expect(clampChatFraction(0.9, 500)).toBe(0.85);
    expect(clampChatFraction(0.05, 500)).toBe(0.15);
    expect(clampChatFraction(0.4, 0)).toBe(0.4);
  });
});

describe("viewport guard", () => {
  test("the work row fits exactly at the sum of both minimums", () => {
    const threshold = CHAT_PANEL_MIN_WIDTH + CHAT_PREVIEW_MIN_WIDTH;
    expect(chatViewportFits(threshold)).toBe(true);
    expect(chatViewportFits(threshold - 1)).toBe(false);
  });
});

describe("resolveChatLayout", () => {
  const base = { open: true, requested: false, rowWidth: 1000, sidebarRoom: 300, sidebarRequested: false };

  test("a comfortable row shows the split beside the sidebar", () => {
    expect(resolveChatLayout(base)).toEqual({ chat: "split", sidebarYields: false });
    expect(resolveChatLayout({ ...base, rowWidth: CHAT_ROW_COMFORTABLE_WIDTH })).toEqual({ chat: "split", sidebarYields: false });
  });

  test("a crowded row takes the sidebar's room for the split", () => {
    expect(resolveChatLayout({ ...base, rowWidth: 658 })).toEqual({ chat: "split", sidebarYields: true });
  });

  test("a sidebar the user asked for stays, and Chat yields or covers Preview", () => {
    const asked = { ...base, rowWidth: 658, sidebarRequested: true };
    expect(resolveChatLayout(asked)).toEqual({ chat: "collapsed", sidebarYields: false });
    expect(resolveChatLayout({ ...asked, rowWidth: 720 })).toEqual({ chat: "split", sidebarYields: false });
  });

  test("Chat asked for where nothing makes room for the split covers Preview", () => {
    const narrow = { ...base, rowWidth: 560, sidebarRoom: 0 };
    expect(resolveChatLayout(narrow)).toEqual({ chat: "collapsed", sidebarYields: false });
    expect(resolveChatLayout({ ...narrow, open: false, requested: true })).toEqual({ chat: "overlay", sidebarYields: false });
  });

  test("a closed Chat takes nothing", () => {
    expect(resolveChatLayout({ ...base, open: false, rowWidth: 400 })).toEqual({ chat: "collapsed", sidebarYields: false });
  });
});

describe("panel state transitions", () => {
  // Driven through the real module against stubbed globals (the same pattern
  // as active-surface.test.ts): collapse/reopen must round-trip the fraction
  // and flip only the attribute, because the retained fraction is what makes
  // reopening land where the user left it.
  test("collapse and reopen retain the split fraction", async () => {
    const savedDocument = Reflect.get(globalThis, "document");
    const savedWindow = Reflect.get(globalThis, "window");
    const store = new Map<string, string>();
    const attributes: Record<string, string> = {};
    const properties: Record<string, string> = {};
    Reflect.set(globalThis, "document", {
      dispatchEvent: () => true,
      documentElement: {
        setAttribute: (name: string, value: string) => {
          attributes[name] = value;
        },
        getAttribute: (name: string) => attributes[name] ?? null,
        hasAttribute: (name: string) => name in attributes,
        toggleAttribute: (name: string, on: boolean) => { if (on) attributes[name] = ""; else delete attributes[name]; },
        removeAttribute: (name: string) => void delete attributes[name],
        style: {
          setProperty: (name: string, value: string) => {
            properties[name] = value;
          },
        },
      },
      querySelector: () => null,
      querySelectorAll: () => [],
    });
    Reflect.set(globalThis, "window", {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => void store.set(key, value),
        removeItem: (key: string) => void store.delete(key),
        get length() {
          return store.size;
        },
        key: (index: number) => [...store.keys()][index] ?? null,
      },
    });
    try {
      const { setChatPanelOpen, expandChatPanel, isChatPanelOpen } = await import("./surface");

      setChatPanelOpen(true);
      expect(isChatPanelOpen()).toBe(true);
      expect(attributes["data-chat-panel"]).toBe("open");
      const openFraction = properties["--chat-fraction"];

      setChatPanelOpen(false);
      expect(isChatPanelOpen()).toBe(false);
      expect(attributes["data-chat-panel"]).toBe("collapsed");

      expandChatPanel();
      expect(attributes["data-chat-panel"]).toBe("open");
      expect(properties["--chat-fraction"]).toBe(openFraction);

      // Expanding an already-open panel never collapses it.
      expandChatPanel();
      expect(attributes["data-chat-panel"]).toBe("open");
    } finally {
      Reflect.set(globalThis, "document", savedDocument);
      Reflect.set(globalThis, "window", savedWindow);
    }
  });
});

describe("chatMinimumHeight", () => {
  test("adds a usable transcript that still satisfies the transcript's own minimum share", () => {
    expect(chatMinimumHeight(120)).toBe(216);
    const height = chatMinimumHeight(260);
    expect(height - 260).toBeGreaterThanOrEqual(Math.floor(height * 0.35));
    // The share is capped at 12rem.
    expect(chatMinimumHeight(500)).toBe(692);
  });
});

describe("chatUsefulHeight", () => {
  test("holds a 180px transcript beside chrome that grows with the text", () => {
    expect(chatUsefulHeight()).toBe(420);
    expect(chatUsefulHeight(32)).toBe(660);
  });
});

describe("chatIsTight", () => {
  test("grows with the text, and a collapsed panel has no height to judge", () => {
    expect([575, 576].map(height => chatIsTight(height))).toEqual([true, false]);
    expect(chatIsTight(900, 32)).toBe(true);
    expect(chatIsTight(0)).toBe(false);
  });
});
