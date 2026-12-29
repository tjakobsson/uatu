import { beforeAll, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { applyChatEvent, type ChatProjection } from "./projection";
import { RATE_LIMIT_ITEM_ID, type BackgroundTaskItem, type ConversationItem, type TokenUsage, type ToolItem } from "./types";
import { QUOTE_CHIP_SELECTOR, readQuoteChip } from "./quote-chip";
import { formatQuote, quotedPrompt } from "../preview/quote";

const dom = parseHTML("<!doctype html><html><body><div id=\"items\"></div></body></html>");
beforeAll(() => {
  (globalThis as Record<string, unknown>).document = dom.document;
});

// An accepted draft is being sent now, so it opens today's separator; the
// ordering tests around drafts look past it.
const withoutDays = (host: Element) => Array.from(host.children).filter(child => !child.classList.contains("chat-day-separator"));

const { QueueDockRenderer, RevertedMessagesDockRenderer, TimelineRenderer, decorateFileLinks, materializeChatActivity, awaitingFirstResponse, formatElapsed, permissionCallArguments, subagentEntries, subagentLabel, workingLabel } = await import("./timeline-renderer");
// The track's one-line summary reads the same entries, so what the entries
// say about a running run is checked where the entries are built.
const { subagentTrackSummary } = await import("./receipt-view");

test("pending header actions retain DOM identity through count and expansion changes", () => {
  const host = dom.document.createElement("div") as unknown as HTMLElement;
  const renderer = new QueueDockRenderer();
  const queued = [{ id: "a", text: "First", queuedAt: 1, delivery: "steer" as const, paused: true as const }];
  const context = { steering: true, sendNow: true, running: false, isCommand: () => false, compactOpen: false };
  renderer.render(host, queued, context);
  const toggle = host.querySelector("[data-pending-toggle]");
  const resume = host.querySelector("[data-queue-send-now]");
  resume?.setAttribute("disabled", "");
  renderer.render(host, [...queued, { id: "b", text: "Second", queuedAt: 2, delivery: "steer", paused: true as const }], { ...context, compactOpen: true });
  expect(host.querySelector("[data-pending-toggle]")).toBe(toggle);
  expect(host.querySelector("[data-queue-send-now]")).toBe(resume);
  expect(toggle?.getAttribute("aria-expanded")).toBe("true");
  expect(resume?.textContent).toBe("Send 2 paused steers now");
  expect(resume?.hasAttribute("disabled")).toBe(true);
});

test("closed activity defers its body and find materializes current sanitized content", () => {
  const previousFilter = Reflect.get(globalThis, "NodeFilter");
  Reflect.set(globalThis, "NodeFilter", { SHOW_TEXT: 4 });
  try {
  const renderer = new TimelineRenderer();
  renderer.deferClosedActivity = true;
  const target = dom.document.createElement("div") as unknown as HTMLElement;
  const tool: ConversationItem = { id: "lazy-tool", type: "tool", createdAt: 1, name: "read", status: "completed", input: '{"path":"src/chat/ui.ts"}', output: "Find this output <script>bad()</script>" };
  renderer.render(target, projectionWith([tool]), new Set());
  expect(target.querySelector("[data-chat-lazy]")).not.toBeNull();
  expect(target.textContent).not.toContain("Find this output");
  materializeChatActivity(target);
  expect(target.textContent).toContain("Find this output");
  expect(target.querySelector("script")).toBeNull();
  expect(target.querySelector("[data-file-ref]")).not.toBeNull();
  expect(target.querySelector("[data-chat-lazy]")).toBeNull();
  const before = target.innerHTML;
  materializeChatActivity(target);
  expect(target.innerHTML).toBe(before);
  } finally { Reflect.set(globalThis, "NodeFilter", previousFilter); }
});

test("each message is named by its author and time, and follows a renamed author", () => {
  const host = dom.document.createElement("div") as unknown as HTMLElement;
  const renderer = new TimelineRenderer();
  const at = new Date(2026, 0, 5, 7, 47).getTime();
  const items: ConversationItem[] = [
    { id: "mine", type: "user_message", createdAt: at, text: "Hello" },
    { id: "reply", type: "assistant_message", createdAt: at, markdown: "Hi" },
  ];
  const names = () => Array.from(host.querySelectorAll("article")).map(node => node.getAttribute("aria-label"));
  renderer.setAuthors("You", "Agent");
  renderer.render(host, projectionWith(items), new Set());
  expect(names()).toEqual(["You, 07:47", "Agent, 07:47"]);
  renderer.setAuthors("You", "Claude Code");
  expect(names()).toEqual(["You, 07:47", "Claude Code, 07:47"]);
});

test("a path written as inline code opens the file once the reply is complete", async () => {
  const { appState } = await import("../shell/state");
  const roots = appState.roots;
  const previousFilter = Reflect.get(globalThis, "NodeFilter");
  Reflect.set(globalThis, "NodeFilter", { SHOW_TEXT: 4 });
  appState.roots = [{ id: "/w", label: "w", path: "/w", docs: [{ id: "/w/src/server.ts", rootId: "/w", relativePath: "src/server.ts", name: "server.ts", mtimeMs: 1, kind: "text" }], hiddenCount: 0 }] as unknown as typeof roots;
  try {
    const markup = '<div class="markdown-body"><p><code>src/server.ts</code> <code>src/absent.ts</code> <code>run src/server.ts</code></p><pre><code>src/server.ts</code></pre><details><summary><code>src/server.ts</code></summary></details></div><details><summary>src/server.ts</summary></details>';
    const node = dom.document.createElement("article") as unknown as HTMLElement;
    node.dataset.complete = "false";
    node.innerHTML = markup;
    decorateFileLinks(node);
    expect(node.querySelectorAll("[data-file-ref]")).toHaveLength(0);
    node.dataset.complete = "true";
    decorateFileLinks(node);
    decorateFileLinks(node);
    const links = Array.from(node.querySelectorAll<HTMLElement>("[data-file-ref]"));
    expect(links.map(link => [link.dataset.fileRef, link.closest("p > code") !== null])).toEqual([["src/server.ts", true]]);
  } finally {
    appState.roots = roots;
    Reflect.set(globalThis, "NodeFilter", previousFilter);
  }
});

function projectionWith(items: ConversationItem[], overrides: Partial<ChatProjection> = {}): ChatProjection {
  return {
    conversationId: "c1",
    generation: "g1",
    sequence: 1,
    cursor: "cursor",
    items,
    status: "running",
    acceptedDrafts: [],
    queued: [],
    queueRevision: 0,
    configurationRevision: 0,
    ...overrides,
  };
}

test("an empty stream row recreated between paints does not leave its old text after later replies", () => {
  const host = dom.document.createElement("div") as unknown as HTMLElement;
  const renderer = new TimelineRenderer();
  const partial = { id: "message:stream:api:0", type: "assistant_message", createdAt: 1, markdown: "I'll check what I need" } as const;
  const complete = { ...partial, id: "message:answer", createdAt: 2, markdown: "I'll check what I need to do.", completedAt: 2 };
  const later = { ...complete, id: "message:later", createdAt: 4, completedAt: 4, markdown: "The check is done." };
  const ids = () => [...host.querySelectorAll("[data-chat-item-id]")].map(node => node.getAttribute("data-chat-item-id"));
  try {
    let projection = projectionWith([partial]);
    renderer.render(host, projection, new Set());
    expect(ids()).toEqual([partial.id]);
    const envelope = { conversationId: projection.conversationId, generation: projection.generation };
    // The animation frame comes after the removal and the late empty upsert.
    for (const event of [
      { type: "item.remove", sequence: 2, itemId: partial.id },
      { type: "item.upsert", sequence: 3, item: complete },
      { type: "item.upsert", sequence: 4, item: { ...partial, markdown: "", completedAt: 3 } },
      { type: "item.upsert", sequence: 5, item: later },
    ] as const) projection = applyChatEvent(projection, { ...envelope, ...event }).projection;
    expect(projection.items.map(item => item.id)).toEqual([partial.id, complete.id, later.id]);
    renderer.render(host, projection, new Set());
    const liveOrder = ids();
    // Switching conversations rebuilds the timeline with no cached DOM nodes.
    renderer.render(host, projectionWith([], { conversationId: "other" }), new Set());
    renderer.render(host, projection, new Set());
    expect(ids()).toEqual([complete.id, later.id]);
    expect(liveOrder).toEqual(ids());
  } finally { renderer.reset(); }
});

test("launcher shows independently verified Working when private Stop control is unavailable", () => {
  const host = dom.document.createElement("div") as unknown as HTMLElement;
  const renderer = new TimelineRenderer();
  const launcher: ToolItem = { id: "tool:launch", type: "tool", createdAt: 1, name: "subagent", status: "completed", input: '{"description":"Review","prompt":"Read tests"}' };
  const worker: BackgroundTaskItem = { id: "task:worker", taskId: "worker", type: "background_task", createdAt: 2, description: "Review", toolUseId: "launch", status: "running", stateUncertain: true, control: { available: false, reason: "Stop proof unavailable" }, activity: { kind: "working" }, childConversationId: "child" };
  try {
    renderer.render(host, projectionWith([launcher, worker]), new Set([launcher.id]));
    renderer.render(host, projectionWith([launcher, { ...worker, activity: { kind: "unavailable" } }]), new Set());
    renderer.render(host, projectionWith([launcher, worker]), new Set());
    const row = host.querySelector('[data-chat-item-id="tool:launch"]')!;
    expect(row.querySelector(".chat-activity-status")?.textContent).toBe("Working");
    expect(row.classList.contains("is-running")).toBe(true);
    expect(row.textContent).not.toContain("reconnecting");
    expect(row.querySelector('[data-open-conversation="child"]')).not.toBeNull();
    expect(row.hasAttribute("open")).toBe(true);
    expect(row.querySelector("[data-stop-task]")).toBeNull();
    expect(worker.control?.available).toBe(false);
    expect(worker.status).toBe("running");
  } finally { renderer.reset(); }
});

test("launcher renders an ended unsettled worker without working animation, result or execution clock, including activity-only updates", () => {
  const launcher: ToolItem = { id: "tool:launch", type: "tool", createdAt: 1, name: "subagent", status: "completed", elapsedMs: 90_000, input: '{"description":"Review","prompt":"Read tests"}', output: "Not a worker result" };
  const working: BackgroundTaskItem = { id: "task:worker", taskId: "worker", type: "background_task", createdAt: 2, description: "Review", toolUseId: "launch", taskType: "agent", status: "running", control: { available: true }, activity: { kind: "working" } };
  const ended: BackgroundTaskItem = { ...working, activity: { kind: "ended", endedAt: 5 } };
  for (const incremental of [false, true]) {
    const host = dom.document.createElement("div") as unknown as HTMLElement;
    const renderer = new TimelineRenderer();
    try {
      if (incremental) renderer.render(host, projectionWith([launcher, working]), new Set([launcher.id]));
      renderer.render(host, projectionWith([launcher, ended], { status: "idle" }), new Set([launcher.id]));
      const row = host.querySelector('[data-chat-item-id="tool:launch"]')!;
      expect(row.querySelector(".chat-activity-status")?.textContent).toBe("Ended · result unavailable");
      expect(row.classList.contains("is-unknown")).toBe(true);
      expect(row.classList.contains("is-running")).toBe(false);
      expect(row.textContent).not.toMatch(/Started in background|Not a worker result|90s|1m 30s/);
      expect(row.querySelector("[data-chat-jump]")).toBeNull();
      expect(row.querySelector("[data-working-since], [data-elapsed-start], [data-completed-at]")).toBeNull();
      expect(host.querySelector('[data-chat-item-id="task:worker"]')).toBeNull();
      expect(ended).not.toHaveProperty("completedAt");
      expect(ended.status).toBe("running");
    } finally { renderer.reset(); }
  }
});

for (const kind of ["subagent", "shell tool", "command"]) test(`${kind} launcher follows shared activity labels and glyphs on full and activity-only renders`, () => {
  const launcher: ConversationItem = kind === "command"
    ? { id: "tool:launch", type: "command", createdAt: 1, command: "fixture", status: "completed" }
    : { id: "tool:launch", type: "tool", createdAt: 1, name: kind === "subagent" ? "subagent" : "bash", status: "completed", input: kind === "subagent" ? '{"description":"Review","prompt":"Read"}' : '{"command":"fixture"}' };
  const worker: BackgroundTaskItem = { id: "task:worker", taskId: "worker", type: "background_task", createdAt: 2, description: "Review", toolUseId: "launch", taskType: kind === "subagent" ? "agent" : "shell", status: "running", control: { available: true } };
  const cases = [
    { kind: "working", label: "Working", running: true },
    { kind: "checking", label: "Checking status…", running: false },
    { kind: "session-active", label: "Session active · task unverified", running: false },
    { kind: "unavailable", label: "Status unavailable · last seen unknown", running: false },
    { kind: "ended", label: "Ended · result unavailable", running: false },
    { kind: "needs-answer", label: "Needs your answer", running: false },
    { kind: "working", label: "Working", running: true },
  ] as const;
  for (const incremental of [false, true]) {
    const host = dom.document.createElement("div") as unknown as HTMLElement;
    const renderer = new TimelineRenderer();
    // Keep shell output lazy: this seam checks the actual public launcher row,
    // not the independent output-window controller's browser requirements.
    renderer.deferClosedActivity = true;
    try {
      for (const entry of cases) {
        if (!incremental) renderer.reset();
        renderer.render(host, projectionWith([launcher, { ...worker, activity: { kind: entry.kind } }], { status: "idle" }), new Set(kind === "subagent" ? [launcher.id] : []));
        const row = host.querySelector('[data-chat-item-id="tool:launch"]')!;
        expect(row.querySelector(".chat-activity-status")?.textContent).toBe(entry.label);
        expect(row.classList.contains("is-running")).toBe(entry.running);
        expect(row.classList.contains("is-unknown")).toBe(!entry.running);
        if (kind === "subagent") {
          expect(row.textContent).not.toContain("Started in background");
          expect(row.querySelector("[data-chat-jump], [data-question-form], [data-permission-reply]")).toBeNull();
          expect(row.querySelector("summary")?.textContent).toContain(entry.label);
        }
      }
    } finally { renderer.reset(); }
  }
});

for (const status of ["completed", "failed", "stopped"] as const) test(`confirmed ${status} worker keeps its real launcher outcome despite ended activity DTO`, () => {
  const host = dom.document.createElement("div") as unknown as HTMLElement;
  const renderer = new TimelineRenderer();
  const launcher: ToolItem = { id: "tool:launch", type: "tool", createdAt: 1, name: "subagent", status: "completed", input: '{"description":"Review","prompt":"Read"}' };
  const worker: BackgroundTaskItem = { id: "task:worker", taskId: "worker", type: "background_task", createdAt: 2, description: "Review", toolUseId: "launch", status, activity: { kind: "ended" }, summary: "Canonical result" };
  try {
    renderer.render(host, projectionWith([launcher, worker]), new Set([launcher.id, worker.id]));
    const row = host.querySelector('[data-chat-item-id="tool:launch"]')!;
    expect(row.querySelector(".chat-activity-status")?.textContent).toBe(status === "completed" ? "finished" : status);
    expect(row.classList.contains(`is-${status === "stopped" ? "cancelled" : status}`)).toBe(true);
    expect(row.querySelector('[data-chat-jump="task:worker"]')?.textContent).toBe(`View ${status} worker result`);
    expect(host.textContent!.match(/Canonical result/g)).toHaveLength(1);
    expect(host.textContent).not.toContain("Ended · result unavailable");
  } finally { renderer.reset(); }
});

for (const name of ["subagent", "shell"]) test(`${name} result follows its launcher even when the worker start timestamp predates the tool row`, () => {
  const host = dom.document.createElement("div") as unknown as HTMLElement;
  const worker: ConversationItem = { id: "task:worker", type: "background_task", taskId: "worker", createdAt: 1, description: "Fixture work", taskType: name === "shell" ? "shell" : "agent", toolUseId: "launch", status: "completed", summary: "Canonical report" };
  const launcher: ConversationItem = name === "shell"
    ? { id: "tool:launch", type: "command", createdAt: 2, command: "fixture", status: "completed" }
    : { id: "tool:launch", type: "tool", createdAt: 2, name, status: "completed", input: "{}" };
  new TimelineRenderer().render(host, projectionWith([worker, launcher]), new Set(["task:worker"]));
  const ids = Array.from(host.querySelectorAll("[data-chat-item-id]")).map(node => node.getAttribute("data-chat-item-id"));
  expect(ids.indexOf("tool:launch")).toBeLessThan(ids.indexOf("task:worker"));
  expect(host.textContent!.match(/Canonical report/g)).toHaveLength(1);
});

test("unfinished SVG preserves Source while each delta refreshes exact inert source and status", () => {
  const renderer = new TimelineRenderer();
  const target = dom.document.createElement("div") as unknown as HTMLElement;
  const source = '<svg>\r\n<text>&amp; &lt;tag&gt;';
  const item: Extract<ConversationItem, { type: "assistant_message" }> = { id: "growing-svg", type: "assistant_message", createdAt: 1, markdown: `\`\`\`svg\r\n${source}`, visuals: [{ index: 0, status: "pending" }] };
  try {
    renderer.render(target, projectionWith([item]), new Set());
    target.querySelector('[data-visual-tab="source"]')!.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
    for (const suffix of [" updated", " updated</text>\r\n</svg>\r\n"]) {
      renderer.render(target, projectionWith([{ ...item, markdown: item.markdown + suffix }]), new Set());
      const visual = target.querySelector<HTMLElement>(".chat-visual")!;
      expect(visual.querySelector<HTMLElement>(".chat-visual-source")!.hidden).toBe(false);
      expect(visual.querySelector('[data-visual-tab="source"]')!.getAttribute("aria-pressed")).toBe("true");
      expect(visual.querySelector("code")!.textContent).toBe(source + suffix);
      expect(visual.querySelector(".chat-visual-preview")!.textContent).toContain("Generating image…");
      expect(visual.querySelector("[data-visual-copy]")!.hasAttribute("disabled")).toBe(false);
      expect(visual.querySelector("img, svg, code.hljs")).toBeNull();
    }
    renderer.render(target, projectionWith([{ ...item, markdown: item.markdown + " final", visuals: [{ index: 0, status: "unavailable", message: "Capture refused." }], completedAt: 2 }]), new Set());
    expect(target.querySelector<HTMLElement>(".chat-visual-source")!.hidden).toBe(false);
    expect(target.querySelector(".chat-visual-preview")!.textContent).toContain("SVG block is unfinished.");
    expect(target.querySelector(".chat-visual-source code")!.textContent).toBe(source + " final");
  } finally { renderer.reset(); }
});

test("late references shift visual indices without moving Source to a different logical occurrence or bubble", () => {
  const renderer = new TimelineRenderer();
  const target = dom.document.createElement("div") as unknown as HTMLElement;
  const markdown = "![Late][ref]\n\n```svg\n<svg/>\n```\n";
  const item: Extract<ConversationItem, { type: "assistant_message" }> = { id: "reference-svg", type: "assistant_message", createdAt: 1, markdown, visuals: [{ index: 0, status: "pending" }] };
  const sibling = { ...item, id: "other-native-bubble", createdAt: 2 };
  const own = () => target.querySelector<HTMLElement>('[data-chat-item-id="reference-svg"]')!;
  try {
    renderer.render(target, projectionWith([item, sibling]), new Set());
    own().querySelector('[data-visual-tab="source"]')!.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
    const updated = { ...item, markdown: markdown + "\n[ref]: ./missing.png\n", visuals: [{ index: 0, status: "unavailable" as const }, { index: 1, status: "pending" as const }] };
    renderer.render(target, projectionWith([updated, { ...sibling, markdown: markdown + "\nMore prose." }]), new Set());
    expect(own().querySelector(".is-svg")!.getAttribute("data-visual-index")).toBe("1");
    expect(own().querySelector<HTMLElement>(".is-svg .chat-visual-source")!.hidden).toBe(false);
    expect(target.querySelector<HTMLElement>('[data-chat-item-id="other-native-bubble"] .chat-visual-source')!.hidden).toBe(true);
    renderer.render(target, projectionWith([{ ...updated, markdown: "Different offset.\n\n" + updated.markdown }, sibling]), new Set());
    expect(own().querySelector<HTMLElement>(".chat-visual-source")!.hidden).toBe(true);
  } finally { renderer.reset(); }
});

test("an unadmitted SVG keeps its own Source view without becoming admitted as source grows", () => {
  const renderer = new TimelineRenderer();
  const target = dom.document.createElement("div") as unknown as HTMLElement;
  const item: Extract<ConversationItem, { type: "assistant_message" }> = { id: "refused-svg", type: "assistant_message", createdAt: 1, markdown: "```svg\n<svg>prefix", visuals: [] };
  try {
    renderer.render(target, projectionWith([item]), new Set());
    target.querySelector('[data-visual-tab="source"]')!.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
    renderer.render(target, projectionWith([{ ...item, markdown: item.markdown + " updated</svg>\n```\n" }]), new Set());
    expect(target.querySelector<HTMLElement>(".chat-visual-source")!.hidden).toBe(false);
    expect(target.querySelector(".chat-visual-source code")!.textContent).toBe("<svg>prefix updated</svg>\n");
    expect(target.querySelector(".chat-visual-preview")!.textContent).toContain("At most 8 images");
    expect(target.querySelector("img, svg, [data-visual-key]")).toBeNull();
  } finally { renderer.reset(); }
});

test("identical captured bytes in separate occurrences retain separate nodes and tab state", () => {
  const renderer = new TimelineRenderer();
  const target = dom.document.createElement("div") as unknown as HTMLElement;
  const item: Extract<ConversationItem, { type: "assistant_message" }> = { id: "repeated-snapshot", type: "assistant_message", createdAt: 1, markdown: "```svg\n<svg/>\n```\n\n```svg\n<svg/>\n```\n", visuals: [0, 1].map(index => ({ index, status: "ready" as const, id: "a".repeat(64), mimeType: "image/svg+xml" })) };
  try {
    renderer.render(target, projectionWith([item]), new Set());
    const visuals = Array.from(target.querySelectorAll<HTMLElement>(".chat-visual"));
    for (const visual of visuals) visual.dataset.visualSourceLoaded = "true";
    visuals[0]!.querySelector('[data-visual-tab="source"]')!.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
    const images = Array.from(target.querySelectorAll("img"));
    renderer.render(target, projectionWith([{ ...item, markdown: item.markdown + "\nMore explanation." }]), new Set());
    expect(Array.from(target.querySelectorAll(".chat-visual"))).toEqual(visuals);
    expect(Array.from(target.querySelectorAll("img"))).toEqual(images);
    expect(visuals[0]!.querySelector<HTMLElement>(".chat-visual-source")!.hidden).toBe(false);
    expect(visuals[1]!.querySelector<HTMLElement>(".chat-visual-source")!.hidden).toBe(true);
  } finally { renderer.reset(); }
});

test("streaming prose retains a captured visual and its selected source view", () => {
  const renderer = new TimelineRenderer();
  const target = dom.document.createElement("div") as unknown as HTMLElement;
  const item: ConversationItem = { id: "visual-answer", type: "assistant_message", createdAt: 1, markdown: "![Diagram](./diagram.svg)", visuals: [{ index: 0, status: "ready", id: "a".repeat(64), mimeType: "image/svg+xml" }] };
  renderer.render(target, projectionWith([item]), new Set());
  const visual = target.querySelector<HTMLElement>(".chat-visual")!;
  const code = visual.querySelector("code")!;
  code.textContent = "<svg>frozen source</svg>";
  visual.dataset.visualSourceLoaded = "true";
  visual.querySelector('[data-visual-tab="source"]')!.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
  renderer.render(target, projectionWith([{ ...item, markdown: `${item.markdown}\n\nMore explanation.` }]), new Set());
  expect(target.querySelector(".chat-visual")).toBe(visual);
  expect(visual.querySelector<HTMLElement>(".chat-visual-source")!.hidden).toBe(false);
  expect(code.textContent).toBe("<svg>frozen source</svg>");
  renderer.reset();
});

describe("persistent shell rendering", () => {
  for (const input of ["wheel", "touch", "keyboard", "scrollbar", "untouched", "closed"]) test(`${input} inspection controls row and group completion`, () => {
    const oldRequest = globalThis.requestAnimationFrame, oldCancel = globalThis.cancelAnimationFrame;
    const frames = new Map<number, FrameRequestCallback>(); let sequence = 0, time = 0;
    globalThis.requestAnimationFrame = callback => { frames.set(++sequence, callback); return sequence; };
    globalThis.cancelAnimationFrame = id => { frames.delete(id); };
    const flush = () => { const callbacks = [...frames.values()]; frames.clear(); time += 16; callbacks.forEach(callback => callback(time)); };
    const renderer = new TimelineRenderer();
    try {
      const target = dom.document.createElement("div") as unknown as HTMLElement, expanded = new Set<string>();
      const item: ConversationItem = { id: "shell", type: "command", command: "test", createdAt: 1, status: "running", output: "output" };
      const siblings: ConversationItem[] = [1, 2].map(n => ({ id: `reason-${n}`, type: "reasoning", text: "thought", createdAt: 1, status: "completed" }));
      renderer.render(target, projectionWith([item, ...siblings]), expanded);
      const shell = renderer.getShellOutput(item.id)!, row = target.querySelector('[data-chat-item-id="shell"]')!;
      const group = row.closest(".chat-activity-group")!;
      Object.assign(shell.viewport, { scrollTop: 0, scrollLeft: 0, scrollHeight: 2000, clientHeight: 240 }); flush();
      const fire = (type: string, props: Record<string, unknown>) => {
        const event = new dom.window.Event(type, { bubbles: true }); Object.assign(event, props); shell.viewport.dispatchEvent(event);
      };
      if (input === "closed") for (const node of [row, group]) { node.removeAttribute("open"); node.removeAttribute("data-auto-open"); node.setAttribute("data-reader-closed", ""); }
      if (input === "wheel" || input === "closed") fire("wheel", { deltaY: -4 });
      else if (input === "keyboard") fire("keydown", { key: "ArrowUp" });
      else if (input === "touch") { fire("touchstart", { touches: [{ clientY: 100 }] }); fire("touchmove", { touches: [{ clientY: 104 }] }); }
      if (input !== "untouched") { shell.viewport.scrollTop -= 4; shell.scroll.observe(); }
      expect(shell.readerOpened).toBe(input !== "untouched");
      renderer.render(target, projectionWith([{ ...item, status: "completed" }, ...siblings], { status: "idle" }), expanded); flush();
      const staysOpen = input !== "untouched" && input !== "closed";
      expect(row.hasAttribute("open")).toBe(staysOpen);
      expect(row.closest(".chat-activity-group")!.hasAttribute("open")).toBe(staysOpen);
    } finally { renderer.reset(); globalThis.requestAnimationFrame = oldRequest; globalThis.cancelAnimationFrame = oldCancel; }
  });
  test("renderer hide/restore after Home leaves the first downward arrival free to resume shell following", () => {
    const oldRequest = globalThis.requestAnimationFrame, oldCancel = globalThis.cancelAnimationFrame;
    const frames = new Map<number, FrameRequestCallback>(); let sequence = 0, time = 0;
    globalThis.requestAnimationFrame = callback => { frames.set(++sequence, callback); return sequence; };
    globalThis.cancelAnimationFrame = id => { frames.delete(id); };
    const flush = () => { const callbacks = [...frames.values()]; frames.clear(); time += 16; callbacks.forEach(callback => callback(time)); };
    const renderer = new TimelineRenderer();
    try {
      const target = dom.document.createElement("div") as unknown as HTMLElement;
      const item: ConversationItem = { id: "shell", type: "command", command: "test", createdAt: 1, status: "running", output: "output" };
      renderer.render(target, projectionWith([item]), new Set());
      const controller = renderer.getShellOutput(item.id)!;
      Object.assign(controller.viewport, { scrollTop: 0, scrollLeft: 0, scrollHeight: 2000, clientHeight: 240, scrollWidth: 500, clientWidth: 500 }); flush();
      const home = new dom.window.Event("keydown", { cancelable: true }); Object.assign(home, { key: "Home" }); controller.viewport.dispatchEvent(home); flush();
      renderer.setShellOutputsHidden(true);
      renderer.render(target, projectionWith([item]), new Set());
      renderer.setShellOutputsHidden(false); flush(); controller.scroll.observe();
      expect(controller.scroll.following).toBe(false);
      const wheel = new dom.window.Event("wheel"); Object.assign(wheel, { deltaY: 2000 }); controller.viewport.dispatchEvent(wheel);
      controller.viewport.scrollTop = 1760; controller.scroll.observe();
      expect(controller.scroll.following).toBe(true);
    } finally { renderer.reset(); globalThis.requestAnimationFrame = oldRequest; globalThis.cancelAnimationFrame = oldCancel; }
  });
  test("unrelated assistant updates do not paint or mutate retained shell bodies; renames still propagate", async () => {
    const renderer = new TimelineRenderer(); renderer.conversationTitle = "Original title";
    const target = dom.document.createElement("div") as unknown as HTMLElement;
    const items: ConversationItem[] = Array.from({ length: 60 }, (_, index) => ({
      id: `completed:${index}`, type: "tool", name: "Bash", status: "completed", createdAt: index + 1,
      input: JSON.stringify({ command: `command ${index}`, description: `description ${index}` }), output: `output ${index}`,
    }));
    const assistant: ConversationItem = { id: "answer", type: "assistant_message", markdown: "Initial", createdAt: 100 };
    renderer.render(target, projectionWith([...items, assistant]), new Set());
    let paints = 0;
    const commands = items.map(item => {
      const controller = renderer.getShellOutput(item.id)!;
      const update = controller.buffer.update.bind(controller.buffer);
      controller.buffer.update = snapshot => { paints++; return update(snapshot); };
      return controller.command.firstChild;
    });
    const mutations: MutationRecord[] = [];
    const observer = new dom.window.MutationObserver(records => mutations.push(...records as unknown as MutationRecord[]));
    for (const item of items) observer.observe(renderer.getShellOutput(item.id)!.element, { subtree: true, attributes: true, childList: true, characterData: true });
    for (let index = 0; index < 10; index++) {
      renderer.setShellOutputsHidden(false);
      renderer.render(target, projectionWith([...items, { ...assistant, markdown: `Append ${index}` }]), new Set());
    }
    await Promise.resolve();
    expect(paints).toBe(0); expect(mutations).toHaveLength(0);
    for (const [index, item] of items.entries()) expect(renderer.getShellOutput(item.id)!.command.firstChild).toBe(commands[index]!);
    renderer.conversationTitle = "Renamed conversation";
    renderer.render(target, projectionWith([...items, assistant]), new Set());
    expect(paints).toBe(items.length);
    for (const item of items) expect(renderer.getShellOutput(item.id)!.metadata.conversation).toBe("Renamed conversation");
    await Promise.resolve(); expect(mutations).toHaveLength(0);
    observer.disconnect(); renderer.reset();
  });

  test("same-identity shell fast path respects reader close and inspection before regrouping", () => {
    const renderer = new TimelineRenderer(); const expanded = new Set<string>();
    const target = dom.document.createElement("div") as unknown as HTMLElement;
    const item: ConversationItem = { id: "command", type: "command", command: "test", status: "running", output: "output", createdAt: 1 };
    renderer.render(target, projectionWith([item]), expanded);
    const row = target.querySelector('[data-chat-item-id="command"]')!;
    row.removeAttribute("open"); row.removeAttribute("data-auto-open"); row.setAttribute("data-reader-closed", "");
    renderer.render(target, projectionWith([item]), expanded);
    expect(row.hasAttribute("open")).toBe(false);
    renderer.getShellOutput(item.id)!.inspect();
    renderer.render(target, projectionWith([item]), expanded);
    expect(row.hasAttribute("open")).toBe(true);
    expect(row.closest(".chat-activity-group")!.hasAttribute("open")).toBe(true);
    renderer.reset();
  });
  test("navigation through a null projection retains per-conversation item presentation; explicit reset evicts", () => {
    const renderer = new TimelineRenderer();
    const target = dom.document.createElement("div") as unknown as HTMLElement;
    const item: ConversationItem = { id: "shared-id", type: "command", command: "test", createdAt: 1, status: "completed", output: "line" };
    renderer.render(target, projectionWith([item]), new Set());
    const a = renderer.getShellOutput(item.id)!;
    a.setInlineHeight(360); a.floatingGeometry = { x: 70, y: 40, width: 800, height: 400 }; a.scroll.following = false;
    renderer.render(target, null, new Set());
    expect(a.element.parentElement).toBeNull();
    renderer.render(target, projectionWith([item], { conversationId: "c2" }), new Set());
    const b = renderer.getShellOutput(item.id)!;
    expect(b.inlineHeight).toBe(240); expect(b.floatingGeometry).toBeUndefined();
    b.setInlineHeight(300); b.floatingGeometry = { x: 20, y: 30, width: 400, height: 200 };
    renderer.reset(true);
    renderer.render(target, projectionWith([item]), new Set());
    const restored = renderer.getShellOutput(item.id)!;
    expect(restored).not.toBe(a); expect(restored.inlineHeight).toBe(360);
    expect(restored.floatingGeometry).toEqual(a.floatingGeometry); expect(restored.scroll.following).toBe(false);
    expect(restored.scroll.unseen).toBe(false);
    expect(target.querySelector('[data-chat-item-id="shared-id"]')!.hasAttribute("open")).toBe(true);
    renderer.render(target, projectionWith([item], { conversationId: "c2" }), new Set());
    expect(renderer.getShellOutput(item.id)!.floatingGeometry).toEqual(b.floatingGeometry);
    renderer.reset(); renderer.render(target, projectionWith([item]), new Set());
    expect(renderer.getShellOutput(item.id)!.inlineHeight).toBe(240); expect(renderer.getShellOutput(item.id)!.floatingGeometry).toBeUndefined();
    renderer.reset();
  });
  for (const shape of ["command", "bash"] as const) {
    const shellItem = (status: "pending" | "running" | "completed" | "failed", output = "first\nlast"): ConversationItem => shape === "command"
      ? { id: "shell", type: "command", command: "bun test", createdAt: 1, status, output }
      : { id: "shell", type: "tool", name: "bash", input: JSON.stringify({ command: "bun test", description: "Run tests" }), createdAt: 1, status, output, ...(status === "failed" ? { error: "\x1b[31mseparate error\x1b[0m" } : {}) };

    test(`${shape}: lazy materialization uses the latest snapshot and remains persistent through regrouping`, () => {
      const renderer = new TimelineRenderer(); renderer.deferClosedActivity = true; renderer.conversationTitle = "Review";
      const target = dom.document.createElement("div") as unknown as HTMLElement;
      const expanded = new Set<string>();
      renderer.render(target, projectionWith([shellItem("completed", "stale")], { status: "idle" }), expanded);
      const row = target.querySelector('[data-chat-item-id="shell"]')!;
      expect(row.hasAttribute("data-chat-lazy")).toBe(true); expect(renderer.getShellOutput("shell")).toBeUndefined();
      renderer.render(target, projectionWith([shellItem("failed", "current")], { status: "idle" }), expanded);
      expect(target.querySelector('[data-chat-item-id="shell"]')).toBe(row);
      materializeChatActivity(target);
      const controller = renderer.getShellOutput("shell")!;
      expect(controller.viewport.textContent).toContain("current"); expect(controller.viewport.textContent).not.toContain("stale");
      expect(controller.metadata.conversation).toBe("Review"); expect(controller.metadata.completedAt).toBeUndefined();
      if (shape === "bash") { expect(controller.error.textContent).toBe("separate error"); expect(controller.description.textContent).toBe("Run tests"); }
      controller.setInlineHeight(320);
      const viewport = controller.viewport;
      const siblings: ConversationItem[] = [1, 2].map(n => ({ id: `reason-${n}`, type: "reasoning", text: "thought", createdAt: 1, status: "completed" }));
      renderer.render(target, projectionWith([shellItem("failed", "current\nmore"), ...siblings], { status: "idle" }), expanded);
      expect(renderer.getShellOutput("shell")!.viewport).toBe(viewport);
      expect(row.closest(".chat-activity-group")!.hasAttribute("open")).toBe(true);
      expect(row.hasAttribute("open")).toBe(true); expect(row.hasAttribute("data-auto-open")).toBe(false);
      expect(expanded.has("group:shell")).toBe(true);
      row.removeAttribute("open"); row.setAttribute("data-reader-closed", "");
      renderer.render(target, projectionWith([shellItem("failed", "current\nmore\nend"), ...siblings], { status: "idle" }), expanded);
      expect(row.hasAttribute("open")).toBe(false);
      renderer.reset(); expect(renderer.getShellOutput("shell")).toBeUndefined();
    });

    test(`${shape}: auto-open closes on completion but explicit reader-close survives streaming`, () => {
      const renderer = new TimelineRenderer();
      const target = dom.document.createElement("div") as unknown as HTMLElement;
      renderer.render(target, projectionWith([shellItem("running")]), new Set());
      const row = target.querySelector('[data-chat-item-id="shell"]')!;
      expect(row.hasAttribute("data-auto-open")).toBe(true);
      const viewport = renderer.getShellOutput("shell")!.viewport;
      renderer.render(target, projectionWith([shellItem("completed")], { status: "idle" }), new Set());
      expect(row.hasAttribute("open")).toBe(false); expect(renderer.getShellOutput("shell")!.viewport).toBe(viewport);
      row.setAttribute("data-reader-closed", "");
      renderer.render(target, projectionWith([shellItem("running", "new output")]), new Set());
      expect(row.hasAttribute("open")).toBe(false);
      renderer.reset();
    });
  }

  test("hidden renderer shells reconcile current output on return and dispose on removal or conversation reset", () => {
    const renderer = new TimelineRenderer();
    const target = dom.document.createElement("div") as unknown as HTMLElement;
    const item: ConversationItem = { id: "shell", type: "command", command: "x", createdAt: 1, status: "pending", output: "before" };
    renderer.render(target, projectionWith([item]), new Set());
    const controller = renderer.getShellOutput("shell")!;
    expect(controller.metadata.status).toBe("pending");
    renderer.setShellOutputsHidden(true);
    renderer.render(target, projectionWith([{ ...item, status: "completed", output: "after" }]), new Set());
    expect(controller.viewport.textContent).toContain("before");
    renderer.setShellOutputsHidden(false); expect(controller.viewport.textContent).toContain("after");
    renderer.render(target, projectionWith([]), new Set());
    expect(renderer.getShellOutput("shell")).toBeUndefined(); expect(controller.element.parentElement).toBeNull();
    renderer.render(target, projectionWith([item]), new Set());
    renderer.render(target, projectionWith([item], { conversationId: "other" }), new Set());
    expect(renderer.getShellOutput("shell")!.conversationId).toBe("other");
    expect(renderer.getShellOutput("shell")!.inlineHeight).toBe(240);
    renderer.reset();
  });

  test("a pending tool gaining shell input replaces its former generic body once", () => {
    const renderer = new TimelineRenderer();
    const target = dom.document.createElement("div") as unknown as HTMLElement;
    const item: ConversationItem = { id: "shell", type: "tool", name: "bash", createdAt: 1, status: "pending", input: "{}", output: "before" };
    renderer.render(target, projectionWith([item]), new Set());
    renderer.render(target, projectionWith([{ ...item, input: '{"command":"bun test"}', status: "running", output: "current" }]), new Set());
    expect(target.querySelectorAll(".chat-shell-viewport")).toHaveLength(1);
    expect(target.textContent).not.toContain("before");
    expect(target.textContent).toContain("current");
    renderer.reset();
  });
});

function target(): HTMLElement {
  const node = dom.document.createElement("div");
  return node as unknown as HTMLElement;
}

const question: ConversationItem = {
  id: "question:q1",
  type: "question",
  createdAt: 2,
  requestId: "q1",
  status: "pending",
  questions: [{ prompt: "Pick one", header: "Choice", options: [{ label: "a", description: "" }, { label: "b", description: "" }], multiple: false, allowFreeForm: true }],
};

describe("TimelineRenderer", () => {
  test("streaming a delta patches only the assistant node and preserves sibling nodes", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const assistant: ConversationItem = { id: "part:a", type: "assistant_message", createdAt: 1, markdown: "Hello" };
    renderer.render(host, projectionWith([assistant, question]), new Set());

    const questionNode = host.querySelector('[data-chat-item-id="question:q1"]');
    const assistantNode = host.querySelector('[data-chat-item-id="part:a"]');
    const customToggle = host.querySelector<HTMLInputElement>("[data-question-custom-toggle]");
    const customEditor = host.querySelector<HTMLElement>("[data-question-custom-editor]");
    const freeForm = host.querySelector<HTMLInputElement>("[data-question-custom-input]");
    expect(questionNode).not.toBeNull();
    customToggle!.checked = true;
    customEditor!.hidden = false;
    freeForm!.value = "typed answer";

    const dirty = renderer.render(host, projectionWith([{ ...assistant, markdown: "Hello world" }, question]), new Set());

    expect(dirty).toHaveLength(1);
    expect(host.querySelector('[data-chat-item-id="part:a"]')).toBe(assistantNode);
    expect(assistantNode!.textContent).toContain("Hello world");
    expect(host.querySelector('[data-chat-item-id="question:q1"]')).toBe(questionNode);
    expect(host.querySelector<HTMLInputElement>("[data-question-custom-toggle]")!.checked).toBe(true);
    expect(host.querySelector<HTMLElement>("[data-question-custom-editor]")!.hidden).toBe(false);
    expect(host.querySelector<HTMLInputElement>("[data-question-custom-input]")!.value).toBe("typed answer");
  });

  test("keeps the assistant shell stable and adds idempotent code copy only on completion", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const assistant: ConversationItem = {
      id: "part:copy",
      type: "assistant_message",
      createdAt: 1,
      markdown: "Before\n\n```ts\nconst a = 1;\n```\n\n```sh\necho ok\n```",
    };
    renderer.render(host, projectionWith([assistant]), new Set());
    const article = host.querySelector<HTMLElement>(".chat-assistant-message")!;
    const content = article.querySelector<HTMLElement>(".chat-assistant-content")!;
    expect(article.querySelectorAll("[data-chat-copy]")).toHaveLength(0);

    renderer.render(host, projectionWith([assistant], { status: "completed" }), new Set());
    expect(host.querySelector(".chat-assistant-message")).toBe(article);
    expect(article.querySelector(".chat-assistant-content")).toBe(content);
    expect(article.querySelectorAll("[data-chat-copy='answer']")).toHaveLength(0);
    expect(article.querySelectorAll("[data-chat-copy='code']")).toHaveLength(2);
    expect([...article.querySelectorAll("pre > code")].map(code => code.textContent)).toEqual(["const a = 1;\n", "echo ok\n"]);

    renderer.render(host, projectionWith([assistant], { status: "completed" }), new Set());
    expect(article.querySelectorAll("[data-chat-copy]")).toHaveLength(2);
  });

  test("a retry or a compaction keeps a partial response open", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const assistant: ConversationItem = { id: "part:live", type: "assistant_message", createdAt: 1, markdown: "So far\n\n```sh\necho ok\n```" };
    for (const status of ["retrying", "compacting"] as const) {
      renderer.render(host, projectionWith([assistant], { status }), new Set());
      const article = host.querySelector<HTMLElement>(".chat-assistant-message")!;
      expect(article.querySelectorAll("[data-chat-copy]")).toHaveLength(0);
    }
    renderer.render(host, projectionWith([assistant], { status: "completed" }), new Set());
    expect(host.querySelectorAll("[data-chat-copy='code']")).toHaveLength(1);
  });

  test("patches cumulative completed Markdown without adding answer actions", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const assistant: ConversationItem = { id: "part:done", type: "assistant_message", createdAt: 1, completedAt: 2, markdown: "Hello" };
    renderer.render(host, projectionWith([assistant]), new Set());
    const article = host.querySelector<HTMLElement>(".chat-assistant-message")!;
    renderer.render(host, projectionWith([{ ...assistant, markdown: "Hello again" }]), new Set());
    expect(host.querySelector(".chat-assistant-message")).toBe(article);
    expect(article.querySelector("[data-chat-copy='answer']")).toBeNull();
    expect(article.querySelector(".chat-assistant-content")?.textContent).toContain("Hello again");
  });

  test("does not mark a streaming assistant complete when a steer follows it", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const assistant: ConversationItem = { id: "part:steered", type: "assistant_message", createdAt: 1, markdown: "Working" };
    const steer: ConversationItem = { id: "message:steer", type: "user_message", createdAt: 2, text: "Use the smaller approach" };

    renderer.render(host, projectionWith([assistant, steer]), new Set());
    const article = host.querySelector<HTMLElement>('[data-chat-item-id="part:steered"]')!;
    expect(article.dataset.complete).toBe("false");
    expect(article.querySelector("[data-chat-copy='answer']")).toBeNull();

    renderer.render(host, projectionWith([{ ...assistant, markdown: "Working after steer" }, steer]), new Set());
    expect(host.querySelector('[data-chat-item-id="part:steered"]')).toBe(article);
    expect(article.querySelector(".chat-assistant-content")?.textContent).toContain("Working after steer");
    expect(article.querySelector("[data-chat-copy='answer']")).toBeNull();
  });

  test("keeps a prior turn complete while the next turn is active", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const firstAnswer: ConversationItem = { id: "part:first", type: "assistant_message", createdAt: 1, markdown: "First answer\n\n```ts\nconst first = true;\n```" };
    renderer.render(host, projectionWith([firstAnswer], { status: "completed" }), new Set());
    const article = host.querySelector<HTMLElement>('[data-chat-item-id="part:first"]')!;
    const copy = article.querySelector("[data-chat-copy='code']");
    expect(copy).not.toBeNull();
    expect(article.querySelector("[data-chat-copy='answer']")).toBeNull();

    const nextPrompt: ConversationItem = { id: "message:next", type: "user_message", createdAt: 2, text: "Next question" };
    renderer.render(host, projectionWith([firstAnswer, nextPrompt], { status: "sending" }), new Set());
    expect(host.querySelector('[data-chat-item-id="part:first"]')).toBe(article);
    expect(article.dataset.complete).toBe("true");
    expect(article.querySelector("[data-chat-copy='code']")).toBe(copy);
    expect(article.querySelector("[data-chat-copy='answer']")).toBeNull();
  });

  test("renders custom answers as a synthetic peer choice with a separate hidden input", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([question]), new Set());

    const panel = host.querySelector("[data-question-panel]")!;
    const options = [...panel.querySelectorAll(".chat-question-option")];
    const toggle = panel.querySelector<HTMLInputElement>("[data-question-custom-toggle]")!;
    const editor = panel.querySelector<HTMLElement>("[data-question-custom-editor]")!;
    const input = panel.querySelector<HTMLInputElement>("[data-question-custom-input]")!;
    expect(options.map(option => option.textContent?.trim())).toEqual(["a", "b", "Type your own answer"]);
    expect(toggle.type).toBe("radio");
    expect(toggle.name).toBe("q-0");
    expect(editor.hidden).toBe(true);
    expect(input.name).toBe("q-0-custom-text");
    expect(toggle.getAttribute("aria-controls")).toBe(input.id);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  test("uses a checkbox for multi-select custom answers and omits custom UI when disabled", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const multi = {
      ...question,
      questions: [{ ...question.questions[0]!, multiple: true }],
    } satisfies ConversationItem;
    renderer.render(host, projectionWith([multi]), new Set());
    expect(host.querySelector<HTMLInputElement>("[data-question-custom-toggle]")!.type).toBe("checkbox");
    expect(host.querySelectorAll(".chat-question-option")).toHaveLength(3);

    renderer.render(host, projectionWith([{ ...question, questions: [{ ...question.questions[0]!, allowFreeForm: false }] }]), new Set());
    expect(host.querySelector("[data-question-custom-toggle]")).toBeNull();
    expect(host.querySelector("[data-question-custom-input]")).toBeNull();
  });

  test("unchanged items are not touched when a new item is appended", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const first: ConversationItem = { id: "message:1", type: "user_message", createdAt: 1, text: "hi" };
    renderer.render(host, projectionWith([first]), new Set());
    const firstNode = host.querySelector('[data-chat-item-id="message:1"]');

    const dirty = renderer.render(host, projectionWith([first, { id: "part:b", type: "assistant_message", createdAt: 2, markdown: "yo" }]), new Set());

    expect(dirty).toHaveLength(1);
    expect(host.querySelector('[data-chat-item-id="message:1"]')).toBe(firstNode);
    expect(Array.from(host.children).map(child => child.getAttribute("data-chat-item-id"))).toEqual(["message:1", "part:b"]);
  });

  test("prepending older items keeps existing nodes and fixes order", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const recent: ConversationItem = { id: "message:2", type: "user_message", createdAt: 2, text: "recent" };
    // Idle, or the prompt with nothing after it would also earn a working line.
    renderer.render(host, projectionWith([recent], { status: "idle" }), new Set());
    const recentNode = host.querySelector('[data-chat-item-id="message:2"]');

    renderer.render(host, projectionWith([{ id: "message:1", type: "user_message", createdAt: 1, text: "older" }, recent], { status: "idle" }), new Set());

    expect(Array.from(host.children).map(child => child.getAttribute("data-chat-item-id"))).toEqual(["message:1", "message:2"]);
    expect(host.querySelector('[data-chat-item-id="message:2"]')).toBe(recentNode);
  });

  test("renders edit tools as a diff with a file reference", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const tool: ConversationItem = {
      id: "tool:1",
      type: "tool",
      createdAt: 1,
      name: "edit",
      status: "completed",
      input: JSON.stringify({ filePath: "docs/a.md", oldString: "one", newString: "two" }),
    };
    renderer.render(host, projectionWith([tool]), new Set());

    const node = host.querySelector('[data-chat-item-id="tool:1"]')!;
    expect(node.querySelector("summary")!.textContent).toContain("Edit");
    expect(node.querySelector("summary")!.textContent).toContain("docs/a.md");
    expect(node.querySelector(".chat-diff-line.is-del")!.textContent).toBe("- one");
    expect(node.querySelector(".chat-diff-line.is-add")!.textContent).toBe("+ two");
    expect(node.querySelector('button[data-file-ref="docs/a.md"]')).not.toBeNull();
  });

  test("resolving an interaction rebuilds its card", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([question]), new Set());
    expect(host.querySelector("form[data-question-form]")).not.toBeNull();

    renderer.render(host, projectionWith([{ ...question, status: "resolved", outcome: { kind: "answered", answers: [["a"]] } }]), new Set());

    expect(host.querySelector("form[data-question-form]")).toBeNull();
    // The outcome recedes into the summary; the form is gone.
    expect(host.querySelector(".chat-request-trace")!.textContent).toBe("Answered: a");
    expect(host.querySelector("details.chat-request")!.hasAttribute("open")).toBe(false);
    expect(host.querySelector("[data-question-custom-toggle]")).toBeNull();
  });

  test("drafts render, update their label, and disappear when reconciled", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const draft = { requestId: "r1", messageId: "pending:r1", text: "send me" };
    renderer.render(host, projectionWith([], { acceptedDrafts: [draft] }), new Set());
    expect(host.textContent).toContain("Sending…");

    renderer.render(host, projectionWith([], { acceptedDrafts: [{ ...draft, messageId: "m1" }] }), new Set());
    expect(host.textContent).toContain("Delivered");

    renderer.render(host, projectionWith([]), new Set());
    expect(host.querySelector('[data-chat-item-id="draft-r1"]')).toBeNull();
  });

  test("unconfirmed inputs retain their text without claiming sending or delivery", () => {
    const host = target();
    new TimelineRenderer().render(host, projectionWith([], { status: "idle", acceptedDrafts: [{ requestId: "uncertain", messageId: "pending:uncertain", text: "Keep this text", unconfirmed: true }] }), new Set());
    expect(host.textContent).toContain("Keep this text");
    expect(host.textContent).toContain("Acceptance unconfirmed");
    expect(host.textContent).not.toMatch(/Sending|Delivered|Working/);
  });

  test("switching conversations clears the previous timeline", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([{ id: "message:1", type: "user_message", createdAt: 1, text: "hi" }]), new Set());
    renderer.render(host, projectionWith([{ id: "message:9", type: "user_message", createdAt: 1, text: "other" }], { conversationId: "c2" }), new Set());

    expect(host.querySelector('[data-chat-item-id="message:1"]')).toBeNull();
    expect(host.querySelector('[data-chat-item-id="message:9"]')).not.toBeNull();
  });
});


function tool(id: string, status: "running" | "completed" = "completed", name = "read"): ConversationItem {
  return { id: `tool:${id}`, type: "tool", createdAt: 1, name, status, input: JSON.stringify({ filePath: `${id}.ts` }) };
}

describe("activity grouping", () => {
  const user: ConversationItem = { id: "message:u1", type: "user_message", createdAt: 1, text: "go" };
  const answer: ConversationItem = { id: "part:a1", type: "assistant_message", createdAt: 9, markdown: "done" };

  test("a finished run of three or more collapses behind one group line", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([user, tool("a"), tool("b"), tool("c"), answer], { status: "idle" }), new Set());

    expect(Array.from(host.children).map(child => child.getAttribute("data-chat-item-id")))
      .toEqual(["message:u1", "group:tool:a", "part:a1"]);
    const group = host.querySelector('[data-chat-item-id="group:tool:a"]')!;
    expect(group.querySelector(".chat-group-count")!.textContent).toBe("3 steps");
    // Named, not counted: the collapsed line says what the steps acted on.
    expect(group.querySelector(".chat-activity-subject")!.textContent).toBe("Read a.ts · Read b.ts · Read c.ts");
    expect(group.querySelectorAll(".chat-group-items [data-chat-item-id]")).toHaveLength(3);
  });

  test("a usage carrier renders nothing and does not split a finished run", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    // A tool-only message's usage rides an empty assistant_message item; it
    // must feed the context readout without becoming a bubble — and without
    // cutting the run of activities around it into two groups.
    const carrier: ConversationItem = { id: "usage:m1", type: "assistant_message", createdAt: 1, markdown: "", usage: { input: 500 } };
    renderer.render(host, projectionWith([user, tool("a"), carrier, tool("b"), tool("c"), answer], { status: "idle" }), new Set());
    expect(host.querySelector('[data-chat-item-id="usage:m1"]')).toBeNull();
    expect(Array.from(host.children).map(child => child.getAttribute("data-chat-item-id")))
      .toEqual(["message:u1", "group:tool:a", "part:a1"]);
  });

  test("the trailing run of a running turn collapses behind a working line from its first member", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([user, tool("a", "running")], { status: "running" }), new Set(), true, false, Date.now() - 20_000);
    expect(Array.from(host.children).map(child => child.getAttribute("data-chat-item-id"))).toEqual(["message:u1", "group:tool:a"]);
    const group = host.querySelector('[data-chat-item-id="group:tool:a"]')!;
    expect(group.tagName.toLowerCase()).toBe("details");
    expect(group.getAttribute("data-outcome")).toBe("live");
    expect(group.querySelector(".chat-group-dot")).not.toBeNull();
    expect(group.querySelector(".chat-group-count")!.textContent).toBe("Working · 20s");
    expect(group.querySelector(".chat-activity-subject")!.textContent).toBe("Read a.ts");
    expect(group.querySelector('.chat-group-items [data-chat-item-id="tool:a"]')).not.toBeNull();
  });

  test("a run before the tail still needs three finished members", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const talk: ConversationItem = { id: "part:mid", type: "assistant_message", createdAt: 5, markdown: "Let me look" };
    // Two finished steps, then the agent speaks, then one more step: the
    // pair is short of GROUP_MIN and renders flat; only the tail collapses.
    renderer.render(host, projectionWith([user, tool("a"), tool("b"), talk, tool("c", "running")], { status: "running" }), new Set());
    expect(Array.from(host.children).map(child => child.getAttribute("data-chat-item-id")))
      .toEqual(["message:u1", "tool:a", "tool:b", "part:mid", "group:tool:c"]);
  });

  test("a run with an unfinished member before the tail stays flat", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([user, tool("a"), tool("b", "running"), tool("c"), answer], { status: "running" }), new Set());
    expect(host.querySelector(".chat-activity-group")).toBeNull();
  });

  test("a turn with nothing back yet gets the working line with no members", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([user], { status: "running" }), new Set(), true, false, Date.now() - 3_000);
    const line = host.querySelector(".chat-activity-group")!;
    expect(line.classList.contains("is-awaiting")).toBe(true);
    expect(host.lastElementChild).toBe(line);
    // Nothing to open: not a details, no cursor, no body. And not an entry:
    // it carries no item id, so walks over the transcript's items skip it.
    expect(line.tagName.toLowerCase()).toBe("div");
    expect(line.hasAttribute("data-chat-item-id")).toBe(false);
    expect(line.querySelector("summary")).toBeNull();
    expect(line.getAttribute("data-outcome")).toBe("live");
    expect(line.querySelector(".chat-group-count")!.textContent).toBe("Working · 3s");
    expect(line.querySelector(".chat-activity-subject")!.textContent).toBe("");
  });

  test("the working line follows an accepted draft rather than preceding it", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([], { status: "sending", acceptedDrafts: [{ requestId: "r1", messageId: "pending:r1", text: "go" }] }), new Set());
    expect(withoutDays(host).map(child => child.getAttribute("data-chat-item-id") ?? child.className)).toEqual(["draft-r1", "chat-item chat-activity-group is-awaiting"]);
  });

  test("a previous turn's trailing run is not the live tail while the new prompt is only a draft", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    // The last turn ended on three finished tools, and the next prompt has
    // been accepted but not echoed yet. That old run must settle as a
    // finished group — not be re-cast as the work in flight — and the draft
    // gets the one working line, in its awaiting form.
    const draft = { requestId: "r2", messageId: "pending:r2", text: "again" };
    renderer.render(host, projectionWith([user, tool("a"), tool("b"), tool("c")], { status: "sending", acceptedDrafts: [draft] }), new Set(), true, false, Date.now() - 1_000);
    expect(withoutDays(host).map(child => child.getAttribute("data-chat-item-id") ?? child.className))
      .toEqual(["message:u1", "group:tool:a", "draft-r2", "chat-item chat-activity-group is-awaiting"]);
    const working = host.querySelectorAll("[data-working-since]");
    expect(working).toHaveLength(1);
    expect(working[0]!.classList.contains("is-awaiting")).toBe(true);
    const old = host.querySelector('[data-chat-item-id="group:tool:a"]')!;
    expect(old.getAttribute("data-outcome")).toBe("clean");
    expect(old.querySelector(".chat-group-count")!.textContent).toBe("3 steps");
    expect(old.querySelector(".chat-activity-subject")!.textContent).toBe("Read a.ts · Read b.ts · Read c.ts");
  });

  test("a short trailing run before a drafted prompt stays flat", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const draft = { requestId: "r2", messageId: "pending:r2", text: "again" };
    renderer.render(host, projectionWith([user, tool("a"), tool("b")], { status: "sending", acceptedDrafts: [draft] }), new Set());
    expect(withoutDays(host).map(child => child.getAttribute("data-chat-item-id") ?? child.className))
      .toEqual(["message:u1", "tool:a", "tool:b", "draft-r2", "chat-item chat-activity-group is-awaiting"]);
  });

  test("the first step swaps the empty line for a populated one in the same place", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([user], { status: "running" }), new Set());
    expect(host.querySelectorAll(".chat-activity-group")).toHaveLength(1);
    renderer.render(host, projectionWith([user, tool("a", "running")], { status: "running" }), new Set());
    const groups = host.querySelectorAll(".chat-activity-group");
    expect(groups).toHaveLength(1);
    expect(groups[0]!.getAttribute("data-chat-item-id")).toBe("group:tool:a");
    expect(host.lastElementChild).toBe(groups[0]!);
  });

  test("finishing the turn groups the run without losing member nodes", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    // Same item references across renders, as applyChatEvent produces for
    // untouched items — only the conversation status changes.
    const run = [tool("a"), tool("b"), tool("c")];
    renderer.render(host, projectionWith([user, ...run], { status: "running" }), new Set());
    const member = host.querySelector('[data-chat-item-id="tool:b"]');
    const live = host.querySelector('[data-chat-item-id="group:tool:a"]');
    renderer.render(host, projectionWith([user, ...run], { status: "idle" }), new Set());
    const group = host.querySelector('[data-chat-item-id="group:tool:a"]');
    // The working line IS the finished group: same node, settled in place.
    expect(group).toBe(live);
    expect(group!.getAttribute("data-outcome")).toBe("clean");
    expect(group!.querySelector(".chat-group-count")!.textContent).toBe("3 steps");
    expect(group!.querySelector(".chat-activity-subject")!.textContent).toBe("Read a.ts · Read b.ts · Read c.ts");
    expect(group!.querySelector('[data-chat-item-id="tool:b"]')).toBe(member);
  });

  test("a working line the reader opened stays open when the turn finishes", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const run = [tool("a"), tool("b"), tool("c", "running")];
    const expanded = new Set<string>();
    renderer.render(host, projectionWith([user, ...run], { status: "running" }), expanded);
    const group = host.querySelector('[data-chat-item-id="group:tool:a"]')!;
    expect(group.hasAttribute("open")).toBe(false);
    // What the toggle listener does when the reader opens it: the node opens
    // and its id is banked.
    group.setAttribute("open", "");
    expanded.add("group:tool:a");
    renderer.render(host, projectionWith([user, tool("a"), tool("b"), tool("c")], { status: "idle" }), expanded);
    expect(host.querySelector('[data-chat-item-id="group:tool:a"]')).toBe(group);
    expect(group.hasAttribute("open")).toBe(true);
    expect(group.getAttribute("data-outcome")).toBe("clean");
  });

  test("a running member with output is open inside the working line", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const streaming: ConversationItem = { id: "tool:grep", type: "tool", createdAt: 2, name: "grep", status: "running", input: "pattern", output: "line one" };
    renderer.render(host, projectionWith([user, tool("a"), streaming], { status: "running" }), new Set());
    const member = host.querySelector('.chat-activity-group .chat-group-items [data-chat-item-id="tool:grep"]')!;
    expect(member.hasAttribute("open")).toBe(true);
    expect(member.hasAttribute("data-auto-open")).toBe(true);
  });

  test("a live line whose run is too short at settle dissolves back into flat rows", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([user, tool("a"), tool("b", "running")], { status: "running" }), new Set());
    expect(host.querySelector(".chat-activity-group")).not.toBeNull();
    renderer.render(host, projectionWith([user, tool("a"), tool("b"), answer], { status: "idle" }), new Set());
    expect(host.querySelector(".chat-activity-group")).toBeNull();
    expect(Array.from(host.children).map(child => child.getAttribute("data-chat-item-id"))).toEqual(["message:u1", "tool:a", "tool:b", "part:a1"]);
  });

  test("a dissolved group reparents its members back to the top level", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([user, tool("a"), tool("b"), tool("c"), answer], { status: "idle" }), new Set());
    expect(host.querySelector(".chat-activity-group")).not.toBeNull();

    const split: ConversationItem = { id: "part:mid", type: "assistant_message", createdAt: 5, markdown: "between" };
    renderer.render(host, projectionWith([user, tool("a"), tool("b"), split, tool("c"), answer], { status: "idle" }), new Set());

    expect(host.querySelector(".chat-activity-group")).toBeNull();
    expect(Array.from(host.children).map(child => child.getAttribute("data-chat-item-id")))
      .toEqual(["message:u1", "tool:a", "tool:b", "part:mid", "tool:c", "part:a1"]);
  });

  test("a persisted expansion renders the group open", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([user, tool("a"), tool("b"), tool("c"), answer], { status: "idle" }), new Set(["group:tool:a"]));
    expect(host.querySelector('[data-chat-item-id="group:tool:a"]')!.hasAttribute("open")).toBe(true);
  });

  // OpenCode reports every touched path as a file-change row — one per file
  // on each message's snapshot, one per output path of an edit — so an edit
  // turn arrives as read · edit · update · read · edit · update. The rows
  // are activity: they join the run around them instead of ending it.
  describe("file-change rows", () => {
    const changed = (path: string, operation: "create" | "update" | "delete" = "update"): ConversationItem => ({ id: `file:${path}`, type: "file_change", createdAt: 1, path, operation });
    const edit = (path: string, status: "running" | "completed" = "completed"): ConversationItem => ({ id: `tool:edit:${path}`, type: "tool", createdAt: 1, name: "edit", status, input: JSON.stringify({ filePath: path, oldString: "a", newString: "b" }) });
    const ids = (host: HTMLElement) => Array.from(host.children).map(child => child.getAttribute("data-chat-item-id"));

    test("a file-change row joins the finished run around it", () => {
      const renderer = new TimelineRenderer();
      const host = target();
      renderer.render(host, projectionWith([user, tool("a"), changed("a.ts"), tool("b"), tool("c"), answer], { status: "idle" }), new Set());
      expect(ids(host)).toEqual(["message:u1", "group:tool:a", "part:a1"]);
      const group = host.querySelector('[data-chat-item-id="group:tool:a"]')!;
      expect(group.querySelector(".chat-group-count")!.textContent).toBe("4 steps");
      expect(group.getAttribute("data-outcome")).toBe("clean");
      expect(group.querySelector(".chat-group-outcome")!.textContent).toBe("");
      expect(Array.from(group.querySelectorAll(".chat-group-items > [data-chat-item-id]")).map(node => node.getAttribute("data-chat-item-id")))
        .toEqual(["tool:a", "file:a.ts", "tool:b", "tool:c"]);
      expect(group.querySelector('.chat-group-items .chat-file-change[data-chat-item-id="file:a.ts"]')).not.toBeNull();
    });

    test("a file-change row stays inside the working line", () => {
      const renderer = new TimelineRenderer();
      const host = target();
      renderer.render(host, projectionWith([user, edit("a.ts"), changed("a.ts"), tool("b", "running")], { status: "running" }), new Set(), true, false, Date.now() - 5_000);
      expect(ids(host)).toEqual(["message:u1", "group:tool:edit:a.ts"]);
      const line = host.querySelector(".chat-activity-group")!;
      expect(line.getAttribute("data-outcome")).toBe("live");
      // The step in flight, not the file the last Edit wrote.
      expect(line.querySelector(".chat-activity-subject")!.textContent).toBe("Read b.ts");
      expect(line.querySelectorAll(".chat-group-items > [data-chat-item-id]")).toHaveLength(3);
    });

    test("a lone file-change row renders flat", () => {
      const renderer = new TimelineRenderer();
      const host = target();
      const first: ConversationItem = { id: "part:a0", type: "assistant_message", createdAt: 2, markdown: "Saved." };
      renderer.render(host, projectionWith([user, first, changed("a.ts"), answer], { status: "idle" }), new Set());
      expect(host.querySelector(".chat-activity-group")).toBeNull();
      expect(ids(host)).toEqual(["message:u1", "part:a0", "file:a.ts", "part:a1"]);
      expect(host.querySelector(':scope > .chat-file-change[data-chat-item-id="file:a.ts"]')).not.toBeNull();
    });

    test("the row says the word its summary counts it under", () => {
      const renderer = new TimelineRenderer();
      const host = target();
      // Flat and as a member, the row reads "Updated a.ts" — the summary's
      // word, never the raw operation name.
      renderer.render(host, projectionWith([user, changed("a.ts"), answer, changed("b.ts", "create"), changed("c.ts"), changed("d.ts", "delete")], { status: "idle" }), new Set());
      const flat = host.querySelector(':scope > .chat-file-change[data-chat-item-id="file:a.ts"]')!;
      expect(flat.textContent!.replace(/\s+/g, " ").trim()).toBe("Updated a.ts");
      const members = Array.from(host.querySelectorAll(".chat-group-items .chat-file-change")).map(node => node.textContent!.replace(/\s+/g, " ").trim());
      expect(members).toEqual(["Created b.ts", "Updated c.ts", "Deleted d.ts"]);
      expect(host.querySelector(".chat-activity-subject")!.textContent).toBe("Created · Updated · Deleted");
    });

    test("the summary counts file changes after the steps it names", () => {
      const renderer = new TimelineRenderer();
      const host = target();
      renderer.render(host, projectionWith([user, edit("foo.ts"), changed("foo.ts"), edit("bar.ts"), changed("bar.ts"), tool("baz"), answer], { status: "idle" }), new Set());
      const group = host.querySelector(".chat-activity-group")!;
      // The named slots go to the tools; "Updated foo.ts" would name the file
      // the Edit before it already named.
      expect(group.querySelector(".chat-activity-subject")!.textContent).toBe("Edit foo.ts · Edit bar.ts · Read baz.ts · Updated ×2");
      expect(group.querySelector(".chat-group-count")!.textContent).toBe("5 steps");
    });

    test("the summary names each operation", () => {
      const renderer = new TimelineRenderer();
      const host = target();
      renderer.render(host, projectionWith([user, changed("a.ts", "create"), changed("b.ts"), changed("c.ts", "delete"), answer], { status: "idle" }), new Set());
      const group = host.querySelector(".chat-activity-group")!;
      expect(ids(host)).toEqual(["message:u1", "group:file:a.ts", "part:a1"]);
      expect(group.querySelector(".chat-activity-subject")!.textContent).toBe("Created · Updated · Deleted");
      renderer.render(host, projectionWith([user, changed("a.ts"), changed("b.ts"), changed("c.ts"), answer], { status: "idle" }), new Set());
      expect(host.querySelector(".chat-activity-subject")!.textContent).toBe("Updated ×3");
    });

    test("the working line names the last step, not the file row after it", () => {
      const renderer = new TimelineRenderer();
      const host = target();
      renderer.render(host, projectionWith([user, edit("a.ts"), changed("a.ts")], { status: "running" }), new Set(), true, false, Date.now() - 5_000);
      expect(host.querySelector(".chat-activity-subject")!.textContent).toBe("Edit a.ts");
      // A tail of nothing but file rows has only a file row to name.
      renderer.render(host, projectionWith([user, changed("a.ts"), changed("b.ts")], { status: "running" }), new Set(), true, false, Date.now() - 5_000);
      expect(host.querySelector(".chat-activity-subject")!.textContent).toBe("Updated b.ts");
    });
  });
});

describe("awaiting the first response", () => {
  const user: ConversationItem = { id: "message:u1", type: "user_message", createdAt: 1, text: "go" };

  test("a prompt followed only by data carriers still counts as awaiting", () => {
    const items: ConversationItem[] = [
      user,
      { id: "status:0", type: "turn_status", createdAt: 2, status: "completed" },
      { id: "context:report:1", type: "context_report", createdAt: 3, total: 9_697 },
      { id: "compaction:1", type: "compaction", createdAt: 4, trigger: "auto" },
      { id: "usage:m1", type: "assistant_message", createdAt: 5, markdown: "", usage: { input: 500 } },
    ];
    expect(awaitingFirstResponse(items, "running")).toBe(true);
    expect(awaitingFirstResponse(items, "retrying")).toBe(true);
  });

  test("anything the agent shows ends the wait, and a settled conversation never waits", () => {
    expect(awaitingFirstResponse([user, { id: "part:r", type: "reasoning", createdAt: 2, text: "", status: "running" }], "running")).toBe(false);
    expect(awaitingFirstResponse([user, { id: "part:a", type: "assistant_message", createdAt: 2, markdown: "Hi" }], "running")).toBe(false);
    expect(awaitingFirstResponse([user], "idle")).toBe(false);
    expect(awaitingFirstResponse([user], "background")).toBe(false);
    expect(awaitingFirstResponse([], "running")).toBe(false);
  });

  test("an accepted draft is a prompt the agent has, before it is in history", () => {
    expect(awaitingFirstResponse([], "sending", true)).toBe(true);
  });
});

describe("the working line names the step in flight", () => {
  const user: ConversationItem = { id: "message:u1", type: "user_message", createdAt: 1, text: "go" };
  const thinking: ConversationItem = { id: "part:r", type: "reasoning", createdAt: 2, text: "hmm", status: "running" };
  const bash = (id: string, status: "running" | "completed" | "failed"): ConversationItem => ({ id, type: "tool", createdAt: 3, name: "Bash", status, input: JSON.stringify({ command: "ls -la" }) });
  const line = (host: HTMLElement) => host.querySelector(".chat-activity-group")!;

  test("with a subject: the tool and what it acts on", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([user, tool("a"), bash("tool:sh", "running")], { status: "running" }), new Set());
    expect(line(host).querySelector(".chat-activity-subject")!.textContent).toBe("Bash ls -la");
  });

  test("without a subject: the bare kind", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([user, tool("a"), thinking], { status: "running" }), new Set());
    expect(line(host).querySelector(".chat-activity-subject")!.textContent).toBe("Thinking");
  });

  test("between steps, the last member rather than a blank", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([user, tool("a"), bash("tool:sh", "completed")], { status: "running" }), new Set());
    expect(line(host).querySelector(".chat-activity-subject")!.textContent).toBe("Bash ls -la");
  });

  test("the elapsed clock reads seconds, then minutes and seconds, and starts at zero", () => {
    expect(formatElapsed(0)).toBe("0s");
    expect(formatElapsed(400)).toBe("0s");
    expect(formatElapsed(12_400)).toBe("12s");
    expect(formatElapsed(65_000)).toBe("1m 5s");
    expect(workingLabel(20_000)).toBe("Working · 20s");
    expect(workingLabel(undefined)).toBe("Working");
  });

  test("the line carries the turn's clock so the surface can tick it between renders", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([user, thinking], { status: "running" }), new Set(), true, false, 1_000);
    expect(line(host).getAttribute("data-working-since")).toBe("1000");
    renderer.render(host, projectionWith([user, thinking], { status: "running" }), new Set());
    expect(line(host).hasAttribute("data-working-since")).toBe(false);
    expect(line(host).querySelector(".chat-group-count")!.textContent).toBe("Working");
  });
});

describe("a group line's status dot", () => {
  const user: ConversationItem = { id: "message:u1", type: "user_message", createdAt: 1, text: "go" };
  const failed: ConversationItem = { id: "tool:bad", type: "tool", createdAt: 2, name: "read", status: "failed", input: JSON.stringify({ filePath: "missing.ts" }), error: "ENOENT" };
  const outcome = (host: HTMLElement) => host.querySelector(".chat-activity-group")!.getAttribute("data-outcome");
  // The words beside the dot: the outcome for a reader who cannot see its
  // colour — a screen reader, or eyes that do not tell red from grey.
  const worded = (host: HTMLElement) => host.querySelector(".chat-activity-group .chat-group-outcome")!.textContent;

  test("a finished group whose every step succeeded is clean, and says nothing more", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([user, tool("a"), tool("b"), tool("c")], { status: "idle" }), new Set());
    expect(outcome(host)).toBe("clean");
    expect(worded(host)).toBe("");
    // The dot is decoration; the summary's words carry everything a reader needs.
    expect(host.querySelector(".chat-activity-group .chat-group-dot")!.getAttribute("aria-hidden")).toBe("true");
    expect(host.querySelector(".chat-activity-group > summary")!.textContent).toBe("3 stepsRead a.ts · Read b.ts · Read c.ts");
  });

  test("a finished group with one failed step is failed, in words as well as colour", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([user, tool("a"), failed, tool("c")], { status: "idle" }), new Set());
    expect(outcome(host)).toBe("failed");
    expect(worded(host)).toBe("1 failed");
    expect(host.querySelector(".chat-activity-group .chat-group-count")!.textContent).toBe("3 steps");
  });

  test("the failed count counts every failed step", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const other: ConversationItem = { ...failed, id: "tool:worse" };
    renderer.render(host, projectionWith([user, failed, tool("b"), other], { status: "idle" }), new Set());
    expect(worded(host)).toBe("2 failed");
  });

  test("a live group reddens the moment a member fails, while still working", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([user, tool("a"), tool("b", "running")], { status: "running" }), new Set());
    expect(outcome(host)).toBe("live");
    expect(worded(host)).toBe("");
    renderer.render(host, projectionWith([user, tool("a"), failed, tool("c", "running")], { status: "running" }), new Set());
    expect(outcome(host)).toBe("failed");
    expect(worded(host)).toBe("1 failed");
    expect(host.querySelector(".chat-activity-group .chat-group-count")!.textContent).toBe("Working");
  });

  test("the awaiting line has the failed slot, empty", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([user], { status: "running" }), new Set());
    expect(outcome(host)).toBe("live");
    expect(worded(host)).toBe("");
  });
});

describe("presentation details", () => {
  test("reasoning reads Thinking while streaming and Thought with its time once done", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([{ id: "part:r", type: "reasoning", createdAt: 1, text: "hmm", status: "running" }], { status: "running" }), new Set());
    expect(host.querySelector("summary")!.textContent).toContain("Thinking");
    renderer.render(host, projectionWith([{ id: "part:r", type: "reasoning", createdAt: 1, text: "hmm", status: "completed", durationMs: 7_000 }], { status: "idle" }), new Set());
    expect(host.querySelector("summary")!.textContent).toContain("Thought for 7s");
  });

  test("finished reasoning without provider timing reads Thought, not Thinking", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([{ id: "part:r", type: "reasoning", createdAt: 1, text: "hmm", status: "completed" }], { status: "idle" }), new Set());
    const summary = host.querySelector("summary")!.textContent!;
    expect(summary).toContain("Thought");
    expect(summary).not.toContain("Thinking");
  });

  test("a finished turn reports how long it worked", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([
      { id: "message:u1", type: "user_message", createdAt: 1_000, text: "go" },
      { id: "status:1", type: "turn_status", createdAt: 8_000, status: "completed" },
    ], { status: "idle" }), new Set());
    expect(host.textContent).toContain("worked 7s");
  });

  describe("the queue dock under steering (opencode-v2-steering D10)", () => {
    test("only token-eligible unknown admissions offer local discard, never withdrawal retry or resend", () => {
      const { document } = parseHTML("<div id='host'></div>");
      const host = document.querySelector<HTMLElement>("#host")!;
      const unknown = { id: "unknown", text: "Keep text", queuedAt: 1, delivery: "steer" as const, unconfirmed: true as const, admissionUncertaintyId: "opaque-1" };
      const dock = new QueueDockRenderer();
      const context = { steering: true, sendNow: true, running: false, isCommand: () => false };
      dock.render(host, [unknown, { ...unknown, id: "resume", admissionUncertaintyId: undefined }], context);
      expect([...host.querySelectorAll("button")].map(button => button.textContent)).toEqual(["Discard local record"]);
      expect(host.querySelector('[data-queue-discard="unknown"]')).not.toBeNull();
      dock.render(host, [{ ...unknown, delivery: "queue" }], context);
      expect(host.querySelector('[data-queue-discard="unknown"]')).not.toBeNull();
      dock.render(host, [unknown], { ...context, pendingActions: new Set(["unknown"]) });
      expect(host.querySelector<HTMLButtonElement>("button")!.disabled).toBe(true);
      dock.render(host, [unknown], { ...context, withdrawalRetries: new Set(["unknown"]) });
      expect([...host.querySelectorAll("button")].map(button => button.textContent)).toEqual(["Retry withdrawal"]);
    });
    test("unconfirmed entries expose no resend/edit/remove or batch resume action", () => {
      const host = target();
      new QueueDockRenderer().render(host, [{ id: "uncertain", text: "Keep text", queuedAt: 1, delivery: "steer", paused: true, unconfirmed: true }], { steering: true, sendNow: true, running: false, isCommand: () => false });
      expect(host.textContent).toContain("Outcome unconfirmed");
      expect(host.querySelectorAll("button")).toHaveLength(0);
    });
    test("only scoped withdrawal uncertainty offers a cancellation retry, disabled during an action", () => {
      const host = target();
      const dock = new QueueDockRenderer();
      const entries = [{ id: "withdrawal", text: "Keep text", queuedAt: 1, delivery: "steer" as const, unconfirmed: true as const }, { id: "primary", text: "Admission unknown", queuedAt: 2, delivery: "steer" as const, unconfirmed: true as const }];
      const context = { steering: true, sendNow: true, running: false, isCommand: () => false, withdrawalRetries: new Set(["withdrawal"]) };
      dock.render(host, entries, context);
      expect([...host.querySelectorAll("button")].map(button => button.textContent)).toEqual(["Retry withdrawal"]);
      expect(host.querySelector<HTMLButtonElement>("button")!.disabled).toBe(false);
      dock.render(host, entries, { ...context, pendingActions: new Set(["withdrawal"]) });
      expect(host.querySelector<HTMLButtonElement>("button")!.disabled).toBe(true);
    });
    const queued = (overrides: Partial<import("./types").QueuedMessage> & { id: string }): import("./types").QueuedMessage => ({ text: overrides.id, queuedAt: 1, delivery: "queue", ...overrides });
    const steering = { steering: true, sendNow: true, running: true, isCommand: (text: string) => text.startsWith("/") };
    const actions = (node: Element) => [...node.querySelectorAll("button")].map(button => button.textContent?.trim());

    test("duplicate text and image-only actions have stable human-readable discriminators", () => {
      const host = target();
      const dock = new QueueDockRenderer();
      const entries = [queued({ id: "first", text: "Same prompt" }), queued({ id: "second", text: "Same prompt" }), queued({ id: "image-a", text: "" }), queued({ id: "image-b", text: "" })];
      dock.render(host, entries, steering);
      const labels = () => [...host.querySelectorAll("[data-queue-remove]")].map(node => node.getAttribute("aria-label"));
      expect(labels()).toEqual(["Remove “Same prompt”, pending message 1", "Remove “Same prompt”, pending message 2", "Remove “Image attachment”, pending message 3", "Remove “Image attachment”, pending message 4"]);
      dock.render(host, [entries[3]!, entries[1]!], steering);
      expect(labels()).toEqual(["Remove “Image attachment”, pending message 4", "Remove “Same prompt”, pending message 2"]);
    });

    for (const text of ["Same prompt", ""]) for (const gap of [false, true]) test(`pending submission numbers survive native delivery-ID changes${gap ? " and empty withdrawal snapshots" : ""} for ${text ? "duplicate text" : "image-only input"}`, () => {
      const host = target();
      const dock = new QueueDockRenderer();
      const first = queued({ id: "native-first", submissionId: "original-first", requestId: "shared-request", queuedAt: 1, text });
      const second = queued({ ...first, id: "native-second", submissionId: "original-second" });
      const numbers = () => [...host.querySelectorAll("[data-queue-remove]")].map(node => node.getAttribute("aria-label")?.match(/pending message (\d+)/)?.[1]);
      dock.render(host, [first, second], steering);
      expect(numbers()).toEqual(["1", "2"]);
      if (gap) dock.render(host, [], steering);
      const held = { ...first, id: "fresh-held" };
      dock.render(host, [second, held], steering);
      expect(numbers()).toEqual(["2", "1"]);
      expect(host.querySelector('[data-queue-remove="native-first"]')).toBeNull();
      expect(host.querySelector('[data-queue-steer="fresh-held"]')).not.toBeNull();
      if (gap) dock.render(host, [], steering);
      const steered = { ...first, id: "fresh-steer", delivery: "steer" as const };
      dock.render(host, [steered], steering);
      expect(numbers()).toEqual(["1"]);
      expect(host.querySelector('[data-queue-queue="fresh-steer"]')).not.toBeNull();
      expect(host.querySelectorAll(".chat-queued-message")).toHaveLength(1);
    });

    test("pending numbering rejects client tuples and duplicate logical IDs as identity authority", () => {
      const host = target();
      const dock = new QueueDockRenderer();
      const entries = ["one", "two", "three", "four"].map(id => queued({ id, text: "", requestId: "shared", queuedAt: 1, ...(id === "one" || id === "two" ? { submissionId: "unexpected-collision" } : {}) }));
      const number = (id: string) => host.querySelector(`[data-queue-remove="${id}"]`)?.getAttribute("aria-label")?.match(/pending message (\d+)/)?.[1];
      dock.render(host, entries, steering);
      expect(entries.map(entry => number(entry.id))).toEqual(["1", "2", "3", "4"]);
      dock.render(host, [...entries].reverse(), steering);
      expect(entries.map(entry => number(entry.id))).toEqual(["1", "2", "3", "4"]);
      expect(host.querySelectorAll(".chat-queued-message")).toHaveLength(4);
      dock.render(host, [], steering);
      // Unknown recovered handles cannot be matched by request ID, time,
      // image/text content, or an absent logical identity.
      dock.render(host, [queued({ id: "unknown-recovered", text: "", requestId: "shared", queuedAt: 1 })], steering);
      expect(number("unknown-recovered")).toBe("5");
    });

    test("pending numbering retains live entries plus only 64 recent transitions without retaining absent DOM", () => {
      const host = target();
      const dock = new QueueDockRenderer();
      const live = queued({ id: "live", submissionId: "live-submission", text: "" });
      const metadata = dock as unknown as { pendingNumbers: Map<string, unknown>; entries: Map<string, unknown> };
      for (let index = 0; index < 100; index++) {
        dock.render(host, [live, queued({ id: `transient-${index}`, submissionId: `submission-${index}`, text: "" })], steering);
        expect(host.querySelector('[data-queue-remove="live"]')?.getAttribute("aria-label")).toContain("pending message 1");
        expect(metadata.pendingNumbers.size).toBeLessThanOrEqual(66);
        expect(metadata.entries.size).toBe(2);
        expect(host.querySelectorAll(".chat-queued-message")).toHaveLength(2);
      }
      dock.render(host, [], steering);
      expect(metadata.pendingNumbers.size).toBe(64);
      expect(metadata.entries.size).toBe(0);
      expect(host.querySelectorAll(".chat-queued-message")).toHaveLength(0);
      dock.render(host, [{ ...live, id: "live-native-after-gap" }, queued({ id: "transient-0", submissionId: "submission-0", text: "" })], steering);
      expect(host.querySelector('[data-queue-remove="live-native-after-gap"]')?.getAttribute("aria-label")).toContain("pending message 1");
      expect(host.querySelector('[data-queue-remove="transient-0"]')?.getAttribute("aria-label")).not.toContain("pending message 2");
    });

    test("reset ends conversation numbering and removes stale native action targets", () => {
      const host = target();
      const dock = new QueueDockRenderer();
      dock.render(host, [queued({ id: "old-native", submissionId: "same-opaque-value", text: "" })], steering);
      dock.reset();
      dock.render(host, [queued({ id: "new-conversation-native", submissionId: "same-opaque-value", text: "" })], steering);
      expect(host.querySelector('[data-queue-remove="old-native"]')).toBeNull();
      expect(host.querySelector('[data-queue-remove="new-conversation-native"]')?.getAttribute("aria-label")).toContain("pending message 1");
      expect(host.querySelectorAll(".chat-queued-message")).toHaveLength(1);
    });

    test("conversation boundaries reset numbering even through empty renders and omitted legacy scope", () => {
      const host = target();
      const dock = new QueueDockRenderer();
      const first = queued({ id: "native-one", submissionId: "opaque-one", text: "" });
      const second = queued({ id: "native-two", submissionId: "opaque-two", text: "" });
      const number = (id: string) => host.querySelector(`[data-queue-remove="${id}"]`)?.getAttribute("aria-label")?.match(/pending message (\d+)/)?.[1];
      dock.render(host, [first, second], { ...steering, conversationId: "one" });
      expect(number(second.id)).toBe("2");
      // An empty render in the same conversation is a transition gap, not
      // a reset; a different conversation, even empty, is a hard boundary.
      dock.render(host, [], { ...steering, conversationId: "one" });
      dock.render(host, [second], { ...steering, conversationId: "one" });
      expect(number(second.id)).toBe("2");
      dock.render(host, [], { ...steering, conversationId: "two" });
      dock.render(host, [second], { ...steering, conversationId: "two" });
      expect(number(second.id)).toBe("1");
      expect(host.querySelector('[data-queue-remove="native-one"]') === null).toBe(true);
      dock.render(host, [second, first], { ...steering, conversationId: "two" });
      expect(number(first.id)).toBe("2");
      dock.render(host, [], { ...steering, conversationId: null });
      dock.render(host, [first], { ...steering, conversationId: "two" });
      expect(number(first.id)).toBe("1");
      dock.render(host, [first, second], { ...steering, conversationId: "two" });
      // Older callers remain unscoped, but cannot inherit the last explicit
      // conversation's identities when they omit the new context field.
      dock.render(host, [second], steering);
      expect(number(second.id)).toBe("1");
      dock.render(host, [second, first], steering);
      expect(number(first.id)).toBe("2");
      dock.render(host, [first], { ...steering, conversationId: "one" });
      expect(number(first.id)).toBe("1");
      expect(host.querySelectorAll(".chat-queued-message")).toHaveLength(1);
    });

    test("dock counts pending deliveries and offers one contextual paused batch action", () => {
      const host = target();
      new QueueDockRenderer().render(host, [queued({ id: "a", text: "First", delivery: "steer", paused: true }), queued({ id: "b", text: "Second", delivery: "steer", paused: true }), queued({ id: "c", text: "Later" })], steering);
      expect(host.querySelector(".chat-queue-header")?.textContent).toContain("3 pending · 2 steers · 1 queued");
      expect(host.querySelectorAll("[data-queue-send-now]")).toHaveLength(1);
      expect(host.querySelector("[data-queue-send-now]")?.textContent).toBe("Send 2 paused steers now");
      expect(host.querySelector('[data-queue-remove="a"]')?.getAttribute("aria-label")).toBe("Remove “First”");
      expect(host.querySelector('[data-chat-queued-id="a"] .chat-queued-badge')?.textContent).toBe("Steer");
      expect(host.querySelector('[data-chat-queued-id="a"] .chat-queued-paused')?.textContent).toBe("Paused");
      expect(host.querySelector('[data-chat-queued-id="c"]')?.textContent).toContain("After this turn");
    });

    test("compact pending counts omit redundant totals and zero delivery categories", () => {
      const host = target();
      const dock = new QueueDockRenderer();
      dock.render(host, [queued({ id: "a", text: "Later" })], { ...steering, compactOpen: false });
      expect(host.querySelector("[data-pending-toggle]")?.textContent).toBe("1 queued");
      dock.render(host, [queued({ id: "b", text: "Next", delivery: "steer" })], { ...steering, compactOpen: true });
      expect(host.querySelector("[data-pending-toggle]")?.textContent).toBe("1 steer");
      dock.render(host, [queued({ id: "a", text: "Later" }), queued({ id: "b", text: "Next", delivery: "steer" })], { ...steering, compactOpen: true });
      expect(host.querySelector("[data-pending-toggle]")?.textContent).toBe("1 steer · 1 queued");
    });

    test("queue updates retain their own content pane, keyed controls and scroll intent", () => {
      const host = target();
      const dock = new QueueDockRenderer();
      const first = queued({ id: "first", text: "Keep my reading position" });
      dock.render(host, [first], { ...steering, compactOpen: true });
      const content = host.querySelector<HTMLElement>(".chat-queue-content")!;
      const header = host.querySelector(".chat-queue-header");
      const remove = content.querySelector<HTMLElement>("[data-queue-remove]")!;
      content.scrollTop = 123;
      host.scrollTop = 0;
      dock.render(host, [first, queued({ id: "second", text: "A new pending message" })], { ...steering, compactOpen: true });
      expect(host.querySelector(".chat-queue-content")).toBe(content);
      expect(host.querySelector(".chat-queue-header")).toBe(header);
      expect(content.querySelector("[data-queue-remove]")).toBe(remove);
      expect(header?.parentElement).toBe(host);
      expect(content.contains(header)).toBe(false);
      expect(content.scrollTop).toBe(123);
      expect(host.scrollTop).toBe(0);
    });

    test("remote duplicate arrival, reorder and removal patch the original card and action nodes", () => {
      const host = target();
      const dock = new QueueDockRenderer();
      const first = queued({ id: "first", text: "Same pending" });
      const second = queued({ id: "remote", text: first.text });
      dock.render(host, [first], { ...steering, compactOpen: true });
      const card = host.querySelector('[data-chat-queued-id="first"]')!;
      const remove = card.querySelector<HTMLButtonElement>("[data-queue-remove]")!;
      const edit = card.querySelector("[data-queue-edit]");
      const steer = card.querySelector("[data-queue-steer]");
      remove.disabled = true; // handler-local lock, not yet in the snapshot
      for (const entries of [[first, second], [second, { ...first, paused: true as const }], [first]]) {
        dock.render(host, entries, { ...steering, compactOpen: true });
        expect(host.querySelector('[data-chat-queued-id="first"]')).toBe(card);
        expect(card.querySelector("[data-queue-remove]")).toBe(remove);
        expect(card.querySelector("[data-queue-edit]")).toBe(edit);
        expect(card.querySelector("[data-queue-steer]")).toBe(steer);
        expect(remove.disabled).toBe(true);
        expect(remove.getAttribute("aria-label")).toContain("pending message 1");
      }
      dock.render(host, [{ ...first, unconfirmed: true }], { ...steering, withdrawalRetries: new Set([first.id]), pendingActions: new Set([first.id]) });
      expect(card.querySelector("[data-queue-remove]")).toBe(remove);
      expect(remove.textContent).toBe("Retry withdrawal");
      expect(remove.disabled).toBe(true);
      expect(card.querySelector("[data-queue-edit]")).toBeNull();
      expect(card.querySelector("[data-queue-steer]")).toBeNull();
      dock.render(host, [{ ...first, unconfirmed: true }], steering);
      expect(card.querySelectorAll("button")).toHaveLength(0);
    });

    test("action changes retain surviving native controls, apply locks and retire converted native IDs", () => {
      const host = target();
      const dock = new QueueDockRenderer();
      const first = queued({ id: "native-first", submissionId: "submission", text: "Keep this" });
      dock.render(host, [first], steering);
      const card = host.querySelector("article")!;
      const remove = card.querySelector<HTMLButtonElement>("[data-queue-remove]")!;
      const edit = card.querySelector("[data-queue-edit]");
      const steer = card.querySelector("[data-queue-steer]");
      dock.render(host, [{ ...first, paused: true }], { ...steering, running: false, pendingActions: new Set([first.id]) });
      expect(host.querySelector("article")).toBe(card);
      expect(card.querySelector("[data-queue-remove]")).toBe(remove);
      expect(card.querySelector("[data-queue-edit]")).toBe(edit);
      expect(card.contains(steer)).toBe(false);
      expect(card.querySelector("[data-queue-send-now]")).not.toBeNull();
      expect(remove.disabled).toBe(true);
      dock.render(host, [first], { ...steering, running: false });
      expect(remove.disabled).toBe(false);
      dock.render(host, [{ ...first, id: "native-converted", delivery: "steer" }], steering);
      expect(host.contains(card)).toBe(false);
      expect(host.querySelector('[data-queue-remove="native-first"]')).toBeNull();
      expect(host.querySelector('[data-queue-queue="native-converted"]')).not.toBeNull();
      expect(host.querySelector('[data-queue-remove="native-converted"]')).not.toBe(remove);
    });

    test("card patches preserve decorated attachment lifecycle until attachment content changes", () => {
      const host = target();
      const dock = new QueueDockRenderer();
      const entry = queued({ id: "image", text: "Before", attachments: [{ id: "image/id", name: '<unsafe>.png', mimeType: "image/png" }] });
      dock.render(host, [entry], steering);
      const view = host.querySelector<HTMLButtonElement>("[data-attachment-view]")!;
      // The recorded type travels with the thumbnail, for the viewer to read.
      expect(view.getAttribute("data-attachment-view-type")).toBe("image/png");
      const image = host.querySelector("img")!;
      image.dispatchEvent(new dom.window.Event("error"));
      expect(view.disabled).toBe(true);
      expect(host.querySelector("img")).toBeNull();
      dock.render(host, [{ ...entry, text: "After <script>unsafe</script>", paused: true }], steering);
      expect(host.querySelector(".chat-attachment-view")).toBe(view);
      expect(view.disabled).toBe(true);
      expect(host.querySelector("img")).toBeNull();
      expect(host.querySelector("article > p")?.textContent).toBe("After <script>unsafe</script>");
      expect(host.querySelector("script")).toBeNull();
      dock.render(host, [{ ...entry, attachments: [{ ...entry.attachments![0]!, id: "replacement" }] }], steering);
      expect(host.querySelector(".chat-attachment-view")).not.toBe(view);
      const replacement = host.querySelector("img")!;
      expect(replacement.getAttribute("src")).toContain("/replacement");
      replacement.dispatchEvent(new dom.window.Event("error"));
      expect(host.querySelector("img")).toBeNull();
    });

    test("action names give a quoted message's typed words, never its quote text", () => {
      const host = target();
      const quote = formatQuote({ path: "docs/a.md", lines: { start: 2, end: 2 }, elementPath: "p", text: "Alpha" });
      new QueueDockRenderer().render(host, [queued({ id: "typed", text: quotedPrompt("Look", [quote]) }), queued({ id: "one", text: quotedPrompt("", [quote]) }), queued({ id: "two", text: quotedPrompt("", [quote, quote]) })], steering);
      expect([...host.querySelectorAll("[data-queue-remove]")].map(node => node.getAttribute("aria-label"))).toEqual(["Remove “Look”", "Remove “1 quote”", "Remove “2 quotes”"]);
    });

    test("quote-only messages with the same name are told apart by number", () => {
      const host = target();
      const quote = (text: string) => formatQuote({ path: "docs/a.md", lines: { start: 2, end: 2 }, elementPath: "p", text });
      new QueueDockRenderer().render(host, [queued({ id: "a", text: quotedPrompt("", [quote("Alpha")]) }), queued({ id: "b", text: quotedPrompt("", [quote("Beta")]) })], steering);
      expect([...host.querySelectorAll("[data-queue-remove]")].map(node => node.getAttribute("aria-label"))).toEqual(["Remove “1 quote”, pending message 1", "Remove “1 quote”, pending message 2"]);
    });

    test("card patches add, update and remove quote chips, keeping typed text before them", () => {
      const host = target();
      const dock = new QueueDockRenderer();
      const first = formatQuote({ path: "docs/a.md", lines: { start: 2, end: 2 }, elementPath: "p", text: "Alpha" });
      const second = formatQuote({ path: "docs/b.md", lines: { start: 5, end: 5 }, elementPath: "h2", text: "Beta" });
      const entry = queued({ id: "quoted", text: quotedPrompt("", [first]) });
      dock.render(host, [entry], steering);
      const card = host.querySelector("article")!;
      const chips = () => [...card.querySelectorAll(QUOTE_CHIP_SELECTOR)].map(chip => readQuoteChip(chip));
      const order = () => [...card.children].map(child => child.tagName === "P" ? "p" : child.className);
      expect(chips()).toEqual([first]);
      // Typed text joins a quote-only card ahead of its quotes.
      dock.render(host, [{ ...entry, text: quotedPrompt("Look", [first]) }], steering);
      expect(host.querySelector("article")).toBe(card);
      expect(order()).toEqual(["chat-queued-heading", "p", "chat-message-quotes", "chat-queued-row"]);
      dock.render(host, [{ ...entry, text: quotedPrompt("Look", [first, second]) }], steering);
      expect(host.querySelector("article")).toBe(card);
      expect(chips()).toEqual([first, second]);
      dock.render(host, [{ ...entry, text: "Look" }], steering);
      expect(chips()).toEqual([]);
      expect(card.querySelector(".chat-message-quotes")).toBeNull();
      dock.render(host, [{ ...entry, text: quotedPrompt("Look", [second]) }], steering);
      expect(chips()).toEqual([second]);
      expect(order()).toEqual(["chat-queued-heading", "p", "chat-message-quotes", "chat-queued-row"]);
    });

    test("replacement warning and model note retain identity without child mutations on unrelated repaints", async () => {
      const host = target();
      const note = document.createElement("p"); host.append(note);
      const dock = new QueueDockRenderer();
      const entries = [queued({ id: "a", text: "First", delivery: "steer", paused: true })];
      const context = { ...steering, note, replacement: true, compactOpen: false };
      dock.render(host, entries, context);
      const warning = note.querySelector(".chat-queue-replacement");
      const model = note.querySelector(".chat-queue-model-note");
      const mutations: MutationRecord[] = [];
      const observer = new dom.window.MutationObserver(records => mutations.push(...records as unknown as MutationRecord[]));
      observer.observe(note, { childList: true, subtree: true });
      const content = host.querySelector<HTMLElement>(".chat-queue-content")!;
      content.scrollTop = 73;
      dock.render(host, entries, context);
      dock.render(host, [...entries, queued({ id: "held", text: "Unrelated pending" })], context);
      await Promise.resolve();
      observer.disconnect();
      expect(note.querySelector(".chat-queue-replacement") === warning).toBe(true);
      expect(note.querySelector(".chat-queue-model-note") === model).toBe(true);
      expect(mutations).toHaveLength(0);
      expect(content.scrollTop).toBe(73);
    });

    test("replacement warning updates text in place, retires on exit, and reveals only on entry", () => {
      const host = target();
      const note = document.createElement("p"); host.append(note);
      const dock = new QueueDockRenderer();
      const first = queued({ id: "a", text: "First", delivery: "steer", paused: true });
      const second = queued({ id: "b", text: "Second", delivery: "steer", paused: true });
      const context = { ...steering, note, replacement: true, compactOpen: false };
      dock.render(host, [first], context);
      const warning = note.querySelector(".chat-queue-replacement");
      const model = note.querySelector(".chat-queue-model-note");
      const content = host.querySelector<HTMLElement>(".chat-queue-content")!;
      expect(content.scrollTop).toBe(0);
      content.scrollTop = 91;
      dock.render(host, [first, second], context);
      expect(note.querySelector(".chat-queue-replacement") === warning).toBe(true);
      expect(note.textContent).toContain("2 pending steers will be delivered together with your replacement.");
      expect(content.scrollTop).toBe(91);
      expect(host.querySelector<HTMLElement>(".chat-queue-items")?.hidden).toBe(true);
      expect(note.hidden).toBe(false);
      expect(host.querySelector(".chat-queue-batch button")?.textContent).toBe("Send 2 paused steers now");
      dock.render(host, [first], { ...context, replacement: false });
      expect(note.querySelector(".chat-queue-replacement")).toBeNull();
      expect(note.querySelector(".chat-queue-model-note")).toBe(model);
      expect(content.scrollTop).toBe(91);
      dock.render(host, [first], context);
      expect(note.textContent).toContain("1 pending steer will be delivered together with your replacement.");
      expect(content.scrollTop).toBe(0);
      dock.render(host, [], context);
      expect(note.hidden).toBe(true);
      expect(note.querySelector(".chat-queue-replacement")).toBeNull();
      dock.render(host, [first], { ...context, conversationId: "next" });
      expect(note.hidden).toBe(false);
      expect(note.textContent).toContain("1 pending steer");
      const freshNote = document.createElement("p");
      dock.render(host, [first], { ...context, note: freshNote, conversationId: "next" });
      expect(freshNote.querySelectorAll(".chat-queue-replacement")).toHaveLength(1);
      expect(freshNote.querySelectorAll(".chat-queue-model-note")).toHaveLength(1);
    });

    test("compact pending details collapse independently of replacement and paused batch safety", () => {
      const host = target();
      const note = document.createElement("p"); host.append(note);
      const dock = new QueueDockRenderer();
      const entries = [queued({ id: "a", text: "First", delivery: "steer", paused: true }), queued({ id: "b", text: "Second", delivery: "steer", paused: true })];
      dock.render(host, entries, { ...steering, note, replacement: true, compactOpen: false });
      expect(host.querySelector("[data-pending-toggle]")?.getAttribute("aria-expanded")).toBe("false");
      expect(host.querySelector<HTMLElement>(".chat-queue-items")?.hidden).toBe(true);
      expect(note.hidden).toBe(false);
      expect(note.textContent).toContain("2 pending steers will be delivered together with your replacement");
      expect(host.querySelector(".chat-queue-content [data-queue-send-now]")?.textContent).toBe("Send 2 paused steers now");
      expect(host.querySelector(".chat-queue-header [data-queue-send-now]")).toBeNull();
      const batchAction = host.querySelector<HTMLButtonElement>(".chat-queue-batch button")!;
      batchAction.disabled = true;
      dock.render(host, entries, { ...steering, note, replacement: true, compactOpen: true });
      expect(host.querySelector<HTMLElement>(".chat-queue-items")?.hidden).toBe(false);
      expect(host.querySelector("[data-pending-toggle]")?.getAttribute("aria-expanded")).toBe("true");
      expect(host.querySelector(".chat-queue-batch button")).toBe(batchAction);
      expect(batchAction.disabled).toBe(true);
    });

    test("held followers explain an unconfirmed admission barrier without changing ordinary cancellation or pending-steer guidance", () => {
      const dock = new QueueDockRenderer();
      const host = target();
      const before = queued({ id: "before", text: "Before", paused: true });
      const head = queued({ id: "head", text: "Unknown held admission", paused: true, unconfirmed: true, admissionUncertaintyId: "token" });
      const behind = queued({ id: "behind", text: "Behind", paused: true });
      const native = queued({ id: "native", text: "Unknown native steer", delivery: "steer", paused: true, unconfirmed: true });
      const tag = (id: string) => host.querySelector(`[data-chat-queued-id="${id}"] .chat-queued-tag`)!.textContent;
      dock.render(host, [native, before, head, behind], steering);
      const follower = host.querySelector('[data-chat-queued-id="behind"]');
      expect(tag("before")).toBe("Resumes when you send a message");
      expect(tag("head")).toBe("Do not repeat this pending message");
      expect(tag("behind")).toBe("Blocked by unconfirmed admission");
      expect(follower?.querySelector(".chat-queued-paused")?.textContent).toBe("Paused");
      // Positive native evidence changes the barrier, not the follower's DOM
      // identity, controls or the original unknown-input warning.
      dock.render(host, [native, { ...head, delivery: "steer", unconfirmed: undefined, admissionUncertaintyId: undefined }, { ...behind, paused: undefined }], steering);
      expect(tag("behind")).toBe("After this turn");
      expect(host.querySelector('[data-chat-queued-id="behind"]')).toBe(follower);
      expect(tag("native")).toBe("Do not repeat this pending message");
    });

    test("steers render before queued entries, labelled, with a paused note, and the model note shows only while a steer is pending", () => {
      const dock = new QueueDockRenderer();
      const host = target();
      const note = target();
      dock.render(host, [queued({ id: "msg_1", text: "steer me", delivery: "steer" }), queued({ id: "held-1", text: "later", paused: true }), queued({ id: "msg_2", text: "stranded", delivery: "steer", paused: true })], { ...steering, note });
      const entries = [...host.querySelectorAll(".chat-queued-message")];
      expect(entries.map(entry => entry.getAttribute("data-delivery"))).toEqual(["steer", "queue", "steer"]);
      expect(entries.map(entry => entry.classList.contains("is-held"))).toEqual([false, true, false]);
      expect(entries.map(entry => entry.classList.contains("is-steer"))).toEqual([true, false, true]);
      expect(entries.map(entry => entry.querySelector(".chat-queued-tag")?.textContent)).toEqual([
        "Next step",
        "",
        "",
      ]);
      // Said once, for the whole list.
      expect(host.querySelector(".chat-queue-header")!.textContent).toContain("PausedResumes when you send a message");
      expect(entries.map(entry => entry.hasAttribute("data-paused"))).toEqual([false, true, true]);
      expect(note.hidden).toBe(false);
      expect(note.textContent).toContain("model and mode");
      // No steer pending: no note.
      dock.render(host, [queued({ id: "held-1", text: "later" })], { ...steering, note });
      expect(note.hidden).toBe(true);
      dock.render(host, [], { ...steering, note });
      expect(host.hidden).toBe(true);
      expect(note.hidden).toBe(true);
    });

    test("actions follow capability and state: remove and edit always; steer or send now on queued entries; queue on steers; send now on paused steers; none to steer a command", () => {
      const dock = new QueueDockRenderer();
      const host = target();
      const entry = (id: string) => host.querySelector(`[data-chat-queued-id="${id}"]`)!;
      // A steering agent while the turn runs.
      dock.render(host, [queued({ id: "held-1", text: "later" }), queued({ id: "held-2", text: "/review all" }), queued({ id: "msg_1", text: "steer", delivery: "steer" }), queued({ id: "msg_2", text: "stranded", delivery: "steer", paused: true })], steering);
      expect(actions(entry("held-1"))).toEqual(["Steer + paused steers", "Edit", "Remove"]);
      expect(entry("held-1").querySelector("[data-queue-steer='held-1']")).not.toBeNull();
      expect(actions(entry("held-2"))).toEqual(["Edit", "Remove"]);
      expect(actions(entry("msg_1"))).toEqual(["Queue", "Edit", "Remove"]);
      expect(entry("msg_1").querySelector("[data-queue-queue='msg_1']")).not.toBeNull();
      expect(actions(entry("msg_2"))).toEqual(["Queue", "Edit", "Remove"]);
      expect(host.querySelector(".chat-queue-content [data-queue-send-now='msg_2']")).not.toBeNull();
      // The same agent at rest (dormant or idle): a queued message is sent
      // now, which steers it; a command still cannot be steered.
      dock.render(host, [queued({ id: "held-1", text: "later", paused: true }), queued({ id: "held-2", text: "/review all", paused: true })], { ...steering, running: false });
      expect(actions(entry("held-1"))).toEqual(["Send only this", "Edit", "Remove"]);
      expect(entry("held-1").querySelector("[data-queue-send-now='held-1']")).not.toBeNull();
      expect(actions(entry("held-2"))).toEqual(["Edit", "Remove"]);
      // Send now without steering (Claude Code): only while nothing runs,
      // and a command may be sent now there — it is a dispatch, not a steer.
      const claude = { steering: false, sendNow: true, isCommand: steering.isCommand };
      dock.render(host, [queued({ id: "held-1", text: "later" }), queued({ id: "held-2", text: "/review all" })], { ...claude, running: true });
      expect(actions(entry("held-1"))).toEqual(["Edit", "Remove"]);
      dock.render(host, [queued({ id: "held-1", text: "later", paused: true }), queued({ id: "held-2", text: "/review all", paused: true })], { ...claude, running: false });
      expect(actions(entry("held-1"))).toEqual(["Send only this", "Edit", "Remove"]);
      expect(actions(entry("held-2"))).toEqual(["Send only this", "Edit", "Remove"]);
      expect(host.querySelector(".chat-queue-header")!.textContent).toContain("Your next message sends these first, in this order");
      // Neither capability (OpenCode 1.x): remove and edit only.
      dock.render(host, [queued({ id: "held-1", text: "later", paused: true })], { steering: false, sendNow: false, running: false, isCommand: steering.isCommand });
      expect(actions(entry("held-1"))).toEqual(["Edit", "Remove"]);
      expect(entry("held-1").querySelector("[data-queue-edit='held-1']")).not.toBeNull();
      expect(entry("held-1").querySelector("[data-queue-remove='held-1']")).not.toBeNull();
    });

    test("a message being edited keeps its place without actions here, and can be taken over elsewhere", () => {
      const dock = new QueueDockRenderer();
      const host = target();
      const list = [queued({ id: "held-1", text: "first", editId: "edit-1" }), queued({ id: "held-2", text: "second" })];
      const card = (id: string) => host.querySelector(`[data-chat-queued-id="${id}"]`)!;
      dock.render(host, list, { ...steering, editId: "edit-1" });
      expect([...host.querySelectorAll("[data-chat-queued-id]")].map(node => node.getAttribute("data-chat-queued-id"))).toEqual(["held-1", "held-2"]);
      expect(card("held-1").querySelector(".chat-queued-heading")!.textContent).toBe("QueueBeing editedLater messages wait for it");
      expect(actions(card("held-1"))).toEqual([]);
      expect(actions(card("held-2"))).toEqual(["Steer", "Edit", "Remove"]);
      dock.render(host, list, steering);
      expect(card("held-1").querySelector(".chat-queued-tag")!.textContent).toBe("On another screen. Later messages wait for it");
      expect(actions(card("held-1"))).toEqual(["Edit", "Remove"]);
    });

    test("a change of delivery, paused state, or available actions re-renders the entry in place", () => {
      const dock = new QueueDockRenderer();
      const host = target();
      dock.render(host, [queued({ id: "held-1", text: "later" })], steering);
      const before = host.querySelector("[data-chat-queued-id='held-1']");
      expect(before).not.toBeNull();
      if (!before) throw new Error("Expected the original pending card");
      dock.render(host, [queued({ id: "held-1", text: "later" })], steering);
      expect(host.querySelector("[data-chat-queued-id='held-1']")).toBe(before);
      dock.render(host, [queued({ id: "held-1", text: "later", paused: true })], { ...steering, running: false });
      const after = host.querySelector("[data-chat-queued-id='held-1']")!;
      expect(after).toBe(before);
      expect(after.hasAttribute("data-paused")).toBe(true);
      expect(actions(after)).toEqual(["Send now", "Edit", "Remove"]);
    });
  });

  test("held messages render in the queue dock, ordered, removable, and never in the timeline", () => {
    const renderer = new TimelineRenderer();
    const dock = new QueueDockRenderer();
    const host = target();
    const dockHost = target();
    const projection = projectionWith(
      [{ id: "message:u1", type: "user_message", createdAt: 1, text: "earlier" }],
      { queued: [{ id: "held-1", text: "first held", queuedAt: 2, delivery: "queue" }, { id: "held-2", text: "second held", queuedAt: 3, delivery: "queue" }] },
    );
    renderer.render(host, projection, new Set());
    dock.render(dockHost, projection.queued);
    // The timeline never contains held messages — they are not transcript
    // entries until delivered.
    expect(host.querySelector(".is-held")).toBeNull();
    const held = [...dockHost.querySelectorAll(".chat-queued-message")];
    expect(held.map(node => node.textContent)).toEqual([
      expect.stringContaining("first held"),
      expect.stringContaining("second held"),
    ]);
    expect(held[0]!.querySelector("[data-queue-remove='held-1']")).not.toBeNull();
    expect(dockHost.hidden).toBe(false);

    // Delivery drains the dock and hides it.
    dock.render(dockHost, []);
    expect(dockHost.querySelector(".chat-queued-message")).toBeNull();
    expect(dockHost.hidden).toBe(true);
  });

  test("todo updates read as activity, not a reprinted list", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const write = (id: string, states: string[]): ConversationItem => ({
      id: `tool:${id}`, type: "tool", createdAt: 1, name: "todowrite", status: "completed",
      input: JSON.stringify({ todos: ["one", "two"].map((content, index) => ({ content, status: states[index] })) }),
    });
    renderer.render(host, projectionWith([
      write("t1", ["pending", "pending"]),
      write("t2", ["completed", "in_progress"]),
    ], { status: "idle" }), new Set());
    const summaries = Array.from(host.querySelectorAll("summary")).map(node => node.textContent);
    expect(summaries[0]).toContain("Added 2 todos");
    expect(summaries[1]).toContain("Completed");
    expect(summaries[1]).toContain("one");
  });

  test("a multi-question form steps through tabs", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const multi: ConversationItem = {
      id: "question:m1", type: "question", createdAt: 1, requestId: "m1", status: "pending",
      questions: [
        { prompt: "P1", header: "Scope", options: [{ label: "A", description: "" }], multiple: true, allowFreeForm: false },
        { prompt: "P2", header: "Depth", options: [{ label: "X", description: "" }], multiple: false, allowFreeForm: false },
      ],
    };
    renderer.render(host, projectionWith([multi]), new Set());
    expect(host.querySelectorAll("[data-question-tab]")).toHaveLength(2);
    const panels = Array.from(host.querySelectorAll<HTMLElement>("[data-question-panel]"));
    expect(panels[0]!.hasAttribute("hidden")).toBe(false);
    expect(panels[1]!.hasAttribute("hidden")).toBe(true);
    expect(host.querySelector("[data-question-primary]")!.textContent).toBe("Next");
    expect(host.querySelector('input[type="checkbox"]')).not.toBeNull();
  });
});

describe("streamed output auto-opens and then lets go", () => {
  const tool = (status: string, output: string): ConversationItem => ({
    id: "tool:grep", type: "tool", createdAt: 1, name: "grep", status: status as never, input: "pattern", output,
  });

  test("a running tool with output opens itself and collapses again once it finishes", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const row = () => host.querySelector('[data-chat-item-id="tool:grep"]') as HTMLElement;

    renderer.render(host, projectionWith([tool("running", "line one")]), new Set());
    expect(row().hasAttribute("open")).toBe(true);

    // The next render reads the node's own open state back. Without marking
    // the auto-open as the stream's rather than the reader's, "open" would be
    // sticky and the finished row would never return to its compact form.
    renderer.render(host, projectionWith([tool("running", "line one\nline two")]), new Set());
    expect(row().hasAttribute("open")).toBe(true);

    renderer.render(host, projectionWith([tool("completed", "line one\nline two")], { status: "idle" }), new Set());
    expect(row().hasAttribute("open")).toBe(false);
  });

  test("a row the reader opened while it ran stays open when it finishes", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const row = () => host.querySelector('[data-chat-item-id="tool:grep"]') as HTMLElement;

    renderer.render(host, projectionWith([tool("running", "line one")]), new Set());
    // What the toggle handler in ui.ts does on any reader interaction: the row
    // stops being the stream's and becomes theirs.
    row().removeAttribute("data-auto-open");

    renderer.render(host, projectionWith([tool("completed", "line one")], { status: "idle" }), new Set());
    expect(row().hasAttribute("open")).toBe(true);
  });

  test("a row the reader closes stays closed while the tool keeps talking", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const row = () => host.querySelector('[data-chat-item-id="tool:grep"]') as HTMLElement;

    renderer.render(host, projectionWith([tool("running", "line one")]), new Set());
    expect(row().hasAttribute("open")).toBe(true);

    // What ui.ts's toggle handler does when the reader collapses the row.
    row().removeAttribute("data-auto-open");
    row().toggleAttribute("data-reader-closed", true);
    row().removeAttribute("open");

    // The auto-open rule is recomputed from status and output on every render,
    // so without a memory of the close the next chunk would reopen the row —
    // the reader could not collapse a chatty tool at all while it ran.
    renderer.render(host, projectionWith([tool("running", "line one\nline two")]), new Set());
    expect(row().hasAttribute("open")).toBe(false);
    renderer.render(host, projectionWith([tool("completed", "line one\nline two")], { status: "idle" }), new Set());
    expect(row().hasAttribute("open")).toBe(false);
  });

  test("a persisted expansion still opens a finished row with no output", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([tool("completed", "")], { status: "idle" }), new Set(["tool:grep"]));
    expect((host.querySelector('[data-chat-item-id="tool:grep"]') as HTMLElement).hasAttribute("open")).toBe(true);
  });
});

describe("subagent entries", () => {
  const task = (id: string, extra: Partial<Extract<ConversationItem, { type: "tool" }>> = {}): ConversationItem => ({
    id: `tool:${id}`, type: "tool", createdAt: 1, name: "task", status: "completed",
    input: JSON.stringify({ description: "Review renderer", subagent_type: "explore", prompt: "go" }),
    ...extra,
  });

  test("an entry carries the model and usage the adapter mirrored onto its row", () => {
    const [entry] = subagentEntries([task("a", {
      childConversationId: "child",
      model: "claude-sonnet-4-5",
      usage: { input: 1_200, output: 340, cacheRead: 800 },
    })]);
    expect(entry).toEqual({
      id: "tool:a",
      description: "Review renderer",
      subagent: "explore",
      status: "completed",
      conversationId: "child",
      model: "claude-sonnet-4-5",
      usage: { input: 1_200, output: 340, cacheRead: 800 },
    });
  });

  test("an unattributed subagent is still an entry, asserting neither figure", () => {
    const [entry] = subagentEntries([task("b")]);
    expect(entry).toEqual({ id: "tool:b", description: "Review renderer", subagent: "explore", status: "completed" });
    expect(entry).not.toHaveProperty("model");
    expect(entry).not.toHaveProperty("usage");
  });

  test("a model known before any usage is reported still names the model", () => {
    const [entry] = subagentEntries([task("c", { status: "running", model: "gpt-5" })]);
    expect(entry).toEqual(expect.objectContaining({ status: "running", model: "gpt-5" }));
    expect(entry).not.toHaveProperty("usage");
  });

  test("a running subagent takes its child id and progress note from the task that runs it", () => {
    // The launching row learns its child only from the tool result, at the
    // end; the background task names it from the start edge, keyed by the
    // tool use that launched it.
    const running: ConversationItem = {
      id: "task:ada2b", type: "background_task", createdAt: 2, taskId: "ada2b", description: "Review renderer", taskType: "local_agent",
      toolUseId: "d", status: "running", childConversationId: "sub:parent:ada2b", progress: "Reading the renderer tests", subagentType: "explore",
    };
    const [entry] = subagentEntries([task("d", { status: "running" }), running]);
    expect(entry).toEqual({ id: "tool:d", description: "Review renderer", subagent: "explore", status: "running", conversationId: "sub:parent:ada2b", progress: "Reading the renderer tests" });
    // Once the row has its own child id it is the one that counts; a settled
    // task no longer supplies a progress note.
    const [settled] = subagentEntries([task("d", { childConversationId: "sub:parent:ada2b" }), { ...running, status: "completed", summary: "done" }]);
    expect(settled).toEqual({ id: "tool:d", description: "Review renderer", subagent: "explore", status: "completed", conversationId: "sub:parent:ada2b" });
    expect(settled).not.toHaveProperty("progress");
    // A task launched by some other tool use says nothing about this row.
    const [unrelated] = subagentEntries([task("d", { status: "running" }), { ...running, toolUseId: "other" }]);
    expect(unrelated).not.toHaveProperty("conversationId");
    expect(unrelated).not.toHaveProperty("progress");
  });

  test("a backgrounded subagent reads as running while its task runs, though its launching row completed at launch", () => {
    // The async AgentOutput arrives with `status: "async_launched"`, so the
    // launching row is `completed` seconds into a run that may last minutes.
    // Read from the row alone the track would announce the live run finished.
    const running: ConversationItem = {
      id: "task:ada2b9582caa230c5", type: "background_task", createdAt: 2, taskId: "ada2b9582caa230c5", description: "Review renderer",
      taskType: "local_agent", toolUseId: "e", status: "running", childConversationId: "sub:parent:ada2b9582caa230c5",
      progress: "Counting files in the working tree", subagentType: "general-purpose",
    };
    const launched = task("e", { status: "completed", childConversationId: "sub:parent:ada2b9582caa230c5", output: "Async agent launched successfully." });
    const [entry] = subagentEntries([launched, running]);
    expect(entry).toEqual(expect.objectContaining({ id: "tool:e", status: "running", conversationId: "sub:parent:ada2b9582caa230c5", progress: "Counting files in the working tree" }));
    expect(subagentTrackSummary(subagentEntries([launched, running]))).toBe("1 of 1 subagent working · Review renderer");
    // Once the task settles the row speaks for itself again.
    const [settled] = subagentEntries([launched, { ...running, status: "completed", summary: "done" }]);
    expect(settled.status).toBe("completed");
    expect(settled).not.toHaveProperty("progress");
  });

  test("a long completed report renders spanning Markdown once behind a visual bound", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const report = ["**Finding one**", "```ts", ...Array.from({ length: 27 }, (_, index) => `const line${index + 1} = true;`), "```"].join("\n");
    renderer.render(host, projectionWith([task("long", { output: report })]), new Set(["tool:long"]));

    expect(host.querySelector(".chat-subagent-result strong")?.textContent).toBe("Finding one");
    const code = host.querySelectorAll(".chat-subagent-result pre code");
    expect(code).toHaveLength(1);
    expect(code[0]!.textContent).toContain("const line27 = true;");
    const more = host.querySelector(".chat-subagent-result .chat-output-more") as HTMLDetailsElement;
    expect(more.querySelector(".chat-report-expand")?.textContent).toBe("Show full report");
    expect(more.hasAttribute("open")).toBe(false);
  });

  test("joined V2 launchers keep their rows and costs but share the worker outcome and one report", () => {
    const launched = task("v2-a", { name: "subagent", output: "Provider launch instructions, not a report", usage: { costUsd: 0.01 } });
    const joined = task("v2-b", { name: "subagent", output: "Provider launch instructions, not a report", usage: { costUsd: 0.02 } });
    const worker: ConversationItem = { id: "task:v2-worker", taskId: "v2-worker", type: "background_task", createdAt: 2, description: "Review renderer", taskType: "agent", toolUseId: "v2-a", toolUseIds: ["v2-a", "v2-b"], childConversationId: "child", status: "failed", summary: "One canonical worker report", resultId: "result-1" };
    const entries = subagentEntries([launched, joined, worker]);
    expect(entries.map(entry => entry.status)).toEqual(["failed", "failed"]);
    expect(entries.map(entry => entry.usage?.costUsd)).toEqual([0.01, 0.02]);
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([launched, joined, worker]), new Set(["tool:v2-a", "tool:v2-b", worker.id]));
    expect(host.textContent).not.toContain("Provider launch instructions");
    expect(host.textContent!.match(/One canonical worker report/g)).toHaveLength(1);
    expect(host.querySelectorAll('[data-chat-jump="task:v2-worker"]')).toHaveLength(2);
    expect(host.querySelector('[data-chat-item-id="task:v2-worker"] [data-open-conversation="child"]')).not.toBeNull();
    expect(launched).toHaveProperty("status", "completed");
    renderer.reset();
  });
  test("worker reports render hostile markup and links as inert text", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const summary = '<script>alert(1)</script><img src=x onerror=alert(1)>[unsafe](javascript:alert(1))';
    renderer.render(host, projectionWith([{ id: "task:safe", taskId: "safe", type: "background_task", createdAt: 1, description: "Fixture", status: "failed", summary }]), new Set(["task:safe"]));
    expect(host.querySelector(".chat-task-summary")?.textContent).toBe(summary);
    expect(host.querySelector("script, img, a[href^='javascript:']")).toBeNull();
    renderer.reset();
  });

  // A skill Claude Code ran as a fork is a conversation of its own, offered
  // from its launching row as well as from the track (design D10).
  test("a forked skill's row offers its transcript", () => {
    const childId = "sub:parent:aaeeab292f002e3d7";
    const skill: ConversationItem = {
      id: "tool:toolu_skill", type: "tool", createdAt: 1, name: "Skill", status: "completed",
      input: JSON.stringify({ skill: "code-review" }), output: "Based on my analysis...", childConversationId: childId,
    };
    const host = target();
    new TimelineRenderer().render(host, projectionWith([skill]), new Set(["tool:toolu_skill"]));
    expect(host.querySelector<HTMLButtonElement>("[data-open-conversation]")?.dataset.openConversation).toBe(childId);
    expect(host.textContent).toContain("Based on my analysis...");
    // A fork still running has no id yet: the row reads as it always has.
    const running = target();
    new TimelineRenderer().render(running, projectionWith([{ ...skill, status: "running", output: undefined, childConversationId: undefined }]), new Set(["tool:toolu_skill"]));
    expect(running.querySelector("[data-open-conversation]")).toBeNull();
    // And where subagents are unsupported, no navigation is offered at all.
    const unsupported = target();
    new TimelineRenderer().render(unsupported, projectionWith([skill]), new Set(["tool:toolu_skill"]), false);
    expect(unsupported.querySelector("[data-open-conversation]")).toBeNull();
  });

  // A fork emits no task edge and names itself only when it ends, so while it
  // runs these entries are the only thing that says the conversation is
  // working at all (GitHub #385: "/code-review appears as if very little or
  // nothing is happening").
  describe("a forked skill", () => {
    const skill = (extra: Partial<ToolItem> = {}): ConversationItem => ({
      id: "tool:toolu_skill", type: "tool", createdAt: 1, name: "Skill", status: "running",
      input: JSON.stringify({ skill: "code-review" }), ...extra,
    });
    const forkTool = (id: string, createdAt: number, input: Record<string, unknown>, name = "Bash"): ConversationItem =>
      ({ id: `tool:${id}`, type: "tool", createdAt, name, status: "completed", input: JSON.stringify(input) });

    test("is listed as work in progress while it runs, named by its skill and with nothing to open", () => {
      const [entry, ...rest] = subagentEntries([skill(), forkTool("diff", 2, { command: "git diff HEAD" })]);
      expect(rest).toEqual([]);
      expect(entry).toEqual({ id: "tool:toolu_skill", description: "code-review", status: "running", kind: "fork", progress: "Bash · git diff HEAD" });
      expect(entry).not.toHaveProperty("conversationId");
      expect(subagentLabel(entry!)).toBe("Skill · code-review");
      // The latest row wins: the note is what the fork is doing now.
      const [later] = subagentEntries([skill(), forkTool("diff", 2, { command: "git diff HEAD" }), forkTool("read", 3, { path: "src/chat/ui.ts" }, "Read")]);
      expect(later?.progress).toBe("Read · src/chat/ui.ts");
    });

    test("takes no note from a tool the parent started in the same frame as the skill", () => {
      // Tool uses that share an assistant frame run alongside each other, and
      // share its timestamp; only what arrives strictly later can be the
      // fork's own work.
      const [entry] = subagentEntries([skill(), forkTool("sibling", 1, { command: "git status" })]);
      expect(entry).not.toHaveProperty("progress");
    });

    test("becomes openable, keeping its place in the track, once the result names the run", () => {
      const childId = "sub:parent:aaeeab292f002e3d7";
      const items = [skill({ status: "completed", output: "Based on my analysis...", childConversationId: childId }), forkTool("diff", 2, { command: "git diff HEAD" })];
      const [entry] = subagentEntries(items);
      expect(entry).toEqual({ id: "tool:toolu_skill", description: "code-review", status: "completed", kind: "fork", conversationId: childId });
      // A settled run no longer says what it is doing, as a settled agent
      // task does not either.
      expect(entry).not.toHaveProperty("progress");
      expect(subagentTrackSummary(subagentEntries(items))).toBe("1 subagent finished");
    });

    test("leaves no entry when the skill was only loaded and never forked", () => {
      // An ordinary skill load settles naming no child: nothing ran, so
      // nothing is listed as having run.
      expect(subagentEntries([skill({ status: "completed", output: "Skill loaded." })])).toEqual([]);
      // And a fork's tool rows that follow it belong to no run of its own.
      expect(subagentEntries([skill({ status: "completed" }), forkTool("diff", 2, { command: "git diff HEAD" })])).toEqual([]);
    });

    test("reads alongside a running agent in the track's summary", () => {
      const agent: ConversationItem = {
        id: "tool:toolu_task", type: "tool", createdAt: 3, name: "task", status: "running",
        input: JSON.stringify({ description: "Review renderer", subagent_type: "explore", prompt: "go" }),
      };
      const entries = subagentEntries([skill(), forkTool("diff", 2, { command: "git diff HEAD" }), agent]);
      expect(entries.map(entry => subagentLabel(entry))).toEqual(["Skill · code-review", "explore · Review renderer"]);
      expect(subagentTrackSummary(entries)).toBe("2 of 2 subagents working · code-review");
    });
  });

  // GitHub #524: the current Claude Code Skill tool names the skill by id
  // alone (tool schema: "the skill ID must match an available skill"). That
  // payload must parse down the same path as the older `skill`-keyed one:
  // the collapsed row carries the name, the fork's transcript stays openable,
  // and the expanded body stays as it was.
  describe("a skill input naming the skill only by id", () => {
    const skill = (extra: Partial<ToolItem> = {}): ConversationItem => ({
      id: "tool:toolu_skill", type: "tool", createdAt: 1, name: "Skill", status: "completed",
      input: JSON.stringify({ id: "code-review" }), output: "Based on my analysis...", ...extra,
    });

    test("carries the skill in the collapsed row's subject, stated once", () => {
      const host = target();
      new TimelineRenderer().render(host, projectionWith([skill()]), new Set(["tool:toolu_skill"]));
      const summary = host.querySelector('[data-chat-item-id="tool:toolu_skill"] summary')!;
      expect(summary.querySelector("span")?.textContent).toBe("Skill");
      expect(summary.querySelector(".chat-activity-subject")?.textContent).toBe("code-review");
      // The name is the subject, not repeated through the body: reading the
      // row aloud says "Skill code-review", never "Skill code-review code-review".
      const row = host.querySelector('[data-chat-item-id="tool:toolu_skill"]')!.textContent ?? "";
      expect(row.match(/code-review/g)).toHaveLength(1);
      expect(row).toContain("Based on my analysis...");
    });

    test("a forked one still offers its transcript and names the run in the track", () => {
      const childId = "sub:parent:aaeeab292f002e3d7";
      const host = target();
      new TimelineRenderer().render(host, projectionWith([skill({ childConversationId: childId })]), new Set(["tool:toolu_skill"]));
      expect(host.querySelector<HTMLButtonElement>("[data-open-conversation]")?.dataset.openConversation).toBe(childId);
      const [entry] = subagentEntries([skill({ childConversationId: childId })]);
      expect(subagentLabel(entry)).toBe("Skill · code-review");
    });
  });

  test("a task keeps its report but hides transcript navigation when subagents are unsupported", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([task("legacy", { childConversationId: "child", output: "Report" })]), new Set(["tool:legacy"]), false);
    expect(host.textContent).toContain("Report");
    expect(host.querySelector("[data-open-conversation]")).toBeNull();
  });
});

describe("task progress renders one presentation updated in place", () => {
  const list = (entries: Array<{ text: string; status: "pending" | "in_progress" | "completed"; activeText?: string }>): ConversationItem => ({
    id: "task-progress",
    type: "task_progress",
    createdAt: 5,
    entries,
  });

  test("many updates keep a single element reflecting current states", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([list([
      { text: "Read the code", status: "completed" },
      { text: "Fix the bug", status: "in_progress", activeText: "Fixing the bug" },
      { text: "Run tests", status: "pending" },
    ])]), new Set());
    expect(host.querySelectorAll(".chat-task-progress")).toHaveLength(1);
    expect(host.querySelector(".chat-task-progress-count")?.textContent).toBe("1/3");
    // In-progress rows show their active label.
    expect(host.textContent).toContain("Fixing the bug");
    expect(host.textContent).not.toContain("Fix the bug");

    renderer.render(host, projectionWith([list([
      { text: "Read the code", status: "completed" },
      { text: "Fix the bug", status: "completed" },
      { text: "Run tests", status: "in_progress" },
    ])]), new Set());
    expect(host.querySelectorAll(".chat-task-progress")).toHaveLength(1);
    expect(host.querySelector(".chat-task-progress-count")?.textContent).toBe("2/3");
    expect(host.querySelectorAll(".chat-task.is-completed")).toHaveLength(2);
  });
});

describe("dialogs and elicitations reuse the question card", () => {
  test("a dialog card says who asks, offers the kind's choices, and keeps the raw request", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([{
      ...question,
      id: "question:dl-1",
      requestId: "dl-1",
      source: "dialog",
      intro: "Claude Code asks how to continue after claude-opus-5 declined this request.",
      schema: { dialogKind: "refusal_fallback_prompt", payload: { fallbackModel: "claude-sonnet-5" } },
      questions: [{ prompt: "Opus declined.", header: "Refusal", options: [{ label: "Retry on claude-sonnet-5", description: "" }, { label: "Edit the prompt", description: "" }], multiple: false, allowFreeForm: false }],
    }]), new Set());
    const card = host.querySelector('[data-chat-item-id="question:dl-1"]')!;
    expect(card.getAttribute("data-question-source")).toBe("dialog");
    expect(card.querySelector("summary")?.textContent).toContain("Dialog");
    expect(card.querySelector(".chat-request-intro")?.textContent).toContain("declined this request");
    expect([...card.querySelectorAll("[data-question-provider-option]")].map(input => input.getAttribute("value"))).toEqual(["Retry on claude-sonnet-5", "Edit the prompt"]);
    // No free-form entry for a fixed vocabulary.
    expect(card.querySelector("[data-question-custom-toggle]")).toBeNull();
    expect(card.querySelector(".chat-request-raw pre")?.textContent).toContain("refusal_fallback_prompt");
  });

  test("an elicitation card links out, renders schema fields as steps, and drops the raw request once resolved", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const elicitation: ConversationItem = {
      ...question,
      id: "question:el-1",
      requestId: "el-1",
      source: "elicitation",
      intro: "github asks: Sign in to continue",
      link: "https://example.com/auth",
      schema: { type: "object", properties: { username: { type: "string" } } },
      questions: [
        { prompt: "Your login", header: "GitHub username", options: [], multiple: false, allowFreeForm: true },
        { prompt: "Log everything?", header: "verbose", options: [{ label: "Yes", description: "" }, { label: "No", description: "" }], multiple: false, allowFreeForm: false },
      ],
    };
    renderer.render(host, projectionWith([elicitation]), new Set());
    const card = host.querySelector('[data-chat-item-id="question:el-1"]')!;
    expect(card.querySelector("summary")?.textContent).toContain("Input requested");
    const link = card.querySelector<HTMLAnchorElement>(".chat-request-link a")!;
    expect(link.getAttribute("href")).toBe("https://example.com/auth");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(card.querySelectorAll("[data-question-panel]")).toHaveLength(2);
    expect(card.querySelector("[data-question-custom-input]")).not.toBeNull();
    expect(card.querySelector(".chat-request-raw")).not.toBeNull();

    renderer.render(host, projectionWith([{ ...elicitation, status: "resolved", outcome: { kind: "answered", answers: [["octocat"], ["No"]] } } as ConversationItem]), new Set());
    const resolved = host.querySelector('[data-chat-item-id="question:el-1"]')!;
    expect(resolved.querySelector(".chat-request-trace")?.textContent).toBe("Answered: Your login: octocat · verbose: No");
    expect(resolved.querySelector(".chat-request-raw")).toBeNull();
  });
});

describe("group summaries name what the steps acted on", () => {
  const bash = (id: string, createdAt: number, command: string): ConversationItem => ({ id, type: "tool", createdAt, name: "Bash", status: "completed", input: JSON.stringify({ command }), output: "ok" });

  test("a finished run of Bash rows reads their commands", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([
      bash("tool:1", 1, "./hello.sh"),
      bash("tool:2", 2, "ls -la"),
      { id: "tool:3", type: "tool", createdAt: 3, name: "Read", status: "completed", input: JSON.stringify({ file_path: "README.md" }), output: "# Hi" },
    ], { status: "completed" }), new Set());
    const group = host.querySelector(".chat-activity-group")!;
    expect(group.querySelector(".chat-activity-subject")?.textContent).toBe("Bash ./hello.sh · Bash ls -la · Read README.md");
    // Each row still names its own command as the subject.
    expect(host.querySelector('[data-chat-item-id="tool:1"] .chat-activity-subject')?.textContent).toBe("./hello.sh");
    expect(host.querySelector('[data-chat-item-id="tool:1"] .chat-tool-command')?.textContent).toBe("./hello.sh");
  });

  test("a long run names the first three and counts the rest by kind", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([
      bash("tool:1", 1, "./hello.sh"),
      bash("tool:2", 2, "ls -la"),
      bash("tool:3", 3, "date"),
      bash("tool:4", 4, "cat notes.md"),
      bash("tool:5", 5, "whoami"),
      { id: "tool:6", type: "tool", createdAt: 6, name: "Read", status: "completed", input: JSON.stringify({ file_path: "README.md" }), output: "# Hi" },
    ], { status: "completed" }), new Set());
    expect(host.querySelector(".chat-activity-group .chat-activity-subject")?.textContent).toBe("Bash ./hello.sh · Bash ls -la · Bash date · Bash ×2 · Read");
  });

  test("reasoning steps are counted, never named, so the commands keep the named slots", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const thought = (id: string, createdAt: number): ConversationItem => ({ id, type: "reasoning", createdAt, text: "hmm", status: "completed" });
    renderer.render(host, projectionWith([
      thought("reasoning:1", 1),
      bash("tool:1", 2, "./hello.sh"),
      thought("reasoning:2", 3),
      bash("tool:2", 4, "ls -la"),
      thought("reasoning:3", 5),
      { id: "tool:3", type: "tool", createdAt: 6, name: "Read", status: "completed", input: JSON.stringify({ file_path: "README.md" }), output: "# Hi" },
      thought("reasoning:4", 7),
    ], { status: "completed" }), new Set());
    expect(host.querySelector(".chat-activity-group > summary .chat-activity-subject")?.textContent).toBe("Bash ./hello.sh · Bash ls -la · Read README.md · Thought ×4");
  });

  test("a backgrounded command says so in its body", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([{ id: "tool:bg", type: "tool", createdAt: 1, name: "Bash", status: "completed", input: JSON.stringify({ command: "sleep 20 && echo done", description: "Wait then report", run_in_background: true }), output: "Command running in background" }]), new Set());
    const row = host.querySelector('[data-chat-item-id="tool:bg"]')!;
    expect(row.querySelector(".chat-tool-meta")?.textContent).toBe("Wait then report · started in the background");
  });
});

describe("recalled memory rows and coded notices", () => {
  test("a memory recall renders as a labelled reasoning-style row and collapses into groups like reasoning", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const recalled: ConversationItem = { id: "memory:1", type: "reasoning", createdAt: 1, text: "[personal] ~/.claude/memory/ux.md", status: "completed", label: "Recalled from memory" };
    renderer.render(host, projectionWith([recalled]), new Set());
    expect(host.querySelector('[data-chat-item-id="memory:1"] summary > span')?.textContent).toBe("Recalled from memory");
    expect(host.querySelector('[data-chat-item-id="memory:1"] pre')?.textContent).toBe("[personal] ~/.claude/memory/ux.md");
    renderer.render(host, projectionWith([
      recalled,
      { id: "reasoning:1", type: "reasoning", createdAt: 2, text: "hmm", status: "completed" },
      { id: "tool:1", type: "tool", createdAt: 3, name: "Read", status: "completed", input: JSON.stringify({ file_path: "a.ts" }), output: "x" },
    ], { status: "completed" }), new Set());
    expect(host.querySelector(".chat-activity-group > summary .chat-activity-subject")?.textContent).toBe("Read a.ts · Recalled from memory · Thought");
  });

  test("a coded notice carries its code for the surface to react to", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([{ id: "notice:fb", type: "notice", createdAt: 1, level: "warning", message: "claude-opus-5 declined this request; the turn continues on claude-sonnet-4-5.", code: "refusal-fallback" }]), new Set());
    const notice = host.querySelector('[data-chat-item-id="notice:fb"]')!;
    expect(notice.getAttribute("data-notice-code")).toBe("refusal-fallback");
    expect(notice.getAttribute("role")).toBe("status");
  });

  test("a login failure names the agent, keeps its words, and offers the way to log in", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const failure: ConversationItem = { id: "notice:login:1", type: "notice", createdAt: 1, level: "error", code: "login-failed", message: "Not logged in · Please run /login" };
    renderer.loginAction = { agentName: "Claude Code", href: "/settings#agent-accounts/claude", command: "claude auth login" };
    renderer.render(host, projectionWith([failure]), new Set());
    const notice = host.querySelector('[data-chat-item-id="notice:login:1"]')!;
    expect(notice.getAttribute("role")).toBe("alert");
    expect(notice.querySelector(".chat-login-failed-title")?.textContent).toBe("Claude Code login failed");
    expect(notice.querySelector(".chat-login-failed-detail")?.textContent).toBe("Not logged in · Please run /login");
    expect(notice.querySelector("a.chat-login-link")?.getAttribute("href")).toBe("/settings#agent-accounts/claude");
    expect(notice.querySelector("a.chat-login-link")?.textContent).toBe("Log in to Claude Code");
    // Outside a Hub there is no Settings page: the agent's own command.
    renderer.loginAction = { agentName: "Claude Code", href: null, command: "claude auth login" };
    renderer.render(host, projectionWith([failure]), new Set());
    expect(host.querySelector(".chat-login-failed a")).toBeNull();
    expect(host.querySelector(".chat-login-command code")?.textContent).toBe("claude auth login");
  });

  test("a login failure is repainted when only the declared command changes", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const failure: ConversationItem = { id: "notice:login:1", type: "notice", createdAt: 1, level: "error", code: "login-failed", message: "Not logged in" };
    renderer.loginAction = { agentName: "Stub Agent", href: null, command: "stub-agent login" };
    renderer.render(host, projectionWith([failure]), new Set());
    expect(host.querySelector(".chat-login-command code")?.textContent).toBe("stub-agent login");
    renderer.loginAction = { agentName: "Stub Agent", href: null, command: "stub-agent login --device" };
    renderer.render(host, projectionWith([failure]), new Set());
    expect(host.querySelector(".chat-login-command code")?.textContent).toBe("stub-agent login --device");
  });

  test("a rate-limit standing is data for the composer, never a row", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const standing = (code: string, level: "warning" | "error"): ConversationItem =>
      ({ id: RATE_LIMIT_ITEM_ID, type: "notice", createdAt: 1, level, message: "Approaching your 7-day rate limit (77% used).", code, resetsAt: 1_788_400_000_000 });
    for (const item of [standing("rate-limit-warning", "warning"), standing("rate-limit-rejected", "error")]) {
      renderer.render(host, projectionWith([item]), new Set());
      expect(host.querySelector(`[data-chat-item-id="${RATE_LIMIT_ITEM_ID}"]`)).toBeNull();
      expect(host.querySelectorAll(".chat-item")).toHaveLength(0);
    }
  });

  test("a rate-limit-adjacent notice is still a row", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    // Only the two coded standings are data. Anything else keeps its row,
    // whatever its code begins with.
    renderer.render(host, projectionWith([{ id: "notice:policy", type: "notice", createdAt: 1, level: "info", message: "Your plan's rate limits changed.", code: "rate-limit-policy-changed" }]), new Set());
    expect(host.querySelector('[data-chat-item-id="notice:policy"]')).not.toBeNull();
  });

  test("a filtered standing between two tool calls does not split their group", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const tool = (n: number): ConversationItem => ({ id: `tool:${n}`, type: "tool", createdAt: n, name: "Read", status: "completed", input: JSON.stringify({ file_path: `${n}.ts` }), output: "x" });
    renderer.render(host, projectionWith([
      tool(1),
      tool(2),
      { id: RATE_LIMIT_ITEM_ID, type: "notice", createdAt: 3, level: "warning", message: "Approaching your 7-day rate limit (77% used).", code: "rate-limit-warning" },
      tool(4),
    ], { status: "completed" }), new Set());
    // One group holding all three calls: the standing is filtered before
    // grouping, so it cannot break a finished run apart.
    const groups = host.querySelectorAll(".chat-activity-group");
    expect(groups).toHaveLength(1);
    expect([...groups[0]!.querySelectorAll(".chat-group-items [data-chat-item-id]")].map(node => node.getAttribute("data-chat-item-id")))
      .toEqual(["tool:1", "tool:2", "tool:4"]);
  });
});

// Design D13: the run a typed command launches has no launching row; its
// own foreground row is what lists it with the subagents.
describe("a foreground run row", () => {
  const review = (status: "running" | "completed" | "stopped"): ConversationItem => ({
    id: "task:ad53ca64bd188affb", type: "background_task", createdAt: 5, taskId: "ad53ca64bd188affb", description: "/code-review",
    taskType: "local_agent", status, subagentType: "general-purpose", childConversationId: "sub:parent:ad53ca64bd188affb", foreground: true,
    ...(status === "running" ? {} : { summary: "/code-review" }),
  });
  const typed: ConversationItem = { id: "message:u1", type: "user_message", createdAt: 1, text: "/code-review low" };

  test("is listed as its own entry, named by the command and openable, running while its row runs", () => {
    const entries = subagentEntries([typed, review("running")]);
    expect(entries).toEqual([{ id: "task:ad53ca64bd188affb", description: "/code-review", status: "running", conversationId: "sub:parent:ad53ca64bd188affb" }]);
    expect(subagentLabel(entries[0]!)).toBe("/code-review");
    expect(subagentTrackSummary(entries)).toBe("1 of 1 subagent working · /code-review");
    // Settled, it stays listed and openable, as a finished subagent does.
    expect(subagentEntries([typed, review("completed")])).toEqual([expect.objectContaining({ status: "completed", conversationId: "sub:parent:ad53ca64bd188affb" })]);
  });

  test("keeps its place among the conversation's other runs", () => {
    const agent: ConversationItem = { id: "tool:a", type: "tool", createdAt: 9, name: "task", status: "running", input: JSON.stringify({ description: "Explore", prompt: "p", subagent_type: "explore" }) };
    expect(subagentEntries([typed, review("running"), agent]).map(entry => entry.id)).toEqual(["task:ad53ca64bd188affb", "tool:a"]);
  });

  test("adds no timeline row, running or settled: the command's output is the record", () => {
    const renderer = new TimelineRenderer();
    for (const status of ["running", "completed", "stopped"] as const) {
      const host = target();
      renderer.render(host, projectionWith([typed, review(status)], { status: "completed" }), new Set());
      expect(host.querySelector('[data-chat-item-id="task:ad53ca64bd188affb"]')).toBeNull();
      expect(host.querySelector('[data-chat-item-id="message:u1"]')).not.toBeNull();
    }
  });
});

describe("background task rows and tool elapsed time", () => {
  const settled = (status: "completed" | "failed" | "stopped", createdAt: number): ConversationItem => ({
    id: `task:${status}`, type: "background_task", createdAt, taskId: status, description: "Sleep for 20 seconds then echo done", taskType: "local_bash", toolUseId: "toolu_1", status, summary: status === "completed" ? "done" : status === "failed" ? "exit 1" : undefined,
  });

  test("a running task is not a timeline row; a settled one names its outcome and summary", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([
      { id: "task:live", type: "background_task", createdAt: 1, taskId: "live", description: "Still running", status: "running", progress: "Using Bash" },
      settled("completed", 2),
    ], { status: "background" }), new Set());
    expect(host.querySelector('[data-chat-item-id="task:live"]')).toBeNull();
    const row = host.querySelector('[data-chat-item-id="task:completed"]')!;
    expect(row.querySelector("summary > span")?.textContent).toBe("Background task finished");
    expect(row.querySelector(".chat-activity-status")?.textContent).toBe("finished");
    expect(row.querySelector(".chat-activity-subject")?.textContent).toBe("Sleep for 20 seconds then echo done");
    expect(row.querySelector(".chat-task-summary")?.textContent).toBe("done");
    expect(row.className).toContain("is-completed");
  });

  test("failed and stopped tasks read as such and join activity groups", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([settled("failed", 1), settled("stopped", 2), { id: "tool:x", type: "tool", createdAt: 3, name: "Read", status: "completed", input: JSON.stringify({ file_path: "out.txt" }), output: "done" }], { status: "completed" }), new Set());
    expect(host.querySelector(".chat-activity-group > summary .chat-activity-subject")?.textContent).toBe("Background task failed Sleep for 20 seconds then echo done · Background task stopped Sleep for 20 seconds then echo done · Read out.txt");
    expect(host.querySelector('[data-chat-item-id="task:failed"] .chat-activity-status')?.textContent).toBe("failed");
    expect(host.querySelector('[data-chat-item-id="task:stopped"] .chat-activity-status')?.textContent).toBe("stopped");
    expect(host.querySelector('[data-chat-item-id="task:stopped"]')?.className).toContain("is-cancelled");
  });

  test("a running tool with a reported elapsed time states it in place; reasoning rows do not", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const tool: ConversationItem = { id: "tool:slow", type: "tool", createdAt: 1, name: "Bash", status: "running", input: JSON.stringify({ command: "sleep 30" }) };
    renderer.render(host, projectionWith([tool]), new Set());
    expect(host.querySelector('[data-chat-item-id="tool:slow"] .chat-activity-status')?.textContent).toBe("running");
    renderer.render(host, projectionWith([{ ...tool, elapsedMs: 12_400 }]), new Set());
    expect(host.querySelector('[data-chat-item-id="tool:slow"] .chat-activity-status')?.textContent).toBe("running · 12s");
    renderer.render(host, projectionWith([{ ...tool, status: "completed", output: "ok" }]), new Set());
    expect(host.querySelector('[data-chat-item-id="tool:slow"] .chat-activity-status')?.textContent).toBe("completed");
    renderer.render(host, projectionWith([{ id: "reasoning:1", type: "reasoning", createdAt: 1, text: "hmm", status: "running" }]), new Set());
    expect(host.querySelector('[data-chat-item-id="reasoning:1"] .chat-activity-status')?.textContent).toBe("running");
  });
});

describe("scheduled wakeup rows and wakeup turns", () => {
  const fireAt = new Date(2026, 8, 24, 20, 3).getTime();
  const row = (status: "pending" | "fired" | "cancelled" | "paused" | "lost", extra: Partial<ConversationItem> = {}): ConversationItem => ({
    id: "wakeup:w1", type: "scheduled_wakeup", createdAt: 1, wakeupId: "w1", prompt: "check the build", recurring: false, schedule: "3 20 * * *",
    ...(status === "pending" ? { nextFireAt: fireAt } : {}), status, ...extra,
  } as ConversationItem);
  const render = (items: ConversationItem[], status: "scheduled" | "completed" | "running" = "completed") => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith(items, { status }), new Set());
    return host;
  };

  test("a pending wakeup is a timeline row with its prompt and fire time", () => {
    const host = render([row("pending")], "scheduled");
    const node = host.querySelector('[data-chat-item-id="wakeup:w1"]')!;
    const time = "20:03";
    expect(node.className).toContain("chat-wakeup is-pending");
    expect(node.querySelector(".chat-wakeup-label")?.textContent).toContain(`Wakeup scheduled · about ${time}`);
    expect(node.querySelector(".chat-wakeup-subject")?.textContent).toBe("check the build");
    expect(node.querySelector("[data-chat-jump]")).toBeNull();
  });

  test("a recurring wakeup says so and names its next fire", () => {
    const host = render([row("pending", { id: "wakeup:c1", wakeupId: "c1", recurring: true, schedule: "*/5 * * * *" } as never)], "scheduled");
    expect(host.querySelector('[data-chat-item-id="wakeup:c1"] .chat-wakeup-label')?.textContent).toMatch(/^Recurring wakeup scheduled · next about /);
  });

  test("a fired wakeup links the turn it started", () => {
    const host = render([row("fired", { firedTurnId: "message:wakeup:p1" } as never)]);
    const node = host.querySelector('[data-chat-item-id="wakeup:w1"]')!;
    expect(node.className).toContain("is-fired");
    expect(node.querySelector(".chat-wakeup-label")?.textContent).toBe("Wakeup fired");
    expect(node.querySelector("[data-chat-jump]")?.getAttribute("data-chat-jump")).toBe("message:wakeup:p1");
  });

  test("cancelled and lost wakeups read as such; a lost one carries its reason", () => {
    const cancelled = render([row("cancelled")]).querySelector('[data-chat-item-id="wakeup:w1"]')!;
    expect(cancelled.querySelector(".chat-wakeup-label")?.textContent).toBe("Wakeup cancelled");
    expect(cancelled.querySelector(".chat-wakeup-message")).toBeNull();
    const lost = render([row("lost", { message: "The agent's schedule did not survive its session." } as never)]).querySelector('[data-chat-item-id="wakeup:w1"]')!;
    expect(lost.className).toContain("is-lost");
    expect(lost.querySelector(".chat-wakeup-label")?.textContent).toBe("Wakeup lost");
    expect(lost.querySelector(".chat-wakeup-message")?.textContent).toBe("The agent's schedule did not survive its session.");
  });

  test("the scheduling call is its own row: what was scheduled, when, with which prompt", () => {
    const host = render([
      { id: "tool:w", type: "tool", createdAt: 1, name: "ScheduleWakeup", status: "completed", input: JSON.stringify({ delaySeconds: 60, reason: "waiting on CI", prompt: "check the build" }), output: "Next wakeup scheduled for 20:03:00." },
      { id: "tool:c", type: "tool", createdAt: 2, name: "CronCreate", status: "completed", input: JSON.stringify({ cron: "*/5 * * * *", prompt: "poll the queue", recurring: true }), output: "Scheduled recurring job c1." },
    ].map(item => item as ConversationItem));
    const wakeup = host.querySelector('[data-chat-item-id="tool:w"]')!;
    expect(wakeup.querySelector("summary > span")?.textContent).toBe("Schedule wakeup");
    expect(wakeup.querySelector(".chat-activity-subject")?.textContent).toBe("in 1 min");
    const cron = host.querySelector('[data-chat-item-id="tool:c"]')!;
    expect(cron.querySelector("summary > span")?.textContent).toBe("Schedule task");
    expect(cron.querySelector(".chat-activity-subject")?.textContent).toBe("every */5 * * * *");
    const opened = render([{ id: "tool:c", type: "tool", createdAt: 2, name: "CronCreate", status: "running", input: JSON.stringify({ cron: "*/5 * * * *", prompt: "poll the queue" }) } as ConversationItem]);
    expect(opened.querySelector('[data-chat-item-id="tool:c"] .chat-tool-command')?.textContent).toBe("poll the queue");
    expect(opened.querySelector('[data-chat-item-id="tool:c"] .chat-tool-meta')?.textContent).toBe("Repeats on */5 * * * *");
  });

  test("a paused cron reads as paused with its notice, and a durable call is not promised to survive", () => {
    const paused = render([row("paused", { recurring: true, message: "Paused: the agent's session ended. Claude Code restores this schedule when the conversation runs again." } as never)]).querySelector('[data-chat-item-id="wakeup:w1"]')!;
    expect(paused.className).toContain("is-paused");
    expect(paused.querySelector(".chat-wakeup-label")?.textContent).toBe("Recurring wakeup paused");
    expect(paused.querySelector(".chat-wakeup-message")?.textContent).toContain("restores this schedule");
    const durable = render([{ id: "tool:d", type: "tool", createdAt: 1, name: "CronCreate", status: "running", input: JSON.stringify({ cron: "0 9 * * *", prompt: "standup", durable: true }) } as ConversationItem]);
    expect(durable.textContent).not.toContain("restarts");
  });

  test("a wakeup turn opens with a wakeup header, never a user bubble, and points back at its wakeup", () => {
    const host = render([
      row("fired", { firedTurnId: "message:wakeup:p1" } as never),
      { id: "message:wakeup:p1", type: "user_message", createdAt: 2, text: "check the build", origin: "wakeup", wakeupId: "w1" },
      { id: "a1", type: "assistant_message", createdAt: 3, markdown: "Build is green.", completedAt: 4 },
    ]);
    const header = host.querySelector('[data-chat-item-id="message:wakeup:p1"]')!;
    expect(header.className).toContain("chat-wakeup-turn");
    expect(header.className).not.toContain("chat-user-message");
    expect(header.querySelector(".chat-wakeup-turn-label")?.textContent).toBe("Wakeup");
    expect(header.querySelector(".chat-wakeup-turn-prompt")?.textContent).toBe("check the build");
    expect(header.querySelector("[data-chat-jump]")?.getAttribute("data-chat-jump")).toBe("wakeup:w1");
    expect(host.querySelectorAll(".chat-user-message")).toHaveLength(0);
    // Without a known wakeup the header still names the origin, with no link.
    const unattributed = render([{ id: "message:wakeup:p2", type: "user_message", createdAt: 2, text: "continue", origin: "wakeup" }]);
    expect(unattributed.querySelector(".chat-wakeup-turn [data-chat-jump]")).toBeNull();
    expect(unattributed.querySelector(".chat-wakeup-turn-label")?.textContent).toBe("Wakeup");
  });
});

describe("compaction markers and context reports", () => {
  const tool = (id: string, createdAt: number): ConversationItem => ({ id, type: "tool", createdAt, name: "Bash", status: "completed", input: JSON.stringify({ command: `echo ${id}` }), output: id });

  test("a compaction renders as a labelled boundary with the reported figures", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([
      tool("tool:a", 1),
      { id: "compaction:1", type: "compaction", createdAt: 2, trigger: "auto", preTokens: 180_000, postTokens: 40_000 },
      tool("tool:b", 3),
    ], { status: "completed" }), new Set());
    const marker = host.querySelector(".chat-compaction")!;
    expect(marker.textContent).toBe("Context compacted · 180,000 → 40,000 tokens");
    expect(marker.getAttribute("role")).toBe("status");
    // Between the two runs, with the earlier content still above it.
    const ids = [...host.querySelectorAll("[data-chat-item-id]")].map(node => node.getAttribute("data-chat-item-id"));
    expect(ids).toEqual(["tool:a", "compaction:1", "tool:b"]);
  });

  test("a manual compaction without figures still names itself", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([{ id: "compaction:2", type: "compaction", createdAt: 2, trigger: "manual" }]), new Set());
    expect(host.querySelector(".chat-compaction")?.textContent).toBe("Context compacted on request");
  });

  test("a context report is data for the readout, never a row, and never splits a group", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([
      tool("tool:a", 1),
      { id: "context:report:1", type: "context_report", createdAt: 2, total: 9_697, max: 1_000_000 },
      { id: "window:1", type: "context_window", createdAt: 2, model: { providerId: "anthropic", modelId: "opus" }, limit: 1_000_000, window: { source: "session", freshness: "current" } },
      tool("tool:b", 3),
      tool("tool:c", 4),
    ], { status: "completed" }), new Set());
    expect(host.querySelector('[data-chat-item-id="context:report:1"]')).toBeNull();
    expect(host.querySelector('[data-chat-item-id="window:1"]')).toBeNull();
    expect(host.querySelectorAll(".chat-activity-group")).toHaveLength(1);
  });
});

describe("plan approvals carry the plan and agent-provided intents", () => {
  const plan: ConversationItem = {
    id: "permission:plan1",
    type: "permission",
    createdAt: 3,
    requestId: "plan1",
    action: "Review the plan",
    resources: [],
    status: "pending",
    plan: "## Plan\n\n1. Do the **thing**",
    choices: [
      { id: "implement", label: "Approve and implement" },
      { id: "implement-and-restore", label: "Approve, then return to acceptEdits", description: "Go back afterwards" },
    ],
  };

  test("renders the plan as markdown with one button per intent plus Reject", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([plan]), new Set());
    expect(host.querySelector(".chat-request-plan")?.innerHTML).toContain("<strong>thing</strong>");
    const choiceButtons = [...host.querySelectorAll("[data-permission-choice]")];
    expect(choiceButtons.map(button => button.getAttribute("data-permission-choice"))).toEqual(["implement", "implement-and-restore"]);
    // The generic approve pair is replaced; rejecting stays universal.
    const outcomes = [...host.querySelectorAll("[data-permission-outcome]")].map(button => button.getAttribute("data-permission-outcome"));
    expect(outcomes).toEqual(["rejected"]);
    expect(host.textContent).not.toContain("Allow always");
  });

  test("a resolved choice card recedes to the chosen intent's label", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([{ ...plan, status: "resolved", outcome: "approved-once", choiceId: "implement-and-restore" } as ConversationItem]), new Set());
    expect(host.querySelector(".chat-request-trace")?.textContent).toBe("Approve, then return to acceptEdits");
    expect(host.querySelector(".chat-request-plan")).toBeNull();
  });
});

describe("permission choices state the authority they grant", () => {
  const permission: ConversationItem = {
    id: "permission:p1",
    type: "permission",
    createdAt: 3,
    requestId: "p1",
    action: "skill",
    resources: ["review-code"],
    status: "pending",
  };

  function renderPending(): HTMLElement {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([permission]), new Set());
    return host;
  }

  test("offers all three choices, and the persistent one keeps its wire value", () => {
    const host = renderPending();
    const outcomes = [...host.querySelectorAll("[data-permission-outcome]")]
      .map(node => (node as HTMLElement).dataset.permissionOutcome);
    expect(outcomes).toEqual(["approved-once", "rejected", "approved-session"]);

    // The transported value is unchanged — only the human-facing text moved.
    const persistent = host.querySelector('[data-permission-outcome="approved-session"]') as HTMLElement;
    expect(persistent.textContent).toBe("Allow always");
  });

  test("states the owning agent's reach of persistent approval and never calls it session-limited", () => {
    // OpenCode's own verified sentence, carried on its descriptor.
    const renderer = new TimelineRenderer();
    renderer.permissionScopeNote = "“Allow always” also covers later conversations, and similar requests — until OpenCode restarts.";
    const host = target();
    renderer.render(host, projectionWith([permission]), new Set());
    const text = host.textContent ?? "";
    expect(text).toContain("later conversations");
    expect(text).toContain("until OpenCode restarts");
    // The mislabel this change exists to remove, in any of its shapes.
    expect(text).not.toContain("Allow session");
    expect(text).not.toMatch(/only (this|the current) (session|conversation)\b/i);
  });

  test("a Claude Code card states Claude Code's reach and never names another agent", () => {
    const renderer = new TimelineRenderer();
    renderer.permissionScopeNote = "“Allow always” also covers similar requests for the rest of this turn. Nothing is saved to your settings.";
    const host = target();
    renderer.render(host, projectionWith([permission]), new Set());
    const scope = host.querySelector(".chat-request-scope")!.textContent ?? "";
    expect(scope).toContain("rest of this turn");
    expect(host.textContent).not.toContain("OpenCode");
    // Changing the declared sentence re-renders the card with the new one.
    renderer.permissionScopeNote = "Something else entirely.";
    renderer.render(host, projectionWith([permission]), new Set());
    expect(host.querySelector(".chat-request-scope")!.textContent).toBe("Something else entirely.");
  });

  test("the confirmation stage shows the agent's pattern apart from the resource, then Confirm and Cancel", () => {
    const renderer = new TimelineRenderer();
    renderer.permissionScopeNote = "“Allow always” also covers later conversations, and similar requests — until OpenCode restarts.";
    const host = target();
    const shell: ConversationItem = { ...permission, action: "bash", resources: ["git status --short"], alwaysPatterns: ["git status *"] };
    renderer.render(host, projectionWith([shell]), new Set());
    // Not confirming: the generic pair, no stage.
    expect(host.querySelector("[data-permission-confirming]")).toBeNull();
    expect(host.querySelector('[data-permission-outcome="approved-session"]')).not.toBeNull();

    renderer.confirming.add(shell.id);
    renderer.render(host, projectionWith([shell]), new Set());
    const stage = host.querySelector("[data-permission-confirming]")!;
    expect(stage).not.toBeNull();
    // The agent's pattern, not the command, is what will be allowed, and
    // the command stays listed above it, apart from the pattern list.
    expect([...stage.querySelectorAll(".chat-request-always code")].map(code => code.textContent)).toEqual(["git status *"]);
    expect([...host.querySelectorAll("[data-chat-item-id] > ul > li code")].map(code => code.textContent)).toEqual(["git status --short"]);
    expect(stage.querySelector(".chat-request-confirm-action")!.textContent).toBe("bash");
    // Entries are called standing permissions, not match patterns: under
    // Claude Code one can be a mode switch or a withdrawn directory.
    expect(stage.querySelector(".chat-request-confirm-lead")!.textContent).toContain("standing permissions");
    expect(stage.querySelector(".chat-request-confirm-lead")!.textContent).not.toContain("matching");
    expect(stage.querySelector(".chat-request-scope")!.textContent).toContain("until OpenCode restarts");
    expect(stage.querySelector("[data-permission-confirm]")!.textContent).toBe("Confirm");
    expect(stage.querySelector("[data-permission-cancel]")!.textContent).toBe("Cancel");
    // The generic pair is gone while confirming: nothing here replies.
    expect(host.querySelector("[data-permission-outcome]")).toBeNull();

    // Leaving the stage brings the pair back.
    renderer.confirming.delete(shell.id);
    renderer.render(host, projectionWith([shell]), new Set());
    expect(host.querySelector("[data-permission-confirming]")).toBeNull();
    expect(host.querySelector('[data-permission-outcome="approved-session"]')).not.toBeNull();
  });

  test("a sole wildcard names the whole permission; no pattern is said plainly", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const wildcard: ConversationItem = { ...permission, action: "webfetch", alwaysPatterns: ["*"] };
    // A card enters the stage after it has painted, never before.
    renderer.render(host, projectionWith([wildcard]), new Set());
    renderer.confirming.add(wildcard.id);
    renderer.render(host, projectionWith([wildcard]), new Set());
    const lead = host.querySelector(".chat-request-confirm-lead")!.textContent!;
    expect(lead).toContain("every");
    expect(lead).toContain("not only this one");
    expect(host.querySelector(".chat-request-confirm-action")!.textContent).toBe("webfetch");
    expect(host.querySelector(".chat-request-always")).toBeNull();

    const stageFor = (item: ConversationItem) => {
      const bare = new TimelineRenderer();
      bare.permissionScopeNote = "“Allow always” also covers similar requests for the rest of this turn.";
      const bareHost = target();
      bare.render(bareHost, projectionWith([item]), new Set());
      bare.confirming.add(item.id);
      bare.render(bareHost, projectionWith([item]), new Set());
      return bareHost.querySelector<HTMLElement>("[data-permission-confirming]")!;
    };
    // Explicitly empty: nothing reusable is installed, so no lifetime
    // sentence, which would contradict the line above it.
    const empty = stageFor({ ...permission, alwaysPatterns: [] });
    expect(empty.querySelector(".chat-request-confirm-lead")!.textContent).toContain("only this request");
    expect(empty.querySelector(".chat-request-always")).toBeNull();
    expect(empty.querySelector(".chat-request-scope")).toBeNull();
    // Absent: the agent did not say, which is not the same as nothing. The
    // stage says so and keeps the lifetime sentence, and never claims
    // "only this request".
    const unknown = stageFor(permission);
    expect(unknown.querySelector(".chat-request-confirm-lead")!.textContent).toContain("did not report");
    expect(unknown.textContent).not.toContain("only this request");
    expect(unknown.querySelector(".chat-request-always")).toBeNull();
    expect(unknown.querySelector(".chat-request-scope")).not.toBeNull();
  });

  test("a card with agent intents never enters the stage, and a resolved or queued card leaves it", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const choices: ConversationItem = { ...permission, choices: [{ id: "implement", label: "Approve" }] };
    renderer.render(host, projectionWith([choices]), new Set());
    renderer.confirming.add(choices.id);
    renderer.render(host, projectionWith([choices]), new Set());
    expect(host.querySelector("[data-permission-confirming]")).toBeNull();
    expect(host.querySelector("[data-permission-choice]")).not.toBeNull();

    renderer.confirming.add(permission.id);
    renderer.render(host, projectionWith([{ ...permission, status: "resolved", outcome: "approved-session" }]), new Set());
    expect(renderer.confirming.has(permission.id)).toBe(false);
    expect(host.querySelector("[data-permission-confirming]")).toBeNull();
    expect(host.querySelector(".chat-request-trace")!.textContent).toBe("Allowed always");

    // Queued behind an earlier request: not answerable, so not confirming.
    renderer.confirming.add(permission.id);
    renderer.render(host, projectionWith([permission, { ...permission, id: "permission:p2", requestId: "p2", createdAt: 0 }]), new Set());
    expect(renderer.confirming.has(permission.id)).toBe(false);
  });

  test("switching conversations drops an open confirmation, so a reused id cannot inherit it", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([permission]), new Set());
    renderer.confirming.add(permission.id);
    renderer.render(host, projectionWith([permission]), new Set());
    expect(host.querySelector("[data-permission-confirming]")).not.toBeNull();
    // Another conversation with the same request id starts at its choices.
    renderer.render(host, { ...projectionWith([permission]), conversationId: "elsewhere" }, new Set());
    expect(renderer.confirming.size).toBe(0);
    expect(host.querySelector("[data-permission-confirming]")).toBeNull();
    expect(host.querySelector('[data-permission-outcome="approved-session"]')).not.toBeNull();
  });

  test("an agent that declares no scope sentence gets no scope line, not another agent's", () => {
    const host = renderPending();
    expect(host.querySelector(".chat-request-scope")).toBeNull();
    expect(host.textContent).not.toContain("OpenCode");
  });

  test("a pending edit permission shows its diff where the choices are; a plain one shows none", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([{ ...permission, diff: "@@ -1 +1 @@\n-old line\n+new line" }]), new Set());
    const change = host.querySelector(".chat-request-change .chat-diff");
    expect(change).not.toBeNull();
    expect(change!.textContent).toContain("- old line");
    expect(change!.textContent).toContain("+ new line");
    // The diff sits with the approve/reject actions, in the same card.
    expect(host.querySelector(".chat-request .chat-request-actions")).not.toBeNull();

    const bare = target();
    renderer.render(bare, projectionWith([permission]), new Set());
    expect(bare.querySelector(".chat-request-change")).toBeNull();
  });

  test("a resolved edit permission does not re-show its diff", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([{ ...permission, status: "resolved", outcome: "approved-once", diff: "@@ -1 +1 @@\n-a\n+b" }]), new Set());
    expect(host.querySelector(".chat-request-change")).toBeNull();
    expect(host.querySelector(".chat-request-trace")!.textContent).toBe("Allowed once");
  });

  test("a resolved request states its outcome without offering choices again", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([{ ...permission, status: "resolved", outcome: "approved-session" }]), new Set());
    expect(host.querySelectorAll("[data-permission-outcome]")).toHaveLength(0);
    // Receded: the outcome is stated in words in the summary trace, the card is
    // closed, and the resources it named are still in the collapsed body.
    expect(host.querySelector(".chat-request-trace")!.textContent).toBe("Allowed always");
    expect(host.querySelector("details.chat-request")!.hasAttribute("open")).toBe(false);
    expect(host.querySelector("details.chat-request ul code")!.textContent).toContain("review-code");
  });

  test("a resolved card the reader opened stays open when the item is republished", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const row = () => host.querySelector("details.chat-request") as HTMLElement;
    renderer.render(host, projectionWith([{ ...permission, status: "resolved", outcome: "approved-once" }]), new Set());
    expect(row().hasAttribute("open")).toBe(false);

    // The reader opens the receded card to audit what was granted.
    row().setAttribute("open", "");
    // A resync republishes the same resolved item with fresh object identity;
    // that is not a new resolution, and it must not snap the audit shut.
    renderer.render(host, projectionWith([{ ...permission, status: "resolved", outcome: "approved-once" }]), new Set());
    expect(row().hasAttribute("open")).toBe(true);

    // The pending→resolved transition is what recedes: a card that resolves
    // while open starts closed.
    const fresh = target();
    renderer.render(fresh, projectionWith([permission]), new Set());
    const pendingRow = fresh.querySelector("details.chat-request") as HTMLElement;
    expect(pendingRow.hasAttribute("open")).toBe(true);
    renderer.render(fresh, projectionWith([{ ...permission, status: "resolved", outcome: "rejected" }]), new Set());
    expect((fresh.querySelector("details.chat-request") as HTMLElement).hasAttribute("open")).toBe(false);
  });
});

describe("a request's state is visible without reading it", () => {
  const base = { type: "permission" as const, action: "bash", resources: ["rm -rf build"] };
  function stack(): HTMLElement {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([
      { ...base, id: "permission:done", createdAt: 1, requestId: "done", status: "resolved", outcome: "approved-once" },
      { ...base, id: "permission:active", createdAt: 2, requestId: "active", status: "pending" },
      { ...base, id: "permission:queued", createdAt: 3, requestId: "queued", status: "pending" },
    ]), new Set());
    return host;
  }

  test("each state is carried as data, so styling and counting cannot disagree", () => {
    const host = stack();
    const states = [...host.querySelectorAll("[data-request-state]")]
      .map(node => (node as HTMLElement).dataset.requestState);
    // New arrivals cannot displace the request awaiting an answer.
    expect(states).toEqual(["resolved", "needs-answer", "queued"]);
  });

  test("the distinction is not colour alone", () => {
    const host = stack();
    const active = host.querySelector('[data-chat-item-id="permission:active"]')!;
    const queued = host.querySelector('[data-chat-item-id="permission:queued"]')!;
    const resolved = host.querySelector('[data-chat-item-id="permission:done"]')!;
    expect(active.querySelector(".chat-request-badge")?.textContent).toBe("Needs your answer");
    expect(queued.querySelector(".chat-request-badge")?.textContent).toBe("Waiting its turn");
    expect(resolved.querySelector(".chat-request-badge")).toBeNull();
  });

  test("a queued request is never described as obsolete", () => {
    const queued = stack().querySelector('[data-chat-item-id="permission:queued"]')!;
    const text = queued.textContent ?? "";
    // Said once, by the badge.
    expect(text.split("Waiting its turn")).toHaveLength(2);
    for (const lie of ["Superseded", "superseded", "obsolete", "Resolved"]) {
      expect(text).not.toContain(lie);
    }
  });

  test("questions carry the same states as permissions", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([
      { ...question, id: "question:older", createdAt: 1, requestId: "older" },
      { ...question, id: "question:newer", createdAt: 2, requestId: "newer" },
    ]), new Set());
    const states = [...host.querySelectorAll("[data-request-state]")]
      .map(node => (node as HTMLElement).dataset.requestState);
    expect(states).toEqual(["queued", "needs-answer"]);
    const waiting = host.querySelector('[data-chat-item-id="question:older"]')!;
    expect(waiting.textContent!.split("Waiting its turn")).toHaveLength(2);
    // What it asks is readable before its turn, and nothing in it answers.
    const asked = question.questions[0]!;
    expect(waiting.querySelector(".chat-question-upcoming > p")!.textContent).toBe(asked.prompt);
    expect(waiting.querySelectorAll(".chat-question-upcoming li")).toHaveLength(asked.options.length + (asked.allowFreeForm ? 1 : 0));
    expect(waiting.querySelector("input, button, form")).toBeNull();
  });
});

describe("requests owned by different conversations do not block each other", () => {
  const perm = { type: "permission" as const, action: "bash", resources: ["ls"], status: "pending" as const };

  test("each owner gets its own answerable request", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([
      // The parent's own older request, then its newer one, then a subagent's.
      { ...perm, id: "permission:own-old", createdAt: 1, requestId: "own-old" },
      { ...perm, id: "permission:own-new", createdAt: 2, requestId: "own-new" },
      { ...perm, id: "permission:child", createdAt: 3, requestId: "child", conversationId: "sub-1" },
    ]), new Set());
    const state = (id: string) => (host.querySelector(`[data-chat-item-id="${id}"]`) as HTMLElement).dataset.requestState;
    // The parent's oldest is answerable, and so is the subagent's — one does
    // not consume the other's slot.
    expect(state("permission:own-new")).toBe("queued");
    expect(state("permission:child")).toBe("needs-answer");
    expect(state("permission:own-old")).toBe("needs-answer");
  });

  test("queue order wins over timestamp ties and transcript order", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    // Transcript sorting and lexical ids do not determine permission order.
    renderer.render(host, projectionWith([
      { ...perm, id: "permission:req-b", createdAt: 5, requestId: "req-b", queueOrder: 2 },
      { ...perm, id: "permission:req-a", createdAt: 5, requestId: "req-a", queueOrder: 1 },
    ]), new Set());
    const state = (id: string) => (host.querySelector(`[data-chat-item-id="${id}"]`) as HTMLElement).dataset.requestState;
    expect(state("permission:req-b")).toBe("queued");
    expect(state("permission:req-a")).toBe("needs-answer");
  });

  test("a surfaced subagent request says who is asking", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([
      { ...perm, id: "permission:own", createdAt: 1, requestId: "own" },
      { ...perm, id: "permission:sub", createdAt: 2, requestId: "sub", conversationId: "child-1" },
    ]), new Set());
    // The decision reaches the user's other conversations, so who is asking is
    // part of what they need to decide.
    expect(host.querySelector('[data-chat-item-id="permission:sub"]')?.textContent).toContain("Requested by Subagent.");
    expect(host.querySelector('[data-chat-item-id="permission:own"]')?.textContent).not.toContain("Requested by");
  });

  test("a single-owner permission queue is FIFO", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    renderer.render(host, projectionWith([
      { ...perm, id: "permission:a", createdAt: 1, requestId: "a", conversationId: "c1" },
      { ...perm, id: "permission:b", createdAt: 2, requestId: "b", conversationId: "c1" },
    ]), new Set());
    const states = [...host.querySelectorAll("[data-request-state]")].map(n => (n as HTMLElement).dataset.requestState);
    expect(states).toEqual(["needs-answer", "queued"]);
  });
});

describe("foreign request origins", () => {
  const childId = "child-1";
  const task: ConversationItem = {
    id: "tool:agent", type: "tool", createdAt: 1, name: "task", status: "completed",
    input: JSON.stringify({ description: "Review renderer", subagent_type: "explore", prompt: "go" }),
    childConversationId: childId,
  };
  const permission: ConversationItem = {
    id: "permission:child", type: "permission", createdAt: 2, requestId: "child-permission",
    conversationId: childId, action: "bash", resources: ["bun test"], status: "pending",
  };

  test("pending and resolved permission and question cards retain labelled transcript controls", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const resolvedQuestion: ConversationItem = {
      ...question, id: "question:child", conversationId: childId, status: "resolved",
      outcome: { kind: "answered", answers: [["a"]] },
    };
    renderer.render(host, projectionWith([task, permission, resolvedQuestion]), new Set());

    for (const id of ["permission:child", "question:child"]) {
      const card = host.querySelector(`[data-chat-item-id="${id}"]`)!;
      expect(card.querySelector(".chat-request-origin")?.textContent).toContain("Requested by explore · Review renderer.");
      expect(card.querySelector<HTMLButtonElement>("[data-open-conversation]")?.dataset.openConversation).toBe(childId);
    }
  });

  test("late task attribution replaces the generic fallback without changing the request", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const childQuestion = { ...question, conversationId: childId } satisfies ConversationItem;
    renderer.render(host, projectionWith([childQuestion]), new Set());
    const fallback = host.querySelector('[data-chat-item-id="question:q1"]')!;
    expect(fallback.querySelector(".chat-request-origin")?.textContent).toContain("Requested by Subagent.");

    renderer.render(host, projectionWith([childQuestion, task]), new Set());
    const attributed = host.querySelector('[data-chat-item-id="question:q1"]')!;
    expect(attributed).not.toBe(fallback);
    expect(attributed.querySelector(".chat-request-origin")?.textContent).toContain("Requested by explore · Review renderer.");
  });

  test("escapes hostile child IDs in transcript controls", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const hostile = `child\"><img src=x onerror="globalThis.pwned=true">`;
    renderer.render(host, projectionWith([
      { ...task, childConversationId: hostile },
      { ...permission, conversationId: hostile },
    ]), new Set());

    const control = host.querySelector<HTMLButtonElement>("[data-open-conversation]")!;
    expect(control.dataset.openConversation).toBe(hostile);
    expect(host.querySelector("img")).toBeNull();
  });

  test("own requests have no origin and capability-disabled foreign requests have no dead control", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const ownQuestion = { ...question, conversationId: "c1" } satisfies ConversationItem;
    renderer.render(host, projectionWith([task, ownQuestion, permission]), new Set(), false);

    const own = host.querySelector('[data-chat-item-id="question:q1"]')!;
    const foreign = host.querySelector('[data-chat-item-id="permission:child"]')!;
    expect(own.querySelector(".chat-request-origin")).toBeNull();
    expect(own.querySelector("[data-open-conversation]")).toBeNull();
    expect(foreign.querySelector(".chat-request-origin")?.textContent).toBe("Requested by a subagent of this conversation.");
    expect(foreign.querySelector("[data-open-conversation]")).toBeNull();
  });
});

describe("reversible-history controls", () => {
  test("renders Revert only when the main timeline declares the capability", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const item: ConversationItem = { id: "message:user", type: "user_message", createdAt: 1, text: "try this" };
    renderer.render(host, projectionWith([item]), new Set());
    expect(host.querySelector("[data-history-revert]")).toBeNull();

    renderer.render(host, projectionWith([item]), new Set(), true, true);
    const button = host.querySelector<HTMLButtonElement>("[data-history-revert]")!;
    expect(button.dataset.historyRevert).toBe("message:user");
    expect(button.getAttribute("aria-label")).toBe("Revert message");
  });

  test("reconciles escaped hidden turns and hides the dock when restored", () => {
    const shell = document.createElement("details");
    const label = document.createElement("span");
    const items = document.createElement("div");
    shell.append(label, items);
    const renderer = new RevertedMessagesDockRenderer(shell, label, items);
    renderer.render([
      { id: 'message:\"one', text: "first <turn>" },
      { id: "message:two", text: "second turn" },
    ]);

    expect(shell.hidden).toBe(false);
    expect(label.textContent).toBe("2 reverted messages");
    expect(items.querySelectorAll("[data-history-restore]")).toHaveLength(2);
    expect(items.querySelector("img")).toBeNull();
    expect(items.textContent).toContain("first <turn>");

    renderer.render([]);
    expect(shell.hidden).toBe(true);
    expect(items.childElementCount).toBe(0);
  });
});

describe("tool output is streamed live and bounded when finished", () => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");

  test("a running tool shows its tail live and opens itself", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const item: ConversationItem = { id: "tool:t1", type: "tool", createdAt: 1, name: "bash", status: "running", output: lines(30) };
    renderer.render(host, projectionWith([item]), new Set());
    const row = host.querySelector('[data-chat-item-id="tool:t1"]') as HTMLDetailsElement;
    expect(row.hasAttribute("open")).toBe(true);
    // The tail is shown; earlier lines are elided without rescanning to count them.
    expect(host.querySelector(".chat-tool-stream")!.textContent).toContain("line 30");
    expect(host.querySelector(".chat-tool-stream")!.textContent).not.toContain("line 1\n");
    expect(host.querySelector(".chat-output-elided")!.textContent).toBe("Earlier output omitted");
  });

  test("a finished tool bounds long output behind a show-more, keeping the rest", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const item: ConversationItem = { id: "tool:t2", type: "tool", createdAt: 1, name: "bash", status: "completed", output: lines(30) };
    renderer.render(host, projectionWith([item]), new Set());
    // Preview shown, the rest behind a native show-more that still holds it.
    expect(host.querySelector(".chat-tool-stream")).toBeNull();
    const more = host.querySelector(".chat-output-more") as HTMLDetailsElement;
    expect(more.querySelector("summary")!.textContent).toContain("Show 18 more lines");
    expect(more.hasAttribute("open")).toBe(false);
    expect(more.textContent).toContain("line 30");
  });

  test("a shell command's output is terminal text: escapes render, a redrawn line counts once", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    // Thirteen lines once the progress line has been redrawn in place; as raw
    // bytes it is many more, and shown raw the colours are bracket codes.
    const output = `\x1b[32mpass\x1b[0m one\n${Array.from({ length: 11 }, (_, i) => `line ${i + 2}`).join("\n")}\n` + "Downloading  10%\rDownloading  55%\rDownloading 100%";
    const bash = (status: "running" | "completed"): ConversationItem => ({ id: "tool:sh", type: "tool", createdAt: 1, name: "bash", status, input: JSON.stringify({ command: "bun test" }), output });
    renderer.render(host, projectionWith([bash("running")]), new Set());
    const stream = host.querySelector(".chat-shell-viewport")!;
    expect(stream.classList.contains("chat-tool-terminal")).toBe(true);
    expect(stream.querySelectorAll(".chat-shell-line")).toHaveLength(13);
    expect(host.querySelector(".chat-output-elided")).toBeNull();
    expect(stream.textContent).toContain("pass one");
    expect(stream.textContent).toContain("line 2");
    expect(stream.textContent).toContain("Downloading 100%");
    expect(stream.textContent).not.toContain("55%");

    renderer.render(host, projectionWith([bash("completed")]), new Set());
    expect(host.querySelector(".chat-tool-stream")).toBeNull();
    expect(host.querySelector(".chat-output-more")).toBeNull();
    expect(host.querySelector(".chat-shell-viewport")).toBe(stream);
    expect(stream.textContent).toContain("Downloading 100%");
    expect(host.querySelector("pre.chat-tool-terminal .ansi-fg-2")!.textContent).toBe("pass");
  });

  test("a subagent's row states its cost once the child reported a price", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const agent = (usage?: TokenUsage): ConversationItem => ({ id: "tool:ag", type: "tool", createdAt: 1, name: "task", status: "completed", input: JSON.stringify({ description: "Review renderer", subagent_type: "explore" }), childConversationId: "child", ...(usage ? { usage } : {}) });
    renderer.render(host, projectionWith([agent({ input: 10, costUsd: 0 })]), new Set());
    expect(host.querySelector('[data-chat-item-id="tool:ag"] .chat-activity-subject')!.textContent).toBe("explore · Review renderer");
    renderer.render(host, projectionWith([agent({ input: 10, costUsd: 0.13 })]), new Set());
    expect(host.querySelector('[data-chat-item-id="tool:ag"] .chat-activity-subject')!.textContent).toBe("explore · Review renderer · $0.13");
    // A list-price estimate reads as one (#591).
    renderer.render(host, projectionWith([agent({ input: 10, costUsd: 0.13, costEstimated: true })]), new Set());
    const subject = host.querySelector('[data-chat-item-id="tool:ag"] .chat-activity-subject')!;
    // Read aloud as an estimate; shown as the compact ≈ figure.
    expect(subject.textContent).toBe("explore · Review renderer · ≈ $0.13, list-price estimate");
    expect(subject.querySelector(".sr-only")!.textContent).toBe(", list-price estimate");
  });

  test("each task's row states that task's own cost: a reused subagent's rows differ, and a launcher's row leaves out what it launched", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const task = (id: string, description: string, costUsd: number, extra: Partial<ToolItem> = {}): ConversationItem => ({
      id, type: "tool", createdAt: 1, name: "task", status: "completed", input: JSON.stringify({ description, subagent_type: "general" }), childConversationId: "child", usage: { input: 10, costUsd }, ...extra,
    });
    const subject = (id: string) => host.querySelector(`[data-chat-item-id="${id}"] .chat-activity-subject`)!.textContent;
    renderer.render(host, projectionWith([
      // One subagent, two tasks: two rows, two figures — neither the agent's total.
      task("tool:t1", "Summarise README", 0.0113),
      task("tool:t2", "Shorten README summary", 0.0057),
      // A subagent that launched its own: the row is its own spend, and the
      // $0.0255 beneath it is the receipt's to list, not this row's to add.
      task("tool:t3", "Audit mermaid docs", 0.0116, { childConversationId: "other", descendants: [
        { id: "tool:g", parentId: "tool:t3", description: "Find mermaid files", subagent: "explore", conversationId: "grandchild", usage: { costUsd: 0.0255 } },
      ] }),
    ]), new Set());
    expect(subject("tool:t1")).toBe("general · Summarise README · $0.0113");
    expect(subject("tool:t2")).toBe("general · Shorten README summary · $0.0057");
    expect(subject("tool:t3")).toBe("general · Audit mermaid docs · $0.0116");
  });

  test("a control string spanning the running tail's cut does not leak its payload", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    // An OSC payload with newlines, then eleven ordinary lines: the raw
    // twelve-line cut lands inside the payload.
    const output = `start\n\x1b]0;secret title\nwith newline\x07${Array.from({ length: 11 }, (_, i) => `line ${i + 1}`).join("\n")}`;
    const item: ConversationItem = { id: "tool:osc", type: "tool", createdAt: 1, name: "bash", status: "running", input: JSON.stringify({ command: "x" }), output };
    renderer.render(host, projectionWith([item]), new Set());
    const text = host.querySelector(".chat-shell-viewport")!.textContent!;
    expect(text).not.toContain("with newline");
    expect(text).not.toContain("secret");
    expect(text).toContain("line 1");
    expect(text).toContain("line 11");
  });

  test("other tools interpret escapes but keep the plain block", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const item: ConversationItem = { id: "tool:rd", type: "tool", createdAt: 1, name: "read", status: "completed", input: JSON.stringify({ filePath: "/tmp/a.log" }), output: "\x1b[31merr\x1b[0m fine", error: "\x1b[1mboom\x1b[0m" };
    renderer.render(host, projectionWith([item]), new Set());
    const block = host.querySelector('[data-chat-item-id="tool:rd"] pre:not(.chat-tool-error)')!;
    expect(block.classList.contains("chat-tool-terminal")).toBe(false);
    expect(block.querySelector(".ansi-fg-1")!.textContent).toBe("err");
    const error = host.querySelector(".chat-tool-error")!;
    expect(error.classList.contains("chat-tool-terminal")).toBe(false);
    expect(error.querySelector(".ansi-bold")!.textContent).toBe("boom");
  });

  test("a finished tool with short output shows it whole", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const item: ConversationItem = { id: "tool:t3", type: "tool", createdAt: 1, name: "bash", status: "completed", output: lines(4) };
    renderer.render(host, projectionWith([item]), new Set());
    expect(host.querySelector(".chat-output-more")).toBeNull();
    expect(host.querySelector('[data-chat-item-id="tool:t3"] pre')!.textContent).toContain("line 4");
  });

  test("a running shell update keeps one viewport and every supplied line", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const command = (output: string): ConversationItem => ({
      id: "tool:shell", type: "command", createdAt: 1, command: "bun test", status: "running", output,
    });

    renderer.render(host, projectionWith([command(lines(20))]), new Set());
    const viewport = host.querySelector(".chat-shell-viewport");
    const first = viewport!.querySelector(".chat-shell-line");
    renderer.render(host, projectionWith([command(lines(30))]), new Set());

    expect(host.querySelectorAll('[data-chat-item-id="tool:shell"]')).toHaveLength(1);
    const stream = host.querySelector(".chat-shell-viewport")!;
    expect(stream).toBe(viewport!);
    expect(stream.querySelector(".chat-shell-line")).toBe(first);
    expect(stream.querySelectorAll(".chat-shell-line")).toHaveLength(30);
    expect(stream.textContent).toContain("line 30");
    expect(stream.textContent).toContain("line 1\n");
    // OpenCode's own shell step is a `command` item, not a bash tool: it
    // gets the terminal look the same way.
    expect(stream.classList.contains("chat-tool-terminal")).toBe(true);
  });

  test("a fast-completed shell retains all output in one bounded viewport", () => {
    const renderer = new TimelineRenderer();
    const host = target();
    const item: ConversationItem = {
      id: "tool:fast-shell", type: "command", createdAt: 1, command: "bun test", status: "completed", output: lines(30), exitCode: 0,
    };
    renderer.render(host, projectionWith([item], { status: "idle" }), new Set());

    expect(host.querySelectorAll('[data-chat-item-id="tool:fast-shell"]')).toHaveLength(1);
    expect(host.querySelector('[data-chat-item-id="tool:fast-shell"] .chat-activity-status')!.textContent).toBe("completed");
    expect(host.querySelector(".chat-output-more")).toBeNull();
    expect(host.querySelectorAll(".chat-shell-viewport")).toHaveLength(1);
    expect(host.querySelector(".chat-shell-viewport")!.textContent).toContain("line 30");
  });
});

describe("day separators", () => {
  // Local wall-clock instants, so every case holds in whatever zone runs it.
  const local = (day: number, hour = 12, minute = 0) => new Date(2026, 8, day, hour, minute).getTime();
  const now = local(25, 10);
  const user = (id: string, createdAt: number): ConversationItem => ({ id: `message:${id}`, type: "user_message", createdAt, text: id });
  const answer = (id: string, createdAt: number): ConversationItem => ({ id: `part:${id}`, type: "assistant_message", createdAt, markdown: id });
  const read = (id: string, createdAt: number): ConversationItem => ({ id: `tool:${id}`, type: "tool", createdAt, name: "read", status: "completed", input: JSON.stringify({ filePath: `${id}.ts` }) });
  const host = () => dom.document.createElement("div") as unknown as HTMLElement;
  const renderer = () => { const value = new TimelineRenderer(); value.now = () => now; return value; };
  const outline = (element: HTMLElement) => Array.from(element.children).map(child => child.classList.contains("chat-day-separator") ? `day:${child.textContent}` : child.getAttribute("data-chat-item-id"));
  const longDate = (at: number) => new Date(at).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" });
  // The visible label beyond yesterday: short weekday and ISO date.
  const isoLabel = (at: number) => `${new Date(at).toLocaleDateString([], { weekday: "short" })} 2026-09-${String(new Date(at).getDate()).padStart(2, "0")}`;

  test("each local day's run starts with its separator, the first day included", () => {
    const element = host();
    const older = local(23, 9);
    renderer().render(element, projectionWith([user("a", older), answer("a", older + 60_000), user("b", local(24, 18)), user("c", local(25, 8)), answer("c", local(25, 8, 1))], { status: "idle" }), new Set());
    expect(outline(element)).toEqual([`day:${isoLabel(older)}`, "message:a", "part:a", "day:Yesterday", "message:b", "day:Today", "message:c", "part:c"]);
    const separator = element.querySelector<HTMLElement>(".chat-day-separator")!;
    expect(separator.getAttribute("role")).toBe("separator");
    expect(separator.hasAttribute("data-chat-item-id")).toBe(false);
    expect(separator.getAttribute("data-chat-day")).toBe("2026-09-23");
    expect(separator.querySelector("time")!.getAttribute("datetime")).toBe("2026-09-23");
    expect(element.querySelectorAll(".chat-day-separator")[2]!.getAttribute("aria-label")).toBe(`Today, ${longDate(local(25))}`);
    // An older day is read aloud in the locale's long form rather than as ISO.
    expect(separator.getAttribute("aria-label")).toBe(longDate(older));
    expect(separator.textContent).toBe(`${new Date(older).toLocaleDateString([], { weekday: "short" })} 2026-09-23`);
  });

  test("an item's hover time is weekday, ISO date, and 24-hour clock", () => {
    const element = host();
    renderer().render(element, projectionWith([user("a", local(20, 19, 43))], { status: "idle" }), new Set());
    expect(element.querySelector('[data-chat-item-id="message:a"]')!.getAttribute("title")).toBe(`${new Date(local(20)).toLocaleDateString([], { weekday: "short" })} 2026-09-20 19:43`);
  });

  test("a single past day is still dated", () => {
    const element = host();
    renderer().render(element, projectionWith([user("a", local(18)), answer("a", local(18, 13))], { status: "idle" }), new Set());
    expect(outline(element)).toEqual([`day:${isoLabel(local(18))}`, "message:a", "part:a"]);
  });

  test("23:50 and 00:10 are separated", () => {
    const element = host();
    renderer().render(element, projectionWith([user("a", local(24, 23, 50)), answer("a", local(25, 0, 10))], { status: "idle" }), new Set());
    expect(outline(element)).toEqual(["day:Yesterday", "message:a", "day:Today", "part:a"]);
  });

  test("a group takes the day of its first member", () => {
    const element = host();
    renderer().render(element, projectionWith([user("a", local(24, 23)), read("x", local(24, 23, 59)), read("y", local(25, 0, 1)), read("z", local(25, 0, 2)), answer("a", local(25, 0, 3))], { status: "idle" }), new Set());
    expect(outline(element)).toEqual(["day:Yesterday", "message:a", "group:tool:x", "day:Today", "part:a"]);
  });

  test("unknown times stay in the day before them and a recurring day is not labelled twice", () => {
    const element = host();
    renderer().render(element, projectionWith([user("a", local(24)), answer("a", 0), answer("placeholder", 7), user("b", local(25)), answer("skewed", local(24, 13)), user("c", local(25, 11))], { status: "idle" }), new Set());
    expect(outline(element)).toEqual(["day:Yesterday", "message:a", "part:a", "part:placeholder", "day:Today", "message:b", "part:skewed", "message:c"]);
  });

  test("an accepted draft belongs to today", () => {
    const element = host();
    renderer().render(element, projectionWith([user("a", local(24))], { status: "idle", acceptedDrafts: [{ requestId: "r1", messageId: "m1", text: "now" }] as ChatProjection["acceptedDrafts"] }), new Set());
    expect(outline(element)[2]).toBe("day:Today");
  });

  test("separators are reused across renders and removed with their days", () => {
    const element = host();
    const view = renderer();
    const first = [user("a", local(24)), user("b", local(25))];
    view.render(element, projectionWith(first, { status: "idle" }), new Set());
    const today = element.querySelector('[data-chat-day="2026-09-25"]');
    view.render(element, projectionWith([...first, answer("b", local(25, 11))], { status: "idle" }), new Set());
    expect(element.querySelector('[data-chat-day="2026-09-25"]')).toBe(today);
    view.render(element, projectionWith([user("b", local(25))], { status: "idle" }), new Set());
    expect(outline(element)).toEqual(["day:Today", "message:b"]);
  });

  test("labels roll over at local midnight without a render", () => {
    const timers: Array<{ callback: () => void; delay: number }> = [];
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    Reflect.set(globalThis, "setTimeout", (callback: () => void, delay: number) => { timers.push({ callback, delay }); return timers.length as unknown as ReturnType<typeof setTimeout>; });
    Reflect.set(globalThis, "clearTimeout", () => {});
    try {
      const element = host();
      const view = renderer();
      let clock = local(25, 23, 30);
      view.now = () => clock;
      view.render(element, projectionWith([user("a", local(24)), user("b", local(25))], { status: "idle" }), new Set());
      expect(outline(element)).toEqual(["day:Yesterday", "message:a", "day:Today", "message:b"]);
      const armed = timers.at(-1)!;
      expect(armed.delay).toBe(30 * 60_000 + 1_000);
      clock = local(26, 0, 0) + 1_000;
      armed.callback();
      expect(outline(element)).toEqual([`day:${isoLabel(local(24))}`, "message:a", "day:Yesterday", "message:b"]);
      expect(element.querySelectorAll(".chat-day-separator")[1]!.getAttribute("aria-label")).toBe(`Yesterday, ${longDate(local(25))}`);
    } finally {
      Reflect.set(globalThis, "setTimeout", realSetTimeout);
      Reflect.set(globalThis, "clearTimeout", realClearTimeout);
    }
  });

  test("a notice's reset is stated by weekday and clock, so it is still true when replayed later", () => {
    const element = host();
    // Rendered long after the reset: nothing relative ("now", "in 2h", a bare
    // "today" clock) may be baked into the durable notice.
    const reset = local(21, 14);
    renderer().render(element, projectionWith([{ id: "notice:x", type: "notice", createdAt: local(21, 9), level: "warning", message: "Heads up.", resetsAt: reset }], { status: "idle" }), new Set());
    const weekday = new Date(reset).toLocaleDateString([], { weekday: "short" });
    expect(element.querySelector(".chat-notice")!.textContent).toBe(`Heads up. Resets ${weekday} 14:00.`);
  });

  test("separators are skipped by find", () => {
    const element = host();
    renderer().render(element, projectionWith([user("a", local(25, 9))], { status: "idle" }), new Set());
    expect(element.querySelector(".chat-day-separator")!.hasAttribute("data-find-skip")).toBe(true);
  });

  test("a time ahead of the reader's clock is read as now, never as a later day", () => {
    const element = host();
    const view = renderer();
    const late = local(25, 23, 59);
    view.now = () => late;
    // The agent's clock runs a few minutes ahead, past the reader's midnight.
    view.render(element, projectionWith([user("a", local(25, 20)), answer("a", local(26, 0, 3)), user("b", local(26, 0, 4))], { status: "idle" }), new Set());
    expect(outline(element)).toEqual(["day:Today", "message:a", "part:a", "message:b"]);
  });

  test("streaming renders neither rewrite labels nor re-aim the midnight timer; a new day does", () => {
    const timers: Array<{ callback: () => void; delay: number }> = [];
    let cleared = 0;
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    Reflect.set(globalThis, "setTimeout", (callback: () => void, delay: number) => { timers.push({ callback, delay }); return timers.length as unknown as ReturnType<typeof setTimeout>; });
    Reflect.set(globalThis, "clearTimeout", () => { cleared += 1; });
    try {
      const element = host();
      const view = renderer();
      let clock = local(25, 10);
      view.now = () => clock;
      const items = [user("a", local(24)), user("b", local(25))];
      view.render(element, projectionWith(items, { status: "idle" }), new Set());
      expect(timers).toHaveLength(1);
      const today = element.querySelector<HTMLElement>('[data-chat-day="2026-09-25"] time')!;
      // A marker text: any relabel on the next renders would overwrite it.
      today.textContent = "untouched";
      for (let tick = 1; tick <= 5; tick++) {
        clock = local(25, 10) + tick * 50;
        view.render(element, projectionWith([...items, answer("b", local(25, 10))], { status: "running" }), new Set());
      }
      expect(timers).toHaveLength(1);
      expect(cleared).toBe(0);
      expect(today.textContent).toBe("untouched");
      // The tab slept past midnight and its timer has not run yet: the next
      // render relabels and aims at the following midnight.
      clock = local(26, 8);
      view.render(element, projectionWith([...items, answer("b", local(25, 10))], { status: "idle" }), new Set());
      expect(outline(element)).toEqual([`day:${isoLabel(local(24))}`, "message:a", "day:Yesterday", "message:b", "part:b"]);
      expect(timers).toHaveLength(2);
      expect(timers.at(-1)!.delay).toBe(16 * 3_600_000 + 1_000);
    } finally {
      Reflect.set(globalThis, "setTimeout", realSetTimeout);
      Reflect.set(globalThis, "clearTimeout", realClearTimeout);
    }
  });
});

// GitHub #476: OpenCode's ask for an MCP tool carries the tool's name and a
// `*`, nothing about the call. The arguments live on the tool row the
// request belongs to (2.x names it in `source`; 1.x's classic event in
// `tool.callID`), and the card reads them from there while it is open.
describe("a wildcard permission shows the call it would allow", () => {
  const codeRow: ConversationItem = {
    id: "tool:call_function_dh8j80sy7yde_1",
    type: "tool",
    createdAt: 2,
    name: "execute",
    status: "running",
    input: JSON.stringify({ code: 'const res = await tools.tracker.create_issue({\n  title: "Login fails on Safari",\n  labels: ["bug", "safari"],\n});\nreturn res;' }),
  };
  const directRow: ConversationItem = {
    id: "tool:call_direct",
    type: "tool",
    createdAt: 2,
    name: "tracker_create_issue",
    status: "running",
    input: JSON.stringify({ title: "Login fails on Safari", body: "Steps: open /login.", labels: ["bug", "safari"] }),
  };
  const asked = (overrides: Partial<Extract<ConversationItem, { type: "permission" }>> = {}): ConversationItem => ({
    id: "permission:per_mcp",
    type: "permission",
    createdAt: 3,
    requestId: "per_mcp",
    action: "tracker_create_issue",
    resources: ["*"],
    alwaysPatterns: ["*"],
    status: "pending",
    ...overrides,
  });
  function render(items: ConversationItem[]): HTMLElement {
    const host = target();
    new TimelineRenderer().render(host, projectionWith(items), new Set());
    return host;
  }
  const card = (host: HTMLElement) => host.querySelector('[data-chat-item-id="permission:per_mcp"]') as HTMLElement;

  test("the row the request names supplies the arguments, and the bare wildcard is not drawn", () => {
    const host = render([codeRow, asked({ sourceToolId: codeRow.id })]);
    const pre = card(host).querySelector(".chat-request-arguments") as HTMLElement;
    expect(pre.textContent).toContain('title: "Login fails on Safari"');
    expect(pre.textContent).toContain("tools.tracker.create_issue");
    expect(card(host).querySelectorAll("li")).toHaveLength(0);
    // The action stays the tool's name as OpenCode sent it.
    expect(card(host).querySelector("summary")!.textContent).toContain("Permission: tracker_create_issue");
    // The choices are still where they were.
    expect([...card(host).querySelectorAll("[data-permission-outcome]")]).toHaveLength(3);
  });

  test("the summary names the MCP server and tool, and the confirmation keeps the raw action", () => {
    const host = render([codeRow, asked({ sourceToolId: codeRow.id, mcp: { server: "github", tool: "create_issue" }, action: "github_create_issue" })]);
    expect(card(host).querySelector("summary")!.textContent).toContain("Permission: MCP github › create_issue");
    expect(card(host).querySelector("summary")!.textContent).not.toContain("github_create_issue");
    // The stage names what OpenCode installs: the action as sent.
    const confirming = new TimelineRenderer();
    const staged = target();
    const items = [codeRow, asked({ sourceToolId: codeRow.id, mcp: { server: "github", tool: "create_issue" }, action: "github_create_issue" })];
    confirming.render(staged, projectionWith(items), new Set());
    confirming.confirming.add("permission:per_mcp");
    confirming.render(staged, projectionWith(items), new Set());
    expect(staged.querySelector(".chat-request-confirm-action")!.textContent).toBe("github_create_issue");
    // Unresolved: the action as sent.
    const bare = render([asked()]);
    expect(bare.querySelector("summary")!.textContent).toContain("Permission: tracker_create_issue");
  });

  test("a request that names no row falls back to the open row under its action name", () => {
    const host = render([directRow, asked()]);
    const pre = card(host).querySelector(".chat-request-arguments") as HTMLElement;
    expect(pre.textContent).toBe('title: Login fails on Safari\nbody: Steps: open /login.\nlabels: ["bug","safari"]');
  });

  test("a named row that is not in the conversation yields today's card, not a guess by name", () => {
    const host = render([directRow, asked({ sourceToolId: "tool:call_elsewhere" })]);
    expect(card(host).querySelector(".chat-request-arguments")).toBeNull();
    expect([...card(host).querySelectorAll("li code")].map(node => node.textContent)).toEqual(["*"]);
  });

  test("a finished row under the action name is not the call being asked about", () => {
    const host = render([{ ...directRow, status: "completed" } as ConversationItem, asked()]);
    expect(card(host).querySelector(".chat-request-arguments")).toBeNull();
    expect([...card(host).querySelectorAll("li code")].map(node => node.textContent)).toEqual(["*"]);
  });

  test("a request naming a specific resource adds no arguments even with a row of the same name open", () => {
    const bashRow: ConversationItem = { id: "tool:call_bash", type: "tool", createdAt: 2, name: "bash", status: "running", input: JSON.stringify({ command: "git status --short" }) };
    const host = render([bashRow, asked({ action: "bash", resources: ["git status --short"], alwaysPatterns: ["git status *"], sourceToolId: bashRow.id })]);
    expect(card(host).querySelector(".chat-request-arguments")).toBeNull();
    expect([...card(host).querySelectorAll("li code")].map(node => node.textContent)).toEqual(["git status --short"]);
  });

  test("a resolved card recedes without the block", () => {
    const host = render([codeRow, asked({ sourceToolId: codeRow.id, status: "resolved", outcome: "approved-once" })]);
    expect(card(host).querySelector(".chat-request-arguments")).toBeNull();
    expect([...card(host).querySelectorAll("li code")].map(node => node.textContent)).toEqual(["*"]);
    expect(card(host).querySelector(".chat-request-trace")!.textContent).toContain("Allowed once");
  });

  test("the card fills in when the row's input lands after it", () => {
    const host = target();
    const renderer = new TimelineRenderer();
    renderer.render(host, projectionWith([{ ...directRow, input: undefined } as ConversationItem, asked()]), new Set());
    expect(card(host).querySelector(".chat-request-arguments")).toBeNull();
    renderer.render(host, projectionWith([directRow, asked()]), new Set());
    expect(card(host).querySelector(".chat-request-arguments")!.textContent).toContain("Login fails on Safari");
  });

  test("arguments read one per line, a multi-line value on its own lines, and non-JSON input as it is", () => {
    expect(permissionCallArguments(JSON.stringify({ title: "A", count: 2, labels: ["x"] }))).toBe('title: A\ncount: 2\nlabels: ["x"]');
    expect(permissionCallArguments(JSON.stringify({ code: "line 1\nline 2" }))).toBe("code:\nline 1\nline 2");
    expect(permissionCallArguments("{}")).toBe("(no arguments)");
    expect(permissionCallArguments("not json")).toBe("not json");
    expect(permissionCallArguments(undefined)).toBeUndefined();
    expect(permissionCallArguments("   ")).toBeUndefined();
  });
});

describe("tool-result images", () => {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

  test("an image shows as a thumbnail that opens in the viewer from a blob: URL, with the row open and no base64 as text", () => {
    const renderer = new TimelineRenderer();
    const target = dom.document.createElement("div") as unknown as HTMLElement;
    const tool: ToolItem = { id: "tool:shot", type: "tool", createdAt: 1, name: "uatu-render_render_screenshot", status: "completed", output: "Captured", images: [{ mimeType: "image/png", data: PNG }] };
    renderer.render(target, projectionWith([tool]), new Set());
    const row = target.querySelector("[data-chat-item-id='tool:shot']")!;
    expect(row.hasAttribute("open")).toBe(true);
    const view = row.querySelector(".chat-tool-image")!;
    const source = view.getAttribute("data-attachment-view")!;
    expect(source.startsWith("blob:")).toBe(true);
    expect(view.getAttribute("data-attachment-view-type")).toBe("image/png");
    expect(view.querySelector("img")?.getAttribute("src")).toBe(source);
    expect(target.innerHTML).not.toContain(PNG);
    expect(row.textContent).not.toContain("Screenshot not retained");
    // A re-render keeps the same URL rather than minting another.
    renderer.render(target, projectionWith([{ ...tool, output: "Captured again" }]), new Set());
    expect(target.querySelector(".chat-tool-image")!.getAttribute("data-attachment-view")).toBe(source);
  });

  test("an image the history did not retain shows the placeholder", () => {
    const renderer = new TimelineRenderer();
    const target = dom.document.createElement("div") as unknown as HTMLElement;
    renderer.render(target, projectionWith([{ id: "tool:gone", type: "tool", createdAt: 1, name: "uatu-render_render_screenshot", status: "completed", output: "Captured", imagesOmitted: true }]), new Set());
    expect(target.querySelector(".chat-tool-image-missing")?.textContent).toBe("Screenshot not retained");
    expect(target.querySelector(".chat-tool-image")).toBeNull();
  });
});
