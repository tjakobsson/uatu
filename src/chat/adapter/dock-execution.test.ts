// A peer cannot see this adapter's Dock. Its switch transaction must see
// the same blocker, even after the action that accepted the input returns.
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
import {
  FakeProvider,
  fixtureSession,
} from "../../../tests/chat/fake-provider";
import { ChatAdapter } from "../adapter";
import {
  type ChatProvider,
  OperationOutcomeUnknownError,
  type SteerConfirmation,
} from "../provider";
import { ThreadStore } from "../thread-store";
import { LruProjectionStore } from "./conversation-projection";

function fixture(execution?: (busy: boolean) => void) {
  const provider: FakeProvider & ChatProvider = new FakeProvider();
  provider.sessions = [fixtureSession("a")];
  const projectionStore = new LruProjectionStore(1);
  const changes: boolean[] = [];
  const adapter = new ChatAdapter({
    onExecutionChange: (id, busy) => {
      if (id !== "a") return;
      changes.push(busy);
      execution?.(busy);
    },
    projectionStore,
    provider,
    workspacePath: process.cwd(),
  });
  const steer = () => adapter.prompt("a", "steer", "follow-up", undefined, undefined, undefined, undefined, "steer");
  return { adapter, changes, projection: projectionStore.open("a"), projectionStore, provider, steer };
}

function switchFromPeer(root: string) {
  const peer = Bun.spawnSync([process.execPath, "-e", `
    import { ThreadStore } from ${JSON.stringify(path.join(import.meta.dir, "../thread-store.ts"))};
    import { InteractionConflictError } from ${JSON.stringify(path.join(import.meta.dir, "errors.ts"))};
    const store = new ThreadStore(process.cwd(), process.cwd());
    const id = "agent:a";
    try {
      store.begin(id, 0, {
        dispatched: false,
        fingerprint: "request",
        key: "switch",
        next: { id, title: "title", createdAt: 1, segments: [{ nativeId: id, at: 1 }] },
        target: "other",
      });
      console.log("admitted");
    } catch (error) {
      if (!(error instanceof InteractionConflictError)) throw error;
      console.log("blocked");
    } finally { store.close(); }
  `], { cwd: root });
  expect(peer.stderr.toString()).toBe("");
  expect(peer.exitCode).toBe(0);
  return peer.stdout.toString().trim();
}

test("Stop keeps a peer process blocked until the last dormant message is dismissed", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "dock-execution-"));
  const store = new ThreadStore(root, root);
  const { adapter, changes, projection, projectionStore } = fixture(busy => store.execution("agent:a", busy));
  try {
    projection.statusUpdate("running");
    const first = await adapter.prompt("a", "first", "one");
    const last = await adapter.prompt("a", "last", "two");
    await adapter.abort("a", "stop");
    expect(projection.status).toBe("interrupted");
    projectionStore.open("b");
    await adapter.removeQueued("a", first.messageId, "remove-first");
    expect(switchFromPeer(root)).toBe("blocked");
    await adapter.removeQueued("a", last.messageId, "remove-last");
    expect(switchFromPeer(root)).toBe("admitted");
    expect(changes).toEqual([true, false]);
  } finally {
    await adapter.dispose();
    store.close();
    rmSync(root, { force: true, recursive: true });
  }
});

test("an unknown turn never drops its reservation at failure or derived idle", async () => {
  const { adapter, changes, projection, provider } = fixture();
  try {
    provider.prompt = async () => { throw new OperationOutcomeUnknownError(); };
    await expect(adapter.prompt("a", "send", "one")).rejects.toThrow(OperationOutcomeUnknownError);
    projection.statusUpdate("idle", undefined, false);
    expect(changes).toEqual([true]);
    projection.statusUpdate("idle");
    expect(changes).toEqual([true, false]);
  } finally { await adapter.dispose(); }
});

test("discarding an uncertain inbox admission releases its reservation after Stop", async () => {
  const { adapter, changes, projection, provider, steer } = fixture();
  try {
    provider.agent.capabilities.push("steering");
    projection.statusUpdate("running");
    provider.prompt = async () => { throw new OperationOutcomeUnknownError(); };
    await expect(steer()).rejects.toThrow(OperationOutcomeUnknownError);
    await adapter.abort("a", "stop");
    const row = (await adapter.history("a")).queued![0]!;
    expect(changes).toEqual([true]);
    await adapter.discardUnconfirmedSteer("a", row.id, "discard", row.admissionUncertaintyId!);
    expect(changes).toEqual([true, false]);
  } finally { await adapter.dispose(); }
});

test("dismissing a queue after eviction does not release native background work", async () => {
  const { adapter, changes, projection, projectionStore } = fixture();
  try {
    projection.statusUpdate("running");
    const queued = await adapter.prompt("a", "first", "one");
    projection.statusUpdate("background");
    projectionStore.open("b");
    await adapter.removeQueued("a", queued.messageId, "remove");
    expect(changes).toEqual([true]);
    projectionStore.open("a").statusUpdate("completed");
    expect(changes).toEqual([true, false]);
  } finally { await adapter.dispose(); }
});

test("an immediate steer stays reserved through unknown confirmation until disposal", async () => {
  const { adapter, changes, projection, provider, steer } = fixture();
  try {
    provider.agent.capabilities.push("immediate-steering");
    projection.statusUpdate("running");
    const confirmation = Promise.withResolvers<SteerConfirmation>();
    provider.prompt = async () => ({ messageId: "steer", confirmation: confirmation.promise });
    await steer();
    projection.statusUpdate("completed");
    confirmation.resolve({ outcome: "unknown" });
    await confirmation.promise;
    expect(changes).toEqual([true]);
  } finally { await adapter.dispose(); }
  expect(changes).toEqual([true, false]);
});
