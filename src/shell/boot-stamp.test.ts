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
import { ACTIVE_TAB_KEY, opensDocumentAddress, readActiveTabPreference, readPaneState, SIDEBAR_PANES_KEY, type TouchTab } from "./state";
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
  /** The page load: its address, the page it came from, and its kind. */
  load?: { url: string; referrer?: string; type?: string };
  /** The page is a Hub's workspace page. */
  hub?: boolean;
  innerWidth?: number;
  /** Receives the panes and rail state the script after the rail applies. */
  onSidebar?: (sidebar: BootSidebar) => void;
};

type BootSidebar = { panes: Record<string, { visible: boolean; collapsed: boolean }>; collapsed: boolean };

/** Runs the real inline script and returns everything it stamped: attributes
 *  under their names, style custom properties under theirs (the `--` prefix
 *  keeps the two namespaces from colliding). */
function runBootStamp(options: StampOptions = {}): Record<string, string> {
  const { basePath = null, store = new Map<string, string>(), coarse = false } = options;
  const attributes: Record<string, string> = {};
  const probes: { className: string }[] = [];
  const documentStub = {
    referrer: options.load?.referrer ?? "",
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
        : selector === 'meta[name="uatu-hub"]' && options.hub ? { getAttribute: () => "true" } : null,
  };
  const windowStub = {
    innerWidth: options.innerWidth ?? 1440,
    location: { href: options.load?.url ?? "http://localhost/" },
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
  let bootSidebar: BootSidebar | undefined;
  Object.defineProperty(windowStub, "uatuBootSidebar", {
    configurable: true,
    get: () => bootSidebar,
    set: (value: BootSidebar) => { bootSidebar = value; options.onSidebar?.(value); },
  });
  const performanceStub = { getEntriesByType: () => [{ type: options.load?.type ?? "navigate" }] };
  new Function("document", "window", "performance", bootStampSource)(documentStub, windowStub, performanceStub);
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

  test("a document's address shows Preview; the root, a reload and a way back keep the last tab", () => {
    const basePath = "/s/uatu/";
    const at = (path: string) => `https://hub.example${path}`;
    const cases: { load: NonNullable<StampOptions["load"]>; preview: boolean }[] = [
      { load: { url: at("/s/uatu/docs/setup.md") }, preview: true },
      { load: { url: at("/s/uatu/docs/setup.md"), referrer: "https://chat.example/" }, preview: true },
      { load: { url: at("/s/uatu/docs/setup.md"), referrer: at("/login?next=%2Fs%2Fuatu%2Fdocs%2Fsetup.md") }, preview: true },
      { load: { url: at("/s/uatu/docs/setup.md"), referrer: at("/s/uatu/README.md") }, preview: true },
      { load: { url: at("/s/uatu/docs/setup.md"), referrer: at("/settings") }, preview: false },
      { load: { url: at("/s/uatu/docs/setup.md"), type: "reload" }, preview: false },
      { load: { url: at("/s/uatu/docs/setup.md"), type: "back_forward" }, preview: false },
      { load: { url: at("/s/uatu/") }, preview: false },
      { load: { url: at("/s/uatu") }, preview: false },
    ];
    for (const { load, preview } of cases) {
      const store = new Map<string, string>();
      seed(store, ACTIVE_TAB_KEY, "chat", basePath);
      const stamped = runBootStamp({ basePath, store, load })["data-active-tab"];
      expect(stamped, JSON.stringify(load)).toBe(preview ? "preview" : "chat");
      expect(opensDocumentAddress({ url: load.url, basePath, referrer: load.referrer ?? "", navigationType: load.type ?? "navigate" }), JSON.stringify(load)).toBe(preview);
    }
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

describe("boot stamp — the sidebar", () => {
  const sidebarOf = (store: Map<string, string>, coarse = false, innerWidth = 1440): BootSidebar => {
    let found: BootSidebar | undefined;
    runBootStamp({ store, coarse, innerWidth, onSidebar: sidebar => { found = sidebar; } });
    return found!;
  };

  test("the width is the stored one within its limits, or the default", () => {
    for (const [stored, width] of [[null, "320px"], ["480", "480px"], ["12", "320px"], ["9999", "620px"], ["wide", "320px"]] as const) {
      const store = new Map<string, string>();
      if (stored !== null) seed(store, "uatu:sidebar-width", stored);
      expect(runBootStamp({ store })["--sidebar-width"]).toBe(width);
    }
  });

  test("the panes are readPaneState's", () => {
    for (const stored of [null, "not json", "null", "{}", JSON.stringify({ search: { visible: true, collapsed: true }, files: { visible: false }, "git-log": { visible: "yes", collapsed: 1 } })]) {
      const store = new Map<string, string>();
      if (stored !== null) seed(store, SIDEBAR_PANES_KEY, stored);
      const expected = Object.fromEntries(Object.entries(readPaneState(presentationStorage(rawStorage(store), "/")))
        .map(([id, { visible, collapsed }]) => [id, { visible, collapsed }]));
      expect(sidebarOf(store).panes).toEqual(expected);
    }
  });

  test("touch mode expands one shown pane: the last, else Files, else the first shown", () => {
    const expanded = (values: Record<string, string>) => {
      const store = new Map<string, string>();
      for (const [key, value] of Object.entries(values)) seed(store, key, value);
      return Object.entries(sidebarOf(store, true).panes).filter(([, pane]) => pane.visible && !pane.collapsed).map(([id]) => id);
    };
    expect(expanded({})).toEqual(["files"]);
    expect(expanded({ "uatu:touch-expanded-pane": "change-overview" })).toEqual(["change-overview"]);
    expect(expanded({ "uatu:touch-expanded-pane": "none" })).toEqual([]);
    expect(expanded({ [SIDEBAR_PANES_KEY]: JSON.stringify({ files: { visible: false } }) })).toEqual(["change-overview"]);
    // The last one is hidden: Files, not the first in order.
    expect(expanded({ "uatu:touch-expanded-pane": "git-log" })).toEqual(["files"]);
  });

  test("the rail stands for a collapsed sidebar, and for one that yields to an open Chat", () => {
    expect(sidebarOf(new Map()).collapsed).toBe(false);
    const collapsed = new Map<string, string>();
    seed(collapsed, "uatu:sidebar-collapsed", "1");
    expect(sidebarOf(collapsed).collapsed).toBe(true);
    const yields = new Map<string, string>();
    seed(yields, CHAT_PANEL_KEY, JSON.stringify({ open: true, fraction: 0.4 }));
    seed(yields, "uatu:sidebar-width", "620");
    expect(sidebarOf(yields, false, 1440).collapsed).toBe(false);
    expect(sidebarOf(yields, false, 1390).collapsed).toBe(true);
  });

  test("the switcher's and the terminal's places are kept where they are expected", () => {
    expect(runBootStamp()).not.toHaveProperty("data-hub-pending");
    expect(runBootStamp({ hub: true })).toHaveProperty("data-hub-pending");
    expect(runBootStamp()).toHaveProperty("data-terminal-pending");
    const absent = new Map<string, string>();
    seed(absent, "uatu:terminal-absent", "1");
    expect(runBootStamp({ store: absent })).not.toHaveProperty("data-terminal-pending");
  });
});
