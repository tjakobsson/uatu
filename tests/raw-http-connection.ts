// A raw TCP client for tests that must control the HTTP wire: what is sent
// in one write, whether the connection is reused, and who closes it. Fetch
// and WebSocket clients hide all three.

import { connect, type Socket } from "node:net";

export type RawHttpResponse = { status: number; head: string; body: string };

export type RawHttpConnection = {
  socket: Socket;
  /** Everything received since the last `clear()`, as latin1 text. */
  received: () => string;
  clear: () => void;
  /** The server has ended its side (FIN). */
  ended: () => boolean;
  closed: () => boolean;
  /** The first complete Content-Length-delimited response in `received()`. */
  response: () => RawHttpResponse | undefined;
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
    response: () => {
      const head = /^HTTP\/1\.1 (\d{3})[^\r]*\r\n([\s\S]*?)\r\n\r\n/.exec(received);
      if (!head) return undefined;
      const length = Number(/^content-length:\s*(\d+)/im.exec(head[2]!)?.[1] ?? 0);
      if (received.length < head[0].length + length) return undefined;
      return { status: Number(head[1]), head: head[2]!, body: received.slice(head[0].length, head[0].length + length) };
    },
  };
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
