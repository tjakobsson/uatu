// The bun:test assertions over raw HTTP connections; the connection itself,
// and the request and answer helpers, are runner-neutral in raw-http.ts.

import { expect } from "bun:test";
import type { RawHttpConnection } from "./raw-http";

export * from "./raw-http";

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
