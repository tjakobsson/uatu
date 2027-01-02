import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { html, installDomGlobals, isolatedChatSuite } from "../../tests/chat/ui-harness";
import { createContextMeter } from "./context-meter";
import type { ChatProjection } from "./projection";
import type { ChatModel } from "./types";

isolatedChatSuite(import.meta.path, () => {
describe("context meter", () => {
  const report = { id: "context:1", type: "context_report", createdAt: 1, total: 50_000, max: 200_000 };
  function mount(items: unknown[]) {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    const state = { items, declared: true, models: [] as ChatModel[] };
    const meter = createContextMeter({
      projection: () => ({ conversationId: "one", items: state.items }) as unknown as ChatProjection,
      declares: () => state.declared,
      models: () => state.models,
      selectedModel: () => undefined,
      readsTotal: () => false,
    });
    const element = document.querySelector<HTMLDetailsElement>("#chat-context-usage")!;
    return { document, state, meter, element };
  }

  test("a report shows its fill, and an unchanged one is not painted again", () => {
    const { document, state, meter, element } = mount([report]);
    meter.sync();
    const label = document.querySelector<HTMLElement>("#chat-context-usage-label")!;
    expect(element.hidden).toBe(false);
    expect(label.textContent).toBe("25%");
    expect(element.dataset.fill).toBe("normal");
    label.textContent = "untouched";
    meter.sync();
    expect(label.textContent).toBe("untouched");
    // A reloaded catalog can name another limit, so it repaints.
    state.models = [];
    meter.sync();
    expect(label.textContent).toBe("25%");
  });

  test("nothing reported hides and closes the meter", () => {
    const { document, state, meter, element } = mount([report]);
    meter.sync();
    element.open = true;
    state.items = [];
    meter.sync();
    expect(element.hidden).toBe(true);
    expect(element.open).toBe(false);
    const inline = document.querySelector<HTMLElement>("#chat-inline-context")!;
    expect(inline.hidden).toBe(true);
    expect(inline.textContent).toBe("");
  });

  test("an agent without the capability takes the meter out, and a declaring one returns it to its place", () => {
    const { state, meter, element } = mount([report]);
    const next = element.nextSibling;
    const parent = element.parentNode;
    element.open = true;
    state.declared = false;
    meter.applyCapability();
    expect(element.isConnected).toBe(false);
    expect(element.open).toBe(false);
    state.declared = true;
    const hidden = element.hidden;
    meter.applyCapability();
    expect(element.parentNode).toBe(parent);
    expect(element.nextSibling).toBe(next);
    expect(element.hidden).toBe(hidden);
  });
});
});
