// A raw TCP client for tests that must control the HTTP wire: what is sent
// in one write, whether the connection is reused, and who closes it. Fetch
// and WebSocket clients hide all three.

import { expect } from "bun:test";
import { connect, type Socket } from "node:net";

type RawHttpResponse = { status: number; head: string; body: string };

type RawHttpConnection = {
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
 * as a client that never closes would. */
export function openRawHttpConnection(port: number, options: { allowHalfOpen?: boolean } = {}): RawHttpConnection {
  const socket = connect({ port, host: "127.0.0.1", allowHalfOpen: options.allowHalfOpen ?? false });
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
      const head = /^(?:HTTP\/1\.1 1(?!01)\d\d[^\r]*\r\n(?:[^\r]+\r\n)*\r\n)*HTTP\/1\.1 (\d{3})[^\r]*\r\n([\s\S]*?)\r\n\r\n/.exec(received);
      if (!head) return undefined;
      const length = Number(/^content-length:\s*(\d+)/im.exec(head[2]!)?.[1] ?? 0);
      if (received.length < head[0].length + length) return undefined;
      return { status: Number(head[1]), head: head[2]!, body: received.slice(head[0].length, head[0].length + length) };
    },
  };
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

/** Opens a raw connection and registers its teardown with the caller. */
export function openRawHttpConnectionWithTeardown(port: number, addDisposal: (dispose: () => unknown) => void,
  options?: { allowHalfOpen?: boolean }): RawHttpConnection {
  const connection = openRawHttpConnection(port, options);
  addDisposal(() => connection.socket.destroy());
  return connection;
}

/** After a refused upgrade's answer: it says `Connection: close`, and a
 * request sent next on the connection is accepted by the connection (its
 * write succeeds) but gets nothing before the server ends its side. The
 * connection must keep its own side open (`allowHalfOpen`), so the server's
 * FIN does not close it before the follow-up is written. `wait` is the
 * caller's event wait. */
export async function expectRefusedConnectionNotReused(connection: RawHttpConnection, nextRequest: string,
  wait: (check: () => boolean) => Promise<unknown>): Promise<void> {
  expect(connection.socket.allowHalfOpen).toBe(true);
  expect(connection.contentLengthResponse()?.head).toMatch(/^connection: close$/im);
  connection.clear();
  let written: Error | null | undefined;
  connection.socket.write(nextRequest, error => { written = error ?? null; });
  await wait(() => written !== undefined);
  expect(written).toBeNull();
  await wait(() => connection.ended());
  expect(connection.received()).toBe("");
  connection.socket.end();
  await wait(() => connection.closed());
}
