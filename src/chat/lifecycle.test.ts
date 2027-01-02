import { afterAll, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import type { LiveEnvelope } from "../shared/live-protocol";
import type { LiveChannel } from "../shell/live-channel";
import { ChatConnectionInterruptedError, ChatTransportError, type ChatApiClient } from "./client";
import type { ConversationSnapshot } from "./types";

// A login this file's fake agents declare; the Hub does not manage it.
const TEST_LOGIN = { command: "test-agent login", hubManaged: false };

const html = await Bun.file(`${import.meta.dir}/../index.html`).text();
const savedGlobals = new Map<string, unknown>();
const CHILD_PROCESS_FLAG = "UATU_CHAT_LIFECYCLE_TEST_CHILD";

if (process.env[CHILD_PROCESS_FLAG] !== "1") {
  describe("chat lifecycle recovery", () => {
    test("runs the browser integration in an isolated process", async () => {
      const child = Bun.spawn({
        cmd: [process.execPath, "test", import.meta.path],
        env: { ...process.env, [CHILD_PROCESS_FLAG]: "1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
      // The child starts a fresh bun and runs this whole file; with other test
      // files sharing the cores (`bun test --parallel`) that can pass the
      // default five seconds, and a timeout here reports as the wrong failure.
    }, 60_000);
  });
} else {
describe("chat lifecycle recovery", () => {
  test("cold restore loads the saved conversation when bounded empty inventory arrives late", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    const storage = new Map<string, string>();
    Object.defineProperty(window, "localStorage", { configurable: true, value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    } });
    const { presentationLocalStorage } = await import("../shell/presentation-storage");
    const selectedId = "opencode:previous";
    presentationLocalStorage()!.setItem("uatu:chat-presentation", JSON.stringify({
      selectedId, lastAgentId: "opencode", drafts: { [selectedId]: "restored draft" },
    }));
    const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
    let selected = "";
    Object.defineProperty(select, "value", { configurable: true, get: () => selected, set: value => { selected = String(value); } });
    const agent = { id: "opencode", name: "OpenCode", login: TEST_LOGIN, capabilities: ["models", "modes", "commands"] };
    const previous = { ...conversation(selectedId), agent };
    const other = { ...conversation("opencode:newest"), agent };
    const inventory = [other, previous]; // Restore the stored id, not the first entry.
    const catalog = Promise.withResolvers<void>();
    const firstInventory = Promise.withResolvers<typeof inventory>();
    const streamInventory = Promise.withResolvers<typeof inventory>();
    const snapshotCalls: string[] = [];
    const streams: string[] = [];
    let inventoryReads = 0;
    let catalogReads = 0;
    let statusReads = 0;
    let inventoryHandlers: Parameters<ChatApiClient["inventoryStream"]>[0] | undefined;
    const api = {
      status: async () => [{ agent, availability: ++statusReads === 1
        ? { state: "idle" } : { state: "ready", version: "test", agent } }],
      conversations: () => ++inventoryReads === 1 ? firstInventory.promise : streamInventory.promise,
      models: async () => { catalogReads++; await catalog.promise; return []; },
      modes: async () => { await catalog.promise; return []; },
      commands: async () => { await catalog.promise; return []; },
      snapshot: async (id: string) => {
        snapshotCalls.push(id);
        return {
          ...snapshot(id), conversation: inventory.find(item => item.id === id)!,
          items: [{ id: `message:${id}`, type: "user_message", createdAt: 1, text: `synthetic history for ${id}` }],
        };
      },
      stream: (id: string) => { streams.push(id); return { close() {} }; },
      inventoryStream: (handlers: typeof inventoryHandlers) => { inventoryHandlers = handlers; return { close() {} }; },
      attachmentUrl: (id: string) => `/api/chat/attachments/${id}`,
    } as unknown as ChatApiClient;
    const { initChat } = await import(`./ui.ts?cold-restore-late-inventory=${Date.now()}`);
    initChat(api);
    await waitUntil(() => catalogReads === 1 && inventoryReads === 1);
    // MultiAgentChatService.listConversations bounds a cold agent's
    // contribution and returns [] successfully, then ticks inventory when
    // the late nonempty contribution arrives (agents.ts). No read fails.
    firstInventory.resolve([]);
    await waitUntil(() => !!inventoryHandlers && statusReads === 2);
    expect(select.value).toBe("");
    expect(snapshotCalls).toEqual([]);
    // Catalogs were launched concurrently by bootstrap. Their settlement, only
    // promises, is over by the next task. It brings back no message field:
    // there is no conversation to write in before the late inventory lands.
    const composer = document.querySelector<HTMLFormElement>("#chat-composer")!;
    catalog.resolve();
    await Bun.sleep(0);
    expect(composer.hidden).toBe(true);
    inventoryHandlers!.invalidation({ type: "conversation.inventory" });
    await waitUntil(() => inventoryReads === 2);
    streamInventory.resolve(inventory);
    await waitUntil(() => select.value === selectedId);
    await Bun.sleep(20); // Drain scheduled timeline frames after reconciliation.
    await waitUntil(() => document.querySelector("#chat-timeline")!.getAttribute("aria-busy") !== "true");
    const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
    const restoredDraft = input.value;
    // Nonempty input rules out the ordinary empty-draft Send guard.
    input.value = "a message typed after loading finishes";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const startup = {
      selectedId: select.value,
      history: document.querySelector("#chat-items")!.textContent,
      formHidden: document.querySelector<HTMLFormElement>("#chat-composer")!.hidden,
      sendDisabled: document.querySelector<HTMLButtonElement>("#chat-send")!.disabled,
      snapshotCalls: [...snapshotCalls],
      streams: [...streams],
    };
    expect(document.querySelector<HTMLElement>(".chat-read-error")!.hidden).toBe(true);
    // Exercise the reported workaround before asserting the captured
    // startup state, so a red test still verifies switching repairs it.
    for (const id of [other.id, selectedId]) {
      select.value = id;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await waitUntil(() => (document.querySelector("#chat-items")!.textContent ?? "").includes(`synthetic history for ${id}`));
    }
    expect(snapshotCalls.slice(-2)).toEqual([other.id, selectedId]);
    expect(input.value).toBe("a message typed after loading finishes");
    expect(document.querySelector<HTMLFormElement>("#chat-composer")!.hidden).toBe(false);
    expect(document.querySelector<HTMLButtonElement>("#chat-send")!.disabled).toBe(false);
    await Bun.sleep(10); // Let read-lane animation frames settle before teardown.
    expect(restoredDraft).toBe("restored draft");
    expect(startup).toEqual({
      selectedId,
      history: expect.stringContaining(`synthetic history for ${selectedId}`),
      formHidden: false,
      sendDisabled: false,
      snapshotCalls: [selectedId],
      streams: [selectedId],
    });
  });

  test("deferred startup restores only the saved id once across empty, unrelated, and duplicate inventories", async () => {
    const f = await startupFixture();
    await f.boot([]);
    for (const ids of [[], [f.other], [], [f.other]]) await f.inventory(ids);
    expect(f.reads).toEqual([]);
    expect(f.select.value).toBe("");
    // A persistence flush while discovery is incomplete must keep the draft.
    f.window.dispatchEvent(new Event("pagehide"));
    await f.inventory([f.other, f.saved]);
    expect(f.reads).toEqual([f.saved]);
    expect(f.input.value).toBe("saved draft");
    expect(f.timeline.getAttribute("aria-busy")).toBe("true");
    await f.inventory([f.other, f.saved]);
    await f.inventory([f.saved, f.other]);
    expect(f.reads).toEqual([f.saved]);
    expect(f.streams).toEqual([]);
    await f.finishRead(f.saved);
    await f.inventory([f.other, f.saved]);
    expect(f.reads).toEqual([f.saved]);
    expect(f.streams.map(s => s.id)).toEqual([f.saved]);
    expect(f.send.disabled).toBe(false);
    expect(f.creations).toEqual([]);
    expect(f.prompts).toEqual([]);
  });

  test("manual selection cancels pending startup and keeps its own draft", async () => {
    const f = await startupFixture();
    await f.boot([]);
    await f.inventory([f.other]);
    f.choose(f.other);
    await f.finishRead(f.other);
    await f.inventory([f.other]);
    await f.inventory([f.saved, f.other]);
    expect(f.reads).toEqual([f.other]);
    expect(f.select.value).toBe(f.other);
    expect(f.input.value).toBe("other draft");
    expect(f.streams.map(s => s.id)).toEqual([f.other]);
  });

  for (const beforeBootstrap of [false, true]) {
    for (const fail of [false, true]) {
      test(`confirmed creation ${fail ? "failure" : "success"} owns selection ${beforeBootstrap ? "before bootstrap resolves" : "during deferred discovery"}`, async () => {
        const f = await startupFixture();
        if (!beforeBootstrap) await f.boot([]);
        f.newButton.dispatchEvent(new Event("click"));
        await waitUntil(() => f.creations.length === 1);
        if (beforeBootstrap) await f.boot([]);
        // Absence after cancellation must not manufacture deletion recovery.
        await f.inventory([]);
        await f.inventory([f.other]);
        await f.inventory([f.saved, f.other]);
        expect(f.reads).toEqual([]);
        expect(f.streams).toEqual([]);
        if (fail) {
          f.creation.reject(new Error("synthetic creation failure"));
          await waitUntil(() => f.state.textContent!.includes("synthetic creation failure"));
          await f.inventory([]);
          await f.inventory([f.saved, f.other]);
          expect(f.state.textContent).toContain("synthetic creation failure");
          expect(f.reads).toEqual([]);
          expect(f.select.value).toBe("");
        } else {
          await f.inventory([f.saved, f.other, f.created]);
          f.creation.resolve(f.history(f.created));
          await f.finishRead(f.created);
          await f.inventory([f.saved, f.other, f.created]);
          expect(f.select.value).toBe(f.created);
          expect(f.reads).toEqual([f.created]);
          expect(f.streams.map(s => s.id)).toEqual([f.created]);
        }
        expect(f.creations).toEqual(["opencode"]);
        expect(f.prompts).toEqual([]);
      });
    }
  }

  test("dismissing agent choice preserves deferred startup", async () => {
    const f = await startupFixture({ multipleAgents: true });
    await f.boot([]);
    f.newButton.dispatchEvent(new Event("click"));
    expect(f.document.querySelector("#chat-agent-menu")).not.toBeNull();
    f.document.dispatchEvent(Object.assign(new Event("keydown", { bubbles: true }), { key: "Escape" }));
    await f.inventory([f.other, f.saved]);
    await f.finishRead(f.saved);
    expect(f.document.querySelector("#chat-agent-menu")).toBeNull();
    expect(f.creations).toEqual([]);
    expect(f.reads).toEqual([f.saved]);
  });

  for (const failed of [false, true]) {
    test(`creation after ${failed ? "failed" : "pending"} deferred opening keeps ordinary deletion recovery`, async () => {
      const f = await startupFixture();
      await f.boot([]);
      await f.inventory([f.saved]);
      if (failed) {
        f.pendingReads[0]!.result.reject(new Error("synthetic startup failure"));
        await waitUntil(() => !f.readError.hidden);
        await f.settle();
      }
      f.newButton.dispatchEvent(new Event("click"));
      await waitUntil(() => f.creations.length === 1);
      await f.inventory([f.saved, f.created]);
      f.creation.resolve(f.history(f.created));
      await waitUntil(() => f.reads.length === 2);
      f.pendingReads[1]!.result.reject(new Error("synthetic created history failure"));
      await waitUntil(() => f.readError.textContent!.includes("synthetic created history failure"));
      await f.settle();
      await f.inventory([f.saved]);
      expect(f.select.value).toBe("");
      await f.inventory([f.saved, f.created]);
      expect(f.reads).toEqual([f.saved, f.created, f.created]);
      if (!failed) {
        expect(f.pendingReads[0]!.signal?.aborted).toBe(true);
        f.pendingReads[0]!.result.resolve(f.history(f.saved));
        await f.settle();
        expect(f.streams).toEqual([]);
        expect(f.select.value).toBe(f.created);
      }
      await f.finishRead(f.created, 2);
      expect(f.streams.map(s => s.id)).toEqual([f.created]);
      expect(f.items.textContent).toContain(`history for ${f.created}`);
      expect(f.items.textContent).not.toContain(`history for ${f.saved}`);
    });
  }

  test("confirming an agent choice cancels restoration before creation responds", async () => {
    const f = await startupFixture({ multipleAgents: true });
    await f.boot([]);
    f.newButton.dispatchEvent(new Event("click"));
    f.document.querySelector<HTMLButtonElement>('#chat-agent-menu [data-agent-id="claude"]')!.dispatchEvent(new Event("click"));
    await waitUntil(() => f.creations.length === 1);
    await f.inventory([]);
    await f.inventory([f.saved, f.other]);
    expect(f.reads).toEqual([]);
    expect(f.creations).toEqual(["claude"]);
    f.creation.reject(new Error("synthetic creation failure"));
    await waitUntil(() => f.state.textContent!.includes("synthetic creation failure"));
    await f.inventory([f.saved, f.other]);
    expect(f.reads).toEqual([]);
    expect(f.streams).toEqual([]);
  });

  test("failed deferred read requires explicit retry despite repeated inventory", async () => {
    const f = await startupFixture();
    await f.boot([]);
    await f.inventory([f.other, f.saved]);
    f.pendingReads[0]!.result.reject(new Error("synthetic history failure"));
    await waitUntil(() => !f.readError.hidden);
    await f.settle();
    for (const ids of [[f.saved, f.other], [f.other], [f.saved, f.other]]) await f.inventory(ids);
    expect(f.readError.textContent).toContain("synthetic history failure");
    expect(f.readError.querySelector("button")!.textContent).toBe("Retry read");
    expect(f.reads).toEqual([f.saved]);
    expect(f.streams).toEqual([]);
    f.readError.querySelector("button")!.dispatchEvent(new Event("click"));
    await f.finishRead(f.saved, 1);
    expect(f.reads).toEqual([f.saved, f.saved]);
    expect(f.readError.hidden).toBe(true);
    expect(f.streams.map(s => s.id)).toEqual([f.saved]);
    expect(f.send.disabled).toBe(false);
    expect(f.creations).toEqual([]);
    expect(f.prompts).toEqual([]);
  });

  test("pending deferred read survives inventory omission and reappearance without reopening", async () => {
    const f = await startupFixture();
    await f.boot([]);
    await f.inventory([f.saved, f.other]);
    await f.inventory([f.other]);
    const selectedWhileAbsent = f.select.value;
    await f.inventory([f.saved, f.other]);
    expect(f.reads).toEqual([f.saved]);
    expect(selectedWhileAbsent).toBe(f.saved);
    expect(f.input.value).toBe("saved draft");
    await f.finishRead(f.saved);
    expect(f.streams.map(s => s.id)).toEqual([f.saved]);
    expect(f.send.disabled).toBe(false);
  });

  for (const failed of [false, true]) {
    test(`${failed ? "failed" : "pending"} deferred opening keeps unrelated chooser inventory current while absent`, async () => {
      const f = await startupFixture();
      await f.boot([]);
      await f.inventory([f.saved, f.created]);
      if (failed) {
        f.pendingReads[0]!.result.reject(new Error("synthetic history failure"));
        await waitUntil(() => !f.readError.hidden);
        await f.settle();
      }
      await f.inventory([f.other]);
      expect(Array.from(f.select.options).map(option => option.value).sort()).toEqual([f.other, f.saved].sort());
      expect(f.select.value).toBe(f.saved);
      expect(f.input.value).toBe("saved draft");
      f.choose(f.other);
      await f.finishRead(f.other, 1);
      if (!failed) {
        f.pendingReads[0]!.result.resolve(f.history(f.saved));
        await f.settle();
      }
      expect(f.select.value).toBe(f.other);
      expect(f.streams.map(s => s.id)).toEqual([f.other]);
    });

    test(`${failed ? "failed" : "pending"} deferred opening retains its persisted draft across an absent inventory flush`, async () => {
      const f = await startupFixture();
      await f.boot([]);
      await f.inventory([f.saved]);
      if (failed) {
        f.pendingReads[0]!.result.reject(new Error("synthetic history failure"));
        await waitUntil(() => !f.readError.hidden);
        await f.settle();
      }
      await f.inventory([f.other]);
      f.window.dispatchEvent(new Event("pagehide"));
      const { presentationLocalStorage } = await import("../shell/presentation-storage");
      expect(JSON.parse(presentationLocalStorage()!.getItem("uatu:chat-presentation")!).drafts[f.saved]).toBe("saved draft");
      await f.inventory([f.saved, f.other]);
      if (failed) f.readError.querySelector("button")!.dispatchEvent(new Event("click"));
      await f.finishRead(f.saved, failed ? 1 : 0);
      expect(f.input.value).toBe("saved draft");
      expect(f.streams.map(s => s.id)).toEqual([f.saved]);
    });
  }

  test("obsolete deferred history cannot replace a newer manual selection", async () => {
    const f = await startupFixture();
    await f.boot([]);
    await f.inventory([f.saved, f.other]);
    f.choose(f.other);
    await f.finishRead(f.other, 1);
    expect(f.pendingReads[0]!.signal?.aborted).toBe(true);
    f.pendingReads[0]!.result.resolve(f.history(f.saved));
    await f.settle();
    await f.inventory([f.saved, f.other]);
    expect(f.select.value).toBe(f.other);
    expect(f.items.textContent).toContain(`history for ${f.other}`);
    expect(f.items.textContent).not.toContain(`history for ${f.saved}`);
    expect(f.input.value).toBe("other draft");
    expect(f.reads).toEqual([f.saved, f.other]);
    expect(f.streams.map(s => s.id)).toEqual([f.other]);
  });

  for (const retry of [false, true]) {
    test(`deferred ${retry ? "retry" : "original"} success while absent establishes ordinary deletion recovery`, async () => {
      const f = await startupFixture();
      await f.boot([]);
      await f.inventory([f.saved, f.other]);
      if (retry) {
        f.pendingReads[0]!.result.reject(new Error("synthetic history failure"));
        await waitUntil(() => !f.readError.hidden);
        await f.settle();
        f.readError.querySelector("button")!.dispatchEvent(new Event("click"));
      }
      await f.inventory([f.other]);
      expect(f.select.value).toBe(f.saved);
      await f.finishRead(f.saved, retry ? 1 : 0);
      expect(f.streams.map(s => s.id)).toEqual([f.saved]);
      await f.inventory([f.saved, f.other]);
      expect(f.reads).toHaveLength(retry ? 2 : 1);
      await f.inventory([f.other]);
      expect(f.streams[0]!.closed).toBe(true);
      expect(f.select.value).toBe("");
      await f.inventory([f.saved, f.other]);
      await f.finishRead(f.saved, retry ? 2 : 1);
      expect(f.streams.filter(s => !s.closed).map(s => s.id)).toEqual([f.saved]);
      expect(f.input.value).toBe("saved draft");
    });
  }

  test("obsolete startup success cannot change a newer manual opening's deletion semantics", async () => {
    const f = await startupFixture();
    await f.boot([]);
    await f.inventory([f.saved, f.other]);
    f.choose(f.other);
    f.pendingReads[0]!.result.resolve(f.history(f.saved));
    await f.settle();
    await f.inventory([f.saved]);
    expect(f.select.value).toBe("");
    await f.inventory([f.saved, f.other]);
    expect(f.reads).toEqual([f.saved, f.other, f.other]);
    await f.finishRead(f.other, 2);
    f.pendingReads[1]!.result.resolve(f.history(f.other));
    await f.settle();
    expect(f.streams.map(s => s.id)).toEqual([f.other]);
    expect(f.input.value).toBe("other draft");
  });

  test("empty bootstrap without a saved id never auto-selects later arrivals", async () => {
    const f = await startupFixture({ savedId: null });
    await f.boot([]);
    await f.inventory([f.other, f.saved]);
    await f.inventory([f.saved]);
    expect(f.select.value).toBe("");
    expect(f.reads).toEqual([]);
    expect(f.streams).toEqual([]);
  });

  for (const savedId of ["opencode:saved", "opencode:missing", null]) {
    test(`nonempty bootstrap preserves saved/fallback selection (${savedId}) with delayed catalogs`, async () => {
      const f = await startupFixture({ savedId, delayedCatalogs: true });
      await f.boot([f.other, f.saved]);
      const expected = savedId === f.saved ? f.saved : f.other;
      await f.finishRead(expected);
      expect(f.select.value).toBe(expected);
      f.catalog.resolve();
      await f.inventory([f.saved, f.other]);
      expect(f.reads).toEqual([expected]);
      expect(f.streams.map(s => s.id)).toEqual([expected]);
    });
  }

  test("an actually opened conversation still recovers after disappearance and reappearance", async () => {
    const f = await startupFixture();
    await f.boot([]);
    await f.inventory([f.saved, f.other]);
    await f.finishRead(f.saved);
    await f.inventory([f.other]);
    expect(f.streams[0]!.closed).toBe(true);
    expect(f.select.value).toBe("");
    await f.inventory([f.saved, f.other]);
    await f.finishRead(f.saved, 1);
    expect(f.reads).toEqual([f.saved, f.saved]);
    expect(f.streams.filter(s => !s.closed).map(s => s.id)).toEqual([f.saved]);
    expect(f.input.value).toBe("saved draft");
  });

  test("a resumed page reconciles inventory over the one channel without replacing its subscriptions or losing the draft", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    // The page under test is on screen: a hide is a release now, and a
    // document that reports itself hidden would gate every recovery.
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });

    const conversationSelect = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
    let selectedConversation = "";
    Object.defineProperty(conversationSelect, "value", {
      configurable: true,
      get: () => selectedConversation,
      set: value => { selectedConversation = String(value); },
    });

    const conversationCalls: number[] = [];
    const snapshotCalls: string[] = [];
    const streams: { conversationId: string; cursor: string; closed: boolean }[] = [];
    const inventoryStreams: { closed: boolean }[] = [];
    const connects: { resumed?: boolean }[] = [];
    const connectsAtInventoryFetch: number[] = [];

    const api = {
      status: async () => ([{
        agent: { id: "test", name: "Test", login: TEST_LOGIN },
        availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: [] } },
      }]),
      conversations: async () => {
        conversationCalls.push(Date.now());
        // What the recovery had already done when it issued this fetch.
        connectsAtInventoryFetch.push(connects.length);
        return [conversation("one")];
      },
      commands: async () => [],
      snapshot: async (id: string) => { snapshotCalls.push(id); return snapshot(id); },
      stream: (conversationId: string, cursor: string) => {
        const entry = { conversationId, cursor, closed: false };
        streams.push(entry);
        return { close() { entry.closed = true; } };
      },
      inventoryStream: () => {
        const entry = { closed: false };
        inventoryStreams.push(entry);
        return { close() { entry.closed = true; } };
      },
      attachmentUrl: (id: string) => `/api/chat/attachments/${id}`,
    } as unknown as ChatApiClient;

    // The page's one channel, as the shell holds it. Chat never opens or
    // closes it; a wake-up reconnects it and runs chat's reconciliation.
    const { installLiveChannelForTests, watchPageLifecycle, disposeLiveChannel } = await import("../shell/live");
    installLiveChannelForTests({
      connect(options?: { resumed?: boolean }) { connects.push(options ?? {}); },
      // A frozen page is released too; the fake need only accept it.
      suspend() {},
      dispose() {},
    } as unknown as LiveChannel);
    watchPageLifecycle();

    const { initChat } = await import(`./ui.ts?lifecycle-ui-test=${Date.now()}`);
    initChat(api);

    const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
    const form = document.querySelector<HTMLFormElement>("#chat-composer")!;
    await waitUntil(
      () => conversationSelect.value === "one" && !form.hidden && streams.length === 1,
      () => document.querySelector("#chat-state")?.textContent ?? "no chat state",
    );

    input.value = "a draft the user is still writing";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const renderedBefore = document.querySelector("#chat-items")?.innerHTML ?? "";
    const inventoryCallsBefore = conversationCalls.length;
    const snapshotCallsBefore = snapshotCalls.length;

    // The page freezes for the back/forward cache and comes back — the burst
    // a phone produces on resume. The teardown must not fire: this surface
    // is the one being restored.
    window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("online"));

    await waitUntil(() => conversationCalls.length > inventoryCallsBefore);

    // One reconnect of the one channel for the whole burst, and it was
    // superseded BEFORE the reconciliation fetch went out: the replacement
    // never depends on the fetch succeeding, and the stream being replaced
    // cannot deliver anything more.
    expect(connects).toEqual([{ resumed: true }]);
    expect(connectsAtInventoryFetch.at(-1)).toBe(1);

    // Inventory reconciled from the server; the subscriptions were NOT
    // replaced — the channel resumes the inventory and conversation topics
    // from the cursors it holds, so there is nothing for chat to reopen.
    expect(inventoryStreams).toHaveLength(1);
    expect(inventoryStreams[0]!.closed).toBe(false);
    expect(streams).toHaveLength(1);
    expect(streams[0]!.closed).toBe(false);
    expect(streams[0]!.cursor).toBe("cursor-one");

    // Presentation state is untouched by transport recovery: the draft stands,
    // the timeline was neither refetched nor re-rendered. (Re-rendering is what
    // would move the reader's scroll position; this harness has no layout, so
    // the scroll itself is asserted in the browser suite.)
    expect(input.value).toBe("a draft the user is still writing");
    expect(snapshotCalls.length).toBe(snapshotCallsBefore);
    expect(document.querySelector("#chat-items")?.innerHTML ?? "").toBe(renderedBefore);

    // A genuinely later signal recovers the same way, once the first has
    // settled (an overlapping signal is dropped by design — see
    // createLifecycleRecovery).
    await Bun.sleep(20);
    window.dispatchEvent(new Event("online"));
    await waitUntil(() => connects.length === 2);
    expect(streams).toHaveLength(1);

    window.dispatchEvent(new Event("pagehide"));
    disposeLiveChannel();
    installLiveChannelForTests(null);
  });

  test("a page with chat, a conversation, and a resync holds exactly one live source, and a wake-up replaces it once", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    // The page under test is on screen: a hide is a release now, and a
    // document that reports itself hidden would gate every recovery.
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });

    const conversationSelect = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
    let selectedConversation = "";
    Object.defineProperty(conversationSelect, "value", {
      configurable: true,
      get: () => selectedConversation,
      set: value => { selectedConversation = String(value); },
    });

    // Every EventSource the page constructs, whoever asks for it.
    const sources: FakeLiveSource[] = [];
    Reflect.set(globalThis, "EventSource", class {
      constructor(url: string) {
        const source = new FakeLiveSource(url);
        sources.push(source);
        return source;
      }
    });
    const posts: { url: string; body: unknown }[] = [];
    let snapshots = 0;
    const fetcher = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.includes("/api/hub/live/")) {
        posts.push({ url, body: JSON.parse(String(init?.body)) });
        return Response.json({ ok: true });
      }
      if (url.endsWith("/api/chat/status")) {
        return Response.json({ agents: [{
          agent: { id: "test", name: "Test", login: TEST_LOGIN },
          availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: [] } },
        }] });
      }
      if (url.endsWith("/api/chat/conversations")) return Response.json({ conversations: [conversation("one")] });
      if (url.includes("/api/chat/conversations/one")) {
        snapshots += 1;
        return Response.json({ ...snapshot("one"), cursor: `cursor-one-${snapshots}` });
      }
      return Response.json({ error: `unexpected ${url}` }, { status: 404 });
    };

    const { installLiveChannelForTests, liveChannel, watchPageLifecycle, disposeLiveChannel } = await import("../shell/live");
    const { createLiveChannel } = await import("../shell/live-channel");
    const { ChatApiClient } = await import("./client");
    installLiveChannelForTests(null);
    const channel = createLiveChannel({
      ws: null,
      activity: false,
      openSource: url => new (globalThis as unknown as { EventSource: new (url: string) => FakeLiveSource }).EventSource(url),
      fetcher,
    });
    installLiveChannelForTests(channel);
    watchPageLifecycle();
    // As boot does: the shell opens the one stream before chat comes up.
    liveChannel().connect();
    expect(sources).toHaveLength(1);

    const { initChat } = await import(`./ui.ts?one-source-ui-test=${Date.now()}`);
    initChat(new ChatApiClient(fetcher, liveChannel));

    const form = document.querySelector<HTMLFormElement>("#chat-composer")!;
    await waitUntil(
      () => conversationSelect.value === "one" && !form.hidden && channel.subscriptions().some(sub => sub.topic === "conversation"),
      () => document.querySelector("#chat-state")?.textContent ?? "no chat state",
    );
    expect(channel.subscriptions()).toEqual([
      { topic: "inventory" },
      { topic: "conversation", key: "one", cursor: "cursor-one-1" },
    ]);

    // The stream says hello: the subscriptions made meanwhile are sent as
    // control changes on the open stream, not as connections.
    sources[0]!.hello("s1");
    await waitUntil(() => posts.length === 1);
    expect(posts[0]!.url).toBe("/api/hub/live/s1/subscriptions");
    expect(sources).toHaveLength(1);

    // An oversized recovery uses the existing reason even without a provider
    // rewrite. UI recovery is a snapshot GET and cursor reattachment, not a
    // provider mutation or another connection.
    sources[0]!.live({ ws: "e2e", topic: "conversation", key: "one", cursor: "cursor-one-1", event: { kind: "resync", data: {
      generation: "generation", sequence: 1, conversationId: "one", type: "resync", reason: "conversation-rewritten",
    } } });
    await waitUntil(() => channel.subscriptions().some(sub => sub.topic === "conversation" && sub.cursor === "cursor-one-2"));
    await waitUntil(() => posts.length >= 2);
    expect(sources).toHaveLength(1);
    expect(sources[0]!.closed).toBe(false);

    // A wake-up burst replaces the one source exactly once, presenting every
    // retained cursor.
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("online"));
    await Bun.sleep(5);
    expect(sources).toHaveLength(2);
    expect(sources[0]!.closed).toBe(true);
    expect(sources[1]!.closed).toBe(false);
    const query = new URL(sources[1]!.url, "http://hub.invalid").searchParams;
    expect(query.get("reconnect")).toBe("1");
    expect(JSON.parse(query.get("subs")!)).toEqual([
      { topic: "inventory" },
      { topic: "conversation", key: "one", cursor: "cursor-one-2" },
    ]);

    window.dispatchEvent(new Event("pagehide"));
    disposeLiveChannel();
    installLiveChannelForTests(null);
  });

  test("a slow conversation resync recovers across an invalidation burst and wake-up on the one live channel", async () => {
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    // The page under test is on screen: a hide is a release now, and a
    // document that reports itself hidden would gate every recovery.
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });

    const conversationSelect = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
    let selectedConversation = "";
    Object.defineProperty(conversationSelect, "value", {
      configurable: true,
      get: () => selectedConversation,
      set: value => { selectedConversation = String(value); },
    });

    // Every EventSource the page constructs, whoever asks for it.
    const sources: FakeLiveSource[] = [];
    Reflect.set(globalThis, "EventSource", class {
      constructor(url: string) {
        const source = new FakeLiveSource(url);
        sources.push(source);
        return source;
      }
    });
    const posts: { url: string; body: unknown }[] = [];
    let snapshots = 0;
    const refreshing = Promise.withResolvers<void>();
    const fetcher = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.includes("/api/hub/live/")) {
        posts.push({ url, body: JSON.parse(String(init?.body)) });
        return Response.json({ ok: true });
      }
      if (url.endsWith("/api/chat/status")) {
        return Response.json({ agents: [{
          agent: { id: "test", name: "Test", login: TEST_LOGIN },
          availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: [] } },
        }] });
      }
      if (url.endsWith("/api/chat/conversations")) return Response.json({ conversations: [conversation("one")] });
      if (url.includes("/api/chat/conversations/one")) {
        snapshots += 1;
        if (snapshots === 2) await refreshing.promise;
        return Response.json({ ...snapshot("one"), cursor: `cursor-one-${snapshots}` });
      }
      return Response.json({ error: `unexpected ${url}` }, { status: 404 });
    };

    const { installLiveChannelForTests, liveChannel, watchPageLifecycle, disposeLiveChannel } = await import("../shell/live");
    const { createLiveChannel } = await import("../shell/live-channel");
    const { ChatApiClient } = await import("./client");
    installLiveChannelForTests(null);
    const channel = createLiveChannel({
      ws: null,
      activity: false,
      openSource: url => new (globalThis as unknown as { EventSource: new (url: string) => FakeLiveSource }).EventSource(url),
      fetcher,
    });
    installLiveChannelForTests(channel);
    watchPageLifecycle();
    // As boot does: the shell opens the one stream before chat comes up.
    liveChannel().connect();
    expect(sources).toHaveLength(1);

    const { initChat } = await import(`./ui.ts?slow-resync-burst-ui-test=${Date.now()}`);
    initChat(new ChatApiClient(fetcher, liveChannel));

    const form = document.querySelector<HTMLFormElement>("#chat-composer")!;
    await waitUntil(
      () => conversationSelect.value === "one" && !form.hidden && channel.subscriptions().some(sub => sub.topic === "conversation"),
      () => document.querySelector("#chat-state")?.textContent ?? "no chat state",
    );
    expect(channel.subscriptions()).toEqual([
      { topic: "inventory" },
      { topic: "conversation", key: "one", cursor: "cursor-one-1" },
    ]);

    // The stream says hello: the subscriptions made meanwhile are sent as
    // control changes on the open stream, not as connections.
    sources[0]!.hello("s1");
    await waitUntil(() => posts.length === 1);
    expect(posts[0]!.url).toBe("/api/hub/live/s1/subscriptions");
    expect(sources).toHaveLength(1);

    // Reproduce the visible interruption while the replacement snapshot is
    // still pending. Inventory invalidations can arrive in a dismissal burst;
    // none may prevent this conversation from attaching again after recovery.
    const status = document.querySelector<HTMLElement>("#chat-state")!;
    sources[0]!.live({ ws: "e2e", topic: "conversation", key: "one", cursor: "cursor-one-1", event: { kind: "unavailable" } });
    expect(status.textContent).toContain("Chat connection interrupted; reconnecting");
    sources[0]!.live({ ws: "e2e", topic: "conversation", key: "one", cursor: "cursor-one-1", event: { kind: "resync" } });
    await waitUntil(() => snapshots === 2);
    await waitUntil(() => document.querySelector(".uatu-loading-label")?.textContent === "Updating conversation...");
    expect(status.textContent).toContain("Chat connection interrupted; reconnecting");
    for (let i = 0; i < 285; i++) {
      sources[0]!.live({ ws: "e2e", topic: "inventory", cursor: "", event: { kind: "data", data: { type: "conversation.inventory" } } });
    }
    expect(channel.subscriptions().some(sub => sub.topic === "conversation")).toBe(false);
    expect(sources).toHaveLength(1);
    expect(sources[0]!.closed).toBe(false);

    // A wake-up burst replaces the one source exactly once, presenting every
    // retained cursor. The pending snapshot does not block that replacement.
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("online"));
    await waitUntil(() => sources.length === 2);
    expect(sources).toHaveLength(2);
    expect(sources[0]!.closed).toBe(true);
    expect(sources[1]!.closed).toBe(false);
    const query = new URL(sources[1]!.url, "http://hub.invalid").searchParams;
    expect(query.get("reconnect")).toBe("1");
    expect(JSON.parse(query.get("subs")!)).toEqual([
      { topic: "inventory" },
    ]);

    sources[1]!.hello("s2");
    refreshing.resolve();
    await waitUntil(() => channel.subscriptions().some(sub => sub.topic === "conversation" && sub.cursor === "cursor-one-2"));
    await waitUntil(() => posts.some(post => post.url === "/api/hub/live/s2/subscriptions"
      && JSON.stringify(post.body).includes("cursor-one-2")));
    sources[1]!.live({ ws: "e2e", topic: "conversation", key: "one", cursor: "cursor-one-2", event: { kind: "ready" } });
    await waitUntil(() => !status.textContent?.includes("interrupted"));
    await waitUntil(() => document.querySelector("#chat-timeline")!.getAttribute("aria-busy") !== "true");
    await waitUntil(() => !document.querySelector(".uatu-loading-label"));
    expect(snapshots).toBe(2);
    expect(sources).toHaveLength(2);

    window.dispatchEvent(new Event("pagehide"));
    disposeLiveChannel();
    installLiveChannelForTests(null);
  });

  test("an unpersisted pagehide keeps Chat subscribed: a return to visible delivers again and the draft survives", async () => {
    // iOS backgrounding a home-screen page: `pagehide` with `persisted:
    // false` — the shape of a discard — and then the same document runs
    // again. Chat must not have torn itself down in between.
    const { document, window } = parseHTML(html);
    installDomGlobals(document, window);
    document.documentElement.setAttribute("data-ui-mode", "desktop");
    document.documentElement.setAttribute("data-chat-panel", "open");
    let visibility = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });

    const conversationSelect = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
    let selectedConversation = "";
    Object.defineProperty(conversationSelect, "value", {
      configurable: true,
      get: () => selectedConversation,
      set: value => { selectedConversation = String(value); },
    });

    const sources: FakeLiveSource[] = [];
    Reflect.set(globalThis, "EventSource", class {
      constructor(url: string) {
        const source = new FakeLiveSource(url);
        sources.push(source);
        return source;
      }
    });
    let inventoryReads = 0;
    const fetcher = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.includes("/api/hub/live/")) return Response.json({ ok: true });
      if (url.endsWith("/api/chat/status")) {
        return Response.json({ agents: [{
          agent: { id: "test", name: "Test", login: TEST_LOGIN },
          availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: [] } },
        }] });
      }
      if (url.endsWith("/api/chat/conversations")) {
        inventoryReads += 1;
        return Response.json({ conversations: [conversation("one")] });
      }
      if (url.includes("/api/chat/conversations/one")) return Response.json(snapshot("one"));
      void init;
      return Response.json({ error: `unexpected ${url}` }, { status: 404 });
    };

    const { installLiveChannelForTests, liveChannel, watchPageLifecycle, disposeLiveChannel } = await import("../shell/live");
    const { createLiveChannel } = await import("../shell/live-channel");
    const { ChatApiClient } = await import("./client");
    installLiveChannelForTests(null);
    const channel = createLiveChannel({
      ws: null,
      activity: false,
      openSource: url => new (globalThis as unknown as { EventSource: new (url: string) => FakeLiveSource }).EventSource(url),
      fetcher,
    });
    installLiveChannelForTests(channel);
    watchPageLifecycle();
    liveChannel().connect();

    const { initChat } = await import(`./ui.ts?pagehide-ui-test=${Date.now()}`);
    initChat(new ChatApiClient(fetcher, liveChannel));

    const form = document.querySelector<HTMLFormElement>("#chat-composer")!;
    const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
    await waitUntil(
      () => conversationSelect.value === "one" && !form.hidden && channel.subscriptions().some(sub => sub.topic === "conversation"),
      () => document.querySelector("#chat-state")?.textContent ?? "no chat state",
    );
    sources[0]!.hello("s1");
    input.value = "a draft written before the phone was pocketed";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const readsBefore = inventoryReads;

    // Backgrounded: hidden, then the "discard"-shaped hide.
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: false }));
    expect(sources).toHaveLength(1);
    expect(sources[0]!.closed).toBe(true);
    // Released, not disposed: every topic is still held with its cursor.
    expect(channel.subscriptions()).toEqual([
      { topic: "inventory" },
      { topic: "conversation", key: "one", cursor: "cursor-one" },
    ]);

    // Reopened from the home screen. No `pageshow` — iOS does not reliably
    // fire one here — only the visibility change.
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await waitUntil(() => sources.length === 2);
    const query = new URL(sources[1]!.url, "http://hub.invalid").searchParams;
    expect(query.get("reconnect")).toBe("1");
    expect(JSON.parse(query.get("subs")!)).toEqual([
      { topic: "inventory" },
      { topic: "conversation", key: "one", cursor: "cursor-one" },
    ]);
    await waitUntil(() => inventoryReads > readsBefore);

    // Both streams deliver on the replacement: a conversation event lands in
    // the timeline, an inventory tick triggers a re-read.
    sources[1]!.hello("s2");
    sources[1]!.live({
      ws: "e2e", topic: "conversation", key: "one", cursor: "cursor-one-2",
      event: { kind: "data", data: {
        generation: "g", sequence: 1, conversationId: "one", type: "item.upsert",
        item: { id: "message:after", type: "user_message", createdAt: 2, text: "delivered after the return" },
      } },
    });
    await waitUntil(() => (document.querySelector("#chat-items")?.textContent ?? "").includes("delivered after the return"));
    const readsAfterReturn = inventoryReads;
    sources[1]!.live({ ws: "e2e", topic: "inventory", cursor: "inv-1", event: { kind: "data", data: { type: "conversation.inventory" } } });
    await waitUntil(() => inventoryReads > readsAfterReturn);

    expect(input.value).toBe("a draft written before the phone was pocketed");

    disposeLiveChannel();
    installLiveChannelForTests(null);
  });

  test("an interrupted Chat offers Reconnect, which recovers in place and keeps the draft and timeline", async () => {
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

    type Handlers = { error: (error: ChatTransportError) => void; recovered?: () => void };
    const streamHandlers: Handlers[] = [];
    let snapshots = 0;
    const api = {
      status: async () => ([{
        agent: { id: "test", name: "Test", login: TEST_LOGIN },
        availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: [] } },
      }]),
      conversations: async () => [conversation("one")],
      commands: async () => [],
      snapshot: async (id: string) => {
        snapshots += 1;
        return { ...snapshot(id), items: [{ id: "message:kept", type: "user_message", createdAt: 1, text: "already on screen" }] };
      },
      stream: (_conversationId: string, _cursor: string, handlers: Handlers) => {
        streamHandlers.push(handlers);
        return { close() {} };
      },
      inventoryStream: () => ({ close() {} }),
      attachmentUrl: (id: string) => `/api/chat/attachments/${id}`,
    } as unknown as ChatApiClient;

    // The shell's channel, with its confirmation under the test's control.
    type Status = "connecting" | "reconnecting" | "live";
    const statusListeners = new Set<(status: Status) => void>();
    const connects: { resumed?: boolean }[] = [];
    let reloads = 0;
    const { installLiveChannelForTests, installManualRecoveryForTests, disposeLiveChannel } = await import("../shell/live");
    installLiveChannelForTests({
      connect(options?: { resumed?: boolean }) { connects.push(options ?? {}); },
      onStatus(listener: (status: Status) => void) { statusListeners.add(listener); return () => { statusListeners.delete(listener); }; },
      suspend() {},
      dispose() {},
    } as unknown as LiveChannel);
    installManualRecoveryForTests({ reload: () => { reloads += 1; } });

    const { initChat } = await import(`./ui.ts?reconnect-ui-test=${Date.now()}`);
    initChat(api);

    const form = document.querySelector<HTMLFormElement>("#chat-composer")!;
    const status = document.querySelector<HTMLElement>("#chat-state")!;
    const input = document.querySelector<HTMLTextAreaElement>("#chat-input")!;
    const reconnect = () => status.querySelector<HTMLButtonElement>("button.chat-reconnect-button");
    await waitUntil(() => conversationSelect.value === "one" && !form.hidden && streamHandlers.length === 1);
    await waitUntil(() => (document.querySelector("#chat-items")?.textContent ?? "").includes("already on screen"));
    expect(reconnect()).toBeNull();

    input.value = "a draft the user is still writing";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const renderedBefore = document.querySelector("#chat-items")!.innerHTML;
    const snapshotsBefore = snapshots;

    const handlers = streamHandlers[0]!;
    handlers.error(new ChatConnectionInterruptedError("Chat connection interrupted; reconnecting"));
    expect(status.textContent).toContain("Chat connection interrupted; reconnecting");
    expect(reconnect()?.textContent).toBe("Reconnect");
    expect(reconnect()?.disabled).toBe(false);

    // An unrelated error displacing the message takes the action with it;
    // the interruption restated brings it back.
    handlers.error(new ChatTransportError("The provider rejected the request"));
    expect(reconnect()).toBeNull();
    handlers.error(new ChatConnectionInterruptedError("Chat connection interrupted; reconnecting"));
    expect(reconnect()).not.toBeNull();

    reconnect()!.dispatchEvent(new Event("click"));
    // The same recovery a wake-up performs, and the action says it is under way.
    expect(connects).toEqual([{ resumed: true }]);
    expect(reconnect()?.disabled).toBe(true);
    expect(reconnect()?.getAttribute("aria-busy")).toBe("true");
    expect(reconnect()?.textContent).toBe("Reconnecting…");
    // A second press while under way starts nothing.
    reconnect()!.dispatchEvent(new Event("click"));
    expect(connects).toHaveLength(1);

    for (const listener of [...statusListeners]) listener("live");
    await waitUntil(() => reconnect()?.disabled === false);
    expect(reloads).toBe(0);
    expect(reconnect()?.getAttribute("aria-busy")).toBeNull();
    // Recovered in place: the stream's own `ready` clears the report and
    // the action with it; the draft and the timeline are as they were.
    handlers.recovered?.();
    expect(status.textContent).not.toContain("interrupted");
    expect(reconnect()).toBeNull();
    expect(input.value).toBe("a draft the user is still writing");
    expect(snapshots).toBe(snapshotsBefore);
    expect(document.querySelector("#chat-items")!.innerHTML).toBe(renderedBefore);

    disposeLiveChannel();
    installLiveChannelForTests(null);
    installManualRecoveryForTests(null);
  });

  test("a successful stream open clears only the reconnect message, leaving unrelated errors standing", async () => {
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

    type Handlers = { error: (error: ChatTransportError) => void; recovered?: () => void };
    const streamHandlers: Handlers[] = [];
    const inventoryHandlers: Handlers[] = [];

    const api = {
      status: async () => ([{
        agent: { id: "test", name: "Test", login: TEST_LOGIN },
        availability: { state: "ready", version: "test", agent: { id: "test", name: "Test", capabilities: [] } },
      }]),
      conversations: async () => [conversation("one")],
      commands: async () => [],
      snapshot: async (id: string) => snapshot(id),
      stream: (_conversationId: string, _cursor: string, handlers: Handlers) => {
        streamHandlers.push(handlers);
        return { close() {} };
      },
      inventoryStream: (handlers: Handlers) => {
        inventoryHandlers.push(handlers);
        return { close() {} };
      },
      attachmentUrl: (id: string) => `/api/chat/attachments/${id}`,
    } as unknown as ChatApiClient;

    const { initChat } = await import(`./ui.ts?interruption-ui-test=${Date.now()}`);
    initChat(api);

    const form = document.querySelector<HTMLFormElement>("#chat-composer")!;
    const status = document.querySelector<HTMLElement>("#chat-state")!;
    await waitUntil(() => conversationSelect.value === "one" && !form.hidden && streamHandlers.length === 1);

    const handlers = streamHandlers[0]!;

    handlers.error(new ChatConnectionInterruptedError("Chat connection interrupted; reconnecting"));
    expect(status.textContent).toContain("Chat connection interrupted; reconnecting");

    // The replacement opens while the conversation stays idle — no Chat event
    // arrives, and the message must still go.
    handlers.recovered?.();
    expect(status.textContent).not.toContain("Chat connection interrupted; reconnecting");

    // An actionable error is not the reconnect message and survives a later
    // successful open.
    handlers.error(new ChatTransportError("The provider rejected the request"));
    expect(status.textContent).toContain("The provider rejected the request");
    handlers.recovered?.();
    expect(status.textContent).toContain("The provider rejected the request");

    // And an actionable error raised *after* an interruption is not swept away
    // by the reconnect that follows.
    handlers.error(new ChatConnectionInterruptedError("Chat connection interrupted; reconnecting"));
    handlers.error(new ChatTransportError("The active turn failed"));
    handlers.recovered?.();
    expect(status.textContent).toContain("The active turn failed");

    // Both streams down at once: the conversation stream coming back must not
    // retract the inventory stream's warning while it is still down.
    const inventory = inventoryHandlers[0]!;
    inventory.error(new ChatConnectionInterruptedError("Chat inventory connection interrupted; reconnecting"));
    handlers.error(new ChatConnectionInterruptedError("Chat connection interrupted; reconnecting"));
    handlers.recovered?.();
    expect(status.textContent).not.toContain("Chat connection interrupted; reconnecting");
    expect(status.textContent).toContain("Chat inventory connection interrupted; reconnecting");

    // The inventory stream's own recovery is what takes its message down.
    inventory.recovered?.();
    expect(status.textContent).toBe("");

    window.dispatchEvent(new Event("pagehide"));
  });
});

afterAll(() => {
  for (const [key, value] of savedGlobals) Reflect.set(globalThis, key, value);
});
}

// Control each inventory and opening read independently: no real provider,
// startup timeout, model request, or stream replay participates in these races.
async function startupFixture(options: { savedId?: string | null; multipleAgents?: boolean; delayedCatalogs?: boolean } = {}) {
  const { document, window } = parseHTML(html);
  installDomGlobals(document, window);
  document.documentElement.setAttribute("data-ui-mode", "desktop");
  document.documentElement.setAttribute("data-chat-panel", "open");
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  const storage = new Map<string, string>();
  Object.defineProperty(window, "localStorage", { configurable: true, value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  } });
  const saved = "opencode:saved", other = "opencode:other", created = "opencode:created";
  const { presentationLocalStorage } = await import("../shell/presentation-storage");
  presentationLocalStorage()!.setItem("uatu:chat-presentation", JSON.stringify({
    selectedId: options.savedId === undefined ? saved : options.savedId,
    lastAgentId: "opencode", drafts: { [saved]: "saved draft", [other]: "other draft" },
  }));
  const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
  let selected = "";
  Object.defineProperty(select, "value", { configurable: true, get: () => selected, set: value => { selected = String(value); } });
  const agent = { id: "opencode", name: "OpenCode", login: TEST_LOGIN, capabilities: ["models", "modes", "commands"] };
  const summary = (id: string) => ({ ...conversation(id), agent });
  const history = (id: string): ConversationSnapshot => ({
    ...snapshot(id), conversation: summary(id),
    items: [{ id: `message:${id}`, type: "user_message", createdAt: 1, text: `history for ${id}` }],
  });
  const first = Promise.withResolvers<ReturnType<typeof summary>[]>();
  const catalog = Promise.withResolvers<void>();
  if (!options.delayedCatalogs) catalog.resolve();
  const creation = Promise.withResolvers<ConversationSnapshot>();
  let inventoryReads = 0;
  let current: ReturnType<typeof summary>[] = [];
  let handlers: Parameters<ChatApiClient["inventoryStream"]>[0] | undefined;
  const reads: string[] = [], creations: (string | undefined)[] = [], prompts: unknown[] = [];
  const pendingReads: { id: string; signal?: AbortSignal; result: ReturnType<typeof Promise.withResolvers<ConversationSnapshot>> }[] = [];
  const streams: { id: string; closed: boolean }[] = [];
  const api = {
    status: async () => [agent, ...(options.multipleAgents ? [{ ...agent, id: "claude", name: "Claude" }] : [])]
      .map(agent => ({ agent, availability: { state: "ready", version: "test", agent } })),
    conversations: async () => ++inventoryReads === 1 ? first.promise : current,
    models: async () => { await catalog.promise; return []; },
    modes: async () => { await catalog.promise; return []; },
    commands: async () => { await catalog.promise; return []; },
    snapshot: (id: string, _before: unknown, signal?: AbortSignal) => {
      reads.push(id);
      const result = Promise.withResolvers<ConversationSnapshot>();
      pendingReads.push({ id, signal, result });
      return result.promise;
    },
    stream: (id: string) => {
      const entry = { id, closed: false };
      streams.push(entry);
      return { close() { entry.closed = true; } };
    },
    inventoryStream: (value: typeof handlers) => { handlers = value; return { close() {} }; },
    createConversation: (id?: string) => { creations.push(id); return creation.promise; },
    prompt: (...args: unknown[]) => { prompts.push(args); throw new Error("unexpected prompt"); },
    attachmentUrl: (id: string) => `/api/chat/attachments/${id}`,
  } as unknown as ChatApiClient;
  const { initChat } = await import("./ui");
  initChat(api);
  await waitUntil(() => inventoryReads === 1);
  const timeline = document.querySelector<HTMLElement>("#chat-timeline")!;
  const settle = async () => {
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  };
  return {
    document, window, saved, other, created, select, reads, pendingReads, streams, creations, prompts, creation, catalog, history, timeline, settle,
    input: document.querySelector<HTMLTextAreaElement>("#chat-input")!,
    send: document.querySelector<HTMLButtonElement>("#chat-send")!,
    newButton: document.querySelector<HTMLButtonElement>("#chat-new-conversation")!,
    state: document.querySelector<HTMLElement>("#chat-state")!,
    items: document.querySelector<HTMLElement>("#chat-items")!,
    readError: document.querySelector<HTMLElement>("#chat-surface > .chat-read-error")!,
    async boot(ids: string[]) {
      current = ids.map(summary);
      first.resolve(current);
      await waitUntil(() => !!handlers);
      await settle();
    },
    async inventory(ids: string[]) {
      current = ids.map(summary);
      const before = inventoryReads;
      handlers!.invalidation({ type: "conversation.inventory" });
      await waitUntil(() => inventoryReads > before);
      await settle();
    },
    choose(id: string) {
      select.value = id;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    },
    async finishRead(id: string, index = 0) {
      await waitUntil(() => pendingReads.length > index);
      expect(pendingReads[index]!.id).toBe(id);
      pendingReads[index]!.result.resolve(history(id));
      await waitUntil(() => streams.some(s => s.id === id && !s.closed));
      await settle();
    },
  };
}

function conversation(id: string) {
  return { id, title: id, createdAt: 1, updatedAt: 1, status: "idle" as const, agent: { id: "test", name: "Test", login: TEST_LOGIN } };
}

// One brokered stream, driven by hand: hello and envelopes as the hub would
// write them.
class FakeLiveSource {
  private readonly listeners = new Map<string, ((event: Event) => void)[]>();
  closed = false;
  constructor(readonly url: string) {}
  addEventListener(type: string, listener: (event: Event) => void) {
    const bucket = this.listeners.get(type) ?? [];
    bucket.push(listener);
    this.listeners.set(type, bucket);
  }
  close() { this.closed = true; }
  hello(streamId: string) { this.emit("hello", JSON.stringify({ streamId })); }
  live(envelope: LiveEnvelope) { this.emit("live", JSON.stringify(envelope)); }
  private emit(type: string, data: string) {
    for (const listener of this.listeners.get(type) ?? []) listener({ type, data } as unknown as Event);
  }
}

function snapshot(id: string): ConversationSnapshot {
  return { conversation: conversation(id), configuration: {}, generation: "g", cursor: `cursor-${id}`, items: [] };
}

async function waitUntil(predicate: () => boolean, describe = () => "Chat UI state"): Promise<void> {
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    if (predicate()) return;
    await Bun.sleep(1);
  }
  throw new Error(`timed out waiting for ${describe()}`);
}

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
    history: window.history ?? { back() {}, forward() {}, pushState() {}, replaceState() {} },
    navigator: window.navigator ?? {},
    Event: browserGlobal.Event,
    CustomEvent: browserGlobal.CustomEvent,
    Element: browserGlobal.Element,
    HTMLElement: browserGlobal.HTMLElement,
    HTMLButtonElement: browserGlobal.HTMLButtonElement,
    HTMLDialogElement: browserGlobal.HTMLDialogElement,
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
