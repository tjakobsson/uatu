import { expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { conversation, deferred, html, installDomGlobals, isolatedChatSuite, questionApi, snapshot, stubConversationSelect, type, waitUntil } from "../../tests/chat/ui-harness";
import { supportsSwitch, targetProblem } from "./agent-switch";
import { contextReadout } from "./context-readout";
import { resolveSessionTotals } from "./conversation-totals";
import { conversationOrder } from "./projection";
import type { AgentChatStatus, ChatModel, ConversationItem, ConversationSnapshot } from "./types";

const source = conversation("test:one");
const target = { ...source.agent, id: "other", name: "Other" };
const statuses: AgentChatStatus[] = [source.agent, target].map(agent => ({
  agent, availability: { state: "ready", version: "2", login: "ok", agent: { ...agent, capabilities: ["uatu-tools", "models", "reversible-history"] } },
}));
const boundary: ConversationItem = { type: "notice", id: "switch", createdAt: 11, level: "info", code: "agent-switch", message: "Switched to Other", segment: 1, sourceAgent: "other" };
const earlier: ConversationItem = { id: "old", type: "user_message", createdAt: 20, text: "original", segment: 0, sourceAgent: "test" };
const latest: ConversationItem = { ...earlier, id: "new", text: "review", createdAt: 1, segment: 1, sourceAgent: "other" };

isolatedChatSuite(import.meta.path, () => {
  test("legacy agents and missing logins cannot receive a handoff", () => {
    expect(supportsSwitch(statuses[0])).toBe(true);
    expect(supportsSwitch({ agent: target, availability: { state: "ready", version: "1", agent: { ...target, capabilities: [] } } })).toBe(false);
    expect(targetProblem({ agent: target, availability: { state: "ready", version: "2", agent: { ...target, capabilities: ["uatu-tools"] }, login: "missing" } })).toContain("Log in");
  });

  test("native clocks cannot reorder visits; totals span visits but occupancy does not", () => {
    expect([latest, earlier, boundary].sort(conversationOrder)).toEqual([earlier, boundary, latest]);
    const usage: ConversationItem = { type: "assistant_message", id: "u", markdown: "", createdAt: 22, sourceAgent: "test", segment: 0, usage: { costUsd: 2, input: 20 } };
    const report: ConversationItem = { type: "context_report", id: "r", total: 15, createdAt: 1, segment: 1, sourceAgent: "other",
      session: { costUsd: 3, apiDurationMs: 1, durationMs: 1, linesAdded: 0, linesRemoved: 0, models: [] } };
    expect(contextReadout([usage, boundary], [], undefined)).toBeUndefined();
    expect(resolveSessionTotals([usage, boundary, report, { ...usage, id: "u2", segment: 2 }, { ...report, id: "r2", segment: 3 }])?.costUsd).toBe(7);
  });

  test("staging, cancellation and remote revision changes retain the draft and fence controls", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const originalModel = { providerId: "test", modelId: "first" };
    const view: ConversationSnapshot = { ...snapshot(source.id), conversation: source, items: [earlier], configuration: { model: originalModel } };
    let resync: (() => void) | undefined;
    const api = questionApi(document, { stream: handlers => { resync = handlers.resync; } });
    api.status = async () => statuses;
    api.conversations = async () => [view.conversation];
    api.snapshot = async () => ({ ...view });
    const late = deferred<ChatModel[]>();
    api.models = async id => id === target.id ? late.promise : [{ name: "Original", provider: "Test", selection: originalModel }];
    const button = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!;
    const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
    const stage = async () => {
      button("#chat-agent-switch").click();
      button('[data-agent-id="other"]').click();
      await waitUntil(() => !button("#chat-switch-cancel").hidden);
    };
    try {
      const { initChat } = await import("./ui");
      initChat(api);
      await waitUntil(() => !!resync && !button("#chat-agent-switch").hidden);
      type(input, "private draft");
      button("#chat-agent-switch").click();
      expect(button('[data-agent-id="test"]').getAttribute("aria-current")).toBe("true");
      document.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));
      await waitUntil(() => button("#chat-agent-switch").getAttribute("aria-expanded") === "false");
      expect(button("#chat-agent-menu")).toBeNull();
      await stage();
      expect(button("#chat-agent-switch").textContent).toBe("Test");
      expect(input.placeholder).toContain("Other");
      button("#chat-switch-cancel").click();
      late.resolve([
        { name: "Other default", provider: "Other", selection: { providerId: "other", modelId: "late" }, default: true },
        { name: "Other model", provider: "Other", selection: { providerId: "other", modelId: "custom" } },
      ]);
      await waitUntil(() => input.placeholder.includes("Test"));
      expect(button("#chat-configuration-trigger").textContent).toContain("Original");
      await stage();
      await waitUntil(() => !button("#chat-configuration-trigger").disabled);
      expect(button("#chat-configuration-trigger").textContent).toContain("Other default");
      button('[data-model-value="other/custom"]').click();
      expect(button("#chat-configuration-trigger").textContent).toContain("Other model");
      button("#chat-switch-cancel").click();
      expect(button("#chat-configuration-trigger").textContent).toContain("Original");
      await stage();
      expect(button("#chat-configuration-trigger").textContent).toContain("Other default");
      view.conversation = { ...source, agent: target, switchRevision: 1 };
      view.configuration = {};
      view.generation = "switch";
      view.items = [earlier, boundary, latest];
      resync!();
      await waitUntil(() => !button("#chat-switch-confirm").hidden && !!button('[data-history-revert="new"]'));
      expect(button('[data-history-revert="old"]')).toBeNull();
      expect(button("#chat-switch-cancel").hidden).toBe(true);
      expect(button("#chat-agent-switch").textContent).toBe("Other");
      expect(input.value).toBe("private draft");
      expect(button("#chat-send").disabled).toBe(true);
      button("#chat-switch-confirm").click();
      expect(button("#chat-send").disabled).toBe(false);
      button("#chat-agent-switch").click();
      button('[data-agent-id="test"]').click();
      await waitUntil(() => !button("#chat-switch-cancel").hidden);
      expect(button("#chat-configuration-trigger").textContent).toContain("Original");
      const prompts: Parameters<typeof api.prompt>[] = [];
      api.prompt = async (...args) => {
        prompts.push(args);
        view.conversation = { ...source, switchRevision: 2 };
        view.configuration = { model: originalModel };
        view.generation = "return";
        view.items = [...view.items, { ...boundary, id: "return", segment: 2, message: "Switched to Test", sourceAgent: "test" },
          { ...earlier, id: "last", segment: 2, text: "private draft" }];
        return { conversation: view.conversation, configuration: view.configuration, delivery: "queue", messageId: "last", pending: false };
      };
      button("#chat-composer").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await waitUntil(() => !!button('[data-history-revert="last"]'));
      expect(prompts[0]?.[8]).toEqual({ targetAgentId: "test", switchRevision: 1 });
      expect(prompts[0]?.[3]).toBeUndefined();
      expect(button('[data-history-revert="new"]')).toBeNull();
      expect(button("#chat-switch-notice").hidden).toBe(true);
      expect(input.value).toBe("");
      await waitUntil(() => !button("#chat-timeline").hasAttribute("aria-busy"));
    } finally { window.dispatchEvent(new Event("pagehide")); }
  });
});
