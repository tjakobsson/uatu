// The bun:test assertions over raw HTTP connections. The connection itself,
// and the request and answer helpers, are runner-neutral in raw-http.ts;
// import them from there.

import { expect } from "bun:test";
import { UPGRADE_LINGER_MS } from "../src/server/media-http-boundary";
import { recordTimers } from "./media-boundary-doubles";
import { openRawHttpConnection, type RawHttpConnection } from "./raw-http";

/** After a refused upgrade's answer: it says `Connection: close`, and a
 * request sent next on the connection is accepted by the connection (its
 * write succeeds) but gets nothing before the server ends its side. The
 * connection must keep its own side open (`allowHalfOpen`), so the server's
 * FIN does not close it before the follow-up is written. `wait` is the
 * caller's event wait. */
export async function expectRefusedConnectionNotReused(connection: RawHttpConnection, nextRequest: string,
  wait: (check: () => boolean) => Promise<unknown>): Promise<void> {
  expect(connection.socket.allowHalfOpen).toBe(true);
  expect(connection.contentLengthResponse()?.headerText).toMatch(/^connection: close$/im);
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

/** A refused upgrade through a boundary in this process (a Hub's, say), end
 * to end: `upgrade` is sent on a fresh raw connection (TLS with `tls`), its
 * final answer must have `status`, and `nextRequest`, sent next on that
 * connection, must never be answered (expectRefusedConnectionNotReused).
 * The default linger timer is held meanwhile, so the next request is
 * written while the connection lingers however slow the worker, and the
 * check that the linger was armed shows the connection lingered until the
 * client ended it. */
export async function expectRefusedUpgradeNotReused({ port, tls = false, upgrade, status, nextRequest, wait }: {
  port: number; tls?: boolean; upgrade: string; status: number; nextRequest: string;
  wait: (check: () => boolean) => Promise<unknown>;
}): Promise<void> {
  const timers = recordTimers(() => {}, { hold: [UPGRADE_LINGER_MS] });
  const connection = openRawHttpConnection(port, { tls, allowHalfOpen: true });
  try {
    connection.socket.write(upgrade);
    await wait(() => connection.closed() || connection.contentLengthResponse() !== undefined);
    expect(connection.contentLengthResponse()?.status).toBe(status);
    await expectRefusedConnectionNotReused(connection, nextRequest, wait);
    expect(timers.delays()).toContain(UPGRADE_LINGER_MS);
  } finally { connection.socket.destroy(); timers.stop(); }
}
