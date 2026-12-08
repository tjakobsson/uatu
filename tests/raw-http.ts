// A raw TCP (or TLS) client for tests that must control the HTTP wire: what
// is sent in one write, whether the connection is reused, and who closes it.
// Fetch and WebSocket clients hide all three. Runner-neutral: Bun's tests
// and Playwright's share it; the bun:test assertions are in
// raw-http-connection.ts.

import { connect, type Socket } from "node:net";
import { connect as connectTls } from "node:tls";

type RawHttpResponse = { status: number; head: string; body: string };

export type RawHttpConnection = {
  socket: Socket;
  /** Everything received since the last `clear()`, as latin1 text. */
  received: () => string;
  clear: () => void;
  /** The server has ended its side (FIN). */
  ended: () => boolean;
  closed: () => boolean;
  /** The first complete final response in `received()`, skipping any
   * informational (1xx other than 101) blocks before it. It understands
   * Content-Length framing only: without that header the body is empty. */
  contentLengthResponse: () => RawHttpResponse | undefined;
};

/** `allowHalfOpen` keeps the client's write side open after the server's FIN,
 * as a client that never closes would. `tls` speaks TLS to the port,
 * accepting any certificate (tests use self-signed ones). */
export function openRawHttpConnection(port: number, options: { allowHalfOpen?: boolean; tls?: boolean } = {}): RawHttpConnection {
  const allowHalfOpen = options.allowHalfOpen ?? false;
  const socket: Socket = options.tls
    ? connectTls({ port, host: "127.0.0.1", rejectUnauthorized: false, allowHalfOpen } as Parameters<typeof connectTls>[0])
    : connect({ port, host: "127.0.0.1", allowHalfOpen });
  let received = "", ended = false, closed = false;
  socket.on("data", data => { received += data.toString("latin1"); });
  socket.on("end", () => { ended = true; });
  socket.on("close", () => { closed = true; });
  socket.on("error", () => {});
  return {
    socket,
    received: () => received,
    clear: () => { received = ""; },
    ended: () => ended,
    closed: () => closed,
    contentLengthResponse: () => {
      const final = finalAnswerHead(received);
      if (!final) return undefined;
      const length = Number(/^content-length:\s*(\d+)/im.exec(final.head)?.[1] ?? 0);
      if (received.length < final.end + length) return undefined;
      return { status: final.status, head: final.head, body: received.slice(final.end, final.end + length) };
    },
  };
}

/** The first final answer's head in raw HTTP text, skipping informational
 * (1xx other than 101) answers before it: its status line, status, header
 * lines, and where its head ends; undefined until that head is complete. */
export function finalAnswerHead(text: string): { statusLine: string; status: number; head: string; end: number } | undefined {
  const match = /^(?:HTTP\/1\.1 1(?!01)\d\d[^\r]*\r\n(?:[^\r]+\r\n)*\r\n)*(HTTP\/1\.1 (\d{3})[^\r]*)\r\n([\s\S]*?)\r\n\r\n/.exec(text);
  if (!match) return undefined;
  return { statusLine: match[1]!, status: Number(match[2]), head: match[3]!, end: match[0].length };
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

