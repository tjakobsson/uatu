import { afterEach, expect, test } from "bun:test";
import { request as httpRequest } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { connect, createServer as createNetServer, type AddressInfo, type Socket as NetSocket } from "node:net";
import path from "node:path";
import os from "node:os";
import type { Server } from "bun";
import { createClientBackpressureWait, startMediaHttpBoundary, type MediaHttpBoundary } from "./media-http-boundary";
import { EventEmitter } from "node:events";
import { bodyAfterHead, expectRefusedConnectionNotReused, maskedTextFrame, openRawHttpConnection, websocketUpgradeRequest } from "../../tests/raw-http-connection";
import { MetricsRegistry } from "../debug/metrics";
import { ACCEPTED_101, capturePrivateConnections, refusalWithBody, PeakMetrics, startPrivateListenerBoundary, upgradeGauges, type PrivateAnswer } from "../../tests/private-listener-boundary";

const disposals: (() => unknown | Promise<unknown>)[] = [];
/** What fixture WebSockets saw, in order: `message:<text>` and `close`. */
const webSocketEvents: string[] = [];
afterEach(async () => { for (const dispose of disposals.splice(0).reverse()) await dispose(); });
type Dispatch = (request: Request, server: Server<{ context: string }>) => Response | undefined | Promise<Response | undefined>;
function fixture(dispatch: Dispatch, tls?: { cert: Buffer; key: Buffer }, metrics?: MetricsRegistry) {
  let boundary: MediaHttpBoundary<Server<{ context: string }>> | undefined;
  const inner = Bun.serve<{ context: string }>({ hostname: "127.0.0.1", port: 0, idleTimeout: 0,
    fetch: (request, server) => dispatch(boundary?.normalizeRequest(request) ?? request, boundary?.server ?? server),
    websocket: { open(socket) { socket.send(socket.data.context); },
      message(socket, value) { webSocketEvents.push(`message:${String(value)}`); socket.send(value); },
      close() { webSocketEvents.push("close"); } },
  });
  boundary = startMediaHttpBoundary({ server: inner, hostname: "127.0.0.1", port: 0, tls, metrics,
    isMediaRequest: request => new URL(request.url).pathname === "/api/media", fetch: dispatch,
  });
  disposals.push(() => boundary!.server.stop(true));
  return { ...boundary, inner };
}
async function until(check: () => boolean) {
  const end = Date.now() + 4000;
  while (!check()) { if (Date.now() > end) throw new Error("boundary condition timed out"); await Bun.sleep(5); }
}

test("only GET/HEAD media use Node framing, with the same dispatch and public facade", async () => {
  const observed: string[] = [];
  const app = fixture((request, server) => {
    observed.push(`${request.method}:${server.port}:${new URL(request.url).port}`);
    return new Response(request.method === "HEAD" ? null : new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(4096)); controller.close(); } }), {
      status: request.method === "POST" ? 201 : 200, headers: { "content-length": "4096", "x-public-port": String(server.port) },
    });
  });
  await app.ready;
  expect(app.server.port).not.toBe(app.inner.port);
  for (const method of ["GET", "HEAD"]) {
    const response = await fetch(new URL("/api/media", app.server.url), { method });
    expect(response.status).toBe(200); expect(response.headers.get("content-length")).toBe("4096");
    expect((await response.arrayBuffer()).byteLength).toBe(method === "HEAD" ? 0 : 4096);
  }
  const post = await fetch(new URL("/api/media", app.server.url), { method: "POST" });
  expect(post.status).toBe(201); expect((await post.arrayBuffer()).byteLength).toBe(4096);
  expect(observed.every(value => value.split(":")[1] === String(app.server.port) && value.split(":")[2] === String(app.server.port))).toBe(true);
});

test("normal and media requests retain Host/Origin/cookies, streamed bodies and genuine client IP despite forged headers", async () => {
  const app = fixture(async (request, server) => Response.json({ url: request.url, peer: server.requestIP(request),
    host: request.headers.get("host"), origin: request.headers.get("origin"), cookie: request.headers.get("cookie"),
    forwarded: request.headers.get("x-forwarded-for"), body: request.method === "POST" ? await request.text() : null }));
  await app.ready;
  const call = (pathname: string, method = "GET") => new Promise<any>((resolve, reject) => {
    let clientPort = 0;
    const request = httpRequest({ hostname: "127.0.0.1", port: app.server.port, method, path: pathname,
      headers: { host: `example.test:${app.server.port}`, origin: `http://example.test:${app.server.port}`, cookie: "session=actual",
        "x-forwarded-for": "203.0.113.55", forwarded: "for=203.0.113.56", "x-uatu-client-ip": "203.0.113.57" } }, response => {
      const parts: Buffer[] = []; response.on("data", data => parts.push(data)); response.on("end", () => resolve({ ...JSON.parse(Buffer.concat(parts).toString()), clientPort }));
    });
    request.on("socket", socket => {
      const capture = () => { clientPort = socket.localPort!; };
      if (socket.connecting) socket.once("connect", capture); else capture();
    });
    request.on("error", reject); if (method === "POST") { request.write("first "); request.write("second"); } request.end();
  });
  for (const [pathname, method] of [["/ordinary?x=1", "POST"], ["/api/media?x=2", "GET"]]) {
    const value = await call(pathname!, method);
    expect(value.url).toBe(`http://example.test:${app.server.port}${pathname}`);
    expect(value.peer.address).toBe("127.0.0.1"); expect(value.peer.port).toBe(value.clientPort);
    expect(value.host).toBe(`example.test:${app.server.port}`); expect(value.origin).toBe(`http://example.test:${app.server.port}`);
    expect(value.cookie).toBe("session=actual"); expect(value.forwarded).toBe("203.0.113.55");
    expect(value.body).toBe(method === "POST" ? "first second" : null);
  }
});

test("SSE remains incremental and WebSocket upgrades keep Bun handlers and public context", async () => {
  let events!: ReadableStreamDefaultController<Uint8Array>, cancelled = false;
  const app = fixture((request, server) => {
    const url = new URL(request.url);
    if (url.pathname === "/socket") {
      if (server.upgrade(request, { data: { context: `${request.url}|${server.requestIP(request)?.address}` } })) return;
      return new Response(null, { status: 400 });
    }
    if (url.pathname === "/events") return new Response(new ReadableStream<Uint8Array>({
      start(controller) { events = controller; controller.enqueue(new TextEncoder().encode(": ready\n\n")); },
      cancel() { cancelled = true; },
    }), { headers: { "content-type": "text/event-stream" } });
    return new Response("status");
  });
  await app.ready;
  const abort = new AbortController();
  const stream = await fetch(new URL("/events", app.server.url), { signal: abort.signal });
  const reader = stream.body!.getReader(); expect(new TextDecoder().decode((await reader.read()).value)).toBe(": ready\n\n");
  expect(await (await fetch(new URL("/status", app.server.url))).text()).toBe("status");
  events.enqueue(new TextEncoder().encode("data: second\n\n"));
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: second\n\n");
  const messages: string[] = [];
  const url = new URL("/socket", app.server.url); url.protocol = "ws:";
  const socket = new WebSocket(url);
  socket.onmessage = event => messages.push(String(event.data));
  await until(() => messages.length === 1);
  expect(messages[0]).toBe(`${new URL("/socket", app.server.url)}|127.0.0.1`);
  socket.send("echo"); await until(() => messages.length === 2); expect(messages[1]).toBe("echo");
  socket.close(); abort.abort(); await reader.cancel().catch(() => {}); await until(() => cancelled);
});

test("graceful stop drains a media response; force stop aborts a pending reader and can escalate graceful stop", async () => {
  for (const force of [false, true]) {
    const gate = Promise.withResolvers<void>();
    let aborted = false;
    const app = fixture(request => {
      request.signal.addEventListener("abort", () => { aborted = true; gate.resolve(); });
      let pulls = 0;
      return new Response(new ReadableStream({ async pull(controller) {
        if (pulls++) { await gate.promise; if (aborted) { controller.error(new Error("aborted")); return; } controller.enqueue(new Uint8Array(4096)); controller.close(); }
        else controller.enqueue(new Uint8Array(4096));
      } }, { highWaterMark: 0 }), { headers: { "content-length": "8192" } });
    });
    await app.ready;
    const response = await fetch(new URL("/api/media", app.server.url)); const reader = response.body!.getReader();
    expect((await reader.read()).value!.byteLength).toBe(4096);
    let stopped = false;
    const closing = app.server.stop(false).then(() => { stopped = true; });
    expect(stopped).toBe(false);
    if (force) {
      const killed = app.server.stop(true);
      await expect(reader.read()).rejects.toThrow(); await killed; expect(aborted).toBe(true);
    } else {
      gate.resolve(); let rest = 0; for (;;) { const next = await reader.read(); if (next.done) break; rest += next.value.byteLength; }
      expect(rest).toBe(4096);
    }
    await closing; expect(stopped).toBe(true);
  }
});

test("downstream abort cancels a pending body reader even when its producer does not observe the request signal", async () => {
  const gate = Promise.withResolvers<void>(); let cancelled = false;
  const app = fixture(() => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(65536)); },
    pull() { return gate.promise; },
    cancel() { cancelled = true; gate.resolve(); },
  }, { highWaterMark: 0 }), { headers: { "content-length": String(64 * 1024 * 1024) } }));
  await app.ready;
  const abort = new AbortController();
  const response = await fetch(new URL("/api/media", app.server.url), { signal: abort.signal });
  await response.body!.getReader().read(); abort.abort();
  await until(() => cancelled && app.server.pendingRequests === 0);
  expect(cancelled).toBe(true);
});

test("TLS termination retains public HTTPS URL, Origin, cookies and peer for both dispatch paths", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "uatu-media-boundary-tls-"));
  disposals.push(() => rm(directory, { recursive: true, force: true }));
  const key = path.join(directory, "key.pem"), cert = path.join(directory, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-keyout", key, "-out", cert, "-days", "1", "-nodes", "-subj", "/CN=localhost"], { stdio: "ignore" });
  const app = fixture((request, server) => {
    if (new URL(request.url).pathname === "/socket") {
      if (server.upgrade(request, { data: { context: request.url } })) return;
      return new Response(null, { status: 400 });
    }
    return Response.json({ url: request.url, origin: request.headers.get("origin"), cookie: request.headers.get("cookie"), peer: server.requestIP(request)?.address });
  },
    { key: await readFile(key), cert: await readFile(cert) });
  await app.ready;
  for (const pathname of ["/ordinary", "/api/media"]) {
    const response = await fetch(new URL(pathname, app.server.url), { tls: { rejectUnauthorized: false }, headers: { origin: app.server.url.origin, cookie: "session=secure" } });
    expect(await response.json()).toEqual({ url: new URL(pathname, app.server.url).href, origin: app.server.url.origin, cookie: "session=secure", peer: "127.0.0.1" });
  }
  const address = new URL("/socket", app.server.url); address.protocol = "wss:";
  // lib.dom omits Bun's supported client TLS options.
  const socket = new WebSocket(address, { tls: { rejectUnauthorized: false } } as never);
  let message: string | undefined; socket.onmessage = event => { message = String(event.data); };
  await until(() => message !== undefined); expect(message).toBe(new URL("/socket", app.server.url).href); socket.close();
});

test("reload and fetch remain Bun-compatible through the public facade", async () => {
  const app = fixture(() => new Response("before")); await app.ready;
  app.server.reload({ fetch(request, server) { return new Response(`${new URL(request.url).port}:${server.port}:after`); } });
  expect(await (await fetch(app.server.url)).text()).toBe(`${app.server.port}:${app.server.port}:after`);
  expect(await (await fetch(new URL("/api/media", app.server.url))).text()).toBe(`${app.server.port}:${app.server.port}:after`);
  expect(await (await app.server.fetch(new Request(app.server.url))).text()).toBe(`${app.server.port}:${app.server.port}:after`);
  app.server.reload({ routes: { "/api/media": { GET: (request, server) => new Response(`route:${new URL(request.url).port}:${server.port}`) } } });
  expect(await (await fetch(new URL("/api/media", app.server.url))).text()).toBe(`route:${app.server.port}:${app.server.port}`);
  app.server.reload({ routes: {} });
  expect(await (await fetch(new URL("/api/media", app.server.url))).text()).toBe(`${app.server.port}:${app.server.port}:after`);
});

test("force stop releases an upgraded connection and both listeners", async () => {
  const app = fixture((request, server) => server.upgrade(request, { data: { context: "ready" } }) ? undefined : new Response(null, { status: 400 }));
  await app.ready;
  const address = new URL("/socket", app.server.url); address.protocol = "ws:";
  const socket = new WebSocket(address); let opened = false, closed = false;
  socket.onmessage = () => { opened = true; }; socket.onclose = () => { closed = true; };
  await until(() => opened); await app.server.stop(true); await until(() => closed);
  await expect(fetch(app.server.url)).rejects.toThrow(); await expect(fetch(app.inner.url)).rejects.toThrow();
});

test("a public bind failure releases the already-created private Bun listener", async () => {
  const occupying = fixture(() => new Response("occupied")); await occupying.ready;
  const inner = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("private") });
  const privateUrl = new URL(inner.url);
  try {
    expect(() => startMediaHttpBoundary({ server: inner, hostname: "127.0.0.1", port: occupying.server.port!,
      isMediaRequest: () => false, fetch: () => new Response("unused") })).toThrow();
    await until(() => inner.pendingRequests === 0);
    await expect(fetch(privateUrl)).rejects.toThrow();
  } finally { await inner.stop(true); }
});

test("invalid public TLS configuration releases the private Bun listener", async () => {
  const inner = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("private") });
  const privateUrl = new URL(inner.url);
  try {
    expect(() => startMediaHttpBoundary({ server: inner, hostname: "127.0.0.1", port: 0,
      tls: { cert: "not a certificate", key: "not a key" }, isMediaRequest: () => false, fetch: () => new Response("unused") })).toThrow();
    await expect(fetch(privateUrl)).rejects.toThrow();
  } finally { await inner.stop(true); }
});

test("graceful shutdown retains a public request whose private connection has not yet completed", async () => {
  const inner = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("accepted before stop") });
  let boundary!: MediaHttpBoundary<typeof inner>;
  let closing: Promise<void> | undefined;
  boundary = startMediaHttpBoundary({ server: inner, hostname: "127.0.0.1", port: 0,
    isMediaRequest: () => { queueMicrotask(() => { closing = boundary.server.stop(false); }); return false; },
    fetch: () => new Response("unused"),
  });
  disposals.push(() => boundary.server.stop(true)); await boundary.ready;
  const response = await fetch(boundary.server.url);
  expect(await response.text()).toBe("accepted before stop"); await closing;
});

// A dispatch that refuses `/refused` and `/stream` upgrades (the latter with an
// open-ended body, answered once `releaseStreamResponse` is called), accepts `/socket`,
// and records any request that carries `X-After-Handshake`, which only bytes
// sent after a handshake carry.
function upgradeFixture() {
  const release = Promise.withResolvers<void>();
  const seen = { afterHandshake: 0, streamRequested: false, streamAborted: false, streamCancelled: false };
  const metrics = new PeakMetrics();
  const app = fixture(async (request, server) => {
    if (request.headers.has("x-after-handshake")) seen.afterHandshake++;
    const { pathname } = new URL(request.url);
    if (pathname === "/socket" && server.upgrade(request, { data: { context: "open" } })) return;
    if (pathname === "/stream") {
      seen.streamRequested = true;
      request.signal.addEventListener("abort", () => { seen.streamAborted = true; });
      await release.promise;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode(": open\n\n")); },
        cancel() { seen.streamCancelled = true; },
      }), { headers: { "content-type": "text/event-stream" } });
    }
    return pathname === "/refused" ? new Response(`refused ${pathname}`, { status: 404 }) : new Response(`served ${pathname}`);
  }, undefined, metrics);
  return { ...app, seen, releaseStreamResponse: release.resolve, ...upgradeGauges(metrics), host: `127.0.0.1:${app.server.port}` };
}
/** The boundary over a raw private listener (tests/private-listener-boundary.ts). */
const privateListenerBoundary = (answerWith: PrivateAnswer = "refuseAndClose",
  boundaryOptions?: Parameters<typeof startPrivateListenerBoundary>[2]) =>
  startPrivateListenerBoundary(answerWith, dispose => disposals.push(dispose), boundaryOptions);
/** Starts a graceful stop; the returned wait requires it to finish within
 * the usual wait. */
function startGracefulStop(server: { stop: (force?: boolean) => Promise<void> }) {
  let stopped = false;
  const stopping = server.stop(false).then(() => { stopped = true; });
  return async () => { await until(() => stopped); await stopping; };
}
const stopGracefully = (server: { stop: (force?: boolean) => Promise<void> }) => startGracefulStop(server)();
function openConnectionWithTeardown(app: { server: { port?: number } }, options?: { allowHalfOpen?: boolean }) {
  const connection = openRawHttpConnection(app.server.port!, options);
  disposals.push(() => connection.socket.destroy());
  return connection;
}
const afterHandshakeRequest = (host: string) => `GET /status HTTP/1.1\r\nHost: ${host}\r\nX-After-Handshake: 1\r\n\r\n`;
/** An h2c upgrade request; `framing` holds any body-framing header lines. */
const h2cUpgradeRequest = (method: string, target: string, host: string, framing = "", body = "") =>
  `${method} ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\n`
  + `HTTP2-Settings: AAMAAABkAAQAAP__\r\n${framing}\r\n${body}`;
/** The connection got a 400 marked `Connection: close`, then closed, and no
 * private connection was opened. */
async function expectClosedWith400(connection: ReturnType<typeof openRawHttpConnection>, app: { wire: { connections: number } }) {
  await until(() => connection.closed());
  expect(connection.contentLengthResponse()?.status).toBe(400);
  expect(connection.contentLengthResponse()?.head).toMatch(/^connection: close$/im);
  expect(app.wire.connections).toBe(0);
}
/** A `/socket` handshake with one masked text frame behind it, for one write. */
const handshakeWithFrame = (host: string, text: string) => Buffer.concat([Buffer.from(websocketUpgradeRequest("/socket", host)), maskedTextFrame(text)]);

// Refusal and reuse.

test("a refused upgrade closes the browser's connection instead of capturing its next request", async () => {
  const app = upgradeFixture(); await app.ready;
  const connection = openConnectionWithTeardown(app, { allowHalfOpen: true });
  connection.socket.write(websocketUpgradeRequest("/refused", app.host));
  await until(() => connection.contentLengthResponse() !== undefined);
  expect(connection.contentLengthResponse()?.status).toBe(404);
  expect(connection.contentLengthResponse()?.body).toBe("refused /refused");
  // WebKit reuses the connection for its next fetch. That request is never
  // forwarded; the closed connection tells the browser to retry elsewhere.
  await expectRefusedConnectionNotReused(connection, afterHandshakeRequest(app.host), until);
  expect(app.seen.afterHandshake).toBe(0);
});

test("bytes sent with a refused handshake never reach the private listener, whatever the protocol", async () => {
  const app = upgradeFixture(); await app.ready;
  for (const handshake of [websocketUpgradeRequest("/refused", app.host), h2cUpgradeRequest("GET", "/refused", app.host)]) {
    const connection = openConnectionWithTeardown(app);
    // One write, so the follow-up request reaches the boundary with the upgrade.
    connection.socket.write(handshake + afterHandshakeRequest(app.host));
    await until(() => connection.closed());
    expect(connection.contentLengthResponse()?.head).toMatch(/^connection: close$/im);
    expect(connection.contentLengthResponse()?.body).toBe("refused /refused");
    expect(connection.received()).not.toContain("served");
    expect(app.seen.afterHandshake).toBe(0);
  }
});

test("a refused upgrade sends the private listener only its own request", async () => {
  // A raw private listener shows the wire itself: the boundary must not rely
  // on Bun ignoring bytes that follow a `Connection: close` request.
  const app = await privateListenerBoundary(); app.wire.answer();
  const connection = openConnectionWithTeardown(app);
  connection.socket.write(websocketUpgradeRequest("/refused", app.host) + afterHandshakeRequest(app.host));
  await until(() => connection.closed() && app.wire.closed);
  expect(connection.contentLengthResponse()?.body).toBe("refused");
  expect(app.wire.received).toStartWith("GET /refused HTTP/1.1\r\n");
  expect(app.afterRequest()).toBe("");
});

test("bytes written while a refused upgrade's answer is pending never reach the private listener", async () => {
  const app = await privateListenerBoundary();
  const connection = openConnectionWithTeardown(app);
  connection.socket.write(websocketUpgradeRequest("/refused", app.host));
  await until(() => app.wire.requested);
  const followUp = afterHandshakeRequest(app.host);
  connection.socket.write(followUp);
  await until(() => app.heldBytes() === followUp.length); // the boundary has read it
  app.wire.answer();
  await until(() => connection.closed() && app.wire.closed);
  expect(connection.contentLengthResponse()?.body).toBe("refused");
  expect(app.afterRequest()).toBe("");
  expect(app.heldBytes()).toBe(0);
});

test("an upgrade request with a body is refused before it reaches the application", async () => {
  for (const [framing, body] of [["Content-Length: 5\r\n", "hello"], ["Transfer-Encoding: chunked\r\n", "5\r\nhello\r\n0\r\n\r\n"]] as const) {
    const app = await privateListenerBoundary();
    const connection = openConnectionWithTeardown(app);
    connection.socket.write(h2cUpgradeRequest("POST", "/state", app.host, framing, body));
    await expectClosedWith400(connection, app);
  }
});

test("an upgrade request whose Content-Length is zero, however spelled, is relayed", async () => {
  for (const length of ["0", "00"]) {
    const app = await privateListenerBoundary(); app.wire.answer();
    const connection = openConnectionWithTeardown(app);
    connection.socket.write(websocketUpgradeRequest("/refused", app.host, { "Content-Length": length }));
    await until(() => connection.closed() && app.wire.closed);
    expect(app.wire.received).toContain(`Content-Length: ${length}\r\n`);
    expect(connection.contentLengthResponse()?.body).toBe("refused");
  }
});

test("an upgrade request with duplicate or non-numeric Content-Length gets a 400 and no private connection", async () => {
  // Duplicates reach the boundary, whose 400 carries `Content-Length: 0`; a
  // non-numeric value is refused earlier by the public HTTP parser, whose 400
  // has no Content-Length. Both say `Connection: close` and then close.
  for (const [framing, boundaryAnswers] of [["Content-Length: 0\r\nContent-Length: 0\r\n", true],
    ["Content-Length: 5\r\nContent-Length: 5\r\n", true], ["Content-Length: abc\r\n", false]] as const) {
    const app = await privateListenerBoundary();
    const connection = openConnectionWithTeardown(app);
    connection.socket.write(h2cUpgradeRequest("GET", "/refused", app.host, framing));
    await expectClosedWith400(connection, app);
    if (boundaryAnswers) expect(connection.contentLengthResponse()?.head).toMatch(/^content-length: 0$/im);
    else expect(connection.contentLengthResponse()?.head).not.toMatch(/^content-length:/im);
  }
});

test("a Host that forms no URL closes the connection without opening a private one", async () => {
  const app = await privateListenerBoundary();
  const connection = openConnectionWithTeardown(app);
  connection.socket.write(websocketUpgradeRequest("/refused", "["));
  await until(() => connection.closed());
  expect(app.wire.connections).toBe(0);
});

test("held input up to the limit is kept, and one byte more closes the connection", async () => {
  const app = upgradeFixture(); await app.ready;
  const kept = openConnectionWithTeardown(app);
  kept.socket.write(websocketUpgradeRequest("/stream", app.host));
  await until(() => app.seen.streamRequested);
  kept.socket.write(Buffer.alloc(64 * 1024));
  await until(() => app.heldBytes() === 64 * 1024);
  expect(kept.closed()).toBe(false); expect(app.seen.streamAborted).toBe(false);
  kept.socket.write(Buffer.alloc(1));
  await until(() => kept.closed() && app.seen.streamAborted);
  expect(kept.received()).toBe("");
  expect(app.heldBytes()).toBe(0);
  expect(app.peakHeldBytes()).toBe(64 * 1024);
});

test("bytes past the limit sent with the handshake close the connection without holding them", async () => {
  const app = upgradeFixture(); await app.ready;
  const connection = openConnectionWithTeardown(app);
  connection.socket.write(Buffer.concat([Buffer.from(websocketUpgradeRequest("/stream", app.host)), Buffer.alloc(64 * 1024 + 1)]));
  await until(() => connection.closed());
  expect(connection.received()).toBe("");
  expect(app.peakHeldBytes()).toBeLessThanOrEqual(64 * 1024);
});

test("held input past the limit closes the connection, so its EOF cannot wait behind unread bytes", async () => {
  const app = upgradeFixture(); await app.ready;
  const connection = openConnectionWithTeardown(app, { allowHalfOpen: true });
  connection.socket.write(websocketUpgradeRequest("/stream", app.host));
  await until(() => app.seen.streamRequested);
  // Far past the limit and the socket buffers, so an EOF behind unread
  // bytes would never surface if the boundary stopped reading.
  connection.socket.end(Buffer.alloc(8 * 1024 * 1024));
  await until(() => connection.closed() && app.seen.streamAborted);
  expect(connection.received()).toBe("");
});

// A refused answer ends where its framing says, even if the application
// keeps its connection open.


test("a refused answer without a body or with a Content-Length ends the connection at its end", async () => {
  for (const answer of ["HTTP/1.1 404 Not Found\r\nContent-Length: 7\r\n\r\nrefused",
    "HTTP/1.1 204 No Content\r\n\r\n", "HTTP/1.1 304 Not Modified\r\n\r\n"]) {
    const app = await privateListenerBoundary(socket => socket.write(answer)); app.wire.answer();
    const connection = openConnectionWithTeardown(app);
    connection.socket.write(websocketUpgradeRequest("/refused", app.host));
    await until(() => connection.closed() && app.wire.ended);
    const [status, body] = [answer.slice(9, 12), bodyAfterHead(answer)];
    expect(connection.received()).toStartWith(`HTTP/1.1 ${status}`);
    expect(connection.received()).toMatch(/^connection: close\r$/im);
    expect(bodyAfterHead(connection.received())).toBe(body);
  }
});

test("a chunked refused answer, split across writes, ends the connection after its trailers", async () => {
  let privateSide!: NetSocket;
  const app = await privateListenerBoundary(socket => { privateSide = socket; }); app.wire.answer();
  const connection = openConnectionWithTeardown(app);
  connection.socket.write(websocketUpgradeRequest("/refused", app.host));
  await until(() => privateSide !== undefined);
  const body = ["5;name=value\r\nhel", "lo\r\n6\r\n wor", "ld\r\n0\r\nX-Trail", "er: done\r\n", "\r\n"];
  privateSide.write("HTTP/1.1 404 Not Found\r\nTransfer-Encoding: chunked\r\n\r\n");
  for (const piece of body) {
    expect(connection.closed()).toBe(false);
    privateSide.write(piece);
    await until(() => connection.received().endsWith(piece));
  }
  await until(() => connection.closed() && app.wire.ended);
  expect(connection.received()).toMatch(/^transfer-encoding: chunked\r$/im);
  expect(bodyAfterHead(connection.received())).toBe(body.join(""));
});


/** A client that keeps its side open, reads nothing yet, and asks `app` for
 * an upgrade the application will refuse. */
function pausedClientOfRefusedUpgrade(app: { server: { port?: number }; host: string }) {
  const connection = openConnectionWithTeardown(app, { allowHalfOpen: true });
  connection.socket.pause();
  connection.socket.write(websocketUpgradeRequest("/refused", app.host));
  return connection;
}

/** A refusal with a `body` of Content-Length framing, sent whole by the
 * application, to a client that keeps its side open and reads nothing yet. */
async function refusalToPausedClient(body: string) {
  const app = await privateListenerBoundary(socket => socket.write(refusalWithBody(body)));
  app.wire.answer();
  const connection = pausedClientOfRefusedUpgrade(app);
  return { app, connection };
}

test("a complete refused answer releases the application at once, and a client that reads later still gets all of it", async () => {
  const body = "x".repeat(64 * 1024);
  const { app, connection } = await refusalToPausedClient(body);
  // The boundary has seen the whole answer and closed the private side
  // while the client has read none of it.
  await until(() => app.wire.ended);
  expect(connection.received()).toBe("");
  connection.socket.resume();
  await until(() => connection.ended());
  expect(connection.contentLengthResponse()?.body).toBe(body);
  // The boundary lingers, discarding what the client still sends, and closes
  // once the client ends its side.
  connection.socket.write("after the answer");
  connection.socket.end();
  await until(() => connection.closed());
});

/** A chunked refusal with `body`, sent whole by an application that keeps its
 * connection open, ends both connections and reaches the client unchanged. */
async function expectChunkedRefusalEnds(body: string) {
  const app = await privateListenerBoundary(socket => socket.write(`HTTP/1.1 404 Not Found\r\nTransfer-Encoding: chunked\r\n\r\n${body}`));
  app.wire.answer();
  const connection = openConnectionWithTeardown(app);
  connection.socket.write(websocketUpgradeRequest("/refused", app.host));
  await until(() => connection.closed() && app.wire.ended);
  expect(bodyAfterHead(connection.received())).toBe(body);
}

test("a chunked refused answer with an extension and a trailer over 16 KiB still ends the connection", async () => {
  const long = "v".repeat(20 * 1024);
  await expectChunkedRefusalEnds(`5;name=${long}\r\nhello\r\n0\r\nX-Trailer: ${long}\r\n\r\n`);
});

test("a client that does not read makes the boundary pause the application side until it does", async () => {
  const body = "x".repeat(8 * 1024 * 1024);
  const { app, connection } = await refusalToPausedClient(body);
  await until(() => app.backpressure() === 1);
  expect(app.wire.ended).toBe(false);
  connection.socket.resume();
  await until(() => connection.ended() && app.wire.ended);
  expect(connection.contentLengthResponse()?.body.length).toBe(body.length);
  expect(app.backpressure()).toBe(0);
});

test("a zero-padded last chunk still ends a chunked refused answer", async () => {
  await expectChunkedRefusalEnds(`5\r\nhello\r\n${"0".repeat(17)}\r\n\r\n`);
});

test("a refused HEAD upgrade ends after the answer's headers, whatever its Content-Length", async () => {
  const app = await privateListenerBoundary(socket => socket.write("HTTP/1.1 404 Not Found\r\nContent-Length: 7\r\n\r\n"));
  app.wire.answer();
  const connection = openConnectionWithTeardown(app);
  connection.socket.write(websocketUpgradeRequest("/refused", app.host).replace(/^GET/, "HEAD"));
  await until(() => connection.closed() && app.wire.ended);
  expect(app.wire.received).toStartWith("HEAD /refused HTTP/1.1\r\n");
  expect(connection.received()).toStartWith("HTTP/1.1 404");
  expect(bodyAfterHead(connection.received())).toBe("");
});

test("a refused answer without framing is relayed whole and ends when the application closes", async () => {
  let privateSide!: NetSocket;
  const app = await privateListenerBoundary(socket => { privateSide = socket; socket.write("HTTP/1.1 404 Not Found\r\n\r\nfirst "); });
  app.wire.answer();
  const connection = openConnectionWithTeardown(app);
  connection.socket.write(websocketUpgradeRequest("/refused", app.host));
  await until(() => connection.received().endsWith("first "));
  expect(connection.closed()).toBe(false);
  privateSide.end("second");
  await until(() => connection.closed());
  expect(connection.received()).toMatch(/^connection: close\r$/im);
  expect(bodyAfterHead(connection.received())).toBe("first second");
});

/** A refused answer the private listener sends whole while keeping its
 * connection open, which a test closes later through `privateSide`. */
async function refusedAnswerThatStaysOpen(answer: string, options?: { allowHalfOpen?: boolean }) {
  let privateSide: NetSocket | undefined;
  const app = await privateListenerBoundary(socket => { privateSide = socket; socket.write(answer, "latin1"); }); app.wire.answer();
  const connection = openConnectionWithTeardown(app, options);
  connection.socket.write(websocketUpgradeRequest("/refused", app.host));
  await until(() => privateSide !== undefined && connection.received().length > 0);
  return { app, connection, privateSide: privateSide! };
}

/** A refusal the application sends and keeps open until the client has
 * received up to `tail`; `whileOpen` runs then, before the application
 * closes and the connection with it. */
async function refusalRelayedUntilApplicationCloses(answer: string, tail: string,
  whileOpen?: (connection: ReturnType<typeof openRawHttpConnection>) => void) {
  const { app, connection, privateSide } = await refusedAnswerThatStaysOpen(answer);
  await until(() => connection.received().endsWith(tail));
  whileOpen?.(connection);
  privateSide.end();
  await until(() => connection.closed());
  return { app, connection };
}

test("an answer framing the boundary does not trust ends only when the application closes", async () => {
  const cases = [
    // Bare LF line ends, and a chunk-size suffix that is not an extension.
    ["chunked, bare LF", "Transfer-Encoding: chunked\r\n\r\n5\nhello\n0\n\n"],
    ["chunked, garbage after the size", "Transfer-Encoding: chunked\r\n\r\n5 junk\r\nhello\r\n0\r\n\r\n"],
    // Beyond the exact bounds: 14 significant hex digits, 16 decimal digits.
    ["chunked, oversized chunk", "Transfer-Encoding: chunked\r\n\r\n0001000000000000a\r\nhello\r\n0\r\n\r\n"],
    ["oversized Content-Length", "Content-Length: 0001000000000000000\r\n\r\nhello"],
    // A no-break space is not HTTP whitespace, so this length is invalid.
    ["Content-Length with a no-break space", "Content-Length: 5\u00a0\r\n\r\nhello world"],
  ];
  for (const [name, rest] of cases) {
    const answer = `HTTP/1.1 404 Not Found\r\n${rest}`;
    const { app, connection, privateSide } = await refusedAnswerThatStaysOpen(answer);
    await until(() => connection.received().endsWith(bodyAfterHead(answer)));
    expect({ name, closed: connection.closed(), privateEnded: app.wire.ended }).toEqual({ name, closed: false, privateEnded: false });
    privateSide.end();
    await until(() => connection.closed());
  }
});

test("zero-padded chunk sizes and Content-Length values still frame the answer", async () => {
  for (const rest of ["Transfer-Encoding: chunked\r\n\r\n05 ;x=1\r\nhello\r\n0\r\n\r\n",
    "Content-Length: 000000000000000000005\r\n\r\nhello"]) {
    const { app, connection } = await refusedAnswerThatStaysOpen(`HTTP/1.1 404 Not Found\r\n${rest}`);
    await until(() => connection.closed() && app.wire.ended);
  }
});

test("an answer head that grows past the limit without ending closes both connections", async () => {
  let privateSide!: NetSocket;
  const app = await privateListenerBoundary(socket => { privateSide = socket; socket.write("HTTP/1.1 404 Not Found\r\n"); });
  app.wire.answer();
  const connection = openConnectionWithTeardown(app);
  connection.socket.write(websocketUpgradeRequest("/refused", app.host));
  await until(() => privateSide !== undefined);
  for (let i = 0; i < 70 && !connection.closed(); i++) privateSide.write(`X-Filler-${i}: ${"v".repeat(1000)}\r\n`);
  await until(() => connection.closed() && app.wire.ended);
  expect(connection.received()).toBe("");
});

test("an unfinished answer head never holds more than the limit", async () => {
  let privateSide!: NetSocket;
  const start = "HTTP/1.1 404 Not Found\r\nX-Filler: ";
  const app = await privateListenerBoundary(socket => { privateSide = socket; socket.write(start + "v".repeat(64 * 1024 - 10 - start.length)); });
  app.wire.answer();
  const connection = openConnectionWithTeardown(app);
  connection.socket.write(websocketUpgradeRequest("/refused", app.host));
  await until(() => app.answerHead() === 64 * 1024 - 10);
  privateSide.write("v".repeat(1000));
  await until(() => connection.closed() && app.wire.ended);
  expect(app.peakAnswerHead()).toBeLessThanOrEqual(64 * 1024);
  expect(app.answerHead()).toBe(0);
  expect(connection.received()).toBe("");
});

test("a complete answer head over the limit closes both connections", async () => {
  const head = `HTTP/1.1 404 Not Found\r\nX-Filler: ${"v".repeat(64 * 1024)}\r\n\r\nbody`;
  const app = await privateListenerBoundary(socket => socket.write(head)); app.wire.answer();
  const connection = openConnectionWithTeardown(app);
  connection.socket.write(websocketUpgradeRequest("/refused", app.host));
  await until(() => connection.closed() && app.wire.ended);
  expect(connection.received()).toBe("");
  expect(app.peakAnswerHead()).toBeLessThanOrEqual(64 * 1024);
});

test("a Connection line with a bare CR in its value is passed through untouched by the refusal rewrite", async () => {
  const { connection } = await refusalRelayedUntilApplicationCloses("HTTP/1.1 404 Not Found\r\nConnection: keep\ralive\r\n\r\nbody", "body", open => {
    // The line is malformed, so the answer is close-delimited, and it is kept.
    expect(open.closed()).toBe(false);
  });
  expect(connection.received()).toBe("HTTP/1.1 404 Not Found\r\nConnection: keep\ralive\r\nConnection: close\r\n\r\nbody");
});

test("a malformed 101 status line is relayed as a close-delimited refusal and never opens a tunnel", async () => {
  const { app, connection } = await refusalRelayedUntilApplicationCloses("HTTP/1.1 101 Switching\rProtocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nafter", "after", open => {
    open.socket.write("not tunnelled");
    expect(open.closed()).toBe(false);
  });
  expect(connection.received()).toBe("HTTP/1.1 101 Switching\rProtocols\r\nUpgrade: websocket\r\nConnection: close\r\n\r\nafter");
  expect(app.afterRequest()).toBe("");
});

test("a malformed status line shaped like a Connection field is kept by the refusal rewrite", async () => {
  const { connection } = await refusalRelayedUntilApplicationCloses("Connection: bogus\r\nX-A: 1\r\n\r\nbody", "body");
  expect(connection.received()).toBe("Connection: bogus\r\nX-A: 1\r\nConnection: close\r\n\r\nbody");
});

test("a malformed Connection line is passed through untouched by the refusal rewrite", async () => {
  const { connection } = await refusalRelayedUntilApplicationCloses("HTTP/1.1 404 Not Found\r\nConnection : keep-alive\r\nConnection: upgrade\r\n\r\nbody", "body");
  // The well-formed field is replaced; the malformed line, which already
  // makes the answer close-delimited, is left as it came.
  expect(connection.received()).toBe("HTTP/1.1 404 Not Found\r\nConnection : keep-alive\r\nConnection: close\r\n\r\nbody");
});

test("a folded Connection field is removed whole when the refusal is rewritten", async () => {
  const { connection } = await refusalRelayedUntilApplicationCloses("HTTP/1.1 404 Not Found\r\nConnection: keep-alive\r\n  , upgrade\r\nX-After: 1\r\n\r\nbody", "body");
  expect(connection.received()).toBe("HTTP/1.1 404 Not Found\r\nX-After: 1\r\nConnection: close\r\n\r\nbody");
});

test("a client that keeps sending gets the whole refusal, the boundary lingering instead of resetting", async () => {
  const body = "x".repeat(8 * 1024 * 1024);
  const app = await privateListenerBoundary(socket => socket.write(refusalWithBody(body)));
  app.wire.answer();
  const connection = openConnectionWithTeardown(app);
  const errors: string[] = [];
  connection.socket.on("error", error => errors.push((error as NodeJS.ErrnoException).code ?? String(error)));
  // WebKit-like reuse: more requests keep arriving on the refused connection.
  connection.socket.on("data", () => { if (!connection.socket.writableEnded) connection.socket.write(afterHandshakeRequest(app.host)); });
  connection.socket.write(websocketUpgradeRequest("/refused", app.host));
  await until(() => connection.closed());
  expect(errors).toEqual([]);
  expect(connection.contentLengthResponse()?.body.length).toBe(body.length);
  await stopGracefully(app.server);
});

// Retiring the client side: open -> draining -> lingering -> destroyed.

/** Keeps writing as a client would until the boundary's side is gone and a
 * write is reset: while the connection lingers, writes are discarded. */
const waitForClosureWhileWriting = (connection: ReturnType<typeof openRawHttpConnection>) =>
  until(() => { if (!connection.socket.destroyed) connection.socket.write("x"); return connection.closed(); });

const smallRefusal = refusalWithBody("refused");

/** Records the timers set until `stop`: the delay each asked for, and
 * whether it fired or was cleared. The real timers still run. */
function recordTimers() {
  const timers: { delay: number; fired: boolean; cleared: boolean; handle: unknown }[] = [];
  const realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((handler: (...args: unknown[]) => void, delay?: number, ...rest: unknown[]) => {
    const timer = { delay: delay ?? 0, fired: false, cleared: false, handle: undefined as unknown };
    timer.handle = realSetTimeout((...args: unknown[]) => { timer.fired = true; handler(...args); }, delay, ...rest);
    timers.push(timer); return timer.handle;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle: Parameters<typeof clearTimeout>[0]) => {
    for (const timer of timers) if (timer.handle === handle) timer.cleared = true;
    realClearTimeout(handle);
  }) as typeof clearTimeout;
  const stop = () => { globalThis.setTimeout = realSetTimeout; globalThis.clearTimeout = realClearTimeout; };
  disposals.push(stop);
  return { timers, delays: () => timers.map(timer => timer.delay), stop };
}

/** A refused upgrade from a client that keeps its side open, under the given
 * injected linger; resolves once the client has the whole refusal and the
 * boundary has armed its linger timer, which records the retirement
 * transition itself rather than a gauge the timer may already have reset.
 * Timers are still being recorded; the caller stops the recording. */
async function lingeringRefusal(upgradeLingerMs: number, expectedDelay: number) {
  const app = await privateListenerBoundary(socket => socket.write(smallRefusal), { upgradeLingerMs });
  app.wire.answer();
  const timers = recordTimers();
  const connection = openConnectionWithTeardown(app, { allowHalfOpen: true });
  connection.socket.write(websocketUpgradeRequest("/refused", app.host));
  await until(() => connection.ended() && timers.delays().includes(expectedDelay));
  expect(connection.contentLengthResponse()?.body).toBe("refused");
  expect(app.peakRetiring()).toBe(1);
  return { app, connection, timers, linger: timers.timers.find(timer => timer.delay === expectedDelay)! };
}

test("lingering: a longer injected linger is clamped to the default 2 seconds", async () => {
  const { timers } = await lingeringRefusal(60_000, 2000);
  timers.stop();
  expect(Math.max(...timers.delays())).toBe(2000);
});

test("lingering: graceful stop ends it at once, before the linger timer fires", async () => {
  // The application and the client both keep their sides open.
  const { app, connection, timers, linger } = await lingeringRefusal(60_000, 2000);
  await stopGracefully(app.server);
  timers.stop();
  // Stop destroyed the connection, which cleared the armed timer unfired.
  expect({ cleared: linger.cleared, fired: linger.fired }).toEqual({ cleared: true, fired: false });
  await waitForClosureWhileWriting(connection);
});

test("lingering: the linger timer destroys a connection whose client never ends it, within its bound", async () => {
  // A short injected linger keeps the bounds meaningful under load. The
  // linger asked for exactly the configured delay...
  const { connection, timers } = await lingeringRefusal(300, 300);
  timers.stop();
  // ...and the connection closes: writes are discarded while it lingers,
  // and reset once it is destroyed.
  await waitForClosureWhileWriting(connection);
});

/** A refusal the application starts with 8 MiB of a longer body, to a
 * client that reads nothing yet; resolves once the boundary has paused for
 * that client, with the application's socket for the test to reset. */
async function refusalQueuedForPausedClient(boundaryOptions?: Parameters<typeof startPrivateListenerBoundary>[2]) {
  const sent = 8 * 1024 * 1024;
  let privateSide!: NetSocket;
  const app = await privateListenerBoundary(socket => {
    privateSide = socket; socket.write(`HTTP/1.1 404 Not Found\r\nContent-Length: ${sent * 2}\r\n\r\n${"x".repeat(sent)}`);
  }, boundaryOptions);
  app.wire.answer();
  const connection = pausedClientOfRefusedUpgrade(app);
  await until(() => app.backpressure() === 1);
  return { app, connection, privateSide };
}

test("draining: a connection still draining when stop starts is destroyed once flushed, without lingering", async () => {
  // A linger no other timer uses, so arming it would show.
  const lingerMs = 1234;
  const timers = recordTimers();
  const { app, connection, privateSide } = await refusalQueuedForPausedClient({ upgradeLingerMs: lingerMs });
  privateSide.resetAndDestroy();
  await until(() => app.retiring() === 1);
  const stopped = startGracefulStop(app.server);
  connection.socket.resume();
  await until(() => connection.ended());
  expect(connection.received().length).toBe(app.answerBytes());
  await stopped();
  timers.stop();
  expect(timers.delays()).not.toContain(lingerMs);
  expect(app.retiring()).toBe(0);
});

test("accepted: an application that closes its tunnel retires a client that keeps its side open", async () => {
  const app = await privateListenerBoundary(socket => socket.end(`${ACCEPTED_101}last words`));
  app.wire.answer();
  const connection = openConnectionWithTeardown(app, { allowHalfOpen: true });
  connection.socket.write(websocketUpgradeRequest("/socket", app.host));
  await until(() => connection.ended());
  expect(bodyAfterHead(connection.received())).toBe("last words");
  await stopGracefully(app.server);
  connection.socket.write("after stop");
  await until(() => connection.closed());
});

/** Informational answers (128 large 103s) the application sends to a client
 * that reads nothing yet, until the boundary pauses for it. */
async function informationalFloodToPausedClient(boundaryOptions?: Parameters<typeof startPrivateListenerBoundary>[2]) {
  const hint = `HTTP/1.1 103 Early Hints\r\nLink: <${"l".repeat(60 * 1024)}>\r\n\r\n`;
  let privateSide!: NetSocket;
  const app = await privateListenerBoundary(socket => { privateSide = socket; for (let i = 0; i < 128; i++) socket.write(hint); }, boundaryOptions);
  app.wire.answer();
  const connection = pausedClientOfRefusedUpgrade(app);
  await until(() => app.backpressure() === 1);
  return { app, connection, privateSide };
}

test("pending: a failure with informational output queued drains it, discarding later client input", async () => {
  const { app, connection, privateSide } = await informationalFloodToPausedClient();
  privateSide.resetAndDestroy();
  await until(() => app.retiring() === 1);
  // More than the hold limit, sent once the boundary is retiring the client.
  connection.socket.write(Buffer.alloc(128 * 1024));
  connection.socket.resume();
  await until(() => connection.ended());
  expect(connection.received().length).toBe(app.answerBytes());
});

test("pending: a private error starts retirement at once, before its close, so later input is not held", async () => {
  const hint = `HTTP/1.1 103 Early Hints\r\nLink: <${"l".repeat(1024)}>\r\n\r\n`;
  const unfinishedHead = "HTTP/1.1 404 Not Found\r\nContent-Le";
  const privateConnections = capturePrivateConnections();
  const app = await privateListenerBoundary(socket => socket.write(`${hint}${unfinishedHead}`), { connectPrivate: privateConnections.connectPrivate });
  app.wire.answer();
  const connection = openConnectionWithTeardown(app, { allowHalfOpen: true });
  connection.socket.write(websocketUpgradeRequest("/refused", app.host));
  // Some input is held, so about 64 KiB more would pass the limit.
  connection.socket.write(Buffer.alloc(4 * 1024));
  await until(() => app.heldBytes() === 4 * 1024 && app.answerHead() === unfinishedHead.length && connection.received() === hint);
  // Drive the boundary's private socket: an error now, its close later.
  privateConnections.opened[0]!.emit("error", new Error("injected private error"));
  // Retiring has started, and what was held for an answer is released.
  expect(app.retiring()).toBe(1);
  expect(app.heldBytes()).toBe(0);
  connection.socket.write(Buffer.alloc(128 * 1024));
  // The boundary has read the late input and discarded it.
  await until(() => app.discardedBytes() >= 128 * 1024);
  expect(app.peakHeldBytes()).toBe(4 * 1024);
  expect(app.heldBytes()).toBe(0);
  // The unfinished head was relayed as it came, and the client side ended,
  // all before the private close.
  await until(() => connection.ended());
  expect(app.wire.ended).toBe(false);
  expect(connection.received()).toBe(`${hint}${unfinishedHead}`);
  privateConnections.opened[0]!.destroy();
  await until(() => app.wire.ended || app.wire.closed);
  expect(connection.received()).toBe(`${hint}${unfinishedHead}`);
});

test("the boundary's 400 for an upgrade with a body reaches a client that keeps sending its body", async () => {
  const app = await privateListenerBoundary();
  const connection = openConnectionWithTeardown(app);
  const errors: string[] = [];
  connection.socket.on("error", error => errors.push((error as NodeJS.ErrnoException).code ?? String(error)));
  const body = Buffer.alloc(8 * 1024 * 1024);
  connection.socket.write(h2cUpgradeRequest("POST", "/state", app.host, `Content-Length: ${body.length}\r\n`));
  connection.socket.write(body, () => connection.socket.end());
  await until(() => connection.closed());
  expect(errors).toEqual([]);
  expect(connection.contentLengthResponse()?.status).toBe(400);
  expect(app.wire.connections).toBe(0);
});

test("a reset of the private side still lets the client drain what was queued for it", async () => {
  const { app, connection, privateSide } = await refusalQueuedForPausedClient();
  privateSide.resetAndDestroy();
  await until(() => app.wire.closed);
  connection.socket.resume();
  await until(() => connection.ended());
  expect(connection.received().length).toBe(app.answerBytes());
});

test("an answer whose head never ends with CRLF CRLF is relayed as it came when the application closes", async () => {
  const answer = "HTTP/1.1 404 Not Found\nContent-Length: 5\n\nhello";
  const app = await privateListenerBoundary(socket => socket.end(answer)); app.wire.answer();
  const connection = openConnectionWithTeardown(app);
  connection.socket.write(websocketUpgradeRequest("/refused", app.host));
  await until(() => connection.closed());
  expect(connection.received()).toBe(answer);
  expect(app.answerHead()).toBe(0);
});

test("a client's EOF during retirement is not held or forwarded", async () => {
  // The private connection cannot be made: retiring starts at its error.
  const unused = createNetServer();
  await new Promise<void>(resolve => unused.listen(0, "127.0.0.1", resolve));
  const refusedPort = (unused.address() as AddressInfo).port;
  await new Promise(resolve => unused.close(resolve));
  const app = await privateListenerBoundary("refuseAndClose", { connectPrivate: () => connect({ host: "127.0.0.1", port: refusedPort }) });
  const connection = openConnectionWithTeardown(app, { allowHalfOpen: true });
  connection.socket.write(websocketUpgradeRequest("/refused", app.host));
  await until(() => connection.ended());
  connection.socket.end();
  await until(() => connection.closed());
  expect(app.peakHeldEnds()).toBe(0);
  expect(app.heldEnds()).toBe(0);
});

test("a client's EOF during retirement never reaches an application connection that is still open", async () => {
  // A private error starts retiring while the private connection stays
  // open, and the client reads nothing, so the boundary is still draining
  // (it does not linger and destroy) when the client's EOF arrives.
  const privateConnections = capturePrivateConnections();
  const boundaryEnds: string[] = [];
  const { app, connection } = await informationalFloodToPausedClient({ connectPrivate: options => {
    const socket = privateConnections.connectPrivate(options);
    const end = socket.end.bind(socket);
    socket.end = ((...args: Parameters<typeof socket.end>) => { boundaryEnds.push("end"); return end(...args); }) as typeof socket.end;
    return socket;
  } });
  const boundarySide = privateConnections.opened[0]!;
  // An EOF the application sees while the boundary's socket is still open
  // was forwarded, not caused by that socket's destruction.
  let eofWhileBoundaryOpen = false;
  app.applicationSockets()[0]!.on("end", () => { if (!boundarySide.destroyed) eofWhileBoundaryOpen = true; });
  boundarySide.emit("error", new Error("injected private error"));
  expect(app.retiring()).toBe(1);
  connection.socket.end("x");
  // The boundary reads (and discards) the client's input while it drains.
  await until(() => app.discardedBytes() >= 1);
  connection.socket.resume();
  await until(() => connection.closed() && (app.wire.ended || app.wire.closed));
  expect({ boundaryEnds, eofWhileBoundaryOpen, peakHeldEnds: app.peakHeldEnds() })
    .toEqual({ boundaryEnds: [], eofWhileBoundaryOpen: false, peakHeldEnds: 0 });
});

// Accepted upgrades.

/** A boundary whose application answers with `answer` to a client that is
 * paused until the handoff counts as waiting; records, where the boundary
 * starts relaying the tunnel, whether the private side was still paused and
 * the handoff still counted as waiting. */
async function observeTunnelStart(answer: string) {
  const tunnelStarts: { paused: boolean; waiting: number }[] = [];
  const privateConnections = capturePrivateConnections(socket => tunnelStarts.push({ paused: socket.isPaused(), waiting: app.backpressure() }));
  const app = await privateListenerBoundary(socket => socket.write(answer), { connectPrivate: privateConnections.connectPrivate });
  app.wire.answer();
  const connection = openConnectionWithTeardown(app);
  connection.socket.pause();
  connection.socket.write(websocketUpgradeRequest("/socket", app.host));
  await until(() => app.peakBackpressure() === 1);
  connection.socket.resume();
  return { app, connection, tunnelStarts };
}

/** A backpressure wait over fake sockets whose write callback and drain
 * the test fires itself, which the wire cannot do; records the pipes the
 * tunnel starts. */
function controlledHandoff() {
  const pipes: string[] = [];
  let writeCallback: ((error?: Error | null) => void) | undefined;
  const client = Object.assign(new EventEmitter(), {
    writableEnded: false, paused: false,
    pause() { this.paused = true; },
    write(_data: Buffer, callback: (error?: Error | null) => void) { writeCallback = callback; return false; },
    pipe() { pipes.push("client -> application"); },
  });
  const privateSide = { paused: false, pause() { this.paused = true; }, resume() { this.paused = false; }, pipe() { pipes.push("application -> client"); } };
  let gauge = 0;
  const wait = createClientBackpressureWait(client, privateSide, delta => { gauge += delta; });
  return {
    client, privateSide, pipes, wait, gauge: () => gauge,
    handOff: () => wait.writeHandoffThenTunnel(Buffer.from("HTTP/1.1 101 Switching Protocols\r\n\r\n")),
    /** Fires the handoff write's callback. */
    flushHandoff: () => writeCallback!(),
  };
}

test("the tunnel starts only once the 101 handoff's write callback has fired", () => {
  const handoff = controlledHandoff();
  handoff.handOff();
  expect({ pipes: handoff.pipes, paused: handoff.client.paused, gauge: handoff.gauge() }).toEqual({ pipes: [], paused: true, gauge: 1 });
  handoff.flushHandoff();
  expect({ pipes: handoff.pipes, gauge: handoff.gauge() }).toEqual({ pipes: ["client -> application", "application -> client"], gauge: 0 });
});

test("the 101 handoff takes the backpressure wait over from a pending drain", () => {
  // Over the wire this ordering cannot be seen: Bun emits the informational
  // answer's drain only once the whole buffer, handoff included, is empty.
  const { client, privateSide, wait, gauge, handOff, flushHandoff } = controlledHandoff();
  wait.pausePrivateUntilDrain(); // an informational answer's write was backpressured
  expect(client.listenerCount("drain")).toBe(1);
  expect({ gauge: gauge(), paused: privateSide.paused }).toEqual({ gauge: 1, paused: true });
  wait.resumeOnDrain = false; // the final answer is a 101
  handOff();
  expect(client.listenerCount("drain")).toBe(0);
  client.emit("drain"); // the old wait's drain, before the handoff's write callback
  expect({ gauge: gauge(), paused: privateSide.paused, active: wait.active }).toEqual({ gauge: 1, paused: true, active: true });
  flushHandoff();
  expect({ gauge: gauge(), active: wait.active }).toEqual({ gauge: 0, active: false });
});

test("a 101 behind a backpressured informational answer is delivered whole, the tunnel starting after the handoff", async () => {
  // Coverage over the wire; the ownership rule itself is the test above.
  const hint = `HTTP/1.1 103 Early Hints\r\nLink: <${"l".repeat(60 * 1024)}>\r\n\r\n`;
  const tunnel = "t".repeat(256 * 1024);
  const { app, connection, tunnelStarts } = await observeTunnelStart(`${hint}${ACCEPTED_101}${tunnel}`);
  await until(() => connection.received().endsWith(tunnel));
  expect(tunnelStarts).toEqual([{ paused: true, waiting: 0 }]);
  expect(app.backpressure()).toBe(0);
  expect(connection.received()).toBe(`${hint}${ACCEPTED_101}${tunnel}`);
});

test("the application's end of a tunnel retires the client side while writes toward the application are blocked", async () => {
  let privateSide!: NetSocket;
  const privateConnections = capturePrivateConnections();
  const app = await privateListenerBoundary(socket => {
    privateSide = socket;
    socket.write(ACCEPTED_101);
    socket.pause(); // the application stops reading
  }, { connectPrivate: privateConnections.connectPrivate, upgradeLingerMs: 300 });
  app.wire.answer();
  const connection = openConnectionWithTeardown(app, { allowHalfOpen: true });
  connection.socket.write(websocketUpgradeRequest("/socket", app.host));
  await until(() => connection.received().startsWith("HTTP/1.1 101"));
  // Keep writing toward the application, which reads nothing, until the
  // boundary's own write to it is backpressured.
  const boundarySide = privateConnections.opened[0]!;
  const filler = Buffer.alloc(256 * 1024);
  await until(() => { if (!boundarySide.writableNeedDrain) connection.socket.write(filler); return boundarySide.writableNeedDrain; });
  privateSide.end("last words");
  await until(() => connection.ended());
  expect(bodyAfterHead(connection.received())).toBe("last words");
  // Retirement started at the application's EOF, not at a close that the
  // blocked writes would hold back: the private side was destroyed with it,
  // and the client side retires (it may already be gone: the linger is short).
  expect(boundarySide.destroyed).toBe(true);
  expect(app.peakRetiring()).toBe(1);
  await waitForClosureWhileWriting(connection);
  await stopGracefully(app.server);
});

test("client bytes sent while a refused answer's body is still arriving never reach the application", async () => {
  const body = "first half|second half";
  let privateSide!: NetSocket;
  const app = await privateListenerBoundary(socket => {
    privateSide = socket;
    socket.write(`HTTP/1.1 404 Not Found\r\nContent-Length: ${body.length}\r\n\r\nfirst half|`);
  });
  app.wire.answer();
  const connection = openConnectionWithTeardown(app, { allowHalfOpen: true });
  connection.socket.write(websocketUpgradeRequest("/refused", app.host));
  await until(() => bodyAfterHead(connection.received()) === "first half|");
  // The application's connection is still open, with the body unfinished.
  // The client's EOF follows its late bytes and is passed on once refused,
  // so when the application sees it, the boundary has read those bytes.
  connection.socket.end("late client bytes");
  await until(() => app.wire.ended);
  expect(app.afterRequest()).toBe("");
  privateSide.write("second half");
  await until(() => connection.contentLengthResponse()?.body === body);
  expect(app.afterRequest()).toBe("");
});

test("a request that declares a body is refused with 400 even if its Host forms no URL", async () => {
  const app = await privateListenerBoundary();
  const connection = openConnectionWithTeardown(app);
  connection.socket.write(h2cUpgradeRequest("POST", "/state", "[", "Content-Length: 5\r\n", "hello"));
  await expectClosedWith400(connection, app);
  expect(connection.contentLengthResponse()?.head).toMatch(/^content-length: 0$/im);
});

test("tunnel bytes sent with the 101 stay unread until the 101 handoff has been flushed to the client", async () => {
  const tunnel = "t".repeat(1024 * 1024);
  const { connection, tunnelStarts } = await observeTunnelStart(`${ACCEPTED_101}${tunnel}`);
  await until(() => bodyAfterHead(connection.received()).length === tunnel.length);
  expect(connection.received()).toStartWith("HTTP/1.1 101");
  expect(tunnelStarts).toEqual([{ paused: true, waiting: 0 }]);
});

test("a 101 and a tunnel the application sends and closes at once reach a slow client whole", async () => {
  // The client reads nothing until the application has closed, or until the
  // boundary has stopped reading the application for it: how much the
  // buffers on the way hold decides which comes first, and either way the
  // whole tunnel must arrive once the client reads.
  const tunnel = "t".repeat(1024 * 1024);
  let applicationClosed = false, tunnelStarted = false;
  const privateConnections = capturePrivateConnections(() => { tunnelStarted = true; });
  const app = await privateListenerBoundary(socket => {
    socket.on("close", () => { applicationClosed = true; });
    socket.end(`${ACCEPTED_101}${tunnel}`);
  }, { connectPrivate: privateConnections.connectPrivate });
  app.wire.answer();
  const connection = openConnectionWithTeardown(app, { allowHalfOpen: true });
  connection.socket.pause();
  connection.socket.write(websocketUpgradeRequest("/socket", app.host));
  await until(() => tunnelStarted && (applicationClosed || privateConnections.opened[0]!.isPaused()));
  expect(connection.received()).toBe("");
  connection.socket.resume();
  await until(() => connection.ended());
  expect(connection.received()).toStartWith("HTTP/1.1 101");
  expect(bodyAfterHead(connection.received()).length).toBe(tunnel.length);
  await until(() => applicationClosed);
});

test("bytes sent with an accepted handshake reach the WebSocket after its 101", async () => {
  const app = upgradeFixture(); await app.ready;
  const connection = openConnectionWithTeardown(app);
  connection.socket.write(handshakeWithFrame(app.host, "early"));
  await until(() => connection.received().includes("early"));
  expect(connection.received()).toStartWith("HTTP/1.1 101");
  expect(connection.received()).toContain("open");
});

test("a frame and EOF sent with the handshake reach the WebSocket, the frame first", async () => {
  const app = upgradeFixture(); await app.ready;
  const connection = openConnectionWithTeardown(app, { allowHalfOpen: true });
  webSocketEvents.length = 0;
  connection.socket.end(handshakeWithFrame(app.host, "before eof"));
  // The application sees the frame, then the end of input, which closes it.
  await until(() => webSocketEvents.includes("close"));
  expect(webSocketEvents).toEqual(["message:before eof", "close"]);
});

test("bytes and an EOF held while a 101 is pending reach the tunnel in order, the EOF last", async () => {
  const app = await privateListenerBoundary("accept");
  const connection = openConnectionWithTeardown(app, { allowHalfOpen: true });
  connection.socket.write(websocketUpgradeRequest("/socket", app.host));
  await until(() => app.wire.requested);
  connection.socket.write("first ");
  await until(() => app.heldBytes() === "first ".length);
  connection.socket.end("second");
  await until(() => app.heldBytes() === "first second".length && app.heldEnds() === 1);
  expect(app.wire.ended).toBe(false);
  app.wire.answer();
  await until(() => app.wire.ended && connection.received().startsWith("HTTP/1.1 101"));
  expect(app.afterRequest()).toBe("first second");
  expect(app.heldEnds()).toBe(0);
});

test("an informational answer before a refusal is relayed, and the final answer still ends the connection", async () => {
  const app = upgradeFixture(); await app.ready;
  const connection = openConnectionWithTeardown(app);
  // Bun answers `Expect: 100-continue` with 100 Continue before its answer.
  connection.socket.write(websocketUpgradeRequest("/refused", app.host, { Expect: "100-continue" }) + afterHandshakeRequest(app.host));
  await until(() => connection.closed());
  expect(connection.received()).toStartWith("HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 404");
  expect(connection.contentLengthResponse()?.head).toMatch(/^connection: close$/im);
  expect(connection.contentLengthResponse()?.body).toBe("refused /refused");
  expect(app.seen.afterHandshake).toBe(0);
});

test("an informational answer before a 101 still opens the tunnel", async () => {
  const app = upgradeFixture(); await app.ready;
  const connection = openConnectionWithTeardown(app);
  connection.socket.write(websocketUpgradeRequest("/socket", app.host, { Expect: "100-continue" }));
  await until(() => connection.received().includes("open"));
  expect(connection.received()).toStartWith("HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 101");
  connection.socket.write(maskedTextFrame("after"));
  await until(() => connection.received().includes("after"));
});

// Closing and the client's EOF.

test("graceful stop completes after a refused upgrade whose client keeps its side open", async () => {
  const app = upgradeFixture(); await app.ready;
  const connection = openConnectionWithTeardown(app, { allowHalfOpen: true });
  connection.socket.write(websocketUpgradeRequest("/refused", app.host));
  await until(() => connection.ended());
  expect(connection.contentLengthResponse()?.body).toBe("refused /refused");
  await stopGracefully(app.server);
  // The server's side is gone, so the client's next write is reset.
  connection.socket.write("after stop");
  await until(() => connection.closed());
});

test("a request sent together with its EOF reaches the private listener whole, then the EOF", async () => {
  // The EOF may reach the boundary while its private connection is still
  // opening; the phase table then keeps it until the request is written.
  // On loopback Bun reports it after the connect, so this cannot force that.
  const app = await privateListenerBoundary(); app.wire.answer();
  const connection = openConnectionWithTeardown(app, { allowHalfOpen: true });
  connection.socket.end(websocketUpgradeRequest("/refused", app.host));
  await until(() => app.wire.ended && connection.closed());
  expect(app.wire.received).toBe(websocketUpgradeRequest("/refused", app.host).replace("Connection: Upgrade", "Connection: Upgrade, close"));
  expect(connection.contentLengthResponse()?.body).toBe("refused");
});

// A refused `/stream` upgrade from a client that keeps reading after its EOF.
function refusedStream(app: ReturnType<typeof upgradeFixture>) {
  const connection = openConnectionWithTeardown(app, { allowHalfOpen: true });
  connection.socket.write(websocketUpgradeRequest("/stream", app.host));
  return { connection, waitForCancellationAndClose: () => until(() => app.seen.streamCancelled && connection.closed()) };
}

test("a client's EOF after the answer began ends a refused upgrade's streaming answer", async () => {
  const app = upgradeFixture(); await app.ready; app.releaseStreamResponse();
  const stream = refusedStream(app);
  await until(() => stream.connection.received().includes(": open"));
  expect(stream.connection.received()).toMatch(/^connection: close\r$/im);
  stream.connection.socket.end();
  await stream.waitForCancellationAndClose();
});

test("a client's EOF before any answer, with nothing held, reaches the application at once", async () => {
  const app = upgradeFixture(); await app.ready;
  const stream = refusedStream(app);
  await until(() => app.seen.streamRequested);
  stream.connection.socket.end();
  await until(() => app.seen.streamAborted);
  app.releaseStreamResponse();
  await stream.waitForCancellationAndClose();
  expect(stream.connection.received()).not.toContain(": open");
});

test("a client's EOF behind held bytes reaches the application when the upgrade is refused", async () => {
  const app = upgradeFixture(); await app.ready;
  const stream = refusedStream(app);
  await until(() => app.seen.streamRequested);
  const followUp = afterHandshakeRequest(app.host);
  stream.connection.socket.end(followUp);
  await until(() => app.heldBytes() === followUp.length && app.heldEnds() === 1);
  expect(app.seen.streamAborted).toBe(false);
  app.releaseStreamResponse();
  await stream.waitForCancellationAndClose();
  expect(app.seen.afterHandshake).toBe(0);
  expect(app.heldEnds()).toBe(0);
});
