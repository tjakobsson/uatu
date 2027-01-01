import {
  expect,
  test,
} from "bun:test";
import { parseHTML } from "linkedom";
import {
  conversation,
  deferred,
  html,
  installDomGlobals,
  isolatedChatSuite,
  questionApi,
  snapshot,
  stubConversationSelect,
  type,
  waitUntil,
} from "../../tests/chat/ui-harness";
import {
  supportsSwitch,
  switchBlocker,
  targetProblem,
} from "./agent-switch";
import { ChatApiClient } from "./client";
import { contextReadout } from "./context-readout";
import { resolveSessionTotals } from "./conversation-totals";
import {
  conversationOrder,
  projectionFromSnapshot,
} from "./projection";
import type {
  AgentChatStatus,
  ChatModel,
  ConversationItem,
  ConversationSnapshot,
} from "./types";

const source = conversation("test:one");
const target = { ...source.agent, id: "other", name: "Other" };
const statuses: AgentChatStatus[] = [source.agent, target].map(agent => ({
  agent, availability: { state: "ready", version: "2", login: "ok", agent: { ...agent, capabilities: [
    "agent-switch",
    "attachments",
    "models",
    "reversible-history",
    "uatu-tools",
  ] } },
}));
const boundary: ConversationItem = { type: "notice", id: "switch", createdAt: 11, level: "info", code: "agent-switch", message: "Switched to Other", segment: 1, sourceAgent: "other" };
const earlier: ConversationItem = { id: "old", type: "user_message", createdAt: 20, text: "original", segment: 0, sourceAgent: "test" };
const latest: ConversationItem = { ...earlier, id: "new", text: "review", createdAt: 1, segment: 1, sourceAgent: "other" };

isolatedChatSuite(import.meta.path, () => {
  test("failed and superseded range reads leave writes on the installed agent until reconnect completes", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const id = source.id;
    const page = deferred<Response>(), superseded = deferred<Response>(), reconnect = deferred<Response>();
    let heads = 0, paging = false, streams = 0;
    let resync!: () => void;
    const writes: number[] = [];
    const api = new ChatApiClient(async (url, init) => {
      if (init?.body) {
        writes.push(JSON.parse(String(init.body)).switchRevision);
        return Response.json({ error: "Stale" }, { status: 409 });
      }
      if (!String(url).includes("/conversations/")) return Response.json({});
      if (String(url).includes("cursor=")) { paging = true; return page.promise; }
      heads++;
      if (heads === 1) return Response.json({ ...snapshot(id), conversation: { ...source, switchRevision: 0 } });
      if (heads === 3) return superseded.promise;
      if (heads > 3) return reconnect.promise;
      return Response.json({ ...snapshot(id), generation: "next", conversation: { ...source, agent: target, switchRevision: 1 }, olderCursor: "older" });
    });
    const fake = questionApi(document, {
      stream: handlers => { streams++; resync = handlers.resync; },
    });
    api.stream = fake.stream;
    api.inventoryStream = fake.inventoryStream;
    api.status = async () => statuses;
    api.conversations = async () => [source];
    api.models = async () => [];
    try {
      const { initChat } = await import("./ui");
      initChat(api);
      await waitUntil(() => streams === 1);
      const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
      type(input, "draft");
      resync();
      await waitUntil(() => paging, () => `older page after ${heads} reads and ${streams} installs: ${document.querySelector(".chat-read-error")?.textContent}`);
      await expect(api.cancel(id, "cancel")).rejects.toMatchObject({ status: 409 });
      page.resolve(Response.json({ error: "Range changed" }, { status: 409 }));
      await waitUntil(() => heads === 3);
      await expect(api.undo(id, "undo")).rejects.toMatchObject({ status: 409 });
      resync();
      superseded.resolve(Response.json({ ...snapshot(id), generation: "lost", conversation: { ...source, agent: target, switchRevision: 1 } }));
      await waitUntil(() => heads === 4);
      await expect(api.question(id, "q", "answer", { kind: "rejected" })).rejects.toMatchObject({ status: 409 });
      await expect(api.prompt(id, "send", "draft")).rejects.toMatchObject({ status: 409 });
      expect(streams).toBe(1);
      expect(writes).toEqual([0, 0, 0, 0]);
      reconnect.resolve(Response.json({ ...snapshot(id), generation: "back", conversation: { ...source, switchRevision: 2 } }));
      await waitUntil(() => streams === 2 && !document.querySelector<HTMLButtonElement>("#chat-switch-confirm")!.hidden);
      expect(input.value).toBe("draft");
      await expect(api.cancel(id, "current")).rejects.toMatchObject({ status: 409 });
      expect(writes.at(-1)).toBe(2);
    } finally { window.dispatchEvent(new Event("pagehide")); }
  });

  test("discard on an unlinked conversation omits the implicit zero revision", async () => {
    let body: unknown;
    const api = new ChatApiClient(async (_, init) => {
      body = JSON.parse(String(init?.body));
      return Response.json({ discarded: true, outcomeUnconfirmed: true });
    });
    api.bindProjections(() => source);
    await api.discardUnconfirmedSteer(source.id, "message", "discard", "token");
    expect(body).toEqual({ requestId: "discard", uncertaintyId: "token" });
  });

  test("legacy agents and missing logins cannot receive a handoff", () => {
    expect(supportsSwitch(statuses[0])).toBe(true);
    expect(supportsSwitch({ agent: target, availability: { state: "ready", version: "1", agent: { ...target, capabilities: [] } } })).toBe(false);
    expect(targetProblem({ agent: target, availability: { state: "ready", version: "2", agent: { ...target, capabilities: [
      "agent-switch",
      "uatu-tools",
    ] }, login: "missing" } })).toContain("Log in");
  });

  test("losing MCP lookup blocks receiving, not leaving a supported CLI", () => {
    const status: AgentChatStatus = { agent: target, availability: { state: "ready", version: "1", agent: { ...target, capabilities: ["agent-switch"] } } };
    expect(supportsSwitch(status)).toBe(true);
    expect(targetProblem(status)).toContain("history sharing");
    status.availability = { state: "ready", version: "2", agent: { ...target, capabilities: ["uatu-tools"] } };
    expect(supportsSwitch(status)).toBe(false);
    expect(targetProblem(status)).toContain("history sharing");
  });

  test("uncertain workers block only their own visit", () => {
    const worker: ConversationItem = { id: "worker", createdAt: 1, type: "background_task", taskId: "task", description: "", status: "completed", stateUncertain: true };
    const view = projectionFromSnapshot({ ...snapshot(source.id), conversation: { ...source, switchRevision: 2 }, items: [worker] });
    expect(switchBlocker(view)).toBeUndefined();
    expect(switchBlocker({ ...view, items: [{ ...worker, segment: 2 }] })).toContain("unknown");
  });

  test("a child response uses its own installed revision, not the parent or an abandoned child read", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    stubConversationSelect(document);
    const fake = questionApi(document, {
      capabilities: ["subagents"],
    });
    const writes: number[] = [];
    let childRevision = 1, opened = false;
    const api = new ChatApiClient(async (url, init) => {
      if (init?.body) {
        writes.push(JSON.parse(String(init.body)).switchRevision);
        return Response.json({ error: "Stale" }, { status: 409 });
      }
      if (String(url).includes("/child?")) return Response.json({ ...snapshot("child"), conversation: { ...conversation("child"), switchRevision: childRevision } });
      return Response.json({ ...snapshot("one"), conversation: { ...conversation("one"), switchRevision: 4 }, items: [{
        id: "tool:agent1", type: "tool", createdAt: 1, name: "task", status: "completed",
        input: JSON.stringify({ description: "Child", subagent_type: "explore", prompt: "go" }), childConversationId: "child",
      }] });
    });
    api.status = fake.status;
    api.conversations = fake.conversations;
    api.inventoryStream = fake.inventoryStream;
    api.stream = id => { if (id === "child") opened = true; return { close() {} }; };
    try {
      const { initChat } = await import("./ui");
      initChat(api);
      const worker = () => document.querySelector('[data-worker-item="tool:agent1"]');
      await waitUntil(() => !!worker());
      worker()!.dispatchEvent(new window.Event("click", { bubbles: true }));
      await waitUntil(() => opened);
      childRevision = 2;
      await api.snapshot("child");
      await expect(api.permission("child", "p", "deny", "rejected")).rejects.toMatchObject({ status: 409 });
      await expect(api.cancel("one", "stop")).rejects.toMatchObject({ status: 409 });
      expect(writes).toEqual([1, 4]);
    } finally { window.dispatchEvent(new Event("pagehide")); }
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
    const api = questionApi(document, {
      stream: handlers => { resync = handlers.resync; },
    });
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
      expect(button("#chat-agent-switch").textContent).toBe("Test → Other");
      expect(input.placeholder).toContain("Other");
      button("#chat-switch-cancel").click();
      late.resolve([
        { name: "Other default", provider: "Other", selection: { providerId: "other", modelId: "late" }, default: true, imageInput: false },
        { name: "Other model", provider: "Other", selection: { providerId: "other", modelId: "custom" }, imageInput: true },
      ]);
      await waitUntil(() => input.placeholder.includes("Test"));
      expect(button("#chat-configuration-trigger").textContent).toContain("Original");
      await stage();
      await waitUntil(() => !button("#chat-configuration-trigger").disabled);
      expect(button("#chat-configuration-trigger").textContent).toContain("Agent settings");
      expect(button('[data-model-value="other/late"]').getAttribute("aria-pressed")).toBe("false");
      expect(button("#chat-attach").disabled).toBe(false);
      button('[data-model-value="other/late"]').click();
      expect(button("#chat-configuration-trigger").textContent).toContain("Other default");
      expect(button("#chat-attach").disabled).toBe(true);
      button('[data-model-value="other/custom"]').click();
      expect(button("#chat-configuration-trigger").textContent).toContain("Other model");
      expect(button("#chat-attach").disabled).toBe(false);
      button("#chat-switch-cancel").click();
      expect(button("#chat-configuration-trigger").textContent).toContain("Original");
      await stage();
      expect(button("#chat-configuration-trigger").textContent).toContain("Agent settings");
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
      expect(button("#chat-attach").disabled).toBe(true);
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
