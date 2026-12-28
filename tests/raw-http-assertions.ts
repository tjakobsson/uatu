// The bun:test assertions over raw HTTP connections. The connection itself,
// and the request and answer helpers, are runner-neutral in raw-http.ts;
// import them from there.

import { expect } from "bun:test";
import { UPGRADE_LINGER_MS } from "../src/server/media-http-boundary";
import { withDefaultLingerHeld } from "./media-boundary-doubles";
import { openRawHttpConnection, type RawHttpConnection, type RawTlsTrust } from "./raw-http";
import { waitFor } from "./wait";

/** After a refused upgrade's answer: it says `Connection: close`, and a
 * request sent next on the connection is accepted by the connection (its
 * write succeeds) but gets nothing before the server ends its side. The
 * connection must keep its own side open (`allowHalfOpen`), so the server's
 * FIN does not close it before the follow-up is written. */
export async function expectRefusedConnectionNotReused(connection: RawHttpConnection, nextRequest: string): Promise<void> {
  expect(connection.socket.allowHalfOpen).toBe(true);
  expect(connection.contentLengthResponse()?.headerText).toMatch(/^connection: close$/im);
  connection.clear();
  let written: Error | null | undefined;
  connection.socket.write(nextRequest, error => { written = error ?? null; });
  await waitFor(() => written !== undefined, "the next request's write to complete");
  expect(written).toBeNull();
  await waitFor(() => connection.ended(), "the server to end the refused connection");
  expect(connection.received()).toBe("");
  connection.socket.end();
  await waitFor(() => connection.closed(), "the refused connection to close");
}

/** A refused upgrade through a boundary in this process (a Hub's, say), end
 * to end: `upgrade` is sent on a fresh raw connection (over TLS, trusting
 * `tls.ca`, with `tls`), its
 * final answer must have `status`, and `nextRequest`, sent next on that
 * connection, must never be answered (expectRefusedConnectionNotReused).
 * The default linger timer is held meanwhile, so the next request is
 * written while the connection lingers however slow the worker, and the
 * check that the linger was armed shows the connection lingered until the
 * client ended it. */
export async function expectRefusedUpgradeNotReused({ port, tls, upgrade, status, nextRequest }: {
  port: number; tls?: RawTlsTrust; upgrade: string; status: number; nextRequest: string;
}): Promise<void> {
  await withDefaultLingerHeld(async timers => {
    const connection = openRawHttpConnection(port, { tls, allowHalfOpen: true });
    try {
      connection.socket.write(upgrade);
      await waitFor(() => connection.closed() || connection.contentLengthResponse() !== undefined, "the upgrade's final answer");
      expect(connection.contentLengthResponse()?.status).toBe(status);
      await expectRefusedConnectionNotReused(connection, nextRequest);
      expect(timers.delays()).toContain(UPGRADE_LINGER_MS);
    } finally { connection.socket.destroy(); }
  });
}
