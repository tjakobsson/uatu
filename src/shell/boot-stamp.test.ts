// The pre-paint stamp in index.html is a classic inline <script> — the only
// thing that runs before <body> is parsed, and therefore the only place the
// data-ui-mode / data-active-tab attributes can be set without letting a touch
// device flash a frame of desktop layout. Being inline HTML, it cannot import
// resolveUiMode / readActiveTabPreference, so it restates them.
//
// This suite is what keeps the restatement honest: it extracts the actual
// script out of index.html, executes it against stubbed globals, and asserts
// it agrees with the TypeScript resolvers over the full input matrix. The
// storage prefix is pinned by writing through presentationStorage() rather
// than hardcoding it here, so a change to the prefix scheme fails loudly
// instead of silently reading null forever.

import { describe, expect, test } from "bun:test";

import { presentationStorage } from "./presentation-storage";
import { tabBarPlacement } from "./screen-edges";
import { resolveUiMode, UI_MODE_KEY } from "./ui-mode";
import { ACTIVE_TAB_KEY, readActiveTabPreference, type TouchTab } from "./state";
import { CHAT_PANEL_KEY, readChatPanelPreference } from "../chat/surface";

const html = await Bun.file(`${import.meta.dir}/../index.html`).text();

// Pulled out with a real HTML parser rather than a regex. Matching tags by
// pattern is exactly what CodeQL's js/bad-tag-filter warns about — the
// obvious /<script>([\s\S]*?)<\/script>/ silently misses <SCRIPT> and any
// attribute that appears later — and it would still have to know which of
// the shell's scripts is which. HTMLRewriter settles both: the boot stamp is
// the scripts with no src (one in the head, one at the top of the body that
// needs the stylesheet), where app.ts's is <script type="module" src>.
const bootStampSource = await (async () => {
  const chunks: string[] = [];
  let capturing = false;
  const parsed = new HTMLRewriter()
    .on("script", {
      element: element => {
        capturing = element.getAttribute("src") === null;
      },
      text: chunk => {
        if (capturing) chunks.push(chunk.text);
      },
    })
    .transform(new Response(html));
  await parsed.text();
  if (chunks.length === 0) throw new Error("index.html has no inline boot-stamp script");
  return chunks.join("");
})();

/** Backing map for a Storage the presentation wrapper can write through. */
function rawStorage(store: Map<string, string>): Storage {
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: key => store.get(key) ?? null,
    key: index => [...store.keys()][index] ?? null,
    removeItem: key => {
      store.delete(key);
    },
    setItem: (key, value) => {
      store.set(key, value);
    },
  } as Storage;
}

type StampOptions = {
  basePath?: string | null;
  store?: Map<string, string>;
  coarse?: boolean;
  noMatchMedia?: boolean;
  throwOnRead?: boolean;
  /** The side insets the stylesheet's probe resolves to, in points. Absent: the page cannot measure yet. */
  insets?: { left: number; right: number };
};

/** Runs the real inline script and returns everything it stamped: attributes
 *  under their names, style custom properties under theirs (the `--` prefix
 *  keeps the two namespaces from colliding). */
function runBootStamp(options: StampOptions = {}): Record<string, string> {
  const { basePath = null, store = new Map<string, string>(), coarse = false } = options;
  const attributes: Record<string, string> = {};
  const probes: { className: string }[] = [];
  const documentStub = {
    documentElement: {
      setAttribute: (name: string, value: string) => {
        attributes[name] = value;
      },
      style: {
        setProperty: (name: string, value: string) => {
          attributes[name] = value;
        },
      },
      appendChild: (child: { className: string }) => {
        probes.push(child);
      },
      removeChild: (child: { className: string }) => {
        probes.splice(probes.indexOf(child), 1);
      },
    },
    ...(options.insets ? { createElement: () => ({ className: "" }) } : {}),
    querySelector: (selector: string) =>
      selector === 'meta[name="uatu-base-path"]' && basePath !== null
        ? { getAttribute: () => basePath }
        : null,
  };
  const windowStub = {
    localStorage: {
      getItem: (key: string) => {
        if (options.throwOnRead) throw new Error("denied");
        return store.get(key) ?? null;
      },
    },
    matchMedia: options.noMatchMedia ? undefined : () => ({ matches: coarse }),
    // Only the stylesheet's probe class resolves the insets.
    getComputedStyle: (element: { className: string }) => {
      const resolved = element.className === "desktop-safe-area-probe" && probes.includes(element);
      return { paddingLeft: `${resolved ? options.insets?.left ?? 0 : 0}px`, paddingRight: `${resolved ? options.insets?.right ?? 0 : 0}px` };
    },
  };
  new Function("document", "window", bootStampSource)(documentStub, windowStub);
  if (probes.length > 0) throw new Error("the boot stamp left its probe in the document");
  return attributes;
}

/** Seeds a value under the same prefix the app writes through. */
function seed(store: Map<string, string>, key: string, value: string, basePath = "/"): void {
  presentationStorage(rawStorage(store), basePath).setItem(key, value);
}

describe("boot stamp — data-ui-mode", () => {
  test("fine pointer with no override matches resolveUiMode", () => {
    expect(runBootStamp({ coarse: false })["data-ui-mode"]).toBe(resolveUiMode(null, false));
  });

  test("coarse pointer with no override matches resolveUiMode", () => {
    expect(runBootStamp({ coarse: true })["data-ui-mode"]).toBe(resolveUiMode(null, true));
  });

  test("a stored override wins over the pointer default, both directions", () => {
    for (const [stored, coarse] of [
      ["desktop", true],
      ["touch", false],
    ] as const) {
      const store = new Map<string, string>();
      seed(store, UI_MODE_KEY, stored);
      expect(runBootStamp({ store, coarse })["data-ui-mode"]).toBe(
        resolveUiMode(stored, coarse),
      );
    }
  });

  test("an unrecognized stored value falls back to the pointer default", () => {
    const store = new Map<string, string>();
    seed(store, UI_MODE_KEY, "phablet");
    expect(runBootStamp({ store, coarse: true })["data-ui-mode"]).toBe(
      resolveUiMode("phablet", true),
    );
  });

  test("a missing matchMedia degrades to desktop rather than throwing", () => {
    expect(() => runBootStamp({ noMatchMedia: true })).not.toThrow();
    expect(runBootStamp({ noMatchMedia: true })["data-ui-mode"]).toBe("desktop");
  });

  test("a throwing localStorage degrades to the pointer default", () => {
    expect(runBootStamp({ throwOnRead: true, coarse: true })["data-ui-mode"]).toBe("touch");
  });
});

describe("boot stamp — data-active-tab", () => {
  test("no stored preference matches readActiveTabPreference's default", () => {
    expect(runBootStamp()["data-active-tab"]).toBe(readActiveTabPreference(null));
  });

  test("each valid stored tab round-trips", () => {
    for (const tab of ["files", "preview", "chat", "terminal"] as TouchTab[]) {
      const store = new Map<string, string>();
      seed(store, ACTIVE_TAB_KEY, tab);
      expect(runBootStamp({ store })["data-active-tab"]).toBe(
        readActiveTabPreference(presentationStorage(rawStorage(store), "/")),
      );
    }
  });

  test("an unrecognized stored tab falls back to preview", () => {
    const store = new Map<string, string>();
    seed(store, ACTIVE_TAB_KEY, "settings");
    expect(runBootStamp({ store })["data-active-tab"]).toBe("preview");
  });
});

describe("boot stamp — data-chat-panel", () => {
  test("no stored preference matches readChatPanelPreference's default", () => {
    const stamped = runBootStamp();
    const expected = readChatPanelPreference(null);
    expect(stamped["data-chat-panel"]).toBe(expected.open ? "open" : "collapsed");
    expect(stamped["--chat-fraction"]).toBe(String(expected.fraction));
  });

  test("a stored open panel and fraction round-trip", () => {
    const store = new Map<string, string>();
    seed(store, CHAT_PANEL_KEY, '{"open":true,"fraction":0.55}');
    const stamped = runBootStamp({ store });
    const expected = readChatPanelPreference(presentationStorage(rawStorage(store), "/"));
    expect(stamped["data-chat-panel"]).toBe(expected.open ? "open" : "collapsed");
    expect(stamped["--chat-fraction"]).toBe(String(expected.fraction));
  });

  test("an out-of-bounds fraction is clamped in agreement with the reader", () => {
    for (const raw of ['{"open":true,"fraction":7}', '{"open":true,"fraction":0.001}']) {
      const store = new Map<string, string>();
      seed(store, CHAT_PANEL_KEY, raw);
      const stamped = runBootStamp({ store });
      const expected = readChatPanelPreference(presentationStorage(rawStorage(store), "/"));
      expect(stamped["--chat-fraction"]).toBe(String(expected.fraction));
    }
  });

  test("malformed storage degrades to the defaults in agreement with the reader", () => {
    for (const raw of ["not json", '{"open":"yes","fraction":"wide"}']) {
      const store = new Map<string, string>();
      seed(store, CHAT_PANEL_KEY, raw);
      const stamped = runBootStamp({ store });
      const expected = readChatPanelPreference(presentationStorage(rawStorage(store), "/"));
      expect(stamped["data-chat-panel"]).toBe(expected.open ? "open" : "collapsed");
      expect(stamped["--chat-fraction"]).toBe(String(expected.fraction));
    }
  });

  test("a throwing localStorage stamps the collapsed default", () => {
    expect(runBootStamp({ throwOnRead: true })["data-chat-panel"]).toBe("collapsed");
  });
});

describe("boot stamp — base-path scoping", () => {
  test("reads the prefix the app writes under a base path", () => {
    const store = new Map<string, string>();
    seed(store, UI_MODE_KEY, "touch", "/s/abc/");
    expect(runBootStamp({ store, basePath: "/s/abc/", coarse: false })["data-ui-mode"]).toBe(
      "touch",
    );
  });

  test("does not leak another session's preference across base paths", () => {
    const store = new Map<string, string>();
    seed(store, UI_MODE_KEY, "touch", "/s/abc/");
    // No meta tag => base path "/", a different storage scope entirely.
    expect(runBootStamp({ store, basePath: null, coarse: false })["data-ui-mode"]).toBe("desktop");
  });
});

describe("boot stamp — data-tab-bar", () => {
  test("every pair of side insets matches tabBarPlacement", () => {
    for (const left of [0, 21, 59, 71, 72, 84, 90]) {
      for (const right of [0, 21, 59, 71, 72, 84, 90]) {
        expect(runBootStamp({ insets: { left, right } })["data-tab-bar"], `left ${left}, right ${right}`).toBe(tabBarPlacement({ left, right }));
      }
    }
  });

  test("a page that cannot measure yet gets the bottom bar", () => {
    expect(runBootStamp()["data-tab-bar"]).toBe("bottom");
  });
});
