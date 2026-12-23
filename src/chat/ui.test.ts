import { afterAll, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import type { ChatApiClient } from "./client";
import type { RevealOptions } from "./coordinated-scroll";
import { resetUsagePaneForTests } from "./usage-pane";
import type { ChatCommand, ChatModel, ConversationSnapshot, QueuedMessage, ReversibleHistoryResult } from "./types";
import { CLAUDE_CODE_AGENT } from "./claude/descriptor";
import { OPENCODE_AGENT } from "./opencode/descriptor";

// A login this file's fake agents declare; the Hub does not manage it.
const TEST_LOGIN = { command: "test-agent login", hubManaged: false };

const html = await Bun.file(`${import.meta.dir}/../index.html`).text();
const savedGlobals = new Map<string, unknown>();
const CHILD_PROCESS_FLAG = "UATU_CHAT_UI_TEST_CHILD";

if (process.env[CHILD_PROCESS_FLAG] !== "1") {
  describe("chat reversible-history composer", () => {
    test("runs the browser integration in an isolated process", async () => {
      const child = Bun.spawn({
        cmd: [process.execPath, "test", import.meta.path],
        env: { ...process.env, [CHILD_PROCESS_FLAG]: "1" },
        // Keep child output visible even if this wrapper's aggregate deadline
        // expires on a contended runner; buffered output hid which inner test
        // was running when the wrapper timed out.
        stdout: "inherit",
        stderr: "inherit",
      });
      const exitCode = await child.exited;
      expect(exitCode).toBe(0);
      // This cap covers the whole isolated suite — including recovery and scrolling tests,
      // including real one-second clocks and four-second retries — not one
      // child test, and it still has a finite deadline. Main already takes
      // 46 s on CI; Linux CI meanwhile reached 59.76s of passing cases with
      // 17 still to run, and four concurrent unit workers can exceed 60 s,
      // so allow room for the remaining work and scheduling variation.
      // Child test budgets and inner deadlines remain independent and intact.
    }, 120_000);
  });
} else {
describe("chat reversible-history composer", () => {
  for (const overflowAction of [false, true]) test(overflowAction
    ? "an overflowing Revert action does not hide the first visible assistant row"
    : "a narrow right-aligned first visible bubble keeps its position when it grows", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const timeline = document.querySelector<HTMLElement>("#chat-timeline")!;
    const container = document.querySelector<HTMLElement>("#chat-items")!;
    const rect = (left: number, top: number, width: number, height: number) => ({
      left, right: left + width, top, bottom: top + height, width, height, x: left, y: top, toJSON() {},
    }) as DOMRect;
    let growth = 0, rowReads = 0, pointQueries = 0, actionHits = 0;
    const additionalRows = overflowAction ? 100 : 0;
    const contentHeight = () => 2_000 + additionalRows * 100 + growth;
    const originalStyle = window.getComputedStyle;
    if (overflowAction) window.getComputedStyle = ((element: HTMLElement) => ({
      lineHeight: "normal", fontSize: "16px", getPropertyValue: (name: string) => element.style.getPropertyValue(name),
    })) as typeof window.getComputedStyle;
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: contentHeight },
    });
    timeline.scrollTop = 0;
    timeline.getBoundingClientRect = () => rect(0, 0, 640, 400);
    // Match the real 1rem content inset and fit-content, auto-left-margin
    // user bubble. Browser geometry, not a private row-selection fixture.
    container.getBoundingClientRect = () => rect(16, -timeline.scrollTop, 608, contentHeight());
    const rowRect = (id: string) => id === "message:user"
      ? rect(524, 100 - timeline.scrollTop, 100, 80 + growth)
      : id === "message:assistant" ? rect(16, (overflowAction ? 220 : 196) + growth - timeline.scrollTop, 608, 300)
      : id === "message:tail" ? rect(16, 600 + growth - timeline.scrollTop, 608, 1_400)
      : rect(16, 2_000 + Number(id.split(":")[2]) * 100 + growth - timeline.scrollTop, 608, 100);
    const actionRect = () => rect(590, rowRect("message:user").bottom + 3.2, 34, 32);
    const prototype = window.HTMLElement.prototype;
    const originalBounds = prototype.getBoundingClientRect;
    prototype.getBoundingClientRect = function () {
      const row = this.closest("#chat-items [data-chat-item-id]") as HTMLElement | null;
      if (!row) return originalBounds.call(this);
      if (row === this) rowReads++;
      if (overflowAction && this.closest(".chat-message-actions")) return actionRect();
      return rowRect(row.dataset.chatItemId!);
    };
    Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: (x: number, y: number) => {
      pointQueries++;
      const action = container.querySelector<HTMLButtonElement>('[data-history-revert="message:user"]');
      const actionBox = actionRect();
      if (overflowAction && action && x >= actionBox.left && x < actionBox.right && y >= actionBox.top && y < actionBox.bottom) {
        actionHits++;
        return [action, action.parentElement!, action.closest(".chat-user-message")!, container, timeline, document.body];
      }
      const rows = Array.from(container.querySelectorAll<HTMLElement>("[data-chat-item-id]"));
      const hit = rows.find(row => {
        const box = rowRect(row.dataset.chatItemId!);
        return x >= box.left && x < box.right && y >= box.top && y < box.bottom;
      });
      return hit ? [hit, container, timeline, document.body] : [container, timeline, document.body];
    } });
    const api = questionApi(document, { capabilities: overflowAction ? ["reversible-history"] : [], items: () => [
      { id: "message:user", type: "user_message", createdAt: 1, text: "A short request" },
      { id: "message:assistant", type: "assistant_message", createdAt: 2, markdown: "The following full-width answer." },
      { id: "message:tail", type: "assistant_message", createdAt: 3, markdown: "Later history." },
      ...Array.from({ length: additionalRows }, (_, index) => ({
        id: `message:history:${index}`, type: "assistant_message", createdAt: index + 4, markdown: `Later history ${index}.`,
      })),
    ] });
    const { initChat } = await import(`./ui.ts?narrow-first-visible=${Date.now()}`);
    initChat(api);
    try {
      await waitUntil(() => container.children.length === 3 + additionalRows && timeline.scrollTop === contentHeight() - 400);
      if (overflowAction) {
        const action = container.querySelector('[data-history-revert="message:user"]');
        expect(action?.closest(".chat-message-actions")?.parentElement?.getAttribute("data-chat-item-id")).toBe("message:user");
      }
      timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -100 }));
      const readingTop = overflowAction ? 190 : 120;
      timeline.scrollTop = readingTop;
      rowReads = 0; pointQueries = 0; actionHits = 0;
      timeline.dispatchEvent(new window.Event("scroll"));
      const captureWork = { rowReads, pointQueries };
      if (overflowAction) expect(actionHits).toBeGreaterThan(0);
      // The bubble occupies x524..624, y-20..60. Only the later assistant
      // moves when the bubble grows: anchoring that later row wrongly pans us.
      document.dispatchEvent(new window.Event("uatu:before-surface-change"));
      growth = 80;
      window.dispatchEvent(new window.Event("resize"));
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      // With Revert, the row itself is y-90..-10 but its real action extends
      // to y25.2. The assistant at y30, not that offscreen row, must be held.
      expect(timeline.scrollTop, JSON.stringify(captureWork)).toBe(readingTop + (overflowAction ? 80 : 0));
      expect(captureWork.rowReads).toBeGreaterThan(0);
      expect(captureWork.rowReads).toBeLessThanOrEqual(4);
      expect(captureWork.pointQueries).toBeGreaterThan(0);
      expect(captureWork.pointQueries).toBeLessThanOrEqual(12);
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      prototype.getBoundingClientRect = originalBounds;
      Reflect.deleteProperty(document, "elementsFromPoint");
      if (overflowAction) {
        if (originalStyle) window.getComputedStyle = originalStyle;
        else Reflect.deleteProperty(window, "getComputedStyle");
      }
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  for (const target of ["parent", "child"] as const) for (const hitTesting of ["available", "unavailable", "occluded", "preferred-control", "gap", "wide-gap"] as const) test(`${target} manual history scrolling retains its row after offscreen growth with hit testing ${hitTesting}`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const containerSelector = target === "parent" ? "#chat-items" : "#chat-drilldown-items";
    const timeline = document.querySelector<HTMLElement>(target === "parent" ? "#chat-timeline" : "#chat-drilldown-timeline")!;
    const rect = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 640, width: 640, height, x: 0, y: top, toJSON() {} }) as DOMRect;
    let growth = 0;
    const originalStyle = window.getComputedStyle;
    const gap = hitTesting === "gap" || hitTesting === "wide-gap";
    if (gap) window.getComputedStyle = ((element: HTMLElement) => ({
      lineHeight: hitTesting === "wide-gap" ? "normal" : "24px", fontSize: "16px",
      getPropertyValue: (name: string) => element.style.getPropertyValue(name),
    })) as typeof window.getComputedStyle;
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: () => 20_000 + growth },
    });
    timeline.scrollTop = 0;
    timeline.getBoundingClientRect = () => rect(0, 400);
    document.querySelector<HTMLElement>(containerSelector)!.getBoundingClientRect = () => rect(-timeline.scrollTop, 20_000 + growth);
    const prototype = window.HTMLElement.prototype;
    const originalBounds = prototype.getBoundingClientRect;
    let reads = 0, queries = 0;
    const rowHeight = hitTesting === "wide-gap" ? 60 : hitTesting === "gap" ? 84 : 100;
    prototype.getBoundingClientRect = function () {
      const row = this.closest(`${containerSelector} [data-chat-item-id]`) as HTMLElement | null;
      if (!row) return originalBounds.call(this);
      if (this === row) reads++;
      const index = row.dataset.chatItemId === "question:q1" ? 150 : Number(row.dataset.chatItemId!.split(":")[1]);
      return rect(index * 100 + (hitTesting !== "preferred-control" || index >= 120 ? growth : 0) - timeline.scrollTop, rowHeight);
    };
    // Public browser layout fixture: point lookup returns actual rendered nodes,
    // independently of the geometry module's row selection.
    if (hitTesting !== "unavailable") Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: (_x: number, y: number) => {
      queries++;
      if (hitTesting === "occluded") return [document.body];
      const position = timeline.scrollTop + y;
      if (hitTesting === "preferred-control" && position >= 12_000 && position < 12_000 + growth) return [timeline, document.body];
      const id = Math.floor((position - (hitTesting !== "preferred-control" || position >= 12_000 ? growth : 0)) / 100);
      if (gap && (position - growth) % 100 >= rowHeight) return [timeline, document.body];
      const row = document.querySelector(`${containerSelector} [data-chat-item-id="${id === 150 && hitTesting === "preferred-control" ? "question:q1" : `history:${id}`}"]`);
      return row ? [row, timeline, document.body] : [timeline, document.body];
    } });
    const api = questionApi(document, { capabilities: ["subagents"], items: id => target === "child" && id === "one" ? [{
      id: "tool:agent1", type: "tool", createdAt: 1, name: "task", status: "completed",
      input: JSON.stringify({ description: "Read child", subagent_type: "explore", prompt: "go" }), childConversationId: "child",
    }] : Array.from({ length: 200 }, (_, index) => hitTesting === "preferred-control" && index === 150 ? {
      id: "question:q1", type: "question", createdAt: 151, requestId: "q1", status: "pending",
      questions: [{ prompt: "Which branch?", header: "Branch", multiple: false, allowFreeForm: true,
        options: [{ label: "main", description: "" }] }],
    } : ({
      id: `history:${index}`, type: "assistant_message", createdAt: index + 1, markdown: `History ${index}`,
    })) });
    const { initChat } = await import(`./ui.ts?viewport-geometry=${Date.now()}`);
    initChat(api);
    try {
      if (target === "child") {
        await waitUntil(() => !!document.querySelector('[data-worker-item="tool:agent1"]'));
        document.querySelector('[data-worker-item="tool:agent1"]')!.dispatchEvent(new window.Event("click", { bubbles: true }));
      }
      await waitUntil(() => document.querySelectorAll(`${containerSelector} [data-chat-item-id]`).length === 200 && timeline.scrollTop === 19_600);
      timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -100 }));
      const readingTop = hitTesting === "wide-gap" ? 10_065 : hitTesting === "gap" ? 10_090 : 10_050;
      timeline.scrollTop = readingTop;
      reads = 0; queries = 0;
      timeline.dispatchEvent(new window.Event("scroll"));
      expect(reads).toBeGreaterThan(0);
      if (hitTesting === "available" || hitTesting === "preferred-control" || gap) expect(reads).toBeLessThanOrEqual(4);
      else expect(reads).toBe(200);
      expect(queries).toBeLessThanOrEqual(12);
      expect(timeline.scrollTop).toBe(readingTop);
      // The retained row moves entirely below the viewport. It must still be
      // measured and restored, rather than replaced by the newly visible row.
      if (hitTesting === "preferred-control") {
        // Explicit control handoff must win even though this card is well
        // below the viewport. Growth is below the visible row, above the card.
        const card = document.querySelector(`${containerSelector} [data-chat-item-id="question:q1"]`)!;
        const toggle = card.querySelector<HTMLInputElement>("[data-question-custom-toggle]")!;
        Object.defineProperty(toggle, "form", { configurable: true, value: card.querySelector("form[data-question-form]") });
        toggle.checked = true;
        toggle.dispatchEvent(new window.Event("change", { bubbles: true }));
      } else document.dispatchEvent(new window.Event("uatu:before-surface-change"));
      growth = 500;
      window.dispatchEvent(new window.Event("resize"));
      await waitUntil(() => timeline.scrollTop === readingTop + 500);
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      prototype.getBoundingClientRect = originalBounds;
      Reflect.deleteProperty(document, "elementsFromPoint");
      if (originalStyle) window.getComputedStyle = originalStyle;
      else Reflect.deleteProperty(window, "getComputedStyle");
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  for (const target of ["parent", "child"] as const) for (const scenario of ["49px", "48px", "inside", "fractional", "echo", "upward", "restored", "clamp"] as const) test(`${target} rendered timeline arrival policy: ${scenario}`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const timeline = document.querySelector<HTMLElement>(target === "parent" ? "#chat-timeline" : "#chat-drilldown-timeline")!;
    let height = 2000;
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: () => height },
    });
    timeline.scrollTop = 0;
    const rect = (top: number, size: number) => ({ top, bottom: top + size, height: size, left: 0, right: 640, width: 640 }) as DOMRect;
    timeline.getBoundingClientRect = () => rect(0, 400);
    const prototype = window.HTMLElement.prototype, originalBounds = prototype.getBoundingClientRect;
    prototype.getBoundingClientRect = function () {
      return this.getAttribute("data-chat-item-id") === "message:arrival"
        ? rect(-timeline.scrollTop, height) : originalBounds.call(this);
    };
    const tool = { id: "tool:arrival", type: "tool", createdAt: 1, name: "task", status: "completed",
      input: JSON.stringify({ description: "Arrival child", subagent_type: "explore", prompt: "go" }), childConversationId: "child" };
    const api = questionApi(document, { conversations: ["one", "two"], capabilities: ["subagents"],
      items: id => target === "child" && id === "one" ? [tool] : [{ id: "message:arrival", type: "user_message", createdAt: 1, text: "Arrival reading row" }] });
    const snapshotNow = api.snapshot.bind(api);
    api.snapshot = (id, ...args) => id === "two" ? new Promise(() => {}) : snapshotNow(id, ...args);
    let stream: Parameters<ChatApiClient["stream"]>[2] | undefined, streamCount = 0;
    const targetId = target === "parent" ? "one" : "child";
    api.stream = (id, _cursor, handlers) => { if (id === targetId) { stream = handlers; streamCount++; } return { close() {} }; };
    const requestFrame = globalThis.requestAnimationFrame, cancelFrame = globalThis.cancelAnimationFrame;
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0, timestamp = performance.now();
    globalThis.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId; };
    globalThis.cancelAnimationFrame = id => { frames.delete(id); };
    const drain = () => {
      for (let n = 0; n < 40 && frames.size; n++) {
        timestamp += 20;
        for (const [id, callback] of [...frames]) if (frames.delete(id)) callback(timestamp);
      }
    };
    const click = (selector: string) => document.querySelector(selector)!.dispatchEvent(new window.Event("click", { bubbles: true }));
    const move = (top: number) => { timeline.scrollTop = top; timeline.dispatchEvent(new window.Event("scroll")); };
    const upward = () => timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -1 }));
    const { initChat } = await import(`./ui.ts?arrival-policy=${target}-${scenario}-${Date.now()}`);
    initChat(api);
    try {
      if (target === "child") {
        await waitUntil(() => { drain(); return !!document.querySelector('[data-worker-item="tool:arrival"]'); });
        click('[data-worker-item="tool:arrival"]');
      }
      await waitUntil(() => { drain(); return !!stream && timeline.scrollTop === 1600; });
      upward();
      move(scenario === "fractional" ? 1551.8 : scenario === "echo" || scenario === "restored" || scenario === "upward" ? 1553 : 1400);
      if (scenario === "49px") move(1551);
      if (scenario === "48px") move(1552);
      if (scenario === "inside") move(1553);
      // JS fractional geometry is intentional: this exercises the rendered UI
      // wiring, not a physical browser's native scrolling precision.
      if (scenario === "fractional") { move(1552.1); expect(timeline.scrollTop).toBe(1552.1); }
      if (scenario === "echo") { move(1553); move(1553); }
      if (scenario === "upward") { upward(); move(1552.9); }
      if (scenario === "restored") {
        if (target === "child") { click("#chat-drilldown-back"); click('[data-worker-item="tool:arrival"]'); }
        else {
          const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
          select.value = "two"; select.dispatchEvent(new window.Event("change", { bubbles: true }));
          select.value = "one"; select.dispatchEvent(new window.Event("change", { bubbles: true }));
        }
        await waitUntil(() => streamCount === 2);
        drain();
        expect(timeline.scrollTop).toBe(1553);
        move(1553); move(1553);
      }
      if (scenario === "clamp") {
        document.dispatchEvent(new window.Event("uatu:before-surface-change"));
        height = 1500;
        move(1100);
        window.dispatchEvent(new window.Event("resize"));
      }
      drain();
      height += 400;
      stream!.event({ type: "item.upsert", conversationId: targetId, generation: "g", sequence: 1,
        item: { id: "message:arrival-later", type: "user_message", createdAt: 2, text: "Arrival later output" } }, "arrival-later");
      await waitUntil(() => { drain(); return timeline.textContent!.includes("Arrival later output"); });
      const resumes = ["48px", "inside", "fractional"].includes(scenario);
      if (resumes) expect(timeline.scrollTop).toBe(height - 400);
      else expect(timeline.scrollTop).toBeLessThan(height - 400);
      expect(document.querySelector<HTMLButtonElement>(target === "parent" ? "#chat-latest" : "#chat-drilldown-latest")!.hidden).toBe(resumes);
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      globalThis.requestAnimationFrame = requestFrame;
      globalThis.cancelAnimationFrame = cancelFrame;
      prototype.getBoundingClientRect = originalBounds;
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  const rewrapCases = (["parent", "child"] as const).flatMap(target => (["position", "range"] as const).flatMap(caretApi =>
    (["settled", "batched"] as const).map(cadence => ({ target, caretApi, cadence, readerMove: false, closedGroup: false }))));
  rewrapCases.push({ target: "parent", caretApi: "position", cadence: "batched", readerMove: true, closedGroup: false });
  for (const target of ["parent", "child"] as const) rewrapCases.push({ target, caretApi: "position", cadence: "settled", readerMove: true, closedGroup: true });
  for (const { target, caretApi, cadence, readerMove, closedGroup } of rewrapCases) for (const change of ["none", "append", ...(caretApi === "position" && cadence === "settled" && !readerMove ? ["ambiguous", "rewrite"] : [])]) test(`${target} preserves the first visible text character with caret ${caretApi} during ${cadence} rewraps and DOM replacement${change !== "none" ? ` with paragraph ${change}` : ""}${readerMove ? " after upward reader movement" : ""}${closedGroup ? " following a closed activity group with nonzero hidden geometry" : ""}`, async () => {
    const append = change !== "none";
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const timeline = document.querySelector<HTMLElement>(target === "parent" ? "#chat-timeline" : "#chat-drilldown-timeline")!;
    const rowSelector = `${target === "parent" ? "#chat-items" : "#chat-drilldown-items"} [data-chat-item-id="message:rewrap"]`;
    const paragraph = () => document.querySelector<HTMLElement>(`${rowSelector} .markdown-body > p`)!;
    const words = Array.from({ length: 1600 }, (_, index) => `uniqueword${String(index).padStart(4, "0")}`);
    let plainText = words.join(" ");
    // The fallback caret API also crosses real inline Markdown text nodes.
    const markdown = words.map((word, index) => caretApi === "range" && index % 100 === 0 ? `**${word}**` : word).join(" ");
    let charactersPerLine = 100;
    const paragraphHeight = () => Math.ceil(plainText.length / charactersPerLine) * 20;
    const rect = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 640, width: 640, height, x: 0, y: top, toJSON() {} }) as DOMRect;
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: () => 100 + paragraphHeight() },
    });
    timeline.scrollTop = 0;
    timeline.getBoundingClientRect = () => rect(0, 400);
    const prototype = window.HTMLElement.prototype;
    const originalBounds = prototype.getBoundingClientRect;
    prototype.getBoundingClientRect = function () {
      // Chromium can expose a content-visibility placeholder for a tool inside
      // a closed group, overlapping the paragraph despite not being presented.
      if (closedGroup && this.matches(".chat-group-items [data-chat-item-id]")) return rect(-18, 100);
      return this.matches(rowSelector) || !!this.closest(`${rowSelector} .markdown-body`)
        ? rect(100 - timeline.scrollTop, paragraphHeight()) : originalBounds.call(this);
    };
    // Browser layout is an external boundary: LinkeDOM supplies the rendered
    // nodes; this fixture supplies hit testing and per-character line boxes.
    const characterNode = (index: number) => {
      const walker = document.createTreeWalker(paragraph(), 4);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        if (index < node.textContent!.length) return { node, offset: index };
        index -= node.textContent!.length;
      }
      throw new Error("Character outside the rendered paragraph");
    };
    const originalRange = document.createRange;
    document.createRange = (() => {
      let node: Node, offset = 0;
      return {
        setStart(value: Node, index: number) { node = value; offset = index; },
        setEnd() {},
        getBoundingClientRect() {
          if (!paragraph().contains(node)) throw new Error("Range used a detached or unrelated text node");
          const walker = document.createTreeWalker(paragraph(), 4);
          let text: Node | null, preceding = 0;
          while ((text = walker.nextNode()) && text !== node) preceding += text.textContent!.length;
          return rect(100 + Math.floor((preceding + offset) / charactersPerLine) * 20 - timeline.scrollTop, 20);
        },
      };
    }) as unknown as typeof document.createRange;
    const caretMethod = caretApi === "position" ? "caretPositionFromPoint" : "caretRangeFromPoint";
    Object.defineProperty(document, caretMethod, { configurable: true, value: (_x: number, y: number) => {
      const offset = Math.max(0, Math.floor((y - (100 - timeline.scrollTop)) / 20)) * charactersPerLine;
      const character = characterNode(offset);
      return caretApi === "position" ? { offsetNode: character.node, offset: character.offset }
        : { startContainer: character.node, startOffset: character.offset };
    } });
    const api = questionApi(document, { capabilities: ["subagents"], items: id => target === "child" && id === "one" ? [{
      id: "tool:agent1", type: "tool", createdAt: 1, name: "task", status: "completed", input: JSON.stringify({ description: "Read child", subagent_type: "explore", prompt: "go" }), childConversationId: "child",
    }] : [...(closedGroup ? ["a", "b", "c"].map(id => ({ id: `tool:${id}`, type: "tool" as const, createdAt: 0,
      name: "read", status: "completed" as const, input: JSON.stringify({ filePath: `${id}.ts` }) })) : []),
      { id: "message:rewrap", type: "assistant_message", createdAt: 1, markdown }] });
    let stream: Parameters<ChatApiClient["stream"]>[2] | undefined;
    api.stream = (id, _cursor, handlers) => { if (id === (target === "parent" ? "one" : "child")) stream = handlers; return { close() {} }; };
    const { initChat } = await import(`./ui.ts?character-rewrap=${Date.now()}`);
    initChat(api);
    try {
      if (target === "child") {
        await waitUntil(() => !!document.querySelector('[data-worker-item="tool:agent1"]'));
        document.querySelector('[data-worker-item="tool:agent1"]')!.dispatchEvent(new window.Event("click", { bubbles: true }));
      }
      await waitUntil(() => !!paragraph() && timeline.scrollTop === timeline.scrollHeight - 400 && !!stream);
      if (closedGroup) {
        const group = paragraph().closest("[id$='items']")!.querySelector(".chat-activity-group")!;
        expect(group.hasAttribute("open")).toBe(false);
        expect(group.querySelectorAll(".chat-group-items [data-chat-item-id]").length).toBe(3);
      }
      timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -100 }));
      timeline.scrollTop -= 2000;
      timeline.dispatchEvent(new window.Event("scroll"));
      if (readerMove) {
        timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -20 }));
        timeline.scrollTop -= 20;
        timeline.dispatchEvent(new window.Event("scroll"));
      }
      const readingOffset = Math.floor((8 - (100 - timeline.scrollTop)) / 20) * charactersPerLine;
      const readingRange = () => {
        const range = document.createRange();
        const character = characterNode(readingOffset);
        range.setStart(character.node, character.offset);
        range.setEnd(character.node, character.offset + 1);
        return range.getBoundingClientRect();
      };
      const originalTop = readingRange().top;
      const originalRowTop = document.querySelector<HTMLElement>(rowSelector)!.getBoundingClientRect().top;
      const originalText = paragraph().firstChild!;
      let replacementMarkdown = markdown;
      if (append) {
        plainText += " Appended text beyond the unchanged visible word.";
        replacementMarkdown += " Appended text beyond the unchanged visible word.";
        if (change === "ambiguous") replacementMarkdown += `\n\n${markdown} A second matching prefix is ambiguous.`;
        if (change === "rewrite") {
          replacementMarkdown = replacementMarkdown.replace("uniqueword0000", "rewritten0000x");
          plainText = plainText.replace("uniqueword0000", "rewritten0000x");
        }
        document.dispatchEvent(new window.Event("uatu:before-surface-change"));
        if (change === "append") charactersPerLine = 105;
      }
      stream!.event({ type: "item.upsert", conversationId: target === "parent" ? "one" : "child", generation: "g", sequence: 1, item: { id: "message:rewrap", type: "assistant_message", createdAt: 1, markdown: `${replacementMarkdown}\n\n` } }, "cursor-rewrap-1");
      await waitUntil(() => !originalText.isConnected);
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      if (change === "ambiguous" || change === "rewrite") {
        expect(document.querySelector<HTMLElement>(rowSelector)!.getBoundingClientRect().top,
          "unresolvable old text must use the item-box fallback on replacement").toBe(originalRowTop);
      }
      for (const width of [110, 125, 140]) {
        document.dispatchEvent(new window.Event("uatu:before-surface-change"));
        charactersPerLine = width;
        window.dispatchEvent(new window.Event("resize"));
        if (cadence === "settled") {
          await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
          timeline.dispatchEvent(new window.Event("scroll")); // Browser echo of the coordinated correction.
        }
      }
      if (cadence === "batched") await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      expect(paragraph().textContent).toBe(plainText);
      if (change !== "ambiguous" && change !== "rewrite") expect(Math.abs(readingRange().top - originalTop)).toBeLessThanOrEqual(2);
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      document.createRange = originalRange;
      Reflect.deleteProperty(document, caretMethod);
      prototype.getBoundingClientRect = originalBounds;
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  for (const target of ["parent", "child"] as const) for (const scenario of ["unique", "duplicate", "missing", "quote", "list", "table"] as const) test(scenario === "quote"
    ? `${target} preserves visible text when an earlier paragraph grows inside a Markdown quote`
    : scenario === "list" || scenario === "table" ? `${target} preserves visible text when earlier content grows inside a Markdown ${scenario}`
    : scenario === "unique"
    ? `${target} preserves visible text when content grows above it inside the same assistant message`
    : `${target} uses the row fallback when the interior reading block is ${scenario}`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const timeline = document.querySelector<HTMLElement>(target === "parent" ? "#chat-timeline" : "#chat-drilldown-timeline")!;
    const rowSelector = `${target === "parent" ? "#chat-items" : "#chat-drilldown-items"} [data-chat-item-id="message:long"]`;
    const paragraphs = () => Array.from(document.querySelectorAll<HTMLElement>(`${rowSelector} .markdown-body :is(p,li,td)`));
    const paragraphHeight = (paragraph: HTMLElement) => paragraph.textContent!.startsWith("Inserted context:") ? 1800 : 180;
    const contentHeight = () => paragraphs().reduce((height, paragraph) => height + paragraphHeight(paragraph), 0);
    const rect = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 640, width: 640, height, x: 0, y: top, toJSON() {} }) as DOMRect;
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: () => 100 + contentHeight() },
    });
    timeline.scrollTop = 0;
    timeline.getBoundingClientRect = () => rect(0, 400);
    // LinkeDOM renders real Markdown nodes but has no layout. Supply only the
    // external boxes: the row's origin stays fixed while its paragraphs reflow.
    const prototype = window.HTMLElement.prototype;
    const originalBounds = prototype.getBoundingClientRect;
    let paragraphMeasurements = 0;
    prototype.getBoundingClientRect = function () {
      if (this.matches(rowSelector) || this.matches(`${rowSelector} .markdown-body`) || this.matches(`${rowSelector} :is(blockquote,ul,table)`)) return rect(100 - timeline.scrollTop, contentHeight());
      const blocks = paragraphs();
      const index = blocks.indexOf(this);
      if (index >= 0) {
        paragraphMeasurements++;
        const above = blocks.slice(0, index).reduce((height, paragraph) => height + paragraphHeight(paragraph), 0);
        return rect(100 + above - timeline.scrollTop, paragraphHeight(this));
      }
      return originalBounds.call(this);
    };
    const originalParagraphs = Array.from({ length: 35 }, (_, index) => scenario === "duplicate"
      ? "Repeated paragraph with no reliable occurrence identity after a rerender."
      : `Paragraph ${index + 1}: Unchanged reading text with enough detail to occupy several lines.`);
    const asMarkdown = (paragraphs: string[]) => scenario === "quote"
      ? paragraphs.map(paragraph => `> ${paragraph}`).join("\n>\n")
      : scenario === "list" ? paragraphs.map(paragraph => `- ${paragraph}`).join("\n")
      : scenario === "table" ? `| Reading |\n| --- |\n${paragraphs.map(paragraph => `| ${paragraph} |`).join("\n")}`
      : paragraphs.join("\n\n");
    const markdown = asMarkdown(originalParagraphs);
    const api = questionApi(document, { capabilities: ["subagents"], items: id => target === "child" && id === "one" ? [{
      id: "tool:agent1", type: "tool", createdAt: 1, name: "task", status: "completed", input: JSON.stringify({ description: "Read child", subagent_type: "explore", prompt: "go" }), childConversationId: "child",
    }] : [{ id: "message:long", type: "assistant_message", createdAt: 1, markdown }] });
    let stream: Parameters<ChatApiClient["stream"]>[2] | undefined;
    api.stream = (id, _cursor, handlers) => { if (id === (target === "parent" ? "one" : "child")) stream = handlers; return { close() {} }; };
    const { initChat } = await import(`./ui.ts?within-message-anchor=${Date.now()}`);
    initChat(api);
    const readingParagraph = () => paragraphs().find(paragraph => paragraph.textContent!.startsWith("Paragraph 12:"))!;
    try {
      if (target === "child") {
        await waitUntil(() => !!document.querySelector('[data-worker-item="tool:agent1"]'));
        document.querySelector('[data-worker-item="tool:agent1"]')!.dispatchEvent(new window.Event("click", { bubbles: true }));
      }
      await waitUntil(() => paragraphs().length === 35 && timeline.scrollTop === 6000 && !!stream);
      expect(paragraphMeasurements).toBe(0); // Following reads extents, never Markdown blocks.
      timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -100 }));
      timeline.scrollTop = 2040;
      timeline.dispatchEvent(new window.Event("scroll"));
      if (scenario !== "duplicate") expect(readingParagraph().getBoundingClientRect().top).toBe(40);
      if (scenario !== "duplicate") expect(paragraphMeasurements).toBeGreaterThan(0); // The measurement guard is sensitive when paused.
      const inserted = `Inserted context: ${"New background detail. ".repeat(80)}`;
      const nextMarkdown = scenario === "missing"
        ? originalParagraphs.filter((_, index) => index !== 10).join("\n\n")
        : asMarkdown([inserted, ...originalParagraphs]);
      stream!.event({ type: "item.upsert", conversationId: target === "parent" ? "one" : "child", generation: "g", sequence: 1, item: { id: "message:long", type: "assistant_message", createdAt: 1, markdown: nextMarkdown } }, "cursor-long-1");
      await waitUntil(() => paragraphs().length === (scenario === "missing" ? 34 : 36));
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      if (scenario === "unique" || scenario === "quote" || scenario === "list" || scenario === "table") {
        expect(readingParagraph().textContent).toBe(originalParagraphs[11]!);
        expect(Math.abs(readingParagraph().getBoundingClientRect().top - 40)).toBeLessThanOrEqual(2);
      } else expect(timeline.scrollTop).toBe(2040);
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      prototype.getBoundingClientRect = originalBounds;
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  for (const reading of ["parent", "nested child"] as const) test(`preserves a tight list ${reading}'s own visible text when surrounding regions change`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const timeline = document.querySelector<HTMLElement>("#chat-timeline")!;
    const rowSelector = '#chat-items [data-chat-item-id="message:nested-list"]';
    const list = () => document.querySelector<HTMLElement>(`${rowSelector} .markdown-body > ul`)!;
    const parent = () => list().children[1] as HTMLElement;
    const ownText = `Parent own reading text ${"unique readable detail ".repeat(180)}`;
    const originalMarkdown = `- Earlier sibling\n- ${ownText}\n  - Nested child before\n- Trailing content`;
    const nextOwnText = reading === "parent" ? ownText : `${ownText} More parent details`;
    const nextChildText = reading === "parent" ? "Nested child changed below the reading region" : "Nested child before";
    const nextMarkdown = `- Earlier sibling grows with more content\n- ${nextOwnText}\n  - ${nextChildText}\n- Trailing content`;
    const beforeHeight = () => list()?.firstElementChild?.textContent?.includes("grows") ? 480 : 200;
    const rect = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 640, width: 640, height, x: 0, y: top, toJSON() {} }) as DOMRect;
    const ownTop = () => 100 + beforeHeight() - timeline.scrollTop;
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: () => 100 + beforeHeight() + 1000 + 200 + 2000 },
    });
    timeline.scrollTop = 0;
    timeline.getBoundingClientRect = () => rect(0, 400);
    const prototype = window.HTMLElement.prototype;
    const originalBounds = prototype.getBoundingClientRect;
    prototype.getBoundingClientRect = function () {
      if (!this.matches(rowSelector) && !this.closest(`${rowSelector} .markdown-body`)) return originalBounds.call(this);
      if (this === list()?.children[0]) return rect(100 - timeline.scrollTop, beforeHeight());
      if (this === parent()) return rect(ownTop(), 1200);
      if (this === list()?.children[2]) return rect(ownTop() + 1200, 2000);
      if (this.closest(`${rowSelector} li li`) || this.matches(`${rowSelector} li > ul`)) return rect(ownTop() + 1000, 200);
      return rect(100 - timeline.scrollTop, 100 + beforeHeight() + 3200);
    };
    const originalRange = document.createRange;
    document.createRange = (() => {
      let node: Node, start = 0, end = 0;
      return {
        setStart(value: Node, offset: number) { node = value; start = offset; },
        setEnd(_value: Node, offset: number) { end = offset; },
        getBoundingClientRect() {
          if (!parent().contains(node)) throw new Error("Range escaped the current parent reading region");
          if (node.parentElement !== parent()) return rect(ownTop() + 1000, 200);
          const top = ownTop() + Math.floor(start / 80) * 20;
          return rect(top, (Math.floor(Math.max(start, end - 1) / 80) - Math.floor(start / 80) + 1) * 20);
        },
      };
    }) as unknown as typeof document.createRange;
    Object.defineProperty(document, "caretPositionFromPoint", { configurable: true, value: (_x: number, y: number) => ({
      offsetNode: reading === "parent" ? parent().firstChild : parent().querySelector("li")!.firstChild,
      offset: reading === "parent" ? Math.max(0, Math.floor((y - ownTop()) / 20)) * 80 : 0,
    }) });
    let stream: Parameters<ChatApiClient["stream"]>[2] | undefined;
    const api = questionApi(document, { items: () => [{ id: "message:nested-list", type: "assistant_message", createdAt: 1, markdown: originalMarkdown }] });
    api.stream = (_id, _cursor, handlers) => { stream = handlers; return { close() {} }; };
    const { initChat } = await import(`./ui.ts?parent-list-reading=${Date.now()}`);
    initChat(api);
    try {
      await waitUntil(() => !!list() && timeline.scrollTop === timeline.scrollHeight - 400 && !!stream);
      timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -100 }));
      timeline.scrollTop = reading === "parent" ? 600 : 1400;
      timeline.dispatchEvent(new window.Event("scroll"));
      const index = reading === "parent" ? 1200 : 0;
      const readingTop = () => {
        const range = document.createRange();
        const node = reading === "parent" ? parent().firstChild! : parent().querySelector("li")!.firstChild!;
        range.setStart(node, index); range.setEnd(node, index + 1);
        return range.getBoundingClientRect().top;
      };
      const originalTop = readingTop();
      expect(originalTop).toBe(reading === "parent" ? 0 : -100);
      if (reading === "parent") expect(parent().querySelector("li")!.getBoundingClientRect().top).toBeGreaterThan(400);
      stream!.event({ type: "item.upsert", conversationId: "one", generation: "g", sequence: 1, item: { id: "message:nested-list", type: "assistant_message", createdAt: 1, markdown: nextMarkdown } }, "cursor-nested-list-1");
      await waitUntil(() => list().firstElementChild!.textContent!.includes("grows"));
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      expect(parent().firstChild!.textContent!.trim()).toBe(nextOwnText.trim());
      expect(Math.abs(readingTop() - originalTop)).toBeLessThanOrEqual(2);
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      document.createRange = originalRange;
      Reflect.deleteProperty(document, "caretPositionFromPoint");
      prototype.getBoundingClientRect = originalBounds;
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  for (const target of ["parent", "child"] as const) for (const action of ["place", "wheel", "touch", "hide", "leave", "resync", "install-wheel", "install-replacement-wheel", "install-saved-wheel", "install-saved-replacement-wheel"] as const) test(`${target} initial placement crosses layout and respects ${action} before correction`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const timeline = document.querySelector<HTMLElement>(target === "parent" ? "#chat-timeline" : "#chat-drilldown-timeline")!;
    let height = 2000, top = 0;
    const writes: number[] = [];
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: () => timeline.querySelector('[data-chat-item-id="message:initial"]') ? height : 400 },
      scrollTop: { configurable: true, get: () => top, set: (value: number) => { top = value; writes.push(value); } },
    });
    timeline.getBoundingClientRect = () => ({ top: 0, bottom: 400, height: 400 }) as DOMRect;
    const prototype = window.HTMLElement.prototype, originalBounds = prototype.getBoundingClientRect;
    prototype.getBoundingClientRect = function () {
      return this.getAttribute("data-chat-item-id") === "message:initial"
        ? ({ top: 600 - top, bottom: 1000 - top, height: 400 }) as DOMRect : originalBounds.call(this);
    };
    const tool = { id: "tool:initial", type: "tool", createdAt: 1, name: "task", status: "completed",
      input: JSON.stringify({ description: "Initial child", subagent_type: "explore", prompt: "go" }), childConversationId: "child" };
    const api = questionApi(document, { conversations: ["one", "two"], capabilities: ["subagents"],
      items: id => target === "child" && id === "one" ? [tool] : [{ id: "message:initial", type: "user_message", createdAt: 1, text: "Initial reading row" }] });
    let streamCount = 0;
    const targetId = target === "parent" ? "one" : "child";
    const snapshotNow = api.snapshot.bind(api);
    api.snapshot = (id, ...args) => id === "two" ? new Promise(() => {}) : snapshotNow(id, ...args).then(snapshot =>
      id === targetId && streamCount > 0 ? { ...snapshot, items: [{ id: "message:initial", type: "user_message", createdAt: 1, text: "Resynced reading row" }] } : snapshot);
    let stream: Parameters<ChatApiClient["stream"]>[2] | undefined;
    api.stream = (id, _cursor, handlers) => { if (id === targetId) { stream = handlers; streamCount++; } return { close() {} }; };
    const requestFrame = globalThis.requestAnimationFrame, cancelFrame = globalThis.cancelAnimationFrame;
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0, timestamp = performance.now();
    globalThis.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId; };
    globalThis.cancelAnimationFrame = id => { frames.delete(id); };
    const frame = () => {
      timestamp += 20;
      for (const [id, callback] of [...frames]) if (frames.delete(id)) callback(timestamp);
    };
    const drain = () => { for (let n = 0; n < 30 && frames.size; n++) frame(); };
    const click = (selector: string) => document.querySelector(selector)!.dispatchEvent(new window.Event("click", { bubbles: true }));
    const { initChat } = await import(`./ui.ts?initial-layout=${target}-${action}-${Date.now()}`);
    initChat(api);
    try {
      await waitUntil(() => target === "child" ? !!document.querySelector("#chat-conversation-select option[value=one]") : !!stream);
      if (target === "child") {
        await waitUntil(() => { frame(); return !!document.querySelector('[data-worker-item="tool:initial"]'); });
        click('[data-worker-item="tool:initial"]');
        await waitUntil(() => !!stream);
      }
      if (action.includes("saved")) {
        drain();
        timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -100 }));
        timeline.scrollTop = 700;
        timeline.dispatchEvent(new window.Event("scroll"));
        if (target === "child") {
          click("#chat-drilldown-back");
          click('[data-worker-item="tool:initial"]');
        } else {
          const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
          select.value = "two"; select.dispatchEvent(new window.Event("change", { bubbles: true }));
          select.value = "one"; select.dispatchEvent(new window.Event("change", { bubbles: true }));
        }
        await waitUntil(() => streamCount === 2);
      }
      if (action.includes("replacement")) {
        const previousCount = streamCount;
        stream!.resync();
        await waitUntil(() => streamCount === previousCount + 1);
      }
      if (action.startsWith("install-")) {
        // The snapshot/stream is installed, but NO render frame has run.
        // New reader input must outrank either null/latest or saved restore.
        writes.length = 0;
        timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -100 }));
        // A fresh empty view cannot move yet, but upward intent at that
        // boundary must still cancel latest. A reopened view has real room.
        const readerTop = action.includes("saved") ? 650 : 0;
        timeline.scrollTop = readerTop;
        timeline.dispatchEvent(new window.Event("scroll"));
        drain();
        expect(timeline.scrollTop, "install-to-render input wins over pending restore").toBe(readerTop);
        height = 2800;
        stream!.event({ type: "item.upsert", conversationId: targetId, generation: "g", sequence: 1,
          item: { id: "message:later", type: "user_message", createdAt: 2, text: "Later output" } }, "install-input-later");
        await waitUntil(() => { drain(); return timeline.textContent!.includes("Later output"); });
        expect(timeline.scrollTop, "later output retains the newer paused input").toBe(readerTop);
        expect(writes).toEqual([readerTop]);
        return;
      }
      await waitUntil(() => { frame(); return !!timeline.querySelector('[data-chat-item-id="message:initial"]'); });
      expect(timeline.scrollTop, "content renders before initial placement").toBe(0);
      expect(writes).toEqual([]);
      if (action === "resync") {
        // Replace the snapshot in the gap AFTER its first visible render but
        // BEFORE the queued placement. The new extent must be used instantly,
        // without either an old-snapshot write or intermediate catch-up tops.
        stream!.resync();
        await waitUntil(() => streamCount === 2);
        height = 2400;
        expect(timeline.textContent).toContain("Initial reading row");
        expect(writes).toEqual([]);
        frame();
        expect(timeline.textContent).toContain("Resynced reading row");
        expect(timeline.scrollTop, "resync retains the owed instant placement").toBe(2000);
        drain();
        expect(writes).toEqual([2000]);
        timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -100 }));
        timeline.scrollTop = 650;
        timeline.dispatchEvent(new window.Event("scroll"));
        height = 2800;
        stream!.event({ type: "item.upsert", conversationId: targetId, generation: "g", sequence: 1,
          item: { id: "message:later", type: "user_message", createdAt: 2, text: "Later output" } }, "resynced-initial-later");
        await waitUntil(() => { drain(); return timeline.textContent!.includes("Later output"); });
        expect(timeline.scrollTop).toBe(650);
        expect(writes).toEqual([2000, 650]);
      } else if (action === "place") {
        frame();
        expect(timeline.scrollTop).toBe(1600);
        drain();
        expect(writes, "one initial placement, not a retry").toEqual([1600]);
      } else if (action === "wheel" || action === "touch") {
        if (action === "wheel") timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -100 }));
        else for (const [name, y] of [["touchstart", 100], ["touchmove", 600]] as const) {
          timeline.dispatchEvent(Object.assign(new window.Event(name, { bubbles: true }), { touches: [{ clientY: y }] }));
        }
        timeline.scrollTop = 650;
        timeline.dispatchEvent(new window.Event("scroll"));
        if (action === "touch") timeline.dispatchEvent(new window.Event("touchend"));
        drain();
        expect(timeline.scrollTop).toBe(650);
        height = 2400;
        stream!.event({ type: "item.upsert", conversationId: target === "parent" ? "one" : "child", generation: "g", sequence: 1,
          item: { id: "message:later", type: "user_message", createdAt: 2, text: "Later output" } }, "initial-layout-later");
        await waitUntil(() => { drain(); return timeline.textContent!.includes("Later output"); });
        expect(timeline.scrollTop, "later output must not revive the initial placement").toBe(650);
        expect(writes).toEqual([650]);
      } else {
        if (action === "hide") document.documentElement.setAttribute("data-chat-panel", "collapsed");
        else if (target === "child") click("#chat-drilldown-back");
        else {
          const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
          select.value = "two"; select.dispatchEvent(new window.Event("change", { bubbles: true }));
        }
        await Promise.resolve();
        drain();
        expect(timeline.scrollTop).toBe(0);
        expect(writes, "hidden or departed transcript has no stale initial write").toEqual([]);
      }
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      globalThis.requestAnimationFrame = requestFrame;
      globalThis.cancelAnimationFrame = cancelFrame;
      prototype.getBoundingClientRect = originalBounds;
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  for (const saved of [false, true]) for (const trigger of ["visibility", "resize"] as const) test(`loading child retains ${saved ? "saved paused anchor" : "fresh instant placement"} through ${trigger} without reader input`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const timeline = document.querySelector<HTMLElement>("#chat-drilldown-timeline")!;
    const container = document.querySelector<HTMLElement>("#chat-drilldown-items")!;
    let top = 0, height = 2000, rowOrigin = 600;
    const writes: number[] = [];
    const loaded = () => !!container.querySelector('[data-chat-item-id="message:loading"]');
    const extent = () => loaded() ? height : 400;
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: extent },
      scrollTop: { configurable: true, get: () => Math.min(top, extent() - 400), set: (value: number) => { top = Math.max(0, Math.min(value, extent() - 400)); writes.push(top); } },
    });
    const rect = (position: number, size: number) => ({ top: position, bottom: position + size, height: size, left: 0, right: 640, width: 640 }) as DOMRect;
    timeline.getBoundingClientRect = () => rect(0, 400);
    const prototype = window.HTMLElement.prototype, originalBounds = prototype.getBoundingClientRect;
    prototype.getBoundingClientRect = function () {
      return this.getAttribute("data-chat-item-id") === "message:loading" ? rect(rowOrigin - timeline.scrollTop, 400) : originalBounds.call(this);
    };
    const previousObserver = globalThis.ResizeObserver;
    const observers: Array<{ targets: Element[]; resize(): void }> = [];
    globalThis.ResizeObserver = class {
      targets: Element[] = [];
      constructor(readonly resize: () => void) { observers.push(this); }
      observe(element: Element) { this.targets.push(element); }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    const requestFrame = globalThis.requestAnimationFrame, cancelFrame = globalThis.cancelAnimationFrame;
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0, timestamp = performance.now();
    globalThis.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId; };
    globalThis.cancelAnimationFrame = id => { frames.delete(id); };
    const frame = () => { timestamp += 20; for (const [id, callback] of [...frames]) if (frames.delete(id)) callback(timestamp); };
    const drain = () => { for (let n = 0; n < 40 && frames.size; n++) frame(); };
    const incoming = deferred<ConversationSnapshot>();
    let reads = 0, streams = 0;
    const api = questionApi(document, { capabilities: ["subagents"], items: id => id === "one" ? [{
      id: "tool:loading", type: "tool", createdAt: 1, name: "task", status: "completed",
      input: JSON.stringify({ description: "Loading child", subagent_type: "explore", prompt: "go" }), childConversationId: "child",
    }] : [{ id: "message:loading", type: "user_message", createdAt: 1, text: "Retained child row" }] });
    const snapshotNow = api.snapshot.bind(api);
    api.snapshot = (id, ...args) => id === "child" && ++reads === (saved ? 2 : 1) ? incoming.promise : snapshotNow(id, ...args);
    let stream: Parameters<ChatApiClient["stream"]>[2] | undefined;
    api.stream = (id, _cursor, handlers) => { if (id === "child") { streams++; stream = handlers; } return { close() {} }; };
    const click = (selector: string) => document.querySelector(selector)!.dispatchEvent(new window.Event("click", { bubbles: true }));
    const { initChat } = await import(`./ui.ts?loading-placement=${saved}-${trigger}-${Date.now()}`);
    initChat(api);
    try {
      await waitUntil(() => { drain(); return !!document.querySelector('[data-worker-item="tool:loading"]'); });
      click('[data-worker-item="tool:loading"]');
      if (saved) {
        await waitUntil(() => { drain(); return loaded() && timeline.scrollTop === 1600; });
        timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -100 }));
        timeline.scrollTop = 650;
        timeline.dispatchEvent(new window.Event("scroll"));
        expect(container.querySelector<HTMLElement>('[data-chat-item-id="message:loading"]')!.getBoundingClientRect().top).toBe(-50);
        click("#chat-drilldown-back");
        drain();
        click('[data-worker-item="tool:loading"]');
      }
      await waitUntil(() => reads === (saved ? 2 : 1));
      expect(loaded()).toBe(false);
      writes.length = 0;
      if (trigger === "visibility") {
        document.documentElement.setAttribute("data-chat-panel", "collapsed");
        await Promise.resolve(); await Promise.resolve();
        drain();
        document.documentElement.setAttribute("data-chat-panel", "open");
        await Promise.resolve(); await Promise.resolve();
        drain(); // Crucially, the response is STILL unresolved here.
      } else {
        const observer = observers.find(value => value.targets.includes(timeline))!;
        expect(observer).toBeDefined();
        observer.resize();
        drain(); // Layout-only correction; no hide/show and no input.
      }
      expect(loaded()).toBe(false);
      expect(streams).toBe(saved ? 1 : 0);
      expect(writes, "empty loading UI has no placement to perform").toEqual([]);
      rowOrigin = 900; // A raw 650px restoration cannot satisfy the saved anchor.
      incoming.resolve(await snapshotNow("child"));
      await waitUntil(() => streams === (saved ? 2 : 1));
      drain();
      expect(loaded()).toBe(true);
      if (saved) {
        expect(container.querySelector<HTMLElement>('[data-chat-item-id="message:loading"]')!.getBoundingClientRect().top).toBe(-50);
        expect(timeline.scrollTop).toBe(950);
        expect(writes).toEqual([950]);
      } else {
        expect(timeline.scrollTop).toBe(1600);
        expect(writes, "actual transcript is placed directly, never animated from blank UI").toEqual([1600]);
      }
      height = 2400;
      stream!.event({ type: "item.upsert", conversationId: "child", generation: "g", sequence: 1,
        item: { id: "message:loading-later", type: "user_message", createdAt: 2, text: "Later loaded output" } }, "loading-later");
      await waitUntil(() => { drain(); return container.textContent!.includes("Later loaded output"); });
      expect(timeline.scrollTop).toBe(saved ? 950 : 2000);
      expect(document.querySelector<HTMLButtonElement>("#chat-drilldown-latest")!.hidden).toBe(!saved);
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      globalThis.ResizeObserver = previousObserver;
      globalThis.requestAnimationFrame = requestFrame;
      globalThis.cancelAnimationFrame = cancelFrame;
      prototype.getBoundingClientRect = originalBounds;
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  const refreshBlurCases = (["parent", "child"] as const).flatMap(target => [false, true].flatMap(following =>
    (["same-view resync", "navigation", "resync then navigation"] as const).map(action => ({ target, following, action,
      control: "none" as "none" | "surface capture" | "settled focusout" }))));
  for (const control of ["surface capture", "settled focusout"] as const) refreshBlurCases.push({ target: "parent", following: false, action: "same-view resync", control });
  for (const { target, following, action, control } of refreshBlurCases) test(`lifecycle: ${target} ${action} after answer blur preserves ${following ? "following" : "paused"} reading${control === "none" ? "" : ` with ${control}`}`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "touch");
    document.documentElement.setAttribute("data-active-tab", "chat");
    stubConversationSelect(document);
    let active: Element | null = null;
    Object.defineProperty(document, "activeElement", { configurable: true, get: () => active });
    const timeline = document.querySelector<HTMLElement>(target === "parent" ? "#chat-timeline" : "#chat-drilldown-timeline")!;
    const container = document.querySelector<HTMLElement>(target === "parent" ? "#chat-items" : "#chat-drilldown-items")!;
    const targetId = target === "parent" ? "one" : "child";
    let revision = 0, outputGrowth = 0;
    // Geometry changes only when the replacement snapshot actually renders.
    // Keeping raw scrollTop across that render cannot satisfy the row guard.
    const rowShift = () => container.textContent!.includes("Shifted snapshot") ? 80 : 0;
    const extent = () => 1000 + rowShift() + outputGrowth;
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: extent },
    });
    timeline.scrollTop = 0;
    const rect = (top: number, size: number) => ({ top, bottom: top + size, height: size, left: 0, right: 640, width: 640 }) as DOMRect;
    timeline.getBoundingClientRect = () => rect(0, 400);
    container.getBoundingClientRect = () => rect(-timeline.scrollTop, extent());
    const prototype = window.HTMLElement.prototype, originalBounds = prototype.getBoundingClientRect;
    prototype.getBoundingClientRect = function () {
      const row = this.closest(`${target === "parent" ? "#chat-items" : "#chat-drilldown-items"} [data-chat-item-id]`);
      if (row?.getAttribute("data-chat-item-id") === "question:q1") {
        const origin = this.matches("[data-question-custom-input]") ? 440
          : this.matches(".chat-request-actions") ? 500 : 300;
        return rect(origin + rowShift() - timeline.scrollTop, this === row ? 240 : 40);
      }
      if (row) return rect(540 + rowShift() - timeline.scrollTop, extent() - 540 - rowShift());
      return originalBounds.call(this);
    };
    const requestFrame = globalThis.requestAnimationFrame, cancelFrame = globalThis.cancelAnimationFrame;
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0, timestamp = performance.now();
    globalThis.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId; };
    globalThis.cancelAnimationFrame = id => { frames.delete(id); };
    const drain = () => {
      for (let pass = 0; pass < 40 && frames.size; pass++) {
        timestamp += 20;
        for (const [id, callback] of [...frames]) if (frames.delete(id)) callback(timestamp);
      }
      expect(frames.size, "coordinated frames settle within the fixture's budget").toBe(0);
    };
    const api = questionApi(document, { conversations: ["one", "two"], capabilities: ["questions", "subagents"], items: id => id === targetId
      ? [pendingQuestion("q1", 1), { id: "message:refresh-tail", type: "user_message", createdAt: 2,
        text: revision === 2 ? "Shifted snapshot" : `Snapshot revision ${revision}` }]
      : id === "one" ? [{ id: "tool:refresh-blur", type: "tool", createdAt: 1, name: "task", status: "completed",
        input: JSON.stringify({ description: "Answering child", subagent_type: "explore", prompt: "go" }), childConversationId: "child" }]
      : [{ id: "message:other", type: "user_message", createdAt: 1, text: "Other parent conversation" }] });
    let streams = 0;
    let stream: Parameters<ChatApiClient["stream"]>[2] | undefined;
    api.stream = (id, _cursor, handlers) => { if (id === targetId) { stream = handlers; streams++; } return { close() {} }; };
    const click = (selector: string) => document.querySelector(selector)!.dispatchEvent(new window.Event("click", { bubbles: true }));
    const choose = (id: string) => {
      const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
      select.value = id;
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
    };
    const reading = () => ({ top: timeline.scrollTop,
      row: container.querySelector<HTMLElement>('[data-chat-item-id="question:q1"]')!.getBoundingClientRect().top });
    const { initChat } = await import(`./ui.ts?refresh-after-answer-blur=${target}-${following}-${action}-${Date.now()}`);
    initChat(api);
    try {
      if (target === "child") {
        await waitUntil(() => { drain(); return !!document.querySelector('[data-worker-item="tool:refresh-blur"]'); });
        click('[data-worker-item="tool:refresh-blur"]');
      }
      await waitUntil(() => { drain(); return streams === 1 && timeline.scrollTop === 600; });
      if (!following) {
        timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -100 }));
        timeline.scrollTop = 200;
        timeline.dispatchEvent(new window.Event("scroll"));
        expect(reading()).toEqual({ top: 200, row: 100 });
      }
      const card = container.querySelector<HTMLElement>('[data-chat-item-id="question:q1"]')!;
      const toggle = card.querySelector<HTMLInputElement>("[data-question-custom-toggle]")!;
      Object.defineProperty(toggle, "form", { configurable: true, value: card.querySelector("form[data-question-form]") });
      toggle.checked = true;
      toggle.dispatchEvent(new window.Event("change", { bubbles: true }));
      const field = card.querySelector<HTMLInputElement>("[data-question-custom-input]")!;
      active = field;
      field.dispatchEvent(new window.Event("focusin", { bubbles: true }));
      drain();
      expect(document.documentElement.hasAttribute("data-chat-answering")).toBe(true);
      expect(reading(), "the real answer hold, not a test assignment, moves 200px reading to 140px").toEqual({ top: 140, row: 160 });
      active = null;
      field.dispatchEvent(new window.Event("focusout", { bubbles: true }));
      await Promise.resolve();
      if (control === "settled focusout") await flush();
      drain();
      expect(document.documentElement.hasAttribute("data-chat-answering")).toBe(false);
      const afterBlur = reading();
      expect(afterBlur, "blur retains paused live reading, but resumes a following reader").toEqual(following
        ? { top: 600, row: -300 } : { top: 140, row: 160 });
      let afterResync: ReturnType<typeof reading> | undefined;
      if (action !== "navigation") {
        revision = 1;
        stream!.resync();
        await waitUntil(() => streams === 2);
        // The child's renderer captures at this point; the parent's passive
        // snapshot normally does not. Exercise that difference through the
        // public surface-change seam, without changing snapshot cancellation.
        if (control === "surface capture") document.dispatchEvent(new window.Event("uatu:before-surface-change"));
        await waitUntil(() => { drain(); return streams === 2 && container.textContent!.includes("Snapshot revision 1"); });
        afterResync = reading();
      }
      if (action !== "same-view resync") {
        if (target === "child") click("#chat-drilldown-back");
        else {
          choose("two");
          await waitUntil(() => { drain(); return container.textContent!.includes("Other parent conversation"); });
        }
      }
      revision = 2;
      if (action === "same-view resync") stream!.resync();
      else if (target === "child") click('[data-worker-item="tool:refresh-blur"]');
      else choose("one");
      await waitUntil(() => { drain(); return streams === (action === "navigation" ? 2 : 3) && container.textContent!.includes("Shifted snapshot"); });
      const afterShift = reading();
      outputGrowth = 200;
      stream!.event({ type: "item.upsert", conversationId: targetId, generation: "g", sequence: 1,
        item: { id: "message:refresh-later", type: "user_message", createdAt: 3, text: "Output after answer blur" } }, "refresh-blur-later");
      await waitUntil(() => { drain(); return container.textContent!.includes("Output after answer blur"); });
      const latest = document.querySelector<HTMLButtonElement>(target === "parent" ? "#chat-latest" : "#chat-drilldown-latest")!;
      const paused = action === "same-view resync" ? { top: 220, row: 160 } : { top: 280, row: 100 };
      expect({ afterResync, afterShift, afterOutput: reading(), latestHidden: latest.hidden },
        action === "same-view resync" ? "a passive same-view snapshot must retain live reading after blur, including semantic row shifts"
          : "actual departure must retain the durable pre-answer anchor rather than the temporary hold").toEqual({
        afterResync: action !== "navigation" ? afterBlur : undefined,
        afterShift: following ? { top: 680, row: -300 } : paused,
        afterOutput: following ? { top: 880, row: -500 } : paused,
        latestHidden: following,
      });
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      globalThis.requestAnimationFrame = requestFrame;
      globalThis.cancelAnimationFrame = cancelFrame;
      prototype.getBoundingClientRect = originalBounds;
      document.documentElement.setAttribute("data-active-tab", "preview");
    }
  });

  for (const following of [false, true]) for (const focusTransfer of [false, true]) for (const departure of ["browser back", "header back"] as const) test(`lifecycle: ${departure} preserves a ${following ? "following" : "paused"} child's reading through answer departure with focus transfer ${focusTransfer}`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "touch");
    document.documentElement.setAttribute("data-active-tab", "chat");
    stubConversationSelect(document);
    let active: Element | null = null;
    Object.defineProperty(document, "activeElement", { configurable: true, get: () => active });
    // LinkeDOM has no history implementation. Supply the browser transport,
    // then use the shell's real popstate/interceptor path, not a private close.
    const oldLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
    const oldHistory = globalThis.history;
    const browserHistory = {
      state: null as unknown,
      pushState(state: unknown) { this.state = state; },
      replaceState(state: unknown) { this.state = state; },
      back() {
        this.state = null;
        queueMicrotask(() => window.dispatchEvent(Object.assign(new window.Event("popstate"), { state: null })));
      },
      forward() {},
    };
    Object.defineProperty(globalThis, "location", { configurable: true, value: { href: "http://localhost/" } });
    globalThis.history = browserHistory as unknown as History;
    const { attachPopstateHandler } = await import("../shell/history");
    attachPopstateHandler();
    const parent = document.querySelector<HTMLElement>("#chat-timeline")!;
    const timeline = document.querySelector<HTMLElement>("#chat-drilldown-timeline")!;
    const container = document.querySelector<HTMLElement>("#chat-drilldown-items")!;
    let height = 2000, rowShift = 0;
    for (const scroller of [parent, timeline]) {
      Object.defineProperties(scroller, {
        clientHeight: { configurable: true, get: () => 400 },
        scrollHeight: { configurable: true, get: () => scroller === parent ? 2000 : height },
      });
      scroller.scrollTop = 0;
    }
    const rect = (top: number, size: number) => ({ top, bottom: top + size, height: size, left: 0, right: 640, width: 640 }) as DOMRect;
    timeline.getBoundingClientRect = () => rect(0, 400);
    parent.getBoundingClientRect = () => rect(0, 400);
    const prototype = window.HTMLElement.prototype, originalBounds = prototype.getBoundingClientRect;
    prototype.getBoundingClientRect = function () {
      const row = this.closest("[data-chat-item-id]");
      if (row?.getAttribute("data-chat-item-id") === "question:q1") {
        const origin = this.matches("[data-question-custom-input]") ? 1000
          : this.matches(".chat-request-actions") ? 1060 : 900;
        return rect(origin + rowShift - timeline.scrollTop, this === row ? 220 : 40);
      }
      if (row?.getAttribute("data-chat-item-id") === "message:held-tail") return rect(1120 + rowShift - timeline.scrollTop, height - 1120 - rowShift);
      if (row?.getAttribute("data-chat-item-id") === "tool:held") return rect(600 - parent.scrollTop, 400);
      return originalBounds.call(this);
    };
    const requestFrame = globalThis.requestAnimationFrame, cancelFrame = globalThis.cancelAnimationFrame;
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0, timestamp = performance.now();
    globalThis.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId; };
    globalThis.cancelAnimationFrame = id => { frames.delete(id); };
    const drain = () => {
      for (let pass = 0; pass < 40 && frames.size; pass++) {
        timestamp += 20;
        for (const [id, callback] of [...frames]) if (frames.delete(id)) callback(timestamp);
      }
    };
    const api = questionApi(document, { capabilities: ["questions", "subagents"], items: id => id === "one" ? [{
      id: "tool:held", type: "tool", createdAt: 1, name: "task", status: "completed",
      input: JSON.stringify({ description: "Answering child", subagent_type: "explore", prompt: "go" }), childConversationId: "child",
    }] : [pendingQuestion("q1", 1), { id: "message:held-tail", type: "user_message", createdAt: 2, text: "Later child history" }] });
    let streams = 0;
    let stream: Parameters<ChatApiClient["stream"]>[2] | undefined;
    api.stream = (id, _cursor, handlers) => { if (id === "child") { stream = handlers; streams++; } return { close() {} }; };
    const click = (selector: string) => document.querySelector(selector)!.dispatchEvent(new window.Event("click", { bubbles: true }));
    const { initChat } = await import(`./ui.ts?lifecycle-held-departure=${departure}-${following}-${focusTransfer}-${Date.now()}`);
    initChat(api);
    try {
      await waitUntil(() => { drain(); return !!document.querySelector('[data-worker-item="tool:held"]'); });
      parent.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -100 }));
      parent.scrollTop = 650;
      parent.dispatchEvent(new window.Event("scroll"));
      click('[data-worker-item="tool:held"]');
      await waitUntil(() => { drain(); return streams === 1 && timeline.scrollTop === 1600; });
      expect(browserHistory.state).toHaveProperty("chatDrilldown");
      if (!following) {
        timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -100 }));
        timeline.scrollTop = 1250;
        timeline.dispatchEvent(new window.Event("scroll"));
        expect(container.querySelector<HTMLElement>('[data-chat-item-id="message:held-tail"]')!.getBoundingClientRect().top).toBe(-130);
      }
      const card = container.querySelector<HTMLElement>('[data-chat-item-id="question:q1"]')!;
      const toggle = card.querySelector<HTMLInputElement>("[data-question-custom-toggle]")!;
      Object.defineProperty(toggle, "form", { configurable: true, value: card.querySelector("form[data-question-form]") });
      toggle.checked = true;
      toggle.dispatchEvent(new window.Event("change", { bubbles: true }));
      const field = card.querySelector<HTMLInputElement>("[data-question-custom-input]")!;
      active = field;
      field.dispatchEvent(new window.Event("focusin", { bubbles: true }));
      drain();
      expect(document.documentElement.hasAttribute("data-chat-answering")).toBe(true);
      expect(timeline.scrollTop, "real answer reveal temporarily moves the child away from its reading position").toBe(700);
      if (focusTransfer) {
        // Chromium's pointer focus happens before click. LinkeDOM supplies no
        // focus transport, so dispatch the real focusout/focusin event path.
        active = document.querySelector("#chat-drilldown-back")!;
        field.dispatchEvent(new window.Event("focusout", { bubbles: true }));
        active.dispatchEvent(new window.Event("focusin", { bubbles: true }));
        await Promise.resolve();
        expect(document.documentElement.hasAttribute("data-chat-answering")).toBe(false);
      }
      if (departure === "browser back") browserHistory.back();
      else click("#chat-drilldown-back");
      await waitUntil(() => Boolean(document.querySelector<HTMLElement>("#chat-drilldown")!.hidden));
      expect(document.querySelector<HTMLElement>("#chat-drilldown")!.hidden).toBe(true);
      active = null;
      drain();
      height = 2400;
      rowShift = 300; // Reopening must restore the semantic row, not raw 1250px.
      click('[data-worker-item="tool:held"]');
      await waitUntil(() => streams === 2);
      drain();
      const reopened = timeline.scrollTop;
      height = 2800;
      stream!.event({ type: "item.upsert", conversationId: "child", generation: "g", sequence: 1,
        item: { id: "message:held-later", type: "user_message", createdAt: 3, text: "Output after answer departure" } }, "held-later");
      await waitUntil(() => { drain(); return container.textContent!.includes("Output after answer departure"); });
      expect({ reopened, afterOutput: timeline.scrollTop, parent: parent.scrollTop,
        readingOffset: container.querySelector<HTMLElement>('[data-chat-item-id="message:held-tail"]')!.getBoundingClientRect().top },
        "temporary answer placement must not become durable paused intent").toEqual(following
        ? { reopened: 2000, afterOutput: 2400, parent: 650, readingOffset: -980 }
        : { reopened: 1550, afterOutput: 1550, parent: 650, readingOffset: -130 });
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      globalThis.requestAnimationFrame = requestFrame;
      globalThis.cancelAnimationFrame = cancelFrame;
      globalThis.history = oldHistory;
      if (oldLocation) Object.defineProperty(globalThis, "location", oldLocation);
      else Reflect.deleteProperty(globalThis, "location");
      prototype.getBoundingClientRect = originalBounds;
      document.documentElement.setAttribute("data-active-tab", "preview");
    }
  });

  for (const surfaceChange of [false, true]) for (const newerPause of [false, true]) test(`lifecycle: loading child departure preserves ${newerPause ? "newer empty-surface pause" : "its saved anchor"} with surface capture ${surfaceChange}`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const timeline = document.querySelector<HTMLElement>("#chat-drilldown-timeline")!;
    const container = document.querySelector<HTMLElement>("#chat-drilldown-items")!;
    let top = 0, rowOrigin = 600;
    const loaded = () => !!container.querySelector('[data-chat-item-id="message:departed"]');
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: () => loaded() ? 2000 : 400 },
      scrollTop: { configurable: true, get: () => loaded() ? top : 0, set: (value: number) => { top = Math.max(0, Math.min(value, loaded() ? 1600 : 0)); } },
    });
    const rect = (position: number, size: number) => ({ top: position, bottom: position + size, height: size, left: 0, right: 640, width: 640 }) as DOMRect;
    timeline.getBoundingClientRect = () => rect(0, 400);
    const prototype = window.HTMLElement.prototype, originalBounds = prototype.getBoundingClientRect;
    prototype.getBoundingClientRect = function () {
      return this.getAttribute("data-chat-item-id") === "message:departed" ? rect(rowOrigin - timeline.scrollTop, 400) : originalBounds.call(this);
    };
    const requestFrame = globalThis.requestAnimationFrame, cancelFrame = globalThis.cancelAnimationFrame;
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0, timestamp = performance.now();
    globalThis.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId; };
    globalThis.cancelAnimationFrame = id => { frames.delete(id); };
    const drain = () => {
      for (let pass = 0; pass < 40 && frames.size; pass++) {
        timestamp += 20;
        for (const [id, callback] of [...frames]) if (frames.delete(id)) callback(timestamp);
      }
    };
    const pending = deferred<ConversationSnapshot>();
    const api = questionApi(document, { capabilities: ["subagents"], items: id => id === "one" ? [{
      id: "tool:departed", type: "tool", createdAt: 1, name: "task", status: "completed",
      input: JSON.stringify({ description: "Departing child", subagent_type: "explore", prompt: "go" }), childConversationId: "child",
    }] : [{ id: "message:departed", type: "user_message", createdAt: 1, text: "Saved child reading row" }] });
    const snapshotNow = api.snapshot.bind(api);
    let reads = 0, streams = 0;
    api.snapshot = (id, ...args) => id === "child" && ++reads === 2 ? pending.promise : snapshotNow(id, ...args);
    api.stream = id => { if (id === "child") streams++; return { close() {} }; };
    const click = (selector: string) => document.querySelector(selector)!.dispatchEvent(new window.Event("click", { bubbles: true }));
    const { initChat } = await import(`./ui.ts?lifecycle-loading-departure=${surfaceChange}-${Date.now()}`);
    initChat(api);
    try {
      await waitUntil(() => { drain(); return !!document.querySelector('[data-worker-item="tool:departed"]'); });
      click('[data-worker-item="tool:departed"]');
      await waitUntil(() => { drain(); return loaded() && timeline.scrollTop === 1600; });
      timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -100 }));
      timeline.scrollTop = 650;
      timeline.dispatchEvent(new window.Event("scroll"));
      expect(container.firstElementChild!.getBoundingClientRect().top).toBe(-50);
      click("#chat-drilldown-back");
      drain();
      click('[data-worker-item="tool:departed"]');
      await waitUntil(() => reads === 2);
      expect(loaded()).toBe(false);
      expect(streams).toBe(1);
      // This is a real divider/tab layout event while the snapshot is still
      // unresolved, followed by departure, NOT hide/reopen awaiting that read.
      if (surfaceChange) document.dispatchEvent(new window.Event("uatu:before-surface-change"));
      if (newerPause) timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -1 }));
      click("#chat-drilldown-back");
      pending.resolve(await snapshotNow("child"));
      await flush();
      drain();
      expect(document.querySelector<HTMLElement>("#chat-drilldown")!.hidden).toBe(true);
      expect(streams, "the departed read must not reopen or subscribe").toBe(1);
      rowOrigin = 900;
      click('[data-worker-item="tool:departed"]');
      await waitUntil(() => streams === 2);
      drain();
      expect({ top: timeline.scrollTop, row: container.firstElementChild!.getBoundingClientRect().top },
        newerPause ? "a real newer pause on empty geometry is not a choice to follow"
          : "later reopen must use the original saved semantic anchor, not empty geometry").toEqual(newerPause
        ? { top: 0, row: 900 } : { top: 950, row: -50 });
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      globalThis.requestAnimationFrame = requestFrame;
      globalThis.cancelAnimationFrame = cancelFrame;
      prototype.getBoundingClientRect = originalBounds;
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  for (const stored of ["legacy", "paused", "latest", "invalid"] as const) test(`lifecycle: timeline presentation storage preserves ${stored} position semantics`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const values = new Map<string, string>();
    Object.defineProperty(window, "localStorage", { configurable: true, value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    } });
    const { presentationLocalStorage } = await import("../shell/presentation-storage");
    const storage = presentationLocalStorage()!;
    const legacy = { itemId: "message:stored", offset: -50,
      content: { key: "markdown-v1:p:10:abc:def:text:2", offset: 10 } };
    storage.setItem("uatu:chat-presentation", stored === "invalid"
      ? '{"selectedId":"one","anchors":{"one":{"kind":"paused","top":1e400},"two":{"itemId":"message:two","offset":5,"content":{"key":"private raw text must not persist","offset":0},"rawText":"also discard"},"three":{"itemId":"message:three","offset":null}}}'
      : JSON.stringify({ selectedId: "one", anchors: { one: stored === "paused" ? { kind: "paused", top: 0 } : legacy } }));
    const timeline = document.querySelector<HTMLElement>("#chat-timeline")!;
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: () => 2000 },
    });
    timeline.scrollTop = 0;
    const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 640, width: 640 }) as DOMRect;
    timeline.getBoundingClientRect = () => rect(0, 400);
    const prototype = window.HTMLElement.prototype, originalBounds = prototype.getBoundingClientRect;
    prototype.getBoundingClientRect = function () {
      return this.getAttribute("data-chat-item-id") === "message:stored" ? rect(600 - timeline.scrollTop, 400) : originalBounds.call(this);
    };
    const requestFrame = globalThis.requestAnimationFrame, cancelFrame = globalThis.cancelAnimationFrame;
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0, timestamp = performance.now(), opened = false;
    let stream: Parameters<ChatApiClient["stream"]>[2] | undefined;
    globalThis.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId; };
    globalThis.cancelAnimationFrame = id => { frames.delete(id); };
    const drain = () => {
      for (let pass = 0; pass < 40 && frames.size; pass++) {
        timestamp += 20;
        for (const [id, callback] of [...frames]) if (frames.delete(id)) callback(timestamp);
      }
    };
    const api = questionApi(document, { conversations: ["one", "two", "three"], items: () => [{
      id: "message:stored", type: "user_message", createdAt: 1, text: "Stored reading row",
    }] });
    api.stream = (_id, _cursor, handlers) => { opened = true; stream = handlers; return { close() {} }; };
    const { initChat } = await import(`./ui.ts?lifecycle-stored-position=${stored}-${Date.now()}`);
    initChat(api);
    try {
      await waitUntil(() => opened);
      drain();
      expect(timeline.scrollTop).toBe(stored === "invalid" ? 1600 : stored === "paused" ? 0 : 650);
      if (stored === "latest") {
        // Use the real control to delete a previously restored legacy anchor.
        stream!.event({ type: "item.upsert", conversationId: "one", generation: "g", sequence: 1,
          item: { id: "message:stored-later", type: "user_message", createdAt: 2, text: "Unseen stored-position output" } }, "stored-later");
        await waitUntil(() => { drain(); return timeline.textContent!.includes("Unseen stored-position output"); });
        const latest = document.querySelector<HTMLButtonElement>("#chat-latest")!;
        expect(latest.hidden).toBe(false);
        latest.dispatchEvent(new window.Event("click", { bubbles: true }));
        drain();
        expect(timeline.scrollTop).toBe(1600);
      }
      window.dispatchEvent(new window.Event("pagehide"));
      const saved = JSON.parse(storage.getItem("uatu:chat-presentation")!);
      if (stored === "legacy") expect(saved.anchors.one).toEqual(legacy);
      else if (stored === "paused") expect(saved.anchors.one).toEqual({ kind: "paused", top: 0 });
      else expect(saved.anchors).not.toHaveProperty("one");
      if (stored === "invalid") {
        expect(saved.anchors).not.toHaveProperty("three");
        expect(saved.anchors.two).toEqual({ itemId: "message:two", offset: 5 });
        expect(JSON.stringify(saved.anchors)).not.toContain("raw text");
      }
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      globalThis.requestAnimationFrame = requestFrame;
      globalThis.cancelAnimationFrame = cancelFrame;
      prototype.getBoundingClientRect = originalBounds;
      Reflect.deleteProperty(window, "localStorage");
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  for (const following of [false, true]) for (const focusTransfer of [false, true]) test(`lifecycle: parent selection preserves ${following ? "following" : "paused"} reading through answer departure with focus transfer ${focusTransfer}`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "touch");
    document.documentElement.setAttribute("data-active-tab", "chat");
    stubConversationSelect(document);
    let active: Element | null = null;
    Object.defineProperty(document, "activeElement", { configurable: true, get: () => active });
    const timeline = document.querySelector<HTMLElement>("#chat-timeline")!;
    let height = 2000, rowShift = 0;
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: () => height },
    });
    timeline.scrollTop = 0;
    const rect = (top: number, size: number) => ({ top, bottom: top + size, height: size, left: 0, right: 640, width: 640 }) as DOMRect;
    timeline.getBoundingClientRect = () => rect(0, 400);
    const prototype = window.HTMLElement.prototype, originalBounds = prototype.getBoundingClientRect;
    prototype.getBoundingClientRect = function () {
      const row = this.closest("#chat-items [data-chat-item-id]");
      if (row?.getAttribute("data-chat-item-id") === "question:q1") {
        const origin = this.matches("[data-question-custom-input]") ? 1000
          : this.matches(".chat-request-actions") ? 1060 : 900;
        return rect(origin + rowShift - timeline.scrollTop, this === row ? 220 : 40);
      }
      if (row) return rect(1120 + rowShift - timeline.scrollTop, height - 1120 - rowShift);
      return originalBounds.call(this);
    };
    const requestFrame = globalThis.requestAnimationFrame, cancelFrame = globalThis.cancelAnimationFrame;
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0, timestamp = performance.now();
    globalThis.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId; };
    globalThis.cancelAnimationFrame = id => { frames.delete(id); };
    const drain = () => {
      for (let pass = 0; pass < 40 && frames.size; pass++) {
        timestamp += 20;
        for (const [id, callback] of [...frames]) if (frames.delete(id)) callback(timestamp);
      }
    };
    const api = questionApi(document, { conversations: ["one", "two"], items: id => id === "one"
      ? [pendingQuestion("q1", 1), { id: "message:parent-held-tail", type: "user_message", createdAt: 2, text: "Later parent history" }]
      : [{ id: "message:other", type: "user_message", createdAt: 1, text: "Other parent conversation" }] });
    let oneStreams = 0;
    api.stream = id => { if (id === "one") oneStreams++; return { close() {} }; };
    const choose = (id: string) => {
      const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
      select.value = id;
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
    };
    const { initChat } = await import(`./ui.ts?lifecycle-parent-held-departure=${following}-${focusTransfer}-${Date.now()}`);
    initChat(api);
    try {
      await waitUntil(() => { drain(); return oneStreams === 1 && timeline.scrollTop === 1600; });
      if (!following) {
        timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -100 }));
        timeline.scrollTop = 1250;
        timeline.dispatchEvent(new window.Event("scroll"));
        expect(document.querySelector<HTMLElement>('[data-chat-item-id="message:parent-held-tail"]')!.getBoundingClientRect().top).toBe(-130);
      }
      const card = document.querySelector<HTMLElement>('#chat-items [data-chat-item-id="question:q1"]')!;
      const toggle = card.querySelector<HTMLInputElement>("[data-question-custom-toggle]")!;
      Object.defineProperty(toggle, "form", { configurable: true, value: card.querySelector("form[data-question-form]") });
      toggle.checked = true;
      toggle.dispatchEvent(new window.Event("change", { bubbles: true }));
      active = card.querySelector<HTMLInputElement>("[data-question-custom-input]")!;
      active.dispatchEvent(new window.Event("focusin", { bubbles: true }));
      drain();
      expect(timeline.scrollTop, "answer hold is the real source of the temporary pause").toBe(700);
      if (focusTransfer) {
        const field = active;
        active = document.querySelector("#chat-conversation-select")!;
        field.dispatchEvent(new window.Event("focusout", { bubbles: true }));
        active.dispatchEvent(new window.Event("focusin", { bubbles: true }));
        await Promise.resolve();
        expect(document.documentElement.hasAttribute("data-chat-answering")).toBe(false);
      }
      choose("two");
      await waitUntil(() => { drain(); return timeline.textContent!.includes("Other parent conversation"); });
      active = null;
      height = 2400;
      rowShift = 300;
      choose("one");
      await waitUntil(() => oneStreams === 2);
      drain();
      expect(timeline.scrollTop, "parent persistence must exclude the temporary hold just like child departure").toBe(following ? 2000 : 1550);
      if (!following) expect(document.querySelector<HTMLElement>('[data-chat-item-id="message:parent-held-tail"]')!.getBoundingClientRect().top).toBe(-130);
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      globalThis.requestAnimationFrame = requestFrame;
      globalThis.cancelAnimationFrame = cancelFrame;
      prototype.getBoundingClientRect = originalBounds;
      document.documentElement.setAttribute("data-active-tab", "preview");
    }
  });

  for (const replacement of ["navigation", "in-place refresh"] as const) for (const choice of ["Latest", "surface capture and departure"] as const) test(`lifecycle: parent ${choice} after ${replacement} snapshot install outranks queued saved restoration`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const timeline = document.querySelector<HTMLElement>("#chat-timeline")!;
    let height = 2000;
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: () => height },
    });
    timeline.scrollTop = 0;
    const rect = (top: number, size: number) => ({ top, bottom: top + size, height: size, left: 0, right: 640, width: 640 }) as DOMRect;
    timeline.getBoundingClientRect = () => rect(0, 400);
    const prototype = window.HTMLElement.prototype, originalBounds = prototype.getBoundingClientRect;
    prototype.getBoundingClientRect = function () {
      return this.matches('#chat-items [data-chat-item-id^="message:position:"]')
        ? rect(600 - timeline.scrollTop, 400) : originalBounds.call(this);
    };
    const requestFrame = globalThis.requestAnimationFrame, cancelFrame = globalThis.cancelAnimationFrame;
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0, timestamp = performance.now();
    globalThis.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId; };
    globalThis.cancelAnimationFrame = id => { frames.delete(id); };
    const drain = () => {
      for (let pass = 0; pass < 40 && frames.size; pass++) {
        timestamp += 20;
        for (const [id, callback] of [...frames]) if (frames.delete(id)) callback(timestamp);
      }
    };
    let unseenFor = "";
    const unseen = { id: "message:unseen", type: "user_message" as const, createdAt: 2, text: "Unseen outgoing output" };
    const api = questionApi(document, { conversations: ["one", "two"], items: id => [{
      id: `message:position:${id}`, type: "user_message", createdAt: 1, text: `Reading ${id}`,
    }, ...(id === unseenFor ? [unseen] : [])] });
    const snapshotNow = api.snapshot.bind(api);
    api.snapshot = async (id, ...args) => ({ ...await snapshotNow(id, ...args),
      cursor: btoa(JSON.stringify({ v: 1, g: "g", s: id === unseenFor ? 1 : 0 })) });
    const streams = new Map<string, number>();
    const handlers = new Map<string, Parameters<ChatApiClient["stream"]>[2]>();
    api.stream = (id, _cursor, stream) => { handlers.set(id, stream); streams.set(id, (streams.get(id) ?? 0) + 1); return { close() {} }; };
    const choose = (id: string) => {
      const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
      select.value = id;
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
    };
    const pause = (top: number) => {
      timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -100 }));
      timeline.scrollTop = top;
      timeline.dispatchEvent(new window.Event("scroll"));
    };
    const { initChat } = await import(`./ui.ts?lifecycle-latest-install=${replacement}-${Date.now()}`);
    initChat(api);
    try {
      await waitUntil(() => { drain(); return streams.get("one") === 1 && timeline.scrollTop === 1600; });
      pause(650);
      const outgoing = replacement === "navigation" ? "two" : "one";
      if (replacement === "navigation") {
        choose("two");
        await waitUntil(() => { drain(); return streams.get("two") === 1 && timeline.textContent!.includes("Reading two"); });
        pause(800);
      }
      unseenFor = outgoing;
      handlers.get(outgoing)!.event({ type: "item.upsert", conversationId: outgoing, generation: "g", sequence: 1,
        item: unseen }, "unseen-outgoing");
      await waitUntil(() => { drain(); return timeline.textContent!.includes("Unseen outgoing output"); });
      const latest = document.querySelector<HTMLButtonElement>("#chat-latest")!;
      expect(latest.hidden, "the actual outgoing Latest control is visible").toBe(false);
      if (replacement === "navigation") choose("one");
      else handlers.get("one")!.resync();
      await waitUntil(() => streams.get("one") === 2);
      // Snapshot and subscription are installed, but no render frame has run:
      // the outgoing DOM and its real visible Latest control still exist.
      expect(timeline.textContent).toContain(`Reading ${outgoing}`);
      expect(latest.hidden).toBe(false);
      if (choice === "Latest") latest.dispatchEvent(new window.Event("click", { bubbles: true }));
      else {
        document.dispatchEvent(new window.Event("uatu:before-surface-change"));
        choose("two");
        await waitUntil(() => streams.get("two") === (replacement === "navigation" ? 2 : 1));
        drain();
        choose("one");
        await waitUntil(() => streams.get("one") === 3);
      }
      drain();
      const afterRender = timeline.scrollTop;
      height = 2400;
      handlers.get("one")!.event({ type: "item.upsert", conversationId: "one", generation: "g", sequence: replacement === "in-place refresh" ? 2 : 1,
        item: { id: "message:latest-later", type: "user_message", createdAt: 3, text: "Later latest output" } }, "latest-install-later");
      await waitUntil(() => { drain(); return timeline.textContent!.includes("Later latest output"); });
      expect({ afterRender, afterOutput: timeline.scrollTop, latestHidden: latest.hidden },
        choice === "Latest" ? "newer Latest must win over saved navigation intent and keep following"
          : "departure must capture the pending incoming anchor, not the outgoing DOM's anchor").toEqual(choice === "Latest"
        ? { afterRender: 1600, afterOutput: 2000, latestHidden: true }
        : { afterRender: 650, afterOutput: 650, latestHidden: false });
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      globalThis.requestAnimationFrame = requestFrame;
      globalThis.cancelAnimationFrame = cancelFrame;
      prototype.getBoundingClientRect = originalBounds;
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  test("a child resync before its first visible paint preserves pending immediate placement", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const timeline = document.querySelector<HTMLElement>("#chat-drilldown-timeline")!;
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: () => 2000 },
    });
    timeline.scrollTop = 0;
    timeline.getBoundingClientRect = () => ({ top: 0, bottom: 400, height: 400 }) as DOMRect;
    const incoming = deferred<ConversationSnapshot>();
    let incomingReads = 0, incomingStreams = 0;
    let incomingStream: Parameters<ChatApiClient["stream"]>[2] | undefined;
    const api = questionApi(document, { capabilities: ["subagents"], items: id => id === "one" ? ["a", "b"].map(child => ({
      id: `tool:${child}`, type: "tool", createdAt: 1, name: "task", status: "completed", input: JSON.stringify({ description: `Read ${child}`, subagent_type: "explore", prompt: "go" }), childConversationId: `child:${child}`,
    })) : [{ id: `message:${id}`, type: "user_message", createdAt: 1, text: id }] });
    const snapshotNow = api.snapshot.bind(api);
    api.snapshot = (id, ...args) => id === "child:b" && ++incomingReads === 1 ? incoming.promise : snapshotNow(id, ...args);
    api.stream = (id, _cursor, handlers) => {
      if (id === "child:b") { incomingStreams++; incomingStream = handlers; }
      return { close() {} };
    };
    const click = (selector: string) => document.querySelector(selector)!.dispatchEvent(new window.Event("click", { bubbles: true }));
    const { initChat } = await import(`./ui.ts?hidden-child-resync=${Date.now()}`);
    initChat(api);
    try {
      await waitUntil(() => !!document.querySelector('[data-worker-item="tool:a"]'));
      click('[data-worker-item="tool:a"]');
      await waitUntil(() => timeline.scrollTop === 1600);
      const card = document.querySelector<HTMLElement>('#chat-drilldown-items [data-chat-item-id="message:child:a"]')!;
      card.getBoundingClientRect = () => ({ top: 600 - timeline.scrollTop, bottom: 1000 - timeline.scrollTop, height: 400 }) as DOMRect;
      timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -100 }));
      timeline.scrollTop = 650;
      timeline.dispatchEvent(new window.Event("scroll"));
      click("#chat-drilldown-back");
      click('[data-worker-item="tool:b"]');
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
      incoming.resolve(await snapshotNow("child:b"));
      await waitUntil(() => incomingStreams === 1);
      incomingStream!.resync();
      await waitUntil(() => incomingStreams === 2);
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      expect(document.querySelector('#chat-drilldown-items [data-chat-item-id="message:child:b"]')).toBeNull();
      document.documentElement.setAttribute("data-chat-panel", "open");
      await waitUntil(() => !!document.querySelector('#chat-drilldown-items [data-chat-item-id="message:child:b"]'));
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      expect(timeline.scrollTop).toBe(1600);
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  test("an in-place child refresh preserves reading input received while its snapshot is pending", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const timeline = document.querySelector<HTMLElement>("#chat-drilldown-timeline")!;
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: () => 2000 },
    });
    timeline.scrollTop = 0;
    timeline.getBoundingClientRect = () => ({ top: 0, bottom: 400, height: 400 }) as DOMRect;
    const prototype = window.HTMLElement.prototype;
    const originalBounds = prototype.getBoundingClientRect;
    prototype.getBoundingClientRect = function () {
      return this.getAttribute("data-chat-item-id") === "message:child"
        ? ({ top: 600 - timeline.scrollTop, bottom: 1000 - timeline.scrollTop, height: 400 }) as DOMRect
        : originalBounds.call(this);
    };
    const api = questionApi(document, { capabilities: ["subagents"], items: id => id === "one" ? [{
      id: "tool:agent1", type: "tool", createdAt: 1, name: "task", status: "completed", input: JSON.stringify({ description: "Read child", subagent_type: "explore", prompt: "go" }), childConversationId: "child",
    }] : [{ id: "message:child", type: "user_message", createdAt: 1, text: "Child reading position" }] });
    const snapshotNow = api.snapshot.bind(api);
    const pending = deferred<ConversationSnapshot>();
    let childReads = 0, childStreams = 0;
    api.snapshot = (id, ...args) => id === "child" && ++childReads > 1 ? pending.promise : snapshotNow(id, ...args);
    let childStream: Parameters<ChatApiClient["stream"]>[2] | undefined;
    api.stream = (id, _cursor, handlers) => {
      if (id === "child") { childStream = handlers; childStreams++; }
      return { close() {} };
    };
    const { initChat } = await import(`./ui.ts?child-refresh-reading=${Date.now()}`);
    initChat(api);
    try {
      await waitUntil(() => !!document.querySelector('[data-worker-item="tool:agent1"]'));
      document.querySelector('[data-worker-item="tool:agent1"]')!.dispatchEvent(new window.Event("click", { bubbles: true }));
      await waitUntil(() => timeline.scrollTop === 1600 && !!childStream);
      timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -100 }));
      timeline.scrollTop = 650;
      timeline.dispatchEvent(new window.Event("scroll"));
      childStream!.resync();
      await waitUntil(() => childReads === 2);
      timeline.scrollTop = 900;
      timeline.dispatchEvent(new window.Event("scroll"));
      pending.resolve(await snapshotNow("child"));
      await waitUntil(() => childStreams === 2);
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      expect(timeline.scrollTop).toBe(900);
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      prototype.getBoundingClientRect = originalBounds;
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  for (const hideAt of ["before snapshot", "after install"] as const) test(`first placement stays immediate when hidden ${hideAt} until the incoming conversation paints`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const timeline = document.querySelector<HTMLElement>("#chat-timeline")!;
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: () => 2000 },
    });
    timeline.scrollTop = 0;
    timeline.getBoundingClientRect = () => ({ top: 0, bottom: 400, height: 400 }) as DOMRect;
    const incoming = deferred<ConversationSnapshot>();
    let subscribed = false;
    const api = questionApi(document, { conversations: ["one", "two"], items: id => [{ id: `message:${id}`, type: "user_message", createdAt: 1, text: id }] });
    const snapshotNow = api.snapshot.bind(api);
    api.snapshot = (id, ...args) => id === "two" ? incoming.promise : snapshotNow(id, ...args);
    api.stream = (id) => {
      if (id === "two") {
        subscribed = true;
        if (hideAt === "after install") document.documentElement.setAttribute("data-chat-panel", "collapsed");
      }
      return { close() {} };
    };
    const { initChat } = await import(`./ui.ts?hidden-first-placement=${hideAt}-${Date.now()}`);
    initChat(api);
    try {
      await waitUntil(() => timeline.scrollTop === 1600);
      const card = document.querySelector<HTMLElement>('[data-chat-item-id="message:one"]')!;
      card.getBoundingClientRect = () => ({ top: 600 - timeline.scrollTop, bottom: 1000 - timeline.scrollTop, height: 400 }) as DOMRect;
      timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -100 }));
      timeline.scrollTop = 650;
      timeline.dispatchEvent(new window.Event("scroll"));
      const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
      select.value = "two";
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
      if (hideAt === "before snapshot") document.documentElement.setAttribute("data-chat-panel", "collapsed");
      incoming.resolve({ ...snapshot("two"), items: [{ id: "message:two", type: "user_message", createdAt: 1, text: "two" }] });
      await waitUntil(() => subscribed);
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      expect(timeline.scrollTop).toBe(650);
      document.documentElement.setAttribute("data-chat-panel", "open");
      await waitUntil(() => !!document.querySelector('[data-chat-item-id="message:two"]'));
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      expect(timeline.scrollTop).toBe(1600);
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  for (const mode of ["desktop", "touch"] as const) test(`${mode} sending while reading keeps the paused position until Latest is chosen`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", mode);
    document.documentElement.setAttribute("data-active-tab", "chat");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const timeline = document.querySelector<HTMLElement>("#chat-timeline")!;
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: () => 2000 },
    });
    timeline.scrollTop = 0;
    timeline.getBoundingClientRect = () => ({ top: 0, bottom: 400, height: 400 }) as DOMRect;
    const api = questionApi(document, { items: () => [{ id: "message:reading", type: "user_message", createdAt: 1, text: "Reading here" }] });
    let sent = 0;
    api.prompt = async () => { sent++; return { messageId: "sent", delivery: "steer", pending: false, configuration: {} }; };
    const { initChat } = await import(`./ui.ts?paused-send=${Date.now()}`);
    initChat(api);
    try {
      await waitUntil(() => timeline.scrollTop === 1600);
      const card = document.querySelector<HTMLElement>('[data-chat-item-id="message:reading"]')!;
      card.getBoundingClientRect = () => ({ top: 600 - timeline.scrollTop, bottom: 1000 - timeline.scrollTop, height: 400 }) as DOMRect;
      timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -100 }));
      timeline.scrollTop = 650;
      timeline.dispatchEvent(new window.Event("scroll"));
      submit(document.querySelector<HTMLFormElement>("#chat-composer")!, document.querySelector<HTMLTextAreaElement>("#chat-input")!, "Send without losing my place");
      await waitUntil(() => sent === 1);
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      expect(timeline.scrollTop).toBe(650);
      const latest = document.querySelector<HTMLButtonElement>("#chat-latest")!;
      expect(latest.hidden).toBe(false);
      latest.click();
      await waitUntil(() => timeline.scrollTop === 1600);
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  for (const mode of ["desktop", "touch"] as const) test(`${mode} reopening a child transcript retains its reading position and paused follow`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", mode);
    document.documentElement.setAttribute("data-active-tab", "chat");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const timeline = document.querySelector<HTMLElement>("#chat-drilldown-timeline")!;
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: () => 2000 },
    });
    timeline.scrollTop = 0;
    timeline.getBoundingClientRect = () => ({ top: 0, bottom: 400, height: 400 }) as DOMRect;
    const api = questionApi(document, { capabilities: ["subagents"], items: id => id === "one" ? [{
      id: "tool:agent1", type: "tool", createdAt: 1, name: "task", status: "completed",
      input: JSON.stringify({ description: "Read child", subagent_type: "explore", prompt: "go" }), childConversationId: "child",
    }] : [{ id: "message:child", type: "user_message", createdAt: 1, text: "Child reading position" }] });
    const prototype = window.HTMLElement.prototype;
    const originalBounds = prototype.getBoundingClientRect;
    prototype.getBoundingClientRect = function () {
      return this.getAttribute("data-chat-item-id") === "message:child"
        ? ({ top: 600 - timeline.scrollTop, bottom: 1000 - timeline.scrollTop, height: 400 }) as DOMRect
        : originalBounds.call(this);
    };
    const click = (selector: string) => document.querySelector(selector)!.dispatchEvent(new window.Event("click", { bubbles: true }));
    const { initChat } = await import(`./ui.ts?child-retention=${Date.now()}`);
    initChat(api);
    try {
      await waitUntil(() => !!document.querySelector('[data-worker-item="tool:agent1"]'));
      click('[data-worker-item="tool:agent1"]');
      await waitUntil(() => timeline.scrollTop === 1600);
      const card = document.querySelector<HTMLElement>('#chat-drilldown-items [data-chat-item-id="message:child"]')!;
      card.getBoundingClientRect = () => ({ top: 600 - timeline.scrollTop, bottom: 1000 - timeline.scrollTop, height: 400 }) as DOMRect;
      timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -100 }));
      timeline.scrollTop = 650;
      timeline.dispatchEvent(new window.Event("scroll"));
      click("#chat-drilldown-back");
      click('[data-worker-item="tool:agent1"]');
      await waitUntil(() => !!document.querySelector('#chat-drilldown-items [data-chat-item-id="message:child"]'));
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      expect(timeline.scrollTop).toBe(650);
      document.querySelector<HTMLButtonElement>("#chat-drilldown-latest")!.click();
      await waitUntil(() => timeline.scrollTop === 1600);
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      prototype.getBoundingClientRect = originalBounds;
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  for (const mode of ["desktop", "touch"] as const) test(`${mode} switching conversations retains independent reading positions and follow intent`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", mode);
    document.documentElement.setAttribute("data-active-tab", "chat");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const timeline = document.querySelector<HTMLElement>("#chat-timeline")!;
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: () => 2000 },
    });
    timeline.scrollTop = 0;
    timeline.getBoundingClientRect = () => ({ top: 0, bottom: 400, height: 400 }) as DOMRect;
    const prototype = window.HTMLElement.prototype;
    const originalBounds = prototype.getBoundingClientRect;
    prototype.getBoundingClientRect = function () {
      return this.hasAttribute("data-chat-item-id") && !!this.closest("#chat-items")
        ? ({ top: 600 - timeline.scrollTop, bottom: 1000 - timeline.scrollTop, height: 400 }) as DOMRect
        : originalBounds.call(this);
    };
    const api = questionApi(document, { conversations: ["one", "two"], items: id => [{ id: `message:${id}`, type: "user_message", createdAt: 1, text: `Reading ${id}` }] });
    const { initChat } = await import(`./ui.ts?parent-retention=${mode}-${Date.now()}`);
    initChat(api);
    const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
    const choose = async (id: string) => {
      select.value = id;
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
      await waitUntil(() => !!document.querySelector(`[data-chat-item-id="message:${id}"]`));
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    };
    const pause = (top: number) => {
      timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -100 }));
      timeline.scrollTop = top;
      timeline.dispatchEvent(new window.Event("scroll"));
    };
    try {
      await waitUntil(() => timeline.scrollTop === 1600);
      pause(650);
      await choose("two");
      expect(timeline.scrollTop).toBe(1600);
      pause(800);
      await choose("one");
      expect(timeline.scrollTop).toBe(650);
      await choose("two");
      expect(timeline.scrollTop).toBe(800);
      document.querySelector<HTMLButtonElement>("#chat-latest")!.click();
      await waitUntil(() => timeline.scrollTop === 1600);
      await choose("one");
      expect(timeline.scrollTop).toBe(650);
      await choose("two");
      expect(timeline.scrollTop).toBe(1600);
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      prototype.getBoundingClientRect = originalBounds;
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  for (const paused of [false, true]) for (const entry of ["New button", "chooser", "pending chooser pause", "New while A snapshot pending"] as const) test(`new conversation first reply ownership: ${entry} from ${paused ? "paused" : "following"} A`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const timeline = document.querySelector<HTMLElement>("#chat-timeline")!;
    const container = document.querySelector<HTMLElement>("#chat-items")!;
    const aBefore = () => container.querySelector('[data-chat-item-id="message:a-before"]');
    const aPrefixHeight = () => aBefore()?.textContent?.includes("Expanded earlier A") ? 900 : 600;
    const aTailHeight = () => container.querySelector('[data-chat-item-id="message:a-tail"]')?.textContent?.includes("Later A tail") ? 1400 : 1000;
    const bReply = () => container.querySelector('[data-chat-item-id="message:b-reply"]');
    const bReplyHeight = () => bReply()?.textContent?.includes("Growing reply") ? 1500 : bReply() ? 700 : 0;
    // LinkeDOM supplies no layout. Extents advance only after the real renderer
    // installs the corresponding snapshot/message, including native empty clamps.
    const extent = () => aBefore() ? aPrefixHeight() + 400 + aTailHeight() : Math.max(400, 100 + bReplyHeight());
    let top = 0;
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: extent },
      scrollTop: { configurable: true, get: () => { top = Math.max(0, Math.min(top, extent() - 400)); return top; },
        set: (value: number) => { top = Math.max(0, Math.min(value, extent() - 400)); } },
    });
    const rect = (y: number, height: number) => ({ top: y, bottom: y + height, height, left: 0, right: 640, width: 640 }) as DOMRect;
    timeline.getBoundingClientRect = () => rect(0, 400);
    container.getBoundingClientRect = () => rect(-timeline.scrollTop, extent());
    const prototype = window.HTMLElement.prototype, originalBounds = prototype.getBoundingClientRect;
    prototype.getBoundingClientRect = function () {
      const id = this.getAttribute("data-chat-item-id");
      if (id === "message:a-before") return rect(-timeline.scrollTop, aPrefixHeight());
      if (id === "message:a-reading") return rect(aPrefixHeight() - timeline.scrollTop, 400);
      if (id === "message:a-tail") return rect(aPrefixHeight() + 400 - timeline.scrollTop, aTailHeight());
      if (id === "message:b-prompt") return rect(-timeline.scrollTop, 100);
      if (id === "message:b-reply") return rect(100 - timeline.scrollTop, bReplyHeight());
      return originalBounds.call(this);
    };
    const aSnapshot = (expanded: boolean): ConversationSnapshot => ({ ...snapshot("one"), items: [
      { id: "message:a-before", type: "assistant_message", createdAt: 1, markdown: expanded ? "Expanded earlier A" : "Earlier A" },
      { id: "message:a-reading", type: "user_message", createdAt: 2, text: "Semantic reading row A" },
      { id: "message:a-tail", type: "assistant_message", createdAt: 3, markdown: "Initial A tail" },
    ] });
    let created = false, aReads = 0, bReads = 0;
    const creations: Array<string | undefined> = [];
    const prompts: Array<{ conversationId: string; requestId: string; text: string }> = [];
    const streams = new Map<string, Parameters<ChatApiClient["stream"]>[2]>();
    const heldB = deferred<ConversationSnapshot>();
    const heldA = deferred<ConversationSnapshot>();
    const api = questionApi(document, { capabilities: [], items: () => [] });
    api.conversations = async () => (entry === "New while A snapshot pending"
      ? created ? ["one", "away", "two"] : ["one", "away"]
      : entry !== "New button" || created ? ["one", "two"] : ["one"]).map(conversation);
    api.snapshot = async id => {
      if (id === "one") {
        aReads++;
        return aReads === 2 && entry === "New while A snapshot pending" ? heldA.promise : aSnapshot(aReads > 1);
      }
      if (id === "away") return snapshot("away");
      return ++bReads === 1 && entry === "pending chooser pause" ? heldB.promise : snapshot("two");
    };
    api.createConversation = async agentId => { creations.push(agentId); created = true; return snapshot("two"); };
    api.prompt = async (conversationId, requestId, text) => {
      prompts.push({ conversationId, requestId, text });
      return { messageId: "b-prompt", pending: false, delivery: "queue", configuration: {} };
    };
    api.stream = (id, _cursor, handlers) => { streams.set(id, handlers); return { close() {} }; };
    const requestFrame = globalThis.requestAnimationFrame, cancelFrame = globalThis.cancelAnimationFrame;
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0, timestamp = performance.now();
    globalThis.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId; };
    globalThis.cancelAnimationFrame = id => { frames.delete(id); };
    const drain = () => {
      for (let count = 0; count < 40 && frames.size; count++) {
        timestamp += 20;
        for (const [id, callback] of [...frames]) if (frames.delete(id)) callback(timestamp);
      }
    };
    const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
    const choose = (id: string) => { select.value = id; select.dispatchEvent(new window.Event("change", { bubbles: true })); };
    const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
    const latest = document.querySelector<HTMLButtonElement>("#chat-latest")!;
    try {
      const { initChat } = await import(`./ui.ts?new-conversation-follow=${paused}-${entry}-${Date.now()}`);
      initChat(api);
      await waitUntil(() => { drain(); return !!aBefore() && !!streams.get("one") && timeline.scrollTop === 1600 && !input.disabled; });
      if (paused) {
        timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -1 }));
        timeline.scrollTop = 650; timeline.dispatchEvent(new window.Event("scroll"));
        expect(container.querySelector<HTMLElement>('[data-chat-item-id="message:a-reading"]')!.getBoundingClientRect().top).toBe(-50);
      }
      if (entry === "New while A snapshot pending") {
        choose("away");
        await waitUntil(() => { drain(); return streams.has("away") && !aBefore() && !input.disabled; });
        choose("one");
        await waitUntil(() => aReads === 2); drain();
        expect(container.querySelector("[data-chat-item-id]")).toBeNull();
        const newButton = document.querySelector<HTMLButtonElement>("#chat-new-conversation")!;
        expect(newButton.disabled).toBe(false);
        expect(newButton.hidden).toBe(false);
        newButton.click();
      } else if (entry === "New button") document.querySelector<HTMLButtonElement>("#chat-new-conversation")!.click();
      else choose("two");
      if (entry === "pending chooser pause") {
        await waitUntil(() => bReads === 1); drain();
        expect(container.querySelector("[data-chat-item-id]")).toBeNull();
        timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -1 }));
        choose("one");
        await waitUntil(() => { drain(); return !!aBefore() && !input.disabled; });
        heldB.resolve(snapshot("two")); await flush();
        choose("two");
      }
      await waitUntil(() => { drain(); return select.value === "two" && !!streams.get("two") && !aBefore() && !input.disabled; });
      expect(creations).toHaveLength(entry === "New button" || entry === "New while A snapshot pending" ? 1 : 0);
      expect(bReads).toBe(entry === "pending chooser pause" ? 2 : 1);
      expect(timeline.scrollTop).toBe(0);
      submit(document.querySelector<HTMLFormElement>("#chat-composer")!, input, "First B prompt");
      await waitUntil(() => { drain(); return prompts.length === 1 && !!container.querySelector('[data-chat-item-id="message:b-prompt"]'); });
      expect(prompts[0]).toEqual({ conversationId: "two", requestId: expect.any(String), text: "First B prompt" });
      const reply = { id: "message:b-reply", type: "assistant_message" as const, createdAt: Date.now() + 1, markdown: "First reply" };
      streams.get("two")!.event({ type: "item.upsert", conversationId: "two", generation: "g", sequence: 1, item: reply }, "first-b-reply");
      await waitUntil(() => { drain(); return !!bReply(); });
      const firstReplyTop = timeline.scrollTop;
      streams.get("two")!.event({ type: "item.upsert", conversationId: "two", generation: "g", sequence: 2,
        item: { ...reply, markdown: "Growing reply" } }, "growing-b-reply");
      await waitUntil(() => { drain(); return bReply()?.textContent?.includes("Growing reply") === true; });
      const grownReplyTop = timeline.scrollTop;
      if (entry === "New while A snapshot pending") {
        // Resolve the superseded A read only after B is selected and streaming.
        // Its DOM and placement must remain B's, even before fixing following.
        heldA.resolve(aSnapshot(true)); await flush(); drain();
        expect({ aVisible: !!aBefore(), bVisible: !!bReply(), top: timeline.scrollTop })
          .toEqual({ aVisible: false, bVisible: true, top: grownReplyTop });
      }
      choose("one");
      await waitUntil(() => { drain(); return aBefore()?.textContent?.includes("Expanded earlier A") === true && !input.disabled; });
      const restoredATop = timeline.scrollTop;
      streams.get("one")!.event({ type: "item.upsert", conversationId: "one", generation: "g", sequence: 1,
        item: { id: "message:a-tail", type: "assistant_message", createdAt: 3, markdown: "Later A tail" } }, "later-a-tail");
      await waitUntil(() => { drain(); return container.textContent!.includes("Later A tail"); });
      expect({ firstReplyTop, grownReplyTop, restoredATop, laterATop: timeline.scrollTop, aLatestHidden: latest.hidden }).toEqual({
        firstReplyTop: entry === "pending chooser pause" ? 0 : 400,
        grownReplyTop: entry === "pending chooser pause" ? 0 : 1200,
        restoredATop: paused ? 950 : 1900,
        laterATop: paused ? 950 : 2300,
        aLatestHidden: !paused,
      });
    } finally {
      heldB.resolve(snapshot("two"));
      heldA.resolve(aSnapshot(true));
      window.dispatchEvent(new window.Event("pagehide"));
      globalThis.requestAnimationFrame = requestFrame;
      globalThis.cancelAnimationFrame = cancelFrame;
      prototype.getBoundingClientRect = originalBounds;
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  for (const target of ["parent", "child"] as const) for (const paused of [false, true]) test(`${target} streamed pending question preserves ${paused ? "paused reading" : "following"} through card growth`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const timeline = document.querySelector<HTMLElement>(target === "parent" ? "#chat-timeline" : "#chat-drilldown-timeline")!;
    const container = document.querySelector<HTMLElement>(target === "parent" ? "#chat-items" : "#chat-drilldown-items")!;
    let cardHeight = 300;
    const question = () => container.querySelector<HTMLElement>('[data-chat-item-id="question:incoming"]');
    const extent = () => 2000 + (question() ? cardHeight : 0);
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: extent },
    });
    timeline.scrollTop = 0;
    const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 640, width: 640 }) as DOMRect;
    timeline.getBoundingClientRect = () => rect(0, 400);
    const prototype = window.HTMLElement.prototype, originalBounds = prototype.getBoundingClientRect;
    prototype.getBoundingClientRect = function () {
      if (this.getAttribute("data-chat-item-id") === "message:question-reader") return rect(600 - timeline.scrollTop, 400);
      if (this.closest('[data-chat-item-id="question:incoming"]')) return rect(2000 - timeline.scrollTop, cardHeight);
      return originalBounds.call(this);
    };
    const previousObserver = globalThis.ResizeObserver;
    const observers: Array<{ targets: Element[]; resize(): void }> = [];
    globalThis.ResizeObserver = class {
      targets: Element[] = [];
      constructor(readonly resize: () => void) { observers.push(this); }
      observe(element: Element) { this.targets.push(element); }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    const api = questionApi(document, { capabilities: ["questions", "subagents"], items: id => target === "child" && id === "one" ? [{
      id: "tool:question-reader", type: "tool", createdAt: 1, name: "task", status: "completed",
      input: JSON.stringify({ description: "Question child", subagent_type: "explore", prompt: "go" }), childConversationId: "child",
    }] : [{ id: "message:question-reader", type: "user_message", createdAt: 1, text: "Read before incoming question" }] });
    let stream: Parameters<ChatApiClient["stream"]>[2] | undefined;
    const targetId = target === "parent" ? "one" : "child";
    api.stream = (id, _cursor, handlers) => { if (id === targetId) stream = handlers; return { close() {} }; };
    const { initChat } = await import(`./ui.ts?streamed-question=${target}-${paused}-${Date.now()}`);
    initChat(api);
    try {
      if (target === "child") {
        await waitUntil(() => !!document.querySelector('[data-worker-item="tool:question-reader"]'));
        document.querySelector('[data-worker-item="tool:question-reader"]')!.dispatchEvent(new window.Event("click", { bubbles: true }));
      }
      await waitUntil(() => !!stream && timeline.scrollTop === 1600);
      if (paused) {
        timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -100 }));
        timeline.scrollTop = 650;
        timeline.dispatchEvent(new window.Event("scroll"));
      }
      const row = () => container.querySelector<HTMLElement>('[data-chat-item-id="message:question-reader"]')!;
      const readingTop = row().getBoundingClientRect().top;
      const latest = document.querySelector<HTMLButtonElement>(target === "parent" ? "#chat-latest" : "#chat-drilldown-latest")!;
      stream!.event({ type: "item.upsert", conversationId: targetId, generation: "g", sequence: 1,
        item: pendingQuestion("incoming", 2) }, "incoming-question-1");
      await waitUntil(() => !!question() && (paused || timeline.scrollTop === extent() - 400));
      const frames = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      await frames();
      expect(question()!.querySelector("form[data-question-form]")).not.toBeNull();
      expect(latest.hidden).toBe(!paused);
      if (paused) expect(row().getBoundingClientRect().top).toBe(readingTop);
      else expect(timeline.scrollTop).toBe(extent() - 400);
      cardHeight = 600;
      observers.find(value => value.targets.includes(timeline))!.resize();
      if (paused) await frames();
      else await waitUntil(() => timeline.scrollTop === extent() - 400);
      expect(latest.hidden).toBe(!paused);
      expect(timeline.scrollTop).toBe(paused ? 650 : 2200);
      if (paused) expect(row().getBoundingClientRect().top).toBe(readingTop);
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      globalThis.ResizeObserver = previousObserver;
      prototype.getBoundingClientRect = originalBounds;
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  for (const target of ["parent", "child"] as const) test(`${target} rendered timeline follows smoothly and finishes immediately for reduced motion`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    let reduced = false;
    const previousMedia = Object.getOwnPropertyDescriptor(window, "matchMedia")!;
    Object.defineProperty(window, "matchMedia", { configurable: true,
      value: (media: string) => ({ ...previousMedia.value(media), matches: reduced }) });
    const timeline = document.querySelector<HTMLElement>(target === "parent" ? "#chat-timeline" : "#chat-drilldown-timeline")!;
    let height = 2000;
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: () => height },
    });
    timeline.scrollTop = 0;
    timeline.getBoundingClientRect = () => ({ top: 0, bottom: 400, height: 400 }) as DOMRect;
    const tool = { id: "tool:agent1", type: "tool", createdAt: 1, name: "task", status: "completed", input: JSON.stringify({ description: "Child", subagent_type: "explore", prompt: "go" }), childConversationId: "child" };
    const api = questionApi(document, { capabilities: ["subagents"], items: id => target === "child" && id === "one" ? [tool] : [{ id: "message:motion", type: "user_message", createdAt: 1, text: "Initial message" }] });
    let stream: Parameters<ChatApiClient["stream"]>[2] | undefined;
    api.stream = (id, _cursor, handlers) => {
      if (id === (target === "parent" ? "one" : "child")) stream = handlers;
      return { close() {} };
    };
    const { initChat } = await import(`./ui.ts?follow-motion=${target}-${Date.now()}`);
    initChat(api);
    const frames = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    try {
      if (target === "child") {
        await waitUntil(() => !!document.querySelector('[data-worker-item="tool:agent1"]'));
        document.querySelector('[data-worker-item="tool:agent1"]')!.dispatchEvent(new window.Event("click", { bubbles: true }));
      }
      await waitUntil(() => timeline.scrollTop === 1600 && !!stream);
      height = 2400;
      stream!.event({ type: "item.upsert", conversationId: target === "parent" ? "one" : "child", generation: "g", sequence: 1, item: { id: "message:motion", type: "user_message", createdAt: 1, text: "Updated message" } }, "cursor-motion-1");
      await waitUntil(() => timeline.textContent!.includes("Updated message"));
      await frames();
      expect(timeline.scrollTop).toBeGreaterThan(1600);
      expect(timeline.scrollTop).toBeLessThan(2000);
      reduced = true;
      await frames();
      expect(timeline.scrollTop).toBe(2000);
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      Object.defineProperty(window, "matchMedia", previousMedia);
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  for (const intent of ["upward", "downward", "latest"] as const) test(`an installed parent refresh preserves ${intent} reader intent before its next paint`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const timeline = document.querySelector<HTMLElement>("#chat-timeline")!;
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: () => 2000 },
    });
    timeline.scrollTop = 0;
    timeline.getBoundingClientRect = () => ({ top: 0, bottom: 400, height: 400 }) as DOMRect;
    const prototype = window.HTMLElement.prototype;
    const originalBounds = prototype.getBoundingClientRect;
    prototype.getBoundingClientRect = function () {
      return this.getAttribute("data-chat-item-id") === "message:reader"
        ? ({ top: 600 - timeline.scrollTop, bottom: 1000 - timeline.scrollTop, height: 400 }) as DOMRect
        : originalBounds.call(this);
    };
    let streams = 0;
    let handlers: Parameters<ChatApiClient["stream"]>[2] | undefined;
    const api = questionApi(document, { items: () => [{ id: "message:reader", type: "user_message", createdAt: 1, text: streams ? "Refreshed reader row" : "Original reader row" }] });
    api.stream = (_id, _cursor, next) => { handlers = next; streams++; return { close() {} }; };
    const requestFrame = globalThis.requestAnimationFrame, cancelFrame = globalThis.cancelAnimationFrame;
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0;
    const { initChat } = await import(`./ui.ts?installed-parent-refresh=${intent}-${Date.now()}`);
    initChat(api);
    try {
      await waitUntil(() => streams === 1 && timeline.scrollTop === 1600);
      timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -100 }));
      timeline.scrollTop = 650;
      timeline.dispatchEvent(new window.Event("scroll"));
      // The browser frame boundary is external: hold paint while the verified
      // snapshot installs, then deliver real UI intent against the old DOM.
      globalThis.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId; };
      globalThis.cancelAnimationFrame = id => { frames.delete(id); };
      handlers!.resync();
      await waitUntil(() => streams === 2);
      expect(timeline.textContent).toContain("Original reader row");
      expect(timeline.scrollTop).toBe(650);
      const expected = intent === "upward" ? 450 : intent === "downward" ? 900 : 1600;
      if (intent === "latest") document.querySelector<HTMLButtonElement>("#chat-latest")!.click();
      else {
        timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: intent === "upward" ? -100 : 100 }));
        timeline.scrollTop = expected;
        timeline.dispatchEvent(new window.Event("scroll"));
      }
      const start = performance.now();
      for (let n = 0; n < 30 && frames.size; n++) {
        const batch = [...frames.values()];
        frames.clear();
        for (const callback of batch) callback(start + n * 20);
      }
      expect(timeline.textContent).toContain("Refreshed reader row");
      expect(timeline.scrollTop).toBe(expected);
    } finally {
      globalThis.requestAnimationFrame = requestFrame;
      globalThis.cancelAnimationFrame = cancelFrame;
      window.dispatchEvent(new window.Event("pagehide"));
      prototype.getBoundingClientRect = originalBounds;
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  for (const surface of ["main", "child"] as const) for (const { removeAnswer, frontierAvailable } of [
    { removeAnswer: false, frontierAvailable: true }, { removeAnswer: true, frontierAvailable: true }, { removeAnswer: false, frontierAvailable: false },
  ]) test(`native backfill cannot prove contiguous loaded-range coverage: ${surface} removed=${removeAnswer} frontier=${frontierAvailable}`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const { createOpenCodeV2Provider } = await import("./opencode/v2/provider");
    const { assistantContentUpdates } = await import("./opencode/v2/normalization");
    const { ChatAdapter } = await import("./adapter");
    const { LruProjectionStore } = await import("./adapter/conversation-projection");
    const { TimelineRenderer } = await import("./timeline-renderer");
    const { TimelineAnchorController } = await import("./anchor");
    const id = surface === "main" ? "one" : "child", itemsId = surface === "main" ? "chat-items" : "chat-drilldown-items";
    const olderId = surface === "main" ? "chat-load-older" : "chat-drilldown-older";
    const directory = process.cwd();
    const records = Array.from({ length: 150 }, (_, n) => ({ id: `msg${n}`, type: "assistant", time: { created: n + 1 },
      content: [{ type: "text", text: `Native answer ${n}` }] }));
    // V2 content.updated is cumulative, not an authoritative text replacement.
    // Extend the loaded text so the production reconciler confirms this exact
    // value instead of combining two unrelated versions of the same part.
    const freshText = `${records[50]!.content[0]!.text} — Fresh native oldest loaded answer`;
    // V2 stored and live text share message + ordinal identities, not the
    // independently named part IDs used by the V1 fixtures. Capture them
    // before the removal case empties a stored message's content.
    const answerIds = records.map(record => {
      const update = assistantContentUpdates(record.id, record.content, record.time.created)[0];
      if (update?.kind !== "text") throw new Error("Expected a native text fixture");
      return update.itemId;
    });
    const info = { id, projectID: "global", title: id, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 1, updated: 151 }, location: { directory } };
    let wire: ReadableStreamDefaultController<Uint8Array> | undefined;
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init), pathname = new URL(request.url).pathname;
      if (pathname === "/api/event") return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        wire = controller;
        controller.enqueue(new TextEncoder().encode('data: {"type":"server.connected","data":{}}\n\n'));
        request.signal.addEventListener("abort", () => { try { controller.close(); } catch {} }, { once: true });
      } }), { headers: { "content-type": "text/event-stream" } });
      if (pathname === `/api/session/${id}`) return Response.json({ data: info });
      if (pathname === `/api/session/${id}/message`) return Response.json({ data: records, cursor: {} });
      if (pathname === `/api/session/${id}/inbox`) return Response.json({ data: [] });
      if (pathname === "/api/session/active") return Response.json({});
      if (pathname === "/api/session") return Response.json({ data: [info], cursor: {} });
      if (["/api/form", "/api/permission/request", "/api/command", "/api/skill"].includes(pathname)) return Response.json({ location: { directory }, data: [] });
      return Response.json({ _tag: "NotFoundError", message: `Unexpected fixture route ${pathname}` }, { status: 404 });
    }) as typeof globalThis.fetch;
    const provider = createOpenCodeV2Provider({ endpoint: "http://frontier.test", password: "fixture-only", directory, fetch: fetcher });
    const projectionStore = new LruProjectionStore();
    const adapter = new ChatAdapter({ projectionStore, provider, workspacePath: directory, coalesceWindowMs: 0 });
    let armed = false, injected = false, streams = 0;
    const heads: ConversationSnapshot[] = [];
    const messages = provider.listMessages.bind(provider);
    provider.listMessages = async (...args) => {
      if (armed && !injected) {
        injected = true;
        records[50]!.content = [{ type: "text", text: freshText }];
        // The adapter has opened its coverage fence before calling listMessages.
        // Apply the native event before V2 reads the page and mints its versioned
        // cursor: changing storage afterwards would invalidate the next page.
        // coverage.merge still adds msg50's text to the head, not the intervening
        // page, because the requested provider slice starts at msg100.
        wire!.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ id: "evt_oldest", created: 51, type: "session.message.content.updated",
          durable: { aggregateID: id, seq: 1, version: 1 }, data: { sessionID: id, messageID: "msg50", content: records[50]!.content } })}\n\n`));
        await waitUntil(() => { const row = projectionStore.open(id).get(answerIds[50]!); return row?.type === "assistant_message" && row.markdown === freshText; });
      }
      return messages(...args);
    };
    const api = taskApi(document, { items: () => [] });
    let handlers: Parameters<ChatApiClient["stream"]>[2];
    api.snapshot = async (requested, cursor) => {
      if (requested !== id) return { ...snapshot(requested), items: [{ id: "task:child", type: "background_task", taskId: "child", taskType: "local_agent", description: "Native frontier child", status: "completed", createdAt: 1, childConversationId: "child", foreground: true }] };
      const page = await adapter.history(id, { cursor, limit: 50 });
      const { historyStart: _frontier, ...legacy } = page;
      const served = frontierAvailable ? page : legacy;
      if (armed && !cursor) heads.push(served);
      return served;
    };
    api.stream = (requested, _cursor, next) => { if (requested === id) { handlers = next; streams++; } return { close() {} }; };
    let installed: import("./projection").ChatProjection | null = null;
    let anchor: InstanceType<typeof TimelineAnchorController> | undefined;
    const render = TimelineRenderer.prototype.render, restore = TimelineAnchorController.prototype.restore;
    const restored: unknown[] = [];
    TimelineRenderer.prototype.render = function (...args: Parameters<typeof render>) { if (args[0].id === itemsId) installed = args[1]; return render.apply(this, args); };
    TimelineAnchorController.prototype.restore = function (value) { anchor = this; restored.push(value); return restore.call(this, value); };
    try {
      const { initChat } = await import(`./ui.ts?native-frontier=${surface}-${removeAnswer}-${frontierAvailable}-${Date.now()}`);
      initChat(api);
      if (surface === "child") {
        await waitUntil(() => document.querySelector('[data-inspect-task="child"]') !== null);
        document.querySelector<HTMLButtonElement>('[data-inspect-task="child"]')!.click();
      }
      await waitUntil(() => streams === 1);
      document.querySelector<HTMLButtonElement>(`#${olderId}`)!.click();
      await waitUntil(() => document.querySelector(`#${itemsId} [data-chat-item-id="${answerIds[50]}"]`) !== null);
      expect(document.querySelectorAll(`#${itemsId} [data-chat-item-id^="part:"]`)).toHaveLength(100);
      expect(projectionStore.open(id).get(answerIds[50]!)).toEqual(expect.objectContaining({ markdown: "Native answer 50" }));
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      type(input, "Native frontier draft");
      const reading = { itemId: answerIds[50]!, offset: -12 };
      anchor!.restore(reading);
      // Removing the stored text part keeps the provider's 150-message page
      // positions intact, while the fresh authoritative page omits that row.
      if (removeAnswer) records[75]!.content = [];
      armed = true;
      handlers!.resync();
      await waitUntil(() => streams === 2);
      await flush();
      expect(injected).toBe(true);
      expect(heads[0]!.items).toContainEqual(expect.objectContaining({ id: answerIds[50], markdown: freshText }));
      expect(heads[0]!.historyStart).toEqual(frontierAvailable ? { id: answerIds[100], createdAt: 101 } : undefined);
      expect(document.querySelectorAll(`#${itemsId} [data-chat-item-id^="part:"]`)).toHaveLength(frontierAvailable ? removeAnswer ? 99 : 100 : 150);
      expect(document.querySelector(`#${itemsId} [data-chat-item-id="${answerIds[50]}"]`)?.textContent).toContain(freshText);
      if (removeAnswer) expect(document.querySelector(`#${itemsId} [data-chat-item-id="${answerIds[75]}"]`)).toBeNull();
      if (frontierAvailable) expect(installed!.olderCursor).toBeDefined();
      else expect(installed!.olderCursor).toBeUndefined();
      expect(document.querySelector<HTMLButtonElement>(`#${olderId}`)!.hidden).toBe(!frontierAvailable);
      expect(restored.at(-1)).toEqual(reading);
      expect(input.value).toBe("Native frontier draft");
    } finally {
      TimelineRenderer.prototype.render = render; TimelineAnchorController.prototype.restore = restore;
      window.dispatchEvent(new Event("pagehide")); await adapter.dispose();
    }
  });

  for (const surface of ["main", "child"] as const) for (const carrierSource of ["retained", "recovered", "removed-answer"] as const) test(`bulk resync excludes accounting carriers from loaded-range evidence: ${surface} ${carrierSource}`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const id = surface === "main" ? "one" : "child";
    const itemsId = surface === "main" ? "chat-items" : "chat-drilldown-items";
    const olderId = surface === "main" ? "chat-load-older" : "chat-drilldown-older";
    const answers = Array.from({ length: 150 }, (_, i) => ({ id: `answer:${i}`, type: "assistant_message" as const, createdAt: i + 1, completedAt: i + 2, markdown: `Retained answer ${i}` }));
    // readHistory backfills priced accounting independently of the page's
    // transcript span. Its older timestamp must prove neither boundary nor
    // coverage, whether it was already held or first appears during resync.
    const carrier = { id: "usage:backfilled", type: "assistant_message" as const, createdAt: 0, markdown: "", usage: { input: 100, output: 10, costUsd: 0.25 } };
    let fresh = false, streams = 0;
    const reads: Array<string | undefined> = [];
    let handlers: Parameters<ChatApiClient["stream"]>[2];
    const api = taskApi(document, { items: () => [] });
    api.snapshot = async (requested, cursor) => {
      if (requested !== id) return { ...snapshot(requested), items: [{ id: "task:child", type: "background_task", taskId: "child", taskType: "local_agent", description: "Child accounting reader", status: "completed", createdAt: 1, childConversationId: "child", foreground: true }] };
      reads.push(cursor);
      const end = Number(cursor ?? answers.length), start = Math.max(0, end - 50);
      const items = answers.slice(start, end).filter(item => !fresh || carrierSource !== "removed-answer" || item.id !== "answer:75")
        .map(item => fresh ? { ...item, markdown: `${item.markdown} refreshed` } : item);
      return { ...snapshot(requested), items: [...items, ...(!cursor && (fresh || carrierSource !== "recovered") ? [carrier] : [])], olderCursor: start ? String(start) : undefined,
        historyStart: items[0] && { id: items[0].id, createdAt: items[0].createdAt } };
    };
    api.stream = (requested, _cursor, next) => { if (requested === id) { handlers = next; streams++; } return { close() {} }; };
    const { TimelineAnchorController } = await import("./anchor");
    const { TimelineRenderer } = await import("./timeline-renderer");
    const restore = TimelineAnchorController.prototype.restore, render = TimelineRenderer.prototype.render;
    let anchor: InstanceType<typeof TimelineAnchorController> | undefined;
    let installed: import("./projection").ChatProjection | null = null;
    const restored: unknown[] = [];
    TimelineAnchorController.prototype.restore = function (value) { anchor = this; restored.push(value); return restore.call(this, value); };
    TimelineRenderer.prototype.render = function (...args: Parameters<typeof render>) {
      if (args[0].id === itemsId) installed = args[1];
      return render.apply(this, args);
    };
    try {
      const { initChat } = await import(`./ui.ts?accounting-range=${surface}-${carrierSource}-${Date.now()}`);
      initChat(api);
      if (surface === "child") {
        await waitUntil(() => document.querySelector('[data-inspect-task="child"]') !== null);
        document.querySelector<HTMLButtonElement>('[data-inspect-task="child"]')!.click();
      }
      await waitUntil(() => streams === 1);
      document.querySelector<HTMLButtonElement>(`#${olderId}`)!.click();
      await waitUntil(() => document.querySelector(`#${itemsId} [data-chat-item-id="answer:55"]`) !== null);
      expect(document.querySelectorAll(`#${itemsId} [data-chat-item-id^="answer:"]`)).toHaveLength(100);
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      type(input, "Keep the accounting reader draft");
      const reading = { itemId: "answer:55", offset: -12 };
      anchor!.restore(reading);
      fresh = true;
      handlers!.resync();
      await waitUntil(() => streams === 2);
      await flush();
      expect(document.querySelectorAll(`#${itemsId} [data-chat-item-id^="answer:"]`)).toHaveLength(carrierSource === "removed-answer" ? 99 : 100);
      expect(document.querySelector(`#${itemsId} [data-chat-item-id="answer:55"]`)?.textContent).toContain("refreshed");
      if (carrierSource === "removed-answer") expect(document.querySelector(`#${itemsId} [data-chat-item-id="answer:75"]`)).toBeNull();
      expect(document.querySelector(`#${itemsId} [data-chat-item-id="${carrier.id}"]`)).toBeNull();
      expect(installed!.items.filter(item => item.id === carrier.id)).toEqual([carrier]);
      expect(installed!.olderCursor).toBe("50");
      expect(document.querySelector<HTMLButtonElement>(`#${olderId}`)!.hidden).toBe(false);
      expect(restored.at(-1)).toEqual(reading);
      expect(input.value).toBe("Keep the accounting reader draft");
      expect(reads).toEqual([undefined, "100", undefined, "100"]);
    } finally {
      TimelineAnchorController.prototype.restore = restore;
      TimelineRenderer.prototype.render = render;
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  for (const surface of ["main", "child"] as const) test(`bulk resync recovers an evicted legacy adapter replay without accepting stale responses: ${surface}`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const { ChatAdapter } = await import("./adapter");
    const { LruProjectionStore } = await import("./adapter/conversation-projection");
    const { decodeReplayCursor, encodeReplayCursor } = await import("./replay");
    const id = surface === "main" ? "one" : "child";
    const itemsSelector = surface === "main" ? "#chat-items" : "#chat-drilldown-items";
    const answers = Array.from({ length: 60 }, (_, i) => ({ id: `answer:${i}`, type: "assistant_message" as const, createdAt: i + 1, completedAt: i + 2, markdown: `Legacy answer ${i}` }));
    const provider = {
      describe: () => ({ id: "test", name: "Test", capabilities: [] }),
      getSession: async (id: string) => ({ id, title: id, directory: process.cwd(), createdAt: 1, updatedAt: 1 }),
      getConversationConfiguration: async () => ({}),
      listMessages: async (_id: string, options: { cursor?: string }) => {
        const end = Number(options.cursor ?? 60), start = Math.max(0, end - 50);
        return { items: answers.slice(start, end), nextCursor: start ? String(start) : undefined };
      },
    } as unknown as import("./provider").ChatProvider;
    const projectionStore = new LruProjectionStore(1);
    const adapter = new ChatAdapter({ projectionStore, provider, workspacePath: process.cwd() });
    const gate = deferred<void>();
    let recovering = false, reads = 0, streams = 0, attached = 0;
    const controllers = new Set<AbortController>();
    const pumps: Promise<void>[] = [];
    const api = questionApi(document, { capabilities: ["subagents", "background-tasks"], conversations: ["one", "two"] });
    api.snapshot = async (requested, cursor) => {
      if (requested === "two") return snapshot(requested);
      if (surface === "child" && requested === "one") return { ...snapshot(requested), items: [{ id: "task:child", type: "background_task", taskId: "child", taskType: "local_agent", description: "Legacy child", status: "completed", createdAt: 1, childConversationId: "child", foreground: true }] };
      if (recovering) { reads++; if (reads === 1) await gate.promise; }
      return adapter.history(requested, { cursor, limit: 50 });
    };
    api.stream = (requested, cursor, handlers) => {
      if (requested !== id) return { close() {} };
      streams++;
      const controller = new AbortController(); controllers.add(controller);
      pumps.push((async () => {
        const { events } = await adapter.subscribe(id, { cursor, signal: controller.signal });
        attached++;
        for await (const event of events) {
          if (controller.signal.aborted) break;
          if (event.type === "resync") { recovering = true; controller.abort(); handlers.resync(event); break; }
          handlers.event(event, encodeReplayCursor({ generation: event.generation, sequence: event.sequence }));
        }
      })());
      return { close() { controller.abort(); } };
    };
    try {
      const { initChat } = await import(`./ui.ts?evicted-replay=${surface}-${Date.now()}`);
      initChat(api);
      if (surface === "child") {
        await waitUntil(() => document.querySelector('[data-inspect-task="child"]') !== null);
        document.querySelector<HTMLButtonElement>('[data-inspect-task="child"]')!.click();
      }
      await waitUntil(() => attached === 1);
      document.querySelector<HTMLButtonElement>(surface === "main" ? "#chat-load-older" : "#chat-drilldown-older")!.click();
      await waitUntil(() => document.querySelector(`${itemsSelector} [data-chat-item-id="answer:5"]`) !== null);
      type(document.querySelector<HTMLTextAreaElement>("#chat-input")!, "Eviction-safe draft");
      const original = projectionStore.open(id);
      for (let n = 1; n <= 10; n++) {
        answers[59] = { ...answers[59]!, markdown: `Live revision ${n}` };
        original.upsert(answers[59]!);
      }
      await waitUntil(() => document.querySelector(`${itemsSelector} [data-chat-item-id="answer:59"]`)?.textContent?.includes("Live revision 10") === true);
      const before = decodeReplayCursor(original.replay.latestCursor())!;
      expect(before.sequence).toBe(10);
      original.recover(Array.from({ length: 318 }, (_, n) => ({ kind: "upsert" as const, item: { id: `worker:${n}`, type: "background_task" as const, createdAt: 100 + n, taskId: `worker:${n}`, description: `Worker ${n}`, status: "completed" as const, summary: "x".repeat(4096) } })));
      await waitUntil(() => reads === 1);
      expect(original.replay.subscriberCount()).toBe(0);
      projectionStore.open("other");
      const replacement = projectionStore.open(id);
      expect(replacement).not.toBe(original);
      const reset = decodeReplayCursor(replacement.replay.latestCursor())!;
      gate.resolve();
      await waitUntil(() => streams === 2 && attached === 2, () => `evicted replay recovery: old=${before.sequence}, replacement=${reset.sequence}, head reads=${reads}`);
      await flush();
      expect(reset.generation).toBe(before.generation);
      expect(reset.sequence).toBeGreaterThan(before.sequence);
      expect(document.querySelectorAll(`${itemsSelector} [data-chat-item-id^="answer:"]`)).toHaveLength(60);
      expect(document.querySelector<HTMLTextAreaElement>("#chat-input")!.value).toBe("Eviction-safe draft");
    } finally {
      gate.resolve();
      if (surface === "child") document.querySelector<HTMLButtonElement>("#chat-drilldown-back")?.click();
      else { const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!; select.value = "two"; select.dispatchEvent(new window.Event("change")); }
      for (const controller of controllers) controller.abort();
      await Promise.all(pumps);
      await flush(); window.dispatchEvent(new Event("pagehide")); await adapter.dispose();
    }
  });

  for (const outcome of ["recover", "close", "switch", "head-409", "permanent-401", "permanent-404", "permanent-500"] as const) test(`child bulk resync handles an actual HTTP history cursor refusal: ${outcome}`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const { ChatAdapter } = await import("./adapter");
    const { ChatApiClient } = await import("./client");
    const { HistoryChangedError } = await import("./history-position");
    // This fake rewrites its history (a version change), which is what
    // makes an older-page cursor refuse with 409.
    const historyPageEnd = (cursor: string | undefined, current: string, length: number) => {
      if (cursor === undefined) return length;
      const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { version: string; end: number };
      if (value.version !== current) throw new HistoryChangedError();
      return value.end;
    };
    const historyPageCursor = (end: number, current: string) => end > 0 ? Buffer.from(JSON.stringify({ version: current, end })).toString("base64url") : undefined;
    const { buildRoutes } = await import("../server/routes");
    let recovering = false, invalidated = false, version = "v1", heads = 0, streams = 0;
    let handlers: Parameters<ChatApiClient["stream"]>[2];
    const statuses: number[] = [];
    const answers = Array.from({ length: 60 }, (_, i) => ({ id: `answer:${i}`, type: "assistant_message" as const, createdAt: i + 1, completedAt: i + 2, markdown: `HTTP child answer ${i}` }));
    const provider = {
      describe: () => ({ id: "test", name: "Test", capabilities: [] }),
      getSession: async (id: string) => ({ id, title: id, directory: process.cwd(), createdAt: 1, updatedAt: 1 }),
      getConversationConfiguration: async () => ({}),
      listMessages: async (_id: string, options: { cursor?: string }) => {
        if (recovering && options.cursor && !invalidated) {
          invalidated = true; version = "v2";
          answers[59] = { ...answers[59]!, markdown: "Fresh after history invalidation" };
        }
        const end = historyPageEnd(options.cursor, version, answers.length), start = Math.max(0, end - (recovering ? 20 : 50));
        return { items: answers.slice(start, end), nextCursor: historyPageCursor(start, version) };
      },
    } as unknown as import("./provider").ChatProvider;
    const adapter = new ChatAdapter({ provider, workspacePath: process.cwd() });
    const asset = "src/assets/uatu-logo.svg";
    const routes = buildRoutes({ mode: "prod", assets: { mermaid: asset, logo: asset, icon192: asset, icon512: asset, manifest: asset,
      fonts: { hackMono: asset, hackLicense: asset, nerdFontsLicense: asset, notices: asset } }, getSession: () => { throw new Error("Unexpected document read"); },
      chatService: { history: async (id: string, options: { cursor?: string; limit?: number }) => {
        const page = await adapter.history(id, options);
        return { ...page, conversation: { ...page.conversation, agent: { id: "test", name: "Test", login: TEST_LOGIN } } };
      } } as never, getWorkspaceCredential: () => "fixture-only", debug: false, getMetricsSnapshot: () => ({}) });
    const route = routes["/api/chat/conversations/:conversationId"] as unknown as { GET(request: never): Response | Promise<Response> };
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, routes: { ...routes, "/api/chat/conversations/:conversationId": { GET: async request => {
      const cursor = new URL(request.url).searchParams.get("cursor");
      if (recovering && !cursor) heads++;
      if (recovering && (outcome === "head-409" && !cursor || outcome.startsWith("permanent") && cursor)) {
        return Response.json({ error: "History read refused" }, { status: outcome === "head-409" ? 409 : Number(outcome.slice(-3)) });
      }
      return route.GET(request as never);
    } } } });
    const transport = new ChatApiClient(async (input, init) => {
      const url = new URL(String(input), server.url); url.searchParams.set("t", "fixture-only");
      const response = await fetch(url, init);
      if (recovering) statuses.push(response.status);
      return response;
    });
    const api = questionApi(document, { capabilities: ["subagents", "background-tasks"] });
    api.snapshot = (id, cursor, signal) => id === "child" ? transport.snapshot(id, cursor, signal) : Promise.resolve(id === "other"
      ? { ...snapshot(id), items: [{ id: "other:answer", type: "assistant_message", createdAt: 1, markdown: "Other child" }] }
      : { ...snapshot(id), items: ["child", "other"].map(childId => ({ id: `task:${childId}`, type: "background_task", taskId: childId, taskType: "local_agent", description: childId, status: "completed", createdAt: 1, childConversationId: childId, foreground: true })) });
    api.stream = (id, _cursor, next) => { if (id === "child") { handlers = next; streams++; } return { close() {} }; };
    try {
      const { initChat } = await import(`./ui.ts?http-cursor-refusal=${outcome}-${Date.now()}`);
      initChat(api);
      await waitUntil(() => document.querySelector('[data-inspect-task="child"]') !== null);
      document.querySelector<HTMLButtonElement>('[data-inspect-task="child"]')!.click();
      await waitUntil(() => streams === 1, () => document.querySelector("#chat-drilldown > .chat-read-error")?.textContent ?? "first HTTP snapshot");
      document.querySelector<HTMLButtonElement>("#chat-drilldown-older")!.click();
      await waitUntil(() => document.querySelector('#chat-drilldown-items [data-chat-item-id="answer:5"]') !== null);
      type(document.querySelector<HTMLTextAreaElement>("#chat-input")!, "HTTP recovery draft");
      recovering = true;
      handlers!.resync();
      await waitUntil(() => statuses.some(status => status !== 200));
      if (outcome === "close") document.querySelector<HTMLButtonElement>("#chat-drilldown-back")!.click();
      if (outcome === "switch") document.querySelector<HTMLButtonElement>('[data-inspect-task="other"]')!.click();
      if (outcome === "recover") {
        await waitUntil(() => streams === 2, () => `automatic child reattachment after HTTP ${statuses.join(",")}`);
        await flush();
        expect(heads).toBe(2);
        expect(statuses.filter(status => status === 409)).toHaveLength(1);
        expect(document.querySelectorAll('#chat-drilldown-items [data-chat-item-id^="answer:"]')).toHaveLength(60);
        expect(document.querySelector('#chat-drilldown-items [data-chat-item-id="answer:59"]')?.textContent).toContain("Fresh after history invalidation");
        expect(document.querySelector<HTMLButtonElement>("#chat-drilldown-older")!.hidden).toBe(true);
      } else {
        await Bun.sleep(150); await flush();
        expect(heads).toBe(1);
        expect(streams).toBe(1);
        if (outcome === "close") expect(document.querySelector<HTMLElement>("#chat-drilldown")!.hidden).toBe(true);
        else if (outcome === "switch") expect(document.querySelector('#chat-drilldown-items [data-chat-item-id="other:answer"]')).not.toBeNull();
        else {
          expect(document.querySelector<HTMLElement>("#chat-drilldown > .chat-read-error")!.hidden).toBe(false);
          expect(document.querySelector("#chat-drilldown > .chat-read-error")!.textContent).toContain("History read refused");
        }
      }
      expect(document.querySelector<HTMLTextAreaElement>("#chat-input")!.value).toBe("HTTP recovery draft");
    } finally { document.querySelector<HTMLButtonElement>("#chat-drilldown-back")?.click(); window.dispatchEvent(new Event("pagehide")); server.stop(true); await adapter.dispose(); }
  });

  for (const range of ["complete", "partial", "rewrite"] as const) test(`child bulk resync retains the loaded range, authoritative removals, draft and anchor: ${range}`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const total = range === "partial" ? 100 : 60;
    const readingId = range === "partial" ? "answer:45" : "answer:5";
    const removedId = range === "partial" ? "answer:46" : range === "rewrite" ? "answer:59" : "answer:6";
    const answers = Array.from({ length: total }, (_, i) => ({ id: `answer:${i}`, type: "assistant_message" as const, createdAt: i + 1, completedAt: i + 2, markdown: `Child answer ${i}` }));
    const api = taskApi(document, { items: () => [] });
    const reads: Array<string | undefined> = [];
    let fresh = false, childStreams = 0;
    let handlers: Parameters<ChatApiClient["stream"]>[2];
    api.snapshot = async (id, cursor) => {
      if (id === "one") return { ...snapshot(id), items: [{ id: "task:child", type: "background_task", taskId: "child", taskType: "local_agent", description: "Child review", status: "completed", createdAt: 1, childConversationId: "child", foreground: true }] };
      reads.push(cursor);
      const end = Number(cursor ?? total), start = Math.max(0, end - (fresh ? 20 : cursor ? 10 : 50));
      const items = answers.slice(start, end).filter(item => !fresh || (range === "rewrite" ? item.createdAt <= 10 : item.id !== removedId)).map(item => fresh ? { ...item, markdown: `${item.markdown} refreshed` } : item);
      return { ...snapshot(id), items, olderCursor: start ? String(start) : undefined, historyStart: items[0] && { id: items[0].id, createdAt: items[0].createdAt },
        ...(fresh && range === "rewrite" ? { reversibleHistory: { staged: true, canUndo: true, canRedo: true, revertedMessages: [] } } : {}) };
    };
    api.stream = (id, _cursor, next) => { if (id === "child") { handlers = next; childStreams++; } return { close() {} }; };
    const { TimelineAnchorController } = await import("./anchor");
    const restore = TimelineAnchorController.prototype.restore;
    let controller: InstanceType<typeof TimelineAnchorController> | undefined;
    const restored: unknown[] = [];
    TimelineAnchorController.prototype.restore = function (value) { controller = this; restored.push(value); return restore.call(this, value); };
    try {
      const { initChat } = await import(`./ui.ts?child-loaded-range=${range}-${Date.now()}`);
      initChat(api);
      await waitUntil(() => document.querySelector('[data-inspect-task="child"]') !== null);
      document.querySelector<HTMLButtonElement>('[data-inspect-task="child"]')!.click();
      await waitUntil(() => childStreams === 1);
      document.querySelector<HTMLButtonElement>("#chat-drilldown-older")!.click();
      await waitUntil(() => document.querySelector(`#chat-drilldown-items [data-chat-item-id="${readingId}"]`) !== null);
      type(document.querySelector<HTMLTextAreaElement>("#chat-input")!, "Parent draft stays private");
      const reading = { itemId: readingId, offset: -12 };
      controller!.restore(reading);
      fresh = true;
      handlers!.resync();
      await waitUntil(() => childStreams === 2);
      await flush();
      expect(document.querySelector(`#chat-drilldown-items [data-chat-item-id="${readingId}"]`)?.textContent).toContain("refreshed");
      expect(document.querySelector(`#chat-drilldown-items [data-chat-item-id="${removedId}"]`)).toBeNull();
      expect(document.querySelectorAll('#chat-drilldown-items [data-chat-item-id^="answer:"]')).toHaveLength(range === "rewrite" ? 10 : 59);
      expect(restored.at(-1)).toEqual(reading);
      expect(document.querySelector<HTMLTextAreaElement>("#chat-input")!.value).toBe("Parent draft stays private");
      expect(document.querySelector<HTMLSelectElement>("#chat-conversation-select")!.value).toBe("one");
      expect(document.querySelector<HTMLButtonElement>("#chat-drilldown-older")!.hidden).toBe(range !== "partial");
      expect(reads).toEqual(range !== "partial" ? [undefined, "10", undefined, "40", "20"] : [undefined, "50", undefined, "80", "60"]);
    } finally { TimelineAnchorController.prototype.restore = restore; window.dispatchEvent(new Event("pagehide")); }
  });

  for (const overlap of ["close", "child-switch", "parent-switch", "newer-refresh", "parent-refresh", "parent-undo", "page-generation"] as const) test(`child bulk resync fences its held range read: ${overlap}`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const answers = Array.from({ length: 100 }, (_, i) => ({ id: `answer:${i}`, type: "assistant_message" as const, createdAt: i + 1, completedAt: i + 2, markdown: `Child answer ${i}` }));
    const held = deferred<ConversationSnapshot>(), undo = deferred<ReversibleHistoryResult>();
    let fresh = false, heldOnce = false, childStreams = 0, parentStreams = 0, recoveryHeads = 0, undos = 0;
    let heldPage: ConversationSnapshot | undefined;
    let parentHandlers: Parameters<ChatApiClient["stream"]>[2], childHandlers: Parameters<ChatApiClient["stream"]>[2];
    const api = questionApi(document, { conversations: ["one", "two"], capabilities: ["subagents", "background-tasks", "reversible-history"] });
    api.commands = async () => [{ name: "undo", description: "Undo", argumentHint: "", kind: "local-operation" }];
    api.undo = async () => { undos++; return undo.promise; };
    api.snapshot = async (id, cursor) => {
      if (id === "one" || id === "two") return { ...snapshot(id), items: ["child", "other"].map(childId => ({ id: `task:${childId}`, type: "background_task", taskId: childId, taskType: "local_agent", description: childId, status: "completed", createdAt: 1, childConversationId: childId, foreground: true })) };
      if (id === "other") return { ...snapshot(id), items: [{ id: "other:answer", type: "assistant_message", createdAt: 1, markdown: "Other child answer" }] };
      if (fresh && !cursor) recoveryHeads++;
      const end = Number(cursor ?? 100), start = Math.max(0, end - (fresh ? 20 : cursor ? 10 : 50));
      const items = answers.slice(start, end).filter(item => !fresh || item.id !== "answer:46");
      const page = { ...snapshot(id), items, olderCursor: start ? String(start) : undefined, historyStart: items[0] && { id: items[0].id, createdAt: items[0].createdAt } };
      if (fresh && cursor && !heldOnce) { heldOnce = true; heldPage = page; return held.promise; }
      return page;
    };
    api.stream = (id, _cursor, handlers) => {
      if (id === "child") { childHandlers = handlers; childStreams++; }
      if (id === "one") { parentHandlers = handlers; parentStreams++; }
      return { close() {} };
    };
    const openChild = (id: string) => document.querySelector<HTMLButtonElement>(`[data-inspect-task="${id}"]`)!.click();
    try {
      const { initChat } = await import(`./ui.ts?child-range-owner=${overlap}-${Date.now()}`);
      initChat(api);
      await waitUntil(() => parentStreams === 1);
      await flush();
      openChild("child");
      await waitUntil(() => childStreams === 1);
      document.querySelector<HTMLButtonElement>("#chat-drilldown-older")!.click();
      await waitUntil(() => document.querySelector('#chat-drilldown-items [data-chat-item-id="answer:45"]') !== null);
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      type(input, "Preserved parent draft");
      fresh = true;
      childHandlers!.resync();
      await waitUntil(() => heldPage !== undefined);
      expect(document.querySelector<HTMLButtonElement>("#chat-drilldown-older")!.hidden).toBe(false);
      expect(document.querySelector<HTMLButtonElement>("#chat-drilldown-older")!.disabled).toBe(true);
      if (overlap === "close") document.querySelector<HTMLButtonElement>("#chat-drilldown-back")!.click();
      if (overlap === "child-switch") { openChild("other"); await waitUntil(() => document.querySelector('#chat-drilldown-items [data-chat-item-id="other:answer"]') !== null); }
      if (overlap === "parent-switch") {
        const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
        select.value = "two"; select.dispatchEvent(new window.Event("change"));
        await flush(); type(input, "Second parent draft");
      }
      if (overlap === "newer-refresh") { openChild("child"); await waitUntil(() => childStreams === 2); }
      if (overlap === "parent-refresh") { parentHandlers!.resync(); await waitUntil(() => parentStreams === 2); }
      if (overlap === "parent-undo") {
        submit(document.querySelector<HTMLFormElement>("#chat-composer")!, input, "/undo");
        await waitUntil(() => undos === 1);
      }
      held.resolve({ ...heldPage!, ...(overlap === "page-generation" ? { generation: "obsolete" } : {}) });
      if (overlap === "parent-undo") {
        await flush();
        expect(childStreams).toBe(1);
        undo.resolve({ outcome: "changed", state: { staged: true, canUndo: true, canRedo: true, revertedMessages: [] }, restoredDraft: { text: "Undo draft" } });
      }
      if (["close", "child-switch", "parent-switch", "newer-refresh"].includes(overlap)) await Bun.sleep(150);
      else await waitUntil(() => childStreams === 2);
      await flush();
      if (overlap === "close" || overlap === "parent-switch") {
        expect(document.querySelector<HTMLElement>("#chat-drilldown")!.hidden).toBe(true);
        expect(childStreams).toBe(1);
      } else if (overlap === "child-switch") {
        expect(document.querySelector('#chat-drilldown-items [data-chat-item-id="other:answer"]')).not.toBeNull();
        expect(document.querySelector('#chat-drilldown-items [data-chat-item-id="answer:45"]')).toBeNull();
        expect(childStreams).toBe(1);
      } else {
        expect(childStreams).toBe(2);
        expect(recoveryHeads).toBe(2);
        expect(document.querySelector('#chat-drilldown-items [data-chat-item-id="answer:45"]')).not.toBeNull();
        expect(document.querySelector('#chat-drilldown-items [data-chat-item-id="answer:46"]')).toBeNull();
        expect(document.querySelectorAll('#chat-drilldown-items [data-chat-item-id^="answer:"]')).toHaveLength(59);
        expect(document.querySelector<HTMLButtonElement>("#chat-drilldown-older")!.disabled).toBe(false);
      }
      expect(input.value).toBe(overlap === "parent-switch" ? "Second parent draft" : overlap === "parent-undo" ? "Undo draft" : "Preserved parent draft");
    } finally { window.dispatchEvent(new Event("pagehide")); }
  });

  for (const surface of ["main", "child"] as const) test(`range installation rechecks ownership after the shared reader's final await: ${surface}`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const target = surface === "main" ? "one" : "child";
    const two = deferred<ConversationSnapshot>(), undo = deferred<ReversibleHistoryResult>();
    let fresh = false, scheduled = false, undos = 0;
    const streams: string[] = [];
    let handlers: Parameters<ChatApiClient["stream"]>[2];
    const api = questionApi(document, { conversations: ["one", "two"], capabilities: ["background-tasks", "subagents", "reversible-history"] });
    api.commands = async () => [{ name: "undo", description: "Undo", argumentHint: "", kind: "local-operation" }];
    api.undo = async () => { undos++; return undo.promise; };
    api.snapshot = async id => {
      if (id === "two") return two.promise;
      if (surface === "child" && id === "one") return { ...snapshot(id), items: [{ id: "task:child", type: "background_task", taskId: "child", taskType: "local_agent", description: "Child", status: "completed", createdAt: 1, childConversationId: "child", foreground: true }] };
      const page = { ...snapshot(id), items: [{ id: "answer:one", type: "assistant_message" as const, createdAt: 1, markdown: "Retained answer" }] };
      Object.defineProperty(page, "cursor", { get: () => {
        if (fresh && !scheduled) {
          scheduled = true;
          // Queue an ownership change after the helper's synchronous final
          // validation but before its awaiting caller can install the result.
          queueMicrotask(() => {
            if (surface === "main") {
              const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
              select.value = "two"; select.dispatchEvent(new window.Event("change"));
            } else submit(document.querySelector<HTMLFormElement>("#chat-composer")!, document.querySelector<HTMLTextAreaElement>("#chat-input")!, "/undo");
          });
        }
        return btoa(JSON.stringify({ v: 1, g: "g", s: fresh ? 1 : 0 }));
      } });
      return page;
    };
    api.stream = (id, _cursor, next) => { streams.push(id); if (id === target) handlers = next; return { close() {} }; };
    try {
      const { initChat } = await import(`./ui.ts?range-install-owner=${surface}-${Date.now()}`);
      initChat(api);
      await waitUntil(() => streams.includes("one"));
      if (surface === "child") {
        await flush(); document.querySelector<HTMLButtonElement>('[data-inspect-task="child"]')!.click();
        await waitUntil(() => streams.includes("child"));
      }
      fresh = true;
      handlers!.resync();
      await waitUntil(() => scheduled && (surface === "main" ? document.querySelector<HTMLSelectElement>("#chat-conversation-select")!.value === "two" : undos === 1));
      await flush();
      expect(streams.filter(id => id === target)).toHaveLength(1);
      if (surface === "main") {
        two.resolve(snapshot("two"));
        await waitUntil(() => streams.at(-1) === "two");
        expect(document.querySelector('#chat-items [data-chat-item-id="answer:one"]')).toBeNull();
      } else {
        undo.resolve({ outcome: "changed", state: { staged: true, canUndo: true, canRedo: true, revertedMessages: [] }, restoredDraft: { text: "Undo draft" } });
        await waitUntil(() => streams.filter(id => id === "child").length === 2);
        expect(document.querySelector<HTMLTextAreaElement>("#chat-input")!.value).toBe("Undo draft");
      }
    } finally { window.dispatchEvent(new Event("pagehide")); }
  });

  for (const surface of ["main", "child"] as const) for (const change of ["unchanged", "during-read"] as const) test(`${surface} bulk resync recovers a cold native adapter's loaded pages in one traversal, installed at its first read and replayed from there: ${change}`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const { ChatAdapter } = await import("./adapter");
    const { LruProjectionStore } = await import("./adapter/conversation-projection");
    const { decodeReplayCursor, encodeReplayCursor } = await import("./replay");
    let replaying: { cancel(): void } | undefined;
    const id = surface === "main" ? "one" : "child";
    const itemsSelector = surface === "main" ? "#chat-items" : "#chat-drilldown-items";
    const answers = Array.from({ length: 200 }, (_, i) => ({ id: `answer:${i}`, type: "assistant_message" as const, createdAt: i + 1, completedAt: i + 2, markdown: `Cold answer ${i}` }));
    let deliver: ((event: import("./provider").NormalizedProviderEvent | undefined) => void) | undefined;
    let providerReads = 0;
    const provider = {
      describe: () => ({ id: "test", name: "Test", capabilities: [] }),
      getSession: async (id: string) => ({ id, title: id, directory: process.cwd(), createdAt: 1, updatedAt: 1 }),
      getConversationConfiguration: async () => ({}),
      listMessages: async (_id: string, options: { cursor?: string }) => {
        if (active === cold) {
          providerReads++;
          // A native update lands while the range is being read.
          const changes: number[] = { "unchanged": [], "during-read": [2] }[change];
          if (changes.includes(providerReads)) {
            answers[199] = { ...answers[199]!, markdown: `New native answer during range recovery ${providerReads}` };
            deliver!({ conversationId: id, updates: [{ kind: "upsert", item: answers[199] }], outcome: "handled", eventType: "test.native" });
            await waitUntil(() => (coldProjections.open(id).get("answer:199") as { markdown?: string })?.markdown === answers[199]!.markdown);
          }
        }
        const end = Number(options.cursor ?? answers.length), start = Math.max(0, end - 50);
        return { items: answers.slice(start, end), nextCursor: start ? String(start) : undefined };
      },
      waitForEventStream: async () => {},
      events: async function* (signal: AbortSignal) {
        while (!signal.aborted) {
          const event = await new Promise<import("./provider").NormalizedProviderEvent | undefined>(resolve => {
            deliver = resolve;
            signal.addEventListener("abort", () => resolve(undefined), { once: true });
          });
          if (event) yield event;
        }
      },
    } as unknown as import("./provider").ChatProvider;
    const warm = new ChatAdapter({ provider, workspacePath: process.cwd(), coalesceWindowMs: 0 });
    const coldProjections = new LruProjectionStore();
    const cold = new ChatAdapter({ projectionStore: coldProjections, provider, workspacePath: process.cwd(), coalesceWindowMs: 0 });
    let active = warm;
    const recoveryReads: ConversationSnapshot[] = [];
    let streams = 0, installedCursor = "";
    let handlers: Parameters<ChatApiClient["stream"]>[2];
    const api = surface === "main" ? questionApi(document) : taskApi(document, { items: () => [] });
    api.snapshot = async (id, cursor) => {
      if (surface === "child" && id === "one") return { ...snapshot(id), items: [{ id: "task:child", type: "background_task", taskId: "child", taskType: "local_agent", description: "Cold child", status: "completed", createdAt: 1, childConversationId: "child", foreground: true }] };
      const page = await active.history(id, { cursor, limit: 50 });
      if (active === cold) recoveryReads.push(page);
      return page;
    };
    api.stream = (streamId, cursor, next) => {
      if (streamId !== id) return { close() {} };
      handlers = next; streams++; installedCursor = cursor;
      if (active === cold) {
        // As the server does: replay what the cold adapter published after
        // the installed cursor, then follow live.
        const { subscription } = coldProjections.open(id).replay.handoff(() => undefined, cursor);
        replaying = subscription;
        void (async () => { for await (const event of subscription) next.event(event, encodeReplayCursor({ generation: event.generation, sequence: event.sequence })); })();
      }
      return { close() {} };
    };
    try {
      const { initChat } = await import(`./ui.ts?cold-native-pages=${surface}-${change}-${Date.now()}`);
      initChat(api);
      if (surface === "child") {
        await waitUntil(() => document.querySelector('[data-inspect-task="child"]') !== null);
        document.querySelector<HTMLButtonElement>('[data-inspect-task="child"]')!.click();
      }
      await waitUntil(() => streams === 1);
      for (const oldest of [100, 50, 0]) {
        document.querySelector<HTMLButtonElement>(surface === "main" ? "#chat-load-older" : "#chat-drilldown-older")!.click();
        await waitUntil(() => document.querySelector(`${itemsSelector} [data-chat-item-id="answer:${oldest}"]`) !== null);
      }
      type(document.querySelector<HTMLTextAreaElement>("#chat-input")!, "Cold recovery draft");
      await warm.dispose();
      active = cold;
      handlers!.resync();
      await waitUntil(() => streams === 2);
      await flush();
      // One traversal. The cold adapter publishes each page it reads, so the
      // reads answer at advancing positions; the range installs at the first
      // one, and the subscription's replay brings it to the last.
      expect(recoveryReads).toHaveLength(4);
      if (change === "unchanged") expect(recoveryReads.map(page => decodeReplayCursor(page.cursor)!.sequence)).toEqual([50, 100, 150, 200]);
      expect(installedCursor).toBe(recoveryReads[0]!.cursor);
      await waitUntil(() => document.querySelectorAll(`${itemsSelector} [data-chat-item-id^="answer:"]`).length === 200);
      await flush();
      expect(document.querySelector(`${itemsSelector} [data-chat-item-id="answer:5"]`)?.textContent).toContain("Cold answer 5");
      expect(document.querySelector<HTMLTextAreaElement>("#chat-input")!.value).toBe("Cold recovery draft");
      if (change !== "unchanged") expect(document.querySelector(`${itemsSelector} [data-chat-item-id="answer:199"]`)?.textContent).toContain("New native answer during range recovery");
    } finally { replaying?.cancel(); window.dispatchEvent(new Event("pagehide")); await warm.dispose(); await cold.dispose(); }
  });

  test("bulk resync does not subscribe from a head cursor evicted by large cold-adapter older pages", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const { ChatAdapter } = await import("./adapter");
    const { LruProjectionStore } = await import("./adapter/conversation-projection");
    const { decodeReplayCursor, encodeReplayCursor } = await import("./replay");
    // Large answers so warming 4 pages (200 items) exceeds the 256 KiB replay ring,
    // evicting the first page's cursor before the traversal finishes.
    const body = "Large cold answer payload. ".repeat(120);
    const items = Array.from({ length: 200 }, (_, i) => ({
      id: `answer:${i}`, type: "assistant_message" as const, createdAt: i + 1, completedAt: i + 2, markdown: `Cold answer ${i} ${body}`,
    }));
    const provider = {
      describe: () => ({ id: "test", name: "Test", capabilities: [] }),
      getSession: async (id: string) => ({ id, title: id, directory: process.cwd(), createdAt: 1, updatedAt: 1 }),
      getConversationConfiguration: async () => ({}),
      listMessages: async (_id: string, { cursor, limit }: { cursor?: string; limit: number }) => {
        const end = cursor ? Number(cursor) : items.length;
        const start = Math.max(0, end - limit);
        return { items: items.slice(start, end), accounting: [], facts: { launchers: [], pricedCarriers: [], item: () => undefined }, ...(start > 0 ? { nextCursor: String(start) } : {}) };
      },
      waitForEventStream: async () => {},
      events: async function* (signal: AbortSignal) {
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      },
    } as unknown as import("./provider").ChatProvider;
    const warm = new ChatAdapter({ provider, workspacePath: process.cwd(), coalesceWindowMs: 0 });
    const coldProjections = new LruProjectionStore();
    const cold = new ChatAdapter({ projectionStore: coldProjections, provider, workspacePath: process.cwd(), coalesceWindowMs: 0 });
    let active = warm;
    let handlers: Parameters<ChatApiClient["stream"]>[2];
    let streams = 0;
    const coldSubscribedCursors: string[] = [];
    let retentionGaps = 0;
    let replaying: { cancel(): void } | undefined;
    const api = questionApi(document);
    api.snapshot = async (id, cursor) => active.history(id, { cursor, limit: 50 });
    api.stream = (streamId, cursor, next) => {
      if (streamId !== "one") return { close() {} };
      handlers = next; streams++;
      if (active === cold) {
        coldSubscribedCursors.push(cursor);
        const { subscription } = coldProjections.open("one").replay.handoff(() => undefined, cursor);
        replaying = subscription;
        void (async () => {
          for await (const event of subscription) {
            if (event.type === "resync") { retentionGaps++; next.resync(); return; }
            next.event(event, encodeReplayCursor({ generation: event.generation, sequence: event.sequence }));
          }
        })();
      }
      return { close() {} };
    };
    try {
      const { initChat } = await import(`./ui.ts?cold-evicted-head=${Date.now()}`);
      initChat(api);
      await waitUntil(() => streams === 1);
      for (const oldest of [100, 50, 0]) {
        document.querySelector<HTMLButtonElement>("#chat-load-older")!.click();
        await waitUntil(() => document.querySelector(`#chat-items [data-chat-item-id="answer:${oldest}"]`) !== null);
      }
      await warm.dispose();
      active = cold;
      handlers!.resync();
      await waitUntil(() => streams === 2);
      await flush();
      // The first traversal warmed the cold adapter and detected headSequence < replayFloor,
      // so it retried once on the now-warm adapter and subscribed with zero retention-gap resyncs.
      expect(retentionGaps).toBe(0);
      expect(coldSubscribedCursors).toHaveLength(1);
      expect(decodeReplayCursor(coldSubscribedCursors[0]!)!.sequence).toBeGreaterThanOrEqual(coldProjections.open("one").replay.replayFloor());
      expect(document.querySelectorAll('#chat-items [data-chat-item-id^="answer:"]')).toHaveLength(200);
    } finally { replaying?.cancel(); window.dispatchEvent(new Event("pagehide")); await warm.dispose(); await cold.dispose(); }
  });

  // A legacy provider can publish enough during the head read itself to
  // evict that read's own cursor. Whether nothing is ahead of the head or
  // the page's events catch the range up, the resulting cursor must still
  // reach the floor; otherwise the range is read once more.
  for (const ahead of ["nothing", "caught-up"] as const) test(`range recovery re-reads a head whose cursor its own read let expire: ${ahead} ahead`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const { decodeReplayCursor } = await import("./replay");
    const cursorAt = (sequence: number) => btoa(JSON.stringify({ v: 1, g: "g", s: sequence }));
    const answer = { id: "answer:one", type: "assistant_message" as const, createdAt: 1, completedAt: 1, markdown: "First answer" };
    const live = { id: "answer:live", type: "assistant_message" as const, createdAt: 2, completedAt: 2, markdown: "Live answer" };
    const floor = ahead === "nothing" ? 1 : 2;
    const expiredHead = deferred<ConversationSnapshot>();
    let recovering = false, recoveryReads = 0;
    const subscribed: string[] = [];
    let handlers: Parameters<ChatApiClient["stream"]>[2];
    const api = questionApi(document);
    api.snapshot = async () => {
      if (!recovering) return { ...snapshot("one"), cursor: cursorAt(0), items: [answer] };
      return ++recoveryReads === 1 ? expiredHead.promise
        : { ...snapshot("one"), cursor: cursorAt(floor), replayFloor: floor, items: [answer, live] };
    };
    api.stream = (_id, cursor, next) => { handlers = next; subscribed.push(cursor); return { close() {} }; };
    try {
      const { initChat } = await import(`./ui.ts?expired-head-cursor=${ahead}-${Date.now()}`);
      initChat(api);
      await waitUntil(() => subscribed.length === 1);
      recovering = true;
      handlers!.resync();
      await waitUntil(() => recoveryReads === 1);
      // The page's stream delivers event 1 while the head read is pending.
      if (ahead === "caught-up") handlers!.event({ type: "item.upsert", generation: "g", sequence: 1, conversationId: "one", item: live }, cursorAt(1));
      // The head read answers at the cursor taken before it read, which its
      // own publishing has already pushed below the floor.
      expiredHead.resolve({ ...snapshot("one"), cursor: cursorAt(0), replayFloor: floor, items: [answer] });
      await waitUntil(() => subscribed.length === 2, () => `subscribed ${JSON.stringify(subscribed.map(cursor => decodeReplayCursor(cursor)))}`);
      await flush();
      expect(recoveryReads).toBe(2);
      expect(decodeReplayCursor(subscribed[1]!)!.sequence).toBe(floor);
      expect(document.querySelector('[data-chat-item-id="answer:live"]')?.textContent).toContain("Live answer");
    } finally { window.dispatchEvent(new Event("pagehide")); }
  });

  test("an uncertain steer status check accepts a snapshot covering live events delivered during its read", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const pending = deferred<ConversationSnapshot>();
    const cursorAt = (sequence: number) => btoa(JSON.stringify({ v: 1, g: "g", s: sequence }));
    let reads = 0, streams = 0;
    let handlers: Parameters<ChatApiClient["stream"]>[2];
    const api = questionApi(document, { capabilities: ["steering"] });
    api.snapshot = async id => ++reads === 1 ? { ...snapshot(id), cursor: cursorAt(0), conversation: { ...conversation(id), status: "running" } } : pending.promise;
    api.stream = (_id, _cursor, next) => { handlers = next; streams++; return { close() {} }; };
    api.prompt = async () => ({ messageId: "steer", pending: true, delivery: "steer", configuration: {}, automaticBackground: "unknown" });
    try {
      const { initChat } = await import(`./ui.ts?covered-live-status-check=${Date.now()}`);
      initChat(api);
      await waitUntil(() => streams === 1);
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      submit(document.querySelector<HTMLFormElement>("#chat-composer")!, input, "Steer with uncertain outcome");
      await waitUntil(() => reads === 2);
      type(input, "Keep the editable draft");
      const queued: QueuedMessage[] = [{ id: "steer", text: "Steer with uncertain outcome", queuedAt: 1, delivery: "steer" }];
      const answer = { id: "answer:latest", type: "assistant_message" as const, createdAt: 2, markdown: "Latest answer" };
      handlers!.event({ type: "conversation.queue", generation: "g", sequence: 1, conversationId: "one", queued, change: { kind: "steered", messageId: "steer" } }, cursorAt(1));
      handlers!.event({ type: "item.upsert", generation: "g", sequence: 2, conversationId: "one", item: answer }, cursorAt(2));
      pending.resolve({ ...snapshot("one"), cursor: cursorAt(2), conversation: { ...conversation("one"), status: "running" }, items: [answer], queued });
      const warning = document.querySelector("#chat-action-feedback")!;
      await waitUntil(() => warning.textContent!.includes("Status checked; automatic backgrounding still unconfirmed"));
      await flush();
      expect(reads).toBe(2);
      expect(streams).toBe(2);
      expect(warning.textContent).not.toContain("Status check unavailable");
      expect(document.querySelector('[data-chat-item-id="answer:latest"]')?.textContent).toContain("Latest answer");
      expect(document.querySelector('[data-chat-queued-id="steer"]')).not.toBeNull();
      expect(input.value).toBe("Keep the editable draft");
    } finally { window.dispatchEvent(new Event("pagehide")); }
  });

  test("an uncertain steer status check catches up when live events arrive during its snapshot", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const stale = deferred<ConversationSnapshot>();
    const cursorAt = (sequence: number) => btoa(JSON.stringify({ v: 1, g: "g", s: sequence }));
    const running = (id: string) => ({ ...snapshot(id), conversation: { ...conversation(id), status: "running" as const } });
    const queued: QueuedMessage[] = [{ id: "steer", text: "Steer with uncertain outcome", queuedAt: 1, delivery: "steer" }];
    const worker = { id: "answer:worker", type: "assistant_message" as const, createdAt: 2, markdown: "Worker launched" };
    let reads = 0, streams = 0;
    let handlers: Parameters<ChatApiClient["stream"]>[2];
    const api = questionApi(document, { capabilities: ["steering"] });
    // The status check's snapshot was taken before the live events below;
    // loaded-range catch-up replays the delivered events without a second read.
    api.snapshot = async id => ++reads === 1 ? { ...running(id), cursor: cursorAt(0) } : stale.promise;
    api.stream = (_id, _cursor, next) => { handlers = next; streams++; return { close() {} }; };
    api.prompt = async () => ({ messageId: "steer", pending: true, delivery: "steer", configuration: {}, automaticBackground: "unknown" });
    try {
      const { initChat } = await import(`./ui.ts?superseded-live-status-check=${Date.now()}`);
      initChat(api);
      await waitUntil(() => streams === 1);
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      submit(document.querySelector<HTMLFormElement>("#chat-composer")!, input, "Steer with uncertain outcome");
      await waitUntil(() => reads === 2);
      handlers!.event({ type: "conversation.queue", generation: "g", sequence: 1, conversationId: "one", queued, change: { kind: "steered", messageId: "steer" } }, cursorAt(1));
      handlers!.event({ type: "item.upsert", generation: "g", sequence: 2, conversationId: "one", item: worker }, cursorAt(2));
      stale.resolve({ ...running("one"), cursor: cursorAt(0) });
      const warning = document.querySelector("#chat-action-feedback")!;
      await waitUntil(() => warning.textContent!.includes("Status checked; automatic backgrounding still unconfirmed"));
      await flush();
      expect(reads).toBe(2);
      expect(streams).toBe(2);
      expect(warning.textContent).not.toContain("Status check unavailable");
      expect(document.querySelector('[data-chat-item-id="answer:worker"]')?.textContent).toContain("Worker launched");
    } finally { window.dispatchEvent(new Event("pagehide")); }
  });

  // The delta reaches the page before the read answers (catch-up), or after
  // it (where installing at the head would let the subscription replay it).
  for (const arrival of ["before", "after"] as const) test(`an uncertain steer status check does not append a text delta its legacy snapshot already holds: ${arrival}`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const stale = deferred<ConversationSnapshot>();
    const cursorAt = (sequence: number) => btoa(JSON.stringify({ v: 1, g: "g", s: sequence }));
    const running = (id: string) => ({ ...snapshot(id), conversation: { ...conversation(id), status: "running" as const } });
    const queued: QueuedMessage[] = [{ id: "steer", text: "Steer with uncertain outcome", queuedAt: 1, delivery: "steer" }];
    const answer = (markdown: string) => ({ id: "answer:live", type: "assistant_message" as const, createdAt: 2, markdown });
    let reads = 0, streams = 0;
    let handlers: Parameters<ChatApiClient["stream"]>[2];
    const api = questionApi(document, { capabilities: ["steering"] });
    // A legacy read answers at the cursor captured before its provider read
    // (0) but finished after delta 2, which its row already holds.
    api.snapshot = async id => {
      const read = ++reads;
      if (read === 1) return { ...running(id), cursor: cursorAt(0), items: [answer("Streaming")] };
      if (read === 2) return stale.promise;
      return { ...running(id), cursor: cursorAt(2), items: [answer("Streaming more")], queued };
    };
    api.stream = (_id, _cursor, next) => { handlers = next; streams++; return { close() {} }; };
    api.prompt = async () => ({ messageId: "steer", pending: true, delivery: "steer", configuration: {}, automaticBackground: "unknown" });
    try {
      const { initChat } = await import(`./ui.ts?legacy-delta-status-check=${arrival}-${Date.now()}`);
      initChat(api);
      await waitUntil(() => streams === 1);
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      submit(document.querySelector<HTMLFormElement>("#chat-composer")!, input, "Steer with uncertain outcome");
      await waitUntil(() => reads === 2);
      const deliver = () => {
        handlers!.event({ type: "conversation.queue", generation: "g", sequence: 1, conversationId: "one", queued, change: { kind: "steered", messageId: "steer" } }, cursorAt(1));
        handlers!.event({ type: "item.text_delta", generation: "g", sequence: 2, conversationId: "one", itemId: "answer:live", delta: " more" }, cursorAt(2));
      };
      if (arrival === "before") deliver();
      stale.resolve({ ...running("one"), cursor: cursorAt(0), readThrough: 2, items: [answer("Streaming more")] });
      if (arrival === "after") { await flush(); deliver(); }
      const warning = document.querySelector("#chat-action-feedback")!;
      await waitUntil(() => /Status (checked|check unavailable)/.test(warning.textContent!), () => warning.textContent ?? "");
      await flush();
      expect(document.querySelector('[data-chat-item-id="answer:live"]')?.textContent).not.toContain("more more");
      expect(document.querySelector('[data-chat-item-id="answer:live"]')?.textContent).toContain("Streaming more");
      // The ambiguous read is read again rather than refused outright.
      expect(reads).toBe(3);
      expect(warning.textContent).toContain("Status checked; automatic backgrounding still unconfirmed");
    } finally { window.dispatchEvent(new Event("pagehide")); }
  });

  test("an uncertain steer status check finishes in one paging pass when a live event advances the cursor mid-range", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const olderPage = deferred<ConversationSnapshot>();
    const cursorAt = (sequence: number) => btoa(JSON.stringify({ v: 1, g: "g", s: sequence }));
    const running = (id: string) => ({ ...snapshot(id), conversation: { ...conversation(id), status: "running" as const } });
    const worker = { id: "answer:worker", type: "assistant_message" as const, createdAt: 3, markdown: "Worker launched" };
    const calls: Array<string | undefined> = [];
    let streams = 0;
    let handlers: Parameters<ChatApiClient["stream"]>[2];
    const api = questionApi(document, { capabilities: ["steering"] });
    // One traversal: the head read answers at 0, a live event arrives at 1,
    // and the older page answers at 1. Catch-up replays event 1 cleanly.
    api.snapshot = async (id, cursor) => {
      calls.push(cursor);
      const read = calls.length;
      if (read === 1) return { ...running(id), cursor: cursorAt(0) };
      if (read === 2) return { ...running(id), cursor: cursorAt(0), olderCursor: "older-a" };
      return olderPage.promise;
    };
    api.stream = (_id, _cursor, next) => { handlers = next; streams++; return { close() {} }; };
    api.prompt = async () => ({ messageId: "steer", pending: true, delivery: "steer", configuration: {}, automaticBackground: "unknown" });
    try {
      const { initChat } = await import(`./ui.ts?paging-superseded-status-check=${Date.now()}`);
      initChat(api);
      await waitUntil(() => streams === 1);
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      submit(document.querySelector<HTMLFormElement>("#chat-composer")!, input, "Steer with uncertain outcome");
      await waitUntil(() => calls.length === 3, () => `snapshot calls ${JSON.stringify(calls)}`);
      expect(calls).toEqual([undefined, undefined, "older-a"]);
      handlers!.event({ type: "item.upsert", generation: "g", sequence: 1, conversationId: "one", item: worker }, cursorAt(1));
      olderPage.resolve({ ...running("one"), cursor: cursorAt(1), items: [] });
      const warning = document.querySelector("#chat-action-feedback")!;
      await waitUntil(() => /Status (checked|check unavailable)/.test(warning.textContent!), () => warning.textContent ?? "");
      await flush();
      expect(calls.length, JSON.stringify(calls)).toBe(3);
      expect(warning.textContent).toContain("Status checked; automatic backgrounding still unconfirmed");
      expect(warning.textContent).not.toContain("Status check unavailable");
      expect(document.querySelector('[data-chat-item-id="answer:worker"]')?.textContent).toContain("Worker launched");
    } finally { window.dispatchEvent(new Event("pagehide")); }
  });

  test("a rewrite resync during undo's refresh read leaves that refresh owning its read", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const cursorAt = (sequence: number) => btoa(JSON.stringify({ v: 1, g: "g", s: sequence }));
    const answer = (markdown: string) => ({ id: "answer:one", type: "assistant_message" as const, createdAt: 1, completedAt: 1, markdown });
    const undo = deferred<ReversibleHistoryResult>();
    const refreshHead = deferred<ConversationSnapshot>();
    let undone = false, heads = 0, undos = 0, streams = 0;
    let handlers: Parameters<ChatApiClient["stream"]>[2];
    const api = questionApi(document, { capabilities: ["reversible-history"] });
    api.commands = async () => [{ name: "undo", description: "Undo", argumentHint: "", kind: "local-operation" }];
    api.undo = async () => { undos++; return undo.promise; };
    api.snapshot = async () => {
      heads++;
      return undone ? refreshHead.promise : { ...snapshot("one"), cursor: cursorAt(0), items: [answer("Before undo")] };
    };
    api.stream = (_id, _cursor, next) => { handlers = next; streams++; return { close() {} }; };
    try {
      const { initChat } = await import(`./ui.ts?undo-refresh-resync=${Date.now()}`);
      initChat(api);
      await waitUntil(() => streams === 1 && document.querySelector('[data-chat-item-id="answer:one"]') !== null);
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      submit(document.querySelector<HTMLFormElement>("#chat-composer")!, input, "/undo");
      await waitUntil(() => undos === 1);
      undone = true;
      const before = heads;
      undo.resolve({ outcome: "changed", state: { staged: true, canUndo: true, canRedo: true, revertedMessages: [] }, restoredDraft: { text: "Undo draft" } });
      await waitUntil(() => heads === before + 1, () => `heads ${heads}`);
      // The rewrite's resync arrives while the refresh reads the head; the
      // composer suppresses recovery, so this read is the only one.
      handlers!.resync({ type: "resync", generation: "g", sequence: 1, conversationId: "one", reason: "conversation-rewritten" });
      refreshHead.resolve({ ...snapshot("one"), cursor: cursorAt(1), items: [answer("After undo")] });
      await waitUntil(() => input.value === "Undo draft"
        || document.querySelector("#chat-composer-error")?.textContent?.includes("could not be refreshed") === true,
        () => `input ${input.value}; error ${document.querySelector("#chat-composer-error")?.textContent}`);
      expect(document.querySelector("#chat-composer-error")?.textContent ?? "").not.toContain("could not be refreshed");
      expect(input.value).toBe("Undo draft");
      await waitUntil(() => document.querySelector('[data-chat-item-id="answer:one"]')?.textContent?.includes("After undo") === true,
        () => `answer ${document.querySelector('[data-chat-item-id="answer:one"]')?.textContent}`);
      expect(streams).toBe(2);
    } finally { window.dispatchEvent(new Event("pagehide")); }
  });

  test("undo's refresh re-reads a legacy head that finished past its cursor once the rewrite closed the stream", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const cursorAt = (sequence: number) => btoa(JSON.stringify({ v: 1, g: "g", s: sequence }));
    const answer = (markdown: string) => ({ id: "answer:one", type: "assistant_message" as const, createdAt: 1, completedAt: 1, markdown });
    const undo = deferred<ReversibleHistoryResult>();
    const refreshHead = deferred<ConversationSnapshot>();
    let phase: "initial" | "refreshing" | "exact" = "initial", heads = 0, undos = 0, streams = 0;
    let handlers: Parameters<ChatApiClient["stream"]>[2];
    const api = questionApi(document, { capabilities: ["reversible-history"] });
    api.commands = async () => [{ name: "undo", description: "Undo", argumentHint: "", kind: "local-operation" }];
    api.undo = async () => { undos++; return undo.promise; };
    api.snapshot = async () => {
      heads++;
      if (phase === "initial") return { ...snapshot("one"), cursor: cursorAt(0), items: [answer("Before undo")] };
      if (phase === "refreshing") { phase = "exact"; return refreshHead.promise; }
      return { ...snapshot("one"), cursor: cursorAt(2), items: [answer("After undo")] };
    };
    api.stream = (_id, _cursor, next) => { handlers = next; streams++; return { close() {} }; };
    try {
      const { initChat } = await import(`./ui.ts?undo-refresh-read-through=${Date.now()}`);
      initChat(api);
      await waitUntil(() => streams === 1 && document.querySelector('[data-chat-item-id="answer:one"]') !== null);
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      submit(document.querySelector<HTMLFormElement>("#chat-composer")!, input, "/undo");
      await waitUntil(() => undos === 1);
      phase = "refreshing";
      const before = heads;
      undo.resolve({ outcome: "changed", state: { staged: true, canUndo: true, canRedo: true, revertedMessages: [] }, restoredDraft: { text: "Undo draft" } });
      await waitUntil(() => heads === before + 1, () => `heads ${heads}`);
      // The rewrite's resync closes the stream, so nothing will deliver the
      // event the legacy read finished past.
      handlers!.resync({ type: "resync", generation: "g", sequence: 1, conversationId: "one", reason: "conversation-rewritten" });
      refreshHead.resolve({ ...snapshot("one"), cursor: cursorAt(1), readThrough: 2, items: [answer("After undo")] });
      // Past the range catch-up wait (1 s), which the closed stream cannot end.
      for (let waited = 0; waited < 5_000 && input.value !== "Undo draft"
        && document.querySelector("#chat-composer-error")?.textContent?.includes("could not be refreshed") !== true; waited += 20) await Bun.sleep(20);
      expect(document.querySelector("#chat-composer-error")?.textContent ?? "").not.toContain("could not be refreshed");
      expect(input.value).toBe("Undo draft");
      expect(heads).toBe(before + 2);
      await waitUntil(() => document.querySelector('[data-chat-item-id="answer:one"]')?.textContent?.includes("After undo") === true,
        () => `answer ${document.querySelector('[data-chat-item-id="answer:one"]')?.textContent}`);
    } finally { window.dispatchEvent(new Event("pagehide")); }
  });

  test("undo hands a visual's resync during its refresh to recovery, which retries a failed read", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const cursorAt = (sequence: number) => btoa(JSON.stringify({ v: 1, g: "g", s: sequence }));
    const answer = (markdown: string) => ({ id: "answer:image", type: "assistant_message" as const, createdAt: 1, markdown });
    const undo = deferred<ReversibleHistoryResult>();
    const refreshHead = deferred<ConversationSnapshot>();
    let phase: "initial" | "refreshing" | "failing" | "final" = "initial";
    let heads = 0, undos = 0;
    const live: boolean[] = [];
    let handlers: Parameters<ChatApiClient["stream"]>[2];
    const api = questionApi(document, { capabilities: ["reversible-history"] });
    api.commands = async () => [{ name: "undo", description: "Undo", argumentHint: "", kind: "local-operation" }];
    api.undo = async () => { undos++; return undo.promise; };
    api.snapshot = async () => {
      heads++;
      if (phase === "initial") return { ...snapshot("one"), cursor: cursorAt(0), items: [answer("Before undo")] };
      if (phase === "refreshing") return refreshHead.promise;
      if (phase === "failing") {
        phase = "final";
        throw new Error("recovery read failed");
      }
      return { ...snapshot("one"), cursor: cursorAt(1), items: [answer("Image final")] };
    };
    api.stream = (_id, _cursor, next) => {
      const index = live.push(true) - 1;
      handlers = next;
      return { close() { live[index] = false; } };
    };
    try {
      const { initChat } = await import(`./ui.ts?undo-refresh-visual-resync=${Date.now()}`);
      initChat(api);
      await waitUntil(() => live.length === 1 && document.querySelector('[data-chat-item-id="answer:image"]') !== null);
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      submit(document.querySelector<HTMLFormElement>("#chat-composer")!, input, "/undo");
      await waitUntil(() => undos === 1);
      phase = "refreshing";
      const before = heads;
      undo.resolve({ outcome: "changed", state: { staged: true, canUndo: true, canRedo: true, revertedMessages: [] }, restoredDraft: { text: "Undo draft" } });
      await waitUntil(() => heads === before + 1, () => `heads ${heads}`);
      // A visual finishes while the refresh reads the head: its terminal
      // event and a same-sequence resync arrive, and the head answers from
      // before the visual was finalized. Catch-up replays the terminal event
      // over that pending metadata, so undo installs the pending visual and
      // hands the resync to recovery. Recovery's first read fails; its retry
      // shows the final visual, and the undo still counts as refreshed.
      handlers!.event({ type: "conversation.status", generation: "g", sequence: 1, conversationId: "one", status: "idle" }, cursorAt(1));
      handlers!.resync({ type: "resync", generation: "g", sequence: 1, conversationId: "one", reason: "conversation-rewritten" });
      phase = "failing";
      refreshHead.resolve({ ...snapshot("one"), cursor: cursorAt(0), items: [answer("Image pending")] });
      await waitUntil(() => document.querySelector('[data-chat-item-id="answer:image"]')?.textContent?.includes("Image final") === true,
        () => `answer ${document.querySelector('[data-chat-item-id="answer:image"]')?.textContent}; heads ${heads}`);
      expect(document.querySelector("#chat-composer-error")?.textContent ?? "").not.toContain("could not be refreshed");
      expect(input.value).toBe("Undo draft");
      expect(heads).toBe(before + 3);
      expect(live).toEqual([false, false, true]);
    } finally { window.dispatchEvent(new Event("pagehide")); }
  });

  test("undo hands recovery a visual's resync that a sequence gap left past the applied view", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const cursorAt = (sequence: number) => btoa(JSON.stringify({ v: 1, g: "g", s: sequence }));
    const older = { id: "answer:older", type: "assistant_message" as const, createdAt: 1, completedAt: 1, markdown: "Older answer" };
    const answer = (markdown: string) => ({ id: "answer:image", type: "assistant_message" as const, createdAt: 2, markdown });
    const head = (sequence: number, markdown: string): ConversationSnapshot => ({ ...snapshot("one"), cursor: cursorAt(sequence),
      items: [answer(markdown)], olderCursor: "older", historyStart: { id: "answer:image", createdAt: 2 } });
    const page = (sequence: number): ConversationSnapshot => ({ ...snapshot("one"), cursor: cursorAt(sequence), items: [older],
      historyStart: { id: older.id, createdAt: older.createdAt } });
    const undo = deferred<ReversibleHistoryResult>();
    const refreshHead = deferred<ConversationSnapshot>();
    const refreshPage = deferred<ConversationSnapshot>();
    let phase: "initial" | "refreshing" | "final" = "initial";
    const calls: Array<string | undefined> = [];
    let undos = 0;
    const live: boolean[] = [];
    let handlers: Parameters<ChatApiClient["stream"]>[2];
    const api = questionApi(document, { capabilities: ["reversible-history"] });
    api.commands = async () => [{ name: "undo", description: "Undo", argumentHint: "", kind: "local-operation" }];
    api.undo = async () => { undos++; return undo.promise; };
    api.snapshot = async (_id, cursor) => {
      calls.push(cursor);
      if (phase === "initial") return cursor ? page(0) : head(0, "Image pending");
      if (phase === "refreshing") return cursor ? refreshPage.promise : refreshHead.promise;
      return cursor ? page(3) : head(3, "Image final");
    };
    api.stream = (_id, _cursor, next) => {
      const index = live.push(true) - 1;
      handlers = next;
      return { close() { live[index] = false; } };
    };
    try {
      const { initChat } = await import(`./ui.ts?undo-gap-visual-resync=${Date.now()}`);
      initChat(api);
      await waitUntil(() => live.length === 1);
      document.querySelector<HTMLButtonElement>("#chat-load-older")!.click();
      await waitUntil(() => document.querySelector('[data-chat-item-id="answer:older"]') !== null);
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      submit(document.querySelector<HTMLFormElement>("#chat-composer")!, input, "/undo");
      await waitUntil(() => undos === 1);
      phase = "refreshing";
      const before = calls.length;
      undo.resolve({ outcome: "changed", state: { staged: true, canUndo: true, canRedo: true, revertedMessages: [] }, restoredDraft: { text: "Undo draft" } });
      await waitUntil(() => calls.length === before + 1, () => `snapshot calls ${JSON.stringify(calls)}`);
      // Event 1 was missed: event 2 is a gap, so the applied view stays at 0
      // while recovery waits for the undo.
      handlers!.event({ type: "item.upsert", generation: "g", sequence: 2, conversationId: "one", item: answer("Image pending") }, cursorAt(2));
      refreshHead.resolve(head(1, "Image pending"));
      await waitUntil(() => calls.length === before + 2, () => `snapshot calls ${JSON.stringify(calls)}`);
      // The visual finishes during the older-page read: its terminal event
      // and a same-sequence resync arrive, past the applied view but not past
      // what the page received. The page answers at that terminal position,
      // so catch-up installs the head's pending metadata.
      handlers!.event({ type: "conversation.status", generation: "g", sequence: 3, conversationId: "one", status: "idle" }, cursorAt(3));
      handlers!.resync({ type: "resync", generation: "g", sequence: 3, conversationId: "one", reason: "conversation-rewritten" });
      phase = "final";
      refreshPage.resolve(page(3));
      await waitUntil(() => document.querySelector('[data-chat-item-id="answer:image"]')?.textContent?.includes("Image final") === true,
        () => `answer ${document.querySelector('[data-chat-item-id="answer:image"]')?.textContent}; snapshot calls ${JSON.stringify(calls)}`);
      expect(document.querySelector("#chat-composer-error")?.textContent ?? "").not.toContain("could not be refreshed");
      expect(input.value).toBe("Undo draft");
      await flush();
      expect(live.at(-1)).toBe(true);
      expect(live.filter(Boolean)).toHaveLength(1);
    } finally { window.dispatchEvent(new Event("pagehide")); }
  });

  for (const range of ["complete", "partial", "removed-boundary", "tool-boundary"] as const) test(`bulk resync retains the loaded history range from fresh capped pages and the reading anchor: ${range}`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const total = range === "complete" ? 80 : 130;
    const readingId = range === "complete" ? "answer:5" : "answer:35";
    const removedId = range === "removed-boundary" ? "answer:30" : range === "complete" ? "answer:6" : "answer:36";
    const answers = Array.from({ length: total }, (_, i) => ({ id: `answer:${i}`, type: "assistant_message" as const, createdAt: i + 1, completedAt: i + 2, markdown: `Loaded answer ${i}` }));
    const metadata: ConversationSnapshot["items"] = Array.from({ length: 225 }, (_, i) => ({ id: `worker:${i}`, type: "background_task", createdAt: 0, taskId: `worker:${i}`, description: `Worker ${i}`, status: "completed" }));
    if (range === "tool-boundary") metadata.push({ id: "tool:backfill", type: "tool", name: "task", status: "completed", createdAt: 30.5 });
    let fresh = false;
    const reads: Array<string | undefined> = [];
    let handlers: Parameters<ChatApiClient["stream"]>[2];
    let streams = 0;
    const api = questionApi(document);
    api.snapshot = async (id, cursor) => {
      reads.push(cursor);
      const offset = cursor ? Number(cursor) : total;
      const start = Math.max(0, offset - (fresh ? 20 : 50));
      const items = answers.slice(start, offset).filter(item => !fresh || item.id !== removedId).map(item => fresh ? { ...item, markdown: `${item.markdown} refreshed` } : item);
      return { ...snapshot(id), items: [...items, ...(!cursor ? metadata : [])], olderCursor: start ? String(start) : undefined,
        historyStart: items[0] && { id: items[0].id, createdAt: items[0].createdAt } };
    };
    api.stream = (_id, _cursor, next) => { handlers = next; streams++; return { close() {} }; };
    const { TimelineAnchorController } = await import("./anchor");
    const restore = TimelineAnchorController.prototype.restore;
    let controller: InstanceType<typeof TimelineAnchorController> | undefined;
    const restored: unknown[] = [];
    TimelineAnchorController.prototype.restore = function (value) { controller = this; restored.push(value); return restore.call(this, value); };
    try {
      const { initChat } = await import(`./ui.ts?loaded-range=${range}-${Date.now()}`);
      initChat(api);
      await waitUntil(() => streams === 1);
      document.querySelector<HTMLButtonElement>("#chat-load-older")!.click();
      await waitUntil(() => document.querySelector(`[data-chat-item-id="${readingId}"]`) !== null);
      type(document.querySelector<HTMLTextAreaElement>("#chat-input")!, "Keep this draft");
      const reading = { itemId: readingId, offset: -12 };
      controller!.restore(reading);
      fresh = true;
      handlers!.resync();
      await waitUntil(() => streams === 2);
      await flush();
      expect(document.querySelector(`[data-chat-item-id="${readingId}"]`)?.textContent).toContain(`Loaded answer ${readingId.split(":")[1]} refreshed`);
      expect(document.querySelector(`[data-chat-item-id="${removedId}"]`)).toBeNull();
      expect(document.querySelectorAll('#chat-items [data-chat-item-id^="answer:"]')).toHaveLength(range === "complete" ? 79 : range === "partial" ? 99 : 119);
      expect(restored.at(-1)).toEqual(reading);
      expect(document.querySelector<HTMLTextAreaElement>("#chat-input")!.value).toBe("Keep this draft");
      expect(document.querySelector<HTMLButtonElement>("#chat-load-older")!.hidden).toBe(range === "complete");
      expect(reads).toEqual(range === "complete" ? [undefined, "30", undefined, "60", "40", "20"]
        : [undefined, "80", undefined, "110", "90", "70", "50", ...(range !== "partial" ? ["30"] : [])]);
      if (range !== "complete") {
        document.querySelector<HTMLButtonElement>("#chat-load-older")!.click();
        await waitUntil(() => reads.length === (range === "partial" ? 8 : 9));
        expect(reads.at(-1)).toBe(range === "partial" ? "30" : "10");
      }
    } finally { TimelineAnchorController.prototype.restore = restore; window.dispatchEvent(new Event("pagehide")); }
  });

  for (const surface of ["main", "child"] as const) test(`${surface} range refresh while the conversation streams replays delivered events instead of rereading, without regressing the view`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const id = surface === "main" ? "one" : "child";
    const itemsSelector = surface === "main" ? "#chat-items" : "#chat-drilldown-items";
    const answers = Array.from({ length: 80 }, (_, i) => ({ id: `answer:${i}`, type: "assistant_message" as const, createdAt: i + 1, completedAt: i + 2, markdown: `Loaded answer ${i}` }));
    const cursorAt = (sequence: number) => btoa(JSON.stringify({ v: 1, s: sequence }));
    // The running answer streams one delta between every read the refresh
    // makes; each read answers at the position of the events it includes.
    let sequence = 0, text = "Streaming", recovering = false, recoveryHeads = 0, streams = 0, installedCursor = "";
    const streamed = () => ({ id: "running", type: "assistant_message" as const, createdAt: 100, markdown: text });
    let handlers: Parameters<ChatApiClient["stream"]>[2];
    const deliver = () => {
      sequence++;
      text += ` ${sequence}`;
      handlers!.event({ type: "item.text_delta", conversationId: id, generation: "g", sequence, itemId: "running", delta: ` ${sequence}` }, cursorAt(sequence));
    };
    const api = surface === "main" ? questionApi(document) : taskApi(document, { items: () => [] });
    api.snapshot = async (requested, cursor) => {
      if (surface === "child" && requested === "one") return { ...snapshot(requested), items: [{ id: "task:child", type: "background_task", taskId: "child", taskType: "local_agent", description: "Streaming child", status: "running", createdAt: 1, childConversationId: "child", foreground: true }] };
      if (recovering && !cursor) recoveryHeads++;
      const offset = cursor ? Number(cursor) : 80, start = Math.max(0, offset - 30);
      const items = answers.slice(start, offset);
      const page = { ...snapshot(requested), cursor: cursorAt(sequence), items: [...items, ...(!cursor ? [streamed()] : [])],
        olderCursor: start ? String(start) : undefined, historyStart: items[0] && { id: items[0].id, createdAt: items[0].createdAt } };
      // The delta lands after this read answered and before the next one.
      if (recovering) queueMicrotask(deliver);
      return page;
    };
    api.stream = (streamId, cursor, next) => { if (streamId === id) { handlers = next; streams++; installedCursor = cursor; } return { close() {} }; };
    try {
      const { initChat } = await import(`./ui.ts?streaming-range=${surface}-${Date.now()}`);
      initChat(api);
      if (surface === "child") {
        await waitUntil(() => document.querySelector('[data-inspect-task="child"]') !== null);
        document.querySelector<HTMLButtonElement>('[data-inspect-task="child"]')!.click();
      }
      await waitUntil(() => streams === 1);
      document.querySelector<HTMLButtonElement>(surface === "main" ? "#chat-load-older" : "#chat-drilldown-older")!.click();
      await waitUntil(() => document.querySelector(`${itemsSelector} [data-chat-item-id="answer:20"]`) !== null);
      // Watch every text the running answer shows: it must only ever grow.
      const shown: string[] = [];
      const observer = new window.MutationObserver(() => {
        const current = document.querySelector(`${itemsSelector} [data-chat-item-id="running"]`)?.textContent;
        if (current && shown.at(-1) !== current) shown.push(current);
      });
      observer.observe(document.querySelector(itemsSelector)!, { subtree: true, childList: true, characterData: true });
      recovering = true;
      handlers!.resync();
      await waitUntil(() => streams === 2);
      await flush();
      observer.disconnect();
      // One traversal (a head and two older pages), no second pass and no retry.
      expect(recoveryHeads).toBe(1);
      // Installed where the live view already was: nothing is replayed twice.
      expect(installedCursor).toBe(cursorAt(sequence));
      expect(document.querySelector(`${itemsSelector} [data-chat-item-id="running"]`)?.textContent).toContain(text);
      expect(document.querySelectorAll(`${itemsSelector} [data-chat-item-id^="answer:"]`)).toHaveLength(60);
      for (let index = 1; index < shown.length; index++) expect(shown[index]!.length).toBeGreaterThanOrEqual(shown[index - 1]!.length);
    } finally { window.dispatchEvent(new window.Event("pagehide")); }
  });

  for (const overlap of ["switch", "live-update", "stale-head", "history-mutation", "page-generation", "page-cursor", "cursor-cycle"] as const) test(`bulk resync fences a held older page: ${overlap}`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const answers = Array.from({ length: 80 }, (_, i) => ({ id: `answer:${i}`, type: "assistant_message" as const, createdAt: i + 1, completedAt: i + 2, markdown: `Loaded answer ${i}` }));
    const native = { id: "native:new", type: "assistant_message" as const, createdAt: 100, completedAt: 101, markdown: "Newest native answer" };
    const held = deferred<ConversationSnapshot>();
    let recovering = false, heldOnce = false, live = false;
    let streams = 0;
    let selectedStream = "";
    let recoveryHeads = 0;
    let handlers: Parameters<ChatApiClient["stream"]>[2];
    let heldPage: ConversationSnapshot | undefined;
    let staleHeadServed = false;
    let rewritten = false, undos = 0;
    const undo = deferred<ReversibleHistoryResult>();
    const cursorAt = (sequence: number) => btoa(JSON.stringify({ v: 1, s: sequence }));
    const api = questionApi(document, { conversations: ["one", "two"], capabilities: ["reversible-history"] });
    api.commands = async () => [{ name: "undo", description: "Undo", argumentHint: "", kind: "local-operation" }];
    api.undo = async () => { undos++; return undo.promise; };
    api.snapshot = async (id, cursor) => {
      if (id === "two") return snapshot(id);
      if (recovering && !cursor) recoveryHeads++;
      if (rewritten) return { ...snapshot(id), items: answers.slice(0, 5) };
      const offset = cursor ? Number(cursor) : 80;
      const start = Math.max(0, offset - (recovering ? 20 : 50));
      const items = answers.slice(start, offset).filter(item => !recovering || item.id !== "answer:6");
      const page = { ...snapshot(id), cursor: cursorAt(live ? 1 : 0), items: [...items, ...(!cursor && live ? [native] : [])], olderCursor: start ? String(start) : undefined,
        historyStart: items[0] && { id: items[0].id, createdAt: items[0].createdAt } };
      if (recovering && !cursor && overlap === "stale-head" && !staleHeadServed) {
        staleHeadServed = true;
        return { ...page, cursor: cursorAt(0), items: page.items.filter(item => item.id !== native.id) };
      }
      if (recovering && cursor && !heldOnce) { heldOnce = true; heldPage = page; return held.promise; }
      return page;
    };
    api.stream = (id, _cursor, next) => { handlers = next; selectedStream = id; streams++; return { close() {} }; };
    try {
      const { initChat } = await import(`./ui.ts?loaded-range-overlap=${overlap}-${Date.now()}`);
      initChat(api);
      await waitUntil(() => streams === 1);
      document.querySelector<HTMLButtonElement>("#chat-load-older")!.click();
      await waitUntil(() => document.querySelector('[data-chat-item-id="answer:5"]') !== null);
      recovering = true;
      if (overlap === "stale-head") {
        live = true;
        handlers!.event({ type: "item.upsert", conversationId: "one", generation: "g", sequence: 1, item: native }, cursorAt(1));
      }
      handlers!.resync();
      await waitUntil(() => heldPage !== undefined);
      if (overlap === "switch") {
        const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
        select.value = "two"; select.dispatchEvent(new window.Event("change"));
        await waitUntil(() => selectedStream === "two");
      } else if (overlap === "live-update") {
        live = true;
        handlers!.event({ type: "item.upsert", conversationId: "one", generation: "g", sequence: 1, item: native }, cursorAt(1));
      } else if (overlap === "history-mutation") {
        submit(document.querySelector<HTMLFormElement>("#chat-composer")!, document.querySelector<HTMLTextAreaElement>("#chat-input")!, "/undo");
        await waitUntil(() => undos === 1);
        handlers!.resync();
        rewritten = true;
        undo.resolve({ outcome: "changed", state: { staged: true, canUndo: true, canRedo: true, revertedMessages: [] }, restoredDraft: { text: "Native undo draft" } });
        await waitUntil(() => streams === 2);
      }
      held.resolve({ ...heldPage!, ...(overlap === "page-generation" ? { generation: "obsolete" } : {}), ...(overlap === "page-cursor" ? { cursor: "obsolete" } : {}), ...(overlap === "cursor-cycle" ? { olderCursor: "60" } : {}) });
      if (overlap === "switch") {
        await Bun.sleep(150);
        await flush();
        expect(selectedStream).toBe("two");
        expect(streams).toBe(2);
        expect(document.querySelector('[data-chat-item-id="answer:5"]')).toBeNull();
      } else if (overlap === "history-mutation") {
        await flush();
        expect(document.querySelector('[data-chat-item-id="answer:5"]')).toBeNull();
        expect(document.querySelectorAll('#chat-items [data-chat-item-id^="answer:"]')).toHaveLength(5);
        expect(document.querySelector<HTMLTextAreaElement>("#chat-input")!.value).toBe("Native undo draft");
        expect(undos).toBe(1);
      } else {
        await waitUntil(() => streams === 2);
        await flush();
        expect(document.querySelector('[data-chat-item-id="answer:5"]')).not.toBeNull();
        expect(document.querySelector('[data-chat-item-id="answer:6"]')).toBeNull();
        expect(document.querySelectorAll('#chat-items [data-chat-item-id^="answer:"]')).toHaveLength(79);
        if (live) expect(document.querySelector('[data-chat-item-id="native:new"]')?.textContent).toContain("Newest native answer");
      }
      // A live update during the read is replayed from what the stream delivered: one head.
      expect(recoveryHeads).toBe(overlap === "switch" || overlap === "live-update" ? 1 : 2);
    } finally { window.dispatchEvent(new window.Event("pagehide")); }
  });

  test("opening readiness preserves drafts through failure, retry and switching", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const previousStorage = Object.getOwnPropertyDescriptor(window, "localStorage");
    const values = new Map<string, string>();
    Object.defineProperty(window, "localStorage", { configurable: true, value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    } });
    const { presentationLocalStorage } = await import("../shell/presentation-storage");
    presentationLocalStorage()!.setItem("uatu:chat-presentation", JSON.stringify({
      selectedId: "one", drafts: { one: "Saved private draft" },
    }));
    const reads: Array<{ id: string; result: ReturnType<typeof deferred<ConversationSnapshot>> }> = [];
    let prompts = 0;
    const api = {
      status: async () => [{ agent: { id: "test", name: "Test", login: TEST_LOGIN }, availability: {
        state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: [] },
      } }],
      conversations: async () => [conversation("one"), conversation("two")],
      commands: async () => [], models: async () => [], modes: async () => [],
      snapshot: async (id: string) => {
        const result = deferred<ConversationSnapshot>();
        reads.push({ id, result });
        return result.promise;
      },
      prompt: async () => { prompts++; throw new Error("No submission was requested"); },
      stream: () => ({ close() {} }), inventoryStream: () => ({ close() {} }), attachmentUrl: () => "",
    } as unknown as ChatApiClient;
    const { initChat } = await import(`./ui.ts?opening-readiness=${Date.now()}`);
    initChat(api);
    const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
    const send = document.querySelector<HTMLButtonElement>("#chat-send")!;
    const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
    const choose = (id: string) => { select.value = id; select.dispatchEvent(new window.Event("change", { bubbles: true })); };
    try {
      await waitUntil(() => reads.length === 1);
      expect(input.disabled).toBe(true);
      expect(send.disabled).toBe(true);
      expect(input.value).toBe("Saved private draft");
      // Synthetic submission must not create a deferred send intent either.
      document.querySelector<HTMLFormElement>("#chat-composer")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      expect(prompts).toBe(0);
      reads[0]!.result.reject(new Error("synthetic opening failure"));
      await waitUntil(() => !document.querySelector<HTMLElement>("#chat-surface > .chat-read-error")!.hidden);
      expect(input.disabled).toBe(false);
      expect(send.disabled).toBe(true);
      expect(input.value).toBe("Saved private draft");
      type(input, "Edited recovery draft");
      const form = document.querySelector<HTMLFormElement>("#chat-composer")!;
      form.requestSubmit = () => { form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); };
      for (const altKey of [false, true]) {
        const key = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter", altKey });
        input.dispatchEvent(key);
        expect(key.defaultPrevented).toBe(true);
        expect(document.querySelector("#chat-composer-status-live")!.textContent).toContain("Nothing was sent; your draft was kept.");
        expect(document.querySelector("#chat-surface > .chat-read-error")!.textContent).toContain("synthetic opening failure");
        expect(input.value).toBe("Edited recovery draft");
        expect(prompts).toBe(0);
      }
      document.querySelector<HTMLButtonElement>("#chat-surface > .chat-read-error button")!.click();
      await waitUntil(() => reads.length === 2);
      expect(reads[1]!.id).toBe("one");
      expect(input.disabled).toBe(false);
      expect(send.disabled).toBe(true);
      type(input, "Typed during retry");
      reads[1]!.result.resolve(snapshot("one"));
      await waitUntil(() => input.disabled === false);
      await waitUntil(() => !send.disabled);
      expect(input.value).toBe("Typed during retry");
      expect(document.querySelector("#chat-composer-status-live")!.textContent).not.toContain("Conversation history is not loaded");
      expect(prompts).toBe(0);
      choose("two");
      await waitUntil(() => reads.length === 3);
      expect(input.disabled).toBe(true);
      reads[2]!.result.resolve(snapshot("two"));
      await waitUntil(() => input.disabled === false);
      type(input, "Other private draft");
      choose("one");
      await waitUntil(() => reads.length === 4);
      expect(input.disabled).toBe(true);
      expect(input.value).toBe("Typed during retry");
      reads[3]!.result.resolve(snapshot("one"));
      await waitUntil(() => input.disabled === false);
      expect(input.value).toBe("Typed during retry");
      choose("two");
      await waitUntil(() => reads.length === 5);
      reads[4]!.result.resolve(snapshot("two"));
      await waitUntil(() => input.disabled === false);
      expect(input.value).toBe("Other private draft");
      expect(prompts).toBe(0);
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      presentationLocalStorage()!.removeItem("uatu:chat-presentation");
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
      if (previousStorage) Object.defineProperty(window, "localStorage", previousStorage);
      else Reflect.deleteProperty(window, "localStorage");
    }
  });

  test("Rename waits for the selected snapshot and preserves failure and deletion locks", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const reads: Array<ReturnType<typeof deferred<ConversationSnapshot>>> = [];
    let summaries = [conversation("one"), conversation("two")];
    let inventory: Parameters<ChatApiClient["inventoryStream"]>[0] | undefined;
    let renames = 0;
    const api = questionApi(document, { capabilities: ["conversation-rename"] });
    api.conversations = async () => summaries;
    api.snapshot = async () => { const result = deferred<ConversationSnapshot>(); reads.push(result); return result.promise; };
    api.inventoryStream = handlers => { inventory = handlers; return { close() {} }; };
    api.renameConversation = async id => { renames++; return { conversation: conversation(id) }; };
    const { initChat } = await import(`./ui.ts?rename-readiness=${Date.now()}`);
    initChat(api);
    const rename = document.querySelector<HTMLButtonElement>("#chat-rename-conversation")!;
    const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
    const form = document.querySelector<HTMLFormElement>("#chat-rename-form")!;
    const readError = document.querySelector<HTMLElement>("#chat-surface > .chat-read-error")!;
    try {
      await waitUntil(() => reads.length === 1 && Boolean(inventory));
      expect(rename.isConnected).toBe(true);
      expect(rename.disabled).toBe(true);
      reads[0]!.reject(new Error("Rename history unavailable"));
      await waitUntil(() => !readError.hidden);
      expect(rename.disabled).toBe(true);
      expect(input.disabled).toBe(false);
      readError.querySelector<HTMLButtonElement>("button")!.click();
      await waitUntil(() => reads.length === 2);
      expect(rename.disabled).toBe(true);
      reads[1]!.resolve(snapshot("one"));
      await waitUntil(() => !rename.disabled);
      expect(form.hidden).toBe(true);
      expect(renames).toBe(0);
      type(input, "Keep the selected conversation draft");
      summaries = [conversation("two")];
      inventory!.invalidation({ type: "conversation.inventory" });
      await waitUntil(() => document.querySelector("#chat-surface")!.hasAttribute("data-selected-conversation-deleted"));
      expect(rename.disabled).toBe(true);
      expect(form.hidden).toBe(true);
      expect(input.value).toBe("Keep the selected conversation draft");
      expect(document.querySelector<HTMLButtonElement>("#chat-new-conversation")!.disabled).toBe(false);
      summaries = [conversation("one"), conversation("two")];
      inventory!.invalidation({ type: "conversation.inventory" });
      await waitUntil(() => reads.length === 3);
      expect(rename.disabled).toBe(true);
      reads[2]!.resolve(snapshot("one"));
      await waitUntil(() => !rename.disabled);
      expect(input.value).toBe("Keep the selected conversation draft");
      expect(renames).toBe(0);
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  for (const obsolete of ["success", "failure"] as const) test(`Rename cannot be enabled by an obsolete opening ${obsolete}`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const reads: Array<ReturnType<typeof deferred<ConversationSnapshot>>> = [];
    let renames = 0;
    const api = questionApi(document, { capabilities: ["conversation-rename"], conversations: ["one", "two"] });
    api.snapshot = async () => { const result = deferred<ConversationSnapshot>(); reads.push(result); return result.promise; };
    api.renameConversation = async id => { renames++; return { conversation: conversation(id) }; };
    const { initChat } = await import(`./ui.ts?rename-obsolete=${obsolete}-${Date.now()}`);
    initChat(api);
    const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
    const rename = document.querySelector<HTMLButtonElement>("#chat-rename-conversation")!;
    try {
      await waitUntil(() => reads.length === 1);
      expect(rename.disabled).toBe(true);
      select.value = "two";
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
      await waitUntil(() => reads.length === 2);
      if (obsolete === "success") reads[0]!.resolve(snapshot("one"));
      else reads[0]!.reject(new Error("Obsolete Rename opening failed"));
      await flush();
      expect(select.value).toBe("two");
      expect(rename.disabled).toBe(true);
      expect(document.querySelector<HTMLFormElement>("#chat-rename-form")!.hidden).toBe(true);
      reads[1]!.resolve(snapshot("two"));
      await waitUntil(() => !rename.disabled);
      expect(select.value).toBe("two");
      expect(renames).toBe(0);
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  for (const obsolete of ["success", "failure"] as const) test(`obsolete opening ${obsolete} cannot change another conversation's draft recovery`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const reads: Array<{ id: string; result: ReturnType<typeof deferred<ConversationSnapshot>> }> = [];
    let prompts = 0;
    const api = questionApi(document, { conversations: ["one", "two"], capabilities: [] });
    api.snapshot = async id => {
      const result = deferred<ConversationSnapshot>();
      reads.push({ id, result });
      return result.promise;
    };
    api.prompt = async () => { prompts++; throw new Error("No submission was requested"); };
    const { initChat } = await import(`./ui.ts?obsolete-opening=${obsolete}-${Date.now()}`);
    initChat(api);
    const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
    const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
    const readError = document.querySelector<HTMLElement>("#chat-surface > .chat-read-error")!;
    const choose = (id: string) => { select.value = id; select.dispatchEvent(new window.Event("change", { bubbles: true })); };
    try {
      await waitUntil(() => reads.length === 1);
      choose("two");
      await waitUntil(() => reads.length === 2);
      reads[0]!.result.reject(new Error("Obsolete first opening"));
      await flush();
      expect(input.disabled).toBe(true);
      expect(readError.hidden).toBe(true);
      reads[1]!.result.reject(new Error("Second opening failed"));
      await waitUntil(() => !readError.hidden);
      expect(input.disabled).toBe(false);
      type(input, "Second recovery draft");
      readError.querySelector<HTMLButtonElement>("button")!.click();
      await waitUntil(() => reads.length === 3);
      expect(input.disabled).toBe(false);
      choose("one");
      await waitUntil(() => reads.length === 4);
      expect(input.disabled).toBe(true);
      reads[3]!.result.reject(new Error("Current first opening failed"));
      await waitUntil(() => !readError.hidden);
      expect(input.disabled).toBe(false);
      type(input, "New first recovery draft");
      if (obsolete === "success") reads[2]!.result.resolve(snapshot("two"));
      else reads[2]!.result.reject(new Error("Obsolete second retry failed"));
      await flush();
      expect(select.value).toBe("one");
      expect(input.disabled).toBe(false);
      expect(input.value).toBe("New first recovery draft");
      expect(readError.textContent).toContain("Current first opening failed");
      expect(prompts).toBe(0);
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  test("draft recovery feedback preserves current connection interruption and Reconnect until recovery", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    let inventory: Parameters<ChatApiClient["inventoryStream"]>[0] | undefined;
    let prompts = 0;
    const api = questionApi(document, { capabilities: [], conversations: ["one", "two"] });
    api.snapshot = async id => { throw new Error(`History unavailable for ${id}`); };
    api.inventoryStream = handlers => { inventory = handlers; return { close() {} }; };
    api.prompt = async () => { prompts++; throw new Error("No submission was requested"); };
    const { ChatConnectionInterruptedError } = await import("./client");
    const { initChat } = await import(`./ui.ts?recovery-reconnect=${Date.now()}`);
    initChat(api);
    const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
    const state = document.querySelector<HTMLElement>("#chat-state")!;
    const notice = document.querySelector<HTMLElement>("#chat-composer-status-live")!;
    const readError = document.querySelector<HTMLElement>("#chat-surface > .chat-read-error")!;
    const form = document.querySelector<HTMLFormElement>("#chat-composer")!;
    form.requestSubmit = () => { form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); };
    try {
      await waitUntil(() => Boolean(inventory) && !input.disabled);
      for (const id of ["one", "two"]) {
        if (id === "two") {
          const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
          select.value = id;
          select.dispatchEvent(new window.Event("change", { bubbles: true }));
          await waitUntil(() => !readError.hidden && readError.textContent!.includes("History unavailable for two"));
        }
        const interruption = `Inventory connection interrupted for ${id}`;
        inventory!.error(new ChatConnectionInterruptedError(interruption));
        const interruptedLine = state.textContent;
        expect(state.querySelector(".chat-reconnect-button")).not.toBeNull();
        type(input, `Private recovery draft for ${id}`);
        for (const altKey of [false, true]) {
          const key = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter", altKey });
          input.dispatchEvent(key);
          expect(key.defaultPrevented).toBe(true);
          expect(state.querySelector(".chat-reconnect-button")).not.toBeNull();
          expect(state.querySelector<HTMLButtonElement>(".chat-reconnect-button")!.disabled).toBe(false);
          expect(state.textContent).toBe(interruptedLine);
          expect(notice.textContent).toContain("Nothing was sent; your draft was kept.");
          expect(notice.getAttribute("role")).toBe("status");
          expect(notice.getAttribute("aria-live")).toBe("polite");
          expect(notice.getAttribute("aria-atomic")).toBe("true");
          expect(notice.hidden).toBe(false);
          expect(notice.getAttribute("aria-hidden")).not.toBe("true");
          expect(input.value).toBe(`Private recovery draft for ${id}`);
          expect(readError.textContent).toContain(`History unavailable for ${id}`);
          expect(readError.querySelector<HTMLButtonElement>("button")!.disabled).toBe(false);
          expect(prompts).toBe(0);
        }
        inventory!.recovered?.();
        expect(state.querySelector(".chat-reconnect-button")).toBeNull();
        expect(state.textContent).not.toContain(interruption);
        expect(readError.textContent).toContain(`History unavailable for ${id}`);
        expect(input.disabled).toBe(false);
      }
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  for (const operation of ["submit", "cancel", "side-answer", "refresh"] as const) test(`loaded composer stays editable during deferred ${operation}`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const response = deferred<unknown>();
    let calls = 0, reads = 0, prompts = 0, streams = 0;
    let handlers: { resync(): void } | undefined;
    const running = { ...snapshot("one"), conversation: { ...conversation("one"), status: "running" as const } };
    const api = {
      status: async () => [{ agent: { id: "test", name: "Test", login: TEST_LOGIN }, availability: {
        state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: ["side-generation", "steering"] },
      } }],
      conversations: async () => [running.conversation], commands: async () => [], models: async () => [], modes: async () => [],
      snapshot: async () => { reads++; return reads > 1 ? response.promise : running; },
      prompt: async () => { prompts++; calls++; return response.promise; },
      cancel: async () => { calls++; return response.promise; },
      generate: async () => { calls++; return response.promise; },
      stream: (_id: string, _cursor: string, next: { resync(): void }) => { streams++; handlers = next; return { close() {} }; },
      inventoryStream: () => ({ close() {} }), attachmentUrl: () => "",
    } as unknown as ChatApiClient;
    const { initChat } = await import(`./ui.ts?editable-during=${operation}-${Date.now()}`);
    initChat(api);
    const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
    const send = document.querySelector<HTMLButtonElement>("#chat-send")!;
    try {
      await waitUntil(() => streams === 1);
      expect(input.disabled).toBe(false);
      type(input, operation === "side-answer" ? "/btw Original question" : "Original draft");
      if (operation === "refresh") handlers!.resync();
      else if (operation === "cancel") document.querySelector<HTMLButtonElement>("#chat-stop")!.click();
      else document.querySelector<HTMLFormElement>("#chat-composer")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await waitUntil(() => operation === "refresh" ? reads === 2 : calls === 1);
      expect(input.disabled).toBe(false);
      expect(input.readOnly).not.toBe(true);
      type(input, "New private draft while waiting");
      expect(input.disabled).toBe(false);
      expect(input.value).toBe("New private draft while waiting");
      if (operation === "submit" || operation === "cancel") expect(send.disabled).toBe(true);
      response.resolve(operation === "refresh" ? running : operation === "side-answer" ? { text: "Side answer" }
        : operation === "cancel" ? { cancelled: true } : { pending: true, delivery: "steer", messageId: "accepted", configuration: {} });
      await waitUntil(() => operation === "refresh" ? streams === 2 : operation === "side-answer"
        ? document.querySelector<HTMLButtonElement>("#chat-aside-ready")?.textContent === "Side answer ready" : !send.disabled);
      expect(input.disabled).toBe(false);
      expect(input.value).toBe("New private draft while waiting");
      expect(prompts).toBe(operation === "submit" ? 1 : 0);
    } finally {
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  for (const outcome of ["cancel", "confirm", "held-admission", "stale", "confirmed", "switch", "failure", "late-switch"] as const) test(`local discard confirmation preserves draft and pending ownership on ${outcome}`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const unknown = { id: "unknown", text: "Original uncertain input", queuedAt: 1, delivery: outcome === "held-admission" ? "queue" as const : "steer" as const, unconfirmed: true as const, admissionUncertaintyId: "opaque-1" };
    const held = { id: "held", text: "Other pending input", queuedAt: 2, delivery: "queue" as const };
    let stream: { event(event: unknown, cursor: string): void } | undefined;
    let sequence = 0;
    let entries: QueuedMessage[] = [unknown, held];
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const response = deferred<Response>();
    const { ChatApiClient } = await import("./client");
    const transport = new ChatApiClient(async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return response.promise;
    });
    const api = taskApi(document, { items: () => [], conversations: ["one", "two"], onStream: (_id, handlers) => { stream = handlers; } });
    api.snapshot = async id => ({ ...snapshot(id), queued: id === "one" ? entries : [] });
    api.discardUnconfirmedSteer = transport.discardUnconfirmedSteer.bind(transport);
    const dialog = document.querySelector<HTMLDialogElement>("#chat-action-confirm")!;
    dialog.showModal = () => { dialog.setAttribute("open", ""); };
    const changeConversation = () => {
      const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
      select.value = "two";
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
    };
    const { initChat } = await import(`./ui.ts?discard-local=${outcome}-${Date.now()}`);
    initChat(api);
    try {
      await waitUntil(() => document.querySelector('[data-queue-discard="unknown"]') !== null);
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      input.value = "Unrelated draft";
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
      document.querySelector<HTMLButtonElement>('[data-queue-discard="unknown"]')!.click();
      expect(dialog.hasAttribute("open")).toBe(true);
      expect(dialog.querySelector("#chat-action-confirm-title")!.textContent).toBe("Discard local record?");
      expect(dialog.querySelector("#chat-action-confirm-body")!.textContent).toBe("Delivery of this message is unconfirmed. Removing Uatu’s local record does not cancel or resend it; the original may still arrive. Other messages will stay queued until you choose Send now or submit a new message, or a later normal idle transition occurs.");
      expect(calls).toEqual([]);
      if (outcome === "switch") { changeConversation(); await flush(); }
      if (outcome === "stale" || outcome === "confirmed") {
        entries = [{ ...unknown, ...(outcome === "stale" ? { admissionUncertaintyId: "opaque-2" } : { admissionUncertaintyId: undefined, unconfirmed: undefined }) }, held];
        sequence++;
        stream!.event({ type: "conversation.queue", generation: "g", sequence, conversationId: "one", queued: entries, change: { kind: "enqueued", messageId: "unknown" } }, `cursor-one-${sequence}`);
      }
      dialog.returnValue = outcome === "cancel" ? "cancel" : "confirm";
      dialog.removeAttribute("open");
      dialog.dispatchEvent(new window.Event("close"));
      await flush();
      if (["cancel", "stale", "confirmed", "switch"].includes(outcome)) {
        expect(calls).toEqual([]);
      } else {
        await waitUntil(() => calls.length === 1);
        expect(calls[0]!.url).toBe("/api/chat/conversations/one/queue/unknown/discard-unconfirmed");
        expect(calls[0]!.body).toEqual({ requestId: expect.any(String), uncertaintyId: "opaque-1" });
        if (outcome === "late-switch") {
          changeConversation(); await flush(); input.value = "Second conversation draft";
        }
        if (outcome === "failure") response.resolve(Response.json({ error: "Stale uncertainty token" }, { status: 409 }));
        else { entries = [held]; response.resolve(Response.json({ discarded: true, outcomeUnconfirmed: true })); }
        await flush();
        if (outcome === "confirm" || outcome === "held-admission") {
          await waitUntil(() => document.querySelector('[data-chat-queued-id="unknown"]') === null);
          expect(document.querySelector('[data-chat-queued-id="held"]')).not.toBeNull();
          expect(document.querySelector<HTMLElement>("#chat-action-feedback")!.hidden).toBe(false);
          expect(document.querySelector("#chat-action-feedback")!.textContent).toContain("Delivery remains unconfirmed");
        }
      }
      expect(input.value).toBe(outcome === "late-switch" ? "Second conversation draft" : outcome === "switch" ? "" : "Unrelated draft");
      if (outcome === "cancel" || outcome === "failure") expect(document.querySelector('[data-chat-queued-id="unknown"]')).not.toBeNull();
      expect(calls.length).toBeLessThanOrEqual(1);
      if (outcome === "late-switch") {
        const feedback = document.querySelector<HTMLElement>("#chat-action-feedback")!;
        expect(feedback.hidden).toBe(true);
        expect(feedback.textContent).not.toContain("Original uncertain input");
        const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
        select.value = "one";
        select.dispatchEvent(new window.Event("change", { bubbles: true }));
        await waitUntil(() => !feedback.hidden && feedback.textContent!.includes("Delivery remains unconfirmed"));
        expect(feedback.textContent).toContain("Original uncertain input");
        expect(input.value).toBe("Unrelated draft");
      }
    } finally { window.dispatchEvent(new window.Event("pagehide")); }
  });
  for (const order of ["before-reopen", "after-reopen-intent", "token-change", "conversation-change", "removed-invoker", "replaced-dialog", "focus-reentry", "replace-during-focus"] as const) test(`local discard close ownership keeps cancelled A separate from confirmed B ${order}`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const a: QueuedMessage = { id: "a", text: "Uncertain A", queuedAt: 1, delivery: "steer", unconfirmed: true, admissionUncertaintyId: "token-a" };
    const b: QueuedMessage = { ...a, id: "b", text: "Uncertain B", admissionUncertaintyId: "token-b" };
    const held: QueuedMessage = { id: "held", text: "Keep held follower", queuedAt: 2, delivery: "queue", paused: true };
    const calls: Array<{ id: string; token: string }> = [];
    let stream: { event(event: unknown, cursor: string): void } | undefined;
    let entries = [a, b, held];
    const api = taskApi(document, { items: () => [], conversations: ["one", "two"], onStream: (_id, handlers) => { stream = handlers; } });
    api.snapshot = async id => ({ ...snapshot(id), queued: id === "one" ? entries : [] });
    api.discardUnconfirmedSteer = async (_id, id, _requestId, token) => {
      calls.push({ id, token });
      return { discarded: true, outcomeUnconfirmed: true };
    };
    let dialog = document.querySelector<HTMLDialogElement>("#chat-action-confirm")!;
    let active: Element | null = null;
    Object.defineProperty(document, "activeElement", { configurable: true, get: () => active });
    const focusOrder: string[] = [];
    let cancel = dialog.querySelector<HTMLButtonElement>('button[value="cancel"]')!;
    const installDialog = () => {
      Object.defineProperty(dialog, "open", { get: () => dialog.hasAttribute("open") });
      cancel = dialog.querySelector<HTMLButtonElement>('button[value="cancel"]')!;
      cancel.focus = () => { active = cancel; focusOrder.push("cancel"); };
      dialog.showModal = () => { dialog.setAttribute("open", ""); cancel.focus(); };
    };
    installDialog();
    const close = () => dialog.dispatchEvent(new window.Event("close"));
    try {
      const { initChat } = await import(`./ui.ts?close-ownership=${order}-${Date.now()}`);
      initChat(api);
      await waitUntil(() => document.querySelector('[data-queue-discard="b"]') !== null);
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      input.focus = () => { active = input; focusOrder.push("input"); };
      type(input, "Unrelated draft");
      const buttonA = document.querySelector<HTMLButtonElement>('[data-queue-discard="a"]')!;
      const buttonB = document.querySelector<HTMLButtonElement>('[data-queue-discard="b"]')!;
      let changeOnFocus = false;
      buttonA.focus = () => {
        active = buttonA; focusOrder.push("a");
        if (changeOnFocus) {
          changeOnFocus = false;
          if (order === "replace-during-focus") {
            const previous = dialog;
            dialog = dialog.cloneNode(true) as HTMLDialogElement;
            previous.replaceWith(dialog);
            installDialog();
            buttonB.click();
          } else {
            dialog.returnValue = "confirm";
            buttonA.click();
          }
        }
      };
      buttonB.focus = () => { active = buttonB; focusOrder.push("b"); };
      buttonA.click();
      expect(document.activeElement).toBe(cancel);
      // Native cancellation clears open/restores focus before its queued close.
      dialog.dispatchEvent(new window.Event("cancel", { cancelable: true }));
      dialog.returnValue = "cancel";
      dialog.removeAttribute("open");
      buttonA.focus();
      if (order === "removed-invoker") buttonA.remove();
      if (order === "before-reopen") close();
      const previousDialog = dialog;
      if (order === "replaced-dialog") {
        dialog = dialog.cloneNode(true) as HTMLDialogElement;
        previousDialog.replaceWith(dialog);
        installDialog();
      }
      if (order === "replace-during-focus") {
        changeOnFocus = true;
        close();
      } else buttonB.click();
      if (order === "replaced-dialog") {
        expect(dialog.open).toBe(true);
        previousDialog.returnValue = "confirm";
        previousDialog.dispatchEvent(new window.Event("close"));
      } else if (order !== "before-reopen" && order !== "replace-during-focus") {
        expect(dialog.open, "B must wait for A's close completion").toBe(false);
        // Duplicate intents while closing must not form a modal queue.
        buttonB.click();
        changeOnFocus = order === "focus-reentry";
        close();
      }
      await flush();
      expect(calls).toEqual([]);
      expect(dialog.open).toBe(true);
      expect(document.activeElement).toBe(cancel);
      expect(focusOrder.slice(-2)).toEqual([order === "removed-invoker" ? "input" : "a", "cancel"]);
      // A concurrent request while B is open retains the existing refusal.
      buttonA.click();
      if (order === "token-change") {
        entries = [a, { ...b, admissionUncertaintyId: "replacement-token" }, held];
        stream!.event({ type: "conversation.queue", generation: "g", sequence: 1, conversationId: "one", queued: entries, change: { kind: "enqueued", messageId: "b" } }, "cursor-one-1");
      } else if (order === "conversation-change") {
        const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
        select.value = "two";
        select.dispatchEvent(new window.Event("change", { bubbles: true }));
        await flush();
      }
      dialog.returnValue = "confirm";
      dialog.removeAttribute("open");
      close();
      await flush();
      expect(calls).toEqual(order === "token-change" || order === "conversation-change" ? [] : [{ id: "b", token: "token-b" }]);
      if (order === "before-reopen" || order === "after-reopen-intent" || order === "removed-invoker" || order === "replaced-dialog") expect(focusOrder).toContain("b");
      expect(dialog.open).toBe(false);
      if (order === "conversation-change") {
        const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
        select.value = "one";
        select.dispatchEvent(new window.Event("change", { bubbles: true }));
        await flush();
      }
      expect(input.value).toBe("Unrelated draft");
      if (order !== "removed-invoker") expect(document.querySelector('[data-queue-discard="a"]')).not.toBeNull();
      expect(document.querySelector("#chat-queue")!.textContent).toContain("Keep held follower");
    } finally { window.dispatchEvent(new window.Event("pagehide")); }
  });

  for (const action of ["shell Stop", "paused-batch Send"] as const) test(`shared confirmation ${action} cancels then authorizes its rendered action once`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const shell = { id: "task:shell", type: "background_task" as const, taskId: "shell", description: "Fixture shell", taskType: "shell", status: "running" as const, createdAt: 1 };
    const queued: QueuedMessage[] = [
      { id: "paused", text: "Paused steer", delivery: "steer", paused: true, queuedAt: 1 },
      { id: "queued", text: "Queued input", delivery: "queue", paused: true, queuedAt: 2 },
    ];
    const api = taskApi(document, { items: () => action === "shell Stop" ? [shell] : [] });
    api.status = async () => [{ agent: { id: "test", name: "Test", login: TEST_LOGIN }, availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: ["background-tasks", "background-blocking-work", "steering", "send-now"] } } }];
    api.snapshot = async id => ({ ...snapshot(id), items: action === "shell Stop" ? [shell] : [], queued: action === "paused-batch Send" ? queued : [] });
    const calls: string[] = [];
    api.stopTask = async (id, taskId) => { calls.push(`${id}/${taskId}`); };
    api.sendNow = async (id, messageId) => { calls.push(`${id}/${messageId}`); return { messageId, delivery: "steer" }; };
    const dialog = document.querySelector<HTMLDialogElement>("#chat-action-confirm")!;
    Object.defineProperty(dialog, "open", { get: () => dialog.hasAttribute("open") });
    dialog.showModal = () => { dialog.setAttribute("open", ""); };
    const selector = action === "shell Stop" ? '#chat-compact-workers-items [data-stop-task="shell"]' : '[data-queue-send-now="queued"]';
    try {
      const { initChat } = await import(`./ui.ts?shared-confirmation=${action}-${Date.now()}`);
      initChat(api);
      await waitUntil(() => document.querySelector(selector) !== null);
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      type(input, "Keep draft");
      const invoke = () => document.querySelector<HTMLButtonElement>(selector)!.click();
      invoke();
      expect(dialog.open).toBe(true);
      expect(dialog.querySelector("#chat-action-confirm-title")!.textContent).toBe(action === "shell Stop" ? "Stop shell worker?" : "Send queued message now?");
      dialog.returnValue = "cancel";
      dialog.removeAttribute("open");
      dialog.dispatchEvent(new window.Event("close"));
      await flush();
      expect(calls).toEqual([]);
      invoke();
      expect(dialog.open).toBe(true);
      dialog.returnValue = "confirm";
      dialog.removeAttribute("open");
      dialog.dispatchEvent(new window.Event("close"));
      await flush();
      expect(calls).toEqual([action === "shell Stop" ? "one/shell" : "one/queued"]);
      expect(input.value).toBe("Keep draft");
    } finally { window.dispatchEvent(new window.Event("pagehide")); }
  });

  test("local discard feedback survives late removal, status, snapshot and unrelated success without automation", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const unknown: QueuedMessage = { id: "unknown", text: "Original uncertain input", queuedAt: 1, delivery: "steer", unconfirmed: true, admissionUncertaintyId: "opaque-1" };
    const held: QueuedMessage = { id: "held", text: "Keep this queued", queuedAt: 2, delivery: "queue" };
    const unrelated: QueuedMessage = { id: "unrelated", text: "Remove this separately", queuedAt: 3, delivery: "queue" };
    let entries = [unknown, held, unrelated], reads = 0, removes = 0, snapshotSequence = 0;
    const snapshotCursor = () => btoa(JSON.stringify({ v: 1, g: "g", s: snapshotSequence }));
    let stream: Parameters<ChatApiClient["stream"]>[2] | undefined;
    const response = deferred<Response>();
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const { ChatApiClient } = await import("./client");
    const transport = new ChatApiClient(async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return response.promise;
    });
    // No Hub metadata, automatic preferences or background capability is needed.
    const api = questionApi(document, { capabilities: [], conversations: ["one", "two"] });
    // The authoritative snapshot includes the queue/status events already
    // delivered below, so its replay boundary must include those events too.
    api.snapshot = async id => { reads++; return { ...snapshot(id), cursor: snapshotCursor(), conversation: { ...conversation(id), status: id === "one" && snapshotSequence >= 2 ? "running" : "idle" }, queued: id === "one" ? entries : [] }; };
    api.stream = (_id, _cursor, handlers) => { stream = handlers; return { close() {} }; };
    api.discardUnconfirmedSteer = transport.discardUnconfirmedSteer.bind(transport);
    api.removeQueued = async (_id, messageId) => { expect(messageId).toBe("unrelated"); removes++; entries = [held]; return { removed: true }; };
    const dialog = document.querySelector<HTMLDialogElement>("#chat-action-confirm")!;
    dialog.showModal = () => { dialog.setAttribute("open", ""); };
    const { initChat } = await import(`./ui.ts?discard-feedback=${Date.now()}`);
    initChat(api);
    try {
      await waitUntil(() => document.querySelector('[data-queue-discard="unknown"]') !== null);
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      type(input, "Unrelated private draft");
      document.querySelector<HTMLButtonElement>('[data-queue-discard="unknown"]')!.click();
      dialog.returnValue = "confirm";
      dialog.removeAttribute("open");
      dialog.dispatchEvent(new window.Event("close"));
      await waitUntil(() => calls.length === 1);
      entries = [held, unrelated];
      response.resolve(Response.json({ discarded: true, outcomeUnconfirmed: true }));
      await waitUntil(() => document.querySelector('[data-chat-queued-id="unknown"]') === null);
      const feedback = document.querySelector<HTMLElement>("#chat-action-feedback")!;
      const check = () => {
        expect(feedback.hidden).toBe(false);
        expect(feedback.textContent).toContain("Delivery remains unconfirmed");
        expect(feedback.textContent).toContain("Original uncertain input");
        expect(feedback.textContent).toContain("the original may still arrive");
        expect(feedback.textContent).not.toContain("automatic backgrounding");
        expect(input.value).toBe("Unrelated private draft");
        expect(document.querySelector('[data-chat-queued-id="held"]')).not.toBeNull();
        expect(document.querySelector('[data-chat-queued-id="unknown"]')).toBeNull();
      };
      // The acknowledgement wins first; its genuine later event is not a receipt
      // confirming delivery, cancellation or non-arrival of the original input.
      snapshotSequence = 1;
      stream!.event({ type: "conversation.queue", generation: "g", sequence: 1, conversationId: "one", queued: entries, change: { kind: "removed", messageId: "unknown" } }, snapshotCursor());
      await flush();
      check();
      snapshotSequence = 2;
      stream!.event({ type: "conversation.status", generation: "g", sequence: 2, conversationId: "one", status: "running" }, snapshotCursor());
      await flush();
      check();
      const previousStream = stream, previousReads = reads;
      stream!.resync();
      await waitUntil(() => reads > previousReads && stream !== previousStream);
      await flush();
      check();
      const remove = document.querySelector<HTMLButtonElement>('[data-queue-remove="unrelated"]')!;
      remove.click();
      await waitUntil(() => removes === 1 && !remove.disabled);
      check();
      const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
      select.value = "two";
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
      await waitUntil(() => Boolean(feedback.hidden));
      expect(feedback.textContent).toBe("");
      select.value = "one";
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
      await waitUntil(() => !feedback.hidden && document.querySelector('[data-chat-queued-id="held"]') !== null);
      check();
      expect(calls).toEqual([{ url: "/api/chat/conversations/one/queue/unknown/discard-unconfirmed", body: { requestId: expect.any(String), uncertaintyId: "opaque-1" } }]);
      expect(document.querySelector('meta[name="uatu-hub"]')).toBeNull();
    } finally { window.dispatchEvent(new window.Event("pagehide")); }
  });
  test("touch surface return consumes fresh work capacity before deciding physical overflow", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "touch");
    document.documentElement.setAttribute("data-active-tab", "chat");
    stubConversationSelect(document);
    const surface = document.querySelector<HTMLElement>(".chat-surface")!;
    const dock = document.querySelector<HTMLElement>("#chat-work-dock")!;
    let visible = true, height = 788;
    Object.defineProperty(surface, "clientHeight", { configurable: true, get: () => visible ? height : 0 });
    Object.defineProperty(surface, "clientWidth", { configurable: true, value: 390 });
    for (const [selector, pixels] of [[".chat-header", 80], ["#chat-composer", 124]] as const) {
      document.querySelector<HTMLElement>(selector)!.getBoundingClientRect = () => ({ height: visible ? pixels : 0 }) as DOMRect;
    }
    const previousStyle = Reflect.get(globalThis, "getComputedStyle");
    const previousObserver = Reflect.get(globalThis, "ResizeObserver");
    const observers: Array<{ targets: Element[]; resize(): void }> = [];
    Reflect.set(globalThis, "getComputedStyle", (node: HTMLElement) => ({
      display: node.hidden ? "none" : "block", position: "static", fontSize: "16px",
      paddingTop: node === dock ? "2px" : "0px", paddingBottom: node === dock ? "2px" : "0px",
      getPropertyValue: () => "0px",
    }));
    Reflect.set(globalThis, "ResizeObserver", class {
      targets: Element[] = [];
      constructor(readonly resize: () => void) { observers.push(this); }
      observe(node: Element) { this.targets.push(node); }
      disconnect() {}
    });
    const { initChat } = await import(`./ui.ts?touch-capacity-return=${Date.now()}`);
    try {
      initChat(questionApi(document, { items: () => [] }));
      await waitUntil(() => document.querySelector('option[value="one"]') !== null);
      const layout = observers.find(observer => observer.targets.includes(dock))!;
      expect(layout).toBeDefined();
      layout.resize();
      expect(surface.hasAttribute("data-work-overflow")).toBe(false);
      visible = false;
      document.documentElement.setAttribute("data-active-tab", "preview");
      layout.resize();
      expect(dock.style.getPropertyValue("--chat-work-hard-available")).toBe("0px");
      visible = true;
      document.documentElement.setAttribute("data-active-tab", "chat");
      // No extra observer notification is guaranteed after these writes.
      layout.resize();
      expect(dock.style.getPropertyValue("--chat-work-hard-available")).toBe("584px");
      expect(surface.hasAttribute("data-work-overflow")).toBe(false);
      expect(dock.hasAttribute("data-work-cramped")).toBe(false);
      // Conversely, a genuinely too-small band must still enter native outer
      // scrolling on the first measurement, not retain the old large capacity.
      height = 100;
      layout.resize();
      expect(surface.hasAttribute("data-work-overflow")).toBe(true);
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      Reflect.set(globalThis, "getComputedStyle", previousStyle);
      Reflect.set(globalThis, "ResizeObserver", previousObserver);
    }
  });
  for (const status of ["running", "idle"] as const) test(`immediate steering steers busy text with no Steer entry and keeps the no-steering Send now rule (${status})`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const deliveries: unknown[] = [];
    const current = { ...conversation("one"), status };
    const api = {
      status: async () => [{ agent: { id: "test", name: "Test", login: TEST_LOGIN }, availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: ["immediate-steering", "send-now"] } } }],
      conversations: async () => [current], commands: async () => [], models: async () => [], modes: async () => [],
      snapshot: async () => ({ ...snapshot("one"), conversation: current, queued: [{ id: "held", text: "Held message", queuedAt: 1, delivery: "queue" }] }),
      prompt: async (...args: unknown[]) => { deliveries.push(args[7]); return { messageId: "steered", pending: false, delivery: "steer", configuration: {} }; },
      stream: () => ({ close() {} }), inventoryStream: () => ({ close() {} }), attachmentUrl: () => "",
    } as unknown as ChatApiClient;
    const { initChat } = await import(`./ui.ts?immediate-steering=${status}-${Date.now()}`);
    initChat(api);
    try {
      const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
      await waitUntil(() => select.querySelector('option[value="one"]') !== null);
      select.value = "one";
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
      await waitUntil(() => document.querySelector('[data-chat-queued-id="held"]') !== null);
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      type(input, "Steer into the turn");
      const send = document.querySelector<HTMLButtonElement>("#chat-send")!;
      expect(send.getAttribute("aria-label")).toBe(status === "running" ? "Send as steer; hold 2.5 seconds to queue" : "Send message");
      expect(document.querySelector(".chat-send-group")!.hasAttribute("data-steering")).toBe(true);
      // The hold-to-queue gesture is offered as for a steering agent.
      expect(document.querySelector("#chat-send-help")!.textContent).toContain("Hold Send or Space: after 0.5 seconds, a 2-second queue countdown starts.");
      // The dock never offers a switch to steer; Send now only while idle.
      expect(document.querySelector('[data-queue-steer="held"]')).toBeNull();
      expect(!!document.querySelector('[data-queue-send-now="held"]')).toBe(status === "idle");
      if (status === "running") {
        document.querySelector<HTMLFormElement>("#chat-composer")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
        await waitUntil(() => !!document.querySelector('[data-chat-item-id="message:steered"]'));
        expect(deliveries).toEqual(["steer"]);
        expect([...document.querySelectorAll("[data-chat-queued-id]")].map(node => node.getAttribute("data-chat-queued-id"))).toEqual(["held"]);
      }
    } finally { window.dispatchEvent(new window.Event("pagehide")); }
  });
  for (const status of ["running", "idle"] as const) test(`held command paths retain ${status} steering controls while actual commands do not`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const entries = ["/build", "/build notes", "/build/notes.md", "/unknown", "/Build", "/provider:build notes"];
    const api = {
      status: async () => [{ agent: { id: "test", name: "Test", login: TEST_LOGIN }, availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: ["commands", "steering", "send-now"] } } }],
      conversations: async () => [conversation("one")],
      commands: async () => ["build", "provider:build"].map(name => ({ name, description: name, argumentHint: "", kind: "command" })),
      models: async () => [], modes: async () => [],
      snapshot: async () => ({ ...snapshot("one"), conversation: { ...conversation("one"), status }, queued: entries.map((text, index) => ({ id: `held-${index}`, text, queuedAt: 1, delivery: "queue" })) }),
      stream: () => ({ close() {} }), inventoryStream: () => ({ close() {} }), attachmentUrl: () => "",
    } as unknown as ChatApiClient;
    const { initChat } = await import(`./ui.ts?command-path-controls=${Date.now()}`);
    initChat(api);
    try {
      const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
      await waitUntil(() => select.querySelector('option[value="one"]') !== null);
      select.value = "one";
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
      const action = status === "running" ? "steer" : "send-now";
      await waitUntil(() => document.querySelector(`[data-queue-${action}="held-3"]`) !== null);
      await waitUntil(() => document.querySelector(`[data-queue-${action}="held-0"]`) === null);
      for (const [index, expected] of [false, false, true, true, true, false].entries()) {
        expect(!!document.querySelector(`[data-queue-${action}="held-${index}"]`), entries[index]).toBe(expected);
      }
    } finally { window.dispatchEvent(new window.Event("pagehide")); }
  });
  for (const outcome of ["lost", "invalid-json", "missing-ack", "gateway", "unknown", "refused-400", "refused-409", "path-lost", "command-refused", "queue-500"] as const) test(`standalone busy input preserves ${outcome} without replay or draft loss`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    const values = new Map<string, string>();
    Object.defineProperty(window, "localStorage", { configurable: true, value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    } });
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const { ChatApiClient } = await import("./client");
    const response = deferred<Response>();
    let calls = 0, reads = 0, requestId = "", delivery: unknown;
    const transport = new ChatApiClient(async (_url, init) => {
      calls++;
      const body = JSON.parse(String(init?.body));
      requestId = body.requestId; delivery = body.delivery;
      return response.promise;
    });
    const running = { ...conversation("one"), status: "running" as const };
    const api = {
      status: async () => [{ agent: { id: "test", name: "Test", login: TEST_LOGIN }, availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: ["commands", "steering", "background-blocking-work"] } } }],
      conversations: async () => [running], commands: async () => [{ name: "build", description: "Build", argumentHint: "", kind: "command" }], models: async () => [], modes: async () => [],
      snapshot: async () => { reads++; return { ...snapshot("one"), conversation: running }; },
      prompt: transport.prompt.bind(transport), stream: () => ({ close() {} }), inventoryStream: () => ({ close() {} }), attachmentUrl: () => "",
    } as unknown as ChatApiClient;
    const { initChat } = await import(`./ui.ts?standalone-loss=${outcome}-${Date.now()}`);
    initChat(api);
    try {
      const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
      await waitUntil(() => select.querySelector('option[value="one"]') !== null);
      select.value = "one";
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      await waitUntil(() => !input.disabled && reads > 0);
      const text = outcome === "path-lost" ? "/build/notes.md" : outcome === "command-refused" ? "/build notes" : "Original steer A";
      input.value = text;
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
      if (outcome === "path-lost") expect(document.querySelector("#chat-send")!.getAttribute("aria-label")).toContain("steer");
      const before = reads;
      const event = new window.Event("submit", { bubbles: true, cancelable: true });
      // Exercise explicit Queue, not the retired stored keyboard default.
      if (outcome === "queue-500") {
        const form = document.querySelector<HTMLFormElement>("#chat-composer")!;
        form.requestSubmit = () => { form.dispatchEvent(event); };
        input.dispatchEvent(Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter", altKey: true }));
      } else document.querySelector("#chat-composer")!.dispatchEvent(event);
      await waitUntil(() => calls === 1);
      input.value = "New draft C";
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
      const refused = outcome.startsWith("refused") || outcome === "command-refused" || outcome === "queue-500";
      if (outcome === "lost" || outcome === "path-lost") response.reject(new TypeError("Failed to fetch"));
      else if (outcome === "invalid-json") response.resolve(new Response("not json", { status: 202 }));
      else if (outcome === "missing-ack") response.resolve(Response.json({}, { status: 202 }));
      else response.resolve(Response.json({ error: "Refused or unknown", ...(outcome === "unknown" ? { code: "operation_outcome_unknown" } : {}) }, { status: outcome === "gateway" ? 502 : outcome === "queue-500" ? 500 : outcome === "refused-400" ? 400 : 409 }));
      await waitUntil(() => refused ? document.querySelector("#chat-composer-error")!.textContent!.includes("Draft restored") : document.querySelector("#chat-action-feedback")!.textContent!.includes("Status checked"));
      expect(document.querySelector('meta[name="uatu-hub"]')).toBeNull();
      expect(delivery).toBe(outcome === "queue-500" ? "queue" : "steer");
      if (refused) {
        expect(input.value).toBe(`${text}\nNew draft C`);
        expect(reads).toBe(before);
        expect(document.querySelector("#chat-action-feedback")!.textContent).not.toContain("unconfirmed");
      } else {
        expect(input.value).toBe("New draft C");
        expect(document.querySelector("#chat-composer-error")!.textContent).not.toContain("Draft restored");
        const feedback = document.querySelector("#chat-action-feedback")!.textContent!;
        expect(feedback).toContain(text);
        expect(feedback).toContain(requestId);
        expect(feedback).toContain("acceptance still unconfirmed");
        expect(reads).toBe(before + 1);
        await waitUntil(() => document.querySelector("#chat-items")!.textContent!.includes("Acceptance unconfirmed"));
      }
      window.dispatchEvent(new window.Event("online"));
      await Promise.resolve();
      expect(calls).toBe(1);
    } finally {
      const { presentationLocalStorage } = await import("../shell/presentation-storage");
      presentationLocalStorage()?.removeItem("chat-delivery");
      window.dispatchEvent(new window.Event("pagehide"));
    }
  });
  for (const firstOutcome of ["steer", "rejected", "unknown", "forced-steer", "queue-with-new-stage"] as const) test(`staged model survives ${firstOutcome} and the next queue uses it`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const values = new Map<string, string>();
    Object.defineProperty(window, "localStorage", { configurable: true, value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    } });
    const { presentationLocalStorage } = await import("../shell/presentation-storage");
    const storage = presentationLocalStorage();
    storage?.setItem("chat-delivery", firstOutcome === "forced-steer" || firstOutcome === "queue-with-new-stage" ? "queue" : "steer");
    const model = (name: string): ChatModel => ({ selection: { providerId: "test", modelId: name }, provider: "Test", name });
    const a = model("A"), b = model("B"), c = model("C");
    const calls: Array<{ model: unknown; delivery: unknown }> = [];
    const first = deferred<Awaited<ReturnType<ChatApiClient["prompt"]>>>();
    let parent: Parameters<ChatApiClient["stream"]>[2] | undefined;
    const api = {
      status: async () => [{ agent: { id: "test", name: "Test", login: TEST_LOGIN }, availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: ["models", "steering"] } } }],
      conversations: async () => [{ ...conversation("one"), status: "running" }], commands: async () => [], models: async () => [a, b, c], modes: async () => [],
      snapshot: async () => ({ ...snapshot("one"), configuration: { model: a.selection }, conversation: { ...conversation("one"), status: "running" } }),
      prompt: async (_id: string, _request: string, _text: string, selection: unknown, _mode: unknown, _variant: unknown, _attachments: unknown, delivery: unknown) => {
        calls.push({ model: selection, delivery });
        return calls.length === 1 ? first.promise : { messageId: `queued-${calls.length}`, pending: true, delivery: "queue", configuration: { model: selection } };
      },
      stream: (_id: string, _cursor: string, handlers: Parameters<ChatApiClient["stream"]>[2]) => { parent = handlers; return { close() {} }; }, inventoryStream: () => ({ close() {} }), attachmentUrl: (id: string) => `/api/chat/attachments/${id}`,
    } as unknown as ChatApiClient;
    const { initChat } = await import(`./ui.ts?staged-steer=${firstOutcome}-${Date.now()}`);
    initChat(api);
    try {
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      await waitUntil(() => !input.disabled && document.querySelector('[data-model-value="test/B"]') !== null);
      const stage = (name: string) => document.querySelector(`[data-model-value="test/${name}"]`)!.dispatchEvent(new window.Event("click", { bubbles: true }));
      const submit = (text: string, queue = false) => {
        input.value = text;
        input.dispatchEvent(new window.Event("input", { bubbles: true }));
        const form = document.querySelector<HTMLFormElement>("#chat-composer")!;
        const send = () => { form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); };
        if (queue) {
          form.requestSubmit = send;
          input.dispatchEvent(Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter", altKey: true }));
        } else send();
      };
      const scope = document.querySelector<HTMLElement>("#chat-configuration-scope")!;
      const trigger = document.querySelector<HTMLButtonElement>("#chat-configuration-trigger")!;
      expect(scope.hidden).toBe(true);
      stage("B");
      expect(scope.hidden).toBe(false);
      expect(scope.textContent).toBe("Steers keep the active turn’s settings. Changes apply to queued or new turns.");
      expect(trigger.getAttribute("aria-label")).toContain("Next turn. Model: B");
      expect(document.querySelector("#chat-send")!.getAttribute("aria-describedby")).toBe("chat-send-help chat-configuration-scope");
      submit("First");
      await waitUntil(() => calls.length === 1);
      expect(calls[0]!.model).toEqual(b.selection);
      if (firstOutcome === "queue-with-new-stage") stage("C");
      if (firstOutcome === "unknown") {
        const { ChatTransportError } = await import("./client");
        first.reject(new ChatTransportError("Operation outcome unknown", 409, "operation_outcome_unknown"));
      } else if (firstOutcome === "rejected") first.reject(new Error("Steer refused"));
      else first.resolve({ messageId: "first", pending: true, delivery: firstOutcome === "queue-with-new-stage" ? "queue" : "steer", configuration: { model: firstOutcome === "queue-with-new-stage" ? b.selection : a.selection } });
      await waitUntil(() => firstOutcome === "rejected"
        ? document.querySelector("#chat-composer-error")!.textContent!.includes("Draft restored")
        : firstOutcome === "unknown" ? document.querySelector("#chat-action-feedback")!.textContent!.includes("unconfirmed")
        : document.querySelector("#chat-queue")!.textContent!.includes("First"));
      const next = firstOutcome === "queue-with-new-stage" ? c : b;
      expect(document.querySelector(`[data-model-value="test/${next.name}"]`)!.getAttribute("aria-pressed")).toBe("true");
      expect(scope.hidden).toBe(false);
      storage?.setItem("chat-delivery", "queue");
      submit("Next queued work", true);
      await waitUntil(() => calls.length === 2);
      expect(calls[1]).toEqual({ model: next.selection, delivery: "queue" });
      await waitUntil(() => document.querySelector("#chat-queue")!.textContent!.includes("Next queued work"));
      // A queue consumes that stage once: a later authoritative config is
      // visible, not masked forever by the just-submitted staged selection.
      parent!.event({ type: "conversation.configuration", generation: "g", sequence: 1, conversationId: "one", configuration: { model: a.selection } }, "cursor-one-1");
      expect(document.querySelector('[data-model-value="test/A"]')!.getAttribute("aria-pressed")).toBe("true");
      expect(scope.hidden).toBe(true);
      expect(document.querySelector("#chat-send")!.getAttribute("aria-describedby")).toBe("chat-send-help");
      submit("Third queued work", true);
      await waitUntil(() => calls.length === 3);
      expect(calls[2]).toEqual({ model: a.selection, delivery: "queue" });
    } finally {
      storage?.removeItem("chat-delivery");
      window.dispatchEvent(new window.Event("pagehide"));
    }
  });

  for (const scenario of ["mode", "reasoning", "unknown", "idle", "unsupported"] as const) test(`configuration scope explains ${scenario} without inventing active settings`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const model: ChatModel = { selection: { providerId: "test", modelId: "model" }, provider: "Test", name: "Model", variants: ["low", "high"] };
    const configuration = scenario === "unknown" ? {} : { model: model.selection, mode: "build", variant: "low" };
    const status = scenario === "idle" ? "idle" : "running";
    let parent: Parameters<ChatApiClient["stream"]>[2] | undefined;
    const api = {
      status: async () => [{ agent: { id: "test", name: "Test", login: TEST_LOGIN }, availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: ["models", "modes", "variants", ...(scenario === "unsupported" ? [] : ["steering"])] } } }],
      conversations: async () => [{ ...conversation("one"), status }], commands: async () => [], models: async () => [model],
      modes: async () => [{ name: "build", description: "Build" }, { name: "plan", description: "Plan" }],
      snapshot: async () => ({ ...snapshot("one"), configuration, conversation: { ...conversation("one"), status } }),
      stream: (_id: string, _cursor: string, handlers: Parameters<ChatApiClient["stream"]>[2]) => { parent = handlers; return { close() {} }; },
      inventoryStream: () => ({ close() {} }), attachmentUrl: () => "",
    } as unknown as ChatApiClient;
    const { initChat } = await import(`./ui.ts?configuration-scope=${scenario}-${Date.now()}`);
    initChat(api);
    try {
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      await waitUntil(() => !input.disabled && !!parent);
      const scope = document.querySelector<HTMLElement>("#chat-configuration-scope")!;
      const trigger = document.querySelector<HTMLButtonElement>("#chat-configuration-trigger")!;
      expect(scope.hidden).toBe(true);
      const control = document.querySelector<HTMLSelectElement>(scenario === "reasoning" ? "#chat-configuration-variant" : "#chat-configuration-mode")!;
      // Linkedom exposes select.value as read-only, unlike a browser.
      Object.defineProperty(control, "value", { configurable: true, value: scenario === "reasoning" ? "high" : "plan" });
      control.dispatchEvent(new window.Event("change", { bubbles: true }));
      const steering = scenario !== "idle" && scenario !== "unsupported";
      expect(scope.hidden).toBe(!steering);
      expect(trigger.getAttribute("aria-label")!.includes("Next turn")).toBe(steering);
      expect(trigger.getAttribute("aria-label")).toContain(scenario === "reasoning" ? "Reasoning: High" : "Mode: Plan");
      if (scenario === "unknown") {
        expect(trigger.getAttribute("aria-label")).toContain("Model: chosen by Test");
        expect(scope.textContent).not.toContain("Build");
      }
      // A remote equal configuration hides the extra explanation without
      // clearing the local choice or implying it retargeted a running turn.
      parent!.event({ type: "conversation.configuration", generation: "g", sequence: 1, conversationId: "one", configuration: { ...configuration, ...(scenario === "reasoning" ? { variant: "high" } : { mode: "plan" }) } }, "cursor-one-1");
      expect(scope.hidden).toBe(true);
      parent!.event({ type: "conversation.status", generation: "g", sequence: 2, conversationId: "one", status: "completed" }, "cursor-one-2");
      await waitUntil(() => !trigger.getAttribute("aria-label")!.includes("Next turn"));
      expect(trigger.getAttribute("aria-label")).not.toContain("Next turn");
      expect(trigger.getAttribute("aria-label")).toContain(scenario === "reasoning" ? "Reasoning: High" : "Mode: Plan");
    } finally { window.dispatchEvent(new window.Event("pagehide")); }
  });

  for (const scenario of ["held", "absent", "failed-read", "incomplete-read", "edit", "steer", "queue", "delivered-code", "early-terminal", "read-terminal", "switched", "read-switched", "withdrawal-retry"] as const) {
    const name = `pending refusal reconciles ${scenario}`;
    test(name, async () => {
      if (process.env.UATU_PENDING_REFUSAL_CASE !== "1") {
        const child = Bun.spawn({ cmd: [process.execPath, "test", import.meta.path, "-t", `${name}$`], env: { ...process.env, UATU_PENDING_REFUSAL_CASE: "1" }, stdout: "pipe", stderr: "pipe" });
        const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        expect(code, `${stdout}\n${stderr}`).toBe(0);
        return;
      }
      const { document, window } = parseHTML(html);
      installDomGlobals(document, window);
      document.documentElement.setAttribute("data-ui-mode", "desktop");
      document.documentElement.setAttribute("data-chat-panel", "open");
      stubConversationSelect(document);
      const { ChatApiClient } = await import("./client");
      const response = deferred<Response>(), recovery = deferred<ConversationSnapshot>();
      const retry = scenario === "withdrawal-retry";
      const action = retry ? "remove" : ["edit", "steer", "queue"].includes(scenario) ? scenario : "send-now";
      const entry = { id: "native-original", text: "Still owned pending input", queuedAt: 1, delivery: scenario === "queue" || retry ? "steer" as const : "queue" as const, paused: true as const };
      let mutations = 0, reads = 0;
      const requests: string[] = [];
      const transport = new ChatApiClient(async (url) => {
        mutations++; requests.push(String(url));
        if (retry && mutations === 1) return Response.json({ error: "Withdrawal unknown", code: "steer-withdrawal-unconfirmed" }, { status: 409 });
        return response.promise;
      });
      let events: Parameters<ChatApiClient["stream"]>[2];
      const api = {
        status: async () => [{ agent: { id: "test", name: "Test", login: TEST_LOGIN }, availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: ["steering", "send-now"] } } }],
        conversations: async () => [conversation("one"), conversation("two")], commands: async () => [], models: async () => [], modes: async () => [],
        snapshot: async (id: string) => {
          reads++;
          if (id === "two") return { ...snapshot(id), queued: [{ ...entry, text: "Other pending input" }] };
          if (retry && mutations === 1) return { ...snapshot(id), queued: [] };
          return mutations ? recovery.promise : { ...snapshot(id), conversation: { ...conversation(id), status: scenario === "steer" ? "running" : "idle" }, queued: [entry] };
        },
        sendNow: transport.sendNow.bind(transport), removeQueued: transport.removeQueued.bind(transport), changeDelivery: transport.changeDelivery.bind(transport),
        stream: (_id: string, _cursor: string, handlers: typeof events) => { events = handlers; return { close() {} }; }, inventoryStream: () => ({ close() {} }), attachmentUrl: () => "",
      } as unknown as ChatApiClient;
      const { initChat } = await import(`./ui.ts?pending-refusal=${scenario}-${Date.now()}`);
      initChat(api);
      try {
        const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
        await waitUntil(() => !!document.querySelector(`[data-queue-${action}="native-original"]`));
        input.value = "Private draft";
        const click = () => {
          const target = document.querySelector<HTMLButtonElement>(`[data-queue-${action}="native-original"]`)!;
          target.dispatchEvent(new window.Event("click", { bubbles: true }));
          return target;
        };
        if (retry) {
          click();
          await waitUntil(() => document.querySelector('[data-queue-remove="native-original"]')?.textContent === "Retry withdrawal" && !document.querySelector<HTMLButtonElement>('[data-queue-remove="native-original"]')!.disabled);
        }
        const before = reads, expectedMutations = retry ? 2 : 1;
        const target = click();
        await waitUntil(() => mutations === expectedMutations);
        const terminal = () => events!.event({ type: "conversation.queue", generation: "g", sequence: 1, conversationId: "one", queued: [], change: { kind: "delivered", messageId: entry.id } }, "cursor-terminal");
        const switchConversation = async () => {
          const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
          select.value = "two"; select.dispatchEvent(new window.Event("change", { bubbles: true }));
          await waitUntil(() => !!document.querySelector('[data-chat-queued-id="native-original"]')?.textContent?.includes("Other pending input"));
          input.value = "Other draft";
        };
        if (scenario === "early-terminal") terminal();
        if (scenario === "switched") await switchConversation();
        response.resolve(Response.json({ error: "Send now is unavailable while a turn is running", ...(scenario === "delivered-code" ? { code: "steer-already-delivered" } : {}) }, { status: 409 }));
        const noRead = ["delivered-code", "early-terminal", "switched"].includes(scenario);
        if (!noRead) {
          await waitUntil(() => reads === before + 1);
          await flush();
          expect(target.disabled).toBe(true);
          document.querySelector(`[data-queue-${action}="native-original"]`)?.dispatchEvent(new window.Event("click", { bubbles: true }));
          expect(mutations).toBe(expectedMutations);
          if (scenario === "read-terminal") terminal();
          if (scenario === "read-switched") await switchConversation();
          if (scenario === "failed-read") recovery.reject(new Error("Read unavailable"));
          else recovery.resolve({ ...snapshot("one"), ...(scenario === "incomplete-read" ? {} : { queued: scenario === "absent" || retry ? [] : [entry] }) });
        }
        await waitUntil(() => !target.disabled);
        await flush();
        const switched = scenario === "switched" || scenario === "read-switched";
        const departed = ["absent", "delivered-code", "early-terminal", "read-terminal"].includes(scenario);
        const row = document.querySelector('[data-chat-queued-id="native-original"]');
        expect(!!row).toBe(!departed);
        expect(input.value).toBe(switched ? "Other draft" : "Private draft");
        expect(mutations).toBe(expectedMutations);
        if (switched) {
          expect(row!.textContent).toContain("Other pending input");
          expect(document.querySelector("#chat-composer-error")!.textContent).toBe("");
          expect(document.querySelector("#chat-state")!.textContent).not.toContain("unavailable");
        } else if (scenario !== "early-terminal") {
          expect(document.querySelector("#chat-composer-error")!.textContent).toContain(scenario === "delivered-code" ? "already delivered" : "unavailable");
          if (!departed) {
            expect(document.querySelector<HTMLButtonElement>('[data-queue-remove="native-original"]')!.disabled).toBe(false);
            if (retry) {
              expect(requests[1]).toBe(requests[0]);
              expect(document.querySelector('[data-queue-remove="native-original"]')!.textContent).toBe("Retry withdrawal");
              expect(document.querySelector('[data-queue-edit="native-original"]')).toBeNull();
            } else expect(document.querySelector<HTMLButtonElement>('[data-queue-edit="native-original"]')!.disabled).toBe(false);
          }
          if (scenario === "failed-read" || scenario === "incomplete-read") expect(document.querySelector("#chat-composer-error")!.textContent).toContain("could not be checked");
          // Routine stream/status paints must not erase the refusal.
          events!.event({ type: "conversation.status", generation: "g", sequence: scenario === "read-terminal" ? 2 : 1, conversationId: "one", status: "idle" }, "cursor-status");
          await flush();
          expect(document.querySelector("#chat-composer-error")!.textContent).toContain(scenario === "delivered-code" ? "already delivered" : "unavailable");
        }
      } finally { window.dispatchEvent(new window.Event("pagehide")); }
    });
  }

  for (const failure of ["typed", "network", "server", "missing-ack"] as const) for (const terminal of ["none", "removed", "delivered"] as const) for (const switched of [false, true]) for (const action of ["remove", "edit", "queue"] as const) {
    if (terminal !== "none" && action !== "remove") continue;
    const name = `unconfirmed withdrawal on ${action} ${switched ? "cannot affect a newly selected conversation" : "retains input and retries withdrawal only"}${terminal === "none" ? "" : ` after early ${terminal}`}${failure === "typed" ? "" : ` after ${failure} failure`}`;
    test(name, async () => {
    // Chat intentionally survives pagehide. Keep its pending renders and save
    // timers from writing through the next case's global DOM/storage fixture.
    if (process.env.UATU_WITHDRAWAL_UI_CASE !== "1") {
      const child = Bun.spawn({
        cmd: [process.execPath, "test", import.meta.path, "-t", `${name}$`],
        env: { ...process.env, UATU_WITHDRAWAL_UI_CASE: "1" },
        stdout: "pipe", stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
      return;
    }
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const { ChatApiClient } = await import("./client");
    let mutations = 0, reads = 0;
    const response = deferred<Response>();
    const retryResponse = deferred<Response>();
    const requests: Array<{ url: string; method?: string }> = [];
    let parent: Parameters<ChatApiClient["stream"]>[2] | undefined;
    const transport = new ChatApiClient(async (url, init) => {
      mutations++;
      requests.push({ url: String(url), method: init?.method });
      return mutations === 1 ? response.promise : retryResponse.promise;
    });
    const api = {
      status: async () => [{ agent: { id: "test", name: "Test", login: TEST_LOGIN }, availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: ["steering", "send-now"] } } }],
      conversations: async () => [conversation("one"), conversation("two")], commands: async () => [], models: async () => [], modes: async () => [],
      snapshot: async (id: string) => { reads++; return { ...snapshot(id), queued: mutations === 1 && id === "one" ? [] : [{ id: "pending", text: id === "one" ? "Original pending input" : "Other conversation input", queuedAt: 1, delivery: "steer" }] }; },
      removeQueued: transport.removeQueued.bind(transport), changeDelivery: transport.changeDelivery.bind(transport),
      stream: (_id: string, _cursor: string, handlers: Parameters<ChatApiClient["stream"]>[2]) => { parent = handlers; return { close() {} }; }, inventoryStream: () => ({ close() {} }), attachmentUrl: () => "",
    } as unknown as ChatApiClient;
    const { initChat } = await import(`./ui.ts?withdrawal=${action}-${switched}-${Date.now()}`);
    initChat(api);
    try {
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      await waitUntil(() => !input.disabled && !!document.querySelector(`[data-queue-${action}="pending"]`));
      const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
      if (select.value !== "one") {
        select.value = "one";
        select.dispatchEvent(new window.Event("change", { bubbles: true }));
        await waitUntil(() => !!document.querySelector('[data-chat-queued-id="pending"]')?.textContent?.includes("Original pending input"));
      }
      input.value = "Draft typed meanwhile";
      const before = reads;
      const target = document.querySelector<HTMLButtonElement>(`[data-queue-${action}="pending"]`)!;
      target.dispatchEvent(new window.Event("click", { bubbles: true }));
      await waitUntil(() => mutations === 1);
      if (terminal !== "none") {
        parent!.event({ type: "conversation.queue", generation: "g", sequence: 1, conversationId: "one", queued: [], change: { kind: terminal, messageId: "pending" } }, "cursor-one-1");
        if (terminal === "delivered") parent!.event({ type: "item.upsert", generation: "g", sequence: 2, conversationId: "one", item: { id: "message:pending", type: "user_message", text: "Original pending input", createdAt: 2 } }, "cursor-one-2");
        await waitUntil(() => !document.querySelector('[data-chat-queued-id="pending"]'));
      }
      if (switched) {
        const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
        select.value = "two";
        select.dispatchEvent(new window.Event("change", { bubbles: true }));
        await waitUntil(() => !!document.querySelector('[data-chat-queued-id="pending"]')?.textContent?.includes("Other conversation input"));
        input.value = "Other conversation draft";
      }
      if (failure === "network") response.reject(new TypeError("Failed to fetch"));
      else if (failure === "missing-ack") response.resolve(Response.json({}));
      else if (failure === "server") response.resolve(Response.json({ error: "Bad gateway" }, { status: 502 }));
      else response.resolve(Response.json({ error: "the agent has not confirmed the withdrawal", code: "steer-withdrawal-unconfirmed" }, { status: 409 }));
      if (terminal !== "none") {
        await waitUntil(() => !target.disabled);
        // Flush the response and any follow-on snapshot render, not a fixed
        // elapsed-time guess, before checking for a resurrected dock entry.
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        expect(!!document.querySelector('[data-chat-queued-id="pending"]')).toBe(switched);
        expect(document.querySelector("#chat-action-feedback")!.textContent).not.toContain("withdrawal");
        expect(reads).toBe(before + (switched ? 1 : 0));
        expect(input.value).toBe(switched ? "Other conversation draft" : "Draft typed meanwhile");
        if (terminal === "delivered" && !switched) expect(document.querySelector("#chat-items")!.textContent).toContain("Original pending input");
        expect(mutations).toBe(1);
        expect(requests.map(request => request.method)).toEqual(["DELETE"]);
        return;
      }
      if (switched) {
        await waitUntil(() => !target.disabled);
        expect(document.querySelector('[data-chat-queued-id="pending"]')!.textContent).toContain("Other conversation input");
        expect(!!document.querySelector('[data-queue-remove="pending"]')).toBe(true);
        expect(input.value).toBe("Other conversation draft");
        expect(document.querySelector("#chat-action-feedback")!.textContent).not.toContain("withdrawal");
        expect(mutations).toBe(1);
        return;
      }
      await waitUntil(() => document.querySelector("#chat-action-feedback")!.textContent!.includes("withdrawal still unconfirmed"));
      await waitUntil(() => document.querySelector('[data-queue-remove="pending"]')?.textContent === "Retry withdrawal");
      expect(reads).toBe(before + 1);
      expect(document.querySelector('[data-chat-queued-id="pending"]')!.textContent).toContain("Original pending input");
      expect(input.value).toBe("Draft typed meanwhile");
      expect(!!document.querySelector('[data-queue-remove="pending"]')).toBe(true);
      expect(!!document.querySelector('[data-queue-edit="pending"]')).toBe(false);
      expect(!!document.querySelector('[data-queue-queue="pending"]')).toBe(false);
      expect(mutations).toBe(1);
      const retry = document.querySelector<HTMLButtonElement>('[data-queue-remove="pending"]')!;
      expect(retry.disabled).toBe(false);
      retry.dispatchEvent(new window.Event("click", { bubbles: true }));
      retry.dispatchEvent(new window.Event("click", { bubbles: true }));
      await waitUntil(() => mutations === 2);
      expect(requests.map(request => request.method)).toEqual([action === "queue" ? "PATCH" : "DELETE", "DELETE"]);
      expect(requests[1]!.url).toBe(requests[0]!.url);
      expect(input.value).toBe("Draft typed meanwhile");
      if (action === "queue") {
        retryResponse.resolve(Response.json({ error: "the message was already delivered", code: "steer-already-delivered" }, { status: 409 }));
        await waitUntil(() => document.querySelector("#chat-composer-error")!.textContent!.includes("already delivered"));
        parent!.event({ type: "item.upsert", generation: "g", sequence: 1, conversationId: "one", item: { id: "message:pending", type: "user_message", text: "Original pending input", createdAt: 2 } }, "cursor-one-1");
      } else {
        retryResponse.resolve(Response.json({ removed: true }));
        parent!.event({ type: "conversation.queue", generation: "g", sequence: 1, conversationId: "one", queued: [], change: { kind: "removed", messageId: "pending" } }, "cursor-one-1");
      }
      await waitUntil(() => !document.querySelector('[data-chat-queued-id="pending"]'));
      expect(input.value).toBe("Draft typed meanwhile");
      expect(mutations).toBe(2);
      await waitUntil(() => !document.querySelector("#chat-action-feedback")!.textContent!.includes("withdrawal still unconfirmed"));
    } finally { window.dispatchEvent(new window.Event("pagehide")); }
    });
  }

  for (const outcome of ["read-unavailable", "converted", "same-text-other-submission", "legacy-no-submission", "converted-unconfirmed", "refused-400", "refused-409", "programmer-error", "admission-unknown"] as const) {
    const name = `lost withdrawal recovery distinguishes ${outcome}`;
    test(name, async () => {
      if (process.env.UATU_WITHDRAWAL_UI_CASE !== "1") {
        const child = Bun.spawn({ cmd: [process.execPath, "test", import.meta.path, "-t", `${name}$`], env: { ...process.env, UATU_WITHDRAWAL_UI_CASE: "1" }, stdout: "pipe", stderr: "pipe" });
        const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        expect(code, `${stdout}\n${stderr}`).toBe(0);
        return;
      }
      const { document, window } = parseHTML(html);
      installDomGlobals(document, window);
      document.documentElement.setAttribute("data-ui-mode", "desktop");
      document.documentElement.setAttribute("data-chat-panel", "open");
      stubConversationSelect(document);
      const { ChatApiClient } = await import("./client");
      const admission = outcome === "admission-unknown";
      const original = { id: "native-original", submissionId: outcome === "legacy-no-submission" ? undefined : "logical-original", text: "Original pending input", queuedAt: 1, delivery: admission ? "queue" as const : "steer" as const };
      const replacement = { ...original, id: "held-new", delivery: "queue" as const,
        submissionId: outcome === "same-text-other-submission" ? "logical-other" : original.submissionId,
        ...(outcome === "converted-unconfirmed" ? { unconfirmed: true as const } : {}) };
      let mutations = 0, reads = 0;
      const response = deferred<Response>();
      const recovery = deferred<ConversationSnapshot>();
      const transport = new ChatApiClient(async () => { mutations++; return response.promise; });
      const models: ChatModel[] = ["A", "B"].map(name => ({ selection: { providerId: "test", modelId: name }, provider: "Test", name, imageInput: true }));
      const api = {
        status: async () => [{ agent: { id: "test", name: "Test", login: TEST_LOGIN }, availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: ["steering", "send-now", "models", "attachments"] } } }],
        conversations: async () => [{ ...conversation("one"), status: "running" }], commands: async () => [], models: async () => models, modes: async () => [],
        snapshot: async () => { reads++; return mutations ? recovery.promise : { ...snapshot("one"), conversation: { ...conversation("one"), status: "running" }, queued: [original] }; },
        removeQueued: outcome === "programmer-error" ? async () => { throw new Error("Local programmer failure"); } : transport.removeQueued.bind(transport),
        changeDelivery: transport.changeDelivery.bind(transport), stream: () => ({ close() {} }), inventoryStream: () => ({ close() {} }), attachmentUrl: () => "",
        uploadAttachment: async () => ({ id: "private-attachment", mimeType: "image/png", sizeBytes: 3 }),
      } as unknown as ChatApiClient;
      const { initChat } = await import(`./ui.ts?withdrawal-recovery=${outcome}-${Date.now()}`);
      initChat(api);
      try {
        const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
        const action = admission ? "steer" : "remove";
        await waitUntil(() => !!document.querySelector(`[data-queue-${action}="native-original"]`));
        input.value = "New private draft";
        const before = reads;
        const target = document.querySelector<HTMLButtonElement>(`[data-queue-${action}="native-original"]`)!;
        target.dispatchEvent(new window.Event("click", { bubbles: true }));
        await waitUntil(() => !!document.querySelector('[data-model-value="test/B"]'));
        document.querySelector('[data-model-value="test/B"]')!.dispatchEvent(new window.Event("click", { bubbles: true }));
        chooseFiles(document.querySelector<HTMLInputElement>("#chat-attach-input")!, [new File(["new"], "private-new.png", { type: "image/png" })]);
        await waitUntil(() => document.querySelector("#chat-attachments")!.textContent!.includes("private-new.png"));
        if (outcome === "programmer-error") {
          await waitUntil(() => document.querySelector("#chat-state")!.textContent!.includes("Local programmer failure"));
          expect(reads).toBe(before);
          expect(mutations).toBe(0);
        } else if (outcome.startsWith("refused")) {
          response.resolve(Response.json({ error: "Definite refusal" }, { status: outcome === "refused-400" ? 400 : 409 }));
          if (outcome === "refused-409") {
            await waitUntil(() => reads === before + 1);
            recovery.resolve({ ...snapshot("one"), queued: [original] });
            await waitUntil(() => document.querySelector("#chat-composer-error")!.textContent!.includes("Definite refusal"));
            expect(document.querySelector('[data-chat-queued-id="native-original"]')).not.toBeNull();
          } else await waitUntil(() => document.querySelector("#chat-state")!.textContent!.includes("Definite refusal"));
          expect(reads).toBe(before + (outcome === "refused-409" ? 1 : 0));
        } else {
          response.reject(new TypeError("Failed to fetch"));
          await waitUntil(() => reads === before + 1);
          await flush();
          // The read is still pending: both the original target and any fresh
          // Retry button must remain fenced, including synthetic double clicks.
          target.dispatchEvent(new window.Event("click", { bubbles: true }));
          const retry = document.querySelector<HTMLButtonElement>('[data-queue-remove="native-original"]');
          if (retry) { expect(retry.disabled).toBe(true); retry.dispatchEvent(new window.Event("click", { bubbles: true })); }
          expect(mutations).toBe(1);
          if (outcome === "read-unavailable") recovery.reject(new Error("Read unavailable"));
          else recovery.resolve({ ...snapshot("one"), queued: admission ? [{ ...original, unconfirmed: true }] : [replacement] });
          await waitUntil(() => !target.disabled);
          await flush();
          if (outcome === "converted") {
            expect(document.querySelector('[data-chat-queued-id="native-original"]')).toBeNull();
            expect(document.querySelector('[data-queue-remove="held-new"]')?.textContent).toBe("Remove");
            expect(document.querySelector("#chat-action-feedback")!.textContent).not.toContain("withdrawal still unconfirmed");
          } else if (admission) {
            expect(document.querySelectorAll('[data-chat-queued-id="native-original"] button')).toHaveLength(0);
            expect(document.querySelector("#chat-action-feedback")!.textContent).not.toContain("withdrawal");
          } else {
            expect(document.querySelector('[data-queue-remove="native-original"]')?.textContent).toBe("Retry withdrawal");
            expect(document.querySelector('[data-queue-edit="native-original"]')).toBeNull();
            expect(document.querySelector('[data-queue-queue="native-original"]')).toBeNull();
            if (outcome === "read-unavailable") expect(document.querySelector("#chat-action-feedback")!.textContent).toContain("Status check unavailable");
          }
          expect(reads).toBe(before + 1);
        }
        expect(document.querySelector("#chat-action-feedback")!.textContent).not.toContain("Draft restored");
        expect(input.value).toBe("New private draft");
        expect(document.querySelector("#chat-attachments")!.textContent).toContain("private-new.png");
        expect(document.querySelector('[data-model-value="test/B"]')!.getAttribute("aria-pressed")).toBe("true");
        if (outcome.startsWith("refused") || outcome === "programmer-error") expect(document.querySelector("#chat-action-feedback")!.textContent).not.toContain("withdrawal");
      } finally { window.dispatchEvent(new window.Event("pagehide")); }
    });
  }

  test("unrelated Remove and a later accepted steer cannot resolve an earlier unknown background operation", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    let prompts = 0, removes = 0;
    let parent: { event(event: unknown, cursor: string): void } | undefined;
    const api = {
      status: async () => [{ agent: { id: "test", name: "Test", login: TEST_LOGIN }, availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: ["steering", "send-now", "background-blocking-work"] } } }],
      conversations: async () => [{ ...conversation("one"), status: "running" }], commands: async () => [], models: async () => [], modes: async () => [],
      snapshot: async () => ({ ...snapshot("one"), conversation: { ...conversation("one"), status: "running" }, queued: [{ id: "unrelated", requestId: "held", text: "Unrelated held work", queuedAt: 1, delivery: "queue" }] }),
      prompt: async () => ({ messageId: `accepted-${++prompts}`, pending: true, delivery: "steer", configuration: {}, automaticBackground: prompts === 1 ? "unknown" : "accepted" }),
      removeQueued: async () => { removes++; return { removed: true }; },
      stream: (_id: string, _cursor: string, handlers: { event(event: unknown, cursor: string): void }) => { parent = handlers; return { close() {} }; },
      inventoryStream: () => ({ close() {} }), attachmentUrl: (id: string) => `/api/chat/attachments/${id}`,
    } as unknown as ChatApiClient;
    const { initChat } = await import(`./ui.ts?unrelated-outcome-ui=${Date.now()}`);
    initChat(api);
    try {
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      await waitUntil(() => !input.disabled && document.querySelector("[data-queue-remove]") !== null);
      const submit = (text: string) => {
        input.value = text;
        input.dispatchEvent(new window.Event("input", { bubbles: true }));
        document.querySelector("#chat-composer")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      };
      const feedback = document.querySelector<HTMLElement>("#chat-action-feedback")!;
      submit("First steer");
      await waitUntil(() => feedback.textContent!.includes("Status checked; automatic backgrounding still unconfirmed"));
      expect(feedback.textContent).toContain('Steer “First steer”');
      const remove = document.querySelector<HTMLButtonElement>('[data-queue-remove="unrelated"]')!;
      remove.dispatchEvent(new window.Event("click", { bubbles: true }));
      await waitUntil(() => removes === 1 && !remove.disabled);
      expect(feedback.hidden).toBe(false);
      expect(feedback.textContent).toContain("automatic backgrounding still unconfirmed");
      submit("Another steer");
      await waitUntil(() => prompts === 2 && document.querySelector("#chat-queue")!.textContent!.includes("Another steer"));
      expect(feedback.textContent).not.toContain("acknowledged");
      parent!.event({ type: "conversation.status", generation: "g", sequence: 1, conversationId: "one", status: "completed" }, "cursor-one-1");
      await waitUntil(() => document.querySelector<HTMLButtonElement>("#chat-stop")!.disabled);
      expect(feedback.textContent).toContain("automatic backgrounding still unconfirmed");
      expect(feedback.textContent).toContain('Steer “First steer”');
      expect(removes).toBe(1);
    } finally { window.dispatchEvent(new window.Event("pagehide")); }
  });

  test("primary-unknown input reconciles read-only without restoring a resubmittable failed draft", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
    let selected = "";
    Object.defineProperty(select, "value", { configurable: true, get: () => selected, set: value => { selected = String(value); } });
    let calls = 0, pendingRequest: string | undefined, readsAfterUnknown = 0;
    const { ChatTransportError } = await import("./client");
    const api = {
      status: async () => [{ agent: { id: "test", name: "Test", login: TEST_LOGIN }, availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: ["steering", "send-now", "background-blocking-work"] } } }],
      conversations: async () => [conversation("one"), conversation("two")], commands: async () => [], models: async () => [], modes: async () => [],
      snapshot: async (id: string) => {
        if (pendingRequest) readsAfterUnknown++;
        return { ...snapshot(id), queued: id === "one" && pendingRequest ? [{ id: "native", requestId: pendingRequest, text: "Keep this input", queuedAt: 1, delivery: "steer", paused: true, unconfirmed: true }] : [] };
      },
      prompt: async (_id: string, requestId: string) => { calls++; pendingRequest = requestId; throw new ChatTransportError("Operation outcome unknown", 409, "operation_outcome_unknown"); },
      stream: () => ({ close() {} }), inventoryStream: () => ({ close() {} }), attachmentUrl: (id: string) => `/api/chat/attachments/${id}`,
    } as unknown as ChatApiClient;
    const { initChat } = await import(`./ui.ts?unknown-input-ui=${Date.now()}`);
    initChat(api);
    try {
      await waitUntil(() => select.querySelector('option[value="one"]') !== null);
      select.value = "one"; select.dispatchEvent(new window.Event("change", { bubbles: true }));
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      await waitUntil(() => !input.disabled);
      input.value = "Keep this input";
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
      document.querySelector("#chat-composer")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await waitUntil(() => calls === 1 && readsAfterUnknown > 0, () => `calls=${calls}, recovery reads=${readsAfterUnknown}`);
      expect(input.value).toBe("");
      expect(document.querySelector("#chat-action-feedback")?.textContent).toContain("unconfirmed");
      expect(document.querySelector("#chat-composer-error")?.textContent).not.toContain("Draft restored");
      await waitUntil(() => document.querySelector("#chat-queue")?.textContent?.includes("Keep this input") === true);
      expect(document.querySelectorAll('#chat-queue [data-chat-queued-id="native"] button')).toHaveLength(0);
      window.dispatchEvent(new window.Event("online"));
      await Promise.resolve();
      expect(calls).toBe(1);
    } finally { window.dispatchEvent(new window.Event("pagehide")); }
  });

  test("dispatches local history operations and keeps composer state private and recoverable", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    const conversationSelect = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
    let selectedConversation = "";
    Object.defineProperty(conversationSelect, "value", {
      configurable: true,
      get: () => selectedConversation,
      set: value => { selectedConversation = String(value); },
    });

    const undoResults: Array<Promise<ReversibleHistoryResult>> = [];
    const redoResults: Array<Promise<ReversibleHistoryResult>> = [];
    const revertResults: Array<Promise<ReversibleHistoryResult>> = [];
    const restoreResults: Array<Promise<ReversibleHistoryResult>> = [];
    const commandResults: Array<() => Promise<ChatCommand[]>> = [async () => { throw new Error("inventory unavailable"); }];
    const snapshotResults: Array<() => Promise<ConversationSnapshot>> = [];
    const prompts: Array<{ conversationId: string; text: string; attachments?: unknown[] }> = [];
    const snapshotDrafts: string[] = [];
    const undoRequestIds: string[] = [];
    const targetedCalls: Array<{ operation: "revert" | "restore"; conversationId: string; messageId: string; requestId: string }> = [];
    const streamFailures: Error[] = [];
    const uploadResults: Array<Promise<{ id: string; mimeType: string; sizeBytes: number }>> = [];
    const streams: Array<{
      conversationId: string;
      closed: boolean;
      resync(): void;
    }> = [];
    const localCommands: ChatCommand[] = [
      { name: "undo", description: "Undo", argumentHint: "", kind: "local-operation" },
      { name: "redo", description: "Redo", argumentHint: "", kind: "local-operation" },
    ];
    const api = {
      status: async () => ([{
        agent: { id: "test", name: "Test", login: TEST_LOGIN },
        availability: {
          state: "ready",
          version: "test",
          agent: { id: "test", name: "Test", capabilities: ["reversible-history", "attachments"] },
        },
      }]),
      conversations: async () => [conversation("one"), conversation("two")],
      commands: async () => await (commandResults.shift() ?? (async () => localCommands))(),
      snapshot: async (id: string) => {
        snapshotDrafts.push(document.querySelector<HTMLTextAreaElement>("#chat-input")?.value ?? "");
        return await (snapshotResults.shift() ?? (async () => snapshot(id)))();
      },
      stream: (conversationId: string, _cursor: string, handlers: Parameters<ChatApiClient["stream"]>[2]) => {
        const failure = streamFailures.shift();
        if (failure) throw failure;
        const entry = {
          conversationId,
          closed: false,
          resync() {
            entry.closed = true;
            handlers.resync();
          },
        };
        streams.push(entry);
        return { close() { entry.closed = true; } };
      },
      inventoryStream: () => ({ close() {} }),
      attachmentUrl: (id: string) => `/api/chat/attachments/${id}`,
      uploadAttachment: async () => await uploadResults.shift()!,
      undo: async (_conversationId: string, requestId: string) => {
        undoRequestIds.push(requestId);
        return await undoResults.shift()!;
      },
      redo: async () => await redoResults.shift()!,
      revert: async (conversationId: string, messageId: string, requestId: string) => {
        targetedCalls.push({ operation: "revert", conversationId, messageId, requestId });
        return await revertResults.shift()!;
      },
      restore: async (conversationId: string, messageId: string, requestId: string) => {
        targetedCalls.push({ operation: "restore", conversationId, messageId, requestId });
        return await restoreResults.shift()!;
      },
      prompt: async (conversationId: string, _requestId: string, text: string, _model: unknown, _mode: unknown, _variant: unknown, attachments?: unknown[]) => {
        prompts.push({ conversationId, text, attachments });
        return { messageId: `message-${prompts.length}`, pending: false, delivery: "queue", configuration: {} };
      },
    } as unknown as ChatApiClient;

    const revoked: string[] = [];
    const originalRevoke = URL.revokeObjectURL;
    URL.revokeObjectURL = url => { revoked.push(url); originalRevoke(url); };
    try {
      const { initChat } = await import(`./ui.ts?reversible-history-ui-test=${Date.now()}`);
      initChat(api);
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      const form = document.querySelector<HTMLFormElement>("#chat-composer")!;
      const select = conversationSelect;
      const attachInput = document.querySelector<HTMLInputElement>("#chat-attach-input")!;
      const live = document.querySelector<HTMLElement>("#chat-composer-status-live")!;
      await waitUntil(
        () => select.value === "one" && !form.hidden,
        () => document.querySelector("#chat-state")?.textContent ?? "no chat state",
      );

      const visibleTurns = historySnapshot("one", false);
      snapshotResults.push(async () => visibleTurns);
      streams.at(-1)!.resync();
      await waitUntil(() => document.querySelectorAll("[data-history-revert]").length === 2);
      const revertedState = {
        staged: true,
        canUndo: true,
        canRedo: true,
        revertedMessages: [{ id: "message:second", text: "second prompt" }],
      };
      const reverted = deferred<ReversibleHistoryResult>();
      revertResults.push(reverted.promise);
      snapshotResults.push(async () => historySnapshot("one", true));
      document.querySelector<HTMLButtonElement>('[data-history-revert="message:second"]')!.click();
      document.querySelector<HTMLButtonElement>('[data-history-revert="message:first"]')!.click();
      expect(targetedCalls).toHaveLength(1);
      reverted.resolve({
        outcome: "changed",
        state: revertedState,
        restoredDraft: { text: "second prompt" },
      });
      await waitUntil(() => input.value === "second prompt" && document.querySelector("[data-history-restore]") !== null);
      expect(targetedCalls[0]).toEqual(expect.objectContaining({
        operation: "revert",
        conversationId: "one",
        messageId: "message:second",
      }));
      expect(document.querySelector("#chat-reverted")?.hasAttribute("hidden")).toBe(false);
      expect(document.querySelector("#chat-reverted-items")?.textContent).toContain("second prompt");

      const restored = deferred<ReversibleHistoryResult>();
      restoreResults.push(restored.promise);
      snapshotResults.push(async () => visibleTurns);
      document.querySelector<HTMLButtonElement>('[data-history-restore="message:second"]')!.click();
      await waitUntil(() => live.textContent === "Restoring...");
      restored.resolve({
        outcome: "changed",
        state: { staged: false, canUndo: true, canRedo: false, revertedMessages: [] },
      });
      await waitUntil(() => input.value === "" && document.querySelector("#chat-reverted")?.hasAttribute("hidden") === true);
      expect(targetedCalls[1]).toEqual(expect.objectContaining({
        operation: "restore",
        conversationId: "one",
        messageId: "message:second",
      }));

      uploadResults.push(Promise.resolve({ id: "existing", mimeType: "image/png", sizeBytes: 3 }));
      chooseFiles(attachInput, [new File(["old"], "existing.png", { type: "image/png" })]);
      await waitUntil(() => document.querySelector("#chat-attachments")?.textContent?.includes("existing.png") === true);

      type(input, "private passive draft");
      const passiveStream = streams.at(-1)!;
      const passiveSnapshotCalls = snapshotDrafts.length;
      snapshotResults.push(async () => { throw new Error("transient passive snapshot failure"); });
      passiveStream.resync();
      passiveStream.resync();
      await waitUntil(() => streams.at(-1) !== passiveStream && streams.at(-1)?.closed === false);
      expect(snapshotDrafts).toHaveLength(passiveSnapshotCalls + 2);
      expect(input.value).toBe("private passive draft");
      expect(document.querySelector("#chat-attachments")?.textContent).toContain("existing.png");

      const streamRetrySource = streams.at(-1)!;
      const callsBeforePassiveStreamFailure = snapshotDrafts.length;
      streamFailures.push(new Error("transient passive stream failure"));
      streamRetrySource.resync();
      await waitUntil(() => streams.at(-1) !== streamRetrySource && streams.at(-1)?.closed === false);
      expect(snapshotDrafts).toHaveLength(callsBeforePassiveStreamFailure + 2);
      const callsAfterPassiveStreamRecovery = snapshotDrafts.length;
      await Bun.sleep(250);
      expect(snapshotDrafts).toHaveLength(callsAfterPassiveStreamRecovery);
      expect(input.value).toBe("private passive draft");
      expect(document.querySelector("#chat-attachments")?.textContent).toContain("existing.png");

      const pendingPassiveSnapshot = deferred<ConversationSnapshot>();
      snapshotResults.push(async () => await pendingPassiveSnapshot.promise);
      const recoveredPassiveStream = streams.at(-1)!;
      const callsBeforeSelectionChange = snapshotDrafts.length;
      recoveredPassiveStream.resync();
      await waitUntil(() => snapshotDrafts.length === callsBeforeSelectionChange + 1);
      select.value = "two";
      select.dispatchEvent(new Event("change"));
      await waitUntil(() => streams.at(-1)?.conversationId === "two");
      const callsAfterSelectionChange = snapshotDrafts.length;
      pendingPassiveSnapshot.resolve(snapshot("one"));
      await Bun.sleep(150);
      expect(snapshotDrafts).toHaveLength(callsAfterSelectionChange);
      expect(streams.at(-1)?.conversationId).toBe("two");
      select.value = "one";
      select.dispatchEvent(new Event("change"));
      await waitUntil(() => streams.at(-1)?.conversationId === "one" && input.value === "private passive draft");

      commandResults.push(async () => { throw new Error("inventory still unavailable"); });
      submit(form, input, "/undo");
      await waitUntil(() => live.textContent?.includes("Chat commands could not be loaded") === true);
      expect(document.querySelector("#chat-composer-error")?.textContent).toContain("Submit /undo again to retry");
      expect(input.value).toBe("/undo");
      expect(document.querySelector("#chat-attachments")?.textContent).toContain("existing.png");
      expect(prompts).toHaveLength(0);
      expect(undoRequestIds).toHaveLength(0);

      commandResults.push(async () => localCommands);
      const failedUndo = deferred<ReversibleHistoryResult>();
      undoResults.push(failedUndo.promise);
      submit(form, input, "/undo");
      await waitUntil(() => live.textContent === "Undoing...");
      streams.at(-1)!.resync();
      failedUndo.reject(new Error("provider unavailable"));
      await waitUntil(() => live.textContent?.includes("Undo failed") === true);
      expect(streams.at(-1)?.closed).toBe(false);
      expect(input.value).toBe("/undo");
      expect(document.querySelector("#chat-attachments")?.textContent).toContain("existing.png");
      expect(prompts).toHaveLength(0);

      const noOpUndo = deferred<ReversibleHistoryResult>();
      undoResults.push(noOpUndo.promise);
      submit(form, input, "/undo");
      await waitUntil(() => live.textContent === "Undoing...");
      streams.at(-1)!.resync();
      noOpUndo.resolve({ outcome: "nothing-to-undo", state: { staged: false, canUndo: false, canRedo: false, revertedMessages: [] } });
      await waitUntil(() => live.textContent === "Nothing more to undo");
      expect(streams.at(-1)?.closed).toBe(false);
      expect(input.value).toBe("/undo");
      expect(document.querySelector("#chat-attachments")?.textContent).toContain("existing.png");

      redoResults.push(Promise.resolve({ outcome: "nothing-to-redo", state: { staged: false, canUndo: true, canRedo: false, revertedMessages: [] } }));
      submit(form, input, "/redo");
      await waitUntil(() => live.textContent === "Nothing to redo");
      expect(input.value).toBe("/redo");
      expect(document.querySelector("#chat-attachments")?.textContent).toContain("existing.png");

      const reloadFailure = deferred<ReversibleHistoryResult>();
      undoResults.push(reloadFailure.promise);
      snapshotResults.push(async () => { throw new Error("snapshot unavailable"); });
      submit(form, input, "/undo");
      await waitUntil(() => live.textContent === "Undoing...");
      streams.at(-1)!.resync();
      reloadFailure.resolve(changed("latest draft", [
        { id: "available", name: "available.png", mimeType: "image/png" },
        { name: "missing.png", mimeType: "image/png" },
      ]));
      await waitUntil(() => live.textContent?.includes("Submit /undo again to reconnect") === true);
      const undoCallsBeforeReloadRetry = undoRequestIds.length;
      expect(input.value).toBe("/undo");
      expect(document.querySelector("#chat-attachments")?.textContent).toContain("existing.png");

      submit(form, input, "/undo");
      await waitUntil(() => input.value === "latest draft");
      expect(undoRequestIds).toHaveLength(undoCallsBeforeReloadRetry);
      expect(streams.at(-1)?.closed).toBe(false);
      expect(snapshotDrafts.at(-1)).toBe("/undo");
      expect(document.querySelector("#chat-attachments")?.textContent).toContain("available.png");
      expect(document.querySelector("#chat-attachments")?.textContent).toContain("missing.png");

      const slowUpload = deferred<{ id: string; mimeType: string; sizeBytes: number }>();
      uploadResults.push(slowUpload.promise);
      chooseFiles(attachInput, [new File(["slow"], "slow.png", { type: "image/png" })]);
      undoResults.push(Promise.resolve(changed("latest draft", [
        { id: "available", name: "available.png", mimeType: "image/png" },
        { name: "missing.png", mimeType: "image/png" },
      ])));
      streamFailures.push(new Error("stream unavailable"));
      submit(form, input, "/undo");
      await waitUntil(() => live.textContent?.includes("Submit /undo again to reconnect") === true);
      const undoCallsBeforeStreamRetry = undoRequestIds.length;
      expect(input.value).toBe("/undo");
      submit(form, input, "/undo");
      await waitUntil(() => input.value === "latest draft");
      expect(undoRequestIds).toHaveLength(undoCallsBeforeStreamRetry);
      expect(document.querySelector("#chat-attachments")?.textContent).toContain("available.png");
      expect(document.querySelector("#chat-attachments")?.textContent).toContain("missing.png");
      expect(document.querySelector<HTMLImageElement>("#chat-attachments img")?.src).toContain("/api/chat/attachments/available");
      expect(live.textContent).toContain("unavailable and will not be sent");
      expect(revoked.some(url => url.startsWith("blob:"))).toBe(true);
      slowUpload.resolve({ id: "stale", mimeType: "image/png", sizeBytes: 4 });
      await Bun.sleep(0);
      expect(document.querySelector("#chat-attachments")?.textContent).not.toContain("slow.png");

      select.value = "two";
      select.dispatchEvent(new Event("change"));
      await waitUntil(() => select.value === "two" && streams.at(-1)?.conversationId === "two");
      type(input, "private second draft");
      select.value = "one";
      select.dispatchEvent(new Event("change"));
      await waitUntil(() => select.value === "one" && streams.at(-1)?.conversationId === "one" && input.value === "latest draft");

      const pendingUndo = deferred<ReversibleHistoryResult>();
      undoResults.push(pendingUndo.promise);
      submit(form, input, "/undo");
      select.value = "two";
      select.dispatchEvent(new Event("change"));
      await waitUntil(
        () => streams.at(-1)?.conversationId === "two" && input.value === "private second draft",
        () => `input=${JSON.stringify(input.value)} select=${select.value} live=${JSON.stringify(live.textContent)}`,
      );
      pendingUndo.resolve(changed("earlier draft", [{ id: "earlier", name: "earlier.png", mimeType: "image/png" }]));
      await Bun.sleep(0);
      expect(select.value).toBe("two");
      expect(input.value).toBe("private second draft");

      select.value = "one";
      select.dispatchEvent(new Event("change"));
      await waitUntil(() => streams.at(-1)?.conversationId === "one" && input.value === "earlier draft");
      expect(eventSourceConstructions).toBe(0);
      expect(document.querySelector("#chat-attachments")?.textContent).toContain("earlier.png");

      redoResults.push(Promise.resolve(changed("redo draft", [{ id: "redo", name: "redo.png", mimeType: "image/png" }])));
      submit(form, input, "/redo");
      await waitUntil(() => input.value === "redo draft");
      type(input, "redo draft, edited");
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await waitUntil(() => prompts.length === 1);
      expect(prompts).toEqual([{
        conversationId: "one",
        text: "redo draft, edited",
        attachments: [{ id: "redo", name: "redo.png", mimeType: "image/png" }],
      }]);
    } finally {
      await Bun.sleep(20);
      window.dispatchEvent(new Event("pagehide"));
      URL.revokeObjectURL = originalRevoke;
    }
  });
});

describe("chat conversation recovery", () => {
  test("gap recovery re-reads when a same-sequence resync arrives during its range catch-up", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const cursorAt = (sequence: number) => btoa(JSON.stringify({ v: 1, g: "g", s: sequence }));
    const older = { id: "answer:older", type: "assistant_message" as const, createdAt: 1, completedAt: 1, markdown: "Older answer" };
    const answer = (markdown: string) => ({ id: "answer:image", type: "assistant_message" as const, createdAt: 2, markdown });
    const head = (sequence: number, markdown: string): ConversationSnapshot => ({ ...snapshot("one"), cursor: cursorAt(sequence),
      items: [answer(markdown)], olderCursor: "older", historyStart: { id: "answer:image", createdAt: 2 } });
    const page = (sequence: number): ConversationSnapshot => ({ ...snapshot("one"), cursor: cursorAt(sequence), items: [older],
      historyStart: { id: older.id, createdAt: older.createdAt } });
    const recoveryHead = deferred<ConversationSnapshot>();
    const recoveryPage = deferred<ConversationSnapshot>();
    let phase: "initial" | "recovering" | "final" = "initial";
    const calls: Array<string | undefined> = [];
    let handlers: Parameters<ChatApiClient["stream"]>[2];
    let streams = 0;
    const api = questionApi(document);
    api.snapshot = async (_id, cursor) => {
      calls.push(cursor);
      if (phase === "initial") return cursor ? page(0) : head(0, "Image pending");
      if (phase === "recovering") return cursor ? recoveryPage.promise : recoveryHead.promise;
      return cursor ? page(3) : head(3, "Image final");
    };
    api.stream = (_id, _cursor, next) => { handlers = next; streams++; return { close() {} }; };
    try {
      const { initChat } = await import(`./ui.ts?same-sequence-resync-range=${Date.now()}`);
      initChat(api);
      await waitUntil(() => streams === 1);
      document.querySelector<HTMLButtonElement>("#chat-load-older")!.click();
      await waitUntil(() => document.querySelector('[data-chat-item-id="answer:older"]') !== null);
      phase = "recovering";
      const before = calls.length;
      // Event 1 was missed: event 2 is a gap, so recovery reads the range.
      handlers!.event({ type: "item.upsert", generation: "g", sequence: 2, conversationId: "one", item: answer("Image pending") }, cursorAt(2));
      await waitUntil(() => calls.length === before + 1, () => `snapshot calls ${JSON.stringify(calls)}`);
      recoveryHead.resolve(head(1, "Image pending"));
      await waitUntil(() => calls.length === before + 2, () => `snapshot calls ${JSON.stringify(calls)}`);
      // The visual finishes after the head read: its terminal event and a
      // same-sequence resync arrive on the still-open old stream, and the
      // older page answers at that terminal position.
      handlers!.event({ type: "conversation.status", generation: "g", sequence: 3, conversationId: "one", status: "idle" }, cursorAt(3));
      handlers!.resync({ type: "resync", generation: "g", sequence: 3, conversationId: "one", reason: "conversation-rewritten" });
      phase = "final";
      recoveryPage.resolve(page(3));
      await waitUntil(() => document.querySelector('[data-chat-item-id="answer:image"]')?.textContent?.includes("Image final") === true,
        () => `answer ${document.querySelector('[data-chat-item-id="answer:image"]')?.textContent}; snapshot calls ${JSON.stringify(calls)}`);
    } finally { window.dispatchEvent(new Event("pagehide")); }
  });

  test("a recovery waiting for an undo reads once the undo ends", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const cursorAt = (sequence: number) => btoa(JSON.stringify({ v: 1, g: "g", s: sequence }));
    const answer = (markdown: string) => ({ id: "answer:one", type: "assistant_message" as const, createdAt: 1, completedAt: 1, markdown });
    const head = (sequence: number, markdown: string): ConversationSnapshot => ({ ...snapshot("one"), cursor: cursorAt(sequence), items: [answer(markdown)] });
    const undo = deferred<ReversibleHistoryResult>();
    let phase: "initial" | "final" = "initial";
    let heads = 0, undos = 0;
    const live: boolean[] = [];
    let handlers: Parameters<ChatApiClient["stream"]>[2];
    const api = questionApi(document, { capabilities: ["reversible-history"] });
    api.commands = async () => [{ name: "undo", description: "Undo", argumentHint: "", kind: "local-operation" }];
    api.undo = async () => { undos++; return undo.promise; };
    api.snapshot = async () => {
      heads++;
      return phase === "initial" ? head(0, "Before") : head(2, "Recovered");
    };
    api.stream = (_id, _cursor, next) => {
      const index = live.push(true) - 1;
      handlers = next;
      return { close() { live[index] = false; } };
    };
    try {
      const { initChat } = await import(`./ui.ts?recovery-waits-for-history=${Date.now()}`);
      initChat(api);
      await waitUntil(() => live.length === 1 && document.querySelector('[data-chat-item-id="answer:one"]') !== null);
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      submit(document.querySelector<HTMLFormElement>("#chat-composer")!, input, "/undo");
      await waitUntil(() => undos === 1);
      phase = "final";
      const before = heads;
      // Event 1 was missed: event 2 is a gap. The undo is running, so
      // recovery waits for it instead of reading.
      handlers!.event({ type: "item.upsert", generation: "g", sequence: 2, conversationId: "one", item: answer("Recovered") }, cursorAt(2));
      await flush();
      expect(heads).toBe(before);
      // Nothing to undo: the operation reads nothing, and its end must wake
      // the waiting recovery.
      undo.resolve({ outcome: "nothing-to-undo", state: { staged: false, canUndo: false, canRedo: false, revertedMessages: [] } });
      await waitUntil(() => heads === before + 1, () => `heads ${heads}`);
      await waitUntil(() => document.querySelector('[data-chat-item-id="answer:one"]')?.textContent?.includes("Recovered") === true,
        () => `answer ${document.querySelector('[data-chat-item-id="answer:one"]')?.textContent}`);
      await flush();
      expect(heads).toBe(before + 1);
      expect(live.at(-1)).toBe(true);
      expect(live.filter(Boolean)).toHaveLength(1);
    } finally { window.dispatchEvent(new Event("pagehide")); }
  });

  test("a stale recovery waits while undo's refresh reads instead of aborting it", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const cursorAt = (sequence: number) => btoa(JSON.stringify({ v: 1, g: "g", s: sequence }));
    const answer = (markdown: string) => ({ id: "answer:one", type: "assistant_message" as const, createdAt: 1, completedAt: 1, markdown });
    const head = (sequence: number, markdown: string): ConversationSnapshot => ({ ...snapshot("one"), cursor: cursorAt(sequence), items: [answer(markdown)] });
    // Reads honour their signal, as fetch does: the read lane's abort fails them.
    const abortable = <T>(promise: Promise<T>, signal?: AbortSignal) => new Promise<T>((resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      promise.then(resolve, reject);
    });
    const undo = deferred<ReversibleHistoryResult>();
    const recoveryHead = deferred<ConversationSnapshot>();
    const undoHead = deferred<ConversationSnapshot>();
    let phase: "initial" | "recovering" | "undoing" | "final" = "initial";
    let heads = 0, undos = 0;
    const live: boolean[] = [];
    let handlers: Parameters<ChatApiClient["stream"]>[2];
    const api = questionApi(document, { capabilities: ["reversible-history"] });
    api.commands = async () => [{ name: "undo", description: "Undo", argumentHint: "", kind: "local-operation" }];
    api.undo = async () => { undos++; return undo.promise; };
    api.snapshot = async (_id, _cursor, signal) => {
      heads++;
      if (phase === "initial") return head(0, "Before undo");
      if (phase === "recovering") return abortable(recoveryHead.promise, signal);
      if (phase === "undoing") return abortable(undoHead.promise, signal);
      return head(2, "After undo");
    };
    api.stream = (_id, _cursor, next) => {
      const index = live.push(true) - 1;
      handlers = next;
      return { close() { live[index] = false; } };
    };
    try {
      const { initChat } = await import(`./ui.ts?recovery-yields-to-history=${Date.now()}`);
      initChat(api);
      await waitUntil(() => live.length === 1 && document.querySelector('[data-chat-item-id="answer:one"]') !== null);
      phase = "recovering";
      let before = heads;
      // Event 1 was missed: event 2 is a gap, so recovery reads; a resync
      // during that read makes the recovery stale.
      handlers!.event({ type: "item.upsert", generation: "g", sequence: 2, conversationId: "one", item: answer("Before undo") }, cursorAt(2));
      await waitUntil(() => heads === before + 1, () => `heads ${heads}`);
      handlers!.resync({ type: "resync", generation: "g", sequence: 2, conversationId: "one", reason: "conversation-rewritten" });
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      submit(document.querySelector<HTMLFormElement>("#chat-composer")!, input, "/undo");
      await waitUntil(() => undos === 1);
      phase = "undoing";
      before = heads;
      undo.resolve({ outcome: "changed", state: { staged: true, canUndo: true, canRedo: true, revertedMessages: [] }, restoredDraft: { text: "Undo draft" } });
      // Undo's refresh aborts recovery's read; recovery must not take the
      // lane back while the undo is still refreshing.
      await waitUntil(() => heads >= before + 1, () => `heads ${heads}`);
      phase = "final";
      undoHead.resolve(head(2, "After undo"));
      await waitUntil(() => input.value === "Undo draft"
        || document.querySelector("#chat-composer-error")?.textContent?.includes("could not be refreshed") === true,
        () => `input ${input.value}; error ${document.querySelector("#chat-composer-error")?.textContent}`);
      expect(document.querySelector("#chat-composer-error")?.textContent ?? "").not.toContain("could not be refreshed");
      expect(input.value).toBe("Undo draft");
      await waitUntil(() => document.querySelector('[data-chat-item-id="answer:one"]')?.textContent?.includes("After undo") === true,
        () => `answer ${document.querySelector('[data-chat-item-id="answer:one"]')?.textContent}`);
      await flush();
      expect(live.at(-1)).toBe(true);
      expect(live.filter(Boolean)).toHaveLength(1);
    } finally { window.dispatchEvent(new Event("pagehide")); }
  });

  // A refresh that started after recovery's latest resync covers it; one that
  // started before does not. `coveringStartsFirst` puts the refresh first.
  const recoveryAfterRefresh = async (coveringStartsFirst: boolean) => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const cursorAt = (sequence: number) => btoa(JSON.stringify({ v: 1, g: "g", s: sequence }));
    const answer = (markdown: string) => ({ id: "answer:one", type: "assistant_message" as const, createdAt: 1, completedAt: 1, markdown });
    const head = (sequence: number, markdown: string): ConversationSnapshot => ({ ...snapshot("one"), cursor: cursorAt(sequence), items: [answer(markdown)] });
    // Reads honour their signal, as fetch does: the read lane's abort fails them.
    const abortable = <T>(promise: Promise<T>, signal?: AbortSignal) => new Promise<T>((resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      promise.then(resolve, reject);
    });
    const recoveryHead = deferred<ConversationSnapshot>();
    const coveringHead = deferred<ConversationSnapshot>();
    let phase: "initial" | "recovering" | "covering" | "final" = "initial";
    let heads = 0, prompts = 0;
    let handlers: Parameters<ChatApiClient["stream"]>[2];
    const { ChatTransportError } = await import("./client");
    const api = questionApi(document);
    // An unknown send outcome makes the composer reread the conversation.
    api.prompt = async () => { prompts++; throw new ChatTransportError("Operation outcome unknown", 409, "operation_outcome_unknown"); };
    api.snapshot = async (_id, _cursor, signal) => {
      heads++;
      if (phase === "initial") return head(0, "Before");
      if (phase === "recovering") return abortable(recoveryHead.promise, signal);
      if (phase === "covering") return abortable(coveringHead.promise, signal);
      return head(2, "Final");
    };
    api.stream = (_id, _cursor, next) => { handlers = next; return { close() {} }; };
    const backoffs = holdRecoveryBackoffs();
    try {
      const { initChat } = await import(`./ui.ts?covering-refresh-${coveringStartsFirst}=${Date.now()}`);
      initChat(api);
      await waitUntil(() => document.querySelector('[data-chat-item-id="answer:one"]') !== null);
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      await waitUntil(() => !input.disabled);
      phase = "recovering";
      // Event 1 was missed: event 2 is a gap, so recovery reads.
      handlers!.event({ type: "item.upsert", generation: "g", sequence: 2, conversationId: "one", item: answer("Before") }, cursorAt(2));
      await waitUntil(() => heads === 2, () => `heads ${heads}`);
      const resync = () => handlers!.resync({ type: "resync", generation: "g", sequence: 2, conversationId: "one", reason: "conversation-rewritten" });
      const startCoveringRefresh = async () => {
        phase = "covering";
        submit(document.querySelector<HTMLFormElement>("#chat-composer")!, input, "Hello");
        await waitUntil(() => prompts === 1 && heads === 3, () => `prompts ${prompts}; heads ${heads}`);
      };
      if (coveringStartsFirst) {
        // The refresh aborts recovery's read, and recovery backs off; the
        // resync arrives while the refresh reads.
        await startCoveringRefresh();
        await waitUntil(() => backoffs.pending === 1, () => `backoffs ${backoffs.pending}`);
        resync();
      } else {
        // The resync makes recovery's read stale, so it installs nothing and
        // backs off; the refresh starts during that backoff.
        resync();
        recoveryHead.resolve(head(2, "Stale"));
        await waitUntil(() => backoffs.pending === 1, () => `backoffs ${backoffs.pending}`);
        await startCoveringRefresh();
      }
      coveringHead.resolve(head(2, "Covered"));
      await waitUntil(() => document.querySelector('[data-chat-item-id="answer:one"]')?.textContent?.includes("Covered") === true,
        () => `answer ${document.querySelector('[data-chat-item-id="answer:one"]')?.textContent}`);
      phase = "final";
      backoffs.fire();
      await flush();
      return heads;
    } finally {
      backoffs.restore();
      window.dispatchEvent(new Event("pagehide"));
    }
  };

  test("a refresh that started after recovery's resync ends the recovery", async () => {
    // Recovery would read again only to abort whatever else is in the lane.
    expect(await recoveryAfterRefresh(false)).toBe(3);
  });

  test("a refresh that started before recovery's resync leaves the recovery to read again", async () => {
    expect(await recoveryAfterRefresh(true)).toBe(4);
  });
});

/**
 * Holds every 100 ms timer (a recovery's first backoff) until the test fires
 * it, so a test can step past the backoff without waiting; other timers run.
 */
function holdRecoveryBackoffs() {
  const realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout;
  const held = new Set<{ run: () => void }>();
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (delay !== 100) return realSetTimeout(callback, delay, ...args);
    const timer = { run: () => { held.delete(timer); callback(...args); } };
    held.add(timer);
    return timer;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((timer: unknown) => {
    if (!held.delete(timer as { run: () => void })) realClearTimeout(timer as Parameters<typeof clearTimeout>[0]);
  }) as typeof clearTimeout;
  return {
    get pending() { return held.size; },
    fire: () => { for (const timer of [...held]) timer.run(); },
    restore: () => { globalThis.setTimeout = realSetTimeout; globalThis.clearTimeout = realClearTimeout; },
  };
}

describe("composer autosize", () => {
  test("grows to the touch cap, and to a fixed 192px on desktop whatever the root font", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    const { autosize } = await import(`./ui.ts?autosize=${Date.now()}`);
    const previous = Object.getOwnPropertyDescriptor(globalThis, "getComputedStyle");
    let cap = "";
    // Desktop's 12rem max-height at a 20px root: the cap must not follow it.
    Object.defineProperty(globalThis, "getComputedStyle", { configurable: true, value: () => ({ maxHeight: "240px", getPropertyValue: (name: string) => name === "--chat-input-max" ? cap : "" }) });
    try {
      const input = { style: { height: "" }, scrollHeight: 400 } as unknown as HTMLTextAreaElement;
      autosize(input);
      expect(input.style.height).toBe("192px");
      cap = "152px"; // touch: the viewport controller's --chat-input-max
      autosize(input);
      expect(input.style.height).toBe("152px");
      Object.assign(input, { scrollHeight: 60 });
      autosize(input);
      expect(input.style.height).toBe("60px");
    } finally {
      if (previous) Object.defineProperty(globalThis, "getComputedStyle", previous);
      else Reflect.deleteProperty(globalThis, "getComputedStyle");
    }
  });
});

describe("chat permission confirmation", () => {
  test("Allow always asks first; only Confirm replies, Cancel and Escape reply nothing", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
    let selectedConversation = "";
    Object.defineProperty(select, "value", {
      configurable: true,
      get: () => selectedConversation,
      set: value => { selectedConversation = String(value); },
    });
    const permissionCalls: Array<{ conversationId: string; requestId: string; outcome: string }> = [];
    const pending = {
      id: "permission:p1", type: "permission" as const, createdAt: 2, requestId: "p1",
      action: "bash", resources: ["git status --short"], alwaysPatterns: ["git status *"], status: "pending" as const,
    };
    const api = {
      status: async () => ([{
        agent: { id: "test", name: "Test", login: TEST_LOGIN },
        availability: {
          state: "ready",
          version: "test",
          agent: { id: "test", name: "Test", capabilities: ["permissions"], permissionScopeNote: "“Allow always” lasts until the test ends." },
        },
      }]),
      conversations: async () => [conversation("one")],
      commands: async () => [],
      snapshot: async (id: string) => ({ ...snapshot(id), items: [{ id: "message:u", type: "user_message", createdAt: 1, text: "status?" }, pending] }),
      stream: () => ({ close() {} }),
      inventoryStream: () => ({ close() {} }),
      attachmentUrl: (id: string) => `/api/chat/attachments/${id}`,
      permission: async (conversationId: string, requestId: string, _clientRequestId: string, outcome: string) => {
        permissionCalls.push({ conversationId, requestId, outcome });
        return { outcome };
      },
    } as unknown as ChatApiClient;

    try {
      const { initChat } = await import(`./ui.ts?permission-confirmation-ui-test=${Date.now()}`);
      initChat(api);
      const card = () => document.querySelector<HTMLElement>('[data-chat-item-id="permission:p1"]');
      const always = () => card()?.querySelector<HTMLButtonElement>('[data-permission-outcome="approved-session"]') ?? null;
      const stageOf = () => card()?.querySelector<HTMLElement>("[data-permission-confirming]") ?? null;
      const click = (element: Element | null) => { element!.dispatchEvent(new Event("click", { bubbles: true })); };
      await waitUntil(() => always() !== null, () => document.querySelector("#chat-state")?.textContent ?? "no card");

      // Allow always opens the stage and sends nothing.
      click(always());
      await waitUntil(() => stageOf() !== null);
      expect(permissionCalls).toEqual([]);
      expect(always()).toBeNull();
      expect([...stageOf()!.querySelectorAll(".chat-request-always code")].map(code => code.textContent)).toEqual(["git status *"]);
      expect(stageOf()!.textContent).toContain("until the test ends");

      // Cancel returns to the pending choices, still without a reply.
      click(stageOf()!.querySelector("[data-permission-cancel]"));
      await waitUntil(() => stageOf() === null && always() !== null);
      expect(permissionCalls).toEqual([]);

      // Escape inside the stage is Cancel.
      click(always());
      await waitUntil(() => stageOf() !== null);
      stageOf()!.querySelector("[data-permission-cancel]")!.dispatchEvent(Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" }));
      await waitUntil(() => stageOf() === null && always() !== null);
      expect(permissionCalls).toEqual([]);

      // Confirm sends the persistent reply, exactly once.
      click(always());
      await waitUntil(() => stageOf() !== null);
      click(stageOf()!.querySelector("[data-permission-confirm]"));
      await waitUntil(() => permissionCalls.length === 1);
      await Bun.sleep(5);
      expect(permissionCalls).toEqual([{ conversationId: "one", requestId: "p1", outcome: "approved-session" }]);
    } finally {
      await Bun.sleep(20);
      window.dispatchEvent(new Event("pagehide"));
    }
  });
});

describe("agent logins", () => {
  test("a login change re-reads the catalog, believes an empty list, and the composer says the agent is not logged in", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const model = (name: string) => ({ selection: { providerId: "groq", modelId: name }, provider: "Groq", name });
    let login: "ok" | "missing" = "ok";
    let revision = 0;
    let catalog = [model("llama")];
    let modelReads = 0;
    let statusReads = 0;
    let inventory: { invalidation(event: unknown): void } | undefined;
    const api = {
      status: async () => {
        statusReads += 1;
        return [{
          agent: OPENCODE_AGENT,
          availability: { state: "ready", version: "1.18.34", agent: { id: "opencode", name: "OpenCode", capabilities: ["models"] }, login, ...(revision ? { accountsRevision: revision } : {}) },
        }];
      },
      conversations: async () => [{ ...conversation("one"), agent: OPENCODE_AGENT }],
      commands: async () => [],
      models: async () => { modelReads += 1; return catalog; },
      snapshot: async (id: string) => snapshot(id),
      stream: () => ({ close() {} }),
      inventoryStream: (handlers: { invalidation(event: unknown): void }) => { inventory = handlers; return { close() {} }; },
      attachmentUrl: (id: string) => `/api/chat/attachments/${id}`,
    } as unknown as ChatApiClient;

    const { initChat } = await import(`./ui.ts?agent-logins-ui-test=${Date.now()}`);
    initChat(api);
    const form = document.querySelector<HTMLFormElement>("#chat-composer")!;
    const notice = document.querySelector<HTMLElement>("#chat-login-notice")!;
    const empty = document.querySelector<HTMLElement>("#chat-configuration-empty")!;
    await waitUntil(() => !form.hidden && modelReads === 1 && inventory !== undefined, () => document.querySelector("#chat-state")?.textContent ?? "no chat state");
    expect(notice.hidden).toBe(true);

    // The last provider is logged out through Agent accounts: the workspace
    // bumps the revision and ticks the inventory.
    login = "missing";
    revision = 1;
    catalog = [];
    inventory!.invalidation({ type: "conversation.inventory" });
    await waitUntil(() => modelReads === 2 && !notice.hidden, () => `model reads ${modelReads}, notice hidden ${notice.hidden}`);
    expect(notice.textContent).toBe("OpenCode is not logged in. Run opencode auth login where UatuCode runs.");
    await waitUntil(() => !empty.hidden && (empty.textContent ?? "").startsWith("No provider is logged in."), () => `picker empty: ${empty.hidden} ${empty.textContent}`);

    // Logging in again clears the notice and the models come back.
    login = "ok";
    revision = 2;
    catalog = [model("llama")];
    const before = statusReads;
    inventory!.invalidation({ type: "conversation.inventory" });
    await waitUntil(() => statusReads > before && modelReads === 3 && notice.hidden === true, () => `model reads ${modelReads}, notice hidden ${notice.hidden}`);
    await waitUntil(() => empty.hidden === true, () => `picker empty: ${empty.hidden} ${empty.textContent}`);

    // A tick that changes nothing re-reads status but not the catalog.
    const settled = statusReads;
    inventory!.invalidation({ type: "conversation.inventory" });
    await waitUntil(() => statusReads > settled);
    expect(modelReads).toBe(3);
  });
});

describe("login guidance and agent-named copy", () => {
  // The descriptors as the workspace registers them. A Hub-served page carries
  // the Hub proxy's `uatu-hub` marker under a session base path (`/s/<id>/`).
  const OPENCODE = { id: "opencode", name: "OpenCode", login: { command: "opencode auth login", hubManaged: true } };
  const CLAUDE = { id: "claude", name: "Claude Code", login: { command: "claude auth login", hubManaged: true } };
  const UNMANAGED = { id: "stub", name: "Stub Agent", login: { command: "stub-agent login --device", hubManaged: false } };

  async function boot(descriptor: { id: string; name: string }, options: { hubServed: boolean; basePath?: string; runtimeName?: string; undescribed?: boolean; login: "ok" | "missing"; models?: ChatModel[]; capabilities?: string[]; readUsage?: () => Promise<unknown> }) {
    resetUsagePaneForTests();
    const { document, window } = parseHTML(html);
    const meta = (name: string, content: string) => {
      const tag = document.createElement("meta");
      tag.setAttribute("name", name);
      tag.setAttribute("content", content);
      document.head.append(tag);
    };
    const basePath = options.basePath ?? (options.hubServed ? "/s/my-workspace/" : undefined);
    if (basePath) meta("uatu-base-path", basePath);
    if (options.hubServed) meta("uatu-hub", "true");
    installDomGlobals(document, window);
    const { resetAppBasePathForTests } = await import("../shared/app-url");
    resetAppBasePathForTests();
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const conversationId = `${descriptor.id}:one`;
    const summary = { ...conversation(conversationId), agent: descriptor };
    let models = 0;
    let login = options.login;
    let statusReads = 0;
    let inventory: { invalidation(event: unknown): void } | undefined;
    const created: Array<typeof summary> = [];
    const api = {
      status: async () => {
        statusReads += 1;
        return [{
          agent: descriptor,
          availability: { state: "ready", version: "test", ...(options.undescribed ? {} : { agent: { id: descriptor.id, name: options.runtimeName ?? descriptor.name, capabilities: options.capabilities ?? ["models"] } }), login },
        }];
      },
      conversations: async () => [summary, ...created],
      commands: async () => [],
      modes: async () => [],
      models: async () => { models += 1; return options.models ?? []; },
      usage: async () => ({ plan: { subscription: "pro", fiveHour: { utilization: 9 } }, readAt: Date.now() }),
      readUsage: options.readUsage ?? (async () => ({ report: null, reason: "no-live-session" })),
      createConversation: async () => {
        const conversation = { ...summary, id: `${descriptor.id}:two` };
        created.push(conversation);
        return { ...snapshot(conversation.id), conversation, items: [] };
      },
      snapshot: async (id: string) => ({
        ...snapshot(id),
        conversation: { ...summary, id },
        items: [{ id: "notice:login:1", type: "notice", createdAt: 1, level: "error", code: "login-failed", message: "Not logged in · Please run /login" }],
      }),
      stream: () => ({ close() {} }),
      inventoryStream: (handlers: { invalidation(event: unknown): void }) => { inventory = handlers; return { close() {} }; },
      attachmentUrl: (id: string) => `/api/chat/attachments/${id}`,
    } as unknown as ChatApiClient;
    const { initChat } = await import(`./ui.ts?login-guidance=${Math.random()}`);
    initChat(api);
    const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
    select.value = conversationId;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    const finish = async () => {
      // A missing login keeps the page polling status. Log in, and wait until
      // the page has read that, so the poll has stopped before the next case.
      if (login === "missing") {
        login = "ok";
        const before = statusReads;
        inventory?.invalidation({ type: "conversation.inventory" });
        const notice = document.querySelector<HTMLElement>("#chat-login-notice")!;
        await waitUntil(() => statusReads > before && notice.hidden === true, () => `status reads ${statusReads}, notice hidden ${notice.hidden}`);
      }
      window.dispatchEvent(new Event("pagehide"));
      for (const tag of document.head.querySelectorAll('meta[name="uatu-base-path"], meta[name="uatu-hub"]')) tag.remove();
      resetAppBasePathForTests();
      resetUsagePaneForTests();
    };
    return { document, window, finish, modelReads: () => models, statusReads: () => statusReads };
  }

  for (const descriptor of [OPENCODE, CLAUDE]) for (const hubServed of [false, true]) {
    test(`${descriptor.name} ${hubServed ? "on a Hub-served page links to its Agent accounts card" : "outside a Hub names its own login command"} in the composer notice, the empty model list, and a login failure`, async () => {
      const { document, finish, modelReads } = await boot(descriptor, { hubServed, login: "missing" });
      try {
        const notice = document.querySelector<HTMLElement>("#chat-login-notice")!;
        const empty = document.querySelector<HTMLElement>("#chat-configuration-empty")!;
        const failure = () => document.querySelector<HTMLElement>('[data-chat-item-id="notice:login:1"]');
        await waitUntil(() => !notice.hidden && modelReads() > 0 && !empty.hidden && failure() !== null,
          () => `notice ${notice.hidden} ${notice.textContent}; empty ${empty.hidden} ${empty.textContent}; failure ${failure()?.textContent}`);
        const href = `/settings#agent-accounts/${descriptor.id}`;
        const command = `Run ${descriptor.login.command} where UatuCode runs.`;
        expect(notice.textContent).toBe(`${descriptor.name} is not logged in. ${hubServed ? `Log in to ${descriptor.name}` : command}`);
        expect(empty.textContent).toBe(`No provider is logged in. ${hubServed ? `Log in to ${descriptor.name}` : command}`);
        expect(failure()!.querySelector(".chat-login-failed-title")?.textContent).toBe(`${descriptor.name} login failed`);
        expect(failure()!.querySelector(".chat-login-failed-action")?.textContent).toBe(hubServed ? `Log in to ${descriptor.name}` : command);
        for (const surface of [notice, empty, failure()!]) {
          expect(surface.querySelector("a.chat-login-link")?.getAttribute("href") ?? null).toBe(hubServed ? href : null);
          expect(surface.querySelector(".chat-login-command code")?.textContent ?? null).toBe(hubServed ? null : descriptor.login.command);
        }
      } finally { await finish(); }
    });
  }

  test("a standalone page under a Hub-shaped base path names the command, not Settings", async () => {
    const { document, finish, modelReads } = await boot(CLAUDE, { hubServed: false, basePath: "/s/demo/", login: "missing" });
    try {
      const notice = document.querySelector<HTMLElement>("#chat-login-notice")!;
      const failure = () => document.querySelector<HTMLElement>('[data-chat-item-id="notice:login:1"]');
      await waitUntil(() => !notice.hidden && modelReads() > 0 && failure() !== null);
      expect(notice.textContent).toBe("Claude Code is not logged in. Run claude auth login where UatuCode runs.");
      expect(failure()!.querySelector(".chat-login-failed-action")?.textContent).toBe("Run claude auth login where UatuCode runs.");
      expect(document.querySelector("#chat-login-notice a, .chat-login-failed a")).toBeNull();
    } finally { await finish(); }
  });

  test("an agent whose login the Hub does not manage names its own command on a Hub-served page", async () => {
    const { document, finish, modelReads } = await boot(UNMANAGED, { hubServed: true, login: "missing" });
    try {
      const notice = document.querySelector<HTMLElement>("#chat-login-notice")!;
      const empty = document.querySelector<HTMLElement>("#chat-configuration-empty")!;
      const failure = () => document.querySelector<HTMLElement>('[data-chat-item-id="notice:login:1"]');
      await waitUntil(() => !notice.hidden && modelReads() > 0 && !empty.hidden && failure() !== null);
      const command = "Run stub-agent login --device where UatuCode runs.";
      expect(notice.textContent).toBe(`Stub Agent is not logged in. ${command}`);
      expect(empty.textContent).toBe(`No provider is logged in. ${command}`);
      expect(failure()!.querySelector(".chat-login-failed-action")?.textContent).toBe(command);
      for (const surface of [notice, empty, failure()!]) {
        expect(surface.querySelector("a")).toBeNull();
        expect(surface.querySelector(".chat-login-command code")?.textContent).toBe("stub-agent login --device");
      }
    } finally { await finish(); }
  });

  // Once the runtime has described itself, the chooser names the agent as the
  // runtime declares it; the stub's runtime reports a name of its own.
  for (const [descriptor, runtimeName] of [[OPENCODE, undefined], [CLAUDE, undefined], [UNMANAGED, "Stub CLI"]] as const) {
    const name = runtimeName ?? descriptor.name;
    test(`a model list without a default reads "Let ${name} choose"`, async () => {
      const models: ChatModel[] = [{ selection: { providerId: "groq", modelId: "llama" }, provider: "Groq", name: "Llama" }];
      const { document, finish, modelReads } = await boot(descriptor, { hubServed: false, login: "ok", models, ...(runtimeName ? { runtimeName } : {}) });
      try {
        const summary = document.querySelector<HTMLElement>("#chat-configuration-summary")!;
        await waitUntil(() => modelReads() > 0 && summary.textContent === `Let ${name} choose`, () => `summary ${summary.textContent}`);
        // The picker, the inline chip and the accessible label name it the same way.
        const picker = document.querySelector<HTMLElement>("#chat-configuration-models")!;
        await waitUntil(() => (picker.textContent ?? "").includes(`Let ${name} choose`), () => `picker ${picker.textContent}`);
        if (runtimeName) expect(picker.textContent).not.toContain(descriptor.name);
        expect(document.querySelector("#chat-configuration-trigger")?.getAttribute("aria-label")).toBe(`Chat configuration. Model: chosen by ${name}`);
        const inline = document.querySelector<HTMLElement>("#chat-inline-configuration")!;
        expect(inline.textContent).toBe(`${name} · Let ${name} choose`);
        expect(inline.title).toBe(`${name} · ${name} · Let ${name} choose`);
        // So does the announcement of a new conversation.
        const state = document.querySelector<HTMLElement>("#chat-state")!;
        document.querySelector<HTMLButtonElement>("#chat-new-conversation")!.click();
        await waitUntil(() => (state.textContent ?? "").startsWith("Started new conversation"), () => `state ${state.textContent}`);
        expect(state.textContent).toBe(`Started new conversation with ${name}. Model: chosen by ${name}.`);
      } finally { await finish(); }
    });
  }

  // Before its runtime describes itself, only the model summary fallback
  // (shown in the summary and the inline/touch chip) names the conversation's
  // registered agent rather than a fixed one. The picker row and the trigger's
  // accessible label keep the generic "the agent" wording.
  test(`a runtime that has not described itself yet reads "Let Claude Code choose"`, async () => {
    const models: ChatModel[] = [{ selection: { providerId: "groq", modelId: "llama" }, provider: "Groq", name: "Llama" }];
    const { document, finish, modelReads } = await boot(CLAUDE, { hubServed: false, login: "ok", undescribed: true, models });
    try {
      const summary = document.querySelector<HTMLElement>("#chat-configuration-summary")!;
      await waitUntil(() => modelReads() > 0 && summary.textContent === "Let Claude Code choose", () => `summary ${summary.textContent}`);
      const picker = document.querySelector<HTMLElement>("#chat-configuration-models")!;
      await waitUntil(() => (picker.textContent ?? "").includes("Let the agent choose"), () => `picker ${picker.textContent}`);
      expect(picker.textContent).not.toContain("Claude Code");
      expect(document.querySelector("#chat-configuration-trigger")?.getAttribute("aria-label")).toBe("Chat configuration. Model: chosen by the agent");
      // The inline/touch chip shows the same summary fallback.
      expect(document.querySelector<HTMLElement>("#chat-inline-configuration")!.textContent).toBe("Let Claude Code choose");
    } finally { await finish(); }
  });

  for (const descriptor of [CLAUDE, UNMANAGED]) {
    test(`a usage read the agent could not answer says "${descriptor.name} could not answer"`, async () => {
      const { document, window, finish } = await boot(descriptor, { hubServed: false, login: "ok", ...(descriptor === UNMANAGED ? { runtimeName: "Stub CLI" } : {}), capabilities: ["context", "usage"], readUsage: async () => ({ report: null, reason: "unavailable" }) });
      try {
        const action = () => document.querySelector<HTMLButtonElement>('[data-pane-id="usage"] .pane-action[data-usage-read]');
        await waitUntil(() => action()?.hidden === false, () => `usage action ${action()?.hidden}`);
        action()!.dispatchEvent(new window.Event("click", { bubbles: true }));
        const status = () => document.querySelector("#usage-pane .usage-pane-status")?.textContent;
        await waitUntil(() => status() === `Couldn't read usage · ${descriptor.name} could not answer`, () => `usage status ${status()}`);
      } finally { await finish(); }
    });
  }
});

describe("catalog revisions", () => {
  const model = (limit: number): ChatModel => ({ selection: { providerId: "anthropic", modelId: "opus" }, provider: "Anthropic", name: "Opus", contextLimit: limit, contextWindow: { source: "catalog", freshness: "current" } });

  async function fixture(withOther = false) {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const storage = new Map<string, string>();
    Object.defineProperty(window, "localStorage", { configurable: true, value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    } });
    const { presentationLocalStorage } = await import("../shell/presentation-storage");
    presentationLocalStorage()!.setItem("uatu:chat-presentation", JSON.stringify({ selectedId: "claude:one", lastAgentId: "claude", drafts: {} }));
    const reads: Array<ReturnType<typeof deferred<ChatModel[]>>> = [];
    const readAgents: string[] = [];
    let inventory: Parameters<ChatApiClient["inventoryStream"]>[0] | undefined;
    let statusReads = 0;
    const agent = { id: "claude", name: "Claude Code", capabilities: ["models", "context"] };
    const other = { id: "other", name: "Other", capabilities: ["context"] };
    const descriptor = (described: { id: string; name: string }) => ({ id: described.id, name: described.name, login: TEST_LOGIN });
    const summary = { ...conversation("claude:one"), agent: descriptor(agent) };
    const summaries = [summary, ...(withOther ? [{ ...conversation("other:one"), agent: descriptor(other) }] : [])];
    const api = {
      status: async () => { statusReads += 1; return [agent, ...(withOther ? [other] : [])].map(agent => ({ agent: descriptor(agent), availability: { state: "ready", version: "test", agent } })); },
      conversations: async () => summaries,
      models: (agentId: string) => { readAgents.push(agentId); const read = deferred<ChatModel[]>(); reads.push(read); return read.promise; },
      commands: async () => [],
      modes: async () => [],
      snapshot: async (id: string) => ({ ...snapshot(id), conversation: summaries.find(summary => summary.id === id)!, items: [{ id: "usage:one", type: "assistant_message", createdAt: 2, markdown: "", model: model(200_000).selection, usage: { input: 150_000 } }] }),
      stream: () => ({ close() {} }),
      inventoryStream: (handlers: Parameters<ChatApiClient["inventoryStream"]>[0]) => { inventory = handlers; return { close() {} }; },
      attachmentUrl: (id: string) => `/api/chat/attachments/${id}`,
    } as unknown as ChatApiClient;
    const { initChat } = await import(`./ui.ts?catalog-revisions=${Math.random()}`);
    initChat(api);
    await waitUntil(() => reads.length === 1 && inventory !== undefined);
    const selectionSettled = () => !document.querySelector("#chat-timeline")!.hasAttribute("aria-busy");
    return {
      reads,
      readAgents,
      label: () => document.querySelector("#chat-context-usage-label")?.textContent,
      context: () => document.querySelector("#chat-context")?.textContent,
      select: (id: string) => { const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!; select.value = id; select.dispatchEvent(new Event("change", { bubbles: true })); },
      statusReads: () => statusReads,
      selectionSettled,
      invalidate: (revision: string) => inventory!.invalidation({ type: "conversation.inventory", catalogs: { claude: revision } }),
      recover: () => inventory!.recovered?.(),
      finish: async () => {
        for (const read of reads) read.resolve([]);
        // The context label can update before the selected snapshot's paint
        // settles. Finish that read before flushing presentation on pagehide,
        // so its late completion cannot save through the next fake window.
        await waitUntil(selectionSettled, () => "catalog fixture selection to settle");
        window.dispatchEvent(new Event("pagehide"));
      },
    };
  }

  test("a revision received during initial loading is applied after the catalog is banked", async () => {
    const f = await fixture();
    try {
      f.invalidate("g:1");
      f.invalidate("g:2");
      f.invalidate("g:2");
      f.reads[0]!.resolve([model(200_000)]);
      await waitUntil(() => f.reads.length === 2, () => `${f.reads.length} model reads after bootstrap invalidation`);
      f.invalidate("g:2");
      expect(f.reads).toHaveLength(2);
      f.reads[1]!.resolve([model(1_000_000)]);
      await waitUntil(() => f.label() === "15%", () => `context label ${f.label()}`);
      const before = f.statusReads();
      f.invalidate("g:2");
      await waitUntil(() => f.statusReads() > before);
      expect(f.reads).toHaveLength(2);
    } finally { await f.finish(); }
  });

  test("a failed refresh leaves the same revision eligible for a later tick", async () => {
    const f = await fixture();
    try {
      f.reads[0]!.resolve([model(200_000)]);
      await waitUntil(() => f.label() === "75%");
      f.invalidate("g:2");
      await waitUntil(() => f.reads.length === 2);
      f.reads[1]!.reject(new Error("temporary transport failure"));
      await waitUntil(() => { f.invalidate("g:2"); return f.reads.length === 3; }, () => "retry of unacknowledged revision");
      f.reads[2]!.resolve([model(1_000_000)]);
      await waitUntil(() => f.label() === "15%");
      expect(f.reads).toHaveLength(3);
    } finally { await f.finish(); }
  });

  test("matching ticks received before failure coalesce into one automatic retry", async () => {
    const f = await fixture();
    try {
      f.reads[0]!.resolve([model(200_000)]);
      await waitUntil(() => f.label() === "75%");
      f.invalidate("g:2");
      await waitUntil(() => f.reads.length === 2);
      for (let tick = 0; tick < 4; tick += 1) f.invalidate("g:2");
      expect(f.reads).toHaveLength(2);
      f.reads[1]!.reject(new Error("temporary transport failure"));
      await waitUntil(() => f.reads.length === 3, () => "retry from the already-received invalidation");
      f.reads[2]!.resolve([model(1_000_000)]);
      await waitUntil(() => f.label() === "15%");
      expect(f.reads).toHaveLength(3);
    } finally { await f.finish(); }
  });

  test("a queued retry does not loop on failure without another invalidation", async () => {
    const f = await fixture();
    try {
      f.reads[0]!.resolve([model(200_000)]);
      await waitUntil(() => f.label() === "75%");
      f.invalidate("g:2");
      await waitUntil(() => f.reads.length === 2);
      f.invalidate("g:2");
      f.reads[1]!.reject(new Error("first failure"));
      await waitUntil(() => f.reads.length === 3);
      f.reads[2]!.reject(new Error("retry failure"));
      // Drain completion jobs; the failed retry has no queued demand to run.
      await Bun.sleep(0);
      expect(f.reads).toHaveLength(3);
      expect(f.label()).toBe("75%");
      f.invalidate("g:2");
      await waitUntil(() => f.reads.length === 4);
      f.reads[3]!.resolve([model(1_000_000)]);
      await waitUntil(() => f.label() === "15%");
    } finally { await f.finish(); }
  });

  test("an old queued retry cannot supersede the reconnect's newer refresh", async () => {
    const f = await fixture();
    try {
      f.reads[0]!.resolve([model(200_000)]);
      await waitUntil(() => f.label() === "75%");
      f.invalidate("g:2");
      await waitUntil(() => f.reads.length === 2);
      f.invalidate("g:2");
      f.recover();
      await waitUntil(() => f.reads.length === 3);
      f.reads[1]!.reject(new Error("old request failed"));
      await Bun.sleep(0);
      expect(f.reads).toHaveLength(3);
      f.reads[2]!.resolve([model(1_000_000)]);
      await waitUntil(() => f.label() === "15%");
    } finally { await f.finish(); }
  });

  test("a matching tick during a reconnect refresh retries that request if it fails", async () => {
    const f = await fixture();
    try {
      f.reads[0]!.resolve([model(200_000)]);
      await waitUntil(() => f.label() === "75%");
      f.invalidate("g:2");
      await waitUntil(() => f.reads.length === 2);
      f.recover();
      await waitUntil(() => f.reads.length === 3);
      f.invalidate("g:2");
      f.reads[1]!.reject(new Error("superseded request failed"));
      f.reads[2]!.reject(new Error("reconnect request failed"));
      await waitUntil(() => f.reads.length === 4, () => "retry owned by the reconnect refresh");
      f.reads[3]!.resolve([model(1_000_000)]);
      await waitUntil(() => f.label() === "15%");
      expect(f.reads).toHaveLength(4);
    } finally { await f.finish(); }
  });

  test("a newer revision can finish first without an older refresh overwriting it", async () => {
    const f = await fixture();
    try {
      f.reads[0]!.resolve([model(200_000)]);
      await waitUntil(() => f.label() === "75%");
      f.invalidate("g:2");
      await waitUntil(() => f.reads.length === 2);
      f.invalidate("g:2");
      f.invalidate("g:3");
      await waitUntil(() => f.reads.length === 3);
      f.reads[2]!.resolve([model(1_000_000)]);
      await waitUntil(() => f.label() === "15%");
      f.reads[1]!.resolve([model(500_000)]);
      const before = f.statusReads();
      f.invalidate("g:3");
      await waitUntil(() => f.statusReads() > before);
      expect(f.label()).toBe("15%");
      expect(f.reads).toHaveLength(3);
    } finally { await f.finish(); }
  });

  test("an inactive agent's revision uses its own catalog capabilities", async () => {
    const f = await fixture(true);
    try {
      f.reads[0]!.resolve([model(200_000)]);
      await waitUntil(() => f.label() === "75%");
      f.select("other:one");
      await waitUntil(() => f.context()?.includes("Other") === true);
      const before = f.reads.length;
      f.invalidate("g:2");
      await waitUntil(() => f.reads.length > before, () => "inactive Claude catalog refresh");
      expect(f.readAgents.at(-1)).toBe("claude");
      f.reads.at(-1)!.resolve([model(1_000_000)]);
      await f.reads.at(-1)!.promise;
      expect(f.context()).toContain("Other");
      f.select("claude:one");
      await waitUntil(() => f.label() === "15%");
    } finally { await f.finish(); }
    expect(f.selectionSettled()).toBe(true);
  });
});

describe("quoted command reload", () => {
  test("a command reload that returns after a switch to another agent's conversation leaves that conversation's commands alone", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const storage = new Map<string, string>();
    Object.defineProperty(window, "localStorage", { configurable: true, value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    } });
    const quote = "In `docs/a.md` line 1:\n> Hello";
    const { presentationLocalStorage } = await import("../shell/presentation-storage");
    presentationLocalStorage()!.setItem("uatu:chat-presentation", JSON.stringify({
      selectedId: "claude:one", lastAgentId: "claude", drafts: { "claude:one": "/claude-only" },
      quotes: { "claude:one": [quote], "other:one": [quote] },
    }));
    const claude = { id: "claude", name: "Claude Code", capabilities: ["commands"] };
    const other = { id: "other", name: "Other", capabilities: [] as string[] };
    const descriptor = (described: { id: string; name: string }) => ({ id: described.id, name: described.name, login: TEST_LOGIN });
    const summaries = [{ ...conversation("claude:one"), agent: descriptor(claude) }, { ...conversation("other:one"), agent: descriptor(other) }];
    // Claude's first command read fails; its reload is held until the
    // conversation has changed.
    const held = deferred<ChatCommand[]>();
    let claudeReadCount = 0;
    const prompts: Array<{ conversationId: string; text: string }> = [];
    const api = {
      status: async () => [claude, other].map(agent => ({ agent: descriptor(agent), availability: { state: "ready", version: "test", agent } })),
      conversations: async () => summaries,
      models: async () => [],
      commands: async (agentId: string) => {
        if (agentId !== "claude") return [];
        claudeReadCount += 1;
        if (claudeReadCount === 1) throw new Error("inventory unavailable");
        return await held.promise;
      },
      modes: async () => [],
      snapshot: async (id: string) => ({ ...snapshot(id), conversation: summaries.find(summary => summary.id === id)! }),
      stream: () => ({ close() {} }),
      inventoryStream: () => ({ close() {} }),
      attachmentUrl: (id: string) => `/api/chat/attachments/${id}`,
      prompt: async (conversationId: string, _requestId: string, text: string) => {
        prompts.push({ conversationId, text });
        return { messageId: `message-${prompts.length}`, pending: false, delivery: "queue", configuration: {} };
      },
    } as unknown as ChatApiClient;
    const { initChat } = await import(`./ui.ts?quoted-command-reload=${Math.random()}`);
    initChat(api);
    const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
    const form = document.querySelector<HTMLFormElement>("#chat-composer")!;
    const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
    const error = () => document.querySelector("#chat-composer-error")?.textContent ?? "";
    const settled = () => !document.querySelector("#chat-timeline")!.hasAttribute("aria-busy");
    try {
      await waitUntil(() => select.value === "claude:one" && !form.hidden && claudeReadCount === 1 && settled(), () => `select ${select.value}, reads ${claudeReadCount}`);
      // A quoted message that may be a command: the composer reloads
      // Claude's commands first.
      submit(form, input, "/claude-only");
      await waitUntil(() => claudeReadCount === 2, () => `claude reads ${claudeReadCount}`);
      select.value = "other:one";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await waitUntil(() => document.querySelector("#chat-context")?.textContent?.includes("Other") === true && !form.hidden && settled());
      held.resolve([{ name: "claude-only", description: "Claude only", argumentHint: "", kind: "command" }]);
      await held.promise;
      await Bun.sleep(0);
      // The other agent has no such command: the quoted message is sent.
      submit(form, input, "/claude-only");
      await waitUntil(() => prompts.length === 1 || error() !== "", () => `error ${error()}`);
      expect(error()).toBe("");
      expect(prompts[0]!.conversationId).toBe("other:one");
    } finally {
      await waitUntil(settled);
      window.dispatchEvent(new Event("pagehide"));
    }
  });
});

describe("chat scheduled wakeups", () => {
  test("the composer lists pending wakeups and Release calls the control once, then the state clears", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const fireAt = new Date(2026, 8, 24, 20, 3).getTime();
    const oneShot = { id: "wakeup:w1", type: "scheduled_wakeup" as const, createdAt: 2, wakeupId: "w1", prompt: "check the build", recurring: false, schedule: "3 20 * * *", nextFireAt: fireAt, status: "pending" as const };
    const recurring = { id: "wakeup:c1", type: "scheduled_wakeup" as const, createdAt: 3, wakeupId: "c1", prompt: "poll the queue", recurring: true, schedule: "*/5 * * * *", nextFireAt: fireAt + 60_000, status: "pending" as const };
    const releases: Array<{ conversationId: string; requestId: string }> = [];
    const released = deferred<unknown>();
    let emit: ((event: unknown) => void) | undefined;
    const api = {
      status: async () => ([{
        agent: { id: "test", name: "Test", login: TEST_LOGIN },
        availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: ["scheduled-wakeups"] } },
      }]),
      conversations: async () => [{ ...conversation("one"), status: "scheduled" }],
      commands: async () => [],
      snapshot: async (id: string) => ({ ...snapshot(id), conversation: { ...conversation(id), status: "scheduled" }, items: [{ id: "message:u", type: "user_message", createdAt: 1, text: "wake me later" }, oneShot, recurring] }),
      stream: (_id: string, _cursor: string, handlers: { event(event: unknown, cursor: string): void }) => {
        emit = event => handlers.event(event, "cursor-next");
        return { close() {} };
      },
      inventoryStream: () => ({ close() {} }),
      attachmentUrl: (id: string) => `/api/chat/attachments/${id}`,
      release: async (conversationId: string, requestId: string) => {
        releases.push({ conversationId, requestId });
        return released.promise;
      },
    } as unknown as ChatApiClient;

    try {
      const { initChat } = await import(`./ui.ts?scheduled-wakeups-ui-test=${Date.now()}`);
      initChat(api);
      const panel = () => document.querySelector<HTMLElement>("#chat-scheduled-wakeups")!;
      const button = () => document.querySelector<HTMLButtonElement>("#chat-wakeups-release")!;
      await waitUntil(() => !panel().hidden, () => document.querySelector("#chat-state")?.textContent ?? "no panel");
      const time = "20:03";
      expect(document.querySelector("#chat-scheduled-wakeups-label")?.textContent).toBe(`2 wakeups scheduled · next about ${time}`);
      const rows = [...document.querySelectorAll("#chat-scheduled-wakeups-items li")];
      expect(rows.map(row => row.querySelector(".chat-wakeup-prompt")?.textContent)).toEqual(["check the build", "poll the queue"]);
      expect(rows.map(row => row.querySelector(".chat-wakeup-recurring")?.textContent ?? null)).toEqual([null, "Repeats"]);
      expect(rows[0]!.querySelector(".chat-wakeup-when")?.textContent).toBe(`about ${time}`);
      expect(document.querySelector("#chat-wakeups-release-note")?.textContent).toBe("Releasing cancels every wakeup and ends the agent's session.");
      // Each wakeup has its own Cancel.
      expect(rows.map(row => row.querySelector("[data-cancel-wakeup]")?.getAttribute("data-cancel-wakeup"))).toEqual(["w1", "c1"]);
      expect(document.querySelector(".chat-composer-status")?.getAttribute("data-state")).toBe("scheduled");
      // Pending rows are in the timeline too.
      expect(document.querySelector('#chat-timeline [data-chat-item-id="wakeup:w1"]')?.className).toContain("is-pending");

      button().dispatchEvent(new Event("click", { bubbles: true }));
      await waitUntil(() => releases.length === 1);
      expect(releases[0]!.conversationId).toBe("one");
      // Inert until the agent answers: a second press sends nothing.
      expect(button().disabled).toBe(true);
      expect(button().textContent).toBe("Releasing…");
      button().dispatchEvent(new Event("click", { bubbles: true }));
      await Bun.sleep(5);
      expect(releases).toHaveLength(1);

      // The agent reports the wakeups cancelled and the conversation idle.
      let sequence = 1;
      const frame = (body: Record<string, unknown>) => emit!({ generation: "g", sequence: sequence++, conversationId: "one", ...body });
      frame({ type: "item.upsert", item: { ...oneShot, nextFireAt: undefined, status: "cancelled" } });
      frame({ type: "item.upsert", item: { ...recurring, nextFireAt: undefined, status: "cancelled" } });
      frame({ type: "conversation.status", status: "idle" });
      released.resolve({ released: true });
      await waitUntil(() => panel().hidden === true, () => `panel still shown: ${document.querySelector("#chat-scheduled-wakeups-label")?.textContent}`);
      expect(document.querySelector(".chat-composer-status")?.getAttribute("data-state")).toBe("ready");
      expect(document.querySelector('#chat-timeline [data-chat-item-id="wakeup:w1"] .chat-wakeup-label')?.textContent).toBe("Wakeup cancelled");
    } finally {
      await Bun.sleep(20);
      window.dispatchEvent(new Event("pagehide"));
    }
  });
});

describe("chat paused crons", () => {
  test("a reopened conversation lists its paused cron with a Cancel and no release; Cancel calls the control once", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const paused = { id: "wakeup:c1", type: "scheduled_wakeup" as const, createdAt: 2, wakeupId: "c1", prompt: "poll the queue", recurring: true, schedule: "*/5 * * * *", status: "paused" as const, message: "Paused: the agent's session ended." };
    const cancels: Array<{ conversationId: string; wakeupId: string }> = [];
    const cancelled = deferred<unknown>();
    let emit: ((event: unknown) => void) | undefined;
    const api = {
      status: async () => ([{ agent: { id: "test", name: "Test", login: TEST_LOGIN }, availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: ["scheduled-wakeups"] } } }]),
      conversations: async () => [conversation("one")],
      commands: async () => [],
      snapshot: async (id: string) => ({ ...snapshot(id), items: [{ id: "message:u", type: "user_message", createdAt: 1, text: "poll every five minutes" }, paused] }),
      stream: (_id: string, _cursor: string, handlers: { event(event: unknown, cursor: string): void }) => {
        emit = event => handlers.event(event, "cursor-next");
        return { close() {} };
      },
      inventoryStream: () => ({ close() {} }),
      attachmentUrl: (id: string) => `/api/chat/attachments/${id}`,
      cancelWakeup: async (conversationId: string, wakeupId: string) => { cancels.push({ conversationId, wakeupId }); return cancelled.promise; },
    } as unknown as ChatApiClient;
    try {
      const { initChat } = await import(`./ui.ts?paused-crons-ui-test=${Date.now()}`);
      initChat(api);
      const panel = () => document.querySelector<HTMLElement>("#chat-scheduled-wakeups")!;
      await waitUntil(() => !panel().hidden, () => document.querySelector("#chat-state")?.textContent ?? "no panel");
      expect(document.querySelector("#chat-scheduled-wakeups-label")?.textContent).toBe("1 schedule paused · fires again when this conversation runs");
      expect(document.querySelector("#chat-scheduled-wakeups-items li")?.className).toBe("is-paused");
      expect(document.querySelector("#chat-scheduled-wakeups-items .chat-wakeup-when")?.textContent).toBe("Paused");
      // No session to release: only the per-row Cancel.
      expect(document.querySelector<HTMLElement>(".chat-wakeups-release")?.hidden).toBe(true);
      expect(document.querySelector(".chat-composer-status")?.getAttribute("data-state")).toBe("ready");
      const cancel = () => document.querySelector<HTMLButtonElement>('[data-cancel-wakeup="c1"]')!;
      cancel().dispatchEvent(new Event("click", { bubbles: true }));
      await waitUntil(() => cancels.length === 1);
      expect(cancels[0]).toEqual({ conversationId: "one", wakeupId: "c1" });
      expect(cancel().disabled).toBe(true);
      cancel().dispatchEvent(new Event("click", { bubbles: true }));
      await Bun.sleep(5);
      expect(cancels).toHaveLength(1);
      const { message: _message, ...row } = paused;
      emit!({ generation: "g", sequence: 1, conversationId: "one", type: "item.upsert", item: { ...row, status: "cancelled" } });
      cancelled.resolve({ cancelled: true });
      await waitUntil(() => panel().hidden === true, () => "panel still shown");
      expect(document.querySelector('#chat-timeline [data-chat-item-id="wakeup:c1"] .chat-wakeup-label')?.textContent).toBe("Recurring wakeup cancelled");
    } finally {
      await Bun.sleep(20);
      window.dispatchEvent(new Event("pagehide"));
    }
  });
});

describe("chat cost receipt", () => {
  for (const pendingPriorSnapshot of [false, true]) test(`itemizes three ways, remembers the choice across conversations and a reload, and leaves an agent's own totals alone${pendingPriorSnapshot ? " with a prior page's snapshot still pending" : ""}`, async () => {
    // One storage across two boots: the second boot is the reload.
    const priorSnapshot = deferred<void>();
    let priorSnapshotRequested = false;
    let priorSnapshotReleased = false;
    let priorSaveCompleted = false;
    const makeStorage = () => {
      const stored = new Map<string, string>();
      return {
        get length() { return stored.size; },
        clear() { stored.clear(); },
        getItem: (key: string) => stored.get(key) ?? null,
        key: (index: number) => [...stored.keys()][index] ?? null,
        removeItem: (key: string) => { stored.delete(key); },
        setItem: (key: string, value: string) => {
          stored.set(key, String(value));
          // Observe the old callback's real save regardless of which fixture it
          // targets. The reload assertion below detects cross-page corruption.
          if (priorSnapshotReleased && key.endsWith(":uatu:chat-presentation") && JSON.parse(value).receiptView === undefined) priorSaveCompleted = true;
        },
      };
    };
    const storage = makeStorage();
    const priorStorage = makeStorage();
    const Q = { providerId: "berget", modelId: "qwen" };
    const carrier = (id: string, costUsd: number, agent: string) => ({ id: `usage:${id}`, type: "assistant_message" as const, createdAt: 1, markdown: "", usage: { input: 1_000, output: 10, costUsd }, model: Q, agent });
    const task = (id: string, description: string, kind: string, conversationId: string, costUsd: number, descendants?: unknown[]) => ({
      id, type: "tool" as const, createdAt: 2, name: "task", status: "completed" as const, input: JSON.stringify({ description, subagent_type: kind }),
      childConversationId: conversationId, model: "qwen", usage: { input: 500, output: 5, costUsd }, ...(descendants ? { descendants } : {}),
    });
    const itemsOf: Record<string, unknown[]> = {
      one: [
        { id: "message:u", type: "user_message", createdAt: 0, text: "review the docs" },
        carrier("b", 0.5, "build"),
        task("tool:a", "Summarise README", "general", "ses_a", 0.2),
        task("tool:c", "Audit docs", "general", "ses_c", 0.1, [{ id: "tool:g", parentId: "tool:c", description: "Find files", subagent: "explore", conversationId: "ses_g", model: "qwen", usage: { input: 100, output: 1, costUsd: 0.05 } }]),
        task("tool:a2", "Shorten summary", "general", "ses_a", 0.15),
      ],
      two: [{ id: "message:u", type: "user_message", createdAt: 0, text: "hi" }, carrier("p", 2, "plan")],
      // An agent that tallies the session itself: totals on its report, per model, no receipt.
      tallied: [
        { id: "message:u", type: "user_message", createdAt: 0, text: "hi" },
        { id: "report", type: "context_report", createdAt: 3, total: 10, session: { costUsd: 9, apiDurationMs: 0, durationMs: 0, linesAdded: 0, linesRemoved: 0, models: [
          { id: "opus", input: 1_000, output: 100, cacheRead: 0, cacheWrite: 0, costUsd: 9 }, { id: "haiku", input: 10, output: 1, cacheRead: 0, cacheWrite: 0, costUsd: 0 },
        ] } },
      ],
    };
    const boot = async (tag: string) => {
      const { document, window } = parseHTML(html);
      installDomGlobals(document, window);
      Object.defineProperty(window, "localStorage", { configurable: true, value: tag === "prior" ? priorStorage : storage });
      document.documentElement.setAttribute("data-ui-mode", "desktop");
      document.documentElement.setAttribute("data-chat-panel", "open");
      const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
      let selected = "";
      Object.defineProperty(select, "value", { configurable: true, get: () => selected, set: value => { selected = String(value); } });
      const api = {
        status: async () => ([{ agent: { id: "test", name: "Test", login: TEST_LOGIN }, availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: ["context", "subagents"] } } }]),
        conversations: async () => [conversation("one"), conversation("two"), conversation("tallied")],
        commands: async () => [],
        snapshot: async (id: string) => {
          if (tag === "prior") {
            priorSnapshotRequested = true;
            await priorSnapshot.promise;
          }
          return { ...snapshot(id), items: itemsOf[id] ?? [] };
        },
        stream: () => ({ close() {} }),
        inventoryStream: () => ({ close() {} }),
        attachmentUrl: (id: string) => `/api/chat/attachments/${id}`,
      } as unknown as ChatApiClient;
      const { initChat } = await import(`./ui.ts?receipt-ui-test-${tag}=${Date.now()}`);
      initChat(api);
      const open = async (id: string, cost: string) => {
        if (selected !== id) { select.value = id; select.dispatchEvent(new Event("change", { bubbles: true })); }
        await waitUntil(() => document.querySelector("#chat-plan-session-cost")?.textContent === cost, () => `cost ${document.querySelector("#chat-plan-session-cost")?.textContent} for ${id}`);
      };
      const views = document.querySelector<HTMLElement>("#chat-plan-session-views")!;
      return {
        document, window, open, views,
        heading: () => document.querySelector("#chat-plan-session-heading")!.textContent,
        rows: () => [...document.querySelectorAll("#chat-plan-session-models tr")].map(row => [row.querySelector("td")!.firstChild!.textContent === null ? "" : row.querySelector("td")!.textContent, row.querySelector("td:last-child")!.textContent]),
        total: () => document.querySelector<HTMLElement>("#chat-plan-session-total")!,
        checked: () => [...views.querySelectorAll<HTMLElement>("[data-receipt-view]")].filter(button => button.getAttribute("aria-checked") === "true").map(button => button.dataset.receiptView),
        choose: (view: string) => views.querySelector(`[data-receipt-view="${view}"]`)!.dispatchEvent(new Event("click", { bubbles: true })),
      };
    };

    // Browser windows have separate realms. This harness replaces Bun's one
    // global window; a pending callback must still save to its own page's store.
    let priorOpened: Promise<void> | undefined;
    if (pendingPriorSnapshot) {
      const prior = await boot("prior");
      priorOpened = prior.open("one", "$1.00");
      await waitUntil(() => priorSnapshotRequested);
      prior.window.dispatchEvent(new Event("pagehide"));
    }
    const first = await boot("first");
    try {
      await first.open("one", "$1.00");
      // By agent, to begin with: the named main agent, a line per task each
      // with its own cost, the nested subagent under its launcher.
      expect(first.heading()).toBe("Agent");
      expect(first.views.hidden).toBe(false);
      expect(first.checked()).toEqual(["agents"]);
      expect(first.rows()).toEqual([
        ["buildqwen · main agent", "$0.50"],
        ["general · Summarise READMEqwen", "$0.20"],
        ["general · Audit docsqwen", "$0.10"],
        ["explore · Find filesqwen", "$0.05"],
        ["general · Shorten summaryqwen · same agent as “Summarise README”", "$0.15"],
      ]);
      expect(first.total().hidden).toBe(false);
      expect(first.total().textContent).toContain("Total");
      expect(first.total().querySelector("td:last-child")!.textContent).toBe("$1.00");

      // By type: two generals (one given two tasks) and one explore.
      first.choose("types");
      expect(first.heading()).toBe("Type");
      expect(first.checked()).toEqual(["types"]);
      expect(first.rows()).toEqual([["buildqwen · main agent", "$0.50"], ["2 × generalqwen · 3 tasks", "$0.45"], ["1 × exploreqwen", "$0.05"]]);
      // The arrow keys move the choice, as a radiogroup's do.
      first.views.dispatchEvent(Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "ArrowRight" }));
      expect(first.heading()).toBe("Model");
      expect(first.rows()).toEqual([["qwenbuild · 2 × general · explore", "$1.00"]]);
      expect(first.total().querySelector("td:last-child")!.textContent).toBe("$1.00");

      // The choice is the reader's, not the conversation's.
      await first.open("two", "$2.00");
      expect(first.heading()).toBe("Model");
      expect(first.checked()).toEqual(["models"]);

      // An agent that tallies the session itself reports per model only:
      // nothing to switch between, no total line, its rows as reported.
      await first.open("tallied", "$9.00");
      expect(first.views.hidden).toBe(true);
      expect(first.total().hidden).toBe(true);
      expect(first.heading()).toBe("Model");
      expect(first.rows()).toEqual([["opus", "$9.00"], ["haiku", "$0.00"]]);
      // Back on an itemizable conversation the control returns, still on the reader's choice.
      await first.open("one", "$1.00");
      expect(first.views.hidden).toBe(false);
      expect(first.checked()).toEqual(["models"]);
      first.choose("types");
      expect(first.checked()).toEqual(["types"]);
    } finally {
      await Bun.sleep(20);
      first.window.dispatchEvent(new Event("pagehide"));
    }

    if (pendingPriorSnapshot) {
      // Release an actual in-flight read after pagehide, not another lifecycle
      // event. Wait for its normal queued save, not an arbitrary drain sleep.
      priorSnapshotReleased = true;
      priorSnapshot.resolve();
      await priorOpened;
      await waitUntil(() => priorSaveCompleted, () => "prior page's queued presentation save");
    }
    // Reload: a fresh page over the same storage opens on the remembered choice.
    const second = await boot("second");
    try {
      await second.open("one", "$1.00");
      expect(second.checked()).toEqual(["types"]);
      expect(second.heading()).toBe("Type");
    } finally {
      await Bun.sleep(20);
      second.window.dispatchEvent(new Event("pagehide"));
    }
  });
});

describe("plan usage on demand", () => {
  const boot = async (tag: string, capabilities: string[]) => {
    // One usage-pane module serves every boot in this process: its held
    // report and read handler must not leak from one test into the next.
    resetUsagePaneForTests();
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    // The sidebar (not booted here) hides the Usage pane by default.
    document.querySelector<HTMLElement>('[data-pane-id="usage"]')!.hidden = true;
    const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
    let selected = "";
    Object.defineProperty(select, "value", { configurable: true, get: () => selected, set: value => { selected = String(value); } });
    const reads: string[] = [];
    let usageAsks = 0;
    const stored = { plan: { subscription: "pro", fiveHour: { utilization: 9 }, sevenDay: { utilization: 25 } }, readAt: Date.now() - 12 * 60_000, conversationId: "elsewhere" };
    const itemsOf: Record<string, unknown[]> = {
      standing: [
        { id: "message:u", type: "user_message", createdAt: 0, text: "hi" },
        { id: "notice:limit", type: "notice", createdAt: 1, level: "warning", message: "Approaching the 5-hour limit", code: "rate-limit-warning" },
      ],
      // A report of its own, older than the workspace's last-known one.
      older: [
        { id: "message:u", type: "user_message", createdAt: 0, text: "hi" },
        { id: "context:report:1", type: "context_report", createdAt: Date.now() - 30 * 60_000, total: 10, plan: { subscription: "pro", fiveHour: { utilization: 3 }, sevenDay: { utilization: 25 } } },
      ],
    };
    const api = {
      status: async () => ([{ agent: { id: "test", name: "Test", login: TEST_LOGIN }, availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities } } }]),
      conversations: async () => [conversation("standing"), conversation("older")],
      commands: async () => [],
      usage: async () => { usageAsks += 1; return stored; },
      readUsage: async (_agentId: string, _requestId: string, mode: string) => { reads.push(mode); return { report: { plan: { ...stored.plan, fiveHour: { utilization: 14 } }, readAt: Date.now() } }; },
      snapshot: async (id: string) => ({ ...snapshot(id), items: itemsOf[id] ?? [] }),
      stream: () => ({ close() {} }),
      inventoryStream: () => ({ close() {} }),
      attachmentUrl: (id: string) => `/api/chat/attachments/${id}`,
    } as unknown as ChatApiClient;
    const { initChat } = await import(`./ui.ts?usage-ui-test-${tag}=${Date.now()}`);
    initChat(api);
    select.value = "standing";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return { document, window, select, reads, usageAsks: () => usageAsks };
  };

  test("a conversation's own older report yields to a newer workspace one, so a read answered through another session still lands here", async () => {
    const { document, window, select, reads } = await boot("older", ["context", "usage"]);
    try {
      const summary = document.querySelector<HTMLElement>("#chat-plan-usage-summary")!;
      select.value = "older";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      // The workspace's 12-minute-old report is newer than this conversation's own 30-minute-old one.
      await waitUntil(() => summary.textContent === "Session 9% · Week 25%", () => `summary ${summary.textContent}`);
      document.querySelector<HTMLButtonElement>("#chat-plan-read")!.dispatchEvent(new window.Event("click", { bubbles: true }));
      await waitUntil(() => reads.length === 1, () => `reads ${reads.join(",")}`);
      // The read went through "elsewhere"; the conversation that asked still shows its answer.
      await waitUntil(() => summary.textContent === "Session 14% · Week 25%", () => `summary ${summary.textContent}`);
      expect(document.querySelector("#chat-plan-readout-age")?.textContent).toMatch(/· just now$/);
    } finally {
      await Bun.sleep(20);
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  test("a conversation with only a standing shows it beside the workspace's last-known plan, refreshes it when opened, and reads on demand", async () => {
    const { document, window, reads } = await boot("with", ["context", "usage"]);
    try {
      const summary = document.querySelector<HTMLElement>("#chat-plan-usage-summary")!;
      await waitUntil(() => summary.textContent === "Session 9% · Week 25%", () => `summary ${summary.textContent}`);
      const details = document.querySelector<HTMLElement>("#chat-plan-usage")!;
      expect(details.dataset.level).toBe("warning");
      expect(details.dataset.stale).toBe("true");
      expect(document.querySelector<HTMLElement>("#chat-plan-readout-standing")!.hidden).toBe(false);
      expect(document.querySelector("#chat-plan-readout-standing")?.textContent).toContain("Approaching the 5-hour limit");
      expect(document.querySelector<HTMLElement>("#chat-plan-readout-head")!.hidden).toBe(false);
      expect(document.querySelector("#chat-plan-readout-name")?.textContent).toBe("Pro plan");
      expect(document.querySelector("#chat-plan-readout-age")?.textContent).toMatch(/· 12 min ago$/);
      expect([...document.querySelectorAll("#chat-plan-readout-rows .plan-row-label")].map(node => node.textContent)).toEqual(["Session", "Week"]);
      const read = document.querySelector<HTMLButtonElement>("#chat-plan-read")!;
      expect(read.hidden).toBe(false);
      // Opening the stale readout refreshes through a live session, unasked.
      details.setAttribute("open", "");
      Object.defineProperty(details, "open", { configurable: true, value: true });
      details.dispatchEvent(new window.Event("toggle"));
      await waitUntil(() => reads.length === 1, () => `reads ${reads.join(",")}`);
      expect(reads).toEqual(["live-only"]);
      await waitUntil(() => summary.textContent === "Session 14% · Week 25%", () => `summary ${summary.textContent}`);
      expect(details.dataset.stale).toBeUndefined();
      // The button reads now, starting a session if it must.
      read.dispatchEvent(new window.Event("click", { bubbles: true }));
      await waitUntil(() => reads.length === 2, () => `reads ${reads.join(",")}`);
      expect(reads[1]).toBe("start");
    } finally {
      await Bun.sleep(20);
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  test("an agent idle at load is asked once the inventory has started it; a failed ask is retried and a 409 is final", async () => {
    resetUsagePaneForTests();
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    document.querySelector<HTMLElement>('[data-pane-id="usage"]')!.hidden = true;
    const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
    let selected = "";
    Object.defineProperty(select, "value", { configurable: true, get: () => selected, set: value => { selected = String(value); } });
    const asks: string[] = [];
    const readAgents: string[] = [];
    let failFirst = true;
    let statusCalls = 0;
    const { ChatTransportError } = await import("./client");
    const claude = { id: "claude", name: "Claude Code" };
    const api = {
      // Idle at first: nothing declared yet, as on a fresh workspace process.
      // The poll for a selected not-ready agent then finds it ready.
      status: async () => {
        statusCalls += 1;
        return [
          { agent: CLAUDE_CODE_AGENT, availability: statusCalls === 1 ? { state: "idle" } : { state: "ready", version: "test", agent: { ...claude, capabilities: ["context", "usage"] } } },
          { agent: OPENCODE_AGENT, availability: { state: "idle" } },
        ];
      },
      conversations: async () => [{ id: "claude:c", title: "c", createdAt: 1, updatedAt: 1, status: "idle", agent: CLAUDE_CODE_AGENT }],
      models: async () => [],
      modes: async () => [],
      commands: async () => [],
      usage: async (agentId: string) => {
        asks.push(agentId);
        if (agentId === "opencode") throw new ChatTransportError("this agent does not report plan usage", 409);
        if (failFirst) { failFirst = false; throw new ChatTransportError("Chat request failed (502)", 502); }
        return { plan: { subscription: "pro", fiveHour: { utilization: 9 }, sevenDay: { utilization: 25 } }, readAt: Date.now() };
      },
      readUsage: async (agentId: string) => { readAgents.push(agentId); return { report: null, reason: "no-live-session" }; },
      snapshot: async (id: string) => ({ ...snapshot(id), conversation: { id, title: "c", createdAt: 1, updatedAt: 1, status: "idle", agent: CLAUDE_CODE_AGENT } }),
      stream: () => ({ close() {} }),
      inventoryStream: () => ({ close() {} }),
      attachmentUrl: (id: string) => `/api/chat/attachments/${id}`,
    } as unknown as ChatApiClient;
    const { initChat } = await import(`./ui.ts?usage-ui-test-idle=${Date.now()}`);
    initChat(api);
    try {
      // Both idle agents are asked after the inventory read; OpenCode's 409 is final, Claude's 502 is not.
      await waitUntil(() => asks.length === 2, () => `asks ${asks.join(",")}`);
      expect([...asks].sort()).toEqual(["claude", "opencode"]);
      expect(document.querySelector("#usage-pane .pane-empty")?.textContent).toBe("No usage read yet.");
      // Selecting a conversation under the not-yet-ready agent polls its
      // status; once it reports ready and declaring usage, Claude is asked
      // again — OpenCode, having said 409, is not.
      select.value = "claude:c";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await Bun.sleep(1_700);
      await waitUntil(() => asks.length === 3, () => `asks ${asks.join(",")}`);
      expect(asks.filter(id => id === "opencode")).toHaveLength(1);
      await waitUntil(() => document.querySelector("#usage-pane .usage-pane-head")?.textContent?.startsWith("Pro plan") === true, () => `pane ${document.querySelector("#usage-pane")?.textContent}`);
      // The reads go to the agent that answered with a report.
      document.querySelector<HTMLButtonElement>('[data-pane-id="usage"] .pane-action[data-usage-read]')!.dispatchEvent(new window.Event("click", { bubbles: true }));
      await waitUntil(() => readAgents.length === 1, () => `reads ${readAgents.join(",")}`);
      expect(readAgents).toEqual(["claude"]);
    } finally {
      await Bun.sleep(20);
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  test("an agent that does not report plan usage gets no read control and is never asked", async () => {
    const { document, window, reads, usageAsks } = await boot("without", ["context"]);
    try {
      const summary = document.querySelector<HTMLElement>("#chat-plan-usage-summary")!;
      await waitUntil(() => summary.textContent === "Near rate limit", () => `summary ${summary.textContent}`);
      expect(document.querySelector<HTMLElement>("#chat-plan-readout-head")!.hidden).toBe(true);
      expect(document.querySelector<HTMLButtonElement>("#chat-plan-read")!.hidden).toBe(true);
      expect(usageAsks()).toBe(0);
      expect(reads).toEqual([]);
    } finally {
      await Bun.sleep(20);
      window.dispatchEvent(new Event("pagehide"));
    }
  });
});

describe("chat question anchoring", () => {
  test("revealing a free-form answer hands its timeline's anchor to the question card", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
    let selectedConversation = "";
    Object.defineProperty(select, "value", {
      configurable: true,
      get: () => selectedConversation,
      set: value => { selectedConversation = String(value); },
    });
    const pending = {
      id: "question:q1", type: "question" as const, createdAt: 2, requestId: "q1", status: "pending" as const,
      questions: [{
        prompt: "Which branch?", header: "Branch", multiple: false, allowFreeForm: true,
        options: [{ label: "main", description: "" }],
      }],
    };
    const api = {
      status: async () => ([{
        agent: { id: "test", name: "Test", login: TEST_LOGIN },
        availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: ["questions"] } },
      }]),
      conversations: async () => [conversation("one")],
      commands: async () => [],
      snapshot: async (id: string) => ({ ...snapshot(id), items: [{ id: "message:u", type: "user_message", createdAt: 1, text: "which branch?" }, pending] }),
      stream: () => ({ close() {} }),
      inventoryStream: () => ({ close() {} }),
      attachmentUrl: (id: string) => `/api/chat/attachments/${id}`,
      question: async () => ({ outcome: "answered" }),
    } as unknown as ChatApiClient;

    // The seam under test is the hand-off itself: which owner is asked to
    // hold which item. linkedom has no layout, so the owner's own pinned/
    // unpinned decision cannot be exercised here — the e2e suite does that.
    const { CoordinatedScrollOwner } = await import("./coordinated-scroll");
    const handoffs: Array<{ scroller: string; preferredItemId: string | undefined }> = [];
    const beforeMutation = CoordinatedScrollOwner.prototype.beforeMutation;
    CoordinatedScrollOwner.prototype.beforeMutation = function (this: InstanceType<typeof CoordinatedScrollOwner>, preferredItemId?: string) {
      handoffs.push({ scroller: this.scroller.id, preferredItemId });
      beforeMutation.call(this, preferredItemId);
    };

    try {
      const { initChat } = await import(`./ui.ts?question-anchor-ui-test=${Date.now()}`);
      initChat(api);
      const card = () => document.querySelector<HTMLElement>('[data-chat-item-id="question:q1"]');
      await waitUntil(
        () => card()?.querySelector("[data-question-custom-toggle]") != null,
        () => document.querySelector("#chat-state")?.textContent ?? "no question card",
      );
      const toggle = card()!.querySelector<HTMLInputElement>("[data-question-custom-toggle]")!;
      const editor = card()!.querySelector<HTMLElement>("[data-question-custom-editor]")!;
      expect(editor.hidden).toBe(true);

      // linkedom implements no `form` IDL attribute; the handler reads it.
      Object.defineProperty(toggle, "form", { configurable: true, value: card()!.querySelector("form[data-question-form]") });
      toggle.checked = true;
      handoffs.length = 0;
      toggle.dispatchEvent(new Event("change", { bubbles: true }));

      expect(handoffs).toEqual([{ scroller: "chat-timeline", preferredItemId: "question:q1" }]);
      expect(editor.hidden).toBe(false);

      // No resolvable card: today's behavior, which is no hand-off at all.
      const stray = document.createElement("form");
      stray.setAttribute("data-question-form", "");
      stray.innerHTML = '<fieldset data-question-panel="0"><input type="radio" data-question-custom-toggle></fieldset>';
      document.querySelector<HTMLElement>("#chat-items")!.append(stray);
      const strayToggle = stray.querySelector<HTMLInputElement>("[data-question-custom-toggle]")!;
      Object.defineProperty(strayToggle, "form", { configurable: true, value: stray });
      handoffs.length = 0;
      strayToggle.dispatchEvent(new Event("change", { bubbles: true }));
      expect(handoffs).toEqual([]);
    } finally {
      CoordinatedScrollOwner.prototype.beforeMutation = beforeMutation;
      await Bun.sleep(20);
      window.dispatchEvent(new Event("pagehide"));
    }
  });
});

describe("chat answering state", () => {
  test("explicit selection cannot carry an outgoing answer hold into an incoming paused conversation", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "touch");
    document.documentElement.setAttribute("data-active-tab", "chat");
    stubConversationSelect(document);
    let active: Element | null = null;
    Object.defineProperty(document, "activeElement", { configurable: true, get: () => active });
    const values = new Map<string, string>();
    Object.defineProperty(window, "localStorage", { configurable: true, value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    } });
    const { presentationLocalStorage } = await import("../shell/presentation-storage");
    const paused = { itemId: "message:b", offset: -20 };
    presentationLocalStorage()!.setItem("uatu:chat-presentation", JSON.stringify({ selectedId: "one", anchors: { two: paused } }));
    let opened = "";
    const api = questionApi(document);
    Object.assign(api, {
      conversations: async () => [conversation("one"), conversation("two")],
      snapshot: async (id: string) => ({ ...snapshot(id), items: id === "one" ? [pendingQuestion("q1", 1)] : [
        { id: "message:b", type: "user_message", createdAt: 1, text: "Incoming paused conversation" },
      ] }),
      stream: (id: string) => { opened = id; return { close() {} }; },
    });
    const { TimelineAnchorController } = await import("./anchor");
    const restore = TimelineAnchorController.prototype.restore;
    let parentAnchor: InstanceType<typeof TimelineAnchorController> | null = null;
    TimelineAnchorController.prototype.restore = function (value) { parentAnchor = this; restore.call(this, value); };
    const { CoordinatedScrollOwner } = await import("./coordinated-scroll");
    const hold = CoordinatedScrollOwner.prototype.hold;
    let holds = 0;
    CoordinatedScrollOwner.prototype.hold = function (element, options) { holds += 1; hold.call(this, element, options); };
    const requestFrame = globalThis.requestAnimationFrame;
    const cancelFrame = globalThis.cancelAnimationFrame;
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 100_000;
    try {
      const { initChat } = await import(`./ui.ts?answer-selection=${Date.now()}`);
      initChat(api);
      const card = await waitForQuestionCard(document);
      card.querySelector<HTMLElement>("[data-question-custom-toggle]")!.dispatchEvent(new window.Event("click", { bubbles: true }));
      const field = card.querySelector<HTMLInputElement>("[data-question-custom-input]")!;
      expect(parentAnchor!.isPinned()).toBe(true);
      active = field;
      field.dispatchEvent(new window.Event("focusin", { bubbles: true }));
      await Bun.sleep(20);
      expect(holds).toBe(1);
      holds = 0;
      // A notification/selection can arrive without blurring A. Let B's fast
      // snapshot complete while A's clearing paint is still queued in rAF.
      globalThis.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId; };
      globalThis.cancelAnimationFrame = id => { if (!frames.delete(id)) cancelFrame(id); };
      const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
      select.value = "two";
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
      await waitUntil(() => opened === "two");
      expect(field.isConnected).toBe(true);
      expect(parentAnchor!.currentAnchor()).toEqual(paused);
      expect(parentAnchor!.isPinned()).toBe(false);
      // Run the real render and post-paint focus cleanup, then its coordinated
      // scroll work. An outgoing hold must not repin B when A is removed.
      for (let pass = 0; pass < 10 && frames.size > 0; pass += 1) {
        const pending = [...frames];
        for (const [id, callback] of pending) if (frames.delete(id)) callback(performance.now() + pass * 16);
        await Promise.resolve();
      }
      expect(field.isConnected).toBe(false);
      expect(parentAnchor!.isPinned()).toBe(false);
      expect(parentAnchor!.currentAnchor()).toEqual(paused);
      expect(holds).toBe(0);
    } finally {
      globalThis.requestAnimationFrame = requestFrame;
      globalThis.cancelAnimationFrame = cancelFrame;
      TimelineAnchorController.prototype.restore = restore;
      CoordinatedScrollOwner.prototype.hold = hold;
      frames.clear();
      window.dispatchEvent(new Event("pagehide"));
      delete (window as unknown as { localStorage?: Storage }).localStorage;
    }
  });

  for (const change of ["remove", "refresh", "released-refresh"] as const) test(`focused answer reconciles after snapshot ${change} without focusout`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "touch");
    document.documentElement.setAttribute("data-active-tab", "chat");
    stubConversationSelect(document);
    let active: Element | null = null;
    Object.defineProperty(document, "activeElement", { configurable: true, get: () => active });
    let items: unknown[] = [{ id: "message:u", type: "user_message", createdAt: 1, text: "which branch?" }, pendingQuestion("q1", 2)];
    let handlers: { resync(): void } | null = null;
    const api = questionApi(document, { items: () => items, stream: value => { handlers = value; } });
    const { CoordinatedScrollOwner } = await import("./coordinated-scroll");
    const hold = CoordinatedScrollOwner.prototype.hold;
    const release = CoordinatedScrollOwner.prototype.release;
    const holds: Element[] = [];
    const releases: string[] = [];
    let answerOwner: InstanceType<typeof CoordinatedScrollOwner> | null = null;
    CoordinatedScrollOwner.prototype.hold = function (element, options) { answerOwner = this; holds.push(element); hold.call(this, element, options); };
    CoordinatedScrollOwner.prototype.release = function () { releases.push(this.scroller.id); release.call(this); };
    try {
      const { initChat } = await import(`./ui.ts?answer-snapshot=${change}-${Date.now()}`);
      initChat(api);
      const card = await waitForQuestionCard(document);
      card.querySelector<HTMLElement>("[data-question-custom-toggle]")!.dispatchEvent(new window.Event("click", { bubbles: true }));
      const field = card.querySelector<HTMLInputElement>("[data-question-custom-input]")!;
      active = field;
      field.dispatchEvent(new window.Event("focusin", { bubbles: true }));
      expect(document.documentElement.hasAttribute("data-chat-answering")).toBe(true);
      if (change === "released-refresh") answerOwner!.pause();
      holds.length = 0;
      releases.length = 0;
      if (change === "remove") items = items.slice(0, 1);
      handlers!.resync();
      await Bun.sleep(80);
      if (change === "remove") {
        expect(field.isConnected).toBe(false);
        expect(document.documentElement.hasAttribute("data-chat-answering")).toBe(false);
        expect(document.documentElement.hasAttribute("data-chat-editing")).toBe(false);
        expect(releases).toContain("chat-timeline");
      } else {
        expect(field.isConnected).toBe(true);
        expect(holds.length).toBe(change === "refresh" ? 1 : 0);
        if (change === "refresh") expect(holds[0] === field).toBe(true);
      }
    } finally {
      CoordinatedScrollOwner.prototype.hold = hold;
      CoordinatedScrollOwner.prototype.release = release;
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  test("a request's answer field puts the surface in the answering state; the composer does not", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    // linkedom tracks no focus at all, so the state the handler reads is
    // supplied here and the events that drive it are dispatched directly.
    let active: Element | null = null;
    Object.defineProperty(document, "activeElement", { configurable: true, get: () => active });
    const focus = (element: Element) => { active = element; element.dispatchEvent(new window.Event("focusin", { bubbles: true })); };
    const blur = async (element: Element) => {
      active = document.body;
      element.dispatchEvent(new window.Event("focusout", { bubbles: true }));
      await Bun.sleep(1);
    };
    const api = questionApi(document);
    try {
      const { initChat } = await import(`./ui.ts?answering-ui-test=${Date.now()}`);
      initChat(api);
      const card = await waitForQuestionCard(document);
      const toggle = card.querySelector<HTMLInputElement>("[data-question-custom-toggle]")!;
      Object.defineProperty(toggle, "form", { configurable: true, value: card.querySelector("form[data-question-form]") });
      toggle.checked = true;
      toggle.dispatchEvent(new Event("change", { bubbles: true }));
      const answerField = card.querySelector<HTMLInputElement>("[data-question-custom-input]")!;

      focus(answerField);
      expect(document.documentElement.hasAttribute("data-chat-answering")).toBe(true);
      expect(document.documentElement.hasAttribute("data-chat-editing")).toBe(true);

      await blur(answerField);
      expect(document.documentElement.hasAttribute("data-chat-answering")).toBe(false);
      expect(document.documentElement.hasAttribute("data-chat-editing")).toBe(false);

      // The composer is editing, but it is not answering a request: the
      // chrome that the answering state clears includes the composer itself.
      focus(document.querySelector<HTMLTextAreaElement>("#chat-input")!);
      expect(document.documentElement.hasAttribute("data-chat-editing")).toBe(true);
      expect(document.documentElement.hasAttribute("data-chat-answering")).toBe(false);
    } finally {
      document.documentElement.removeAttribute("data-chat-answering");
      document.documentElement.removeAttribute("data-chat-editing");
      document.documentElement.removeAttribute("data-chat-input-focused");
      await Bun.sleep(20);
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  test("the answered field's timeline is held while it has focus and released when it loses it", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "touch");
    document.documentElement.setAttribute("data-active-tab", "chat");
    stubConversationSelect(document);
    let active: Element | null = null;
    Object.defineProperty(document, "activeElement", { configurable: true, get: () => active });
    const focus = (element: Element) => { active = element; element.dispatchEvent(new window.Event("focusin", { bubbles: true })); };
    const blur = async (element: Element) => {
      active = document.body;
      element.dispatchEvent(new window.Event("focusout", { bubbles: true }));
      await Bun.sleep(1);
    };
    // The seam is which owner is asked to hold what: the hold's own defence
    // of the position is the coordinated owner's unit case, and the platform
    // autoscroll it defends against is the browser suite's.
    const { CoordinatedScrollOwner } = await import("./coordinated-scroll");
    const holds: Array<{ scroller: string; element: Element; align: string | undefined }> = [];
    const placements: Array<RevealOptions | undefined> = [];
    const releases: string[] = [];
    const hold = CoordinatedScrollOwner.prototype.hold;
    const release = CoordinatedScrollOwner.prototype.release;
    CoordinatedScrollOwner.prototype.hold = function (this: InstanceType<typeof CoordinatedScrollOwner>, element: HTMLElement, options?: RevealOptions) {
      holds.push({ scroller: this.scroller.id, element, align: options?.align });
      placements.push(options);
      hold.call(this, element, options);
    };
    CoordinatedScrollOwner.prototype.release = function (this: InstanceType<typeof CoordinatedScrollOwner>) {
      releases.push(this.scroller.id);
      release.call(this);
    };
    try {
      const { initChat } = await import(`./ui.ts?answer-hold-ui-test=${Date.now()}`);
      initChat(questionApi(document));
      const card = await waitForQuestionCard(document);
      const toggle = card.querySelector<HTMLInputElement>("[data-question-custom-toggle]")!;
      Object.defineProperty(toggle, "form", { configurable: true, value: card.querySelector("form[data-question-form]") });
      toggle.checked = true;
      toggle.dispatchEvent(new Event("change", { bubbles: true }));
      const answerField = card.querySelector<HTMLInputElement>("[data-question-custom-input]")!;
      holds.length = 0;
      releases.length = 0;

      focus(answerField);
      // On touch the field is held against the bottom of the band left above
      // the keyboard, and the row carrying Answer and Reject is held with it:
      // placing the field alone could leave its own buttons covered.
      expect(holds).toEqual([{ scroller: "chat-timeline", element: answerField, align: "end" }]);
      expect(placements[0]?.extent).toBe(card.querySelector<HTMLElement>("form[data-question-form] .chat-request-actions")!);
      expect(releases).toEqual([]);

      await blur(answerField);
      // Both owners: by now the field may not be in the timeline that held it,
      // and releasing an owner that holds nothing does nothing.
      expect(releases).toContain("chat-timeline");
      expect(holds).toHaveLength(1);

      // The composer is editing, not answering: nothing is held for it.
      focus(document.querySelector<HTMLTextAreaElement>("#chat-input")!);
      expect(holds).toHaveLength(1);
    } finally {
      CoordinatedScrollOwner.prototype.hold = hold;
      CoordinatedScrollOwner.prototype.release = release;
      document.documentElement.removeAttribute("data-chat-answering");
      document.documentElement.removeAttribute("data-chat-editing");
      document.documentElement.removeAttribute("data-chat-input-focused");
      await Bun.sleep(20);
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  for (const lifecycle of ["transfer", "resume"] as const) test(`answer hold follows ${lifecycle} in parent and drill-down`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "touch");
    document.documentElement.setAttribute("data-active-tab", "chat");
    stubConversationSelect(document);
    let active: Element | null = null;
    let visibility = "visible";
    Object.defineProperty(document, "activeElement", { configurable: true, get: () => active });
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
    const focus = (element: Element) => { active = element; element.dispatchEvent(new window.Event("focusin", { bubbles: true })); };
    const { CoordinatedScrollOwner } = await import("./coordinated-scroll");
    const calls: Array<{ kind: string; scroller: string; element?: Element }> = [];
    const hold = CoordinatedScrollOwner.prototype.hold;
    const release = CoordinatedScrollOwner.prototype.release;
    CoordinatedScrollOwner.prototype.hold = function (element, options) {
      calls.push({ kind: "hold", scroller: this.scroller.id, element });
      hold.call(this, element, options);
    };
    CoordinatedScrollOwner.prototype.release = function () {
      calls.push({ kind: "release", scroller: this.scroller.id });
      release.call(this);
    };
    try {
      const { initChat } = await import(`./ui.ts?answer-lifecycle=${lifecycle}-${Date.now()}`);
      initChat(questionApi(document));
      await waitForQuestionCard(document);
      // Synthetic request controls isolate focus ownership from rendering and
      // provider request ordering; real independently-owned requests are E2E.
      for (const id of ["chat-timeline", "chat-drilldown-timeline"]) {
        const request = document.createElement("div");
        request.className = "chat-request";
        const first = document.createElement("input");
        const second = document.createElement("input");
        request.append(first, second);
        document.getElementById(id)!.append(request);
        focus(first);
        calls.length = 0;
        if (lifecycle === "transfer") {
          focus(second);
          expect(calls.filter(call => call.kind === "hold").map(call => ({ scroller: call.scroller, correctField: call.element === second }))).toEqual([{ scroller: id, correctField: true }]);
          expect(calls.findIndex(call => call.kind === "release")).toBeLessThan(calls.findIndex(call => call.kind === "hold"));
        } else {
          visibility = "hidden";
          document.dispatchEvent(new window.Event("visibilitychange"));
          visibility = "visible";
          document.dispatchEvent(new window.Event("visibilitychange"));
          expect(calls.filter(call => call.kind === "hold").map(call => ({ scroller: call.scroller, correctField: call.element === first }))).toEqual([{ scroller: id, correctField: true }]);
        }
        calls.length = 0;
        // Repeated focus sync/viewport corrections must not undo a gesture's
        // release by installing the same hold again.
        focus(active!);
        expect(calls.filter(call => call.kind === "hold")).toEqual([]);
      }
    } finally {
      CoordinatedScrollOwner.prototype.hold = hold;
      CoordinatedScrollOwner.prototype.release = release;
      await Bun.sleep(20);
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  test("on desktop the answered field is held with the minimal move", async () => {
    // The end alignment exists because a keyboard covers the chrome and the
    // question has to be pressed against what is left. Nothing covers it on
    // desktop, so there is no band to press against and moving a card the
    // reader can already see would be a jump bought for nothing. What the
    // field is held *with* is unchanged: the extent is not device-dependent.
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    let active: Element | null = null;
    Object.defineProperty(document, "activeElement", { configurable: true, get: () => active });
    const focus = (element: Element) => { active = element; element.dispatchEvent(new window.Event("focusin", { bubbles: true })); };
    const { CoordinatedScrollOwner } = await import("./coordinated-scroll");
    const placements: Array<RevealOptions | undefined> = [];
    const hold = CoordinatedScrollOwner.prototype.hold;
    CoordinatedScrollOwner.prototype.hold = function (this: InstanceType<typeof CoordinatedScrollOwner>, element: HTMLElement, options?: RevealOptions) {
      placements.push(options);
      hold.call(this, element, options);
    };
    try {
      const { initChat } = await import(`./ui.ts?answer-hold-desktop-ui-test=${Date.now()}`);
      initChat(questionApi(document));
      const card = await waitForQuestionCard(document);
      const toggle = card.querySelector<HTMLInputElement>("[data-question-custom-toggle]")!;
      Object.defineProperty(toggle, "form", { configurable: true, value: card.querySelector("form[data-question-form]") });
      toggle.checked = true;
      toggle.dispatchEvent(new Event("change", { bubbles: true }));
      const answerField = card.querySelector<HTMLInputElement>("[data-question-custom-input]")!;
      placements.length = 0;

      focus(answerField);
      expect(placements.map(placement => placement?.align)).toEqual(["nearest"]);
      expect(placements[0]?.extent).toBe(card.querySelector<HTMLElement>("form[data-question-form] .chat-request-actions")!);
    } finally {
      CoordinatedScrollOwner.prototype.hold = hold;
      document.documentElement.removeAttribute("data-chat-answering");
      document.documentElement.removeAttribute("data-chat-editing");
      document.documentElement.removeAttribute("data-chat-input-focused");
      await Bun.sleep(20);
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  test("Latest preserves touch composer focus without cancelling the pointer sequence or taking over request focus", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "touch");
    document.documentElement.setAttribute("data-active-tab", "chat");
    stubConversationSelect(document);
    let active: Element | null = null;
    Object.defineProperty(document, "activeElement", { configurable: true, get: () => active });
    const press = (element: Element, type: string, pointerType = "touch") => {
      const event = Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), { pointerType });
      element.dispatchEvent(event);
      return event.defaultPrevented;
    };
    try {
      const { initChat } = await import(`./ui.ts?latest-composer-focus=${Date.now()}`);
      initChat(questionApi(document));
      const card = await waitForQuestionCard(document);
      const composer = document.querySelector("#chat-input")!;
      const requestField = card.querySelector("[data-question-custom-input]")!;
      expect(requestField).not.toBeNull();
      for (const id of ["chat-latest", "chat-drilldown-latest"]) {
        const latest = document.getElementById(id)!;
        active = composer;
        expect(press(latest, "pointerdown")).toBe(false);
        expect(press(latest, "mousedown")).toBe(true);
        // A trackpad in touch UI causes the same tab-bar reflow.
        expect(press(latest, "mousedown", "mouse")).toBe(true);
        active = requestField;
        expect(press(latest, "mousedown")).toBe(false);
        active = null;
        expect(press(latest, "mousedown")).toBe(false);
        active = composer;
        document.documentElement.setAttribute("data-ui-mode", "desktop");
        expect(press(latest, "mousedown", "mouse")).toBe(false);
        document.documentElement.setAttribute("data-ui-mode", "touch");
      }
    } finally { window.dispatchEvent(new Event("pagehide")); }
  });

  test("a press on a request's answer controls does not blur the field first, whatever the pointer", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "touch");
    document.documentElement.setAttribute("data-active-tab", "chat");
    stubConversationSelect(document);
    const permission = {
      id: "permission:p1", type: "permission" as const, createdAt: 3, requestId: "p1", status: "pending" as const,
      action: "Run git status", resources: ["git status"],
    };
    const prompt = { id: "message:u", type: "user_message" as const, createdAt: 1, text: "which branch?" };
    // Only a conversation's newest request is answerable, so the question and
    // the permission are shown in turn rather than together.
    let items: unknown[] = [prompt, pendingQuestion("q1", 2)];
    let handlers: { resync(): void } | null = null;
    const api = questionApi(document, {
      items: () => items,
      stream: (streamHandlers: { resync(): void }) => { handlers = streamHandlers; },
    });
    const press = (element: Element, pointerType: string) => {
      const event = Object.assign(new window.Event("mousedown", { bubbles: true, cancelable: true }), { pointerType });
      element.dispatchEvent(event as unknown as Event);
      return event.defaultPrevented;
    };
    try {
      const { initChat } = await import(`./ui.ts?answer-press-ui-test=${Date.now()}`);
      initChat(api);
      const card = await waitForQuestionCard(document);
      // The state the guard reads, derived by `syncEditingFocus` and pinned
      // by the answering-state case above; set here so this case is about
      // which presses the guard intercepts.
      const answering = (on: boolean) => document.documentElement.toggleAttribute("data-chat-answering", on);

      // Nothing is being answered, so no press can blur a field and reflow
      // the card: every pointer keeps ordinary behavior.
      expect(press(card.querySelector("[data-question-primary]")!, "touch")).toBe(false);
      expect(press(card.querySelector("[data-question-primary]")!, "mouse")).toBe(false);

      answering(true);
      // Cancelling touch pointerdown suppresses the compatibility click in
      // WebKit. Let the pointer sequence through; only its mousedown default
      // (the focus transfer) is prevented.
      const touchDown = Object.assign(new window.Event("pointerdown", { bubbles: true, cancelable: true }), { pointerType: "touch" });
      card.querySelector("[data-question-primary]")!.dispatchEvent(touchDown);
      expect(touchDown.defaultPrevented).toBe(false);
      // The controls that resolve a request: pressing them must not take
      // focus off an open answer field and reflow the card under the pointer.
      // The pointer type is not the question — a trackpad on an iPad's
      // keyboard case moves the card exactly as a finger does.
      expect(press(card.querySelector("[data-question-primary]")!, "touch")).toBe(true);
      expect(press(card.querySelector("[data-question-reject]")!, "touch")).toBe(true);
      expect(press(card.querySelector("[data-question-primary]")!, "mouse")).toBe(true);
      expect(press(card.querySelector("[data-question-reject]")!, "pen")).toBe(true);

      // Ordinary targets keep ordinary behavior even while answering.
      expect(press(card.querySelector("[data-question-custom-toggle]")!, "touch")).toBe(false);
      expect(press(card.querySelector("summary")!, "touch")).toBe(false);

      // Preventing the default on mousedown does not cancel the click the
      // card resolves on: rejecting the question still reaches the agent.
      const rejects: string[] = [];
      Object.assign(api, { question: async (_conversationId: string, itemId: string) => { rejects.push(itemId); return { outcome: "rejected" }; } });
      card.querySelector<HTMLButtonElement>("[data-question-reject]")!.dispatchEvent(new window.Event("click", { bubbles: true }) as unknown as Event);
      await waitUntil(() => rejects.length === 1, () => `rejects ${rejects.join(",")}`);

      items = [prompt, permission];
      handlers!.resync();
      await waitUntil(
        () => document.querySelector('[data-chat-item-id="permission:p1"] [data-permission-outcome]') != null,
        () => document.querySelector("#chat-items")?.textContent ?? "no permission card",
      );
      const permissionCard = document.querySelector<HTMLElement>('[data-chat-item-id="permission:p1"]')!;
      expect(press(permissionCard.querySelector('[data-permission-outcome="approved-session"]')!, "touch")).toBe(true);
      expect(press(permissionCard.querySelector('[data-permission-outcome="approved-session"]')!, "mouse")).toBe(true);
      expect(press(permissionCard.querySelector("summary")!, "touch")).toBe(false);
    } finally {
      document.documentElement.removeAttribute("data-chat-answering");
      document.documentElement.removeAttribute("data-chat-editing");
      document.documentElement.removeAttribute("data-chat-input-focused");
      await Bun.sleep(20);
      window.dispatchEvent(new Event("pagehide"));
    }
  });
});

function controlAnimationFrames() {
  const request = globalThis.requestAnimationFrame, cancel = globalThis.cancelAnimationFrame;
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0, timestamp = performance.now();
  globalThis.requestAnimationFrame = callback => { frames.set(++id, callback); return id; };
  globalThis.cancelAnimationFrame = id => { frames.delete(id); };
  const step = () => {
    timestamp += 20;
    for (const [id, callback] of [...frames]) if (frames.delete(id)) callback(timestamp);
  };
  return { frames, step, drain: () => { for (let n = 0; n < 40 && frames.size; n++) step(); }, restore: () => {
    globalThis.requestAnimationFrame = request;
    globalThis.cancelAnimationFrame = cancel;
  } };
}

describe("chat outstanding-request pill", () => {
  test("request pill navigation survives active smooth follow and later content", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const timeline = document.querySelector<HTMLElement>("#chat-timeline")!;
    let height = 2000;
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: () => height },
    });
    timeline.scrollTop = 0;
    const rect = (top: number, size: number) => ({ top, bottom: top + size, height: size, left: 0, right: 640, width: 640 }) as DOMRect;
    timeline.getBoundingClientRect = () => rect(0, 400);
    const prototype = window.HTMLElement.prototype, originalBounds = prototype.getBoundingClientRect;
    prototype.getBoundingClientRect = function () {
      const id = this.getAttribute("data-chat-item-id");
      if (id === "message:initial") return rect(-timeline.scrollTop, 2000);
      if (id === "message:append") return rect(2000 - timeline.scrollTop, 800);
      if (id === "question:q1") return rect(2800 - timeline.scrollTop, 200);
      if (id === "message:tail") return rect(3000 - timeline.scrollTop, 1000);
      return originalBounds.call(this);
    };
    const api = questionApi(document, { items: () => [{ id: "message:initial", type: "user_message", createdAt: 1, text: "Initial transcript" }] });
    let stream: Parameters<ChatApiClient["stream"]>[2] | undefined;
    api.stream = (_id, _cursor, handlers) => { stream = handlers; return { close() {} }; };
    const { step, drain, restore } = controlAnimationFrames();
    const upsert = (item: unknown, sequence: number) => stream!.event({ type: "item.upsert", conversationId: "one", generation: "g", sequence,
      item: item as ConversationSnapshot["items"][number] }, `navigation-${sequence}`);
    try {
      const { initChat } = await import(`./ui.ts?request-follow-navigation=${Date.now()}`);
      initChat(api);
      await waitUntil(() => { drain(); return !!stream && timeline.scrollTop === 1600; });
      height = 4000;
      upsert({ id: "message:append", type: "assistant_message", createdAt: 2, markdown: "Appended response before the request" }, 1);
      upsert(pendingQuestion("q1", 3), 2);
      upsert({ id: "message:tail", type: "assistant_message", createdAt: 4, markdown: "Output below the request" }, 3);
      await waitUntil(() => { step(); return !!document.querySelector('[data-chat-item-id="question:q1"]') && timeline.scrollTop > 1600; });
      const card = document.querySelector<HTMLElement>('[data-chat-item-id="question:q1"]')!;
      expect(card.getBoundingClientRect().top).toBeGreaterThan(400);
      expect(timeline.scrollTop).toBeLessThan(2700);
      let nativeReveals = 0, focuses = 0;
      // Only supply missing browser primitives: the real pill handler must
      // choose the card, coordinate its reveal and focus it without a second
      // native scroll writer.
      Object.defineProperty(card, "scrollIntoView", { configurable: true, value: () => {
        nativeReveals++;
        timeline.scrollTop = 2800 - (400 - 200) / 2;
        timeline.dispatchEvent(new window.Event("scroll"));
      } });
      const summary = card.querySelector("summary")!;
      Object.defineProperty(summary, "focus", { configurable: true, value: (options?: FocusOptions) => {
        focuses++;
        expect(options?.preventScroll).toBe(true);
        Object.defineProperty(document, "activeElement", { configurable: true, get: () => summary });
        summary.dispatchEvent(new window.Event("focusin", { bubbles: true }));
      } });
      const pill = document.querySelector<HTMLButtonElement>("#chat-requests-jump")!;
      expect(pill.dataset.requestTarget).toBe("question:q1");
      pill.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(nativeReveals).toBe(0);
      expect(focuses).toBe(0);
      step();
      expect(focuses).toBe(1);
      expect(card.getBoundingClientRect().top).toBe(100);
      drain();
      expect(card.getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
      height = 4400;
      upsert({ id: "message:tail", type: "assistant_message", createdAt: 4, markdown: "Later output below the request" }, 4);
      await waitUntil(() => { drain(); return timeline.textContent!.includes("Later output below the request"); });
      expect(card.getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
      expect(card.getBoundingClientRect().bottom).toBeLessThanOrEqual(400);
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      restore();
      prototype.getBoundingClientRect = originalBounds;
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  for (const scenario of ["paused", "following", "removed", "resolved", "new head", "wheel", "key", "focus", "Latest", "departure", "removed after refresh", "new head after refresh", "focus after refresh", "departure after refresh"] as const) test(`request pill across completed passive refresh: ${scenario}`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const timeline = document.querySelector<HTMLElement>("#chat-timeline")!;
    const items = document.querySelector<HTMLElement>("#chat-items")!;
    const card = () => items.querySelector<HTMLElement>('[data-chat-item-id="permission:passive"]');
    const prefixHeight = () => items.querySelector('[data-chat-item-id="message:passive-before"]')?.textContent?.includes("Expanded response") ? 2800 : 800;
    const tailHeight = () => items.querySelector('[data-chat-item-id="message:passive-after"]')?.textContent?.includes("Later output") ? 1400 : 1000;
    const hasEarlier = () => !!items.querySelector('[data-chat-item-id="permission:earlier"]');
    const extent = () => items.querySelector('[data-chat-item-id="message:passive-before"]')
      ? prefixHeight() + items.querySelectorAll('[data-chat-item-id^="permission:"]').length * 200 + tailHeight() : 400;
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: extent },
    });
    timeline.scrollTop = 0;
    const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 640, width: 640 }) as DOMRect;
    timeline.getBoundingClientRect = () => rect(0, 400);
    items.getBoundingClientRect = () => rect(-timeline.scrollTop, extent());
    const prototype = window.HTMLElement.prototype, originalBounds = prototype.getBoundingClientRect, originalFocus = prototype.focus;
    prototype.getBoundingClientRect = function () {
      const id = this.getAttribute("data-chat-item-id");
      if (id === "message:passive-before") return rect(-timeline.scrollTop, prefixHeight());
      if (id === "permission:earlier") return rect(prefixHeight() - timeline.scrollTop, 200);
      if (id === "permission:passive") return rect(prefixHeight() + (hasEarlier() ? 200 : 0) - timeline.scrollTop, 200);
      if (id === "message:passive-after") return rect(extent() - tailHeight() - timeline.scrollTop, tailHeight());
      return originalBounds.call(this);
    };
    let active: HTMLElement | null = null;
    const focusedRequests: HTMLElement[] = [];
    Object.defineProperty(document, "activeElement", { configurable: true, get: () => active && document.contains(active) ? active : document.body });
    prototype.focus = function () {
      active = this;
      if (this.closest('[data-chat-item-id^="permission:"]')) focusedRequests.push(this);
      this.dispatchEvent(new window.Event("focusin", { bubbles: true }));
    };
    const permission = { id: "permission:passive", type: "permission" as const, createdAt: 2, requestId: "passive",
      action: "bash", resources: ["git status --short"], status: "pending" as const };
    const before = { id: "message:passive-before", type: "assistant_message" as const, createdAt: 1, markdown: "Initial response" };
    const after = { id: "message:passive-after", type: "assistant_message" as const, createdAt: 3, markdown: "Output after request" };
    const cursorAt = (sequence: number) => btoa(JSON.stringify({ v: 1, g: "g", s: sequence }));
    const refreshedItems: ConversationSnapshot["items"] = [
      { ...before, markdown: "Expanded response before request" },
      ...(scenario === "new head" ? [{ ...permission, id: "permission:earlier", requestId: "earlier", createdAt: 0, queueOrder: 0 }] : []),
      ...(scenario === "removed" ? [] : [{ ...permission, resources: ["git branch --show-current"],
        ...(scenario === "resolved" ? { status: "resolved" as const, outcome: "approved-once" as const } : {}) }]),
      after,
    ];
    const refresh = deferred<ConversationSnapshot>();
    const api = questionApi(document, { conversations: ["one", "two"], capabilities: ["permissions"] });
    let reads = 0, oneStreams = 0, otherStreams = 0;
    let stream: Parameters<ChatApiClient["stream"]>[2] | undefined;
    api.snapshot = async id => id === "two" ? { ...snapshot(id), items: [{ id: "message:other", type: "user_message", createdAt: 1, text: "Other conversation" }] }
      : ++reads === 1 ? { ...snapshot(id), items: [before, permission, after] } : refresh.promise;
    api.stream = (id, _cursor, handlers) => { if (id === "one") { stream = handlers; oneStreams++; } else otherStreams++; return { close() {} }; };
    const { frames, drain, restore } = controlAnimationFrames();
    const reading = () => ({ top: card()!.getBoundingClientRect().top, bottom: card()!.getBoundingClientRect().bottom,
      focused: document.activeElement === card()!.querySelector("summary") });
    try {
      const { initChat } = await import(`./ui.ts?passive-request-navigation=${scenario}-${Date.now()}`);
      initChat(api);
      await waitUntil(() => { drain(); return oneStreams === 1 && !!card() && timeline.scrollTop === 1600; });
      if (scenario !== "following") {
        timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -1 }));
        timeline.scrollTop = 200; timeline.dispatchEvent(new window.Event("scroll"));
      }
      if (scenario === "Latest") {
        stream!.event({ type: "item.upsert", conversationId: "one", generation: "g", sequence: 1,
          item: { ...after, markdown: "Unread output before refresh" } }, cursorAt(1));
        await waitUntil(() => { drain(); return timeline.textContent!.includes("Unread output before refresh"); });
      }
      drain();
      expect(frames.size).toBe(0);
      const oldCard = card()!;
      const pill = document.querySelector<HTMLButtonElement>("#chat-requests-jump")!;
      expect(pill.hidden).toBe(false);
      pill.click();
      stream!.resync();
      await waitUntil(() => reads === 2);
      const otherFocus = document.querySelector<HTMLButtonElement>("#chat-new-conversation")!;
      if (scenario === "wheel" || scenario === "key") {
        timeline.dispatchEvent(Object.assign(new window.Event(scenario === "wheel" ? "wheel" : "keydown", { bubbles: true }),
          scenario === "wheel" ? { deltaY: 4 } : { key: "ArrowDown" }));
        timeline.scrollTop += 4; timeline.dispatchEvent(new window.Event("scroll"));
      }
      if (scenario === "focus") otherFocus.focus();
      if (scenario === "Latest") {
        const latest = document.querySelector<HTMLButtonElement>("#chat-latest")!;
        expect(latest.hidden).toBe(false); latest.click();
      }
      if (scenario === "departure") {
        const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
        select.value = "two"; select.dispatchEvent(new window.Event("change", { bubbles: true }));
        await waitUntil(() => otherStreams === 1);
      }
      refresh.resolve({ ...snapshot("one"), cursor: cursorAt(1), items: refreshedItems });
      if (scenario === "departure") {
        await flush(); drain();
        expect(items.querySelector('[data-chat-item-id="message:other"]')).not.toBeNull();
        expect(focusedRequests).toEqual([]);
        expect(oneStreams).toBe(1);
        return;
      }
      // A second public stream registration proves the real refresh finished.
      // No frame has run: the old root is still in the rendered transcript.
      await waitUntil(() => oneStreams === 2);
      expect(card()).toBe(oldCard);
      expect(prefixHeight()).toBe(800);
      expect(focusedRequests).toEqual([]);
      let nextSequence = 2;
      if (scenario === "removed after refresh") {
        stream!.event({ type: "item.remove", conversationId: "one", generation: "g", sequence: nextSequence++, itemId: permission.id }, cursorAt(2));
      }
      if (scenario === "new head after refresh") {
        stream!.event({ type: "item.upsert", conversationId: "one", generation: "g", sequence: nextSequence++,
          item: { ...permission, id: "permission:earlier", requestId: "earlier", createdAt: 0, queueOrder: 0 } }, cursorAt(2));
      }
      if (scenario === "focus after refresh") otherFocus.focus();
      if (scenario === "departure after refresh") {
        const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
        select.value = "two"; select.dispatchEvent(new window.Event("change", { bubbles: true }));
        await waitUntil(() => otherStreams === 1); drain();
        expect(items.querySelector('[data-chat-item-id="message:other"]')).not.toBeNull();
        expect(focusedRequests).toEqual([]);
        return;
      }
      drain();
      expect(oldCard.isConnected).toBe(false);
      const afterRefresh = scenario === "paused" || scenario === "following" ? reading() : null;
      stream!.event({ type: "item.upsert", conversationId: "one", generation: "g", sequence: nextSequence,
        item: { ...after, markdown: "Later output after request" } }, cursorAt(nextSequence));
      await waitUntil(() => { drain(); return items.textContent!.includes("Later output after request"); });
      if (afterRefresh) {
        expect({ afterRefresh, afterLaterOutput: reading() }).toEqual({
          afterRefresh: { top: 100, bottom: 300, focused: true },
          afterLaterOutput: { top: 100, bottom: 300, focused: true },
        });
      } else {
        expect(focusedRequests).toEqual([]);
        if (scenario === "removed" || scenario === "removed after refresh") expect(card()).toBeNull();
        if (scenario === "new head" || scenario === "new head after refresh") expect(pill.dataset.requestTarget).toBe("permission:earlier");
        if (scenario === "focus" || scenario === "focus after refresh") expect(document.activeElement).toBe(otherFocus);
        if (scenario === "Latest") expect(timeline.scrollTop).toBe(timeline.scrollHeight - 400);
      }
    } finally {
      refresh.resolve({ ...snapshot("one"), cursor: cursorAt(1), items: refreshedItems });
      window.dispatchEvent(new window.Event("pagehide"));
      restore();
      prototype.getBoundingClientRect = originalBounds;
      prototype.focus = originalFocus;
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  for (const state of ["paused", "following", "moving"] as const) for (const interruption of ["none", "removed", "departure", "focus", "wheel", "blur"] as const) for (const retainedFocus of [false, true]) {
    if (retainedFocus ? state === "moving" || !["none", "blur"].includes(interruption) : interruption === "blur") continue;
    test(retainedFocus
      ? interruption === "none" ? `request pill retains permission focus through render-induced detachment while ${state}`
        : `request pill cancels retained permission focus after deliberate blur while ${state}`
      : interruption === "none" ? `request pill retains the current permission through a queued replacement while ${state}`
        : `request pill cancels queued permission navigation on ${interruption} while ${state}`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const timeline = document.querySelector<HTMLElement>("#chat-timeline")!;
    const card = () => document.querySelector<HTMLElement>('[data-chat-item-id="permission:replacement"]');
    const beforeHeight = () => document.querySelector('[data-chat-item-id="message:before-request"]')?.textContent?.includes("Expanded response") ? 2800 : 800;
    const tailHeight = () => document.querySelector('[data-chat-item-id="message:after-request"]')?.textContent?.includes("Later output") ? 1400 : 1000;
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: () => beforeHeight() + 200 + tailHeight() },
    });
    timeline.scrollTop = 0;
    const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 640, width: 640 }) as DOMRect;
    timeline.getBoundingClientRect = () => rect(0, 400);
    const prototype = window.HTMLElement.prototype;
    const originalBounds = prototype.getBoundingClientRect, originalFocus = prototype.focus, originalBlur = prototype.blur;
    prototype.getBoundingClientRect = function () {
      const id = this.getAttribute("data-chat-item-id");
      if (id === "message:before-request") return rect(-timeline.scrollTop, beforeHeight());
      if (id === "permission:replacement") return rect(beforeHeight() - timeline.scrollTop, 200);
      if (id === "message:after-request") return rect(beforeHeight() + 200 - timeline.scrollTop, tailHeight());
      return originalBounds.call(this);
    };
    let active: HTMLElement | null = null;
    const focusedPermissions: HTMLElement[] = [];
    Object.defineProperty(document, "activeElement", { configurable: true, get: () => active && document.contains(active) ? active : document.body });
    prototype.focus = function () {
      active = this;
      if (this.matches('[data-chat-item-id="permission:replacement"], [data-chat-item-id="permission:replacement"] > summary')) focusedPermissions.push(this);
      this.dispatchEvent(new window.Event("focusin", { bubbles: true }));
    };
    prototype.blur = function () {
      if (active !== this) return;
      active = null;
      this.dispatchEvent(new window.Event("focusout", { bubbles: true }));
    };
    const permission = { id: "permission:replacement", type: "permission" as const, createdAt: 2, requestId: "replacement",
      action: "bash", resources: ["git status --short"], status: "pending" as const };
    const before = { id: "message:before-request", type: "assistant_message" as const, createdAt: 1, markdown: "Initial response" };
    const after = { id: "message:after-request", type: "assistant_message" as const, createdAt: 3, markdown: "Initial output after request" };
    const api = questionApi(document, { conversations: ["one", "two"], capabilities: ["permissions"], items: id => id === "one"
      ? [before, permission, after] : [{ id: "message:other", type: "user_message", createdAt: 1, text: "Other conversation" }] });
    let stream: Parameters<ChatApiClient["stream"]>[2] | undefined;
    api.stream = (_id, _cursor, handlers) => { stream = handlers; return { close() {} }; };
    const { frames, step, drain, restore } = controlAnimationFrames();
    const upsert = (item: ConversationSnapshot["items"][number], sequence: number) => stream!.event({ type: "item.upsert",
      conversationId: "one", generation: "g", sequence, item }, `permission-replacement-${sequence}`);
    const reading = () => ({ top: card()!.getBoundingClientRect().top, bottom: card()!.getBoundingClientRect().bottom,
      focused: document.activeElement === card()!.querySelector("summary") });
    try {
      const { initChat } = await import(`./ui.ts?queued-permission-navigation=${state}-${interruption}-${Date.now()}`);
      initChat(api);
      await waitUntil(() => { drain(); return !!stream && !!card() && timeline.scrollTop === 1600; });
      if (state === "paused") {
        timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -1 }));
        timeline.scrollTop = 200; timeline.dispatchEvent(new window.Event("scroll"));
      }
      drain();
      expect(frames.size).toBe(0);
      if (state === "moving") {
        upsert({ ...before, markdown: "Expanded response before request" }, 1);
        step(); step();
        expect(timeline.scrollTop).toBeGreaterThan(1600);
        expect(timeline.scrollTop).toBeLessThan(2700);
      }
      const oldCard = card()!;
      const oldControl = oldCard.querySelector<HTMLButtonElement>('[data-permission-outcome="approved-once"]')!;
      if (retainedFocus) {
        oldControl.focus({ preventScroll: true });
        expect(document.activeElement).toBe(oldControl);
      }
      // Both real updates queue the transcript's existing render before the
      // pill is clicked. Geometry changes only when that render changes DOM.
      if (state !== "moving") upsert({ ...before, markdown: "Expanded response before request" }, 1);
      upsert({ ...permission, resources: ["git branch --show-current"] }, 2);
      expect(frames.size).toBeGreaterThan(0);
      expect(card()).toBe(oldCard);
      expect(beforeHeight()).toBe(state === "moving" ? 2800 : 800);
      const pill = document.querySelector<HTMLButtonElement>("#chat-requests-jump")!;
      expect(pill.dataset.requestTarget).toBe(permission.id);
      pill.dispatchEvent(new window.Event("click", { bubbles: true }));
      if (state === "paused" && !retainedFocus && interruption === "none") {
        // An open request can emit a native toggle after rendering. It was
        // not a summary activation and must not cancel the queued pill jump.
        oldCard.setAttribute("open", "");
        Object.defineProperty(oldCard, "open", { value: true });
        oldCard.dispatchEvent(new window.Event("toggle", { bubbles: true }));
      }
      // Safari can activate the pill without focusing it. The DOM focus getter
      // above falls back to body only once the real renderer detaches this node.
      if (retainedFocus) {
        expect(oldControl.isConnected).toBe(true);
        expect(document.activeElement).toBe(oldControl);
      }
      if (interruption !== "none") {
        const otherFocus = document.querySelector<HTMLButtonElement>("#chat-new-conversation")!;
        if (interruption === "removed") stream!.event({ type: "item.remove", conversationId: "one", generation: "g", sequence: 3,
          itemId: permission.id }, "removed-request");
        if (interruption === "departure") {
          const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
          select.value = "two"; select.dispatchEvent(new window.Event("change", { bubbles: true }));
          await waitUntil(() => { drain(); return !!document.querySelector('[data-chat-item-id="message:other"]'); });
        }
        if (interruption === "focus") otherFocus.focus();
        if (interruption === "blur") {
          oldControl.blur();
          expect(oldControl.isConnected).toBe(true);
          expect(document.activeElement).toBe(document.body);
        }
        if (interruption === "wheel") {
          timeline.dispatchEvent(Object.assign(new window.Event("wheel", { bubbles: true }), { deltaY: 4 }));
          if (state !== "following") { timeline.scrollTop += 4; timeline.dispatchEvent(new window.Event("scroll")); }
        }
        drain();
        expect(focusedPermissions).toEqual([]);
        if (interruption === "removed" || interruption === "departure") expect(card()).toBeNull();
        if (interruption === "focus") expect(document.activeElement).toBe(otherFocus);
        return;
      }
      drain();
      expect(card()).not.toBe(oldCard);
      expect(card()!.textContent).toContain("git branch --show-current");
      const afterReplacement = reading();
      upsert({ ...after, markdown: "Later output after request" }, 3);
      await waitUntil(() => { drain(); return timeline.textContent!.includes("Later output after request"); });
      expect({ afterReplacement, afterLaterOutput: reading() }).toEqual({
        afterReplacement: { top: 100, bottom: 300, focused: true },
        afterLaterOutput: { top: 100, bottom: 300, focused: true },
      });
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      restore();
      prototype.getBoundingClientRect = originalBounds;
      prototype.focus = originalFocus;
      prototype.blur = originalBlur;
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });
  }

  test("request pill reveals a question whose queued replacement detaches an answer field released by reader scroll", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const timeline = document.querySelector<HTMLElement>("#chat-timeline")!;
    const card = () => document.querySelector<HTMLElement>('[data-chat-item-id="question:q1"]');
    Object.defineProperties(timeline, {
      clientHeight: { configurable: true, get: () => 400 },
      scrollHeight: { configurable: true, get: () => 2000 },
    });
    timeline.scrollTop = 0;
    const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 640, width: 640 }) as DOMRect;
    timeline.getBoundingClientRect = () => rect(0, 400);
    const prototype = window.HTMLElement.prototype;
    const originalBounds = prototype.getBoundingClientRect, originalFocus = prototype.focus;
    prototype.getBoundingClientRect = function () {
      const id = this.getAttribute("data-chat-item-id");
      if (id === "message:before-question") return rect(-timeline.scrollTop, 800);
      if (id === "question:q1") return rect(800 - timeline.scrollTop, 200);
      if (id === "message:after-question") return rect(1000 - timeline.scrollTop, 1000);
      return originalBounds.call(this);
    };
    let active: HTMLElement | null = null;
    Object.defineProperty(document, "activeElement", { configurable: true, get: () => active && document.contains(active) ? active : document.body });
    prototype.focus = function () {
      active = this;
      this.dispatchEvent(new window.Event("focusin", { bubbles: true }));
    };
    const question = pendingQuestion("q1", 2);
    const before = { id: "message:before-question", type: "assistant_message" as const, createdAt: 1, markdown: "Initial response" };
    const after = { id: "message:after-question", type: "assistant_message" as const, createdAt: 3, markdown: "Output after question" };
    const api = questionApi(document, { items: () => [before, question, after] });
    let stream: Parameters<ChatApiClient["stream"]>[2] | undefined;
    api.stream = (_id, _cursor, handlers) => { stream = handlers; return { close() {} }; };
    const { frames, drain, restore } = controlAnimationFrames();
    try {
      const { initChat } = await import(`./ui.ts?released-answer-pill=${Date.now()}`);
      initChat(api);
      await waitUntil(() => { drain(); return !!stream && !!card() && timeline.scrollTop === 1600; });
      const oldCard = card()!;
      oldCard.querySelector<HTMLElement>("[data-question-custom-toggle]")!.dispatchEvent(new window.Event("click", { bubbles: true }));
      const field = oldCard.querySelector<HTMLInputElement>("[data-question-custom-input]")!;
      field.focus();
      expect(document.documentElement.hasAttribute("data-chat-answering")).toBe(true);
      drain();
      // The reader scrolls away while the field keeps focus: the hold ends,
      // the latched answer identity does not.
      timeline.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: -1 }));
      timeline.scrollTop = 200; timeline.dispatchEvent(new window.Event("scroll"));
      drain();
      expect(frames.size).toBe(0);
      // A real update queues a render that rebuilds the still-pending form.
      stream!.event({ type: "item.upsert", conversationId: "one", generation: "g", sequence: 1,
        item: { ...question, questions: [{ ...question.questions[0]!, prompt: "Which branch now?" }] } }, "question-replacement-1");
      expect(frames.size).toBeGreaterThan(0);
      expect(card()).toBe(oldCard);
      const pill = document.querySelector<HTMLButtonElement>("#chat-requests-jump")!;
      expect(pill.dataset.requestTarget).toBe(question.id);
      // Safari activates the pill without moving DOM focus off the field.
      pill.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(document.activeElement).toBe(field);
      drain();
      expect(field.isConnected).toBe(false);
      expect(card()).not.toBe(oldCard);
      expect(card()!.textContent).toContain("Which branch now?");
      expect({ top: card()!.getBoundingClientRect().top, focused: card()!.contains(document.activeElement) })
        .toEqual({ top: 100, focused: true });
    } finally {
      window.dispatchEvent(new window.Event("pagehide"));
      restore();
      prototype.getBoundingClientRect = originalBounds;
      prototype.focus = originalFocus;
      document.documentElement.setAttribute("data-chat-panel", "collapsed");
    }
  });

  test("yields while its request is on screen and re-targets when the request changes", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const { observers, restore: restoreObservers } = stubIntersectionObservers();
    const later = { ...pendingQuestion("q2", 3), questions: [{ prompt: "Which remote?", header: "Remote", multiple: false, allowFreeForm: true, options: [{ label: "origin", description: "" }] }] };
    let items: unknown[] = [{ id: "message:u", type: "user_message", createdAt: 1, text: "which branch?" }, pendingQuestion("q1", 2)];
    let handlers: { resync(): void } | null = null;
    const api = questionApi(document, {
      items: () => items,
      stream: (streamHandlers: { resync(): void }) => { handlers = streamHandlers; },
    });
    const pill = document.querySelector<HTMLButtonElement>("#chat-requests-jump")!;
    const latest = () => observers.at(-1)!;
    // linkedom measures nothing, so what the timeline shows of the card is
    // supplied: a 600px band, and a card of `cardHeight` with `visible` of it
    // on screen.
    const fire = (visible: number, cardHeight = 200) => latest().callback([seen(visible, cardHeight)]);
    try {
      const { initChat } = await import(`./ui.ts?requests-pill-ui-test=${Date.now()}`);
      initChat(api);
      await waitUntil(() => pill.textContent === "1 request needs your answer", () => `pill ${pill.textContent}`);
      // Rooted at the timeline, on the card the pill points at.
      expect(latest().options.root).toBe(document.querySelector("#chat-timeline"));
      expect(latest().observed).toEqual([document.querySelector('[data-chat-item-id="question:q1"]')!]);
      // Dense thresholds: the rule is re-evaluated as the card scrolls, not
      // only as it enters and leaves.
      expect(latest().options.threshold).toEqual(Array.from({ length: 21 }, (_, index) => index / 20));
      // Nothing is known of the card until its observer reports, so the pill
      // keeps what it showed rather than guess "off screen" for a frame (#599).
      expect(pill.hidden).toBe(true);
      // A report taken while the timeline is still being placed is not used:
      // the card is about to move.
      fire(0);
      expect(pill.hidden).toBe(true);
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      fire(0);
      expect(pill.hidden).toBe(false);

      // Half the card showing is enough to yield to it.
      fire(200);
      expect(pill.hidden).toBe(true);
      fire(100);
      expect(pill.hidden).toBe(true);
      // A sliver is not: the field and the controls are still off screen, and
      // the pill is the way back to them.
      fire(40);
      expect(pill.hidden).toBe(false);
      fire(0);
      expect(pill.hidden).toBe(false);
      // A card taller than the band can never show half of itself, so half
      // the band showing is the other way to qualify.
      fire(300, 2_000);
      expect(pill.hidden).toBe(true);
      fire(200, 2_000);
      expect(pill.hidden).toBe(false);
      expect(pill.textContent).toBe("1 request needs your answer");

      items = [...items, later];
      handlers!.resync();
      await waitUntil(() => pill.textContent === "2 requests need your answer", () => `pill ${pill.textContent}`);
      // The newest request is the answerable one, so the observer moves to it
      // and every observer it replaced is released.
      expect(latest().observed).toEqual([document.querySelector('[data-chat-item-id="question:q2"]')!]);
      expect(observers.slice(0, -1).every(observer => observer.disconnected)).toBe(true);
      fire(200);
      expect(pill.hidden).toBe(true);
      // The count is the count of everything outstanding, unchanged by the gate.
      expect(pill.textContent).toBe("2 requests need your answer");

      // pagehide can retain this document on iOS: its existing surface and
      // observer must keep working rather than wait for a nonexistent remount.
      const retainedObserver = latest();
      window.dispatchEvent(new Event("pagehide"));
      expect(retainedObserver.disconnected).toBe(false);
      fire(0);
      expect(pill.hidden).toBe(false);

      // No outstanding request means there is no node left to observe, even
      // though the chat surface itself continues to live with the document.
      items = [];
      handlers!.resync();
      await waitUntil(() => pill.textContent === "", () => `pill ${pill.textContent}`);
      expect(retainedObserver.disconnected).toBe(true);
      expect(pill.hidden).toBe(true);
    } finally {
      restoreObservers();
      await Bun.sleep(20);
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  test("returns while a subagent drill-down is pushed over the request it leads to", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "touch");
    document.documentElement.setAttribute("data-active-tab", "chat");
    stubConversationSelect(document);
    const { observers, restore: restoreObservers } = stubIntersectionObservers();
    const items: unknown[] = [
      { id: "message:u", type: "user_message", createdAt: 1, text: "review the docs" },
      {
        id: "tool:agent1", type: "tool", createdAt: 2, name: "task", status: "completed",
        input: JSON.stringify({ description: "Review renderer", subagent_type: "explore", prompt: "go" }),
        childConversationId: "child",
      },
      pendingQuestion("q1", 3),
    ];
    const api = questionApi(document, { items: () => items, capabilities: ["questions", "subagents"] });
    const pill = document.querySelector<HTMLButtonElement>("#chat-requests-jump")!;
    const drilldown = document.querySelector<HTMLElement>("#chat-drilldown")!;
    const click = (element: Element) => element.dispatchEvent(new window.Event("click", { bubbles: true }) as unknown as Event);
    try {
      const { initChat } = await import(`./ui.ts?requests-pill-drilldown-ui-test=${Date.now()}`);
      initChat(api);
      await waitUntil(() => pill.textContent === "1 request needs your answer", () => `pill ${pill.textContent}`);
      // The card is on screen in the parent transcript once the timeline is
      // placed, so the pill yields.
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      observers.at(-1)!.callback([seen(200)]);
      expect(pill.hidden).toBe(true);

      const openTranscript = () => document.querySelector<HTMLButtonElement>('#chat-compact-workers [data-worker-item="tool:agent1"]');
      await waitUntil(() => openTranscript() != null, () => document.querySelector("#chat-items")?.textContent ?? "no subagent card");
      click(openTranscript()!);
      expect(drilldown.hidden).toBe(false);
      // The card still intersects the parent timeline under the pushed
      // screen, but it cannot be reached there: the pill is what carries a
      // request the parent is waiting on over the layer.
      expect(pill.hidden).toBe(false);

      click(document.querySelector<HTMLButtonElement>("#chat-drilldown-back")!);
      expect(drilldown.hidden).toBe(true);
      expect(pill.hidden).toBe(true);
    } finally {
      restoreObservers();
      await Bun.sleep(20);
      window.dispatchEvent(new Event("pagehide"));
    }
  });
});

describe("chat running-task inspection", () => {
  const runningAgentItems = () => [
    { id: "message:u", type: "user_message", createdAt: 1, text: "review the renderer" },
    {
      id: "tool:toolu_1", type: "tool", createdAt: 2, name: "task", status: "running",
      input: JSON.stringify({ description: "Review renderer", subagent_type: "explore", prompt: "go" }),
    },
    {
      id: "task:ada2b", type: "background_task", createdAt: 2, taskId: "ada2b", description: "Review renderer", taskType: "local_agent",
      toolUseId: "toolu_1", status: "running", childConversationId: "child", subagentType: "explore", progress: "Reading the tests",
      usage: { totalTokens: 13_122, toolUses: 1, durationMs: 4_000 },
    },
  ];

  test("touch inspection follows live launcher metadata while desktop tracks stay absent", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "touch");
    document.documentElement.setAttribute("data-active-tab", "chat");
    stubConversationSelect(document);
    let parent: { event(event: unknown, cursor: string): void } | undefined;
    const api = taskApi(document, {
      items: id => id === "one" ? runningAgentItems() : [],
      onStream: (id, handlers) => { if (id === "one") parent = handlers; },
    });
    try {
      const { initChat } = await import(`./ui.ts?touch-live-metadata=${Date.now()}`);
      initChat(api);
      const inspect = () => document.querySelector<HTMLButtonElement>('#chat-compact-workers [data-worker-item="task:ada2b"]');
      await waitUntil(() => inspect() != null);
      inspect()!.dispatchEvent(new window.Event("click", { bubbles: true }));
      await waitUntil(() => document.querySelector("#chat-drilldown-title")?.textContent === "explore · Review renderer");
      parent!.event({ type: "item.upsert", generation: "g", sequence: 1, conversationId: "one", item: { ...runningAgentItems()[1], input: JSON.stringify({ description: "Updated renderer review", subagent_type: "explore", prompt: "go" }) } }, "cursor-one-1");
      await waitUntil(() => document.querySelector("#chat-drilldown-title")?.textContent === "explore · Updated renderer review", () => `inspection title: ${document.querySelector("#chat-drilldown-title")?.textContent}`);
      expect(document.querySelectorAll("#chat-subagents-items li")).toHaveLength(0);
    } finally { window.dispatchEvent(new window.Event("pagehide")); }
  });

  test("one canonical running agent row opens the child transcript under a strip that stops the task", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const stops: string[] = [];
    const api = taskApi(document, { items: id => id === "one" ? runningAgentItems() : [{ id: "message:c", type: "assistant_message", createdAt: 3, markdown: "Looking at the tests" }], stop: taskId => { stops.push(taskId); } });
    const drilldown = document.querySelector<HTMLElement>("#chat-drilldown")!;
    const strip = document.querySelector<HTMLElement>("#chat-drilldown-task")!;
    const click = (element: Element) => element.dispatchEvent(new window.Event("click", { bubbles: true }) as unknown as Event);
    try {
      const { initChat } = await import(`./ui.ts?task-inspection-agent-ui-test=${Date.now()}`);
      initChat(api);
      const inspect = () => document.querySelector<HTMLButtonElement>('#chat-compact-workers [data-inspect-task="ada2b"]');
      await waitUntil(() => inspect() != null, () => document.querySelector("#chat-compact-workers")?.textContent ?? "no task list");
      expect(inspect()!.dataset.inspectView).toBe("transcript");
      expect(document.querySelectorAll('#chat-compact-workers [data-worker-id]')).toHaveLength(1);
      expect(document.querySelector("#chat-subagents, #chat-background-tasks")).toBeNull();
      expect(inspect()!.querySelector(".chat-worker-meta")?.getAttribute("title")).toContain("Reading the tests");

      click(inspect()!);
      expect(drilldown.hidden).toBe(false);
      expect(document.querySelector("#chat-drilldown-timeline")!.hasAttribute("hidden")).toBe(false);
      expect(document.querySelector("#chat-drilldown-output")!.hasAttribute("hidden")).toBe(true);
      expect(document.querySelector("#chat-drilldown-title")?.textContent).toBe("explore · Review renderer");
      expect(strip.hidden).toBe(false);
      expect(strip.querySelector(".chat-drilldown-task-description")?.textContent).toBe("Review renderer");
      expect(strip.querySelector(".chat-drilldown-task-type")?.textContent).toBe("explore");
      expect(strip.querySelector(".chat-drilldown-task-progress")?.textContent).toBe("Reading the tests");
      expect(strip.querySelector(".chat-drilldown-task-usage")?.textContent).toBe("13k tokens · 1 tool use");
      expect(strip.querySelector("[data-task-elapsed]")?.textContent).toMatch(/^\d+:\d\d(:\d\d)?$/);
      await waitUntil(() => document.querySelector("#chat-drilldown-items")?.textContent?.includes("Looking at the tests") ?? false, () => document.querySelector("#chat-drilldown-state")?.textContent ?? "no child");

      // Stop from the strip goes through the one stop path and holds the control.
      click(strip.querySelector('[data-stop-task="ada2b"]')!);
      expect(stops).toEqual(["ada2b"]);
      expect(strip.querySelector<HTMLButtonElement>("[data-stop-task]")!.disabled).toBe(true);

      click(document.querySelector<HTMLButtonElement>("#chat-drilldown-back")!);
      expect(drilldown.hidden).toBe(true);
      expect(strip.hidden).toBe(true);

      // Reopening the same keyed row retains the strip and in-flight stop.
      click(inspect()!);
      expect(drilldown.hidden).toBe(false);
      expect(strip.hidden).toBe(false);
      expect(strip.dataset.taskId).toBe("ada2b");
      click(document.querySelector<HTMLButtonElement>("#chat-drilldown-back")!);
    } finally {
      await Bun.sleep(20);
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  test("a running shell task's row opens the output view in the drill-down and reads the task's output", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const outputs: Array<[string, string]> = [];
    const snapshots: string[] = [];
    const api = taskApi(document, {
      items: () => [
        { id: "message:u", type: "user_message", createdAt: 1, text: "run the tests" },
        { id: "task:bgjpa", type: "background_task", createdAt: 2, taskId: "bgjpa", description: "bun test", taskType: "local_bash", toolUseId: "toolu_2", status: "running", outputFile: "/tmp/tasks/bgjpa.output" },
      ],
      output: (conversationId, taskId) => { outputs.push([conversationId, taskId]); return { text: "1 pass\n", truncated: false, settled: false }; },
      onSnapshot: id => { snapshots.push(id); },
    });
    const drilldown = document.querySelector<HTMLElement>("#chat-drilldown")!;
    const click = (element: Element) => element.dispatchEvent(new window.Event("click", { bubbles: true }) as unknown as Event);
    try {
      const { initChat } = await import(`./ui.ts?task-inspection-shell-ui-test=${Date.now()}`);
      initChat(api);
      const inspect = () => document.querySelector<HTMLButtonElement>('#chat-compact-workers [data-inspect-task="bgjpa"]');
      await waitUntil(() => inspect() != null, () => document.querySelector("#chat-compact-workers")?.textContent ?? "no task list");
      expect(inspect()!.dataset.inspectView).toBe("output");
      // A shell task reports no progress at all, so the elapsed readout is
      // the row's only live signal (D6) — without it the row says nothing
      // about the task between launch and settle.
      const elapsed = document.querySelector<HTMLElement>('#chat-compact-workers [data-background-task="bgjpa"] [data-elapsed-since]');
      expect(elapsed).not.toBeNull();
      expect(elapsed!.textContent).toMatch(/^\d+:\d\d(:\d\d)?$/);
      expect(elapsed!.dataset.elapsedSince).toBe("2");
      // And it ticks: the row is rebuilt only when what it SAYS changes, so a
      // readout painted once would stand still for the whole run. The clock
      // is the working lines' own second tick, which the background state has
      // to keep alive even though the turn has ended.
      const firstReading = elapsed!.textContent;
      for (let attempt = 0; attempt < 12 && elapsed!.textContent === firstReading; attempt += 1) await Bun.sleep(200);
      expect(elapsed!.textContent).not.toBe(firstReading);
      const snapshotsBefore = snapshots.length;

      click(inspect()!);
      expect(drilldown.hidden).toBe(false);
      expect(document.querySelector("#chat-drilldown-title")?.textContent).toBe("bun test");
      expect(document.querySelector("#chat-drilldown-timeline")!.hasAttribute("hidden")).toBe(true);
      expect(document.querySelector("#chat-drilldown-output")!.hasAttribute("hidden")).toBe(false);
      expect(document.querySelector("#chat-drilldown-task [data-stop-task]")).not.toBeNull();
      await waitUntil(() => document.querySelector("#chat-drilldown-output-text")?.textContent === "1 pass\n", () => document.querySelector("#chat-drilldown-output-note")?.textContent ?? "no output");
      expect(outputs).toEqual([["one", "bgjpa"]]);
      // No transcript was asked for: the view is the task's, not a child's.
      expect(snapshots.length).toBe(snapshotsBefore);

      click(document.querySelector<HTMLButtonElement>("#chat-drilldown-back")!);
      expect(drilldown.hidden).toBe(true);
      expect(document.querySelector("#chat-drilldown-timeline")!.hasAttribute("hidden")).toBe(false);
      expect(document.querySelector("#chat-drilldown-output")!.hasAttribute("hidden")).toBe(true);
    } finally {
      await Bun.sleep(20);
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  // The output view has no child stream whose next event would take a read
  // error down, so the recovery the panel reports is what clears the line.
  // Real timers: the retry after one failure is four seconds out.
  const openFailingOutputView = async (label: string, reads: Array<() => { text: string; truncated: boolean; settled: boolean } | null>) => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    let read = 0;
    const api = taskApi(document, {
      items: () => [
        { id: "message:u", type: "user_message", createdAt: 1, text: "run the tests" },
        { id: "task:bgjpa", type: "background_task", createdAt: 2, taskId: "bgjpa", description: "bun test", taskType: "local_bash", toolUseId: "toolu_2", status: "running", outputFile: "/tmp/tasks/bgjpa.output" },
      ],
      output: () => { const answer = reads[Math.min(read, reads.length - 1)]!; read += 1; return answer(); },
    });
    const { initChat } = await import(`./ui.ts?${label}=${Date.now()}`);
    initChat(api);
    const inspect = () => document.querySelector<HTMLButtonElement>('#chat-compact-workers [data-inspect-task="bgjpa"]');
    await waitUntil(() => inspect() != null, () => document.querySelector("#chat-compact-workers")?.textContent ?? "no task list");
    inspect()!.dispatchEvent(new window.Event("click", { bubbles: true }) as unknown as Event);
    const line = document.querySelector<HTMLElement>("#chat-drilldown-state")!;
    await waitUntil(() => line.textContent === "workspace did not answer", () => line.textContent ?? "no drill-down line");
    expect(line.classList.contains("is-error")).toBe(true);
    expect(line.hidden).toBe(false);
    return { document, window, line, reads: () => read };
  };
  const eventually = async (predicate: () => boolean, describe: () => string, ms = 8_000) => {
    const deadline = Date.now() + ms;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${describe()}`);
      await Bun.sleep(50);
    }
  };
  const fail = () => { throw new Error("workspace did not answer"); };

  test("a shell task's output read that fails shows its error, and the next read that answers takes it down", async () => {
    const { document, window, line } = await openFailingOutputView("task-output-recovery-ui-test", [fail, () => ({ text: "1 pass\n", truncated: false, settled: false })]);
    try {
      await eventually(() => document.querySelector("#chat-drilldown-output-text")?.textContent === "1 pass\n", () => line.textContent ?? "no output");
      expect(line.textContent).toBe("");
      expect(line.classList.contains("is-error")).toBe(false);
      expect(line.hidden).toBe(true);
    } finally {
      await Bun.sleep(20);
      window.dispatchEvent(new Event("pagehide"));
    }
  }, 15_000);

  test("a recovered output read leaves standing a message spoken on the line after its error", async () => {
    const { document, window, line, reads } = await openFailingOutputView("task-output-recovery-guard-ui-test", [fail, () => ({ text: "1 pass\n", truncated: false, settled: false })]);
    try {
      // No path in the product speaks on this line while an output view is
      // open, so another speaker is stood in for at the announcer's own text
      // node — the one whose content the guard compares against.
      const spoken = [...line.childNodes].find(node => node.nodeType === 3)!;
      spoken.textContent = "Something else went wrong";
      await eventually(() => reads() >= 2 && document.querySelector("#chat-drilldown-output-text")?.textContent === "1 pass\n", () => line.textContent ?? "no output");
      expect(line.textContent).toBe("Something else went wrong");
      expect(line.hidden).toBe(false);
    } finally {
      await Bun.sleep(20);
      window.dispatchEvent(new Event("pagehide"));
    }
  }, 15_000);
});

// Design D13/D14: the run a typed command launches streams nothing; its
// drill-down follows the transcript Claude Code writes to disk.
describe("a typed command's silent run", () => {
  test("is listed with the subagents, not as background work, and its open transcript fills in from re-read snapshots without reopening the view", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const childReads: number[] = [];
    const streams: string[] = [];
    const record = (index: number) => ({ id: `message:r${index}`, type: "assistant_message", createdAt: 10 + index, markdown: `Review step ${index}` });
    const api = taskApi(document, {
      items: id => id === "one"
        ? [
          { id: "message:u", type: "user_message", createdAt: 1, text: "/code-review low" },
          { id: "task:rv", type: "background_task", createdAt: 2, taskId: "rv", description: "/code-review", taskType: "local_agent", status: "running", subagentType: "general-purpose", childConversationId: "child", foreground: true },
        ]
        // The transcript on disk grows by one record per read.
        : Array.from({ length: childReads.length }, (_, index) => record(index + 1)),
      onSnapshot: id => { if (id === "child") childReads.push(Date.now()); },
      onStream: id => { streams.push(id); },
    });
    const drilldown = document.querySelector<HTMLElement>("#chat-drilldown")!;
    const strip = document.querySelector<HTMLElement>("#chat-drilldown-task")!;
    const click = (element: Element) => element.dispatchEvent(new window.Event("click", { bubbles: true }) as unknown as Event);
    try {
      const { initChat } = await import(`./ui.ts?silent-run-ui-test=${Date.now()}`);
      initChat(api);
      const trackRow = () => document.querySelector<HTMLButtonElement>('#chat-compact-workers [data-inspect-task="rv"]');
      await waitUntil(() => trackRow() != null, () => document.querySelector("#chat-compact-workers")?.textContent ?? "no track");
      expect(trackRow()!.querySelector(".chat-worker-name")?.textContent).toBe("/code-review");
      // Not background work: no composer list, and no row in the timeline.
      expect(document.querySelector("#chat-background-tasks")).toBeNull();
      expect(document.querySelector('#chat-items [data-chat-item-id="task:rv"]')).toBeNull();

      click(trackRow()!);
      expect(drilldown.hidden).toBe(false);
      expect(document.querySelector("#chat-drilldown-title")?.textContent).toBe("/code-review");
      expect(strip.querySelector(".chat-drilldown-task-description")?.textContent).toBe("/code-review");
      // The turn's own Cancel stops a command; the strip offers no Stop.
      expect(strip.querySelector("[data-stop-task]")).toBeNull();
      await waitUntil(() => document.querySelector("#chat-drilldown-items")?.textContent?.includes("Review step 1") ?? false, () => document.querySelector("#chat-drilldown-items")?.textContent ?? "empty");
      const description = strip.querySelector(".chat-drilldown-task-description");
      // Silent for two seconds: the snapshot is read again, and what the run
      // wrote since arrives in place.
      for (let attempt = 0; attempt < 40 && !(document.querySelector("#chat-drilldown-items")?.textContent?.includes("Review step 2")); attempt += 1) await Bun.sleep(100);
      expect(document.querySelector("#chat-drilldown-items")?.textContent).toContain("Review step 2");
      expect(childReads.length).toBe(2);
      expect(childReads[1]! - childReads[0]!).toBeGreaterThanOrEqual(1_900);
      // Folded in, never reopened: one stream for the child, the same strip.
      expect(streams.filter(id => id === "child")).toEqual(["child"]);
      expect(strip.querySelector(".chat-drilldown-task-description")).toBe(description);
      expect(document.querySelector("#chat-drilldown-title")?.textContent).toBe("/code-review");

      click(document.querySelector<HTMLButtonElement>("#chat-drilldown-back")!);
      expect(drilldown.hidden).toBe(true);
      const readsAtClose = childReads.length;
      await Bun.sleep(2_300);
      expect(childReads.length).toBe(readsAtClose);
    } finally {
      await Bun.sleep(20);
      window.dispatchEvent(new Event("pagehide"));
    }
  }, 15_000);
  test("a drill-down left open through the settle shows the run's last records, and closing it cancels the reads still due", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const childReads: number[] = [];
    let streamed: { event(event: unknown, cursor: string): void } | undefined;
    // The child's replay position and what its transcript on disk holds. The
    // run's last record is written before its settle is announced, and only
    // to disk: a typed command's run streams nothing.
    let sequence = 0;
    let settled = false;
    const cursorAt = (at: number) => Buffer.from(JSON.stringify({ v: 1, g: "g", s: at })).toString("base64url");
    const api = taskApi(document, {
      items: id => id === "one"
        ? [
          { id: "message:u", type: "user_message", createdAt: 1, text: "/code-review low" },
          { id: "task:rv", type: "background_task", createdAt: 2, taskId: "rv", description: "/code-review", taskType: "local_agent", status: "running", subagentType: "general-purpose", childConversationId: "child", foreground: true },
        ]
        : [
          { id: "message:r1", type: "assistant_message", createdAt: 11, markdown: "Review step 1" },
          ...(settled ? [{ id: "message:r2", type: "assistant_message", createdAt: 12, markdown: "Final review text" }] : []),
        ],
      onSnapshot: id => { if (id === "child") childReads.push(Date.now()); },
      onStream: (id, handlers) => { if (id === "child") streamed = handlers; },
      childSnapshot: () => ({ cursor: cursorAt(sequence), status: settled ? "completed" : "running" }),
    });
    const drilldown = document.querySelector<HTMLElement>("#chat-drilldown")!;
    const items = () => document.querySelector("#chat-drilldown-items")?.textContent ?? "";
    const click = (element: Element) => element.dispatchEvent(new window.Event("click", { bubbles: true }) as unknown as Event);
    try {
      const { initChat } = await import(`./ui.ts?silent-run-settle-ui-test=${Date.now()}`);
      initChat(api);
      const trackRow = () => document.querySelector<HTMLButtonElement>('#chat-compact-workers [data-inspect-task="rv"]');
      await waitUntil(() => trackRow() != null, () => document.querySelector("#chat-compact-workers")?.textContent ?? "no track");
      click(trackRow()!);
      await waitUntil(() => items().includes("Review step 1") && streamed != null, items);
      expect(childReads.length).toBe(1);

      // The run finishes: its last record lands on disk, then the settle
      // arrives on the child's stream as a status change and nothing else.
      settled = true;
      sequence = 1;
      const settledAt = Date.now();
      streamed!.event({ type: "conversation.status", generation: "g", sequence: 1, conversationId: "child", status: "completed" }, cursorAt(1));
      // Read at the settle, not a quiet period later.
      await waitUntil(() => items().includes("Final review text"), () => `the run's last record; the drill-down holds "${items()}"`);
      expect(Date.now() - settledAt).toBeLessThan(1_000);
      expect(childReads.length).toBe(2);
      expect(drilldown.hidden).toBe(false);

      // Closed before the guard read falls due: it never comes.
      click(document.querySelector<HTMLButtonElement>("#chat-drilldown-back")!);
      expect(drilldown.hidden).toBe(true);
      await Bun.sleep(2_500);
      expect(childReads.length).toBe(2);
    } finally {
      await Bun.sleep(20);
      window.dispatchEvent(new Event("pagehide"));
    }
  }, 15_000);
});

describe("chat running work reachable without a disclosure", () => {
  test("touch foreground-only parent Stop explains native scope before cancelling the parent once", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "touch");
    document.documentElement.setAttribute("data-active-tab", "chat");
    stubConversationSelect(document);
    const tool = { id: "tool:foreground", type: "tool" as const, createdAt: 2, name: "task", status: "running" as const,
      input: JSON.stringify({ description: "Foreground analysis", subagent_type: "general", prompt: "Inspect" }) };
    const cancelled: string[] = [], stopped: string[] = [];
    const api = taskApi(document, { items: () => [tool], stop: id => { stopped.push(id); } });
    api.status = async () => [{ agent: { id: "test", name: "Test", login: TEST_LOGIN }, availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: ["background-blocking-work", "subagents"] } } }];
    api.snapshot = async id => ({ ...snapshot(id), conversation: { ...conversation(id), status: "running" }, items: [tool] });
    api.cancel = async id => { cancelled.push(id); return { cancelled: true }; };
    const dialog = document.querySelector<HTMLDialogElement>("#chat-action-confirm")!;
    dialog.showModal = () => { dialog.setAttribute("open", ""); };
    const close = (value: string) => {
      dialog.returnValue = value;
      dialog.removeAttribute("open");
      dialog.dispatchEvent(new window.Event("close"));
    };
    try {
      const { initChat } = await import(`./ui.ts?foreground-parent-stop=${Date.now()}`);
      initChat(api);
      const stop = document.querySelector<HTMLButtonElement>("#chat-stop")!;
      await waitUntil(() => !stop.disabled);
      expect(document.querySelectorAll('#chat-compact-workers-items [data-state="working"]')).toHaveLength(1);
      expect(document.querySelector("[data-stop-task]")).toBeNull();
      expect(stop.getAttribute("aria-label")).toBe("Stop parent");
      expect(stop.textContent).toBe("Stop parent");
      expect(stop.title).toContain("still-blocking work");
      stop.click();
      expect(dialog.hasAttribute("open")).toBe(true);
      expect(dialog.textContent).toContain("foreground work");
      expect(dialog.textContent).toContain("Detached workers continue");
      expect(dialog.textContent).toContain("wake the parent again");
      expect(cancelled).toEqual([]);
      close("cancel");
      await flush();
      expect(cancelled).toEqual([]);
      stop.click();
      close("confirm");
      await flush();
      expect(cancelled).toEqual(["one"]);
      expect(stopped).toEqual([]);
    } finally { window.dispatchEvent(new window.Event("pagehide")); }
  });

  test("parent Stop follows canonical confirmed worker truth through aliases, mixed work and settlement", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "touch");
    document.documentElement.setAttribute("data-active-tab", "chat");
    stubConversationSelect(document);
    const launcher = { id: "tool:a", type: "tool" as const, createdAt: 2, name: "task", status: "running" as const, input: '{"description":"Aliased analysis"}' };
    const canonical = { id: "task:canonical", type: "background_task" as const, taskId: "canonical", createdAt: 2,
      description: "Aliased analysis", taskType: "agent", status: "running" as const, toolUseIds: ["a", "b"], stateUncertain: true };
    const items = [launcher, { ...launcher, id: "tool:b" }, canonical];
    let stream: { event(event: unknown, cursor: string): void } | undefined;
    const api = taskApi(document, { items: () => items, onStream: (_id, handlers) => { stream = handlers; } });
    api.status = async () => [{ agent: { id: "test", name: "Test", login: TEST_LOGIN }, availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: ["background-blocking-work", "background-tasks", "subagents"] } } }];
    api.snapshot = async id => ({ ...snapshot(id), conversation: { ...conversation(id), status: "running" }, items });
    let sequence = 0;
    const emit = (body: Record<string, unknown>) => { sequence++; stream!.event({ generation: "g", sequence, conversationId: "one", ...body }, `cursor-one-${sequence}`); };
    const rows = (state: string) => document.querySelectorAll(`#chat-compact-workers-items [data-state="${state}"]`);
    const stop = document.querySelector<HTMLButtonElement>("#chat-stop")!;
    try {
      const { initChat } = await import(`./ui.ts?canonical-parent-stop=${Date.now()}`);
      initChat(api);
      await waitUntil(() => stream !== undefined && !stop.disabled);
      expect(rows("unknown")).toHaveLength(1);
      expect(document.querySelector("[data-stop-task]")).toBeNull();
      expect(stop.getAttribute("aria-label")).toBe("Stop response");
      emit({ type: "item.upsert", item: { ...canonical, stateUncertain: false } });
      await waitUntil(() => rows("working").length === 1);
      expect(stop.getAttribute("aria-label")).toBe("Stop parent");
      expect(document.querySelectorAll("[data-stop-task]")).toHaveLength(1);
      const foreground = { ...launcher, id: "tool:foreground", input: '{"description":"Foreground analysis"}' };
      emit({ type: "item.upsert", item: foreground });
      await waitUntil(() => rows("working").length === 2);
      expect(stop.getAttribute("aria-label")).toBe("Stop parent");
      expect(document.querySelectorAll("[data-stop-task]")).toHaveLength(1);
      emit({ type: "item.upsert", item: { ...canonical, stateUncertain: false, status: "completed" } });
      await waitUntil(() => rows("completed").length === 1);
      expect(rows("working")).toHaveLength(1);
      expect(stop.getAttribute("aria-label")).toBe("Stop parent");
      for (const [status, state] of [["cancelled", "stopped"], ["failed", "failed"], ["completed", "completed"]]) {
        emit({ type: "item.upsert", item: { ...foreground, status } });
        await waitUntil(() => rows(state!).length > 0 && rows("working").length === 0);
        expect(stop.getAttribute("aria-label")).toBe("Stop response");
        expect(document.querySelector("[data-stop-task]")).toBeNull();
      }
      emit({ type: "item.upsert", item: foreground });
      await waitUntil(() => rows("working").length === 1);
      emit({ type: "conversation.status", status: "completed" });
      await waitUntil(() => stop.disabled);
      expect(stop.getAttribute("aria-label")).toBe("Stop parent");
    } finally { window.dispatchEvent(new window.Event("pagehide")); }
  });

  for (const change of ["settles", "switches"] as const) test(`touch parent Stop revalidates when its parent ${change} during confirmation`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "touch");
    document.documentElement.setAttribute("data-active-tab", "chat");
    stubConversationSelect(document);
    const tool = { id: "tool:foreground", type: "tool" as const, createdAt: 2, name: "task", status: "running" as const, input: '{"description":"Foreground analysis"}' };
    let stream: { event(event: unknown, cursor: string): void } | undefined;
    const cancelled: string[] = [];
    const api = taskApi(document, { items: () => [tool], conversations: ["one", "two"], onStream: (_id, handlers) => { stream = handlers; } });
    api.status = async () => [{ agent: { id: "test", name: "Test", login: TEST_LOGIN }, availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: ["background-blocking-work", "subagents"] } } }];
    api.snapshot = async id => ({ ...snapshot(id), conversation: { ...conversation(id), status: "running" }, items: [tool] });
    api.cancel = async id => { cancelled.push(id); return { cancelled: true }; };
    const dialog = document.querySelector<HTMLDialogElement>("#chat-action-confirm")!;
    dialog.showModal = () => { dialog.setAttribute("open", ""); };
    try {
      const { initChat } = await import(`./ui.ts?parent-stop-revalidate=${change}-${Date.now()}`);
      initChat(api);
      const stop = document.querySelector<HTMLButtonElement>("#chat-stop")!;
      await waitUntil(() => stream !== undefined && !stop.disabled);
      stop.click();
      expect(dialog.hasAttribute("open")).toBe(true);
      if (change === "settles") {
        stream!.event({ type: "conversation.status", generation: "g", sequence: 1, conversationId: "one", status: "completed" }, "cursor-one-1");
        await waitUntil(() => stop.disabled);
      } else {
        const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
        select.value = "two";
        select.dispatchEvent(new window.Event("change", { bubbles: true }));
        await flush();
        await waitUntil(() => !stop.disabled);
      }
      dialog.returnValue = "confirm";
      dialog.removeAttribute("open");
      dialog.dispatchEvent(new window.Event("close"));
      await flush();
      expect(cancelled).toEqual([]);
    } finally { window.dispatchEvent(new window.Event("pagehide")); }
  });

  for (const [mode, supported] of [["desktop", true], ["desktop", false], ["touch", false]] as const) test(`${mode} foreground parent Stop retains direct cancellation with V2 scope ${supported ? "supported" : "unsupported"}`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", mode);
    document.documentElement.setAttribute("data-chat-panel", "open");
    document.documentElement.setAttribute("data-active-tab", "chat");
    stubConversationSelect(document);
    const tool = { id: "tool:foreground", type: "tool" as const, createdAt: 2, name: "task", status: "running" as const, input: '{"description":"Foreground analysis"}' };
    const cancelled: string[] = [];
    const api = taskApi(document, { items: () => [tool] });
    api.status = async () => [{ agent: { id: "test", name: "Test", login: TEST_LOGIN }, availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: supported ? ["background-blocking-work", "subagents"] : ["subagents"] } } }];
    api.snapshot = async id => ({ ...snapshot(id), conversation: { ...conversation(id), status: "running" }, items: [tool] });
    api.cancel = async id => { cancelled.push(id); return { cancelled: true }; };
    try {
      const { initChat } = await import(`./ui.ts?parent-stop-direct=${mode}-${supported}-${Date.now()}`);
      initChat(api);
      const stop = document.querySelector<HTMLButtonElement>("#chat-stop")!;
      await waitUntil(() => !stop.disabled);
      expect(stop.getAttribute("aria-label")).toBe(supported ? "Stop parent" : "Stop response");
      stop.click();
      await flush();
      expect(document.querySelector("#chat-action-confirm[open]")).toBeNull();
      expect(cancelled).toEqual(["one"]);
    } finally { window.dispatchEvent(new window.Event("pagehide")); }
  });

  test("pending/running tools, detached workers and an idle parent never introduce a manual Continue control", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    let stream: { event(event: unknown, cursor: string): void } | undefined;
    const tool = { id: "tool:blocker", type: "tool", createdAt: 2, name: "subagent", status: "pending", input: "{}" };
    const api = taskApi(document, { items: () => [tool], onStream: (_id, handlers) => { stream = handlers; } });
    api.status = async () => [{ agent: { id: "test", name: "Test", login: TEST_LOGIN }, availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: ["background-tasks", "background-blocking-work", "subagents"] } } }];
    api.snapshot = async id => ({ ...snapshot(id), conversation: { ...conversation(id), status: "running" }, items: [tool as import("./types").ToolItem] });
    let sequence = 0;
    const emit = (body: Record<string, unknown>) => { sequence++; stream!.event({ generation: "g", sequence, conversationId: "one", ...body }, `cursor-one-${sequence}`); };
    const absent = () => expect(document.querySelector("#chat-continue-workers, .chat-background-help")).toBeNull();
    try {
      const { initChat } = await import(`./ui.ts?blocker-gating=${Date.now()}`);
      initChat(api);
      await waitUntil(() => stream !== undefined, () => "waiting for parent stream");
      absent();
      emit({ type: "item.upsert", item: { ...tool, status: "running" } });
      absent();
      emit({ type: "item.upsert", item: { id: "task:detached", type: "background_task", taskId: "detached", createdAt: 2, description: "Detached", taskType: "agent", status: "running", toolUseId: "blocker", childConversationId: "child" } });
      await waitUntil(() => document.querySelectorAll("#chat-compact-workers-items [data-inspect-task]").length === 1);
      absent();
      emit({ type: "item.upsert", item: { id: "task:detached", type: "background_task", taskId: "detached", createdAt: 2, description: "Detached", taskType: "agent", status: "completed", foreground: true, toolUseId: "blocker", childConversationId: "child" } });
      await waitUntil(() => document.querySelector('#chat-compact-workers [data-background-task="detached"]')?.getAttribute("data-state") === "completed", () => "settled task should remain as finished history, not active work");
      absent();
      emit({ type: "item.upsert", item: { ...tool, status: "completed" } });
      emit({ type: "item.upsert", item: { id: "tool:shell", type: "command", createdAt: 3, command: "fixture", status: "running" } });
      absent();
      emit({ type: "conversation.status", status: "completed" });
      await waitUntil(() => document.querySelector<HTMLButtonElement>("#chat-stop")!.disabled);
      absent();
    } finally {
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  const shellTask = (taskId: string, status: "running" | "completed", createdAt = 2) => ({
    id: `task:${taskId}`, type: "background_task", createdAt, taskId, description: `Task ${taskId}`, taskType: "local_bash",
    toolUseId: `toolu_${taskId}`, status, outputFile: `/tmp/tasks/${taskId}.output`,
  });

  for (const mode of ["desktop", "touch"] as const) test(`${mode} pending arrival and paused batch respect disclosure policy without hiding safety`, async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", mode);
    document.documentElement.setAttribute("data-chat-panel", "open");
    document.documentElement.setAttribute("data-active-tab", "chat");
    stubConversationSelect(document);
    let stream: { event(event: unknown, cursor: string): void } | undefined;
    const api = taskApi(document, { items: () => [], onStream: (_id, handlers) => { stream = handlers; } });
    api.status = async () => [{ agent: { id: "test", name: "Test", login: TEST_LOGIN }, availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: ["steering", "send-now"] } } }];
    let sequence = 0;
    const queued = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `pending-${index}`, text: `Pending ${index}`, delivery: "steer", paused: true, queuedAt: 1 }));
    const emit = (count: number) => {
      sequence++;
      stream!.event({ type: "conversation.queue", generation: "g", sequence, conversationId: "one", queued: queued(count), change: { kind: "paused", messageId: "pending-0" } }, `cursor-one-${sequence}`);
    };
    const toggle = () => document.querySelector<HTMLButtonElement>("[data-pending-toggle]")!;
    const click = (button: HTMLElement) => button.dispatchEvent(new window.Event("click", { bubbles: true }));
    const open = () => toggle().getAttribute("aria-expanded");
    try {
      const { initChat } = await import(`./ui.ts?pending-disclosure=${mode}-${Date.now()}`);
      initChat(api);
      await waitUntil(() => stream !== undefined);
      emit(1);
      await waitUntil(() => document.querySelectorAll("[data-chat-queued-id]").length === 1);
      expect(open()).toBe(String(mode === "desktop"));
      // Two native activations can precede the scheduled paint. Each is a
      // toggle, not two copies of a command derived from the last DOM paint.
      click(toggle()); click(toggle());
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      expect(open()).toBe(String(mode === "desktop"));
      if (mode === "desktop") click(toggle());
      await waitUntil(() => open() === "false");
      emit(2);
      await waitUntil(() => document.querySelectorAll("[data-chat-queued-id]").length === 2);
      expect(open()).toBe("false");
      // Paused-batch actions remain outside the collapsed entry list.
      const batch = document.querySelector<HTMLElement>(".chat-queue-batch")!;
      expect(batch.hidden).toBe(false);
      expect(batch.querySelector('[data-queue-send-now="pending-0"]')?.textContent).toBe("Send 2 paused steers now");
      expect(batch.closest("#chat-queue-items")).toBeNull();
      emit(0);
      await waitUntil(() => document.querySelectorAll("[data-chat-queued-id]").length === 0);
      emit(1);
      await waitUntil(() => document.querySelectorAll("[data-chat-queued-id]").length === 1);
      expect(open()).toBe(String(mode === "desktop"));
      if (mode === "touch") click(toggle());
      await waitUntil(() => open() === "true");
      emit(2);
      await waitUntil(() => document.querySelectorAll("[data-chat-queued-id]").length === 2);
      expect(open()).toBe("true");
    } finally { window.dispatchEvent(new Event("pagehide")); }
  });

  test("desktop opens new work, holds a deliberate collapse for its batch and isolates conversation choices", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const streams = new Map<string, { event(event: unknown, cursor: string): void }>();
    const sequences = new Map<string, number>();
    const api = taskApi(document, {
      conversations: ["one", "two"],
      items: id => id === "one"
        ? [{ id: "message:u", type: "user_message", createdAt: 1, text: "run it" }, shellTask("a", "running"),
          { id: "tool:toolu_s", type: "tool", createdAt: 2, name: "task", status: "running", input: JSON.stringify({ description: "Read the tree", subagent_type: "explore", prompt: "go" }) }]
        : [{ id: "message:u2", type: "user_message", createdAt: 1, text: "and here" }, shellTask("z", "running")],
      onStream: (id, handlers) => { streams.set(id, handlers); sequences.set(id, 0); },
    });
    const upsert = (conversationId: string, item: unknown) => {
      const sequence = (sequences.get(conversationId) ?? 0) + 1;
      sequences.set(conversationId, sequence);
      streams.get(conversationId)!.event({ type: "item.upsert", generation: "g", sequence, conversationId, item }, `cursor-${conversationId}-${sequence}`);
    };
    const tasks = document.querySelector<HTMLDetailsElement>("#chat-compact-workers")!;
    // What the browser does after `open` changes, a task later: linkedom
    // fires no `toggle`, so the tests deliver it as the page would see it.
    const toggle = (list: HTMLDetailsElement) => list.dispatchEvent(new window.Event("toggle") as unknown as Event);
    const collapse = (list: HTMLDetailsElement) => { list.open = false; toggle(list); };
    const settle = () => Bun.sleep(30);
    try {
      const { initChat } = await import(`./ui.ts?running-work-disclosure-ui-test=${Date.now()}`);
      initChat(api);
      await waitUntil(() => !tasks.hidden && streams.has("one"), () => tasks.textContent ?? "no task list");
      expect(tasks.open).toBe(true);
      expect(document.querySelector("#chat-subagents, #chat-background-tasks")).toBeNull();
      expect(tasks.querySelector('[data-inspect-task="a"]')).not.toBeNull();
      expect(tasks.querySelector('[data-stop-task="a"]')).not.toBeNull();
      toggle(tasks);

      // A deliberate collapse survives new work and settlement.
      collapse(tasks);
      upsert("one", shellTask("b", "running", 3));
      upsert("one", { id: "tool:toolu_t", type: "tool", createdAt: 3, name: "task", status: "running", input: JSON.stringify({ description: "Audit docs", subagent_type: "explore", prompt: "go" }) });
      await waitUntil(() => tasks.querySelector('[data-background-task="b"]') != null, () => tasks.textContent ?? "no task list");
      await settle();
      expect(tasks.open).toBe(false);

      // Finished work stays in the same card without undoing the collapse.
      upsert("one", shellTask("a", "completed"));
      upsert("one", shellTask("b", "completed", 3));
      upsert("one", { id: "tool:toolu_s", type: "tool", createdAt: 2, name: "task", status: "completed", input: JSON.stringify({ description: "Read the tree", subagent_type: "explore", prompt: "go" }) });
      upsert("one", { id: "tool:toolu_t", type: "tool", createdAt: 3, name: "task", status: "completed", input: JSON.stringify({ description: "Audit docs", subagent_type: "explore", prompt: "go" }) });
      await waitUntil(() => tasks.querySelector('[data-state="working"]') === null, () => tasks.textContent ?? "task list");
      expect(tasks.hidden).toBe(false);
      expect(tasks.open).toBe(false);
      upsert("one", shellTask("c", "running", 4));
      upsert("one", { id: "tool:toolu_u", type: "tool", createdAt: 4, name: "task", status: "running", input: JSON.stringify({ description: "Check links", subagent_type: "explore", prompt: "go" }) });
      await waitUntil(() => !tasks.hidden, () => "no task list");
      await settle();
      expect(tasks.open).toBe(true);
      collapse(tasks);

      // Another conversation's new work opens, but returning restores the
      // first conversation's deliberate collapse of its still-active batch.
      const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
      select.value = "two";
      select.dispatchEvent(new window.Event("change") as unknown as Event);
      await waitUntil(() => tasks.querySelector('[data-background-task="z"]') != null, () => tasks.textContent ?? "no task list");
      expect(tasks.open).toBe(true);
      select.value = "one";
      select.dispatchEvent(new window.Event("change") as unknown as Event);
      await waitUntil(() => tasks.querySelector('[data-background-task="a"]') != null);
      expect(tasks.open).toBe(false);
    } finally {
      await Bun.sleep(20);
      window.dispatchEvent(new Event("pagehide"));
    }
  });
});

describe("a question's owed-answer line", () => {
  // Every case here drives the real wiring from a seed the fake api serves:
  // no stream event follows a resolution, so a status line can only move by
  // the interaction handlers themselves — unlike the connected e2e flow,
  // where the resolution event's own status clear would mask these outcomes.
  const boot = async (options: {
    questions?: unknown[];
    questionResults?: Array<() => Promise<unknown>>;
    conversations?: string[];
    itemsFor?: (conversationId: string) => unknown[];
    capabilities?: string[];
    storedConversation?: string;
  } = {}) => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const previousStorage = Object.getOwnPropertyDescriptor(window, "localStorage");
    if (options.storedConversation) {
      const values = new Map<string, string>();
      Object.defineProperty(window, "localStorage", { configurable: true, value: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      } });
      const { presentationLocalStorage } = await import("../shell/presentation-storage");
      presentationLocalStorage()!.setItem("uatu:chat-presentation", JSON.stringify({ selectedId: options.storedConversation }));
    }
    const restoreStorage = () => {
      if (!options.storedConversation) return;
      if (previousStorage) Object.defineProperty(window, "localStorage", previousStorage);
      else delete (window as unknown as { localStorage?: Storage }).localStorage;
    };
    let questionCalls = 0;
    const questionResults = options.questionResults ?? [async () => ({})];
    const questionCallsRecord: Array<{ conversationId: string; interactionId: string; outcome: unknown; answers?: string[][] }> = [];
    const itemsFor = options.itemsFor ?? (() => [{ id: "message:u", type: "user_message", createdAt: 1, text: "please answer" }, {
      id: "question:q1", type: "question", createdAt: 2, requestId: "q1", status: "pending",
      questions: options.questions ?? [{
        prompt: "Which branch?", header: "Branch", multiple: false, allowFreeForm: true,
        optional: false, options: [{ label: "main", description: "" }],
      }],
    }]);
    const api = questionApi(document, {
      capabilities: options.capabilities,
      conversations: options.conversations,
      items: itemsFor,
    });
    Object.assign(api, {
      question: async (conversationId: string, interactionId: string, _requestId: string, outcome: unknown) => {
        questionCallsRecord.push({ conversationId, interactionId, outcome, answers: (outcome as { answers?: string[][] })?.answers });
        return await questionResults[Math.min(questionCalls++, questionResults.length - 1)]?.();
      },
    });
    await import(`./ui.ts?owed-line=${Date.now()}`).then(({ initChat }) => initChat(api));
    // The first question card the timeline mounts, whichever requestId it
    // carries — per-test items name their own questions.
    await waitUntil(() => document.querySelector("[data-chat-item-id] form[data-question-form]") != null);
    const card = document.querySelector<HTMLElement>("[data-chat-item-id] form[data-question-form]")!.closest<HTMLElement>("[data-chat-item-id]")!;
    const state = () => document.querySelector("#chat-state")?.textContent ?? "";
    return { document, window, card, state, questionCallsRecord, restoreStorage };
  };

  test("a Next advance keeps the line naming the required steps still outstanding", async () => {
    const { window, card, state } = await boot({ questions: [
      { prompt: "Q1 — Scope", header: "Which surfaces", multiple: false, allowFreeForm: true, options: [{ label: "Timeline only", description: "" }] },
      { prompt: "Q2 — Depth", header: "How deep", multiple: false, optional: true, allowFreeForm: true, options: [{ label: "Smoke", description: "" }] },
      { prompt: "Q3 — Report", header: "How reported", multiple: false, optional: true, allowFreeForm: true, options: [{ label: "Quiet", description: "" }] },
    ] });
    try {
      const form = card.querySelector("form[data-question-form]")!;
      const submitForm = () => form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      // linkedom tracks no form association, so the tabs and radio are handed
      // their form the way the other harness cases hand over one.
      const goto = (index: number) => {
        const tab = card.querySelector<HTMLElement>(`[data-question-tab="${index}"]`)!;
        Object.defineProperty(tab, "form", { configurable: true, value: form });
        tab.dispatchEvent(new window.Event("click", { bubbles: true }));
      };
      const panel = (index: string) => card.querySelector(`[data-question-panel="${index}"]`) as HTMLElement;

      // The empty required step holds the wizard with the owed line naming it.
      submitForm();
      expect(state()).toContain("Still to answer");
      expect(state()).toContain("Q1 — Scope");
      // Tab to the optional empty step: the line stands, naming what is owed.
      goto(1);
      expect(panel("1").hidden).toBe(false);
      expect(state()).toContain("Q1 — Scope");
      // Next past the optional empty step: the advance must not clear the line
      // while the required step stands unanswered — the tab path and the
      // advance route must settle the same whole-form outstanding set.
      submitForm();
      expect(panel("2").hidden).toBe(false);
      expect(state()).toContain("Still to answer");
      expect(state()).toContain("Q1 — Scope");
      // Answering the required step that holds the line retires it — nothing
      // outstanding remains (Q2 and Q3 were optional).
      goto(0);
      const choice = card.querySelector<HTMLInputElement>('[data-question-panel="0"] input[type="radio"]')!;
      Object.defineProperty(choice, "form", { configurable: true, value: form });
      choice.checked = true;
      choice.dispatchEvent(new window.Event("change", { bubbles: true }));
      submitForm();
      expect(state()).not.toContain("Still to answer");
    } finally {
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  test("an invalid Next names the whole outstanding set, on the first gate and when repeated", async () => {
    // Two required steps, neither answered: whatever raises the owed line —
    // the advance gate or the final validation — must name both, and the
    // line must not shrink to the step that was just left when Next repeats.
    const { window, card, state } = await boot({ questions: [
      { prompt: "Q1 — Scope", header: "Which surfaces", multiple: false, allowFreeForm: true, options: [{ label: "Timeline only", description: "" }] },
      { prompt: "Q2 — Depth", header: "How deep", multiple: false, allowFreeForm: true, options: [{ label: "Smoke", description: "" }] },
    ] });
    try {
      const form = card.querySelector("form[data-question-form]")!;
      const submitForm = () => form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      const goto = (index: number) => {
        const tab = card.querySelector<HTMLElement>(`[data-question-tab="${index}"]`)!;
        Object.defineProperty(tab, "form", { configurable: true, value: form });
        tab.dispatchEvent(new window.Event("click", { bubbles: true }));
      };
      const panel = (index: string) => card.querySelector(`[data-question-panel="${index}"]`) as HTMLElement;

      // The first invalid Next is the gate: it stops the advance and speaks
      // the whole outstanding set, Q2 as much as Q1.
      submitForm();
      expect(state()).toContain("Still to answer");
      expect(state()).toContain("Q1 — Scope");
      expect(state()).toContain("How deep");
      expect(panel("0").hidden).toBe(false);

      // The final validation names the same full set.
      goto(1);
      submitForm();
      expect(panel("0").hidden).toBe(false);
      expect(state()).toContain("Q1 — Scope");
      expect(state()).toContain("How deep");

      // Repeating the invalid Next keeps the line naming Q2: the step just
      // left (Q1) does not replace the whole outstanding set.
      submitForm();
      expect(panel("0").hidden).toBe(false);
      expect(state()).toContain("Q1 — Scope");
      expect(state()).toContain("How deep");
    } finally {
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  test("an in-flight rejection leaves another conversation's owed line standing", async () => {
    // A reject whose request is still in the air: while it flies, the reader
    // switches to a second conversation and raises the owed line for that
    // one. When the reject eventually lands, its cleanup retires its own
    // line only — the prefix the two messages share cannot be what lets it
    // follow over the other conversation's raised line.
    const rejectOne = deferred<void>();
    const { window, document, card, state } = await boot({
      conversations: ["one", "two"],
      itemsFor: conversationId => [
        { id: "message:u", type: "user_message", createdAt: 1, text: "please answer" },
        {
          id: conversationId === "one" ? "question:q1" : "question:q2", type: "question", createdAt: 2,
          requestId: conversationId, status: "pending",
          questions: [{
            prompt: conversationId === "one" ? "Which branch?" : "Which region?", header: conversationId === "one" ? "Branch" : "Region",
            multiple: false, allowFreeForm: true, options: [{ label: "main", description: "" }],
          }],
        },
      ],
      questionResults: [() => rejectOne.promise],
    });
    try {
      // Conversation one raises the owed line, then its reject goes out and
      // hangs in the api stub.
      card.querySelector("form[data-question-form]")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      expect(state()).toBe("Still to answer: Branch");
      card.querySelector<HTMLInputElement>("[data-question-reject]")!.dispatchEvent(new window.Event("click", { bubbles: true }));
      // The reader switches to conversation two; its empty required submit
      // raises the same-shared line for that conversation.
      const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
      select.value = "two";
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
      await waitUntil(() => document.querySelector('[data-chat-item-id="question:q2"] form[data-question-form]') != null);
      document.querySelector<HTMLElement>('[data-chat-item-id="question:q2"]')!.querySelector("form[data-question-form]")!
        .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      expect(state()).toBe("Still to answer: Region");
      // The hanging reject lands after one macrotask: every continuation
      // beyond the resolve is a microtask, so settling past one timeout
      // observes the cleanup deterministically — conversation two's line
      // stays standing.
      rejectOne.resolve();
      await flush();
      expect(state()).toBe("Still to answer: Region");
    } finally {
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  for (const storedConversation of ["one", "two"]) test(`an old in-flight rejection does not erase a newer question's raised line (A to B to A) with stored ${storedConversation}`, async () => {
    // The reader defers conversation A's rejection, switches to B, returns
    // to A — where the conversation now carries a newer question — and
    // raises that newer question's line. The old rejection landing then
    // must not take the newer question's line down: the line's ownership
    // names the exact question request that raised it, not merely the
    // conversation both belong to.
    const rejectOld = deferred<void>();
    let firstVisit = true;
    const questionItem = (requestId: string, header: string) => ({
      id: `question:${requestId}`, type: "question", createdAt: 2, requestId, status: "pending",
      questions: [{ prompt: header, header, multiple: false, allowFreeForm: true, options: [{ label: "main", description: "" }] }],
    });
    const { window, document, card, state, questionCallsRecord, restoreStorage } = await boot({
      storedConversation,
      conversations: ["one", "two"],
      itemsFor: conversationId => [
        { id: "message:u", type: "user_message", createdAt: 1, text: "please answer" },
        conversationId === "two"
          ? questionItem("q-b", "B")
          : questionItem(firstVisit ? "q-old" : "q-new", firstVisit ? "Old A" : "New A"),
      ],
      questionResults: [() => rejectOld.promise],
    });
    try {
      const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
      const findCard = (requestId: string) => document.querySelector<HTMLElement>(`[data-chat-item-id="question:${requestId}"]`)!;
      const submitCard = (cardElement: HTMLElement) => cardElement.querySelector("form[data-question-form]")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      const selectConversation = async (id: string, card: string) => {
        select.value = id;
        select.dispatchEvent(new window.Event("change", { bubbles: true }));
        await waitUntil(() => document.querySelector(`[data-chat-item-id="question:${card}"] form[data-question-form]`) != null);
        expect(select.value).toBe(id);
        expect(findCard(card).dataset.chatItemId).toBe(`question:${card}`);
      };

      // Restoring another selected conversation is valid. Establish A through
      // the public picker rather than treating any mounted question as Old A.
      expect(select.value).toBe(storedConversation);
      expect(card.dataset.chatItemId).toBe(storedConversation === "one" ? "question:q-old" : "question:q-b");
      await selectConversation("one", "q-old");
      submitCard(findCard("q-old"));
      expect(state()).toBe("Still to answer: Old A");
      findCard("q-old").querySelector<HTMLInputElement>("[data-question-reject]")!.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(questionCallsRecord).toEqual([{ conversationId: "one", interactionId: "q-old", outcome: { kind: "rejected" }, answers: undefined }]);
      await selectConversation("two", "q-b");
      submitCard(findCard("q-b"));
      expect(state()).toBe("Still to answer: B");
      firstVisit = false;
      await selectConversation("one", "q-new");
      submitCard(findCard("q-new"));
      expect(state()).toBe("Still to answer: New A");
      // The old rejection lands: the newer question's line stays standing.
      rejectOld.resolve();
      await flush();
      expect(state()).toBe("Still to answer: New A");
      expect(questionCallsRecord).toHaveLength(1);
    } finally {
      window.dispatchEvent(new Event("pagehide"));
      restoreStorage();
    }
  });

  test("a drilldown rejection retires the parent surface's mirrored validation line", async () => {
    // A subagent's question mirrored onto the parent timeline raises the
    // parent's line; the reject is pressed from the child's own drill-down
    // and lands only after the drill-down closed. The retirement must find
    // its way back to the parent surface's line: both wirings share the one
    // ownership record, and the resolve-time surface routing ends at the
    // parent once the drill-down is gone.
    const rejectMirrored = deferred<void>();
    const mirroredItem = {
      id: "question:mirrored", type: "question", createdAt: 2, requestId: "mirrored",
      conversationId: "child", status: "pending",
      questions: [{ prompt: "Which import?", header: "Mirrored", multiple: false, allowFreeForm: true, options: [{ label: "main", description: "" }] }],
    };
    const { window, document, state } = await boot({
      capabilities: ["questions", "subagents", "background-tasks"],
      itemsFor: conversationId => conversationId === "one" ? [
        { id: "message:u", type: "user_message", createdAt: 1, text: "ask the child" },
        { id: "task:child", type: "background_task", createdAt: 1, taskId: "child", description: "The child", taskType: "local_agent", status: "running", childConversationId: "child", foreground: true },
        mirroredItem,
      ] : [mirroredItem],
      questionResults: [() => rejectMirrored.promise],
    });
    try {
      const click = (element: Element) => element.dispatchEvent(new window.Event("click", { bubbles: true }));
      // The mirrored card raises the parent's line.
      const parentCard = document.querySelector<HTMLElement>('[data-chat-item-id="question:mirrored"]')!;
      parentCard.querySelector("form[data-question-form]")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      expect(state()).toBe("Still to answer: Mirrored");
      // The reject goes out from the drill-down and hangs in the api stub;
      // the reader closes the drill-down while it flies.
      click(document.querySelector('#chat-compact-workers [data-inspect-task="child"]')!);
      await waitUntil(() => document.querySelector('#chat-drilldown-items [data-chat-item-id="question:mirrored"] [data-question-reject]') != null);
      click(document.querySelector('#chat-drilldown-items [data-chat-item-id="question:mirrored"] [data-question-reject]')!);
      click(document.querySelector("#chat-drilldown-back")!);
      // The rejection lands: the line it is bound to retires.
      rejectMirrored.resolve();
      await flush();
      expect(state()).toBe("");
    } finally {
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  test("a failed answer leaves the parent's mirrored line standing", async () => {
    // The answer's cleanup runs only once the resolution SUCCEEDS — the
    // spec's boundary for retiring raised lines. An in-flight answer whose
    // api call fails must leave the parent's still-valid validation line
    // standing (both during the flight and after the failure), with the
    // failure reported on the surface the answer ran from.
    const answer = deferred<void>();
    const mirroredItem = {
      id: "question:mirrored", type: "question", createdAt: 2, requestId: "mirrored",
      conversationId: "child", status: "pending",
      questions: [{ prompt: "Which import?", header: "Mirrored", multiple: false, allowFreeForm: true, options: [{ label: "main", description: "" }] }],
    };
    const { window, document, state } = await boot({
      capabilities: ["questions", "subagents", "background-tasks"],
      itemsFor: conversationId => conversationId === "one" ? [
        { id: "message:u", type: "user_message", createdAt: 1, text: "ask the child" },
        { id: "task:child", type: "background_task", createdAt: 1, taskId: "child", description: "The child", taskType: "local_agent", status: "running", childConversationId: "child", foreground: true },
        mirroredItem,
      ] : [mirroredItem],
      questionResults: [() => answer.promise],
    });
    try {
      const click = (element: Element) => element.dispatchEvent(new window.Event("click", { bubbles: true }));
      // The mirrored card raises the parent's line.
      const parentForm = document.querySelector('[data-chat-item-id="question:mirrored"] form[data-question-form]')!;
      parentForm.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      expect(state()).toBe("Still to answer: Mirrored");
      // The answer goes out from the drill-down and hangs in the api stub.
      click(document.querySelector('#chat-compact-workers [data-inspect-task="child"]')!);
      await waitUntil(() => document.querySelector('#chat-drilldown-items [data-chat-item-id="question:mirrored"] form[data-question-form]') != null);
      const childForm = document.querySelector('#chat-drilldown-items [data-chat-item-id="question:mirrored"] form[data-question-form]')!;
      const choice = childForm.querySelector<HTMLInputElement>('[data-question-panel="0"] input[type="radio"]')!;
      Object.defineProperty(choice, "form", { configurable: true, value: childForm });
      choice.checked = true;
      choice.dispatchEvent(new window.Event("change", { bubbles: true }));
      childForm.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      // The unresolved answer has retired nothing: the parent's validation
      // still stands.
      expect(state()).toBe("Still to answer: Mirrored");
      // The answer fails: the failure is the drill-down's status, and the
      // parent's line — still reporting its unanswered step — stands.
      answer.reject(new Error("the answer service refused"));
      await flush();
      expect(document.querySelector("#chat-drilldown-state")?.textContent).toContain("the answer service refused");
      expect(state()).toBe("Still to answer: Mirrored");
    } finally {
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  test("a successful answer retires validation the same request raised while it flew", async () => {
    // An in-flight answer does not make the question resolved yet: the
    // reader can arrive back at the same pending question and raise its
    // owed line again. When the answer then succeeds, that later-raised
    // line is the resolution's to retire — the cleanup has to run on
    // success, not before the api call went out.
    const answer = deferred<void>();
    const { window, document, card, state } = await boot({
      conversations: ["one", "two"], questionResults: [() => answer.promise],
      itemsFor: conversationId => [
        { id: "message:u", type: "user_message", createdAt: 1, text: "please answer" },
        {
          id: `question:${conversationId}`, type: "question", createdAt: 2, requestId: conversationId, status: "pending",
          questions: [{ prompt: "Which branch?", header: conversationId === "one" ? "Branch A" : "Branch B", multiple: false, allowFreeForm: true, options: [{ label: "main", description: "" }] }],
        },
      ],
    });
    try {
      // Conversation one's question is answered; the api call hangs.
      const form = card.querySelector("form[data-question-form]")!;
      const choice = form.querySelector<HTMLInputElement>('input[type="radio"]')!;
      Object.defineProperty(choice, "form", { configurable: true, value: form });
      choice.checked = true;
      choice.dispatchEvent(new window.Event("change", { bubbles: true }));
      form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      // The reader checks conversation two, comes back — the question still
      // stands unanswered — and raises its line again.
      const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
      select.value = "two";
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
      await waitUntil(() => document.querySelector('[data-chat-item-id="question:two"] form[data-question-form]') != null);
      select.value = "one";
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
      await waitUntil(() => document.querySelector('[data-chat-item-id="question:one"] form[data-question-form]') != null);
      const rebuiltForm = document.querySelector('[data-chat-item-id="question:one"] form[data-question-form]')!;
      expect((rebuiltForm.querySelector("[data-question-primary]") as HTMLButtonElement).disabled).toBe(false);
      rebuiltForm.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      expect(state()).toBe("Still to answer: Branch A");
      // The hanging answer succeeds: the line its request now owns retires.
      answer.resolve();
      await flush();
      expect(state()).toBe("");
    } finally {
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  test("a drilldown answer retires the parent surface's mirrored line while the drilldown stays open", async () => {
    // The parent's mirrored card raises the owed line; the answer goes out
    // from the child's drill-down, which stays open when the resolution
    // lands (and no stream event follows to clear the status either way).
    // The cleanup must retire the raising line wherever it lives — the
    // resolve ran on the child surface, but the raised line belongs to the
    // parent's — or closing the drill-down later exposes the stale status.
    const mirroredItem = {
      id: "question:mirrored", type: "question", createdAt: 2, requestId: "mirrored",
      conversationId: "child", status: "pending",
      questions: [{ prompt: "Which import?", header: "Mirrored", multiple: false, allowFreeForm: true, options: [{ label: "main", description: "" }] }],
    };
    const { window, document, state } = await boot({
      capabilities: ["questions", "subagents", "background-tasks"],
      itemsFor: conversationId => conversationId === "one" ? [
        { id: "message:u", type: "user_message", createdAt: 1, text: "ask the child" },
        { id: "task:child", type: "background_task", createdAt: 1, taskId: "child", description: "The child", taskType: "local_agent", status: "running", childConversationId: "child", foreground: true },
        mirroredItem,
      ] : [mirroredItem],
    });
    try {
      const click = (element: Element) => element.dispatchEvent(new window.Event("click", { bubbles: true }));
      // The mirrored card raises the parent's line.
      const parentCard = document.querySelector<HTMLElement>('[data-chat-item-id="question:mirrored"]')!;
      parentCard.querySelector("form[data-question-form]")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      expect(state()).toBe("Still to answer: Mirrored");
      // The answer goes out from the drill-down, which stays open.
      click(document.querySelector('#chat-compact-workers [data-inspect-task="child"]')!);
      await waitUntil(() => document.querySelector('#chat-drilldown-items [data-chat-item-id="question:mirrored"] form[data-question-form]') != null);
      const childForm = document.querySelector('#chat-drilldown-items [data-chat-item-id="question:mirrored"] form[data-question-form]')!;
      const choice = childForm.querySelector<HTMLInputElement>('[data-question-panel="0"] input[type="radio"]')!;
      Object.defineProperty(choice, "form", { configurable: true, value: childForm });
      choice.checked = true;
      choice.dispatchEvent(new window.Event("change", { bubbles: true }));
      childForm.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await flush();
      // The answer resolved the request: the parent's line retires even
      // though the drill-down — the surface the resolve ran on — is open.
      expect(state()).toBe("");
      // Closing the drill-down then exposes the parent with no stale status.
      click(document.querySelector("#chat-drilldown-back")!);
      expect(state()).toBe("");
    } finally {
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  test("a drilldown rejection retires both surfaces' raised lines while the drilldown stays open", async () => {
    // Both surfaces raised their own line for the one shared request; the
    // reject is pressed in the drill-down, which stays open while it lands.
    // Resolution retires the line on every surface it was raised on — not
    // merely the one the reject ran from.
    const rejectMirrored = deferred<void>();
    const mirroredItem = {
      id: "question:mirrored", type: "question", createdAt: 2, requestId: "mirrored",
      conversationId: "child", status: "pending",
      questions: [{ prompt: "Which import?", header: "Mirrored", multiple: false, allowFreeForm: true, options: [{ label: "main", description: "" }] }],
    };
    const { window, document, state } = await boot({
      capabilities: ["questions", "subagents", "background-tasks"],
      itemsFor: conversationId => conversationId === "one" ? [
        { id: "message:u", type: "user_message", createdAt: 1, text: "ask the child" },
        { id: "task:child", type: "background_task", createdAt: 1, taskId: "child", description: "The child", taskType: "local_agent", status: "running", childConversationId: "child", foreground: true },
        mirroredItem,
      ] : [mirroredItem],
      questionResults: [() => rejectMirrored.promise],
    });
    try {
      const click = (element: Element) => element.dispatchEvent(new window.Event("click", { bubbles: true }));
      const drilldownState = () => document.querySelector("#chat-drilldown-state")?.textContent ?? "";
      // The parent's card raises the parent's line.
      const parentCard = document.querySelector<HTMLElement>('[data-chat-item-id="question:mirrored"]')!;
      parentCard.querySelector("form[data-question-form]")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      expect(state()).toBe("Still to answer: Mirrored");
      // The drill-down's card raises that surface's own line.
      click(document.querySelector('#chat-compact-workers [data-inspect-task="child"]')!);
      await waitUntil(() => document.querySelector('#chat-drilldown-items [data-chat-item-id="question:mirrored"] form[data-question-form]') != null);
      document.querySelector('#chat-drilldown-items [data-chat-item-id="question:mirrored"] form[data-question-form]')!
        .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      expect(drilldownState()).toBe("Still to answer: Mirrored");
      // The reject goes out from the drill-down and hangs in the api stub;
      // the drill-down stays open the whole time.
      click(document.querySelector('#chat-drilldown-items [data-chat-item-id="question:mirrored"] [data-question-reject]')!);
      // The rejection lands: both raised lines retire.
      rejectMirrored.resolve();
      await flush();
      expect(state()).toBe("");
      expect(drilldownState()).toBe("");
    } finally {
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  test("settling one surface's form leaves the other surface's owed line standing", async () => {
    // Both surfaces carry the mirrored card, and both raised their line.
    // The reader answers the parent's own form controls — a local settlement
    // through tab navigation, not a submission — and the parent's line
    // retires by that form's standing. The child surface's line reflects
    // the child's own empty form: a settlement on one surface must never
    // erase the other surface's still-valid owed error.
    const mirroredItem = {
      id: "question:mirrored", type: "question", createdAt: 2, requestId: "mirrored",
      conversationId: "child", status: "pending",
      questions: [
        { prompt: "Which import?", header: "Mirrored", multiple: false, allowFreeForm: true, options: [{ label: "main", description: "" }] },
        { prompt: "Notes?", header: "Notes", multiple: false, optional: true, allowFreeForm: true, options: [{ label: "ok", description: "" }] },
      ],
    };
    const { window, document, state } = await boot({
      capabilities: ["questions", "subagents", "background-tasks"],
      itemsFor: conversationId => conversationId === "one" ? [
        { id: "message:u", type: "user_message", createdAt: 1, text: "ask the child" },
        { id: "task:child", type: "background_task", createdAt: 1, taskId: "child", description: "The child", taskType: "local_agent", status: "running", childConversationId: "child", foreground: true },
        mirroredItem,
      ] : [mirroredItem],
    });
    try {
      const click = (element: Element) => element.dispatchEvent(new window.Event("click", { bubbles: true }));
      const drilldownState = () => document.querySelector("#chat-drilldown-state")?.textContent ?? "";
      // The drill-down's card raises that surface's line.
      click(document.querySelector('#chat-compact-workers [data-inspect-task="child"]')!);
      await waitUntil(() => document.querySelector('#chat-drilldown-items [data-chat-item-id="question:mirrored"] form[data-question-form]') != null);
      document.querySelector('#chat-drilldown-items [data-chat-item-id="question:mirrored"] form[data-question-form]')!
        .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      expect(drilldownState()).toBe("Still to answer: Mirrored");
      // The parent's own form answers its required step, then tabs to the
      // optional one — a settlement, not a submission.
      const parentCard = document.querySelector<HTMLElement>('[data-chat-item-id="question:mirrored"]')!;
      const form = parentCard.querySelector("form[data-question-form]")!;
      const choice = form.querySelector<HTMLInputElement>('[data-question-panel="0"] input[type="radio"]')!;
      Object.defineProperty(choice, "form", { configurable: true, value: form });
      choice.checked = true;
      choice.dispatchEvent(new window.Event("change", { bubbles: true }));
      const tab = form.querySelector<HTMLElement>('[data-question-tab="1"]')!;
      Object.defineProperty(tab, "form", { configurable: true, value: form });
      tab.dispatchEvent(new window.Event("click", { bubbles: true }));
      // The parent's line had nothing of its own on it; the child's line —
      // raised for the child's still-empty form — must stand.
      expect(state()).not.toContain("Still to answer");
      expect(drilldownState()).toBe("Still to answer: Mirrored");
    } finally {
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  test("tab navigation on another active form leaves the owed line its owner raised", async () => {
    // Two active forms of two different owners (a mirrored subagent
    // question and the conversation's own question) share the surface's one
    // status line. Form A's required validation raised the line; tabbing
    // across form B — whose own required step is still empty, so its
    // outstanding set is non-empty — must not rewrite the line with B's
    // names nor hand B the line: the refresh goes to the question that
    // already owns it, and B's own failed validation is what may establish
    // B's ownership.
    const { window, document, state } = await boot({
      capabilities: ["questions", "subagents", "background-tasks"],
      itemsFor: () => [
        { id: "message:u", type: "user_message", createdAt: 1, text: "please answer" },
        { id: "task:child", type: "background_task", createdAt: 1, taskId: "child", description: "The child", taskType: "local_agent", status: "running", childConversationId: "child", foreground: true },
        {
          id: "question:a", type: "question", createdAt: 2, requestId: "a1",
          conversationId: "child", status: "pending",
          questions: [{ prompt: "Which host?", header: "Host", multiple: false, allowFreeForm: true, options: [{ label: "a", description: "" }] }],
        },
        {
          id: "question:b", type: "question", createdAt: 3, requestId: "b1", status: "pending",
          questions: [
            { prompt: "Which region?", header: "Region", multiple: false, allowFreeForm: true, options: [{ label: "eu", description: "" }] },
            { prompt: "Notes?", header: "Notes", multiple: false, optional: true, allowFreeForm: true, options: [{ label: "ok", description: "" }] },
          ],
        },
      ],
    });
    try {
      const findForm = (itemId: string) => document.querySelector<HTMLElement>(`[data-chat-item-id="${itemId}"]`)!.querySelector("form[data-question-form]")!;
      const goto = (form: HTMLFormElement, index: number) => {
        const tab = document.querySelector<HTMLElement>(`[data-chat-item-id="question:b"] [data-question-tab="${index}"]`)!;
        Object.defineProperty(tab, "form", { configurable: true, value: form });
        tab.dispatchEvent(new window.Event("click", { bubbles: true }));
      };
      // Form A raises the surface line.
      findForm("question:a").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      expect(state()).toBe("Still to answer: Host");
      // Tab navigation across form B, whose required step is still empty:
      // A's line is left standing, exactly as A spoke it.
      goto(findForm("question:b") as HTMLFormElement, 1);
      expect(state()).toBe("Still to answer: Host");
    } finally {
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  test("an optional Next advance on another active form leaves the owed line its owner raised", async () => {
    // The same two-owner surface; the advance past form B's optional empty
    // step is navigation, not a validation failure — it must no more take
    // the line than tabbing does.
    const { window, document, state } = await boot({
      capabilities: ["questions", "subagents", "background-tasks"],
      itemsFor: () => [
        { id: "message:u", type: "user_message", createdAt: 1, text: "please answer" },
        { id: "task:child", type: "background_task", createdAt: 1, taskId: "child", description: "The child", taskType: "local_agent", status: "running", childConversationId: "child", foreground: true },
        {
          id: "question:a", type: "question", createdAt: 2, requestId: "a1",
          conversationId: "child", status: "pending",
          questions: [{ prompt: "Which host?", header: "Host", multiple: false, allowFreeForm: true, options: [{ label: "a", description: "" }] }],
        },
        {
          id: "question:b", type: "question", createdAt: 3, requestId: "b1", status: "pending",
          questions: [
            { prompt: "Notes?", header: "Notes", multiple: false, optional: true, allowFreeForm: true, options: [{ label: "ok", description: "" }] },
            { prompt: "Which region?", header: "Region", multiple: false, allowFreeForm: true, options: [{ label: "eu", description: "" }] },
          ],
        },
      ],
    });
    try {
      const findForm = (itemId: string) => document.querySelector<HTMLElement>(`[data-chat-item-id="${itemId}"]`)!.querySelector("form[data-question-form]")!;
      // Form A raises the surface line.
      findForm("question:a").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      expect(state()).toBe("Still to answer: Host");
      // Next past form B's optional empty step: navigation only, A's line
      // stands.
      findForm("question:b").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      expect(state()).toBe("Still to answer: Host");
    } finally {
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  test("a failed Next validation on the second form takes the line over from the first", async () => {
    // The other side of the coin: a genuine failed validation on form B —
    // the Next gate stopping on its empty required step — may establish B's
    // ownership, rewriting the line with B's own outstanding set. From then
    // on B settles its own line (finding 3's refresh path).
    const { window, document, state } = await boot({
      capabilities: ["questions", "subagents", "background-tasks"],
      itemsFor: () => [
        { id: "message:u", type: "user_message", createdAt: 1, text: "please answer" },
        { id: "task:child", type: "background_task", createdAt: 1, taskId: "child", description: "The child", taskType: "local_agent", status: "running", childConversationId: "child", foreground: true },
        {
          id: "question:a", type: "question", createdAt: 2, requestId: "a1",
          conversationId: "child", status: "pending",
          questions: [{ prompt: "Which host?", header: "Host", multiple: false, allowFreeForm: true, options: [{ label: "a", description: "" }] }],
        },
        {
          id: "question:b", type: "question", createdAt: 3, requestId: "b1", status: "pending",
          questions: [
            { prompt: "Which region?", header: "Region", multiple: false, allowFreeForm: true, options: [{ label: "eu", description: "" }] },
            { prompt: "Notes?", header: "Notes", multiple: false, optional: true, allowFreeForm: true, options: [{ label: "ok", description: "" }] },
          ],
        },
      ],
    });
    try {
      const findForm = (itemId: string) => document.querySelector<HTMLElement>(`[data-chat-item-id="${itemId}"]`)!.querySelector("form[data-question-form]")!;
      const goto = (form: HTMLFormElement, index: number) => {
        const tab = document.querySelector<HTMLElement>(`[data-chat-item-id="question:b"] [data-question-tab="${index}"]`)!;
        Object.defineProperty(tab, "form", { configurable: true, value: form });
        tab.dispatchEvent(new window.Event("click", { bubbles: true }));
      };
      findForm("question:a").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      expect(state()).toBe("Still to answer: Host");
      // B's Next gate stops on its empty required step: the line now names
      // B's outstanding set, and B navigations keep refreshing it.
      findForm("question:b").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      expect(state()).toBe("Still to answer: Region");
      goto(findForm("question:b") as HTMLFormElement, 1);
      expect(state()).toBe("Still to answer: Region");
    } finally {
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  test("the owed line names the steps by the labels the tabs render", async () => {
    // The reproduced OpenCode mapping puts the long question text in the
    // structured question's header and a short label in the prompt — the
    // tab strip renders the short, distinct labels. The owed line speaks
    // through the same selection, not a divergent header-first algorithm
    // that repeats one long header for every step.
    const { window, card, state } = await boot({ questions: [
      { prompt: "Scope", header: "Which parts of the interface should this round polish", multiple: false, allowFreeForm: true, options: [{ label: "a", description: "" }] },
      { prompt: "Depth", header: "Which parts of the interface should this round polish", multiple: false, allowFreeForm: true, options: [{ label: "b", description: "" }] },
    ] });
    try {
      // The fixture is the reproduced shape: the tabs already show the two
      // short, distinct labels.
      const tabLabels = [...card.querySelectorAll<HTMLButtonElement>("[data-question-tab]")].map(tab => tab.textContent ?? "");
      expect(tabLabels[0]).toContain("Scope");
      expect(tabLabels[1]).toContain("Depth");
      card.querySelector("form[data-question-form]")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      expect(state()).toBe("Still to answer: Scope, Depth");
    } finally {
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  test("the owed line's label ties go to the header and empty mappings fall back", async () => {
    // The shared selection's edges: equal-length prompt and header pick the
    // header (the normal mappings name the label there), a missing header
    // hands the name to the prompt, and both missing speaks "the current
    // question" rather than an empty name.
    const { card, state } = await boot({ questions: [
      { prompt: "Right one", header: "Left side", multiple: false, allowFreeForm: true, options: [{ label: "a", description: "" }] },
      { prompt: "Which region?", header: "", multiple: false, allowFreeForm: true, options: [{ label: "b", description: "" }] },
      { prompt: "", header: "", multiple: false, allowFreeForm: true, options: [{ label: "c", description: "" }] },
    ] });
    try {
      card.querySelector("form[data-question-form]")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      expect(state()).toBe("Still to answer: Left side, Which region?, the current question");
    } finally {
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  test("a successful rejection retires the line a required submit raised", async () => {
    const { window, card, state } = await boot();
    try {
      // The empty required question raises the owed line.
      card.querySelector("form[data-question-form]")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      expect(state()).toContain("Still to answer");
      expect(state()).toContain("Branch");
      // Rejection resolves the request; the line a rejection leaves behind has
      // no reader left, so the guarded cleanup retires it with the form.
      card.querySelector<HTMLInputElement>("[data-question-reject]")!.dispatchEvent(new window.Event("click", { bubbles: true }));
      await flush();
      expect(state()).not.toContain("Still to answer");
    } finally {
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  test("a failed rejection speaks the failure and keeps the line standing", async () => {
    const { window, card, state } = await boot({ questionResults: [async () => { throw new Error("the question service refused"); }] });
    try {
      card.querySelector("form[data-question-form]")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      expect(state()).toContain("Still to answer");
      card.querySelector<HTMLInputElement>("[data-question-reject]")!.dispatchEvent(new window.Event("click", { bubbles: true }));
      await flush();
      // The failure is the status now: the line names it and stands.
      expect(state()).toContain("the question service refused");
    } finally {
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  test("a successful rejection leaves a newer unrelated status alone", async () => {
    // A failed rejection puts a refusal on the line; a later successful
    // rejection of the still-pending question must not take that refusal down.
    const { window, card, state } = await boot({ questionResults: [async () => { throw new Error("the question service refused"); }, async () => ({})] });
    try {
      card.querySelector("form[data-question-form]")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      expect(state()).toContain("Still to answer");
      card.querySelector<HTMLInputElement>("[data-question-reject]")!.dispatchEvent(new window.Event("click", { bubbles: true }));
      await flush();
      expect(state()).toContain("the question service refused");
      card.querySelector<HTMLInputElement>("[data-question-reject]")!.dispatchEvent(new window.Event("click", { bubbles: true }));
      await flush();
      expect(state()).toContain("the question service refused");
    } finally {
      window.dispatchEvent(new Event("pagehide"));
    }
  });
});

function taskApi(document: Document, options: {
  items: (conversationId: string) => unknown[];
  stop?: (taskId: string) => void;
  output?: (conversationId: string, taskId: string) => { text: string; truncated: boolean; settled: boolean } | null;
  onSnapshot?: (conversationId: string) => void;
  onStream?: (conversationId: string, handlers: { event(event: unknown, cursor: string): void }) => void;
  conversations?: string[];
  // A child's snapshot as the server would state it: its cursor and status.
  childSnapshot?: () => { cursor: string; status: string };
}): ChatApiClient {
  return {
    status: async () => ([{
      agent: { id: "test", name: "Test", login: TEST_LOGIN },
      availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: ["background-tasks", "subagents"] } },
    }]),
    conversations: async () => (options.conversations ?? ["one"]).map(id => ({ ...conversation(id), status: "background" })),
    commands: async () => [],
    snapshot: async (id: string) => {
      options.onSnapshot?.(id);
      const stated = id === "one" ? undefined : options.childSnapshot?.();
      return { ...snapshot(id), ...(stated ? { cursor: stated.cursor } : {}), conversation: { ...conversation(id), status: id === "one" ? "background" : stated?.status ?? "running" }, items: options.items(id) };
    },
    stream: (conversationId: string, _cursor: string, handlers: { event(event: unknown, cursor: string): void }) => {
      options.onStream?.(conversationId, handlers);
      return { close() {} };
    },
    inventoryStream: () => ({ close() {} }),
    attachmentUrl: (id: string) => `/api/chat/attachments/${id}`,
    stopTask: async (_conversationId: string, taskId: string) => { options.stop?.(taskId); await new Promise(() => {}); },
    taskOutput: async (conversationId: string, taskId: string) => options.output?.(conversationId, taskId) ?? null,
  } as unknown as ChatApiClient;
}

afterAll(() => {
  for (const [key, value] of savedGlobals) Reflect.set(globalThis, key, value);
});

function stubConversationSelect(document: Document): void {
  const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
  let selected = "";
  Object.defineProperty(select, "value", { configurable: true, get: () => selected, set: value => { selected = String(value); } });
}

function pendingQuestion(requestId: string, createdAt: number) {
  return {
    id: `question:${requestId}`, type: "question" as const, createdAt, requestId, status: "pending" as const,
    questions: [{
      prompt: "Which branch?", header: "Branch", multiple: false, allowFreeForm: true,
      options: [{ label: "main", description: "" }],
    }],
  };
}

function questionApi(document: Document, options: { items?: (conversationId: string) => unknown[]; stream?: (handlers: { resync(): void }) => void; capabilities?: string[]; conversations?: string[] } = {}): ChatApiClient {
  const items = (conversationId: string) => options.items
    ? options.items(conversationId)
    : [{ id: "message:u", type: "user_message", createdAt: 1, text: "which branch?" }, pendingQuestion("q1", 2)];
  return {
    status: async () => ([{
      agent: { id: "test", name: "Test", login: TEST_LOGIN },
      availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: options.capabilities ?? ["questions"] } },
    }]),
    conversations: async () => (options.conversations ?? ["one"]).map(id => conversation(id)),
    commands: async () => [],
    snapshot: async (id: string) => ({ ...snapshot(id), items: items(id) }),
    stream: (_conversationId: string, _cursor: string, handlers: { resync(): void }) => {
      options.stream?.(handlers);
      return { close() {} };
    },
    inventoryStream: () => ({ close() {} }),
    attachmentUrl: (id: string) => `/api/chat/attachments/${id}`,
    question: async () => ({ outcome: "answered" }),
  } as unknown as ChatApiClient;
}

/** What the page's IntersectionObserver reports, as the pill reads it. */
type ObservedVisibility = {
  isIntersecting: boolean;
  intersectionRatio: number;
  intersectionRect: { height: number };
  rootBounds: { height: number } | null;
};

type StubObserver = {
  observed: Element[];
  disconnected: boolean;
  callback: (entries: ObservedVisibility[]) => void;
  options: { root?: Element | null; threshold?: number | number[] };
};

/**
 * The page's IntersectionObserver, replaced by one the test drives: linkedom
 * has no layout, so what a card shows of itself is supplied rather than
 * measured. Every constructed observer is collected, which is also how the
 * tests check that replaced ones are released.
 */
function stubIntersectionObservers(): { observers: StubObserver[]; restore(): void } {
  const observers: StubObserver[] = [];
  const saved = Reflect.get(globalThis, "IntersectionObserver");
  class Stub {
    readonly observed: Element[] = [];
    disconnected = false;
    constructor(readonly callback: (entries: ObservedVisibility[]) => void, readonly options: { root?: Element | null; threshold?: number | number[] }) {
      observers.push(this as unknown as StubObserver);
    }
    observe(element: Element): void { this.observed.push(element); }
    unobserve(element: Element): void { this.observed.splice(this.observed.indexOf(element) >>> 0, 1); }
    disconnect(): void { this.disconnected = true; }
  }
  Reflect.set(globalThis, "IntersectionObserver", Stub);
  return { observers, restore: () => { Reflect.set(globalThis, "IntersectionObserver", saved); } };
}

/** `visible` pixels of a `cardHeight` card, inside a 600px visible band. */
function seen(visible: number, cardHeight = 200, bandHeight = 600): ObservedVisibility {
  return {
    isIntersecting: visible > 0,
    intersectionRatio: visible / cardHeight,
    intersectionRect: { height: visible },
    rootBounds: { height: bandHeight },
  };
}

async function waitForQuestionCard(document: Document): Promise<HTMLElement> {
  await waitUntil(
    () => document.querySelector('[data-chat-item-id="question:q1"] [data-question-custom-toggle]') != null,
    () => document.querySelector("#chat-state")?.textContent ?? "no question card",
  );
  return document.querySelector<HTMLElement>('[data-chat-item-id="question:q1"]')!;
}
}

// The chat surface owns no connection: every EventSource the page holds is
// the shell's one live channel. Any construction from chat code is a
// regression, whatever the fake api above does.
let eventSourceConstructions = 0;

function installDomGlobals(document: Document, window: Window): void {
  // LinkeDOM has no media queries. Model a desktop fine pointer explicitly;
  // layout and touch media behavior are exercised in the browser suites.
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (media: string) => ({
      media,
      matches: media === "(pointer: fine) and (hover: hover)",
      onchange: null,
      addListener() {}, removeListener() {},
      addEventListener() {}, removeEventListener() {},
      dispatchEvent() { return true; },
    }),
  });
  const browserGlobal = window as unknown as Record<string, unknown>;
  const values: Record<string, unknown> = {
    document,
    window,
    EventSource: class { constructor() { eventSourceConstructions += 1; } addEventListener() {} close() {} },
    history: window.history ?? { back() {}, forward() {}, pushState() {}, replaceState() {} },
    navigator: window.navigator ?? {},
    Event: browserGlobal.Event,
    CustomEvent: browserGlobal.CustomEvent,
    Element: browserGlobal.Element,
    HTMLElement: browserGlobal.HTMLElement,
    HTMLButtonElement: browserGlobal.HTMLButtonElement,
    HTMLDialogElement: browserGlobal.HTMLDialogElement,
    HTMLDetailsElement: browserGlobal.HTMLDetailsElement,
    HTMLInputElement: browserGlobal.HTMLInputElement,
    HTMLTemplateElement: browserGlobal.HTMLTemplateElement,
    HTMLTextAreaElement: browserGlobal.HTMLTextAreaElement,
    Node: browserGlobal.Node,
    NodeFilter: browserGlobal.NodeFilter ?? { SHOW_TEXT: 4 },
    MutationObserver: browserGlobal.MutationObserver,
    customElements: browserGlobal.customElements,
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    CSS: { escape: (value: string) => value.replaceAll('"', '\\"') },
  };
  for (const [key, value] of Object.entries(values)) {
    if (!savedGlobals.has(key)) savedGlobals.set(key, Reflect.get(globalThis, key));
    Reflect.set(globalThis, key, value);
  }
  const elementPrototype = (browserGlobal.HTMLElement as { prototype: object }).prototype;
  Object.defineProperty(elementPrototype, "scrollIntoView", { configurable: true, value() {} });
  Object.defineProperty(elementPrototype, "scrollTo", { configurable: true, value() {} });
}

function conversation(id: string) {
  return { id, title: id, createdAt: 1, updatedAt: 1, status: "idle" as const, agent: { id: "test", name: "Test", login: TEST_LOGIN } };
}

function snapshot(id: string): ConversationSnapshot {
  return { conversation: conversation(id), configuration: {}, generation: "g", cursor: `cursor-${id}`, items: [] };
}

function historySnapshot(id: string, reverted: boolean): ConversationSnapshot {
  const first = { id: "message:first", type: "user_message" as const, createdAt: 1, text: "first prompt" };
  const response = { id: "message:response", type: "assistant_message" as const, createdAt: 2, markdown: "response" };
  const second = { id: "message:second", type: "user_message" as const, createdAt: 3, text: "second prompt" };
  return {
    conversation: conversation(id),
    configuration: {},
    generation: "g",
    cursor: `cursor-${id}`,
    items: reverted ? [first, response] : [first, response, second],
    reversibleHistory: reverted
      ? { staged: true, canUndo: true, canRedo: true, revertedMessages: [{ id: second.id, text: second.text }] }
      : { staged: false, canUndo: true, canRedo: false, revertedMessages: [] },
  };
}

function changed(text: string, attachments: Array<{ id?: string; name: string; mimeType: string }>): ReversibleHistoryResult {
  return {
    outcome: "changed",
    state: { staged: true, canUndo: true, canRedo: true, revertedMessages: [{ id: "message:restored", text }] },
    restoredDraft: { text, attachments },
  };
}

function chooseFiles(input: HTMLInputElement, files: File[]): void {
  Object.defineProperty(input, "files", { configurable: true, value: files });
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function type(input: HTMLTextAreaElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function submit(form: HTMLFormElement, input: HTMLTextAreaElement, value: string): void {
  type(input, value);
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

async function waitUntil(predicate: () => boolean, describe = () => "Chat UI state"): Promise<void> {
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    if (predicate()) return;
    await Bun.sleep(1);
  }
  throw new Error(`timed out waiting for ${describe()}`);
}

/**
 * One macrotask of settle: everything an already-started async resolution
 * still owes the test runs as microtasks, which all drain before a timeout
 * fires — so awaiting one timeout observes their outcome deterministically,
 * unlike a sleep racing the chain at some arbitrary depth.
 */
function flush(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0));
}
