import { createServer, request as httpRequest, Agent, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { connect, type AddressInfo, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { Server, SocketAddress } from "bun";
import type { MetricsRegistry } from "../debug/metrics";

/** The existing Bun listener must be private HTTP on a loopback ephemeral port.
 * Keep its literal HTMLBundle routes and WebSocket handlers at their callsite.
 * Its fetch callback uses boundary.normalizeRequest(req) and boundary.server.
 */
export type MediaHttpBoundaryOptions<S extends Server<any>> = {
  server: S;
  hostname: string;
  port: number;
  tls?: { cert: string | Buffer; key: string | Buffer };
  isMediaRequest: (request: Request) => boolean;
  metrics?: MetricsRegistry;
  /** The SAME authenticated route/Hub dispatch used by the Bun assembly. */
  fetch: (request: Request, server: S) => Response | undefined | Promise<Response | undefined>;
};

export type MediaHttpBoundary<S extends Server<any>> = {
  /** Bun-compatible public listener facade, including stop, reload and upgrades. */
  server: S;
  /** Resolves after the public HTTP/TLS listener is accepting connections. */
  ready: Promise<void>;
  /** Restores public URL/TLS and peer context on internally proxied Bun requests. */
  normalizeRequest: (request: Request) => Request;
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
const UPGRADE_LINGER_MS = 2000;

/** Finds the end (CRLF CRLF) of an answer's header block across reads, keeping
 * at most `limit` bytes of it. `feed` returns the finished block and the bytes
 * after it, "pending" while it is unfinished, or "overflow" once it would
 * pass the limit; `onLength` reports how many bytes are kept. */
function createAnswerHeadScanner(limit: number, onLength: (length: number) => void) {
  let chunks: Buffer[] = [], length = 0, matched = 0;
  const setLength = (next: number) => { length = next; onLength(next); };
  return {
    reset() { chunks = []; matched = 0; if (length) setLength(0); },
    feed(data: Buffer): { block: Buffer; rest: Buffer } | "pending" | "overflow" {
      let end = -1;
      for (let k = 0; k < data.length; k++) {
        const byte = data[k]!;
        matched = byte === (matched % 2 === 0 ? 0x0d : 0x0a) ? matched + 1 : byte === 0x0d ? 1 : 0;
        if (matched === 4) { end = k + 1; break; }
      }
      if (length + (end < 0 ? data.length : end) > limit) { this.reset(); return "overflow"; }
      if (end < 0) { chunks.push(data); setLength(length + data.length); return "pending"; }
      const block = Buffer.concat([...chunks, data.subarray(0, end)]);
      this.reset();
      return { block, rest: data.subarray(end) };
    },
  };
}

/** Tracks where an HTTP/1.1 answer's body ends as its bytes pass through.
 * `feed` returns how many leading bytes of `data` belong to the body; `done`
 * turns true at its end; `framed` turns false once the framing is broken or
 * out of bounds, leaving the answer to end with the connection. */
type BodyFramingTracker = { feed: (data: Buffer) => number; readonly done: boolean; readonly framed: boolean };

/** Strips HTTP optional whitespace (SP and HTAB) only, unlike `trim()`. */
const trimOws = (text: string) => text.replace(/^[ \t]+|[ \t]+$/g, "");

/** The end of a final answer's body (RFC 9112 6.3): none for a HEAD request
 * or a 204/304, the chunked framing when it is the last of a well-formed
 * transfer-coding list, or
 * a single Content-Length of at most 15 significant digits (an exact number).
 * Anything else is delimited by the connection's close, which `undefined`
 * stands for. Exported for its unit tests. */
export function createBodyFramingTracker(method: string | undefined, status: string | undefined, headerLines: string[]): BodyFramingTracker | undefined {
  // A folded (obs-fold) line anywhere continues some field whose value this
  // line-by-line reading would get wrong, so it breaks the framing, even of
  // an answer that would otherwise have no body.
  if (headerLines.some(line => line.startsWith(" ") || line.startsWith("\t"))) return undefined;
  if (method === "HEAD" || status === "204" || status === "304") return fixedBodyEnd(0);
  const values = (name: string) => headerLines.flatMap(line => {
    const colon = line.indexOf(":");
    return colon > 0 && line.slice(0, colon).toLowerCase() === name ? [trimOws(line.slice(colon + 1))] : [];
  });
  // Every listed coding must be a plain token (no parameters, no empty
  // element), with chunked only last; otherwise the framing is broken. Any Transfer-Encoding, even an
  // empty one, rules out Content-Length.
  const transferEncodings = values("transfer-encoding");
  if (transferEncodings.length) {
    const codings = transferEncodings.join(",").split(",").map(coding => trimOws(coding).toLowerCase());
    if (!codings.every(coding => /^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(coding))) return undefined;
    if (codings.slice(0, -1).includes("chunked")) return undefined;
    return codings.at(-1) === "chunked" ? chunkedBodyEnd() : undefined;
  }
  const lengths = values("content-length");
  const length = lengths.length === 1 ? /^0*(\d{0,15})$/.exec(lengths[0]!) : null;
  return length && lengths[0] !== "" ? fixedBodyEnd(Number(length[1] || "0")) : undefined;
}
function fixedBodyEnd(length: number): BodyFramingTracker {
  let remaining = length;
  return { get done() { return remaining === 0; }, framed: true,
    feed: data => { const taken = Math.min(remaining, data.length); remaining -= taken; return taken; } };
}
/** Chunk-size lines, chunk data with its CRLF, then trailer lines up to an
 * empty one, every line ended by CRLF. Only line ends matter, so a line is
 * never stored: the chunk size's hex digits are read, leading zeroes skipped
 * and at most 13 significant ones kept (an exact number); an extension must
 * start with `;`, after optional spaces or tabs, and the rest of its line,
 * like a trailer's, is skipped whatever its length. Anything else (a bare LF,
 * a CR not before LF, other text after the size, a chunk not followed by
 * CRLF) stops the tracking, leaving the answer to end with the connection. */
function chunkedBodyEnd(): BodyFramingTracker {
  let state: "size" | "data" | "data-end" | "trailer" | "done" | "unframed" = "size";
  // Within a size line: reading digits, then spaces or tabs, then an extension.
  let sizePart: "digits" | "space" | "extension" = "digits";
  // The chunk size's hex digits after leading zeroes, and whether it had any.
  let significantHex = "", sawSizeDigit = false, lineLength = 0, remaining = 0, afterCr = false;
  const lineEnd = () => {
    if (state === "size") {
      if (!sawSizeDigit || sizePart === "space") state = "unframed";
      else state = (remaining = significantHex === "" ? 0 : Number.parseInt(significantHex, 16)) === 0 ? "trailer" : "data";
    } else if (state === "data-end") state = lineLength === 0 ? "size" : "unframed";
    else if (lineLength === 0) state = "done";
    sizePart = "digits"; significantHex = ""; sawSizeDigit = false; lineLength = 0;
  };
  const sizeByte = (byte: number) => {
    const char = String.fromCharCode(byte);
    if (sizePart === "extension") return;
    if (char === ";") { sizePart = "extension"; return; }
    if (char === " " || char === "\t") { if (sawSizeDigit) sizePart = "space"; else state = "unframed"; return; }
    if (sizePart !== "digits" || !/[0-9a-fA-F]/.test(char)) { state = "unframed"; return; }
    sawSizeDigit = true;
    if (significantHex !== "" || char !== "0") { significantHex += char; if (significantHex.length > 13) state = "unframed"; }
  };
  return { get done() { return state === "done"; }, get framed() { return state !== "unframed"; }, feed: data => {
    let i = 0;
    while (i < data.length && state !== "done") {
      if (state === "unframed") return data.length;
      if (state === "data") {
        const taken = Math.min(remaining, data.length - i); i += taken; remaining -= taken;
        if (remaining === 0) state = "data-end";
        continue;
      }
      const byte = data[i++]!;
      if (afterCr) { afterCr = false; if (byte === 0x0a) lineEnd(); else state = "unframed"; continue; }
      if (byte === 0x0d) { afterCr = true; continue; }
      if (byte === 0x0a) { state = "unframed"; continue; }
      lineLength++;
      if (state === "size") sizeByte(byte);
    }
    return i;
  } };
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
  /** Any Transfer-Encoding, or a Content-Length that is not one run of
   * decimal digits worth zero, declares a body (or is malformed). */
  function declaresBody(request: IncomingMessage): boolean {
    const lengths: string[] = [];
    for (let i = 0; i < request.rawHeaders.length; i += 2) {
      const name = request.rawHeaders[i]!.toLowerCase();
      if (name === "transfer-encoding") return true;
      if (name === "content-length") lengths.push(request.rawHeaders[i + 1]!.trim());
    }
    return lengths.length > 1 || (lengths.length === 1 && !/^0+$/.test(lengths[0]!));
  }
  function webRequest(request: IncomingMessage, context: Context, signal: AbortSignal): Request {
    const headers = new Headers();
    for (let i = 0; i < request.rawHeaders.length; i += 2) headers.append(request.rawHeaders[i]!, request.rawHeaders[i + 1]!);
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
  //   private 101      relay, write the held bytes -> accepted; the private
  //                    side stays paused until the 101 has been flushed
  //   private final    relay with Connection: close, drop held -> refused
  //   answer complete  refused: destroy the private side, retire the
  //                    client side
  //   private close    retire the client side (a private error is followed
  //   or error         by its close, so it takes the same path)
  //   client close     destroy the private side
  //
  // Retiring the client side has its own states, tabled at retireClient.
  //
  // A refused connection is never reused: reused, the browser's next request
  // (WebKit sends one) would skip the media writer and be correlated with the
  // refused upgrade's URL. Bun accepts only WebSocket, so other Upgrade
  // protocols are always refused. Clients may not send data before a 101
  // (RFC 6455 4.1, RFC 9113 3.2), so the hold is bounded and excess closes
  // the connection rather than pausing reads, which would hide a later EOF.
  // The forwarded request still asks Bun to close after a refusal; the
  // boundary does not depend on it.
  front.on("upgrade", (request, socket, head) => {
    try {
      // Browsers never send an upgrade with a body (a WebSocket handshake is
      // a bodyless GET; fetch forbids Upgrade). Bun's node:http delivers such
      // a body on the request stream, which this relay does not carry.
      if (declaresBody(request)) {
        socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n", () => socket.destroy());
        return;
      }
      relayUpgrade(request, socket, head);
    } catch { socket.destroy(); }
  });
  function relayUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    // Resolved first: a Host that forms no URL throws before any private
    // connection exists, and the caller destroys the public socket.
    const context = incomingContext(request);
    if (head.length > HELD_UPGRADE_INPUT_LIMIT) { socket.destroy(); return; }
    const upstream = connect({ host: innerHost, port: innerPort });
    try { runUpgradeRelay(request, socket, head, upstream, context); } catch (error) { upstream.destroy(); throw error; }
  }
  function runUpgradeRelay(request: IncomingMessage, socket: Duplex, head: Buffer, upstream: Socket, context: Context): void {
    correlate(upstream, context);
    let phase: "connecting" | "pending" | "accepted" | "refused" = "connecting";
    let clientEnded = false, endHeld = false, heldBytes = 0;
    const held: Buffer[] = [];
    // Gauges of what upgrades awaiting their final answer hold.
    const dropHeld = () => { options.metrics?.inc("media.upgrade_held_bytes", -heldBytes); held.length = 0; heldBytes = 0; };
    const holdEnd = (holding: boolean) => {
      if (holding !== endHeld) { endHeld = holding; options.metrics?.inc("media.upgrade_held_ends", holding ? 1 : -1); }
    };
    // Writes to the client honour backpressure: the private side pauses
    // until the client drains, and resumes only if it is still being read.
    let waitingForClientDrain = false, readingUpstream = true;
    const markClientBackpressure = () => { if (!waitingForClientDrain) { waitingForClientDrain = true; options.metrics?.inc("media.upgrade_backpressure_active", 1); } };
    const clearClientBackpressure = () => { if (waitingForClientDrain) { waitingForClientDrain = false; options.metrics?.inc("media.upgrade_backpressure_active", -1); } };
    // Every answer byte written toward the client is counted, so tests can
    // compare what was queued with what arrived.
    const countAnswer = (data: Buffer) => { options.metrics?.inc("media.upgrade_answer_bytes_total", data.length); return data; };
    const writeClient = (data: Buffer) => {
      if (socket.write(countAnswer(data)) || waitingForClientDrain) return;
      markClientBackpressure(); upstream.pause();
      socket.once("drain", () => { clearClientBackpressure(); if (readingUpstream) upstream.resume(); });
    };
    const resetUpgradeBookkeeping = () => { dropHeld(); holdEnd(false); clearClientBackpressure(); answerHead.reset(); };
    const forwardEnd = () => {
      if (!clientEnded || upstream.writableEnded) return;
      const canForwardClientEof = phase === "accepted" || phase === "refused" || (phase === "pending" && heldBytes === 0);
      if (canForwardClientEof) upstream.end();
      holdEnd(!canForwardClientEof);
    };
    const closeBoth = () => { retireClient("abort"); upstream.destroy(); };
    const hold = (chunk: Buffer) => {
      if (heldBytes + chunk.length > HELD_UPGRADE_INPUT_LIMIT) { closeBoth(); return; }
      held.push(chunk); heldBytes += chunk.length; options.metrics?.inc("media.upgrade_held_bytes", chunk.length);
    };
    // Retiring the client side, owned by retireClient for every phase:
    //
    //   state      event                                     next
    //   open       private close or error, refused answer    draining: stop
    //              complete ("drain")                        holding input, discard
    //                                                        it, end the write side
    //   open       overflow, client error ("abort")          destroyed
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
    let clientState: "open" | "draining" | "lingering" | "destroyed" = "open";
    let lingerTimer: ReturnType<typeof setTimeout> | undefined;
    const destroyClient = () => {
      clientState = "destroyed"; clearTimeout(lingerTimer); lingering.delete(socket); socket.destroy();
    };
    const linger = () => {
      if (clientState !== "draining") return;
      if (shuttingDown || socket.readableEnded) { destroyClient(); return; }
      clientState = "lingering"; lingering.add(socket);
      lingerTimer = setTimeout(destroyClient, UPGRADE_LINGER_MS);
      socket.once("end", destroyClient);
    };
    function retireClient(how: "drain" | "abort") {
      if (clientState === "destroyed") return;
      if (how === "abort") { destroyClient(); return; }
      if (clientState !== "open") return;
      clientState = "draining";
      socket.off("data", hold); socket.unpipe(upstream); upstream.unpipe(socket);
      socket.resume(); // no listener: client input is read and discarded
      if (socket.writableFinished) linger();
      else if (socket.writableEnded) socket.once("finish", linger);
      else socket.end(linger);
    }
    // A private error is followed by its close, which retires the client side
    // through the draining path rather than discarding queued bytes.
    upstream.on("error", () => {}); socket.on("error", () => { retireClient("abort"); upstream.destroy(); });
    socket.on("close", () => { if (clientState !== "destroyed") destroyClient(); upstream.destroy(); resetUpgradeBookkeeping(); });
    upstream.on("close", () => { resetUpgradeBookkeeping(); retireClient("drain"); });
    if (head.length) hold(head);
    socket.on("data", hold);
    socket.once("end", () => { clientEnded = true; forwardEnd(); });
    upstream.once("connect", () => {
      upstream.write(`${request.method} ${request.url} HTTP/${request.httpVersion}\r\n`);
      let hasConnectionHeader = false;
      for (let i = 0; i < request.rawHeaders.length; i += 2) {
        const name = request.rawHeaders[i]!, connectionSuffix = name.toLowerCase() === "connection" ? ", close" : "";
        hasConnectionHeader ||= connectionSuffix !== "";
        upstream.write(`${name}: ${request.rawHeaders[i + 1]}${connectionSuffix}\r\n`);
      }
      upstream.write(hasConnectionHeader ? "\r\n" : "Connection: close\r\n\r\n");
      phase = "pending"; forwardEnd();
    });
    // Answer header blocks; the bytes of an unfinished one are a gauge.
    let answerHeadLength = 0;
    const answerHead = createAnswerHeadScanner(UPGRADE_ANSWER_HEAD_LIMIT, length => {
      options.metrics?.inc("media.upgrade_answer_head_bytes", length - answerHeadLength); answerHeadLength = length;
    });
    const onUpgradeResponseData = (data: Buffer) => {
      for (;;) {
        const scanned = answerHead.feed(data);
        if (scanned === "pending") return;
        if (scanned === "overflow") { closeBoth(); return; }
        const { block, rest } = scanned;
        const lines = block.toString("latin1", 0, block.length - 4).split("\r\n");
        const status = /^HTTP\/1\.[01] (\d{3})( |$)/.exec(lines[0]!)?.[1];
        if (status?.startsWith("1") && status !== "101") { writeClient(block); data = rest; continue; }
        upstream.pause(); upstream.off("data", onUpgradeResponseData); socket.off("data", hold);
        readingUpstream = false;
        if (status === "101") {
          // The 101 and what followed it reach the client first; the private
          // side stays paused until they have been flushed, then the pipes
          // take over flow control in both directions.
          phase = "accepted";
          for (const chunk of held) upstream.write(chunk);
          dropHeld(); forwardEnd();
          // Counted as paused for the client until the write callback says
          // the handoff has been flushed; write() returning true only means
          // it is below the high-water mark.
          socket.pause();
          markClientBackpressure();
          socket.write(countAnswer(Buffer.concat([block, rest])), error => {
            clearClientBackpressure();
            // Neither pipe ends the other side: the private side's close retires
            // the client side, the client's EOF is forwarded by forwardEnd.
            if (!error && clientState === "open") { socket.pipe(upstream, { end: false }); upstream.pipe(socket, { end: false }); }
          });
          return;
        }
        phase = "refused";
        // The Connection field is replaced, continuation lines included.
        let inConnection = false;
        const kept = lines.filter(line => {
          inConnection = /^[ \t]/.test(line) ? inConnection : /^connection\s*:/i.test(line);
          return !inConnection;
        });
        writeClient(Buffer.from(`${kept.join("\r\n")}\r\nConnection: close\r\n\r\n`, "latin1"));
        socket.resume(); // discard what the browser sends next
        dropHeld(); forwardEnd();
        relayRefusedBody(createBodyFramingTracker(request.method, status, lines.slice(1)), rest);
        return;
      }
    };
    upstream.on("data", onUpgradeResponseData);
    // Relays a refused answer's body with backpressure. At the end its framing
    // gives, the private side is destroyed at once (the application has given
    // its whole answer) and the client side is ended, then destroyed once the
    // answer has drained to it; without framing, the private side's close
    // ends it.
    const relayRefusedBody = (body: BodyFramingTracker | undefined, first: Buffer) => {
      const relay = (data: Buffer) => {
        const taken = body ? body.feed(data) : data.length;
        if (taken > 0) writeClient(data.subarray(0, taken));
        if (body?.done) { readingUpstream = false; upstream.off("data", relay); retireClient("drain"); upstream.destroy(); }
      };
      upstream.on("data", relay);
      readingUpstream = true;
      relay(first);
      if (readingUpstream && !waitingForClientDrain) upstream.resume();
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
  return { server: facade, ready: readiness.promise, normalizeRequest };
}
