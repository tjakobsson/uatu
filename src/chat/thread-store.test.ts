import {
  expect,
  test,
} from "bun:test";
import {
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InteractionConflictError } from "./adapter/errors";
import {
  type SwitchIntent,
  ThreadStore,
} from "./thread-store";
import { ConversationNotFoundError } from "./workspace";

const intent = (id = "a:1"): SwitchIntent => ({
  key: id, fingerprint: "request-key", dispatched: false, target: "b",
  next: { id, title: "title", createdAt: 1, segments: [{ nativeId: id, at: 1, end: "cursor" }, { nativeId: "b:2", at: 2 }] },
});
const receipt = { revision: 1, fingerprint: "request-key", messageId: "id", configuration: {} };

test("accepted native work outlives the action reservation until the writer exits", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "uatu-links-"));
  const store = new ThreadStore(root, root);
  const child = Bun.spawn([process.execPath, "-e", `
    import { ThreadStore } from ${JSON.stringify(path.join(import.meta.dir, "thread-store.ts"))};
    const writer = new ThreadStore(process.cwd(), process.cwd());
    const release = writer.reserve("a:1", 0, true);
    writer.execution("a:1", true);
    release();
    console.log("accepted");
    await Bun.stdin.text();
  `], { cwd: root, stdin: "pipe", stdout: "pipe" });
  try {
    const ready = await child.stdout.getReader().read();
    expect(new TextDecoder().decode(ready.value).trim()).toBe("accepted");
    store.execution("a:1", false);
    expect(() => store.begin("a:1", 0, intent())).toThrow(InteractionConflictError);
    child.stdin.end();
    expect(await child.exited).toBe(0);
    store.begin("a:1", 0, intent());
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("switch transactions recheck active and returning sessions and exempt only the dispatched turn", () => {
  const root = mkdtempSync(path.join(tmpdir(), "uatu-links-"));
  const store = new ThreadStore(root, root);
  const peer = new ThreadStore(root, root);
  try {
    const request = intent();
    const id = request.next.id;
    store.begin(id, 0, request);
    request.dispatched = true;
    store.prepare(request);
    peer.execution("b:2", true);
    expect(() => store.commit(request, receipt)).toThrow(InteractionConflictError);
    expect(() => peer.commit(request, receipt)).toThrow(InteractionConflictError);
    peer.execution("b:2", false);
    store.execution("b:2", true);
    store.commit(request, receipt);
    const back = { ...request, key: "return", target: "a", dispatched: false };
    back.next.segments.push({ nativeId: id, at: 3 });
    expect(() => peer.begin(id, 1, back)).toThrow(InteractionConflictError);
    expect(() => store.begin(id, 1, back)).toThrow(InteractionConflictError);
    store.execution("b:2", false);
    peer.execution(id, true);
    expect(() => store.begin(id, 1, back)).toThrow(InteractionConflictError);
    peer.execution(id, false);
    store.begin(id, 1, back);
    back.dispatched = true;
    for (const native of [id, "b:2"]) {
      peer.execution(native, true);
      expect(() => store.prepare(back)).toThrow(InteractionConflictError);
      peer.execution(native, false);
    }
    store.prepare(back);
    const accepted = { ...receipt, revision: 2 };
    peer.execution("b:2", true);
    expect(() => store.commit(back, accepted)).toThrow(InteractionConflictError);
    peer.execution("b:2", false);
    store.execution(id, true);
    store.commit(back, accepted);
    expect(() => peer.begin(id, 2, request)).toThrow(InteractionConflictError);
  } finally {
    store.close(); peer.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("retiring a store releases only its own execution reservations", () => {
  const root = mkdtempSync(path.join(tmpdir(), "uatu-links-"));
  const peer = new ThreadStore(root, root);
  try {
    const store = new ThreadStore(root, root);
    try {
      store.execution("a:1", true);
      peer.execution("a:1", true);
    } finally { store.close(); }
    expect(() => peer.begin("a:1", 0, intent())).toThrow(InteractionConflictError);
    peer.execution("a:1", false);
    peer.begin("a:1", 0, intent());
  } finally {
    peer.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("switches wait for every ordinary action, and pending intents fence writers across connections", () => {
  const root = mkdtempSync(path.join(tmpdir(), "uatu-links-"));
  const first = new ThreadStore(root, root);
  const second = new ThreadStore(root, root);
  const request = intent();
  const id = request.next.id;
  try {
    const release = first.reserve(id, undefined);
    const releaseOther = second.reserve(id, 0);
    expect(() => second.begin(id, 0, request)).toThrow(InteractionConflictError);
    release();
    release();
    expect(() => first.begin(id, 0, request)).toThrow(InteractionConflictError);
    releaseOther();
    first.begin(id, 0, request);
    expect(() => second.reserve(id, undefined)).toThrow(InteractionConflictError);
    const releaseDestination = second.reserve("b:2", undefined);
    expect(() => first.prepare(request)).toThrow(InteractionConflictError);
    releaseDestination();
    first.prepare(request);
    expect(() => second.reserve("b:2", undefined)).toThrow(ConversationNotFoundError);
    second.commit(request, receipt);
    expect(() => first.reserve(id, 0)).toThrow(InteractionConflictError);
    expect(() => first.reserve(id, undefined)).toThrow(InteractionConflictError);
    const releaseCurrent = first.reserve(id, 1);
    const releaseHistory = first.reserve(id, 1, true);
    expect(() => second.reserve(id, 1, true)).toThrow("history is changing");
    // Permission and Stop remain usable during a history-writing request.
    second.reserve(id, 1)();
    releaseHistory();
    second.reserve(id, 1, true)();
    expect(() => second.begin(id, 1, request)).toThrow(InteractionConflictError);
    releaseCurrent();
    second.begin(id, 1, request);
    first.refuse(id, request.key);
    second.reserve(id, 1)();
  } finally {
    first.close(); second.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("reopening recovers abandoned actions but preserves live reservations and pending switches", () => {
  const root = mkdtempSync(path.join(tmpdir(), "uatu-links-"));
  const first = new ThreadStore(root, root);
  try {
    const release = first.reserve("a:1", 0);
    const child = Bun.spawnSync([process.execPath, "-e", `
      import { ThreadStore } from ${JSON.stringify(path.join(import.meta.dir, "thread-store.ts"))};
      const store = new ThreadStore(process.cwd(), process.cwd());
      store.reserve("a:1", 0);
      store.begin("a:3", 0, ${JSON.stringify(intent("a:3"))});
    `], { cwd: root });
    expect(child.exitCode).toBe(0);
    const reopened = new ThreadStore(root, root);
    try {
      expect(() => reopened.begin("a:1", 0, intent())).toThrow(InteractionConflictError);
      release();
      reopened.begin("a:1", 0, intent());
      expect(() => reopened.reserve("a:3", 0)).toThrow(InteractionConflictError);
      reopened.refuse("a:3", "a:3");
      first.reserve("a:3", 0)();
    } finally { reopened.close(); }
  } finally {
    first.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("pending and accepted switches survive reopen; workspace membership and revision are exclusive", () => {
  const root = mkdtempSync(path.join(tmpdir(), "uatu-links-"));
  const first = new ThreadStore(root, root);
  const second = new ThreadStore(root, root);
  const other = new ThreadStore(process.cwd(), root);
  try {
    const request = intent();
    first.begin("a:1", 0, request);
    expect(() => second.begin("a:1", 0, intent())).toThrow();
    first.prepare(request);
    expect(second.intent("a:1")).toEqual(request);
    expect(second.thread("a:1")).toBeUndefined();
    expect(other.owner("b:2")).toBeUndefined();
    second.commit(request, receipt);
    expect(Object.keys(first.thread("a:1")!.segments[0]!).sort()).toEqual([
      "at",
      "end",
      "nativeId",
    ]);
    expect(first.receipt(request.key)).toEqual(receipt);
    expect(first.thread("a:1")).toEqual(request.next);
    expect(() => first.begin("a:1", 0, intent())).toThrow();
    const conflicting = intent("a:3");
    first.begin("a:3", 0, conflicting);
    expect(() => second.prepare(conflicting)).toThrow();
    expect(second.owner("b:2")).toBe("a:1");
    expect(second.thread("a:3")).toBeUndefined();
    first.refuse("a:3", conflicting.key);
    expect(second.intent("a:3")).toBeUndefined();
    const reopened = new ThreadStore(root, root);
    try { expect(reopened.inventory().threads).toEqual([request.next]); }
    finally { reopened.close(); }
  } finally {
    first.close(); second.close(); other.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failed receipt write rolls back membership publication and leaves the intent recoverable", () => {
  const store = new ThreadStore(".", ":memory:");
  try {
    const request = intent();
    store.begin("a:1", 0, request);
    store.commit(request, receipt);
    request.next.segments.push({ nativeId: "c:3", at: 3 });
    store.begin("a:1", 1, request);
    expect(() => store.commit(request, { ...receipt, revision: 2 })).toThrow();
    expect(store.thread("a:1")?.segments).toHaveLength(2);
    expect(store.owner("c:3")).toBeUndefined();
    expect(store.intent("a:1")).toEqual(request);
  } finally { store.close(); }
});
