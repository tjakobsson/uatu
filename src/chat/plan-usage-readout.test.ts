import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import {
  conversation,
  deferred,
  html,
  installDomGlobals,
  isolatedChatSuite,
  snapshot,
  TEST_LOGIN,
  waitUntil,
} from "../../tests/chat/ui-harness";
import type { ChatApiClient } from "./client";
import { OPENCODE_AGENT } from "./opencode/descriptor";
import { CLAUDE_CODE_AGENT } from "./claude/descriptor";
import { resetUsagePaneForTests } from "./usage-pane";
import { createPlanUsageReadout } from "./plan-usage-readout";
import type { ChatProjection } from "./projection";
import type { ReceiptView } from "./receipt-view";

isolatedChatSuite(import.meta.path, () => {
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

  test("usage chip and touch pill label list-price estimates and repaint when replaced by native cost (#591)", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
    let selected = "";
    Object.defineProperty(select, "value", { configurable: true, get: () => selected, set: value => { selected = String(value); } });
    let handlers: Parameters<ChatApiClient["stream"]>[2] | undefined;
    const cursorAt = (sequence: number) => btoa(JSON.stringify({ v: 1, g: "g", s: sequence }));
    const estimatedCarrier = { id: "usage:m1", type: "assistant_message" as const, createdAt: 1, markdown: "", agent: "build", model: { providerId: "openai", modelId: "sub" }, usage: { input: 100, output: 50, costUsd: 0.0036, costEstimated: true as const } };
    const api = {
      status: async () => ([{ agent: { id: "test", name: "Test", login: TEST_LOGIN }, availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: ["context"] } } }]),
      conversations: async () => [conversation("est")],
      commands: async () => [],
      snapshot: async (id: string) => ({ ...snapshot(id), cursor: cursorAt(1), items: [estimatedCarrier] }),
      stream: (_id: string, _cursor: string | undefined, next: Parameters<ChatApiClient["stream"]>[2]) => { handlers = next; return { close() {} }; },
      inventoryStream: () => ({ close() {} }),
      attachmentUrl: (id: string) => `/api/chat/attachments/${id}`,
    } as unknown as ChatApiClient;
    try {
      const { initChat } = await import(`./ui.ts?estimate-chip-label=${Date.now()}`);
      initChat(api);
      const summary = document.querySelector<HTMLElement>("#chat-plan-usage-summary")!;
      await waitUntil(() => summary.textContent === "≈ $0.0036 this conversation" && Boolean(handlers), () => `summary ${summary.textContent}`);
      expect(summary.dataset.pillName).toBe("Cost");
      expect(summary.dataset.pillValue).toBe("≈ $0.0036");
      expect(summary.dataset.labelDesktop).toBe("Conversation cost: ≈ $0.0036 this conversation · list-price estimate");
      expect(summary.getAttribute("aria-label")).toBe("Conversation cost: ≈ $0.0036 this conversation · list-price estimate");
      expect(summary.dataset.labelTouch).toBe("Conversation cost: ≈ $0.0036 this conversation · list-price estimate");
      expect(summary.title).toContain("list-price estimate");

      document.documentElement.setAttribute("data-active-tab", "chat");
      document.documentElement.setAttribute("data-ui-mode", "touch");
      await waitUntil(() => summary.getAttribute("aria-label") === summary.dataset.labelTouch);
      expect(summary.getAttribute("aria-label")).toBe("Conversation cost: ≈ $0.0036 this conversation · list-price estimate");

      // Restating the exact same dollar figure as a native cost drops the estimate label everywhere.
      handlers!.event({
        type: "item.upsert",
        generation: "g",
        sequence: 2,
        conversationId: "est",
        item: { ...estimatedCarrier, usage: { input: 100, output: 50, costUsd: 0.0036 } },
      }, cursorAt(2));
      await waitUntil(() => summary.textContent === "$0.0036 this conversation", () => `summary ${summary.textContent}`);
      expect(summary.dataset.pillValue).toBe("$0.0036");
      expect(summary.dataset.labelDesktop).toBe("Conversation cost: $0.0036 this conversation");
      expect(summary.dataset.labelTouch).toBe("Conversation cost: $0.0036 this conversation");
      expect(summary.getAttribute("aria-label")).toBe("Conversation cost: $0.0036 this conversation");
      expect(summary.title).not.toContain("list-price estimate");

      document.documentElement.setAttribute("data-ui-mode", "desktop");
      await waitUntil(() => summary.getAttribute("aria-label") === summary.dataset.labelDesktop);
      expect(summary.getAttribute("aria-label")).toBe("Conversation cost: $0.0036 this conversation");
    } finally {
      await Bun.sleep(20);
      window.dispatchEvent(new Event("pagehide"));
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
    const askedAtStatus: number[] = [];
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
          { agent: OPENCODE_AGENT, availability: statusCalls === 1 ? { state: "idle" } : { state: "ready", version: "test", agent: { ...OPENCODE_AGENT, capabilities: ["usage"] } } },
        ];
      },
      conversations: async () => [{ id: "claude:c", title: "c", createdAt: 1, updatedAt: 1, status: "idle", agent: CLAUDE_CODE_AGENT }],
      models: async () => [],
      modes: async () => [],
      commands: async () => [],
      usage: async (agentId: string) => {
        askedAtStatus.push(statusCalls);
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
      // Both declare usage once the inventory read has started them; OpenCode's 409 is final, Claude's 502 is not.
      await waitUntil(() => asks.length === 2, () => `asks ${asks.join(",")}`);
      expect([...asks].sort()).toEqual(["claude", "opencode"]);
      // Nobody is asked before its status has declared the capability.
      expect(Math.min(...askedAtStatus)).toBeGreaterThan(1);
      expect(document.querySelector("#usage-pane .pane-empty")?.textContent).toBe("Shows how much of your plan’s limits you have used, once an agent here reports it.");
      // Selecting a conversation asks Claude again; OpenCode, having said
      // 409, is not asked twice.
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

describe("the readout on its own", () => {
  const report = (id: string, utilization: number) => ({ id, type: "context_report", createdAt: Date.now(), total: 0, plan: { subscription: "pro", fiveHour: { utilization } } });
  const limit = (level: "warning" | "rejected") => ({ id: "notice:limit", type: "notice", createdAt: 2, level: "warning", code: `rate-limit-${level}`, message: level === "warning" ? "Approaching the 5-hour limit" : "5-hour limit reached" });
  function mount() {
    resetUsagePaneForTests();
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    let projection: ChatProjection | null = null;
    let view: ReceiptView | undefined;
    const readout = createPlanUsageReadout({
      projection: () => projection,
      declares: () => true,
      models: () => [],
      receiptView: () => view,
      chooseReceiptView: next => { view = next; },
    });
    const show = (conversationId: string, items: unknown[]) => {
      projection = { conversationId, items } as unknown as ChatProjection;
      readout.sync();
    };
    return { document, show };
  }

  test("the chip states the plan and hides with nothing to state", () => {
    const { document, show } = mount();
    const chip = document.querySelector<HTMLElement>("#chat-plan-usage")!;
    const chips = document.querySelector<HTMLElement>("#chat-composer-chips")!;
    show("one", []);
    expect(chip.hidden).toBe(true);
    expect(chips.hidden).toBe(true);
    show("one", [report("context:1", 42)]);
    expect(chip.hidden).toBe(false);
    expect(chips.hidden).toBe(false);
    expect(document.querySelector("#chat-plan-usage-summary")?.textContent).toContain("42%");
    resetUsagePaneForTests();
  });

  test("a rate limit is spoken on its transitions, for its own conversation", () => {
    const { document, show } = mount();
    const live = document.querySelector<HTMLElement>("#chat-rate-limit-live")!;
    show("one", [limit("warning")]);
    const spoken = live.textContent!;
    expect(spoken).toContain("Approaching the 5-hour limit");
    // A repaint says nothing again; another conversation does not inherit it.
    live.textContent = "";
    show("one", [limit("warning")]);
    expect(live.textContent).toBe("");
    live.textContent = spoken;
    show("two", []);
    expect(live.textContent).toBe("");
    show("one", [limit("warning")]);
    expect(live.textContent).toBe("");
    show("one", [limit("rejected")]);
    expect(live.textContent).toContain("5-hour limit reached");
    // Its end is spoken too.
    show("one", []);
    expect(live.textContent).not.toBe("");
    expect(live.textContent).not.toContain("5-hour limit reached");
    resetUsagePaneForTests();
  });
});
});
