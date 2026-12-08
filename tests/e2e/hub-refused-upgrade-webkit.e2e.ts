// A WebSocket upgrade the Hub refuses, from WebKit. Chromium drops a refused
// upgrade's connection; WebKit keeps it and sends its next request on it.
// The media boundary used to keep that connection as a raw tunnel tied to the
// refused upgrade, so the next fetch was answered as the upgrade's URL. A
// source-run Hub's dev bundle hit it on every boot: its HMR client's refused
// `/_bun/hmr` took the shell's state fetch with it, and the shell never
// booted.
//
// `browserName` cannot be overridden per describe (it forces a new worker),
// so this journey lives in its own file.

import { connect } from "node:net";
import { test, expect } from "./hub-fixtures";

test.use({ browserName: "webkit" });

/** The status line of the Hub's final answer to a WebSocket upgrade of
 * `path`, sent over a raw connection with the browser's cookies. */
async function upgradeAnswerStatus(origin: string, path: string, cookie: string): Promise<string> {
  const { hostname, port, host } = new URL(origin);
  const socket = connect({ host: hostname, port: Number(port) });
  try {
    let received = "";
    return await new Promise<string>((resolve, reject) => {
      socket.on("error", reject);
      socket.on("data", chunk => {
        received += chunk.toString("latin1");
        // Skip informational answers: the final one decides.
        for (const block of received.split("\r\n\r\n").slice(0, -1)) {
          const status = block.split("\r\n")[0]!;
          if (!/^HTTP\/1\.1 1\d\d /.test(status) || status.startsWith("HTTP/1.1 101 ")) { resolve(status); return; }
        }
      });
      socket.on("close", () => reject(new Error(`no answer to the upgrade: ${JSON.stringify(received)}`)));
      socket.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nOrigin: ${origin}\r\nCookie: ${cookie}\r\nConnection: Upgrade\r\n`
        + "Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n");
    });
  } finally { socket.destroy(); }
}

test("after a refused WebSocket upgrade, the page's next fetches get their own answers", async ({ hub, hubContext }) => {
  const page = await hubContext.newPage();
  const sessionUrl = hub.workspaces[0]!.sessionUrl;
  await page.goto(sessionUrl);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");

  // The Hub refuses this upgrade over HTTP, with a 404 rather than a 101,
  // as it does for the browser below.
  const cookie = (await hubContext.cookies(hub.origin)).map(({ name, value }) => `${name}=${value}`).join("; ");
  expect(await upgradeAnswerStatus(hub.origin, "/_bun/hmr", cookie)).toBe("HTTP/1.1 404 Not Found");

  const attempts = await page.evaluate(async stateUrl => {
    const results: { opened: boolean; status: number }[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      const opened = await new Promise<boolean>(resolve => {
        const socket = new WebSocket(`${location.origin.replace(/^http/, "ws")}/_bun/hmr`);
        socket.onopen = () => { socket.close(); resolve(true); };
        socket.onerror = socket.onclose = () => resolve(false);
      });
      results.push({ opened, status: (await fetch(stateUrl, { cache: "no-store" })).status });
    }
    return results;
  }, new URL("api/state", sessionUrl).href);
  // Every upgrade was refused (never opened), and each next fetch got its
  // own answer.
  expect(attempts).toEqual(Array(3).fill({ opened: false, status: 200 }));
});
