import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { encodeReplayCursor } from "../chat/replay";
import { MetricsRegistry } from "../debug/metrics";
import { allStreamCounterNames } from "../debug/stream-metrics";
import {
  LIVE_STREAM_PATH,
  LIVE_MAX_CURSOR_BYTES,
  liveSubscriptionsPath,
  parseLiveEnvelope,
  parseLiveHello,
  type LiveEnvelope,
  type LiveSubscription,
} from "../shared/live-protocol";
import { testRunningSession } from "../../tests/contracts/session-link";
import type { RunningSession, SessionBackend } from "./backend";
import { hashPassword, HubSessionStore, hubCookieName } from "./auth";
import type { HubConfig } from "./config";
import { EMPTY_CREDENTIAL_CONTEXT_RESOLVER } from "./credential-context";
import { LiveBroker, setLiveUpstreamDiagnostics, type LiveUpstreamDiagnostic, type LiveUpstreamSource } from "./live-broker";
import { LiveEndpoint } from "./live-endpoint";
import { SseFrameParser } from "./live-sse";
import { PersonalWorkspaceStateStore } from "./personal-state";
import { WorkspaceRegistry } from "./registry";
import { startHubServer } from "./server";
import { SessionManager } from "./sessions";

// ---------------------------------------------------------------------------
// Shared: a live-stream reader over any Response body.

type LiveReading = {
  hello: string | null;
  envelopes: LiveEnvelope[];
  comments: number;
  openedAtMs: number;
  firstBytesAtMs: number | null;
  ended: boolean;
  status: number;
  headers: Headers;
  waitFor(predicate: (reading: LiveReading) => boolean, what: string, timeoutMs?: number): Promise<void>;
  cancel(): Promise<void>;
  abort(): void;
};

async function readLive(open: (signal: AbortSignal) => Promise<Response>): Promise<LiveReading> {
  const controller = new AbortController();
  const openedAtMs = Date.now();
  const response = await open(controller.signal);
  const reading: LiveReading = {
    hello: null,
    envelopes: [],
    comments: 0,
    openedAtMs,
    firstBytesAtMs: null,
    ended: false,
    status: response.status,
    headers: response.headers,
    async waitFor(predicate, what, timeoutMs = 5_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate(reading)) return;
        await Bun.sleep(5);
      }
      throw new Error(`timed out waiting for ${what}`);
    },
    async cancel() {
      await reader?.cancel().catch(() => undefined);
    },
    abort() {
      controller.abort();
    },
  };
  if (response.status !== 200 || !response.body) {
    reading.ended = true;
    return reading;
  }
  const reader = response.body.getReader();
  const parser = new SseFrameParser();
  void (async () => {
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        reading.firstBytesAtMs ??= Date.now();
        for (const frame of parser.push(next.value)) {
          if ("comment" in frame) {
            reading.comments += 1;
            continue;
          }
          if (frame.event === "hello") reading.hello = parseLiveHello(frame.data)?.streamId ?? null;
          if (frame.event === "live") {
            const envelope = parseLiveEnvelope(frame.data);
            if (envelope) reading.envelopes.push(envelope);
          }
        }
      }
    } catch {
      // Aborted by the test.
    }
    reading.ended = true;
  })();
  return reading;
}

const cursorOf = (generation: string, sequence: number) => encodeReplayCursor({ generation, sequence });
const dataOf = (envelope: LiveEnvelope) => (envelope.event as { data: unknown }).data;

test("personal invalidations are endpoint-private, no-cursor, coalesced and detached", async () => {
  const broker = { subscribe() { throw new Error("personal must bypass broker"); } } as unknown as LiveBroker;
  const endpoint = new LiveEndpoint({ broker, resolveWorkspace: id => id });
  const a = await readLive(async signal => endpoint.openStream(new Request('http://test/api/hub/live?ws=ws&subs=[{"topic":"personal","cursor":"old"}]', { signal }), { user: "alice", sessionId: "a" }));
  const b = await readLive(async signal => endpoint.openStream(new Request('http://test/api/hub/live?ws=ws&subs=[{"topic":"personal"}]', { signal }), { user: "bob", sessionId: "b" }));
  try {
    await a.waitFor(r => r.envelopes.length === 1, "attach invalidation");
    await b.waitFor(r => r.envelopes.length === 1, "second attach invalidation");
    expect(a.envelopes[0]).toEqual({ ws: "ws", topic: "personal", cursor: "", event: { kind: "data", data: { category: "worker-dismissals" } } });
    endpoint.invalidatePersonal("alice", "other");
    endpoint.invalidatePersonal("alice", "ws");
    await a.waitFor(r => r.envelopes.length === 2, "private invalidation");
    expect(b.envelopes).toHaveLength(1);
    endpoint.invalidatePersonal("alice", "ws", "unavailable");
    await a.waitFor(r => r.envelopes.length === 3, "private storage warning");
    expect(a.envelopes.at(-1)?.event).toEqual({ kind: "unavailable" });
    endpoint.invalidatePersonal("alice", "ws", "ready");
    await a.waitFor(r => r.envelopes.length === 5, "private storage recovery and authoritative refresh");
    expect(a.envelopes.slice(-2).map(envelope => envelope.event.kind)).toEqual(["ready", "data"]);
    expect(b.envelopes).toHaveLength(1);
    expect((await endpoint.changeSubscriptions(new Request("http://test", { method: "POST", body: JSON.stringify({ remove: [{ topic: "personal" }] }) }), a.hello!, { user: "alice", sessionId: "a" })).status).toBe(200);
    endpoint.invalidatePersonal("alice", "ws");
    endpoint.endStreamsForSession("a");
    expect(endpoint.streamCount()).toBe(1);
  } finally { endpoint.endAll(); await a.cancel(); await b.cancel(); }
});

test("render requests reach only the stream user's pages", async () => {
  const child = fakeSource();
  setLiveUpstreamDiagnostics(() => undefined);
  const broker = new LiveBroker(child.source, { lingerMs: 30 });
  const endpoint = new LiveEndpoint({ broker, resolveWorkspace: id => id });
  const open = (user: string) => readLive(async signal => endpoint.openStream(new Request('http://test/api/hub/live?ws=ws&subs=[{"topic":"render"}]', { signal }), { user, sessionId: user }));
  const alice = await open("alice"), bob = await open("bob");
  try {
    await alice.waitFor(() => child.byPath("/api/render/events").length === 1, "render upstream");
    const upstream = child.byPath("/api/render/events")[0]!;
    upstream.push(": open\n\n");
    await alice.waitFor(r => r.envelopes.some(e => e.event.kind === "ready"), "ready");
    await bob.waitFor(r => r.envelopes.some(e => e.event.kind === "ready"), "ready");
    upstream.push(`event: render\ndata: ${JSON.stringify({ type: "render.request", requestId: "r1", conversationId: "opencode:a", user: "alice", op: "open", args: {} })}\n\n`);
    await alice.waitFor(r => r.envelopes.some(e => e.event.kind === "data"), "alice's request");
    expect(dataOf(alice.envelopes.find(e => e.event.kind === "data")!)).toEqual({ type: "render.request", requestId: "r1", conversationId: "opencode:a", op: "open", args: {} });
    // Bob's own later request is the first data his page sees.
    upstream.push(`event: render\ndata: ${JSON.stringify({ type: "render.request", requestId: "r2", conversationId: "opencode:a", user: "bob", op: "open", args: {} })}\n\n`);
    await bob.waitFor(r => r.envelopes.some(e => e.event.kind === "data"), "bob's request");
    expect(bob.envelopes.filter(e => e.event.kind === "data").map(e => (dataOf(e) as { requestId: string }).requestId)).toEqual(["r2"]);
    expect(alice.envelopes.filter(e => e.event.kind === "data")).toHaveLength(1);
  } finally { endpoint.endAll(); await alice.cancel(); await bob.cancel(); broker.dispose(); setLiveUpstreamDiagnostics(null); }
});

// ---------------------------------------------------------------------------
// In-process: the endpoint over a broker with a controllable source.

type FakeUpstream = { path: string; push(frame: string): void; end(): void; cancelled: boolean };

function fakeSource() {
  const opened: FakeUpstream[] = [];
  const encoder = new TextEncoder();
  const source: LiveUpstreamSource = {
    isRunning: () => true,
    workspaceIds: () => ["ws"],
    async open({ path, signal }) {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const upstream: FakeUpstream = {
        path,
        push: frame => {
          try {
            controller.enqueue(encoder.encode(frame));
          } catch {
            // Ended.
          }
        },
        end: () => {
          try {
            controller.close();
          } catch {
            // Ended.
          }
        },
        cancelled: false,
      };
      const body = new ReadableStream<Uint8Array>({
        start: c => {
          controller = c;
        },
        cancel: () => {
          upstream.cancelled = true;
        },
      });
      signal.addEventListener("abort", () => {
        upstream.cancelled = true;
        upstream.end();
      }, { once: true });
      opened.push(upstream);
      return new Response(body);
    },
  };
  return { source, opened, byPath: (fragment: string) => opened.filter(entry => entry.path.includes(fragment)) };
}

describe("LiveEndpoint (in-process)", () => {
  const principal = { user: "u", sessionId: "session-A" };
  let child: ReturnType<typeof fakeSource>;
  let broker: LiveBroker;
  let endpoint: LiveEndpoint;
  let registry: MetricsRegistry;

  beforeEach(() => {
    setLiveUpstreamDiagnostics(() => undefined);
    child = fakeSource();
    registry = new MetricsRegistry();
    broker = new LiveBroker(child.source, { lingerMs: 30, retryMinMs: 20, retryMaxMs: 40, inventoryOpenGraceMs: 10, metrics: registry });
    endpoint = new LiveEndpoint({
      broker,
      resolveWorkspace: requested => (requested === "ws" ? "ws" : null),
      keepaliveMs: 40,
      maxQueuedBytes: 4_096,
      metrics: registry,
    });
  });

  afterEach(() => {
    endpoint.endAll();
    broker.dispose();
    setLiveUpstreamDiagnostics(null);
  });

  const openStream = (query: string, who = principal) =>
    readLive(async signal => endpoint.openStream(new Request(`http://hub.test${LIVE_STREAM_PATH}?${query}`, { signal }), who));

  const change = (streamId: string, body: unknown, who = principal) =>
    endpoint.changeSubscriptions(
      new Request(`http://hub.test${liveSubscriptionsPath(streamId)}`, { method: "POST", body: JSON.stringify(body) }),
      streamId,
      who,
    );

  const rememberChildTrailer = async () => {
    const before = child.opened.length;
    const first = await openStream(`ws=ws&subs=${encodeURIComponent(JSON.stringify([{ topic: "conversation", key: "c", cursor: cursorOf("g1", 4) }]))}`);
    try {
      await first.waitFor(() => child.opened.length === before + 1, "original child");
      const cursor = cursorOf("g1", 5);
      const status = { type: "conversation.status", status: "completed", generation: "g1", sequence: 5, conversationId: "c" };
      const trailer = { type: "resync", reason: "conversation-rewritten", generation: "g1", sequence: 5, conversationId: "c" };
      child.opened[before]!.push(`event: open\ndata: ${JSON.stringify({ cursor: cursorOf("g1", 4) })}\n\nid: ${cursor}\nevent: chat\ndata: ${JSON.stringify(status)}\n\nid: ${cursor}\nevent: resync\ndata: ${JSON.stringify(trailer)}\n\n`);
      await first.waitFor(r => r.envelopes.some(envelope => envelope.event.kind === "resync"), "forwarded child trailer");
      expect(broker.upstreamCount()).toBe(0);
    } finally { await first.cancel(); }
  };

  test.each([false, true])("browser recovery at a healthy shared head refetches only with a remembered trailer (%s); post-history adds stay fresh", async remembered => {
    if (remembered) await rememberChildTrailer();
    const initialOpens = child.opened.length;
    const cursor = cursorOf("g1", 5);
    const subs = encodeURIComponent(JSON.stringify([{ topic: "conversation", key: "c", cursor }]));
    const keeper = await openStream(`ws=ws&subs=${subs}`);
    const recovering: LiveReading[] = [];
    try {
      await keeper.waitFor(() => child.opened.length === initialOpens + 1, "keeper child stream");
      const shared = child.opened[initialOpens]!;
      expect(new URL(shared.path, "http://child").searchParams.has("reconnect")).toBe(false);
      shared.push(`event: open\ndata: ${JSON.stringify({ cursor })}\n\n`);
      await keeper.waitFor(r => r.envelopes.some(envelope => envelope.event.kind === "ready"), "healthy shared origin");
      for (let round = 0; round < 2; round++) {
        const who = { user: `recovering-${round}`, sessionId: `recovering-session-${round}` };
        const resumed = await openStream(`ws=ws&reconnect=1&subs=${subs}`, who);
        recovering.push(resumed);
        await resumed.waitFor(r => r.hello !== null && r.envelopes.length === 1, "recovery signal without another native event");
        expect(resumed.envelopes[0]).toMatchObject({ ws: "ws", topic: "conversation", key: "c", cursor, event: { kind: remembered ? "resync" : "ready" } });
        expect(keeper.envelopes.map(envelope => envelope.event.kind)).toEqual(["ready"]);
        expect(child.opened).toHaveLength(initialOpens + 1);
        // This same reconnecting browser has now fetched fresh history.
        // Its ordinary control add must not inherit the opening recovery flag.
        expect((await change(resumed.hello!, { add: [{ topic: "conversation", key: "c", cursor }] }, who)).status).toBe(200);
        await resumed.waitFor(r => r.envelopes.length === 2, "fresh ready after history");
        expect(resumed.envelopes.map(envelope => envelope.event.kind)).toEqual([remembered ? "resync" : "ready", "ready"]);
        expect(child.opened).toHaveLength(initialOpens + 1);
        await resumed.cancel();
      }
      expect(registry.get("stream.hub-live.reconnected_total")).toBe(2);
      expect(endpoint.streamCount()).toBe(1);
      await keeper.cancel();
      await keeper.waitFor(() => shared.cancelled && broker.upstreamCount() === 0, "last attachment released");
    } finally { await keeper.cancel(); await Promise.all(recovering.map(stream => stream.cancel())); }
  });

  test("a mixed deferred-recovery/fresh control batch uses only each add's validated intent", async () => {
    await rememberChildTrailer();
    const cursor = cursorOf("g1", 5);
    const keeper = await openStream(`ws=ws&subs=${encodeURIComponent(JSON.stringify([{ topic: "conversation", key: "c", cursor }]))}`);
    const deferred = await openStream("ws=ws&reconnect=1");
    try {
      await keeper.waitFor(() => child.opened.length === 2, "shared child");
      child.opened[1]!.push(`event: open\ndata: ${JSON.stringify({ cursor })}\n\n`);
      await keeper.waitFor(r => r.envelopes.length === 1, "keeper ready");
      await deferred.waitFor(r => r.hello !== null, "hello for deferred control additions");
      expect((await change(deferred.hello!, { add: [
        { topic: "conversation", key: "c", cursor, reconnect: true },
        { topic: "conversation", key: "fresh", cursor, reconnect: false },
      ] })).status).toBe(200);
      await deferred.waitFor(() => child.opened.length === 3, "fresh mixed-batch child");
      expect(new URL(child.opened[2]!.path, "http://child").searchParams.has("reconnect")).toBe(false);
      child.opened[2]!.push(`event: open\ndata: ${JSON.stringify({ cursor })}\n\n`);
      await deferred.waitFor(r => r.envelopes.length === 2, "independent mixed attach outcomes");
      expect(deferred.envelopes.map(envelope => [envelope.key, envelope.event.kind])).toEqual([["c", "resync"], ["fresh", "ready"]]);
      expect(keeper.envelopes.map(envelope => envelope.event.kind)).toEqual(["ready"]);
      expect((await change(deferred.hello!, { add: [{ topic: "conversation", key: "c", cursor }] })).status).toBe(200);
      await deferred.waitFor(r => r.envelopes.length === 3, "same-cursor fresh history attachment");
      expect(deferred.envelopes.at(-1)).toMatchObject({ key: "c", event: { kind: "ready" } });
      expect(child.opened).toHaveLength(3);
      expect(registry.get("stream.hub-live.reconnected_total")).toBe(1);
    } finally { await keeper.cancel(); await deferred.cancel(); }
  });

  test.each([
    { global: false, perAdd: true, expected: true },
    { global: true, perAdd: false, expected: false },
  ])("opening subscriptions apply validated per-add recovery override $perAdd over stream default $global", async ({ global, perAdd, expected }) => {
    const cursor = cursorOf("g1", 5);
    const subs = encodeURIComponent(JSON.stringify([{ topic: "conversation", key: "c", cursor, reconnect: perAdd }]));
    const stream = await openStream(`ws=ws&reconnect=${global ? "1" : "0"}&subs=${subs}`);
    try {
      await stream.waitFor(() => child.opened.length === 1, "per-add opening transport");
      expect(new URL(child.opened[0]!.path, "http://child").searchParams.get("reconnect")).toBe(expected ? "1" : null);
    } finally { await stream.cancel(); }
  });

  test("invalid recovery additions are rejected before broker attachment on GET and control paths", async () => {
    const stream = await openStream("ws=ws");
    try {
      await stream.waitFor(r => r.hello !== null, "control stream hello");
      for (const subscription of [
        { topic: "conversation", key: "c", cursor: "native", reconnect: "true" },
        { topic: "conversation", key: "c", cursor: "", reconnect: true },
        { topic: "conversation", key: "c", cursor: "x".repeat(LIVE_MAX_CURSOR_BYTES + 1), reconnect: true },
        { topic: "inventory", cursor: "native", reconnect: false },
      ]) {
        expect((await change(stream.hello!, { add: [subscription] })).status).toBe(400);
        const query = new URLSearchParams({ ws: "ws", subs: JSON.stringify([subscription]) });
        expect(endpoint.openStream(new Request(`http://hub.test/api/hub/live?${query}`), principal).status).toBe(400);
      }
      expect(child.opened).toEqual([]);
      expect(endpoint.streamCount()).toBe(1);
    } finally { await stream.cancel(); }
  });

  test("a validated browser reconnect flags a replacement child, while its next post-history stream is unflagged", async () => {
    const cursor = cursorOf("g1", 5);
    const subs = encodeURIComponent(JSON.stringify([{ topic: "conversation", key: "c", cursor }]));
    const resumed = await openStream(`ws=ws&reconnect=1&subs=${subs}`);
    let fresh: LiveReading | undefined;
    try {
      await resumed.waitFor(() => child.opened.length === 1, "replacement child stream");
      const pathname = new URL(child.opened[0]!.path, "http://child");
      expect(pathname.searchParams.get("cursor")).toBe(cursor);
      expect(pathname.searchParams.get("reconnect")).toBe("1");
      const resync = { type: "resync", reason: "conversation-rewritten", generation: "g1", sequence: 5, conversationId: "c" };
      child.opened[0]!.push(`event: open\ndata: ${JSON.stringify({ cursor })}\n\nid: ${cursor}\nevent: resync\ndata: ${JSON.stringify(resync)}\n\n`);
      await resumed.waitFor(r => r.envelopes.some(envelope => envelope.event.kind === "resync"), "replacement child visual reconciliation");
      expect(resumed.envelopes.at(-1)).toMatchObject({ cursor, event: { kind: "resync", data: resync } });
      await resumed.cancel();
      fresh = await openStream(`ws=ws&subs=${subs}`);
      await fresh.waitFor(() => child.opened.length === 2, "fresh child after history");
      expect(new URL(child.opened[1]!.path, "http://child").searchParams.has("reconnect")).toBe(false);
      child.opened[1]!.push(`event: open\ndata: ${JSON.stringify({ cursor })}\n\n`);
      await fresh.waitFor(r => r.envelopes.length === 1, "fresh ready");
      expect(fresh.envelopes[0]!.event.kind).toBe("ready");
      expect(registry.get("stream.hub-live.reconnected_total")).toBe(1);
    } finally { await resumed.cancel(); await fresh?.cancel(); }
  });

  test("opens with the comment frame and hello before any upstream answers, with stream headers", async () => {
    const stream = await openStream(`ws=ws&subs=${encodeURIComponent(JSON.stringify([{ topic: "document", key: "" }]))}`);
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(stream.headers.get("cache-control")).toBe("no-store, no-transform");
    expect(stream.headers.get("x-accel-buffering")).toBe("no");
    await stream.waitFor(r => r.hello !== null, "hello", 1_000);
    expect(stream.firstBytesAtMs! - stream.openedAtMs).toBeLessThan(100);
    expect(stream.comments).toBeGreaterThanOrEqual(1);
    expect(stream.hello!.length).toBeGreaterThanOrEqual(32);
    expect(stream.envelopes).toHaveLength(0);
    // Keepalives are comments and move no cursor.
    await stream.waitFor(r => r.comments >= 3, "keepalives", 1_000);
    expect(stream.envelopes).toHaveLength(0);
    await stream.cancel();
  });

  test("refuses an unknown workspace, a malformed query, and too many subscriptions", async () => {
    expect((await openStream("ws=nope")).status).toBe(404);
    expect((await openStream("ws=ws&subs=%5B%7B%22topic%22%3A%22nope%22%7D%5D")).status).toBe(400);
    const many = Array.from({ length: 17 }, (_, index) => ({ topic: "conversation", key: `c${index}` }));
    expect((await openStream(`ws=ws&subs=${encodeURIComponent(JSON.stringify(many))}`)).status).toBe(400);
    expect(endpoint.streamCount()).toBe(0);
  });

  test("adding a conversation starts its events on the open stream and removing stops them", async () => {
    const stream = await openStream("ws=ws");
    await stream.waitFor(r => r.hello !== null, "hello");
    const subscription: LiveSubscription = { topic: "conversation", key: "opencode:c1", cursor: cursorOf("g", 0) };
    expect((await change(stream.hello!, { add: [subscription] })).status).toBe(200);
    await stream.waitFor(() => child.byPath("/conversations/opencode%3Ac1/").length === 1, "upstream opened");
    const upstream = child.byPath("/conversations/opencode%3Ac1/")[0]!;
    upstream.push(": open\n\n");
    upstream.push(`id: ${cursorOf("g", 1)}\nevent: chat\ndata: {"type":"conversation.status"}\n\n`);
    await stream.waitFor(r => r.envelopes.length === 2, "ready + data");
    expect(stream.envelopes[0]).toMatchObject({ ws: "ws", topic: "conversation", key: "opencode:c1", event: { kind: "ready" } });
    expect(stream.envelopes[1]).toMatchObject({ cursor: cursorOf("g", 1), event: { kind: "data", data: { type: "conversation.status" } } });

    expect((await change(stream.hello!, { remove: [{ topic: "conversation", key: "opencode:c1" }] })).status).toBe(200);
    upstream.push(`id: ${cursorOf("g", 2)}\nevent: chat\ndata: {"type":"conversation.status"}\n\n`);
    await Bun.sleep(40);
    expect(stream.envelopes).toHaveLength(2);
    await stream.waitFor(() => upstream.cancelled, "child subscription released after linger");
    await stream.cancel();
  });

  test("add of a subscribed key replaces it from the new cursor; removals apply before adds", async () => {
    const stream = await openStream(`ws=ws&subs=${encodeURIComponent(JSON.stringify([{ topic: "conversation", key: "c", cursor: cursorOf("g", 0) }]))}`);
    await stream.waitFor(() => child.opened.length === 1, "upstream");
    child.opened[0]!.push(": open\n\n");
    child.opened[0]!.push(`id: ${cursorOf("g", 1)}\nevent: chat\ndata: {"n":1}\n\n`);
    child.opened[0]!.push(`id: ${cursorOf("g", 2)}\nevent: chat\ndata: {"n":2}\n\n`);
    await stream.waitFor(r => r.envelopes.length === 3, "ready + 2");
    // Re-add from cursor 1 in the same request that removes it: one
    // subscription remains, and the replay from 1 arrives (event 2), then ready.
    const response = await change(stream.hello!, {
      remove: [{ topic: "conversation", key: "c" }],
      add: [{ topic: "conversation", key: "c", cursor: cursorOf("g", 1) }],
    });
    expect(response.status).toBe(200);
    await stream.waitFor(r => r.envelopes.length === 5, "replay + ready");
    expect(stream.envelopes.slice(3).map(e => e.event.kind)).toEqual(["data", "ready"]);
    expect(stream.envelopes[3]!.cursor).toBe(cursorOf("g", 2));
    expect(child.opened).toHaveLength(1);
    await stream.cancel();
  });

  test("subscription control is bound to the stream: another session is refused, an unknown stream is 404, a bad body 400", async () => {
    const stream = await openStream("ws=ws");
    await stream.waitFor(r => r.hello !== null, "hello");
    const other = { user: "u", sessionId: "session-B" };
    expect((await change(stream.hello!, { add: [{ topic: "inventory" }] }, other)).status).toBe(403);
    expect((await change("no-such-stream", { add: [{ topic: "inventory" }] })).status).toBe(404);
    expect((await change(stream.hello!, { add: [{ topic: "inventory" }], extra: 1 })).status).toBe(400);
    const notJson = await endpoint.changeSubscriptions(
      new Request(`http://hub.test${liveSubscriptionsPath(stream.hello!)}`, { method: "POST", body: "{" }),
      stream.hello!,
      principal,
    );
    expect(notJson.status).toBe(400);
    // The stream was unaffected: nothing subscribed, nothing written.
    await Bun.sleep(20);
    expect(child.opened).toHaveLength(0);
    expect(stream.envelopes).toHaveLength(0);
    await stream.cancel();
    await stream.waitFor(r => r.ended, "ended");
    expect((await change(stream.hello!, { add: [{ topic: "inventory" }] })).status).toBe(404);
  });

  test("a resync detaches the subscription so a later remove is a no-op and add re-attaches", async () => {
    const stream = await openStream(`ws=ws&subs=${encodeURIComponent(JSON.stringify([{ topic: "conversation", key: "c", cursor: cursorOf("g", 0) }]))}`);
    await stream.waitFor(() => child.opened.length === 1, "upstream");
    child.opened[0]!.push(": open\n\n");
    child.opened[0]!.push(`id: ${cursorOf("h", 0)}\nevent: resync\ndata: {"type":"resync","reason":"generation-changed"}\n\n`);
    child.opened[0]!.end();
    await stream.waitFor(r => r.envelopes.some(e => e.event.kind === "resync"), "resync");
    expect((await change(stream.hello!, { remove: [{ topic: "conversation", key: "c" }] })).status).toBe(200);
    expect((await change(stream.hello!, { add: [{ topic: "conversation", key: "c", cursor: cursorOf("h", 0) }] })).status).toBe(200);
    await stream.waitFor(() => child.opened.length === 2, "reopened from the fresh cursor");
    expect(child.opened[1]!.path).toContain(encodeURIComponent(cursorOf("h", 0)));
    await stream.cancel();
  });

  test("the activity topic delivers one envelope per workspace on open and rides the same stream", async () => {
    const stream = await openStream("ws=ws&activity=1");
    await stream.waitFor(r => r.envelopes.length === 1, "activity snapshot");
    expect(stream.envelopes[0]).toMatchObject({ ws: "ws", topic: "activity", event: { kind: "data", data: { running: true, working: false, awaiting: false } } });
    await stream.waitFor(() => child.byPath("/api/activity").length === 1, "activity upstream");
    child.byPath("/api/activity")[0]!.push(": open\n\nevent: activity\ndata: {\"working\":true,\"awaiting\":false}\n\n");
    await stream.waitFor(r => r.envelopes.length === 2, "activity change");
    expect(dataOf(stream.envelopes[1]!)).toEqual({ running: true, working: true, awaiting: false, finished: false });
    await stream.cancel();
  });

  function conversationBurst(count: number): string {
    return Array.from({ length: count }, (_, index) => {
      const sequence = index + 1;
      const event = { type: "item.upsert", generation: "g", conversationId: "long", sequence,
        item: { id: `message:${sequence}`, type: "assistant_message", createdAt: sequence, text: "x".repeat(512), completedAt: sequence } };
      return `id: ${cursorOf("g", sequence)}\nevent: chat\ndata: ${JSON.stringify(event)}\n\n`;
    }).join("");
  }

  for (const chunkBytes of [Infinity, 16 * 1024]) {
    test(`a reading client drains a long-history conversation burst in ${chunkBytes === Infinity ? "one chunk" : "16 KiB chunks"} without being mistaken for stalled`, async () => {
      // Use the production queue bound, not this suite's small stall fixture.
      endpoint = new LiveEndpoint({ broker, resolveWorkspace: id => id, keepaliveMs: 60_000 });
      const subs = encodeURIComponent(JSON.stringify([{ topic: "conversation", key: "long", cursor: cursorOf("g", 0) }]));
      const stream = await openStream(`ws=ws&subs=${subs}`);
      try {
        await stream.waitFor(() => child.opened.length === 1, "conversation upstream");
        child.opened[0]!.push(": open\n\n");
        await stream.waitFor(r => r.envelopes.some(e => e.event.kind === "ready"), "ready");
        // A history normalization turn can publish thousands of recovered rows
        // before the downstream reader gets another turn. Keep the synthetic
        // payload bounded (~2 MiB), with the observed history's row count.
        const count = 2713;
        const burst = conversationBurst(count);
        for (let offset = 0; offset < burst.length; offset += chunkBytes) {
          child.opened[0]!.push(burst.slice(offset, offset + chunkBytes));
        }
        await stream.waitFor(r => r.ended || r.envelopes.at(-1)?.cursor === cursorOf("g", count), "burst delivered or stream ended");
        expect(stream.ended).toBe(false);
        expect(stream.envelopes.filter(e => e.event.kind === "data")).toHaveLength(count);
        expect(stream.envelopes.filter(e => e.event.kind === "data").map(e => e.cursor))
          .toEqual(Array.from({ length: count }, (_, index) => cursorOf("g", index + 1)));
      } finally { await stream.cancel(); }
    });
  }

  test("a reading client drains a large private catch-up chunk and merges into the shared upstream", async () => {
    endpoint = new LiveEndpoint({ broker, resolveWorkspace: id => id, keepaliveMs: 60_000 });
    const count = 2713;
    const subs = (sequence: number) => encodeURIComponent(JSON.stringify([{ topic: "conversation", key: "long", cursor: cursorOf("g", sequence) }]));
    const current = await openStream(`ws=ws&subs=${subs(count - 1)}`);
    let behind: LiveReading | undefined;
    try {
      await current.waitFor(() => child.opened.length === 1, "shared upstream");
      child.opened[0]!.push(`: open\n\nid: ${cursorOf("g", count)}\nevent: chat\ndata: {"sequence":${count}}\n\n`);
      await current.waitFor(r => r.envelopes.some(e => e.cursor === cursorOf("g", count)), "shared head");
      behind = await openStream(`ws=ws&subs=${subs(0)}`);
      await behind.waitFor(() => child.opened.length === 2, "private catch-up opened");
      child.opened[1]!.push(conversationBurst(count));
      await behind.waitFor(r => r.ended || r.envelopes.some(e => e.event.kind === "ready"), "catch-up delivered or stream ended");
      expect(behind.ended).toBe(false);
      expect(behind.envelopes.filter(e => e.event.kind === "data").map(e => e.cursor))
        .toEqual(Array.from({ length: count }, (_, index) => cursorOf("g", index + 1)));
      expect(current.envelopes.filter(e => e.event.kind === "data")).toHaveLength(1);
      child.opened[0]!.push(`id: ${cursorOf("g", count + 1)}\nevent: chat\ndata: {"sequence":${count + 1}}\n\n`);
      await behind.waitFor(r => r.envelopes.at(-1)?.cursor === cursorOf("g", count + 1), "merged live event");
    } finally { await behind?.cancel(); await current.cancel(); }
  });

  // A stream whose client has read the opening frames and then stopped
  // pulling: what the endpoint queues for it is what these tests probe.
  async function stalledStream(query: string) {
    const response = endpoint.openStream(new Request(`http://hub.test${LIVE_STREAM_PATH}?${query}`), principal);
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    await reader.read(); // open + hello; then the reader never pulls again
    await new Promise(resolve => setTimeout(resolve, 20));
    const parser = new SseFrameParser();
    return {
      reader,
      // Resumes reading until `predicate` holds over everything received.
      async resume(predicate: (envelopes: LiveEnvelope[]) => boolean, timeoutMs = 2_000): Promise<LiveEnvelope[]> {
        const envelopes: LiveEnvelope[] = [];
        const deadline = Date.now() + timeoutMs;
        while (!predicate(envelopes)) {
          if (Date.now() > deadline) throw new Error("timed out resuming the stalled stream");
          const next = await reader.read();
          if (next.done) break;
          for (const frame of parser.push(next.value)) {
            if ("comment" in frame || frame.event !== "live") continue;
            const envelope = parseLiveEnvelope(frame.data);
            if (envelope) envelopes.push(envelope);
          }
        }
        return envelopes;
      },
    };
  }

  const documentSubs = encodeURIComponent(JSON.stringify([{ topic: "document", key: "" }]));

  test("a reading client resumes every queued document patch in predecessor order", async () => {
    const baseline = (await Bun.file(new URL("../../api/examples/sse/live-document.json", import.meta.url)).json()).data.event.data;
    const template = (await Bun.file(new URL("../../api/examples/sse/live-document-patch.json", import.meta.url)).json()).data.event.data;
    const stalled = await stalledStream(`ws=ws&subs=${documentSubs}`);
    const upstream = child.byPath("/api/events")[0]!;
    upstream.push(`event: state\ndata: ${JSON.stringify(baseline)}\n\n`);
    await stalled.resume(envelopes => envelopes.some(event => event.event.kind === "ready"));
    upstream.push([5, 6, 7].map(revision => `event: state\ndata: ${JSON.stringify({ ...template, previousRevision: revision - 1, revision })}\n\n`).join(""));
    const received = await stalled.resume(envelopes => envelopes.filter(event => event.event.kind === "data").length === 3);
    expect(received.filter(event => event.event.kind === "data").map(event => (dataOf(event) as { revision: number }).revision)).toEqual([5, 6, 7]);
    await stalled.reader.cancel();
  });

  test("a document snapshot larger than the queue cap reaches a reading client intact", async () => {
    // The cap is 4 KiB here; a real workspace snapshot runs to megabytes. A
    // single frame is always admitted — the cap bounds what is queued
    // behind unread data, never the frame itself — so a reader that keeps
    // up gets the whole snapshot instead of an ended stream.
    const stream = await openStream(`ws=ws&subs=${documentSubs}`);
    await stream.waitFor(() => child.byPath("/api/events").length === 1, "upstream");
    const filler = "x".repeat(8_000);
    child.byPath("/api/events")[0]!.push(`event: state\ndata: ${JSON.stringify({ generatedAt: 1, filler })}\n\n`);
    await stream.waitFor(r => r.envelopes.length === 2, "snapshot + ready");
    expect(dataOf(stream.envelopes[0]!)).toEqual({ generatedAt: 1, filler });
    expect(stream.envelopes[1]!.event.kind).toBe("ready");
    expect(stream.ended).toBe(false);
    expect(endpoint.streamCount()).toBe(1);
    expect(registry.get("stream.hub-live.closed_total.failed")).toBe(0);
    await stream.cancel();
  });

  test("a stalled client holds only the newest document snapshot and stays open", async () => {
    // Every document frame is a full snapshot, so an unread one is
    // superseded by the next: the queue keeps one per subscription, in the
    // slot of the oldest undelivered, ahead of the signals that followed it.
    const stalled = await stalledStream(`ws=ws&subs=${documentSubs}`);
    const upstream = child.byPath("/api/events")[0]!;
    for (let index = 0; index < 20; index += 1) {
      upstream.push(`event: state\ndata: ${JSON.stringify({ generatedAt: index, filler: "x".repeat(500) })}\n\n`);
      await Bun.sleep(1);
    }
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(endpoint.streamCount()).toBe(1);
    const received = await stalled.resume(envelopes => envelopes.some(e => e.event.kind === "ready"));
    expect(received.map(e => e.event.kind)).toEqual(["data", "ready"]);
    expect(dataOf(received[0]!)).toMatchObject({ generatedAt: 19 });
    expect(endpoint.streamCount()).toBe(1);
    await stalled.reader.cancel().catch(() => undefined);
  });

  test("a stalled client flooded with conversation frames beyond the cap is ended instead of growing hub memory", async () => {
    const subs = encodeURIComponent(JSON.stringify([{ topic: "conversation", key: "c", cursor: cursorOf("g", 0) }]));
    const stalled = await stalledStream(`ws=ws&subs=${subs}`);
    const upstream = child.byPath("/conversations/c/")[0]!;
    upstream.push(": open\n\n");
    for (let index = 1; index <= 20; index += 1) {
      upstream.push(`id: ${cursorOf("g", index)}\nevent: chat\ndata: ${JSON.stringify({ n: index, filler: "x".repeat(400) })}\n\n`);
      await Bun.sleep(1);
    }
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(endpoint.streamCount()).toBe(0);
    expect(registry.get("stream.hub-live.closed_total.failed")).toBe(1);
    await stalled.reader.cancel().catch(() => undefined);
  });

  test("subscriptions attached while the stream ended are released, not stored on a dead stream", async () => {
    // A broker subscribe writes synchronously (the latest document
    // snapshot, its `ready`, an activity snapshot). When such a write
    // overflows the queue the stream ends inside the subscribe call; the
    // attachment it returns must then be detached at once, or its upstream
    // never lingers out and pins a child fetch forever.
    const warm = await openStream(`ws=ws&subs=${documentSubs}`);
    await warm.waitFor(() => child.byPath("/api/events").length === 1, "upstream");
    child.byPath("/api/events")[0]!.push(`event: state\ndata: ${JSON.stringify({ generatedAt: 1, filler: "x".repeat(500) })}\n\n`);
    await warm.waitFor(r => r.envelopes.length === 2, "snapshot + ready");

    // A cap the warm snapshot exceeds: the document `ready` queued behind
    // it ends the stream during the first attach.
    const tiny = new LiveEndpoint({ broker, resolveWorkspace: () => "ws", maxQueuedBytes: 64, metrics: registry });
    const subs = encodeURIComponent(JSON.stringify([{ topic: "document", key: "" }, { topic: "inventory" }]));
    const doomed = await readLive(async signal => tiny.openStream(new Request(`http://hub.test${LIVE_STREAM_PATH}?ws=ws&subs=${subs}&activity=1`, { signal }), principal));
    await doomed.waitFor(r => r.ended, "ended by the overflow");
    expect(tiny.streamCount()).toBe(0);
    expect(registry.get("stream.hub-live.closed_total.failed")).toBe(1);

    await warm.cancel();
    await warm.waitFor(r => r.ended, "warm stream ended");
    await Bun.sleep(100); // past the 30 ms linger
    expect(broker.upstreamCount("document")).toBe(0);
    expect(broker.upstreamCount("inventory")).toBe(0);
    // The activity upstream is the broker's, not a stream's: it follows the
    // running workspace, so it is still held once every stream is gone
    // (fix-workspace-activity-states D11). Nothing else is.
    expect(broker.upstreamCount("activity")).toBe(1);
    expect(broker.upstreamCount()).toBe(1);
    tiny.endAll();
  });

  test("ending a session's streams closes them and releases their subscriptions", async () => {
    const a = await openStream(`ws=ws&subs=${encodeURIComponent(JSON.stringify([{ topic: "document", key: "" }]))}`);
    const b = await openStream("ws=ws", { user: "v", sessionId: "session-B" });
    await a.waitFor(r => r.hello !== null && b.hello !== null, "both hellos");
    endpoint.endStreamsForSession("session-A");
    await a.waitFor(r => r.ended, "A ended");
    expect(b.ended).toBe(false);
    await b.waitFor(() => child.opened[0]!.cancelled, "A's upstream released");
    await b.cancel();
  });

  test("an expired principal is ended at the next keepalive", async () => {
    let valid = true;
    const checked = new LiveEndpoint({ broker, resolveWorkspace: () => "ws", keepaliveMs: 20, principalStillValid: () => valid });
    const stream = await readLive(async signal => checked.openStream(new Request(`http://hub.test${LIVE_STREAM_PATH}?ws=ws`, { signal }), principal));
    await stream.waitFor(r => r.comments >= 2, "keepalive");
    valid = false;
    await stream.waitFor(r => r.ended, "ended after revocation");
    checked.endAll();
  });

  test("diagnostics name classes only: no workspace, conversation, cursor, payload, cookie, or token", async () => {
    const records: LiveUpstreamDiagnostic[] = [];
    setLiveUpstreamDiagnostics(record => records.push(record));
    const failing = new LiveBroker({
      ...child.source,
      open: () => Promise.reject(new Error("refused: token=child-secret cookie=uatu_hub=abc")),
    }, { retryMinMs: 5_000, retryMaxMs: 5_000, metrics: registry });
    const failingEndpoint = new LiveEndpoint({ broker: failing, resolveWorkspace: () => "secret-workspace", metrics: registry });
    const subs = [{ topic: "conversation", key: "opencode:secret-conversation", cursor: cursorOf("secret-generation", 7) }];
    const stream = await readLive(async signal => failingEndpoint.openStream(
      new Request(`http://hub.test${LIVE_STREAM_PATH}?ws=secret-workspace&reconnect=1&subs=${encodeURIComponent(JSON.stringify(subs))}`, {
        signal,
        headers: { cookie: "uatu_hub=session-cookie", authorization: "Bearer user-token" },
      }),
      { user: "secret-user", sessionId: "secret-session" },
    ));
    await stream.waitFor(r => r.envelopes.length === 1, "unavailable");
    await stream.cancel();
    await stream.waitFor(r => r.ended, "ended");
    failingEndpoint.endAll();
    failing.dispose();

    expect(records).toEqual([{ topic: "conversation", status: "unreachable" }]);
    const serialized = JSON.stringify({ records, counters: registry.snapshot().counters });
    for (const forbidden of [
      "secret-workspace", "secret-conversation", "secret-generation", cursorOf("secret-generation", 7),
      "session-cookie", "user-token", "child-secret", "uatu_hub", "secret-user", "secret-session", "conversation.status",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    const permitted = new Set(allStreamCounterNames());
    for (const name of Object.keys(registry.snapshot().counters)) expect(permitted.has(name)).toBe(true);
    expect(registry.get("stream.hub-live.opened_total")).toBeGreaterThanOrEqual(1);
    expect(registry.get("stream.hub-live.reconnected_total")).toBe(1);
    expect(registry.get("stream.hub-live.closed_total.cancelled")).toBeGreaterThanOrEqual(1);
    expect(registry.get("upstream.conversation.failed_total")).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Through the real hub: the gate, CSRF, the refusal, sign-out.

describe("hub live routes", () => {
  const encoder = new TextEncoder();
  const childRequests: string[] = [];
  let tempRoot = "";
  let child: ReturnType<typeof Bun.serve> | null = null;
  let hub: ReturnType<typeof startHubServer> | null = null;
  let sessionStore: HubSessionStore;
  let origin = "";
  let cookie = "";
  let sessionId = "";
  let documentDelayMs = 0;

  beforeAll(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "uatu-hub-live-routes-"));
    child = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch(request) {
        const url = new URL(request.url);
        childRequests.push(url.pathname);
        if (url.pathname.endsWith("/api/events")) {
          const delay = documentDelayMs;
          return new Response(new ReadableStream<Uint8Array>({
            start(controller) {
              setTimeout(() => {
                try {
                  controller.enqueue(encoder.encode('event: state\ndata: {"generatedAt":1}\n\n'));
                } catch {
                  // Gone.
                }
              }, delay);
            },
          }), { headers: { "content-type": "text/event-stream" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    const registry = new WorkspaceRegistry(path.join(tempRoot, "registry.json"));
    await registry.load();
    const personalState = new PersonalWorkspaceStateStore(path.join(tempRoot, "personal-state.json"));
    await personalState.load();
    await registry.register(path.join(tempRoot, "workspaces", "project"));
    const backend: SessionBackend = {
      start: async (workspace): Promise<RunningSession> => testRunningSession({
        workspaceId: workspace.id,
        port: child!.port!,
        token: "child-secret",
      }),
    };
    const sessions = new SessionManager(registry, { local: backend }, EMPTY_CREDENTIAL_CONTEXT_RESOLVER);
    await sessions.start("project");
    const config: HubConfig = {
      port: 0 as number,
      host: "127.0.0.1",
      tls: null,
      users: [{ name: "t", passwordHash: await hashPassword("x") }],
      stateDir: path.join(tempRoot, "state"),
    };
    sessionStore = new HubSessionStore(path.join(tempRoot, "sessions.json"));
    await sessionStore.load();
    hub = startHubServer({ config, registry, sessions, sessionStore, personalState });
    origin = `http://127.0.0.1:${hub.port}`;
    sessionId = (await sessionStore.issue("t", "test")).id;
    cookie = `${hubCookieName(new URL(origin))}=${sessionId}`;
  });

  afterAll(async () => {
    hub?.live.endAll();
    hub?.liveBroker.dispose();
    hub?.stop(true);
    child?.stop(true);
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
  });

  const openStream = (query: string, headers: Record<string, string> = { cookie }) =>
    readLive(signal => fetch(`${origin}${LIVE_STREAM_PATH}?${query}`, { headers, signal }));

  test("headers and the first frame arrive within 100 ms for an idle workspace", async () => {
    documentDelayMs = 400;
    try {
      const subs = encodeURIComponent(JSON.stringify([{ topic: "document", key: "" }]));
      const stream = await openStream(`ws=project&subs=${subs}`);
      expect(stream.status).toBe(200);
      expect(stream.headers.get("content-type")).toContain("text/event-stream");
      expect(stream.headers.get("cache-control")).toBe("no-store, no-transform");
      await stream.waitFor(r => r.hello !== null, "hello");
      expect(stream.firstBytesAtMs! - stream.openedAtMs).toBeLessThan(100);
      // The document snapshot follows once the child answers.
      await stream.waitFor(r => r.envelopes.length === 2, "snapshot + ready");
      expect(stream.envelopes[0]).toMatchObject({ ws: "project", topic: "document", event: { kind: "data", data: { generatedAt: 1 } } });
      // The child's document route was reached with the brokered token and a
      // loopback origin; the token never appears on the hub side.
      expect(childRequests.some(pathname => pathname === "/s/project/api/events")).toBe(true);
      await stream.cancel();
    } finally {
      documentDelayMs = 0;
    }
  });

  test("the stream is gated like every hub route and a workspace outside the registry is refused", async () => {
    expect((await openStream("ws=project", {})).status).toBe(401);
    expect((await openStream("ws=project", { authorization: "Bearer not-a-session" })).status).toBe(401);
    const unknown = await openStream("ws=elsewhere");
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("cache-control")).toBe("no-store");
  });

  test("an absent ws is 400, distinct from an unknown workspace", async () => {
    const absent = await fetch(`${origin}${LIVE_STREAM_PATH}`, { headers: { cookie } });
    expect(absent.status).toBe(400);
    expect(absent.headers.get("cache-control")).toBe("no-store");
    expect(await absent.json()).toEqual({ error: "workspace id required" });
    expect(hub!.live.streamCount()).toBe(0);
  });

  test("the stream is same-origin checked for cookie sessions: a foreign Origin is refused before anything is subscribed", async () => {
    // SameSite=Lax attaches the cookie to a same-site cross-origin GET
    // (another port on the same host), and an open stream makes the hub
    // open upstreams — which can spawn agent runtimes. Same check as the
    // proxied /s/ routes.
    const subs = encodeURIComponent(JSON.stringify([{ topic: "document", key: "" }]));
    const upstreamsBefore = hub!.liveBroker.upstreamCount();
    const streamsBefore = hub!.live.streamCount();
    const foreign = await openStream(`ws=project&subs=${subs}`, { cookie, origin: "https://evil.example" });
    expect(foreign.status).toBe(403);
    expect(foreign.headers.get("cache-control")).toBe("no-store");
    await Bun.sleep(30);
    expect(hub!.live.streamCount()).toBe(streamsBefore);
    expect(hub!.liveBroker.upstreamCount()).toBe(upstreamsBefore);

    // A same-origin EventSource GET carries no Origin; a fetch from the
    // hub's own page carries the hub's.
    const bare = await openStream("ws=project");
    expect(bare.status).toBe(200);
    const own = await openStream("ws=project", { cookie, origin });
    expect(own.status).toBe(200);
    await bare.waitFor(r => r.hello !== null && own.hello !== null, "both hellos");
    await bare.cancel();
    await own.cancel();
  });

  test("a cookie request Fetch Metadata marks as cross-site or same-site is refused before anything is subscribed", async () => {
    // A top-level navigation (a followed link) carries the SameSite=Lax
    // cookie and no Origin, so only Fetch Metadata tells it apart from the
    // page's own EventSource. `same-site` is refused too: another port or a
    // sibling subdomain is a different origin, and a sibling hub on this
    // host is the case the gate exists for.
    const subs = encodeURIComponent(JSON.stringify([{ topic: "document", key: "" }]));
    const navigation = { accept: "text/html", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
    // Streams earlier tests cancelled close on the hub asynchronously; wait
    // them out so a count that falls during this test cannot mask one opening.
    for (const deadline = Date.now() + 2_000; hub!.live.streamCount() > 0 && Date.now() < deadline;) await Bun.sleep(5);
    expect(hub!.live.streamCount()).toBe(0);
    const upstreamsBefore = hub!.liveBroker.upstreamCount();
    const childRequestsBefore = childRequests.length;
    for (const site of ["cross-site", "same-site"]) {
      const refused = await fetch(`${origin}${LIVE_STREAM_PATH}?ws=project&subs=${subs}`, {
        headers: { cookie, ...navigation, "sec-fetch-site": site },
      });
      expect(refused.status).toBe(403);
      expect(refused.headers.get("cache-control")).toBe("no-store");
      expect(await refused.json()).toEqual({ error: "cross-origin request rejected" });
    }
    await Bun.sleep(30);
    // No stream means nothing was subscribed; a lingering upstream from an
    // earlier test may expire meanwhile, but none may be added.
    expect(hub!.live.streamCount()).toBe(0);
    expect(hub!.liveBroker.upstreamCount()).toBeLessThanOrEqual(upstreamsBefore);
    expect(childRequests.length).toBe(childRequestsBefore);

    // The page's own EventSource (`same-origin`), a URL the user typed
    // (`none`), and a client that sends no Fetch Metadata all open.
    const opened = [
      await openStream("ws=project", { cookie, "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" }),
      await openStream("ws=project", { cookie, ...navigation, "sec-fetch-site": "none" }),
      await openStream("ws=project", { cookie }),
      // A bearer credential is attached explicitly and cannot be ridden by
      // another site, whatever Fetch Metadata it carries.
      await openStream("ws=project", { authorization: `Bearer ${sessionId}`, ...navigation, "sec-fetch-site": "cross-site" }),
    ];
    for (const stream of opened) expect(stream.status).toBe(200);
    await opened[0]!.waitFor(() => opened.every(stream => stream.hello !== null), "every hello");
    for (const stream of opened) await stream.cancel();
  });

  test("subscription control needs the stream's own session and a same-origin cookie request", async () => {
    const stream = await openStream("ws=project");
    await stream.waitFor(r => r.hello !== null, "hello");
    const body = JSON.stringify({ add: [{ topic: "document", key: "" }] });
    const crossOrigin = await fetch(`${origin}${liveSubscriptionsPath(stream.hello!)}`, {
      method: "POST",
      headers: { cookie, origin: "https://evil.example", "content-type": "application/json" },
      body,
    });
    expect(crossOrigin.status).toBe(403);
    const otherSession = (await sessionStore.issue("t", "other device")).id;
    const other = await fetch(`${origin}${liveSubscriptionsPath(stream.hello!)}`, {
      method: "POST",
      headers: { cookie: `${hubCookieName(new URL(origin))}=${otherSession}`, origin, "content-type": "application/json" },
      body,
    });
    expect(other.status).toBe(403);
    const unknown = await fetch(`${origin}${liveSubscriptionsPath("nope")}`, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json" },
      body,
    });
    expect(unknown.status).toBe(404);
    const ok = await fetch(`${origin}${liveSubscriptionsPath(stream.hello!)}`, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json" },
      body,
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    await stream.waitFor(r => r.envelopes.length === 2, "snapshot + ready after add");
    await stream.cancel();
  });

  test("the per-stream child routes are refused before the proxy and no request reaches the child", async () => {
    const before = childRequests.length;
    for (const suffix of [
      "/api/events",
      "/api/events?compareTarget=main",
      "/api/chat/conversations/events",
      "/api/chat/conversations/opencode%3Alocal/events",
      "/api/activity",
    ]) {
      const response = await fetch(`${origin}/s/project${suffix}`, { headers: { cookie, accept: "text/event-stream" } });
      expect(response.status).toBe(410);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const payload = (await response.json()) as { error: string; replacement: string };
      expect(payload.error).toContain(LIVE_STREAM_PATH);
      expect(payload.replacement).toBe(LIVE_STREAM_PATH);
    }
    await Bun.sleep(30);
    expect(childRequests.length).toBe(before);
  });

  // The pane's recovery reads the inventory with the page's real address in
  // X-Uatu-Page-Origin. The proxy replaces Origin with the child's loopback
  // one, so the hub is where that address is judged — by the rule the
  // WebSocket upgrade is refused by — and a foreign one gets the 403 the
  // recovery turns into the origin notice, before the child is asked.
  test("a foreign asserted page origin on a proxied terminal inventory read is refused at the hub", async () => {
    const before = childRequests.length;
    const refused = await fetch(`${origin}/s/project/api/terminal/sessions`, {
      headers: { cookie, "X-Uatu-Page-Origin": "https://public.example" },
    });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "cross-origin request rejected" });
    expect(childRequests.length).toBe(before);

    const passed = await fetch(`${origin}/s/project/api/terminal/sessions`, {
      headers: { cookie, "X-Uatu-Page-Origin": origin },
    });
    // The fake child answers 404 to everything but its stream; what matters
    // is that a matching page origin let the read through to it.
    expect(passed.status).toBe(404);
    expect(childRequests.at(-1)).toBe("/s/project/api/terminal/sessions");
  });

  test("sign-out ends that session's live streams", async () => {
    const doomed = (await sessionStore.issue("t", "doomed device")).id;
    const stream = await openStream("ws=project", { cookie: `${hubCookieName(new URL(origin))}=${doomed}` });
    await stream.waitFor(r => r.hello !== null, "hello");
    const logout = await fetch(`${origin}/logout`, { method: "POST", headers: { cookie: `${hubCookieName(new URL(origin))}=${doomed}`, origin }, redirect: "manual" });
    expect(logout.status).toBe(303);
    await stream.waitFor(r => r.ended, "stream ended on sign-out");
  });
});
