import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { html, installDomGlobals, isolatedChatSuite } from "../../tests/chat/ui-harness";
import type { ChatProjection } from "./projection";
import { createPromptRail } from "./prompt-rail";

isolatedChatSuite(import.meta.path, () => {
describe("prompt rail", () => {
  function mount(count: number) {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    const surface = document.querySelector<HTMLElement>("#chat-surface")!;
    const timeline = document.querySelector<HTMLElement>("#chat-timeline")!;
    const items = document.querySelector<HTMLElement>("#chat-items")!;
    const state = { count };
    // 100px rows under a 200px scroller, laid out from the scroll position.
    const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 100, width: 100 }) as DOMRect;
    const layOut = () => {
      items.innerHTML = Array.from({ length: state.count }, (_, index) => `<div data-chat-item-id="message:${index}"></div>`).join("");
      [...items.children].forEach((node, index) => { node.getBoundingClientRect = () => rect(index * 100 - timeline.scrollTop, 100); });
    };
    layOut();
    timeline.scrollTop = 0;
    timeline.getBoundingClientRect = () => rect(0, 200);
    Object.defineProperties(timeline, { clientHeight: { get: () => 200 }, scrollHeight: { get: () => state.count * 100 } });
    const scrolls: number[] = [];
    Object.defineProperty(timeline, "scrollTo", { value: (options: ScrollToOptions) => { scrolls.push(options.top!); } });
    Reflect.set(globalThis, "getComputedStyle", () => ({ scrollPaddingTop: "" }));
    let paused = 0;
    const rail = createPromptRail({
      projection: () => ({
        conversationId: "one",
        items: Array.from({ length: state.count }, (_, index) => ({ id: `message:${index}`, type: "user_message", createdAt: index, text: `prompt  ${index}` })),
      }) as unknown as ChatProjection,
      surface,
      timeline,
      items,
      pauseFollowing: () => { paused += 1; },
    });
    const element = document.querySelector<HTMLElement>("#chat-prompt-rail")!;
    const active = () => element.querySelector<HTMLElement>(".is-active")?.dataset.promptTarget;
    return { surface, timeline, items, rail, element, active, state, layOut, scrolls, paused: () => paused };
  }

  test("one dot per prompt, the latest twelve, and none below two", () => {
    const { surface, rail, element, state, layOut } = mount(14);
    rail.sync();
    const dots = [...element.querySelectorAll<HTMLElement>("[data-prompt-target]")];
    expect(dots.map(dot => dot.dataset.promptTarget)).toEqual(Array.from({ length: 12 }, (_, index) => `message:${index + 2}`));
    expect(dots[0]!.getAttribute("aria-label")).toBe("Jump to: prompt 2");
    expect(surface.hasAttribute("data-chat-rail")).toBe(true);
    rail.sync();
    expect(element.firstElementChild).toBe(dots[0]!);
    state.count = 1;
    layOut();
    rail.sync();
    expect(element.hidden).toBe(true);
    expect(element.childElementCount).toBe(0);
    expect(surface.hasAttribute("data-chat-rail")).toBe(false);
  });

  test("the lit dot is the prompt governing the viewport, the newest at the end", () => {
    const { timeline, rail, active } = mount(6);
    rail.sync();
    expect(active()).toBe("message:0");
    timeline.scrollTop = 250;
    rail.syncActive();
    expect(active()).toBe("message:3");
    timeline.scrollTop = 400;
    rail.syncActive();
    expect(active()).toBe("message:5");
  });

  test("a jump stops following, lands under the top band and flashes the prompt", () => {
    const { items, rail, element, scrolls, paused } = mount(6);
    rail.sync();
    // The click path stands aside for a scrub that has just ended.
    const now = performance.now;
    performance.now = () => 10_000;
    try { element.querySelector<HTMLElement>('[data-prompt-target="message:3"]')!.click(); }
    finally { performance.now = now; }
    expect(paused()).toBe(1);
    expect(scrolls).toEqual([292]);
    expect(items.querySelector(".is-jump-target")?.getAttribute("data-chat-item-id")).toBe("message:3");
    expect(rail.jumpTo("message:missing", false)).toBeNull();
    expect(paused()).toBe(1);
  });
});
});
