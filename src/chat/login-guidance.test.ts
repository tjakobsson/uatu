import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import {
  conversation,
  html,
  installDomGlobals,
  isolatedChatSuite,
  snapshot,
  stubConversationSelect,
  waitUntil,
} from "../../tests/chat/ui-harness";
import type { ChatApiClient } from "./client";
import { OPENCODE_AGENT } from "./opencode/descriptor";
import type { ChatModel } from "./types";
import { resetUsagePaneForTests } from "./usage-pane";
import { createLoginGuidance, loginStateOf } from "./login-guidance";
import type { AgentChatStatus, ChatLoginState } from "./types";

isolatedChatSuite(import.meta.path, () => {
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
    const summary = { ...conversation("one"), agent: OPENCODE_AGENT };
    const api = {
      status: async () => {
        statusReads += 1;
        return [{
          agent: OPENCODE_AGENT,
          availability: { state: "ready", version: "1.18.34", agent: { id: "opencode", name: "OpenCode", capabilities: ["models"] }, login, ...(revision ? { accountsRevision: revision } : {}) },
        }];
      },
      conversations: async () => [summary],
      commands: async () => [],
      models: async () => { modelReads += 1; return catalog; },
      snapshot: async (id: string) => ({ ...snapshot(id), conversation: summary }),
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

describe("login guidance on its own", () => {
  const ready = (login: ChatLoginState): AgentChatStatus => ({
    agent: OPENCODE_AGENT,
    availability: { state: "ready", version: "test", login },
  } as AgentChatStatus);

  test("only a ready agent states a login", () => {
    expect(loginStateOf(undefined)).toBeUndefined();
    expect(loginStateOf({ agent: OPENCODE_AGENT, availability: { state: "unavailable" } } as unknown as AgentChatStatus)).toBeUndefined();
    expect(loginStateOf(ready("missing"))).toBe("missing");
  });

  test("the notice follows the selected agent", () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    let selected: AgentChatStatus | undefined = ready("missing");
    const guidance = createLoginGuidance({ readStatuses: async () => [], install() {}, selectedStatus: () => selected });
    const notice = document.querySelector<HTMLElement>("#chat-login-notice")!;
    guidance.render();
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toContain("OpenCode is not logged in.");
    // A usable login also stops the poll the missing one started.
    selected = ready("ok");
    guidance.render();
    expect(notice.hidden).toBe(true);
    expect(notice.childNodes).toHaveLength(0);
  });

  test("re-reads asked for while one runs collapse into one more", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    const reads: Array<(statuses: AgentChatStatus[]) => void> = [];
    const installed: AgentChatStatus[][] = [];
    const guidance = createLoginGuidance({
      readStatuses: () => new Promise(resolve => { reads.push(resolve); }),
      install: statuses => { installed.push(statuses); },
      selectedStatus: () => undefined,
    });
    guidance.reread();
    guidance.reread();
    guidance.reread();
    expect(reads).toHaveLength(1);
    reads[0]!([ready("ok")]);
    await waitUntil(() => reads.length === 2);
    reads[1]!([]);
    await waitUntil(() => installed.length === 2);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(reads).toHaveLength(2);
    expect(installed[0]).toEqual([ready("ok")]);
  });
});
});
