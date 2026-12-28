import { createServer, request as httpRequest, Agent, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { connect, type AddressInfo, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { Server, SocketAddress } from "bun";
import type { MetricsRegistry } from "../debug/metrics";
import { createAnswerHeadScanner, createBodyFramingTracker, parseStatusCode, trimOws, withoutWellFormedConnectionFields, type BodyFramingTracker } from "./upgrade-framing";

/** The existing Bun listener must be private HTTP on a loopback ephemeral port.
 * Keep its literal HTMLBundle routes and WebSocket handlers at their callsite.
 * Its fetch callback uses boundary.normalizeRequest(req) and boundary.server.
 */
/** The upgrade relay's gauges and counter in the metrics registry. */
export const UPGRADE_METRICS = {
  /** Client bytes held for upgrades awaiting their final answer; released at
   * the answer, as soon as retiring starts, or at once on an abort. */
  heldBytes: "media.upgrade_held_bytes",
  /** Client EOFs held until the final answer; released the same way. */
  heldEnds: "media.upgrade_held_ends",
  /** Upgrades whose private side the boundary itself has paused until a write
   * toward the client is accepted: an informational or refused answer until
   * the client drains, and the 101 handoff until its write has completed
   * locally (every 101 passes through this, however fast the client).
   * Established tunnels use pipe backpressure and are not counted. */
  backpressure: "media.upgrade_backpressure_active",
  /** Bytes of unfinished answer header blocks. */
  answerHeadBytes: "media.upgrade_answer_head_bytes",
  /** Relayed application answer bytes written toward clients: informational
   * answers, then the final answer's head and, for a refusal, its body. A
   * 101's tunnel bytes are never counted, whichever read they arrive in, and
   * neither is the boundary's own 400. */
  answerBytes: "media.upgrade_answer_bytes_total",
  /** Client sides draining or lingering. */
  retiring: "media.upgrade_retiring",
  /** Client bytes a retiring upgrade connection reads from its public socket
   * and discards (while draining or lingering). Not the body of an upgrade
   * request the boundary answers 400, which node:http hands to the request
   * stream instead. */
  discardedBytes: "media.upgrade_discarded_bytes_total",
} as const;

export type MediaHttpBoundaryOptions<S extends Server<any>> = {
  server: S;
  hostname: string;
  port: number;
  tls?: { cert: string | Buffer; key: string | Buffer };
  isMediaRequest: (request: Request) => boolean;
  metrics?: MetricsRegistry;
  /** The SAME authenticated route/Hub dispatch used by the Bun assembly. */
  fetch: (request: Request, server: S) => Response | undefined | Promise<Response | undefined>;
  /** How long a retired upgrade connection lingers (default and maximum
   * 2000 ms); tests shorten it to check its bounds. */
  upgradeLingerMs?: number;
  /** Opens an upgrade's private connection (default `net.connect`); tests
   * wrap it to observe or drive the boundary's private socket. */
  connectPrivate?: (options: { host: string; port: number }) => Socket;
  /** Called with each upgrade request's public socket (and its request) as
   * the boundary receives it, before it reads or writes; tests instrument
   * that very socket (its class differs across Bun versions). */
  onUpgradeSocket?: (socket: Duplex, request: IncomingMessage) => void;
};

export type MediaHttpBoundary<S extends Server<any>> = {
  /** Bun-compatible public listener facade, including stop, reload and upgrades. */
  server: S;
  /** Resolves after the public HTTP/TLS listener is accepting connections. */
  ready: Promise<void>;
  /** Restores public URL/TLS and peer context on internally proxied Bun requests. */
  normalizeRequest: (request: Request) => Request;
  /** Whether the public listener is accepting connections: false before it
   * listens and once a stop has closed it. */
  listening: () => boolean;
};

type Context = { url: string; peer: SocketAddress | null };

/** Bytes an upgrading browser may send before Bun's final answer; they are
 * held for a 101. A client that sends more is closed. */
const HELD_UPGRADE_INPUT_LIMIT = 64 * 1024;
/** The most an upgrade answer's header block may take before the boundary
 * gives up on it and closes both connections. */
const UPGRADE_ANSWER_HEAD_LIMIT = 64 * 1024;
/** How long an ended upgrade connection keeps reading and discarding what the
 * client still sends before it is destroyed (RFC 9112 9.6: closing at once
 * with unread input would reset the connection and could lose the answer). */
export const UPGRADE_LINGER_MS = 2000;

/** What the backpressure wait needs of the client socket, typed by the
 * private side it pipes to. The two types refer to each other generically
 * because node's `pipe<T extends WritableStream>` will not accept a
 * non-generic socket interface as its destination. */
type WaitClient<Private> = {
  once(event: "drain", listener: () => void): unknown; off(event: "drain", listener: () => void): unknown;
  pause(): unknown; write(data: Buffer, callback: (error?: Error | null) => void): unknown;
  readonly writableEnded: boolean; readonly destroyed: boolean; pipe(destination: Private, options: { end: false }): unknown;
};
/** What the backpressure wait needs of the private side, typed by the
 * client socket it pipes to. */
type WaitPrivate<Client> = { readonly destroyed: boolean; pause(): unknown; resume(): unknown; pipe(destination: Client, options: { end: false }): unknown };

/** The one backpressure wait on an upgrade's client socket. While active,
 * the boundary has paused the private side for a write toward the client
 * (the backpressure gauge, reported through `gauge`). An answer write's wait
 * ends at the client's `drain` and then resumes the private side if it is
 * still being read; the 101 handoff takes any such wait over, removing its
 * drain listener, and holds the private side until the handoff's write
 * callback releases it and starts the tunnel. Exported for its unit tests. */
export function createClientBackpressureWait<Client extends WaitClient<Private>, Private extends WaitPrivate<Client>>(
  socket: Client,
  privateSide: Private,
  gauge: (delta: number) => void,
) {
  let active = false, onDrain: (() => void) | undefined;
  const begin = () => { if (!active) { active = true; gauge(1); } };
  const stopListening = () => { if (onDrain) { socket.off("drain", onDrain); onDrain = undefined; } };
  const wait = {
    /** Whether the private side may resume when the client drains. */
    resumeOnDrain: true,
    get active() { return active; },
    /** Pauses the private side until the client drains. */
    pausePrivateUntilDrain() {
      begin(); privateSide.pause();
      onDrain = () => { onDrain = undefined; wait.clearClientWait(); if (wait.resumeOnDrain) privateSide.resume(); };
      socket.once("drain", onDrain);
    },
    /** Cancels the wait: removes any pending drain listener and clears the
     * accounting. The private side resumes through its next owner: the drain
     * path above, or the tunnel's pipes after the handoff. */
    clearClientWait() { stopListening(); if (active) { active = false; gauge(-1); } },
    /** Writes the 101 handoff (the 101 and what followed it) to the client,
     * taking any pending wait over so the private side stays paused, and
     * starts the tunnel, both pipes, only in that write's callback: write()
     * returning true would only mean the bytes are below the high-water
     * mark. The callback starts it only if `tunnelWanted()` still holds (the
     * relay has not retired) and neither socket is destroyed. */
    writeHandoffThenTunnel(handoff: Buffer, tunnelWanted: () => boolean) {
      socket.pause();
      stopListening(); begin();
      socket.write(handoff, error => {
        wait.clearClientWait();
        // Neither pipe ends the other side: the private side's end or close
        // retires the client side, and the client's EOF is forwarded by the
        // relay. If the relay retired while the write was pending (an abort,
        // or the application's EOF), or either socket is gone, no direction
        // is left to start, and the private side stays paused.
        if (error || !tunnelWanted() || socket.writableEnded || socket.destroyed || privateSide.destroyed) return;
        socket.pipe(privateSide, { end: false }); privateSide.pipe(socket, { end: false });
      });
    },
  };
  return wait;
}

/** A request's raw headers (name, value, name, value, ...) as pairs, in
 * order. */
function* rawHeaderPairs(rawHeaders: string[]): Generator<[name: string, value: string]> {
  for (let i = 0; i < rawHeaders.length; i += 2) yield [rawHeaders[i]!, rawHeaders[i + 1]!];
}

/** Whether the boundary must refuse an upgrade request for declaring a body
 * (or malformed framing) from its raw headers: any Transfer-Encoding, more
 * than one Content-Length, or a Content-Length that is not one run of
 * decimal digits worth zero after trimming spaces and tabs only. Exported
 * for its unit tests. */
export function mustRefuseUpgradeBody(rawHeaders: string[]): boolean {
  const lengths: string[] = [];
  for (const [rawName, value] of rawHeaderPairs(rawHeaders)) {
    const name = rawName.toLowerCase();
    if (name === "transfer-encoding") return true;
    if (name === "content-length") lengths.push(trimOws(value));
  }
  return lengths.length > 1 || (lengths.length === 1 && !/^0+$/.test(lengths[0]!));
}

/** Only GET/HEAD media use the Node response writer. Other traffic is streamed
 * to the original Bun server, upgrades included. Peer provenance is correlated
 * by private upstream connection port, never by caller-supplied trust headers.
 */
export function startMediaHttpBoundary<S extends Server<any>>(options: MediaHttpBoundaryOptions<S>): MediaHttpBoundary<S> {
  const inner = options.server;
  if (!["127.0.0.1", "::1", "localhost"].includes(inner.hostname ?? "") || inner.url.protocol !== "http:" || inner.port === undefined) {
    throw new Error("The media boundary requires a private loopback HTTP Bun listener");
  }
  const innerHost = inner.hostname!;
  const innerPort = inner.port;
  const originProtocol = options.tls ? "https:" : "http:";
  const contexts = new Map<number, Context>();
  const requests = new WeakMap<Request, Context>();
  const originals = new WeakMap<Request, Request>();
  const timeouts = new WeakMap<Request, (seconds: number) => void>();
  const sockets = new Set<Socket>();
  /** Retired upgrade connections still discarding client input; stop ends
   * them, and once it has started no connection starts lingering. */
  const lingering = new Set<Duplex>();
  let shuttingDown = false;
  const upstreams = new Set<Duplex>();
  const media = new Set<AbortController>();
  const agent = new Agent({ keepAlive: false });
  let facade!: S;
  let dispatchMedia = options.fetch;
  let stopping: Promise<void> | undefined;

  function contextFor(request: Request): Context | undefined {
    const direct = requests.get(request);
    if (direct) return direct;
    const address = inner.requestIP(originals.get(request) ?? request);
    return address ? contexts.get(address.port) : undefined;
  }
  function normalizeRequest(request: Request): Request {
    const context = contextFor(request);
    if (!context) return request;
    if (request.url === context.url) { requests.set(request, context); return request; }
    const normalized = new Request(context.url, request);
    requests.set(normalized, context); originals.set(normalized, request);
    return normalized;
  }
  function incomingContext(request: IncomingMessage): Context {
    const socket = request.socket;
    const host = request.headers.host ?? `${options.hostname}:${options.port}`;
    return { url: new URL(request.url ?? "/", `${originProtocol}//${host}`).href,
      peer: socket.remoteAddress ? { address: socket.remoteAddress, port: socket.remotePort ?? 0,
        family: socket.remoteFamily === "IPv6" ? "IPv6" : "IPv4" } : null };
  }
  function webRequest(request: IncomingMessage, context: Context, signal: AbortSignal): Request {
    const headers = new Headers();
    for (const [name, value] of rawHeaderPairs(request.rawHeaders)) headers.append(name, value);
    const result = new Request(context.url, { method: request.method, headers, signal });
    requests.set(result, context); return result;
  }
  function correlate(socket: Socket, context: Context): void {
    upstreams.add(socket);
    let port: number | undefined;
    const connected = () => { port = socket.localPort; if (port !== undefined) contexts.set(port, context); };
    if (socket.connecting) socket.once("connect", connected); else connected();
    socket.once("close", () => { upstreams.delete(socket); if (port !== undefined) contexts.delete(port); });
  }
  async function writeMedia(request: Request, response: ServerResponse, cancellation: AbortController): Promise<void> {
    media.add(cancellation);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const cancelReader = () => { void reader?.cancel(cancellation.signal.reason).catch(() => {}); };
    try {
      const result = await dispatchMedia(request, facade);
      if (!result) throw new Error("Media dispatch did not return a response");
      if (cancellation.signal.aborted) { await result.body?.cancel(); return; }
      const headers: Record<string, string | string[]> = Object.fromEntries(result.headers);
      const cookies = result.headers.getSetCookie();
      if (cookies.length) headers["set-cookie"] = cookies;
      response.writeHead(result.status, result.statusText || undefined, headers);
      response.flushHeaders();
      if (request.method === "HEAD") { await result.body?.cancel(); response.end(); return; }
      if (result.body) {
        reader = result.body.getReader();
        cancellation.signal.addEventListener("abort", cancelReader, { once: true });
        if (cancellation.signal.aborted) cancelReader();
        for (;;) {
          const value = await reader.read();
          if (value.done) break;
          if (cancellation.signal.aborted) return;
          if (!response.write(value.value)) {
            options.metrics?.inc("media.http_backpressure_active");
            try {
              await new Promise<void>((resolve, reject) => {
                const cleanup = () => { response.off("drain", drained); cancellation.signal.removeEventListener("abort", aborted); };
                const drained = () => { cleanup(); resolve(); };
                const aborted = () => { cleanup(); reject(new Error("Media consumer disconnected")); };
                response.once("drain", drained); cancellation.signal.addEventListener("abort", aborted, { once: true });
                if (cancellation.signal.aborted) aborted();
              });
            } finally { options.metrics?.inc("media.http_backpressure_active", -1); }
          }
        }
      }
      if (!cancellation.signal.aborted) response.end();
    } catch { cancellation.abort(); response.destroy(); }
    finally {
      cancellation.signal.removeEventListener("abort", cancelReader);
      if (reader) { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      media.delete(cancellation);
    }
  }
  function proxy(request: IncomingMessage, response: ServerResponse, context: Context): void {
    const upstream = httpRequest({ hostname: innerHost, port: innerPort, path: request.url, method: request.method,
      headers: request.rawHeaders, agent }, received => {
      response.writeHead(received.statusCode ?? 502, received.statusMessage, received.rawHeaders);
      received.on("error", () => response.destroy());
      received.on("aborted", () => response.destroy());
      received.on("close", () => { if (!received.complete) response.destroy(); });
      received.pipe(response);
    });
    upstream.on("socket", socket => correlate(socket, context));
    upstream.on("error", () => response.destroy());
    request.on("aborted", () => upstream.destroy());
    request.on("error", () => { upstream.destroy(); response.destroy(); });
    response.on("close", () => upstream.destroy());
    request.pipe(upstream);
  }
  const receive = (request: IncomingMessage, response: ServerResponse) => {
    response.once("finish", () => { if (stopping) front.closeIdleConnections(); });
    try {
      const context = incomingContext(request);
      const cancellation = new AbortController();
      const candidate = webRequest(request, context, cancellation.signal);
      if ((request.method === "GET" || request.method === "HEAD") && options.isMediaRequest(candidate)) {
        timeouts.set(candidate, seconds => { response.setTimeout(seconds * 1000, () => response.destroy()); });
        response.on("close", () => cancellation.abort()); request.on("aborted", () => cancellation.abort());
        request.on("error", () => { cancellation.abort(); response.destroy(); });
        void writeMedia(candidate, response, cancellation);
      } else proxy(request, response, context);
    } catch { response.destroy(); }
  };
  let front: ReturnType<typeof createServer> | ReturnType<typeof createSecureServer>;
  try { front = options.tls ? createSecureServer(options.tls, receive) : createServer(receive); }
  catch (error) { agent.destroy(); void inner.stop(true); throw error; }
  front.requestTimeout = 0;
  front.timeout = 0;
  front.keepAliveTimeout = 0;
  front.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
  // An upgrade's connection, by phase: `connecting` (private connection not
  // up), `pending` (upgrade request written, headers only; no final answer
  // yet), then `accepted` (a 101: a tunnel) or `refused` (any other final
  // answer, relayed with `Connection: close` up to the end its framing gives).
  // Per event:
  //
  //   client bytes     connecting/pending: hold (past the limit: close both)
  //                    accepted: forward; refused: discard
  //   client EOF       pending with nothing held, accepted (after the held
  //                    bytes), refused: forward; otherwise keep for later
  //   private connect  write the upgrade request -> pending
  //   private 1xx      relay as is, stay pending
  //   private 101      forward the held bytes (then a held EOF) to the
  //                    application, relay the 101 -> accepted; the private
  //                    side stays paused until the 101's write completes
  //   private final    relay with Connection: close, drop held -> refused
  //   answer complete  refused: destroy the private side, retire the
  //                    client side
  //   private EOF      in any phase (applicationEndedDestroyPrivate):
  //                    relay an unfinished head, retire the client side,
  //                    destroy the private side without waiting for its close
  //   private close    (applicationEnded) relay an unfinished head, retire
  //                    the client side (a no-op if retiring already)
  //   private error    as close, at once, before the close Bun defers
  //   client error     abort: destroy both sides
  //   client close     destroy the private side
  //
  // Retiring the client side has its own states, tabled at createUpgradeClientRetirement.
  //
  // A refused connection is never reused: reused, the browser's next request
  // (WebKit sends one) would skip the media writer and be correlated with the
  // refused upgrade's URL. Bun accepts only WebSocket, so other Upgrade
  // protocols are always refused. Clients may not send data before a 101
  // (RFC 6455 4.1, RFC 9113 3.2), so the hold is bounded and excess closes
  // the connection rather than pausing reads, which would hide a later EOF.
  // The forwarded request still asks Bun to close after a refusal; the
  // boundary does not depend on it.
  // Retiring an upgrade's client side, for every phase and for the
  // boundary's own 400, owned by this one function:
  //
  //   state      event                                     next
  //   open       private close or error, the private EOF   draining: stop the
  //              in every phase, refused answer complete,  relay's input, read and
  //              the boundary's 400 ("drain")              discard input, end the
  //                                                        write side
  //   any        client error ("abort"), from open,        destroyed at once: no
  //              draining or lingering; held input or an   drain, no linger
  //              answer head past its limit (only while
  //              open)
  //   draining   write side flushed, and shutdown started  destroyed
  //              or the client already ended its side
  //   draining   write side flushed, otherwise             lingering
  //   lingering  client end or close, UPGRADE_LINGER_MS,   destroyed
  //              stop()
  //   any        public socket closed                      destroyed
  //
  // An upgrade socket allows half-open, so ending it alone would leave a
  // client that keeps its side open holding the connection (and stop);
  // lingering instead of destroying at once keeps late client input from
  // resetting the connection before the answer arrives (RFC 9112 9.6).
  // Draining and lingering connections are the media.upgrade_retiring gauge.
  // Returns the controller whose retire() drives these transitions.
  function createUpgradeClientRetirement(socket: Duplex, stopRelayInput: () => void) {
    let state: "open" | "draining" | "lingering" | "destroyed" = "open";
    let lingerTimer: ReturnType<typeof setTimeout> | undefined;
    const destroy = () => {
      if (state === "destroyed") return;
      if (state !== "open") options.metrics?.inc(UPGRADE_METRICS.retiring, -1);
      state = "destroyed"; clearTimeout(lingerTimer); lingering.delete(socket); socket.destroy();
    };
    const linger = () => {
      if (state !== "draining") return;
      if (shuttingDown || socket.readableEnded) { destroy(); return; }
      state = "lingering"; lingering.add(socket);
      lingerTimer = setTimeout(destroy, Math.min(options.upgradeLingerMs ?? UPGRADE_LINGER_MS, UPGRADE_LINGER_MS));
      socket.once("end", destroy);
    };
    socket.once("close", destroy);
    const retire = (how: "drain" | "abort") => {
      if (how === "abort") { destroy(); return; }
      if (state !== "open") return;
      state = "draining"; options.metrics?.inc(UPGRADE_METRICS.retiring, 1);
      stopRelayInput();
      // Client input is read and discarded from here on, and counted.
      socket.on("data", chunk => options.metrics?.inc(UPGRADE_METRICS.discardedBytes, (chunk as Buffer).length));
      socket.resume();
      if (socket.writableFinished) linger();
      else if (socket.writableEnded) socket.once("finish", linger);
      else socket.end(linger);
    };
    return {
      retire,
      /** Whether retirement has started: the relay no longer owns the
       * client's input (or its EOF). */
      get started() { return state !== "open"; },
    };
  }
  front.on("upgrade", (request, socket, head) => {
    options.onUpgradeSocket?.(socket, request);
    try {
      // Browsers never send an upgrade with a body (a WebSocket handshake is
      // a bodyless GET; fetch forbids Upgrade). Bun's node:http delivers such
      // a body on the request stream, which this relay does not carry.
      if (mustRefuseUpgradeBody(request.rawHeaders)) {
        // Answered, then retired like any refusal, so a body the client is
        // still sending is read and discarded instead of resetting the 400.
        // Bun's node:http hands that body to the request stream, which is
        // resumed here; those bytes are not counted as discarded (once the
        // 400's side has ended, Bun may not deliver them at all).
        request.resume();
        // A client error aborts through the same retirement as every other
        // abort, so its state, gauge and linger are left at once, whether it
        // is reported on the socket or on the request stream carrying the
        // body (Bun reports an interrupted body as the request's end, not
        // as an error; the handler also keeps an error from going unhandled).
        const retirement = createUpgradeClientRetirement(socket, () => {});
        const abort = () => retirement.retire("abort");
        socket.on("error", abort);
        request.on("error", abort);
        socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        retirement.retire("drain");
        return;
      }
      startUpgradeRelay(request, socket, head);
    } catch { socket.destroy(); }
  });
  function startUpgradeRelay(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    // Resolved first: a Host that forms no URL throws before any private
    // connection exists, and the caller destroys the public socket.
    const context = incomingContext(request);
    if (head.length > HELD_UPGRADE_INPUT_LIMIT) { socket.destroy(); return; }
    const upstream = (options.connectPrivate ?? connect)({ host: innerHost, port: innerPort });
    try { runUpgradeRelay(request, socket, head, upstream, context); } catch (error) { upstream.destroy(); throw error; }
  }
  function runUpgradeRelay(request: IncomingMessage, socket: Duplex, head: Buffer, upstream: Socket, context: Context): void {
    correlate(upstream, context);
    let phase: "connecting" | "pending" | "accepted" | "refused" = "connecting";
    // Client input held for the final answer, with its gauges: the bytes sent
    // after the handshake (at most HELD_UPGRADE_INPUT_LIMIT) and the client's
    // EOF when it must follow those bytes.
    const heldInput = (() => {
      const chunks: Buffer[] = [];
      let bytes = 0, eofHeld = false;
      return {
        /** The client has ended its side. */
        clientEnded: false,
        get bytes() { return bytes; },
        /** Keeps a chunk, or returns false if it would pass the limit. */
        add(chunk: Buffer) {
          if (bytes + chunk.length > HELD_UPGRADE_INPUT_LIMIT) return false;
          chunks.push(chunk); bytes += chunk.length; options.metrics?.inc(UPGRADE_METRICS.heldBytes, chunk.length);
          return true;
        },
        /** Hands the held bytes over; they stop counting as held. */
        takeBytes() {
          const taken = chunks.splice(0);
          options.metrics?.inc(UPGRADE_METRICS.heldBytes, -bytes); bytes = 0;
          return taken;
        },
        setEofHeld(holding: boolean) {
          if (holding !== eofHeld) { eofHeld = holding; options.metrics?.inc(UPGRADE_METRICS.heldEnds, holding ? 1 : -1); }
        },
        /** Releases everything held: bytes and EOF. */
        release() { this.takeBytes(); this.setEofHeld(false); },
      };
    })();
    // Gauges of what upgrades awaiting their final answer hold.
    const clientWait = createClientBackpressureWait(socket, upstream, delta => options.metrics?.inc(UPGRADE_METRICS.backpressure, delta));
    // Answer bytes written toward the client are counted (tunnel bytes are
    // not), so tests can compare what was queued with what arrived.
    const recordAnswerBytes = (data: Buffer) => { options.metrics?.inc(UPGRADE_METRICS.answerBytes, data.length); };
    // Whether the relay may still act on either side's input: not once
    // retiring has started (an abort included) or the public socket is
    // destroyed. Every reader and writer checks it first, so an event
    // already dispatched to one after that is ignored.
    const relayIsLive = () => !clientRetirement.started && !socket.destroyed;
    // Nothing is relayed, or counted, once the relay is no longer live.
    const writeClient = (data: Buffer) => {
      if (!relayIsLive()) return;
      recordAnswerBytes(data);
      if (socket.write(data) || clientWait.active) return;
      clientWait.pausePrivateUntilDrain();
    };
    /** Cleanup when either socket closes: held input, the wait, a head. */
    const cleanUpOnSocketClose = () => { heldInput.release(); clientWait.clearClientWait(); answerHead.reset(); };
    // Once retiring starts, a client EOF is only observed by the retirement
    // itself: it is neither held nor forwarded.
    const forwardOrHoldClientEof = () => {
      if (clientRetirement.started || !heldInput.clientEnded || upstream.writableEnded) return;
      const canForwardClientEof = phase === "accepted" || phase === "refused" || (phase === "pending" && heldInput.bytes === 0);
      if (canForwardClientEof) upstream.end();
      heldInput.setEofHeld(!canForwardClientEof);
    };
    // The reader of the application's answer: the answer-head handler, then
    // a refusal's body relay. Retiring (an abort included) stops it, so
    // nothing more of the answer is parsed, taken or relayed.
    let answerReader: ((data: Buffer) => void) | undefined;
    const readAnswerWith = (reader: ((data: Buffer) => void) | undefined) => {
      if (answerReader) upstream.off("data", answerReader);
      answerReader = reader;
      if (reader) upstream.on("data", reader);
    };
    const stopAnswerProcessing = () => readAnswerWith(undefined);
    // Stops the relay, for retiring (drain) and an abort alike: detaches it
    // from both sides' input (the hold of client input, both pipes, and
    // whichever reader of the answer is attached), stops resuming the
    // private side on a client drain, and releases what was held for an
    // answer, which will not be forwarded anymore. Retiring then pauses the
    // private side; an abort destroys it.
    const stopRelaying = () => {
      socket.off("data", hold); socket.unpipe(upstream); upstream.unpipe(socket);
      stopAnswerProcessing();
      clientWait.resumeOnDrain = false;
      heldInput.release();
    };
    // An abort: destroy both sides and stop relaying, at once rather than
    // at the client socket's close.
    const closeBoth = () => { clientRetirement.retire("abort"); stopRelaying(); upstream.destroy(); };
    function hold(chunk: Buffer): void {
      if (!relayIsLive()) return;
      if (!heldInput.add(chunk)) closeBoth();
    }
    // The client side is retired through one state machine (see
    // createUpgradeClientRetirement); before draining starts, the relay stops
    // (stopRelaying) and the private side is paused: once retiring, nothing
    // more is relayed either way, the client's input is discarded and the
    // private side is no longer read.
    const clientRetirement = createUpgradeClientRetirement(socket, () => {
      stopRelaying(); upstream.pause();
    });
    // A private error retires the client side through the draining path at
    // once, rather than discarding queued bytes, and without waiting for the
    // close Bun defers past the error.
    // An answer head the application leaves unfinished (it never ends with
    // CRLF CRLF, for example with bare LF line ends) is relayed as it came
    // before retiring: a refusal whose framing is broken, ended by the close.
    const relayUnfinishedHead = () => {
      if (!relayIsLive()) return;
      if (phase !== "connecting" && phase !== "pending") return;
      const unfinished = answerHead.takeUnfinished();
      if (!unfinished.length || socket.writableEnded) return;
      phase = "refused"; writeClient(unfinished);
    };
    // The application has given everything it will, in any phase: its EOF,
    // its close, its failure, or the end its refusal's framing gives. What
    // it sent before is already relayed (an unfinished head is relayed now,
    // as it came), and the client side is retired. On its EOF or a framed
    // end the private side is destroyed at once too, without waiting for its
    // close, which writes toward the application could hold back; on its
    // close it is gone, and on an error its close follows.
    const applicationEnded = () => { relayUnfinishedHead(); clientRetirement.retire("drain"); };
    const applicationEndedDestroyPrivate = () => { applicationEnded(); upstream.destroy(); };
    upstream.on("error", applicationEnded);
    socket.on("error", closeBoth);
    socket.on("close", () => { upstream.destroy(); cleanUpOnSocketClose(); });
    upstream.on("close", () => { applicationEnded(); cleanUpOnSocketClose(); });
    upstream.on("end", applicationEndedDestroyPrivate);
    if (head.length) hold(head);
    socket.on("data", hold);
    socket.once("end", () => { heldInput.clientEnded = true; forwardOrHoldClientEof(); });
    upstream.once("connect", () => {
      upstream.write(`${request.method} ${request.url} HTTP/${request.httpVersion}\r\n`);
      let hasConnectionHeader = false;
      for (const [name, value] of rawHeaderPairs(request.rawHeaders)) {
        const connectionSuffix = name.toLowerCase() === "connection" ? ", close" : "";
        hasConnectionHeader ||= connectionSuffix !== "";
        upstream.write(`${name}: ${value}${connectionSuffix}\r\n`);
      }
      upstream.write(hasConnectionHeader ? "\r\n" : "Connection: close\r\n\r\n");
      phase = "pending"; forwardOrHoldClientEof();
    });
    // Answer header blocks; the bytes of an unfinished one are a gauge.
    let answerHeadLength = 0;
    const answerHead = createAnswerHeadScanner(UPGRADE_ANSWER_HEAD_LIMIT, length => {
      options.metrics?.inc(UPGRADE_METRICS.answerHeadBytes, length - answerHeadLength); answerHeadLength = length;
    });
    // Once retiring has started (an abort included) or the public socket is
    // destroyed, nothing more of the answer is processed: a late read, even
    // one carrying a 101, is ignored.
    function onUpgradeResponseData(data: Buffer): void {
      if (!relayIsLive()) return;
      for (;;) {
        const scanned = answerHead.feed(data);
        if (scanned === "pending") return;
        if (scanned === "overflow") { closeBoth(); return; }
        const { block, rest } = scanned;
        const lines = block.toString("latin1", 0, block.length - 4).split("\r\n");
        // A malformed status line is never acted on: it is relayed as a
        // refusal whose framing is broken, so it never opens a tunnel.
        const status = parseStatusCode(lines[0]!);
        if (status?.startsWith("1") && status !== "101") { writeClient(block); data = rest; continue; }
        upstream.pause(); stopAnswerProcessing(); socket.off("data", hold);
        clientWait.resumeOnDrain = false;
        if (status === "101") {
          // The 101 and what followed it are written to the client first; the
          // private side stays paused until that write completes locally (its
          // callback; the client may not have received it yet), then the pipes
          // take over flow control in both directions.
          phase = "accepted";
          for (const chunk of heldInput.takeBytes()) upstream.write(chunk);
          forwardOrHoldClientEof();
          // Only the 101's head is answer bytes; what follows it is tunnel.
          recordAnswerBytes(block);
          clientWait.writeHandoffThenTunnel(Buffer.concat([block, rest]), () => !clientRetirement.started);
          return;
        }
        phase = "refused";
        // Well-formed Connection fields in the header lines (never the status
        // line) are replaced; malformed ones are passed through as they came,
        // since they already make the answer close-delimited.
        const rewrittenHeadLines = [lines[0]!, ...withoutWellFormedConnectionFields(lines.slice(1))];
        writeClient(Buffer.from(`${rewrittenHeadLines.join("\r\n")}\r\nConnection: close\r\n\r\n`, "latin1"));
        socket.resume(); // discard what the browser sends next
        heldInput.takeBytes(); forwardOrHoldClientEof();
        relayRefusedBody(status === undefined ? undefined : createBodyFramingTracker(request.method, status, lines.slice(1)), rest);
        return;
      }
    }
    readAnswerWith(onUpgradeResponseData);
    // Relays a refused answer's body with backpressure. At the end its framing
    // gives, the private side is destroyed at once (the application has given
    // its whole answer) and the client side is retired through the shared
    // path (createUpgradeClientRetirement: drain, then linger); without
    // framing, the application's EOF or close ends it
    // (applicationEndedDestroyPrivate or applicationEnded).
    const relayRefusedBody = (body: BodyFramingTracker | undefined, first: Buffer) => {
      const relay = (data: Buffer) => {
        // As for the head: once retiring (an abort included) or with the
        // public socket gone, a read already dispatched here is ignored.
        if (!relayIsLive()) return;
        const taken = body ? body.feed(data) : data.length;
        if (taken > 0) writeClient(data.subarray(0, taken));
        if (body?.done) applicationEndedDestroyPrivate(); // retiring stops this reader and the drain resume
      };
      readAnswerWith(relay);
      clientWait.resumeOnDrain = true;
      relay(first);
      if (clientWait.resumeOnDrain && !clientWait.active) upstream.resume();
    };
  }
  const readiness = Promise.withResolvers<void>();
  // Callers that preserve Bun's synchronous start API can inspect port/url
  // immediately. CLI readiness announcements explicitly await ready.
  void readiness.promise.catch(() => {});
  front.once("listening", () => readiness.resolve());
  front.on("error", error => readiness.reject(error));
  const stop = (force = false): Promise<void> => {
    // A shutdown does not wait out lingering connections; their answers have
    // already been flushed. Connections still draining skip lingering.
    shuttingDown = true;
    for (const socket of lingering) socket.destroy();
    if (force) {
      for (const controller of media) controller.abort();
      for (const socket of sockets) socket.destroy();
      for (const socket of upstreams) socket.destroy();
      front.closeAllConnections(); agent.destroy();
      void inner.stop(true);
    }
    // A public request may have been accepted before its private connection
    // has completed. Keep Bun accepting those connections until the public
    // listener drains; stopping both listeners together loses that request.
    stopping ??= new Promise<void>(resolve => front.close(() => resolve()))
      .then(() => inner.stop(force)).then(() => { agent.destroy(); });
    front.closeIdleConnections();
    return stopping;
  };
  try { front.listen(options.port, options.hostname); }
  catch (error) { void inner.stop(true); throw error; }
  const address = front.address() as AddressInfo | null;
  if (!address) { void stop(true); throw new Error(`Could not bind media boundary at ${options.hostname}:${options.port}`); }
  const publicUrl = new URL(`${originProtocol}//${options.hostname.includes(":") ? `[${options.hostname}]` : options.hostname}:${address.port}/`);
  facade = new Proxy(inner, { get(target, property) {
    if (property === "port") return address.port;
    if (property === "hostname") return options.hostname;
    if (property === "url") return publicUrl;
    if (property === "stop") return stop;
    if (property === Symbol.asyncDispose) return () => stop(true);
    if (property === "requestIP") return (request: Request) => contextFor(request)?.peer ?? target.requestIP(originals.get(request) ?? request);
    if (property === "upgrade") return (request: Request, upgradeOptions: unknown) => target.upgrade(originals.get(request) ?? request, upgradeOptions as never);
    if (property === "timeout") return (request: Request, seconds: number) => {
      const direct = timeouts.get(request);
      if (direct) direct(seconds); else target.timeout(originals.get(request) ?? request, seconds);
    };
    if (property === "ref") return () => { front.ref(); target.ref(); };
    if (property === "unref") return () => { front.unref(); target.unref(); };
    if (property === "pendingRequests") return target.pendingRequests + media.size;
    if (property === "reload") return (reload: Parameters<S["reload"]>[0]) => {
      const fetch = reload.fetch;
      if (fetch) dispatchMedia = async (request, server) => await fetch.call(server, request as never, server) ?? undefined;
      target.reload(fetch ? { ...reload, fetch: (request: Request) => fetch.call(facade, normalizeRequest(request) as never, facade) } as never : reload);
      if (reload.routes) {
        const routes = reload.routes as Record<string, unknown>;
        dispatchMedia = async (request, server) => {
          const route = routes[new URL(request.url).pathname];
          if (route instanceof Response) return route.clone();
          const handler = typeof route === "function" ? route
            : route && typeof route === "object" ? (route as Record<string, unknown>)[request.method] : undefined;
          if (typeof handler === "function") return await handler(request, server) as Response | undefined;
          // Bun's fetch() invokes its current fallback, not its route table.
          return await target.fetch(request);
        };
      }
    };
    const value = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  return { server: facade, ready: readiness.promise, normalizeRequest, listening: () => front.listening };
}
