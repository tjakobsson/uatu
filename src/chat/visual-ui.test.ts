import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { renderChatMarkdown } from "./markdown";
import { inlineZoomOf } from "../zoom/inline";
import { decorateChatVisuals, reconcileChatVisuals, releaseChatVisuals, scrollTranscriptForReader } from "./visual-ui";
import { TimelineAnchorController } from "./anchor";
import { CoordinatedScrollOwner } from "./coordinated-scroll";
const VISUAL_ID = "a".repeat(64);

// linkedom has no ResizeObserver: this one keeps what is observed, each with
// a way to notify it as a browser does (with an empty box, as for an element
// that left the document), until it is disconnected. linkedom's window writes
// through to the global object, so `restore` puts the global back.
function fakeResizeObserver(window: any): { observed: Map<Element, () => void>; restore: () => void } {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
  const observed = new Map<Element, () => void>();
  window.ResizeObserver = class {
    private readonly targets: Element[] = [];
    constructor(private readonly callback: (entries: unknown[]) => void) {}
    observe(target: Element) {
      this.targets.push(target);
      observed.set(target, () => this.callback([{ target, contentRect: { width: 0, height: 0 } }]));
    }
    disconnect() { for (const target of this.targets) observed.delete(target); }
  };
  return {
    observed,
    restore() {
      if (saved) Object.defineProperty(globalThis, "ResizeObserver", saved);
      else Reflect.deleteProperty(globalThis, "ResizeObserver");
    },
  };
}

describe("chat visual controls", () => {
  test.each(["file", "fence"] as const)("captured %s SVG source and copy preserve a leading BOM, CRLF and encoded text", async kind => {
    const oldFetch = globalThis.fetch;
    const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const source = '\uFEFF<svg><text>Original &amp; source</text></svg>\r\n';
    const bytes = new TextEncoder().encode(source);
    const requests: string[] = [];
    const copied: string[] = [];
    globalThis.fetch = new Proxy(oldFetch, {
      apply(_target, _thisArg, args: Parameters<typeof fetch>) {
        requests.push(String(args[0]));
        return Promise.resolve(new Response(bytes, { headers: { "Content-Type": "text/plain; charset=utf-8" } }));
      },
    });
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
      clipboard: { async writeText(value: string) { copied.push(value); } },
    } });
    try {
      const markdown = kind === "file" ? "![Diagram](./bom.svg)" : `\`\`\`svg\r\n${source}\`\`\`\r\n`;
      const { document, window } = parseHTML(`<div id="root">${renderChatMarkdown(markdown, {
        visuals: [{ index: 0, status: "ready", id: VISUAL_ID, mimeType: "image/svg+xml" }],
      })}</div>`);
      const root = document.querySelector("#root") as unknown as HTMLElement;
      decorateChatVisuals(root);
      const tab = root.querySelector('[data-visual-tab="source"]')!;
      tab.dispatchEvent(new window.Event("click", { bubbles: true }));
      for (let i = 0; i < 8; i++) await Promise.resolve();
      expect(root.querySelector(".chat-visual-source code")?.textContent).toBe(source);
      const copy = root.querySelector<HTMLButtonElement>("[data-visual-copy]")!;
      expect(copy.disabled).toBe(false);
      copy.dispatchEvent(new window.Event("click", { bubbles: true }));
      for (let i = 0; i < 8; i++) await Promise.resolve();
      expect(copied).toEqual([source]);
      tab.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(requests).toEqual([`/api/chat/visuals/${VISUAL_ID}/source`]);
      expect(root.querySelector(".chat-visual-source code")?.textContent).toBe(source);
    } finally {
      globalThis.fetch = oldFetch;
      if (navigatorDescriptor) Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
      else Reflect.deleteProperty(globalThis, "navigator");
    }
  });

  test("a captured image moved into or out of a <summary>, at the same offset and snapshot, is rendered anew in its new mode, framed or plain", () => {
    const { document } = parseHTML('<div id="root"></div>');
    const root = document.querySelector("#root") as unknown as HTMLElement;
    const ready = [{ index: 0, status: "ready" as const, id: VISUAL_ID, mimeType: "image/png" }];
    // The image starts at offset 9 in both: inside a summary, or a paragraph.
    const plain = '<summary><img src="./a.png" alt="A"></summary>';
    const framed = '<p>      <img src="./a.png" alt="A"></p>';
    const render = (source: string) => {
      const stage = document.createElement("div") as unknown as HTMLElement;
      stage.innerHTML = renderChatMarkdown(source, { visuals: ready });
      reconcileChatVisuals(root, stage);
      root.replaceChildren(...Array.from(stage.childNodes));
      decorateChatVisuals(root);
    };
    root.innerHTML = renderChatMarkdown(framed, { visuals: ready });
    decorateChatVisuals(root);
    expect(root.querySelector(".media-zoom-frame")).not.toBeNull();
    render(plain);
    expect(root.querySelector(".media-zoom-frame")).toBeNull();
    expect(root.querySelector(".chat-visual-plain")).not.toBeNull();
    render(framed);
    expect(root.querySelector(".media-zoom-frame")).not.toBeNull();
    expect(root.querySelector(".chat-visual-plain")).toBeNull();
  });

  test("a visual a re-render does not reuse lets its zoom go, and one it reuses keeps it; clearing a timeline lets every one go", () => {
    const { document } = parseHTML('<div id="root"></div>');
    const root = document.querySelector("#root") as unknown as HTMLElement;
    const ready = (id: string) => [{ index: 0, status: "ready" as const, id, mimeType: "image/svg+xml" }];
    root.innerHTML = renderChatMarkdown("```svg\n<svg/>\n```\n", { visuals: ready(VISUAL_ID) });
    decorateChatVisuals(root);
    // Each controller, as it is let go.
    const released: string[] = [];
    const watch = (name: string) => {
      const zoom = inlineZoomOf(root.querySelector<HTMLElement>(".media-zoom-frame")!)!;
      const dispose = zoom.dispose.bind(zoom);
      zoom.dispose = () => { released.push(name); dispose(); };
    };
    watch("first");
    // The same snapshot again: the visual is reused, its zoom kept.
    const stage = document.createElement("div") as unknown as HTMLElement;
    stage.innerHTML = renderChatMarkdown("```svg\n<svg/>\n```\n\nMore.", { visuals: ready(VISUAL_ID) });
    reconcileChatVisuals(root, stage);
    root.replaceChildren(...Array.from(stage.childNodes));
    expect(released).toEqual([]);
    // Another snapshot in its place: the old visual is discarded with its zoom.
    stage.innerHTML = renderChatMarkdown("```svg\n<svg/>\n```\n", { visuals: ready("b".repeat(64)) });
    reconcileChatVisuals(root, stage);
    root.replaceChildren(...Array.from(stage.childNodes));
    expect(released).toEqual(["first"]);
    // A timeline cleared lets go of every visual's zoom it held.
    decorateChatVisuals(root);
    watch("second");
    releaseChatVisuals(root);
    expect(released).toEqual(["first", "second"]);
  });

  test("pending Source and focused Copy survive capture while handlers load only the newly issued immutable source", async () => {
    const oldFetch = globalThis.fetch;
    const requests: string[] = [];
    let finish!: (response: Response) => void;
    globalThis.fetch = (async input => {
      requests.push(String(input));
      return new Promise<Response>(resolve => { finish = resolve; });
    }) as typeof fetch;
    try {
      const { document, window } = parseHTML('<div id="root"></div>');
      const root = document.querySelector("#root") as unknown as HTMLElement;
      root.innerHTML = renderChatMarkdown("```svg\r\n<svg>prefix", { streaming: true, visuals: [{ index: 0, status: "pending" }] });
      decorateChatVisuals(root);
      root.querySelector('[data-visual-tab="source"]')!.dispatchEvent(new window.Event("click", { bubbles: true }));
      const oldCopy = root.querySelector("[data-visual-copy]");
      // linkedom has no native focus implementation. Test the logical-control
      // mapping here; Chromium/WebKit tests exercise actual keyboard focus.
      Object.defineProperty(document, "activeElement", { configurable: true, value: oldCopy });
      const stage = document.createElement("div") as unknown as HTMLElement;
      const completed = "```svg\r\n<svg>prefix completed</svg>\r\n```\r\n";
      stage.innerHTML = renderChatMarkdown(completed, { visuals: [{ index: 0, status: "ready", id: VISUAL_ID, mimeType: "image/svg+xml" }] });
      const focus = reconcileChatVisuals(root, stage);
      const nextCopy = stage.querySelector<HTMLButtonElement>("[data-visual-copy]")!;
      expect(focus).toBe(nextCopy);
      expect(nextCopy.disabled).toBe(false);
      expect(nextCopy.getAttribute("aria-disabled")).toBe("true");
      root.replaceChildren(...Array.from(stage.childNodes));
      decorateChatVisuals(root);
      expect(root.querySelector<HTMLElement>(".chat-visual-source")!.hidden).toBe(false);
      expect(root.querySelector('[data-visual-tab="source"]')!.getAttribute("aria-pressed")).toBe("true");
      expect(requests).toEqual([`/api/chat/visuals/${VISUAL_ID}/source`]);
      // No pending-prefix cache is passed off as captured bytes.
      expect(root.querySelector("code")!.textContent).not.toBe("<svg>prefix");
      const captured = '<svg>Immutable &amp; bytes</svg>\r\n';
      finish(new Response(captured));
      for (let i = 0; i < 8; i++) await Promise.resolve();
      expect(root.querySelector("code")!.textContent).toBe(captured);
      expect(nextCopy.hasAttribute("aria-disabled")).toBe(false);
      expect(nextCopy.disabled).toBe(false);
      const retained = root.querySelector(".chat-visual");
      const image = root.querySelector("img");
      stage.innerHTML = renderChatMarkdown(completed + "\nMore prose.", { visuals: [{ index: 0, status: "ready", id: VISUAL_ID, mimeType: "image/svg+xml" }] });
      reconcileChatVisuals(root, stage);
      root.replaceChildren(...Array.from(stage.childNodes));
      decorateChatVisuals(root);
      expect(root.querySelector(".chat-visual")).toBe(retained);
      expect(root.querySelector("img")).toBe(image);
      expect(root.querySelector("code")!.textContent).toBe(captured);
      expect(requests).toHaveLength(1);
    } finally { globalThis.fetch = oldFetch; }
  });

  test("a stale source response cannot populate the replacement snapshot at the same occurrence", async () => {
    const oldFetch = globalThis.fetch;
    const replies: Array<(response: Response) => void> = [];
    globalThis.fetch = new Proxy(oldFetch, {
      apply() { return new Promise<Response>(resolve => { replies.push(resolve); }); },
    });
    try {
      const { document, window } = parseHTML('<div id="root"></div>');
      const root = document.querySelector("#root") as unknown as HTMLElement;
      const markdown = "```svg\n<svg/>\n```\n";
      const render = (id: string) => renderChatMarkdown(markdown, { visuals: [{ index: 0, status: "ready", id, mimeType: "image/svg+xml" }] });
      root.innerHTML = render(VISUAL_ID);
      decorateChatVisuals(root);
      root.querySelector('[data-visual-tab="source"]')!.dispatchEvent(new window.Event("click", { bubbles: true }));
      const stage = document.createElement("div") as unknown as HTMLElement;
      stage.innerHTML = render("b".repeat(64));
      reconcileChatVisuals(root, stage);
      root.replaceChildren(...Array.from(stage.childNodes));
      decorateChatVisuals(root);
      expect(replies).toHaveLength(2);
      replies[0]!(new Response("old snapshot"));
      for (let i = 0; i < 8; i++) await Promise.resolve();
      expect(root.querySelector("code")!.textContent).toBe("");
      expect(root.querySelector("[data-visual-copy]")!.hasAttribute("disabled")).toBe(true);
      replies[1]!(new Response("replacement snapshot"));
      for (let i = 0; i < 8; i++) await Promise.resolve();
      expect(root.querySelector("code")!.textContent).toBe("replacement snapshot");
      expect(root.querySelector<HTMLElement>(".chat-visual-source")!.hidden).toBe(false);
    } finally { globalThis.fetch = oldFetch; }
  });

  test("copy waits for source loading, not for network work inside the copy click", async () => {
    const oldFetch = globalThis.fetch;
    let finish!: (response: Response) => void;
    globalThis.fetch = new Proxy(oldFetch, {
      apply() { return new Promise<Response>(resolve => { finish = resolve; }); },
    });
    try {
      const { document, window } = parseHTML(`<div id="root">${renderChatMarkdown("![Diagram](./slow.svg)", {
        visuals: [{ index: 0, status: "ready", id: VISUAL_ID, mimeType: "image/svg+xml" }],
      })}</div>`);
      const root = document.querySelector("#root") as unknown as HTMLElement;
      const copy = root.querySelector<HTMLButtonElement>("[data-visual-copy]")!;
      expect(copy.hasAttribute("disabled")).toBe(true);
      decorateChatVisuals(root);
      root.querySelector('[data-visual-tab="source"]')!.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(copy.hasAttribute("disabled")).toBe(true);
      finish(new Response("<svg/>", { headers: { "Content-Type": "text/plain" } }));
      for (let i = 0; i < 8; i++) await Promise.resolve();
      expect(copy.disabled).toBe(false);
      expect(root.querySelector(".chat-visual-source code")?.textContent).toBe("<svg/>");
      expect(root.querySelector<HTMLElement>(".chat-visual")?.dataset.visualSourceLoaded).toBe("true");
    } finally { globalThis.fetch = oldFetch; }
  });
  test("a ready visual gets inline zoom, with no control nested in its named button", () => {
    const { document } = parseHTML(`<div id="root">${renderChatMarkdown("```svg\n<svg/>\n```", {
      visuals: [{ index: 0, status: "ready", id: VISUAL_ID, mimeType: "image/svg+xml" }],
    })}</div>`);
    const root = document.querySelector("#root") as unknown as HTMLElement;
    const frame = root.querySelector<HTMLElement>(".media-zoom-frame")!;
    // No inline controls until the controller has measured the visual.
    expect(frame.classList.contains("is-small")).toBe(true);
    decorateChatVisuals(root);
    expect(frame.getAttribute("data-zoom-state")).toBe(JSON.stringify({ tx: 0, ty: 0, scale: 1 }));
    expect(frame.style.touchAction).toBe("");
    expect(frame.querySelector(":scope > .media-zoom-clip > button.chat-visual-enlarge")?.getAttribute("aria-label")).toBe("Enlarge SVG graphic");
    expect(root.querySelectorAll("button button, button a, a button")).toHaveLength(0);
  });

  test("a streamed text delta keeps a retained visual's inline zoom", () => {
    const { document, window } = parseHTML('<div id="root"></div>');
    const root = document.querySelector("#root") as unknown as HTMLElement;
    const visuals = [{ index: 0, status: "ready" as const, id: VISUAL_ID, mimeType: "image/png" }];
    const markdown = "![Shot](./shot.png)";
    root.innerHTML = renderChatMarkdown(markdown, { streaming: true, visuals });
    decorateChatVisuals(root);
    const frame = root.querySelector<HTMLElement>(".media-zoom-frame")!;
    // linkedom does no layout; give the frame and its image the box a browser would.
    for (const element of [frame, frame.querySelector("img")!]) {
      Object.defineProperty(element, "getBoundingClientRect", {
        value: () => ({ left: 0, top: 0, x: 0, y: 0, right: 400, bottom: 300, width: 400, height: 300 }),
      });
    }
    frame.querySelector('[data-zoom-action="zoom-in"]')!.dispatchEvent(new window.Event("click", { bubbles: true }));
    const zoomed = frame.getAttribute("data-zoom-state");
    expect(JSON.parse(zoomed!).scale).toBeCloseTo(1.25, 6);

    const stage = document.createElement("div") as unknown as HTMLElement;
    stage.innerHTML = renderChatMarkdown(`${markdown}\n\nMore prose.`, { streaming: true, visuals });
    reconcileChatVisuals(root, stage);
    root.replaceChildren(...Array.from(stage.childNodes));
    decorateChatVisuals(root);
    expect(root.textContent).toContain("More prose.");
    expect(root.querySelector(".media-zoom-frame")).toBe(frame);
    expect(frame.getAttribute("data-zoom-state")).toBe(zoomed);
    expect(frame.classList.contains("is-zoomed")).toBe(true);
  });

  test("a completed decode failure shows the original reference even before binding", () => {
    const { document } = parseHTML(`<div id="root">${renderChatMarkdown('![Broken <shot>](./broken.png)', {
      visuals: [{ index: 0, status: "ready", id: VISUAL_ID, mimeType: "image/png" }],
    })}<p id="remaining">Keep reading this reply.</p></div>`);
    const root = document.querySelector("#root") as unknown as HTMLElement;
    const image = root.querySelector("img")!;
    // DOM-only tests cannot decode. Match a real browser's completed failure;
    // the browser suite separately exercises invalid PNG/JPEG bytes.
    Object.defineProperties(image, { complete: { value: true }, naturalWidth: { value: 0 } });
    decorateChatVisuals(root);
    decorateChatVisuals(root);
    const fallback = root.querySelector<HTMLElement>(".chat-visual-fallback")!;
    expect(fallback.hidden).toBe(false);
    expect(fallback.textContent).toBe("Could not display Broken <shot>. ./broken.png");
    expect(root.querySelector(".chat-visual-reference")?.textContent).toBe("./broken.png");
    expect(root.querySelector(".chat-visual-enlarge")).toBeNull();
    expect(root.querySelector("#remaining")?.textContent).toBe("Keep reading this reply.");
  });

  test("an image error reveals the inert fallback without removing SVG source controls", () => {
    const svg = '<svg><text>Exact &amp; source</text></svg>\n';
    const { document, window } = parseHTML(`<div id="root">${renderChatMarkdown(`\`\`\`svg\n${svg}\`\`\``, {
      visuals: [{ index: 0, status: "ready", id: VISUAL_ID, mimeType: "image/svg+xml" }],
    })}</div>`);
    const root = document.querySelector("#root") as unknown as HTMLElement;
    const image = root.querySelector("img")!;
    Object.defineProperties(image, { complete: { value: false }, naturalWidth: { value: 0 } });
    decorateChatVisuals(root);
    expect(root.querySelector<HTMLElement>(".chat-visual-fallback")!.hidden).toBe(true);
    expect(root.querySelector(".chat-visual-enlarge")).not.toBeNull();
    image.dispatchEvent(new window.Event("error"));
    expect(root.querySelector<HTMLElement>(".chat-visual-fallback")!.hidden).toBe(false);
    expect(root.querySelector(".chat-visual-enlarge")).toBeNull();
    // The zoom toolbar goes with its media.
    expect(root.querySelector(".media-zoom-frame, .media-zoom-toolbar")).toBeNull();
    expect(root.querySelector('[data-visual-tab="source"]')).not.toBeNull();
    expect(root.querySelector("[data-visual-copy]")).not.toBeNull();
    expect(root.querySelector(".chat-visual-source code")).not.toBeNull();
  });

  test("a decode failure releases the inline zoom it removes, so nothing keeps observing the reply", () => {
    const { document, window } = parseHTML(`<div id="root">${renderChatMarkdown("![Shot](./shot.png)", {
      visuals: [{ index: 0, status: "ready", id: VISUAL_ID, mimeType: "image/png" }],
    })}</div>`);
    const { observed, restore } = fakeResizeObserver(window);
    try {
      const root = document.querySelector("#root") as unknown as HTMLElement;
      const image = root.querySelector("img")!;
      Object.defineProperties(image, { complete: { value: false }, naturalWidth: { value: 0 } });
      decorateChatVisuals(root);
      expect(observed.size).toBeGreaterThan(0);
      image.dispatchEvent(new window.Event("error"));
      expect(root.querySelector(".media-zoom-frame")).toBeNull();
      expect(observed.size).toBe(0);
    } finally {
      restore();
    }
  });

  test("a visual a conversation switch clears lets go of its observers; one streaming retains keeps them", () => {
    const { document, window } = parseHTML('<div id="root"></div>');
    const { observed, restore } = fakeResizeObserver(window);
    try {
      const root = document.querySelector("#root") as unknown as HTMLElement;
      const visuals = [{ index: 0, status: "ready" as const, id: VISUAL_ID, mimeType: "image/png" }];
      const markdown = "![Shot](./shot.png)";
      root.innerHTML = renderChatMarkdown(markdown, { streaming: true, visuals });
      decorateChatVisuals(root);
      const count = observed.size;
      expect(count).toBeGreaterThan(0);
      // Streaming retains the visual's node: its observers stay.
      const stage = document.createElement("div") as unknown as HTMLElement;
      stage.innerHTML = renderChatMarkdown(`${markdown}\n\nMore prose.`, { streaming: true, visuals });
      reconcileChatVisuals(root, stage);
      root.replaceChildren(...Array.from(stage.childNodes));
      for (const notify of Array.from(observed.values())) notify();
      expect(observed.size).toBe(count);
      // Another conversation: the timeline is cleared.
      root.replaceChildren();
      for (const notify of Array.from(observed.values())) notify();
      expect(observed.size).toBe(0);
    } finally {
      restore();
    }
  });

  for (const attributes of ['id="chat-aside-answer"', 'class="chat-request-plan"', 'class="chat-subagent-result"']) {
    test(`uncaptured ${attributes} keeps visible source and idempotent ordinary code-copy controls`, () => {
      const previousDocument = Reflect.get(globalThis, "document");
      const svg = '<svg><text>&amp; &quot; &#38;</text></svg>\n';
      const markdown = `\`\`\`svg\n${svg}\`\`\`\n\n\`\`\`js\nconst value = 1;\n\`\`\`\n\n![Local](./diagram.svg)\n\n![Remote](https://example.invalid/track.png)`;
      const { document } = parseHTML(`<div id="root"><div ${attributes}>${renderChatMarkdown(markdown)}</div></div>`);
      Reflect.set(globalThis, "document", document);
      try {
        const root = document.querySelector("#root") as unknown as HTMLElement;
        const content = root.firstElementChild as HTMLElement;
        decorateChatVisuals(root);
        const copy = content.querySelector("pre > .code-copy");
        decorateChatVisuals(content);
        expect(content.querySelector("pre > code.hljs.language-svg")?.textContent).toBe(svg);
        expect(content.querySelector("pre > code")?.closest("[hidden]")).toBeNull();
        expect(content.querySelectorAll("pre > .code-copy")).toHaveLength(2);
        expect(content.querySelector("pre > .code-copy")).toBe(copy);
        expect(copy?.getAttribute("aria-label")).toBe("Copy code to clipboard");
        expect(content.querySelector(".chat-visual, [data-visual-tab], img, svg")).toBeNull();
        expect(content.querySelector(".chat-visual-reference")?.textContent).toBe("./diagram.svg");
        expect(content.querySelector('a[href="https://example.invalid/track.png"]')).not.toBeNull();
      } finally {
        if (previousDocument === undefined) Reflect.deleteProperty(globalThis, "document");
        else Reflect.set(globalThis, "document", previousDocument);
      }
    });
  }

  test("ordinary assistant code copying remains owned by the timeline renderer", () => {
    const { document } = parseHTML(`<div class="chat-assistant-content">${renderChatMarkdown("```svg\n<svg/>\n```")}</div>`);
    const root = document.querySelector("div") as unknown as HTMLElement;
    decorateChatVisuals(root);
    expect(root.querySelector("pre > code")?.textContent).toBe("<svg/>\n");
    expect(root.querySelector("button")).toBeNull();
  });

  test("file SVG source loads once from the issued source route, not its original path", async () => {
    const oldFetch = globalThis.fetch;
    const requests: string[] = [];
    globalThis.fetch = (async input => {
      requests.push(String(input));
      return new Response('<svg><text>Original &amp; source</text></svg>');
    }) as typeof fetch;
    try {
      const { document, window } = parseHTML(`<div id="root">${renderChatMarkdown("![Diagram](./diagram.svg)", {
        visuals: [{ index: 0, status: "ready", id: VISUAL_ID, mimeType: "image/svg+xml" }],
      })}</div>`);
      const root = document.querySelector("#root") as unknown as HTMLElement;
      decorateChatVisuals(root);
      root.querySelector('[data-visual-tab="source"]')!.dispatchEvent(new window.Event("click", { bubbles: true }));
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
      expect(requests).toEqual([`/api/chat/visuals/${VISUAL_ID}/source`]);
      expect(root.querySelector(".chat-visual-source code")?.textContent).toContain("Original &amp; source");
      root.querySelector('[data-visual-tab="source"]')!.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(requests).toHaveLength(1);
    } finally { globalThis.fetch = oldFetch; }
  });

  test("a visual's edge handoff scrolls a managed transcript through its scroll owner, and any other scroller itself", () => {
    const { document } = parseHTML('<div id="timeline"></div><div id="other"></div>');
    const scroller = (id: string, start: number) => {
      const element = document.getElementById(id) as unknown as HTMLElement;
      let top = start;
      const writes: number[] = [];
      Object.defineProperties(element, {
        scrollTop: { get: () => top, set: value => { top = Math.max(0, Math.min(value, 300)); writes.push(top); } },
        scrollHeight: { get: () => 600 }, clientHeight: { get: () => 300 },
      });
      (element as any).scrollBy = ({ top: by }: ScrollToOptions) => { element.scrollTop = top + (by ?? 0); };
      return { element, writes };
    };
    const timeline = scroller("timeline", 300);
    const anchor = new TimelineAnchorController();
    let active = true;
    const owner = new CoordinatedScrollOwner(timeline.element, {
      anchor, active: () => active,
      measure: () => ({ scrollTop: timeline.element.scrollTop, scrollHeight: 600, clientHeight: 300, items: [] }),
      requestFrame: () => 0, cancelFrame: () => {},
    });
    try {
      expect(anchor.isPinned()).toBe(true);
      scrollTranscriptForReader(timeline.element, -40);
      // The owner took it as the reader's: following paused, position moved.
      expect(anchor.isPinned()).toBe(false);
      expect(timeline.element.scrollTop).toBe(260);
      // An owner that is not active now is still the one writer: it scrolls,
      // never the scroller by itself.
      active = false;
      (timeline.element as any).scrollBy = () => { throw new Error("scrolled around its owner"); };
      scrollTranscriptForReader(timeline.element, -20);
      expect(timeline.element.scrollTop).toBe(240);
    } finally { owner.dispose(); }
    const other = scroller("other", 100);
    scrollTranscriptForReader(other.element, 30);
    expect(other.element.scrollTop).toBe(130);
  });
});
