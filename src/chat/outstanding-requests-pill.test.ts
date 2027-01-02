import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import {
  deferred,
  flush,
  html,
  installDomGlobals,
  isolatedChatSuite,
  pendingQuestion,
  questionApi,
  seen,
  snapshot,
  stubConversationSelect,
  stubIntersectionObservers,
  waitUntil,
} from "../../tests/chat/ui-harness";
import type { ChatApiClient } from "./client";
import type { ConversationSnapshot } from "./types";
import { createOutstandingRequestsPill } from "./outstanding-requests-pill";
import type { ChatProjection } from "./projection";

isolatedChatSuite(import.meta.path, () => {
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
    const shown = () => waitUntil(() => !pill.hidden, () => "pill hidden");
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
      await shown();
      fire(0);
      expect(pill.hidden).toBe(false);
      // A card taller than the band can never show half of itself, so half
      // the band showing is the other way to qualify.
      fire(300, 2_000);
      expect(pill.hidden).toBe(true);
      fire(200, 2_000);
      await shown();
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
      await shown();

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

describe("the pill on its own", () => {
  test("it shows while its target is out of view or covered, and hands the target to the jump", () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    const { observers, restore } = stubIntersectionObservers();
    try {
      const timeline = document.querySelector<HTMLElement>("#chat-timeline")!;
      const items = document.querySelector<HTMLElement>("#chat-items")!;
      items.innerHTML = '<div data-chat-item-id="question:q1"></div>';
      let projection = { conversationId: "one", items: [pendingQuestion("q1", 1)] } as unknown as ChatProjection;
      let covered = false;
      let placing = false;
      let inFront = true;
      const jumps: string[] = [];
      const pill = createOutstandingRequestsPill({ projection: () => projection, timeline, items, covered: () => covered, placing: () => placing, inFront: () => inFront, onReport: () => {}, jumpTo: id => jumps.push(id) });
      const element = document.querySelector<HTMLButtonElement>("#chat-requests-jump")!;
      pill.sync();
      expect(element.textContent).toBe("1 request needs your answer");
      // Until the observer reports, the pill keeps what it showed.
      expect(element.hidden).toBe(true);
      observers[0]!.callback([seen(0)]);
      expect(element.hidden).toBe(false);
      element.click();
      expect(jumps).toEqual(["question:q1"]);

      observers[0]!.callback([seen(200)]);
      expect(element.hidden).toBe(true);
      // Behind another surface the card reads as off screen: that report, and
      // one taken while the timeline is being placed, leave the pill alone.
      inFront = false;
      observers[0]!.callback([seen(0)]);
      expect(element.hidden).toBe(true);
      inFront = true;
      placing = true;
      observers[0]!.callback([seen(0)]);
      expect(element.hidden).toBe(true);
      // Placed, it observes the card anew and uses the report that brings.
      observers[0]!.observed.length = 0;
      pill.settle();
      expect(observers[0]!.observed).toEqual([]);
      placing = false;
      pill.settle();
      expect(observers[0]!.observed).toEqual([items.firstElementChild!]);
      observers[0]!.callback([seen(200)]);
      expect(element.hidden).toBe(true);
      covered = true;
      pill.syncVisibility();
      expect(element.hidden).toBe(false);
      covered = false;
      pill.syncVisibility();
      expect(element.hidden).toBe(true);

      projection = { ...projection, items: [] };
      pill.sync();
      expect(observers).toHaveLength(1);
      expect(observers[0]!.disconnected).toBe(true);
      expect(element.hidden).toBe(true);
      element.click();
      expect(jumps).toHaveLength(1);
    } finally { restore(); }
  });
});
});
