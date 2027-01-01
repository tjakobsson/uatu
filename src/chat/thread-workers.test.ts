import {
  expect,
  test,
} from "bun:test";
import { threadItem } from "./thread-history";
import { threadWorkerEvidence } from "./thread-workers";
import type { Thread } from "./thread-store";
import type {
  BackgroundTaskItem,
  ToolItem,
} from "./types";
import {
  compactWorkerEvidence,
  WORKER_EVIDENCE_LIMIT,
  type WorkerEvidenceSnapshot,
} from "./worker-dismissal-evidence";
import { workerDismissalIdentities } from "./worker-dismissal-identity";
import { parseConversationItem } from "./validation";

const thread: Thread = {
  id: "a:same", title: "Test", createdAt: 1,
  segments: [
    "a:same",
    "b:same",
    "a:same",
    "b:same",
  ].map((nativeId, at) => ({ nativeId, at })),
};
const task: BackgroundTaskItem = {
  createdAt: 1,
  description: "Test",
  id: "task:run",
  resultId: "done",
  status: "completed",
  taskId: "run",
  toolUseId: "call",
  toolUseIds: [
    "call",
    "other",
  ],
  type: "background_task",
};
const tool: ToolItem = { type: "tool", id: "tool:call", status: "completed", name: "task", input: '{"description":"Test"}', createdAt: 1 };
function snapshot(conversationId: string, entries = compactWorkerEvidence([task])): WorkerEvidenceSnapshot {
  return { version: 1, complete: true, conversationId, entries };
}

test("nested subagent lines still form a valid tree after qualifying the launcher", () => {
  const mapped = threadItem(thread, 3, { ...tool, descendants: [
    { id: "tool:nested", parentId: tool.id, description: "Nested", conversationId: "child" },
    { id: "tool:leaf", parentId: "tool:nested", description: "Leaf", conversationId: "leaf" },
  ] });
  expect(parseConversationItem(mapped)).toMatchObject({
    id: "tool:visit:3:call", workerSegment: 1, descendants: [
      { id: "tool:visit:3:nested", parentId: "tool:visit:3:call" },
      { id: "tool:visit:3:leaf", parentId: "tool:visit:3:nested" },
    ],
  });
});

test("one read per native session; returns keep original dismissals without inventing visit aliases", async () => {
  const reads: string[] = [];
  const result = await threadWorkerEvidence(thread, async id => { reads.push(id); return snapshot(id); });
  expect(reads).toEqual(["a:same", "b:same"]);
  const initial = workerDismissalIdentities(task);
  const second = workerDismissalIdentities(threadItem(thread, 1, task));
  expect(second).toHaveLength(4);
  expect(second.some(id => initial.includes(id))).toBe(false);
  expect(result.conversationId).toBe(thread.id);
  expect(result.entries.map(row => row.executionId)).toEqual([...initial, ...second]);
  expect(workerDismissalIdentities(threadItem(thread, 1, tool))).toEqual([second[0]!]);
  expect(workerDismissalIdentities(threadItem(thread, 2, task))).toEqual(initial);
  expect(workerDismissalIdentities(threadItem(thread, 3, tool))).toEqual([second[0]!]);
  expect(workerDismissalIdentities({ ...tool, id: "tool:visit:1:call" })).not.toEqual([second[0]!]);
});

test("qualification cannot turn a child session into an occurrence", () => {
  const child = { ...task, toolUseId: undefined, toolUseIds: undefined, resultId: undefined, childConversationId: "b:run" };
  expect(workerDismissalIdentities(threadItem(thread, 1, child))).toEqual([]);
});

test("a replacement session on the same CLI cannot inherit the original session's mark", async () => {
  const replacement = { ...thread, segments: [...thread.segments, { nativeId: "a:new", at: 4 }] };
  const result = await threadWorkerEvidence(replacement, async id => snapshot(id, compactWorkerEvidence([tool])));
  const replacementIds = workerDismissalIdentities(threadItem(replacement, 4, tool));
  expect(result.entries.map(row => row.executionId)).toEqual([
    ...workerDismissalIdentities(tool), ...workerDismissalIdentities(threadItem(thread, 1, tool)), ...replacementIds,
  ]);
  expect(result.entries).toHaveLength(3);
});

test("strong aliases remain native and duplicate ownership fails even for identical observations", async () => {
  const strong = { ...task, activity: {
    executionAliases: [
      "one",
      "two",
    ],
    executionId: "one",
    kind: "ended" as const,
  } };
  const entries = compactWorkerEvidence([strong]);
  const result = await threadWorkerEvidence(thread, async id => snapshot(id, id === thread.id ? [] : entries));
  expect(result.entries).toEqual(entries);
  expect(workerDismissalIdentities(threadItem(thread, 1, strong))).toEqual(["one", "two"]);
  await expect(threadWorkerEvidence(thread, async id => snapshot(id, entries))).rejects.toMatchObject({ code: "unavailable" });
});

test("no partial snapshot for mismatched, unavailable, incomplete or over-capacity members", async () => {
  await expect(threadWorkerEvidence(thread, async () => snapshot(thread.id))).rejects.toMatchObject({ code: "unavailable" });
  await expect(threadWorkerEvidence(thread, async id => {
    if (id !== thread.id) throw new Error("offline");
    return snapshot(id);
  })).rejects.toThrow("offline");
  await expect(threadWorkerEvidence(thread, async id => ({ ...snapshot(id), complete: false } as unknown as WorkerEvidenceSnapshot)))
    .rejects.toMatchObject({ code: "unavailable" });
  await expect(threadWorkerEvidence(thread, async id => id === thread.id ? snapshot(id) : snapshot(id, Array(WORKER_EVIDENCE_LIMIT))))
    .rejects.toMatchObject({ code: "capacity" });
});
