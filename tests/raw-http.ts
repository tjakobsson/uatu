// A raw TCP (or TLS) client for tests that must control the HTTP wire: what
// is sent in one write, whether the connection is reused, and who closes it.
// Fetch and WebSocket clients hide all three. Runner-neutral: Bun's tests
// and Playwright's share it; the bun:test assertions are in
// raw-http-assertions.ts.

import { connect, type Socket } from "node:net";
import { connect as connectTls } from "node:tls";

/** A final answer: its status, its header lines (`headerText`, without the
 * status line) and its Content-Length body. */
type RawHttpResponse = { status: number; headerText: string; body: string };

export type RawHttpConnection = {
  socket: Socket;
  /** Everything received since the last `clear()`, as latin1 text. */
  received: () => string;
  clear: () => void;
  /** The server has ended its side (FIN). */
  ended: () => boolean;
  closed: () => boolean;
  /** The socket errors seen so far, by code (a reset is `ECONNRESET`). */
  errors: () => string[];
  /** The first complete final response in `received()`, skipping any
   * informational (1xx other than 101) blocks before it. It understands
   * Content-Length framing only: without that header the body is empty. */
  contentLengthResponse: () => RawHttpResponse | undefined;
};

/** Where a test's raw connections go: a loopback port and the matching
 * `Host` value. */
export type HttpEndpoint = { port: number; host: string };

/** The endpoint of a loopback listener that has its port (listening). */
export function loopbackEndpoint(port: number | undefined): HttpEndpoint {
  if (port === undefined) throw new Error("the listener has no port: it is not listening");
  return { port, host: `127.0.0.1:${port}` };
}

/** The certificate a TLS client trusts (a test's self-signed one), and the
 * name to check it against when not the address dialled (127.0.0.1). */
export type RawTlsTrust = { ca: string | Buffer; servername?: string };

/** `allowHalfOpen` keeps the client's write side open after the server's FIN,
 * as a client that never closes would. `tls` speaks TLS to the port and
 * verifies the server's certificate against `tls.ca`. */
export function openRawHttpConnection(port: number, options: { allowHalfOpen?: boolean; tls?: RawTlsTrust } = {}): RawHttpConnection {
  const allowHalfOpen = options.allowHalfOpen ?? false;
  const socket: Socket = options.tls
    ? connectTls({ port, host: "127.0.0.1", ca: options.tls.ca, servername: options.tls.servername, allowHalfOpen } as Parameters<typeof connectTls>[0])
    : connect({ port, host: "127.0.0.1", allowHalfOpen });
  let received = "", ended = false, closed = false;
  socket.on("data", data => { received += data.toString("latin1"); });
  socket.on("end", () => { ended = true; });
  socket.on("close", () => { closed = true; });
  const errors: string[] = [];
  socket.on("error", error => { errors.push((error as NodeJS.ErrnoException).code ?? String(error)); });
  return {
    socket,
    received: () => received,
    clear: () => { received = ""; },
    ended: () => ended,
    closed: () => closed,
    errors: () => [...errors],
    contentLengthResponse: () => {
      const final = finalAnswerHead(received);
      if (!final) return undefined;
      const length = Number(/^content-length:\s*(\d+)/im.exec(final.headerText)?.[1] ?? 0);
      if (received.length < final.end + length) return undefined;
      return { status: final.status, headerText: final.headerText, body: received.slice(final.end, final.end + length) };
    },
  };
}

/** The first final answer's head in raw HTTP text, skipping informational
 * (1xx other than 101) answers before it: its status line, status, header
 * lines (`headerText`), and where its head ends; undefined until that head is complete, or
 * if a head is not an HTTP/1.1 answer. Heads are split at CRLF CRLF, one
 * after another, so an informational answer is never taken for the final
 * one. */
export function finalAnswerHead(text: string): { statusLine: string; status: number; headerText: string; end: number } | undefined {
  for (let start = 0; ;) {
    const blockEnd = text.indexOf("\r\n\r\n", start);
    if (blockEnd < 0) return undefined;
    const block = text.slice(start, blockEnd);
    const lineEnd = block.indexOf("\r\n");
    const statusLine = lineEnd < 0 ? block : block.slice(0, lineEnd);
    const status = /^HTTP\/1\.1 (\d{3})(?: |$)/.exec(statusLine)?.[1];
    if (status === undefined) return undefined;
    start = blockEnd + 4;
    if (status.startsWith("1") && status !== "101") continue;
    return { statusLine, status: Number(status), headerText: lineEnd < 0 ? "" : block.slice(lineEnd + 2), end: start };
  }
}

/** What follows the first header block (CRLF CRLF) of raw HTTP text, or ""
 * when the block has not ended yet. */
export function bodyAfterHead(text: string): string {
  const end = text.indexOf("\r\n\r\n");
  return end < 0 ? "" : text.slice(end + 4);
}

/** A WebSocket handshake request; `headers` are extra raw header lines. */
export function websocketUpgradeRequest(target: string, host: string, headers: Record<string, string> = {}): string {
  const extra = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join("");
  return `GET ${target} HTTP/1.1\r\nHost: ${host}\r\n${extra}Connection: Upgrade\r\nUpgrade: websocket\r\n`
    + "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n";
}

/** One masked client text frame (payload under 126 bytes). */
export function maskedTextFrame(text: string): Buffer {
  const payload = Buffer.from(text), mask = Buffer.from([1, 2, 3, 4]);
  return Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, payload.map((byte, i) => byte ^ mask[i % 4]!)]);
}

/** A request carrying `X-After-Handshake`, which only bytes sent after a
 * handshake carry, so a server can tell it was answered. */
export const afterHandshakeRequest = (host: string) => `GET /status HTTP/1.1\r\nHost: ${host}\r\nX-After-Handshake: 1\r\n\r\n`;

/** An h2c upgrade request; `framing` holds any body-framing header lines. */
export const h2cUpgradeRequest = (method: string, target: string, host: string, framing = "", body = "") =>
  `${method} ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\n`
  + `HTTP2-Settings: AAMAAABkAAQAAP__\r\n${framing}\r\n${body}`;

/** A `/socket` handshake with one masked text frame behind it, for one write. */
export const handshakeWithFrame = (host: string, text: string) =>
  Buffer.concat([Buffer.from(websocketUpgradeRequest("/socket", host)), maskedTextFrame(text)]);
