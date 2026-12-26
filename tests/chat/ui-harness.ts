// The harness behind the chat tests that boot the whole surface (initChat in
// src/chat/ui.ts) or one of its feature modules against the shipped markup:
// the page globals, the fake API and items, and the waits. Those tests install
// page globals and listeners that outlive a test, so each file runs its suite in
// a process of its own.

import { afterAll, describe, expect, test } from "bun:test";

import type { ChatApiClient } from "../../src/chat/client";
import type { ConversationSnapshot, ReversibleHistoryResult } from "../../src/chat/types";

// A login these fake agents declare; the Hub does not manage it.
export const TEST_LOGIN = { command: "test-agent login", hubManaged: false };

export const html = await Bun.file(`${import.meta.dir}/../../src/index.html`).text();
const savedGlobals = new Map<string, unknown>();
export const CHILD_PROCESS_FLAG = "UATU_CHAT_UI_TEST_CHILD";

/** Runs `suite` in a child process, as one test of the calling file. */
export function isolatedChatSuite(path: string, suite: () => void): void {
  if (process.env[CHILD_PROCESS_FLAG] === "1") {
    suite();
    restoreDomGlobalsAfterAll();
    return;
  }
  describe("chat feature in the page", () => {
    test("runs its suite in an isolated process", async () => {
      const child = Bun.spawn({
        cmd: [process.execPath, "test", path],
        env: { ...process.env, [CHILD_PROCESS_FLAG]: "1" },
        stdout: "inherit",
        stderr: "inherit",
      });
      expect(await child.exited).toBe(0);
    }, 60_000);
  });
}

export function restoreDomGlobalsAfterAll(): void {
  afterAll(() => {
    for (const [key, value] of savedGlobals) Reflect.set(globalThis, key, value);
  });
}

export function taskApi(document: Document, options: {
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

export function stubConversationSelect(document: Document): void {
  const select = document.querySelector<HTMLSelectElement>("#chat-conversation-select")!;
  let selected = "";
  Object.defineProperty(select, "value", { configurable: true, get: () => selected, set: value => { selected = String(value); } });
}

export function pendingQuestion(requestId: string, createdAt: number) {
  return {
    id: `question:${requestId}`, type: "question" as const, createdAt, requestId, status: "pending" as const,
    questions: [{
      prompt: "Which branch?", header: "Branch", multiple: false, allowFreeForm: true,
      options: [{ label: "main", description: "" }],
    }],
  };
}

export function questionApi(document: Document, options: { items?: (conversationId: string) => unknown[]; stream?: (handlers: { resync(): void }) => void; capabilities?: string[]; conversations?: string[] } = {}): ChatApiClient {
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
export type ObservedVisibility = {
  isIntersecting: boolean;
  intersectionRatio: number;
  intersectionRect: { height: number };
  rootBounds: { height: number } | null;
};

export type StubObserver = {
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
export function stubIntersectionObservers(): { observers: StubObserver[]; restore(): void } {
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
export function seen(visible: number, cardHeight = 200, bandHeight = 600): ObservedVisibility {
  return {
    isIntersecting: visible > 0,
    intersectionRatio: visible / cardHeight,
    intersectionRect: { height: visible },
    rootBounds: { height: bandHeight },
  };
}

export async function waitForQuestionCard(document: Document): Promise<HTMLElement> {
  await waitUntil(
    () => document.querySelector('[data-chat-item-id="question:q1"] [data-question-custom-toggle]') != null,
    () => document.querySelector("#chat-state")?.textContent ?? "no question card",
  );
  return document.querySelector<HTMLElement>('[data-chat-item-id="question:q1"]')!;
}

// The chat surface owns no connection: every EventSource the page holds is
// the shell's one live channel. Any construction from chat code is a
// regression, whatever the fake api above does.
export let eventSourceConstructions = 0;

export function installDomGlobals(document: Document, window: Window): void {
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

export function conversation(id: string) {
  return { id, title: id, createdAt: 1, updatedAt: 1, status: "idle" as const, agent: { id: "test", name: "Test", login: TEST_LOGIN } };
}

export function snapshot(id: string): ConversationSnapshot {
  return { conversation: conversation(id), configuration: {}, generation: "g", cursor: `cursor-${id}`, items: [] };
}

export function historySnapshot(id: string, reverted: boolean): ConversationSnapshot {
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

export function changed(text: string, attachments: Array<{ id?: string; name: string; mimeType: string }>): ReversibleHistoryResult {
  return {
    outcome: "changed",
    state: { staged: true, canUndo: true, canRedo: true, revertedMessages: [{ id: "message:restored", text }] },
    restoredDraft: { text, attachments },
  };
}

export function chooseFiles(input: HTMLInputElement, files: File[]): void {
  Object.defineProperty(input, "files", { configurable: true, value: files });
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

export function type(input: HTMLTextAreaElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

export function submit(form: HTMLFormElement, input: HTMLTextAreaElement, value: string): void {
  type(input, value);
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

export async function waitUntil(predicate: () => boolean, describe = () => "Chat UI state"): Promise<void> {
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
export function flush(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0));
}
