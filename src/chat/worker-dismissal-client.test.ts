import { expect, test } from "bun:test";
import { WorkerDismissalClient, WorkerViewDismissals, visibleWorkers, workerCanDismissRow, workerDismissible, workerExecutionIds, workerFinishedDismissible } from "./worker-dismissal-client";
import { compactWorkers, type CompactWorker } from "./compact-work";
import type { BackgroundTaskItem, ConversationItem } from "./types";
import { parseConversationItem } from "./validation";
import type { LiveTopicConsumer } from "../shell/live-channel";
import { CheckingPresentation } from "./worker-dismissal-client-checking";
import { WORKER_DISMISSAL_ALIAS_LIMIT } from "./worker-dismissal-identity";

const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const body = (conversationId = "opencode:parent", dismissed = true, revision = 1) => ({ version: 1, conversationId, entries: [{ executionId: "exec:one", revision, dismissed }] });
const worker = (kind: "working" | "needs-answer" | "unavailable" | "ended", executionId = "exec:one"): CompactWorker => ({ id: "row", name: "Worker", kind: "agent", references: [], since: 1, settledAt: 1, state: kind === "working" || kind === "needs-answer" ? "working" : "unknown", activity: { kind, executionId } });

test("the default browser fetch is not invoked with the coordinator as its receiver", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  Reflect.set(globalThis, "fetch", async function (this: unknown, _url: string, init?: RequestInit) {
    if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
    calls++;
    return Response.json(body(undefined, init?.method === "POST"));
  });
  const client = new WorkerDismissalClient({ changed: () => {} });
  try {
    client.select("opencode:parent"); await flush();
    expect(client.error).toBe("");
    await client.dismiss("exec:one");
    expect(client.dismissed.has("exec:one")).toBe(true); expect(calls).toBe(2);
  } finally { client.dispose(); Reflect.set(globalThis, "fetch", original); }
});

test("visibility uses exact execution and current activity always wins", () => {
  const marks = new Set(["exec:one"]);
  expect(visibleWorkers([worker("unavailable"), worker("ended")], marks)).toHaveLength(0);
  expect(visibleWorkers([worker("working"), worker("needs-answer"), worker("unavailable", "exec:two")], marks)).toHaveLength(3);
});

for (const [scenario, status, kind, withheld, dismissible, visibleWithMark] of [
  ["withheld Unavailable", "running", "unavailable", true, false, true],
  ["withheld Ended", "running", "ended", true, false, true],
  ["ordinary Unavailable", "running", "unavailable", false, true, false],
  ["ordinary Ended", "running", "ended", false, true, false],
  ["ordinary Completed", "completed", "ended", false, true, false],
  ["ordinary Working", "running", "working", false, false, true],
] as const) test(`projected dismissal: ${scenario}`, () => {
  const executionId = `v1:${"1".repeat(64)}`;
  const item = parseConversationItem({
    type: "background_task", id: "task:run", taskId: "run", toolUseId: "call",
    taskType: "agent", description: "Review", createdAt: 10, status,
    ...(withheld ? { outcomeWithheld: true, stateUncertain: true } : {}),
    activity: { kind, executionId },
  });
  const workers = compactWorkers([item]);
  expect(workers).toHaveLength(1);
  const row = workers[0]!;
  expect(workerExecutionIds(row)).toEqual([executionId]);
  expect(visibleWorkers(workers, new Set([`v1:${"2".repeat(64)}`]))).toEqual([row]);
  expect({
    dismissible: workerDismissible(row),
    visibleWithMark: visibleWorkers(workers, new Set([executionId])).includes(row),
  }).toEqual({ dismissible, visibleWithMark });
  if (!withheld) expect(row).not.toHaveProperty("outcomeWithheld");
});

/** Dismiss from a row whose one source item is the painted one. */
const paintedDismiss = (view: WorkerViewDismissals, source: ConversationItem, current: CompactWorker, presented: CompactWorker, save: (ids: readonly string[]) => void) => {
  view.paint([source]);
  return view.dismiss([source], current, presented, save);
};

const viewSource: BackgroundTaskItem = {
  type: "background_task", id: "task:run", taskId: "run", childConversationId: "child", toolUseId: "call",
  description: "Review", status: "running", createdAt: 10, activity: { kind: "unavailable", executionId: "exec:one" },
};

test.each([
  { description: "agent without execution proof", task: { ...viewSource, activity: { kind: "unavailable" } } },
  { description: "ended shell without execution proof", task: { ...viewSource, taskType: "shell", activity: { kind: "ended" } } },
  { description: "withheld exact execution", task: { ...viewSource, outcomeWithheld: true } },
  { description: "session active but exact task unverified", task: { ...viewSource, activity: { kind: "session-active", executionId: "exec:one" } } },
] satisfies { description: string; task: BackgroundTaskItem }[])("$description clears only the same row without attempting a save", ({ task }) => {
  const view = new WorkerViewDismissals();
  const writes: (readonly string[])[] = [];
  const items = [task];
  const raw = compactWorkers(items)[0]!;
  expect(paintedDismiss(view, task, raw, raw, ids => writes.push(ids))).toBe(true);
  expect(writes).toEqual([]);
  expect(view.filter([...items], compactWorkers(items))).toEqual([]);
  // A real replacement shows the row again: a different execution, or a
  // newly proven one when the row had none.
  const replaced = [{ ...task, activity: { ...task.activity!, executionId: "exec:two" } }];
  expect(view.filter(replaced, compactWorkers(replaced))).toHaveLength(1);
  expect(view.filter(items, compactWorkers(items))).toHaveLength(1);
  expect(paintedDismiss(view, task, raw, raw, ids => writes.push(ids))).toBe(true);
  view.reset();
  expect(view.filter(items, compactWorkers(items))).toHaveLength(1);
  expect(writes).toEqual([]);
});

test.each(["working", "needs-answer"] as const)("verified %s overrides previous saved and view-only dismissal", kind => {
  const view = new WorkerViewDismissals();
  const task: BackgroundTaskItem = { ...viewSource, outcomeWithheld: true };
  const rows = compactWorkers([task]);
  const noSave = () => { throw new Error("not save-eligible"); };
  expect(paintedDismiss(view, task, rows[0]!, rows[0]!, noSave)).toBe(true);
  expect(view.filter([task], rows)).toHaveLength(0);
  const active = { ...rows[0]!, state: "working", activity: { kind, executionId: "exec:one" }, outcomeWithheld: undefined } satisfies CompactWorker;
  const marks = new Set(["exec:one"]);
  expect(visibleWorkers([active], marks)).toEqual([active]);
  // Exercise activity independently of object replacement.
  expect(view.filter([task], [active])).toEqual([active]);
  expect(paintedDismiss(view, task, active, active, noSave)).toBe(false);
  expect(view.filter([task], rows)).toEqual(rows);
});

test("Checking does not dismiss until expiry, and the presentation deadline cannot authorize a save", () => {
  let now = 0;
  const checking = new CheckingPresentation(() => {}, () => now, { setTimeout: () => 1, clearTimeout: () => {} });
  const view = new WorkerViewDismissals();
  const task: BackgroundTaskItem = { ...viewSource, activity: { kind: "checking", executionId: "exec:one" } };
  const raw = compactWorkers([task]);
  const noSave = () => { throw new Error("the timer must not grant save authority"); };
  const before = checking.paint("parent", raw);
  expect(paintedDismiss(view, task, raw[0]!, before[0]!, noSave)).toBe(false);
  expect(visibleWorkers(raw, new Set(["exec:one"]))).toEqual(raw);
  expect(view.filter([task], before)).toEqual(before);
  now = 10_000;
  const expired = checking.paint("parent", raw);
  expect(expired[0]?.activity?.kind).toBe("unavailable");
  expect(paintedDismiss(view, task, raw[0]!, expired[0]!, noSave)).toBe(true);
  expect(view.filter([task], expired)).toEqual([]);
  checking.dispose();
});

test("an exact eligible dismissal uses the saved path and a failed save does not clear the row", async () => {
  const view = new WorkerViewDismissals();
  const posts: unknown[] = [];
  let fail = true;
  const client = new WorkerDismissalClient({ changed: () => {}, fetcher: async (_url, init) => {
    if (init?.method !== "POST") return Response.json(body(undefined, false, 7));
    posts.push(JSON.parse(init.body as string));
    return fail ? new Response(null, { status: 503 }) : Response.json(body(undefined, true, 8));
  } });
  const rows = compactWorkers([viewSource]);
  let save: Promise<boolean> | undefined;
  const dismiss = () => {
    view.paint([viewSource]);
    expect(client.canSave()).toBe(true);
    return view.dismiss([viewSource], rows[0]!, rows[0]!, ids => { save = client.dismiss(ids[0], ids); }, client.canSave());
  };
  const visible = () => view.filter([viewSource], visibleWorkers(rows, client.dismissed));
  try {
    client.select("opencode:parent");
    await flush();
    expect(dismiss()).toBe(false);
    expect(visible()).toEqual(rows);
    expect(await save).toBe(false);
    expect(client.error).toContain("Could not save");
    expect(visible()).toEqual(rows);
    fail = false;
    expect(dismiss()).toBe(false);
    expect(await save).toBe(true);
    expect(visible()).toEqual([]);
    expect(posts).toEqual(Array(2).fill({ version: 1, conversationId: "opencode:parent", executionId: "exec:one", expectedRevision: 7, operation: "dismiss" }));
  } finally { client.dispose(); }
});

test.each([
  { fence: "identity unavailable", notice: "complete execution identity",
    workers: [{ ...viewSource, id: "task:other", taskId: "other", activity: { kind: "working" } }] },
  { fence: "capacity exceeded", notice: "tracking is full",
    workers: Array.from({ length: 8193 }, (_, i): BackgroundTaskItem => ({ ...viewSource, id: `task:${i}`, taskId: `${i}`, activity: { kind: "working", executionId: `exec:active:${i}` } })) },
] satisfies { fence: string; notice: string; workers: BackgroundTaskItem[] }[])("a Hub preflight refusal ($fence) falls back to a view-only clear without a save attempt", async ({ notice, workers }) => {
  const view = new WorkerViewDismissals();
  let posts = 0;
  const client = new WorkerDismissalClient({ changed: () => {}, fetcher: async (_url, init) => {
    if (init?.method === "POST") posts++;
    return Response.json(body(undefined, false, 7));
  } });
  const rows = compactWorkers([viewSource]);
  try {
    client.select("opencode:parent");
    await flush();
    client.observe(compactWorkers(workers));
    expect(client.error).toContain(notice);
    expect(client.canSave()).toBe(false);
    view.paint([viewSource]);
    // A stale painted source still does nothing.
    expect(view.dismiss([{ ...viewSource }], rows[0]!, rows[0]!, () => { throw new Error("must not save"); }, client.canSave())).toBe(false);
    expect(view.dismiss([viewSource], rows[0]!, rows[0]!, () => { throw new Error("preflight refusal must not save"); }, client.canSave())).toBe(true);
    await flush();
    expect(posts).toBe(0);
    expect(view.filter([viewSource], visibleWorkers(rows, client.dismissed))).toEqual([]);
    expect(client.error).toContain(notice);
  } finally { client.dispose(); }
});

test.each(["agent", "shell"] as const)("an unresolved legacy %s without activity clears the view only, even with launcher ids", taskType => {
  const view = new WorkerViewDismissals();
  const task: BackgroundTaskItem = { type: "background_task", id: "task:legacy", taskId: "legacy", toolUseId: "call", taskType,
    description: "Legacy", status: "running", stateUncertain: true, createdAt: 10 };
  const rows = compactWorkers([task]);
  expect(rows[0]!.state).toBe("unknown");
  const noSave = () => { throw new Error("uncertain identity must not save"); };
  expect(paintedDismiss(view, task, rows[0]!, rows[0]!, noSave)).toBe(true);
  expect(view.filter([task], rows)).toEqual([]);
});

test.each(["agent", "shell"] as const)("an ended-without-result %s with exact ids saves its painted run", taskType => {
  const view = new WorkerViewDismissals();
  const task: BackgroundTaskItem = { ...viewSource, taskType, activity: { kind: "ended", executionId: "exec:one" } };
  const rows = compactWorkers([task]);
  expect(rows[0]!.state).toBe("unknown");
  const writes: (readonly string[])[] = [];
  expect(paintedDismiss(view, task, rows[0]!, rows[0]!, ids => writes.push(ids))).toBe(false);
  expect(writes).toEqual([["exec:one"]]);
  expect(view.filter([task], rows)).toEqual(rows);
});

test.each(["completed", "failed", "stopped"] as const)("a %s row has no row Dismiss; Dismiss finished owns it, legacy ids included", status => {
  const task: BackgroundTaskItem = { type: "background_task", id: "task:local", taskId: "local", description: "Local", status, createdAt: 10 };
  for (const row of [compactWorkers([task])[0]!, { ...compactWorkers([task])[0]!, dismissalIds: [] }]) {
    expect(workerCanDismissRow(row)).toBe(false);
    expect(paintedDismiss(new WorkerViewDismissals(), task, row, row, () => { throw new Error("row action must not save"); })).toBe(false);
    // The bulk action's single rule still includes the row; locally it then
    // saves `executionId ?? worker.id`, so a row without execution ids keeps
    // its legacy worker-id mark.
    expect(workerFinishedDismissible(row)).toBe(true);
  }
});

// A terminal report without an `activity` key merges over the running row and
// keeps its stale activity; the presented state ignores it, and so must
// dismissal, as the source predicate does for non-running rows.
for (const status of ["completed", "failed", "stopped"] as const) for (const kind of ["session-active", "checking"] as const) {
  test(`a ${status} row with stale ${kind} activity stays dismissible through Dismiss finished and saved marks`, () => {
    const task: BackgroundTaskItem = { ...viewSource, status, activity: { kind, executionId: "exec:one" } };
    const row = compactWorkers([task])[0]!;
    expect(row.state).toBe(status);
    expect(workerFinishedDismissible(row)).toBe(true);
    expect(visibleWorkers([row], new Set(["exec:one"]))).toEqual([]);
    expect(workerCanDismissRow(row)).toBe(false);
    expect(paintedDismiss(new WorkerViewDismissals(), task, row, row, () => { throw new Error("row action must not save"); })).toBe(false);
    const withheld = compactWorkers([{ ...task, outcomeWithheld: true }])[0]!;
    expect(workerDismissible(withheld)).toBe(false);
    expect(workerFinishedDismissible(withheld)).toBe(false);
    expect(visibleWorkers([withheld], new Set(["exec:one"]))).toEqual([withheld]);
    // A running row with the same activity keeps refusing.
    const running = compactWorkers([{ ...task, status: "running" }])[0]!;
    expect(workerDismissible(running)).toBe(false);
    expect(visibleWorkers([running], new Set(["exec:one"]))).toEqual([running]);
  });
}

test.each([
  { description: "session active", task: { ...viewSource, activity: { kind: "session-active" } } },
  { description: "status unavailable", task: { ...viewSource, activity: { kind: "unavailable" } } },
  { description: "ended with result unavailable", task: { ...viewSource, taskType: "shell", activity: { kind: "ended" } } },
  { description: "legacy unknown without activity", task: { ...viewSource, activity: undefined, stateUncertain: true } },
] satisfies { description: string; task: BackgroundTaskItem }[])("an unresolved row ($description) without verified identity clears the view only", ({ task }) => {
  const view = new WorkerViewDismissals();
  const row: CompactWorker = { ...compactWorkers([task])[0]!, dismissalIds: [] };
  expect(row.state).toBe("unknown");
  expect(workerCanDismissRow(row)).toBe(true);
  expect(paintedDismiss(view, task, row, row, () => { throw new Error("must not save"); })).toBe(true);
  expect(view.filter([task], [row])).toEqual([]);
});

test.each([
  { description: "unresolved without proof", activity: { kind: "unavailable" } },
  { description: "save-eligible exact run", activity: { kind: "ended", executionId: "exec:one" } },
] as const)("a stale, missing or duplicated painted source neither saves nor clears ($description)", ({ activity }) => {
  const view = new WorkerViewDismissals();
  const painted: BackgroundTaskItem = { ...viewSource, activity: { kind: "unavailable" } };
  // The projection replaced the row key with a different run after paint.
  const replaced: BackgroundTaskItem = { ...viewSource, activity };
  const rows = compactWorkers([replaced]);
  const never = () => { throw new Error("a run the user never saw must not be saved"); };
  view.paint([painted]);
  expect(view.dismiss([replaced], rows[0]!, rows[0]!, never)).toBe(false);
  expect(view.dismiss([], rows[0]!, rows[0]!, never)).toBe(false);
  view.paint([replaced, replaced]);
  expect(view.dismiss([replaced, replaced], rows[0]!, rows[0]!, never)).toBe(false);
  view.paint([replaced]); view.reset();
  expect(view.dismiss([replaced], rows[0]!, rows[0]!, never)).toBe(false);
  expect(view.filter([replaced], rows)).toEqual(rows);
});

test("a view-only clear ends when its row disappears and does not hide a later row with the same key", () => {
  const view = new WorkerViewDismissals();
  const task: BackgroundTaskItem = { ...viewSource, activity: { kind: "ended" } };
  const rows = compactWorkers([task]);
  expect(paintedDismiss(view, task, rows[0]!, rows[0]!, () => { throw new Error("not save-eligible"); })).toBe(true);
  expect(view.filter([], [])).toEqual([]);
  // The same item object returning after disappearance is a new presentation.
  expect(view.filter([task], rows)).toEqual(rows);
});

// Review 4652039484: an active parent replaces the row's item for Checking,
// its restore and unrelated churn. None of those is a different execution.
const identified = { executionId: "exec:one", executionAliases: ["exec:one", "exec:alias"], generation: 2, launchRef: "launch" };
const identifiedRow: BackgroundTaskItem = { ...viewSource, outcomeWithheld: true, activity: { kind: "session-active", ...identified } };
/** A view whose painted row for `item` was dismissed into a view-only clear. */
const clearedView = (item: BackgroundTaskItem): WorkerViewDismissals => {
  const view = new WorkerViewDismissals();
  const row = compactWorkers([item])[0]!;
  expect(paintedDismiss(view, item, row, row, () => { throw new Error("not save-eligible"); })).toBe(true);
  return view;
};
test.each(["session-active", "unavailable"] as const)("a view-only clear on a %s row follows its execution through presentation-only replacements", kind => {
  let item: BackgroundTaskItem = { ...viewSource, outcomeWithheld: true, activity: { kind, ...identified } };
  const view = clearedView(item);
  const paint = (next: BackgroundTaskItem) => { item = next; return view.filter([item], compactWorkers([item])); };
  expect(paint({ ...item, activity: { ...item.activity!, kind: "checking" } })).toEqual([]);
  expect(paint({ ...item, activity: { ...item.activity!, kind } })).toEqual([]);
  expect(paint({ ...item, usage: { totalTokens: 1_234, toolUses: 2, durationMs: 5_000 }, progress: "Still running" })).toEqual([]);
  // The client's own Checking deadline presents an expired window as Unavailable.
  const checking = { ...item, activity: { ...item.activity!, kind: "checking" as const } };
  item = checking;
  expect(view.filter([checking], [{ ...compactWorkers([checking])[0]!, activity: { ...checking.activity, kind: "unavailable" } }])).toEqual([]);
  expect(paint({ ...item, activity: { ...item.activity!, kind } })).toEqual([]);
});

test.each([
  ["a new execution id", (item: BackgroundTaskItem) => ({ ...item, activity: { ...item.activity!, executionId: "exec:two", executionAliases: ["exec:two"] } })],
  ["a disjoint alias set", (item: BackgroundTaskItem) => ({ ...item, activity: { ...item.activity!, executionId: "exec:other", executionAliases: ["exec:other", "exec:third"] } })],
  ["a changed launch reference", (item: BackgroundTaskItem) => ({ ...item, activity: { ...item.activity!, launchRef: "relaunch" } })],
  ["an unresolved kind change", (item: BackgroundTaskItem) => ({ ...item, activity: { ...item.activity!, kind: "unavailable" as const } })],
  ["lost execution proof", (item: BackgroundTaskItem) => ({ ...item, activity: { kind: item.activity!.kind } })],
  ["verified Working", (item: BackgroundTaskItem) => ({ ...item, activity: { ...item.activity!, kind: "working" as const } })],
  ["verified Needs your answer", (item: BackgroundTaskItem) => ({ ...item, activity: { ...item.activity!, kind: "needs-answer" as const, request: { id: "q", kind: "question" as const } } })],
  ["a known final result", (item: BackgroundTaskItem) => ({ ...item, status: "completed" as const })],
] as const)("an identified view-only clear ends on %s and does not return", (_name, change) => {
  const item = identifiedRow, view = clearedView(item);
  const next = change(item) as BackgroundTaskItem;
  expect(view.filter([next], compactWorkers([next]))).toHaveLength(1);
  // Returning to the original evidence afterwards is a new presentation.
  expect(view.filter([item], compactWorkers([item]))).toHaveLength(1);
});

test.each([
  ["the row disappears", (view: WorkerViewDismissals, item: BackgroundTaskItem) => { view.filter([], []); }],
  ["a duplicated source appears", (view: WorkerViewDismissals, item: BackgroundTaskItem) => { view.filter([item, { ...item }], compactWorkers([item])); }],
  ["the view resets (snapshot install, conversation switch or live teardown)", (view: WorkerViewDismissals) => { view.reset(); }],
] as const)("an identified view-only clear ends when %s", (_name, end) => {
  const item = identifiedRow, view = clearedView(item);
  end(view, item);
  expect(view.filter([item], compactWorkers([item]))).toHaveLength(1);
});

// Same execution, richer or reordered provider proof: the durable marks also
// match on any shared alias.
test.each([
  ["an added proven alias", { executionId: "exec:one", executionAliases: ["exec:alias", "exec:extra", "exec:one"] }],
  ["a new primary id sharing a stored alias", { executionId: "exec:alias", executionAliases: ["exec:alias", "exec:extra"] }],
  ["a narrower overlapping alias set", { executionId: "exec:one", executionAliases: ["exec:one"] }],
] as const)("an identified view-only clear survives %s on the same execution", (_name, proof) => {
  const item = identifiedRow, view = clearedView(item);
  const enriched: BackgroundTaskItem = { ...item, activity: { ...item.activity!, ...proof, executionAliases: [...proof.executionAliases] } };
  expect(view.filter([enriched], compactWorkers([enriched]))).toEqual([]);
  const checking: BackgroundTaskItem = { ...enriched, activity: { ...enriched.activity!, kind: "checking" } };
  expect(view.filter([checking], compactWorkers([checking]))).toEqual([]);
});

// Each restatement overlaps the one before, so the clear learns its ids:
// [A,B] -> [B,C] -> [C] stays one execution even though [C] misses [A,B].
const restated = (item: BackgroundTaskItem, ...ids: string[]): BackgroundTaskItem => ({ ...item, activity: { ...item.activity!, executionId: ids[0], executionAliases: ids } });
test("an identified view-only clear follows an alias chain through Checking", () => {
  const item = restated(identifiedRow, "exec:a", "exec:b"), view = clearedView(item);
  for (const next of [restated(item, "exec:b", "exec:c"), { ...restated(item, "exec:b", "exec:c"), activity: { ...restated(item, "exec:b", "exec:c").activity!, kind: "checking" as const } }, restated(item, "exec:c")])
    expect(view.filter([next], compactWorkers([next]))).toEqual([]);
  // A disjoint set after the chain is a different execution.
  const other = restated(item, "exec:d");
  expect(view.filter([other], compactWorkers([other]))).toHaveLength(1);
  expect(view.filter([restated(item, "exec:c")], compactWorkers([restated(item, "exec:c")]))).toHaveLength(1);
});

test("an identified view-only clear past the alias bound shows the row instead of learning more", () => {
  const ids = (from: number, count: number) => Array.from({ length: count }, (_, index) => `exec:${String(from + index).padStart(5, "0")}`);
  const item = restated(identifiedRow, ...ids(0, WORKER_DISMISSAL_ALIAS_LIMIT)), view = clearedView(item);
  expect(view.filter([item], compactWorkers([item]))).toEqual([]);
  const grown = restated(item, ...ids(WORKER_DISMISSAL_ALIAS_LIMIT - 1, 2));
  expect(view.filter([grown], compactWorkers([grown]))).toHaveLength(1);
});

// An OpenCode shell's native identity is its `outputFile`; it has no child
// conversation. A reused launcher call can restate the row as another shell.
const unprovenShell = (outputFile?: string): BackgroundTaskItem => {
  const { childConversationId: _child, activity: _activity, ...rest } = viewSource;
  return { ...rest, taskType: "shell", activity: { kind: "unavailable" }, ...(outputFile ? { outputFile } : {}) };
};
test("an unproven view-only clear ends when the row is restated as a different native shell", () => {
  const view = clearedView(unprovenShell("shell:A"));
  const checking: BackgroundTaskItem = { ...unprovenShell("shell:A"), activity: { kind: "checking" } };
  expect(view.filter([checking], compactWorkers([checking]))).toEqual([]);
  const other = unprovenShell("shell:B");
  expect(view.filter([other], compactWorkers([other]))).toHaveLength(1);
});

test.each([["outputFile", "late", "later"], ["resultId", "result:one", "result:two"], ["launchRef", "launch:one", "launch:two"]] as const)(
  "a native %s a restatement adds keeps the clear; changing it afterwards ends it", (key, first, second) => {
    const with_ = (value?: string): BackgroundTaskItem => key === "launchRef"
      ? { ...unprovenShell(), activity: { kind: "unavailable", ...(value ? { launchRef: value } : {}) } }
      : { ...unprovenShell(), ...(value ? { [key]: value } : {}) };
    const view = clearedView(with_());
    for (const value of [first, first]) expect(view.filter([with_(value)], compactWorkers([with_(value)]))).toEqual([]);
    expect(view.filter([with_(second)], compactWorkers([with_(second)]))).toHaveLength(1);
  });

// The launch time is the row's `createdAt`, except on a provisional result
// with no launch call, whose row timestamp is not a launch (as in compactWorkers).
test("an unproven view-only clear ends when a reused launcher restates the row with a later launch time", () => {
  const item = unproven({ kind: "unavailable" }), view = clearedView(item);
  const checking: BackgroundTaskItem = { ...item, activity: { kind: "checking" } };
  expect(view.filter([checking], compactWorkers([checking]))).toEqual([]);
  const relaunched = { ...item, createdAt: item.createdAt + 10 };
  expect(view.filter([relaunched], compactWorkers([relaunched]))).toHaveLength(1);
});

test("an unproven view-only clear keeps an unchanged launch time and learns one filled in for the first time", () => {
  const unchanged = unproven({ kind: "unavailable" }), view = clearedView(unchanged);
  const churn = { ...unchanged, progress: "Still running", activity: { kind: "unavailable" as const, observedAt: 99 } };
  expect(view.filter([churn], compactWorkers([churn]))).toEqual([]);
  // A provisional result row has no launch time until its launch call joins.
  const { toolUseId: _call, ...rest } = unproven({ kind: "unavailable" });
  const provisional: BackgroundTaskItem = { ...rest, resultId: "result:one", createdAt: 5 };
  const filled = clearedView(provisional);
  const launched: BackgroundTaskItem = { ...provisional, toolUseIds: ["call"], createdAt: 10 };
  expect(filled.filter([launched], compactWorkers([launched]))).toEqual([]);
  expect(filled.filter([launched], compactWorkers([launched]))).toEqual([]);
  const relaunched = { ...launched, createdAt: 20 };
  expect(filled.filter([relaunched], compactWorkers([relaunched]))).toHaveLength(1);
});

// Without a proven execution the clear follows the task's own identity, and
// the Checking window's clone and restore are presentation only.
const unproven = (activity?: BackgroundTaskItem["activity"]): BackgroundTaskItem => {
  const { activity: _activity, ...rest } = viewSource;
  return activity ? { ...rest, activity } : { ...rest, stateUncertain: true };
};
test.each([
  ["Unavailable", unproven({ kind: "unavailable", observedAt: 5 })],
  ["Session active", unproven({ kind: "session-active", generation: 1 })],
  ["legacy unknown without activity", unproven()],
] as const)("a view-only clear on an unproven %s row survives a Checking cycle and field churn", (_name, original) => {
  const view = clearedView(original);
  let item = original;
  const paint = (next: BackgroundTaskItem) => { item = next; return view.filter([item], compactWorkers([item])); };
  // As workerCheckingPresentation builds it: the pre-check activity with kind Checking.
  const checking = (): BackgroundTaskItem => ({ ...item, activity: { ...item.activity, kind: "checking" } });
  expect(paint(checking())).toEqual([]);
  expect(view.filter([item], [{ ...compactWorkers([item])[0]!, activity: { ...item.activity!, kind: "unavailable" } }])).toEqual([]);
  expect(paint({ ...original })).toEqual([]);
  expect(paint({ ...item, usage: { totalTokens: 1_234, toolUses: 2, durationMs: 5_000 }, progress: "Still running", control: { available: false } })).toEqual([]);
  expect(paint(checking())).toEqual([]);
  expect(paint(original.activity ? { ...item, activity: { ...original.activity, generation: 3, observedAt: 9 } } : { ...original })).toEqual([]);
});

test.each([
  ["a newly proven execution", (item: BackgroundTaskItem) => ({ ...item, activity: { ...item.activity!, executionId: "exec:new", executionAliases: ["exec:new"] } })],
  ["a different child session", (item: BackgroundTaskItem) => ({ ...item, childConversationId: "other-child" })],
  ["a different launch call", (item: BackgroundTaskItem) => ({ ...item, toolUseId: "other-call" })],
  ["a different task id", (item: BackgroundTaskItem) => ({ ...item, taskId: "other" })],
  ["an unresolved kind change", (item: BackgroundTaskItem) => ({ ...item, activity: { ...item.activity!, kind: "session-active" as const } })],
  ["verified Working", (item: BackgroundTaskItem) => ({ ...item, activity: { ...item.activity!, kind: "working" as const } })],
  ["a known final result", (item: BackgroundTaskItem) => ({ ...item, status: "completed" as const })],
] as const)("an unproven view-only clear ends on %s, including after a Checking cycle", (_name, change) => {
  for (const cycle of [false, true]) {
    const item = unproven({ kind: "unavailable" }), view = clearedView(item);
    if (cycle) {
      const checking: BackgroundTaskItem = { ...item, activity: { kind: "checking" } };
      expect(view.filter([checking], compactWorkers([checking]))).toEqual([]);
    }
    const next = change(item) as BackgroundTaskItem;
    expect(view.filter([next], compactWorkers([next]))).toHaveLength(1);
    expect(view.filter([item], compactWorkers([item]))).toHaveLength(1);
  }
});

test("legacy bare marks cannot re-hide strong V2 after reconnect and reordered positive aliases", async () => {
  let consumer: LiveTopicConsumer = {};
  const bare = { executionId: "worker-dismissal:tool:call", dismissed: true, revision: 3 };
  const entries = [bare];
  const client = new WorkerDismissalClient({ changed: () => {}, channel: {
    subscribe: (_subscription, handlers) => { consumer = handlers; return { close: () => {}, resubscribe: () => {} }; },
  }, fetcher: async () => Response.json({ version: 1, conversationId: "opencode:parent", entries }) });
  const task: BackgroundTaskItem = { type: "background_task", id: "task:run", taskId: "run", toolUseId: "call", status: "running", createdAt: 10, description: "Review",
    activity: { kind: "unavailable", executionId: "v1:A", executionAliases: ["v1:A", "v1:B"] } };
  try {
    client.select("opencode:parent"); await flush();
    expect(client.dismissed.has(bare.executionId)).toBe(true);
    expect(visibleWorkers(compactWorkers([task]), client.dismissed)).toHaveLength(1);
    consumer.dropped!(1); consumer.ready!(2); await flush();
    const reordered = { ...task, activity: { ...task.activity!, executionId: "v1:B", executionAliases: ["v1:B", "v1:A"] } };
    client.observe(compactWorkers([reordered]));
    expect(visibleWorkers(compactWorkers([reordered]), client.dismissed)).toHaveLength(1);
    entries.push({ executionId: "v1:A", dismissed: true, revision: 0 });
    client.refresh(); await flush();
    expect(visibleWorkers(compactWorkers([reordered]), client.dismissed)).toHaveLength(0);
    expect(entries[0]).toEqual(bare);
  } finally { client.dispose(); }
});

test("reversed proven aliases and alias expansion retain dismissal without matching reused child or UI aliases", () => {
  const marks = new Set(["exec:one"]);
  const original = worker("unavailable");
  const recovered = { ...worker("unavailable", "exec:two"), activity: { ...original.activity!, executionId: "exec:two", executionAliases: ["exec:two", "exec:one"] } };
  expect(visibleWorkers([recovered], marks)).toHaveLength(0);
  expect(visibleWorkers([{ ...recovered, activity: { ...recovered.activity, executionAliases: ["exec:one", "exec:two", "exec:three"] } }], marks)).toHaveLength(0);
  expect(visibleWorkers([{ ...worker("unavailable", "exec:new"), conversationId: "same-child", references: ["exec:one"] }], marks)).toHaveLength(1);
  expect(visibleWorkers([{ ...recovered, state: "working", activity: { ...recovered.activity, kind: "needs-answer" } }], marks)).toHaveLength(1);
});

test("selection fences late foreign responses; invalidations coalesce", async () => {
  const replies: Array<(response: Response) => void> = [];
  const client = new WorkerDismissalClient({ fetcher: () => new Promise(resolve => replies.push(resolve)), changed: () => {} });
  client.select("opencode:parent");
  client.refresh(); client.refresh();
  expect(replies).toHaveLength(1);
  client.select("opencode:other");
  expect(replies).toHaveLength(2);
  replies[0]!(Response.json(body())); await flush();
  expect(client.dismissed.size).toBe(0);
  replies[1]!(Response.json(body("opencode:other"))); await flush();
  expect(client.dismissed.has("exec:one")).toBe(true);
  client.dispose();
  expect(client.dismissed.size).toBe(0);
});

test("save is durable-only; conflicts refresh without resending a mutation", async () => {
  const calls: RequestInit[] = []; let fail = 503;
  const client = new WorkerDismissalClient({ changed: () => {}, fetcher: async (_url, init) => {
    calls.push(init!); return init?.method === "POST" ? new Response(null, { status: fail }) : Response.json(body(undefined, false, 3));
  } });
  client.select("opencode:parent"); await flush();
  await client.dismiss("exec:one");
  expect(client.dismissed.size).toBe(0); expect(client.error).toContain("save");
  fail = 409; await client.dismiss("exec:one"); await flush();
  expect(calls.filter(call => call.method === "POST")).toHaveLength(2);
  expect(calls.filter(call => call.method !== "POST")).toHaveLength(2);
  expect(JSON.parse(calls[1]!.body as string)).toEqual({ version: 1, conversationId: "opencode:parent", executionId: "exec:one", expectedRevision: 3, operation: "dismiss" });
  client.dispose();
});

for (const status of [409, 503]) test(`failed explicit dismissal (${status}) survives healthy personal reads and unrelated saves`, async () => {
  let consumer: LiveTopicConsumer = {};
  let fail = true;
  const posts: string[] = [];
  let reads = 0;
  const client = new WorkerDismissalClient({ changed: () => {}, channel: {
    subscribe: (_subscription, handlers) => { consumer = handlers; return { close: () => {}, resubscribe: () => {} }; },
  }, fetcher: async (_url, init) => {
    if (init?.method === "POST") {
      const mutation = JSON.parse(init.body as string); posts.push(mutation.executionId);
      if (fail && mutation.executionId === "exec:one") return new Response(null, { status });
      return Response.json(body(undefined, mutation.executionId === "exec:one", 3));
    }
    reads++; return Response.json(body(undefined, false, 3));
  } });
  try {
    client.select("opencode:parent"); await flush();
    expect(await client.dismiss("exec:one")).toBe(false); await flush();
    expect(reads).toBe(status === 409 ? 2 : 1);
    expect(client.error).toContain(status === 409 ? "retry" : "Could not save");
    expect(client.error).not.toContain("Refreshing");
    const failure = client.error;
    consumer.data!({ category: "worker-dismissals" }, "", 1); await flush();
    expect(client.error).toBe(failure);
    expect(await client.dismiss("exec:unrelated")).toBe(true);
    expect(client.error).toBe(failure);
    // Automatic retirement is coordinator health, not a retry of this action.
    client.refresh(); await flush();
    expect(client.error).toBe(failure);
    expect(posts).toEqual(["exec:one", "exec:unrelated"]);
    fail = false;
    expect(await client.dismiss("exec:alias", ["exec:one"])).toBe(true);
    expect(client.error).toBe("");
    expect(posts).toEqual(["exec:one", "exec:unrelated", "exec:alias"]);
  } finally { client.dispose(); }
});

test("automatic retirement and source-specific retries preserve other failed explicit actions until selection reset", async () => {
  const entries = new Map(["exec:one", "exec:two", "exec:retired"].map(executionId => [executionId, { executionId, revision: 1, dismissed: executionId === "exec:retired" }]));
  let fail = true;
  const operations: string[] = [];
  const client = new WorkerDismissalClient({ changed: () => {}, fetcher: async (_url, init) => {
    if (init?.method === "POST") {
      const mutation = JSON.parse(init.body as string); operations.push(mutation.operation);
      if (fail && mutation.operation === "dismiss") return new Response(null, { status: 503 });
      const entry = entries.get(mutation.executionId)!; entry.dismissed = mutation.operation === "dismiss"; entry.revision++;
    }
    return Response.json({ version: 1, conversationId: "opencode:parent", entries: [...entries.values()] });
  } });
  try {
    client.select("opencode:parent"); await flush();
    expect(await client.dismiss("exec:one")).toBe(false);
    expect(await client.dismiss("exec:two")).toBe(false);
    client.observe([worker("working", "exec:retired")]); await flush();
    expect(operations).toEqual(["dismiss", "dismiss", "retire"]);
    expect(client.error).toContain("Could not save");
    fail = false;
    expect(await client.dismiss("exec:one")).toBe(true);
    expect(client.error).toContain("Could not save");
    expect(await client.dismiss("exec:two")).toBe(true);
    expect(client.error).toBe("");
    fail = true; await client.dismiss("exec:one");
    client.select(null); expect(client.error).toBe("");
    client.select("opencode:parent"); await flush(); expect(client.error).toBe("");
    await client.dismiss("exec:one");
    client.select("opencode:other"); expect(client.error).toBe("");
  } finally { client.dispose(); }
});

for (const status of [409, 503]) test(`older successful dismissal cannot erase newer ${status} feedback, but a fresh proven-alias retry can`, async () => {
  const replies: Array<(response: Response) => void> = [];
  const client = new WorkerDismissalClient({ changed: () => {}, fetcher: async (_url, init) => init?.method === "POST"
    ? new Promise<Response>(resolve => replies.push(resolve)) : Response.json(body(undefined, false, 3)) });
  try {
    client.select("opencode:parent"); await flush();
    const older = client.dismiss("exec:one");
    const newer = client.dismiss("exec:one");
    replies[1]!(new Response(null, { status })); expect(await newer).toBe(false); await flush();
    const failure = client.error; expect(failure).toContain(status === 409 ? "Worker status changed" : "Could not save");
    replies[0]!(Response.json(body(undefined, true, 3))); expect(await older).toBe(true);
    expect(client.error).toBe(failure);
    // Reused row/child/UI references do not prove an execution alias.
    const reused = { ...worker("unavailable", "exec:other"), conversationId: "same-child", references: ["exec:one"] };
    client.observe([reused]);
    const unrelated = client.dismiss(workerExecutionIds(reused)[0], workerExecutionIds(reused));
    replies[2]!(Response.json(body(undefined, true, 3))); expect(await unrelated).toBe(true);
    expect(client.error).toBe(failure);
    const proven = { ...reused, activity: { ...reused.activity!, executionId: "exec:new-primary", executionAliases: ["exec:new-primary", "exec:one"] } };
    client.observe([proven]);
    const ids = workerExecutionIds(proven), retry = client.dismiss(ids[0], ids);
    replies[3]!(Response.json({ version: 1, conversationId: "opencode:parent", entries: ids.map(executionId => ({ executionId, revision: 4, dismissed: true })) }));
    expect(await retry).toBe(true); expect(client.error).toBe("");
  } finally { client.dispose(); }
});

test("a superseded in-flight failure cannot replace a newer successful proven-alias action", async () => {
  const replies: Array<(response: Response) => void> = [];
  const client = new WorkerDismissalClient({ changed: () => {}, fetcher: async (_url, init) => init?.method === "POST"
    ? new Promise<Response>(resolve => replies.push(resolve)) : Response.json(body(undefined, false, 3)) });
  try {
    client.select("opencode:parent"); await flush();
    const older = client.dismiss("exec:one");
    const newer = client.dismiss("exec:new-primary", ["exec:one"]);
    replies[1]!(Response.json(body(undefined, true, 3))); expect(await newer).toBe(true);
    replies[0]!(new Response(null, { status: 503 })); expect(await older).toBe(false);
    expect(client.error).toBe("");
  } finally { client.dispose(); }
});

test("read failure restores rows, success commits, and recovery retires once without blocking activity", async () => {
  let response = body(); let failRead = false; let failSave = false; let posts = 0;
  const client = new WorkerDismissalClient({ changed: () => {}, fetcher: async (_url, init) => {
    if (init?.method === "POST") { posts++; return failSave ? new Response(null, { status: 503 }) : Response.json(response); }
    return failRead ? new Response(null, { status: 503 }) : Response.json(response);
  } });
  client.select("opencode:parent"); await flush(); expect(client.dismissed.size).toBe(1);
  failRead = true; client.refresh(); await flush();
  expect(client.dismissed.size).toBe(0); expect(client.error).toContain("read");
  failRead = false; response = body(undefined, false); client.refresh(); await flush();
  response = body(); await client.dismiss("exec:one"); expect(client.dismissed.size).toBe(1);
  failSave = true; client.observe([worker("working")]); await flush();
  expect(client.dismissed.size).toBe(0); expect(client.error).toContain("save");
  client.observe([worker("unavailable")]); client.observe([worker("working")]); await flush();
  expect(posts).toBe(2); expect(client.dismissed.size).toBe(0);
  client.dispose();
});

test("reconnect invalidates in-flight reads and sign-out detaches the only personal subscription", async () => {
  let consumer: LiveTopicConsumer = {}; let closed = 0;
  const replies: Array<(response: Response) => void> = [];
  const client = new WorkerDismissalClient({ changed: () => {}, fetcher: () => new Promise(resolve => replies.push(resolve)), channel: {
    subscribe: (subscription, handlers) => {
      expect(subscription).toEqual({ topic: "personal" }); consumer = handlers;
      return { close: () => { closed++; }, resubscribe: () => {} };
    },
  } });
  client.select("opencode:parent");
  consumer.ready!(1); expect(replies).toHaveLength(2);
  consumer.dropped!(1); consumer.ready!(2); expect(replies).toHaveLength(3);
  replies[0]!(Response.json(body())); replies[1]!(Response.json(body())); await flush();
  expect(client.dismissed.size).toBe(0);
  replies[2]!(Response.json(body(undefined, false))); await flush();
  expect(client.dismissed.size).toBe(0);
  consumer.unavailable!(2);
  expect(client.error).toContain("storage is unavailable"); expect(client.dismissed.size).toBe(0);
  consumer.ready!(2); replies[3]!(Response.json(body(undefined, false))); await flush();
  expect(client.error).toBe("");
  client.dispose(); expect(closed).toBe(1);
});

test("two clients converge through account-private invalidations, with no second account mutation", async () => {
  const marks = new Map<string, boolean>(); const listeners = new Map<string, Set<LiveTopicConsumer>>();
  const make = (account: string) => new WorkerDismissalClient({ changed: () => {}, channel: {
    subscribe: (_subscription, consumer) => {
      const set = listeners.get(account) ?? new Set(); set.add(consumer); listeners.set(account, set);
      return { close: () => { set.delete(consumer); }, resubscribe: () => {} };
    },
  }, fetcher: async (_url, init) => {
    if (init?.method === "POST") {
      marks.set(account, JSON.parse(init.body as string).operation === "dismiss");
      for (const consumer of listeners.get(account) ?? []) consumer.data?.({ category: "worker-dismissals" }, "", 1);
    }
    return Response.json(body(undefined, marks.get(account) ?? false));
  } });
  const a = make("a"), secondA = make("a"), b = make("b");
  for (const client of [a, secondA, b]) client.select("opencode:parent");
  await flush(); await a.dismiss("exec:one"); await flush();
  expect(a.dismissed.size).toBe(1); expect(secondA.dismissed.size).toBe(1); expect(b.dismissed.size).toBe(0);
  secondA.observe([worker("needs-answer")]); await flush();
  expect(a.dismissed.size).toBe(0); expect(secondA.dismissed.size).toBe(0); expect(b.dismissed.size).toBe(0);
  for (const client of [a, secondA, b]) client.dispose();
});

test("all positively proven aliases retire serially, and expanded aliases cannot resurrect an old mark", async () => {
  const entries = ["exec:one", "exec:two"].map(executionId => ({ executionId, revision: 1, dismissed: true }));
  const writes: string[] = [];
  const client = new WorkerDismissalClient({ changed: () => {}, fetcher: async (_url, init) => {
    if (init?.method === "POST") {
      const mutation = JSON.parse(init.body as string); writes.push(mutation.executionId);
      entries.find(entry => entry.executionId === mutation.executionId)!.dismissed = false;
    }
    return Response.json({ version: 1, conversationId: "opencode:parent", entries });
  } });
  client.select("opencode:parent"); await flush();
  client.observe([{ ...worker("working"), activity: { kind: "working", executionId: "exec:two", executionAliases: ["exec:two", "exec:one"] } }]);
  await flush(); await flush();
  expect(writes).toEqual(["exec:two", "exec:one"]); expect(client.dismissed.size).toBe(0);
  client.dispose();
});

test("a late dismissal cannot re-hide recovered work, and a failed fresh dismissal preserves its row", async () => {
  let reply: ((response: Response) => void) | undefined;
  const client = new WorkerDismissalClient({ changed: () => {}, fetcher: async (_url, init) => {
    if (init?.method === "POST") {
      if (JSON.parse(init.body as string).operation === "retire") return new Response(null, { status: 503 });
      return new Promise<Response>(resolve => { reply = resolve; });
    }
    return Response.json(body());
  } });
  client.select("opencode:parent"); await flush();
  client.observe([worker("working")]); await flush();
  client.observe([worker("unavailable")]);
  const failed = client.dismiss("exec:one");
  expect(client.dismissed.size).toBe(0); // No optimistic hiding of the old mark.
  reply!(new Response(null, { status: 503 })); await failed;
  expect(client.dismissed.size).toBe(0);
  const stale = client.dismiss("exec:one");
  client.observe([worker("working")]); client.observe([worker("unavailable")]);
  reply!(Response.json(body())); await stale;
  expect(client.dismissed.size).toBe(0);
  client.dispose();
});

test("a newer explicit dismissal on another device supersedes retired alias fences after activity ends", async () => {
  let state = body(undefined, true, 0);
  const client = new WorkerDismissalClient({ changed: () => {}, fetcher: async () => Response.json(state) });
  const activity = { ...worker("working"), activity: { kind: "working" as const, executionId: "exec:two", executionAliases: ["exec:two", "exec:one"] } };
  client.select("opencode:parent"); await flush();
  state = body(undefined, false, 1);
  client.observe([activity]); await flush(); client.refresh(); await flush();
  expect(client.dismissed.size).toBe(0);
  client.observe([{ ...activity, state: "unknown", activity: { ...activity.activity, kind: "unavailable" } }]);
  // A 409 refresh can publish the new unavailable evidence revision before
  // the other device's later explicit action saves at that same revision.
  state = body(undefined, false, 2); client.refresh(); await flush();
  state = body(undefined, true, 2); client.refresh(); await flush();
  expect(client.dismissed.has("exec:one")).toBe(true);
  client.dispose();
});

test("a personal read begun before recovery cannot supersede its visibility fence with a late higher revision", async () => {
  let reply: ((response: Response) => void) | undefined;
  const client = new WorkerDismissalClient({ changed: () => {}, fetcher: () => new Promise(resolve => { reply = resolve; }) });
  client.select("opencode:parent");
  client.observe([worker("working")]); client.observe([worker("unavailable")]);
  reply!(Response.json(body(undefined, true, 9))); await flush();
  expect(client.dismissed.size).toBe(0);
  expect(client.error).toContain("retirement");
  client.dispose();
});

test("another device's dismissal at the revision a lagging device read while it still showed activity hides the row", async () => {
  let state = body(undefined, false, 1);
  const client = new WorkerDismissalClient({ changed: () => {}, fetcher: async () => Response.json(state) });
  try {
    client.select("opencode:parent"); await flush();
    client.observe([worker("working")]); await flush();
    // The unavailable evidence advances the revision, and this page reads it
    // before its own projection has shown the worker stop.
    state = body(undefined, false, 2); client.refresh(); await flush();
    client.observe([worker("unavailable")]); await flush();
    // Another device then dismisses at that revision; dismissal keeps it.
    state = body(undefined, true, 2); client.refresh(); await flush();
    expect(client.dismissed.has("exec:one")).toBe(true);
    expect(visibleWorkers([worker("unavailable")], client.dismissed)).toHaveLength(0);
  } finally { client.dispose(); }
});
