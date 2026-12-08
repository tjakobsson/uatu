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

import { test, expect } from "./hub-fixtures";
import { finalAnswerHead, openRawHttpConnection, websocketUpgradeRequest } from "../raw-http";

test.use({ browserName: "webkit" });

test("after a refused WebSocket upgrade, the page's next fetches get their own answers", async ({ hub, hubContext }) => {
  const page = await hubContext.newPage();
  const sessionUrl = hub.workspaces[0]!.sessionUrl;
  await page.goto(sessionUrl);
  await expect(page.locator("#connection-state .connection-label")).toHaveText("Connected");

  // The Hub refuses this upgrade over HTTP, with a 404 rather than a 101,
  // as it does for the browser below: a raw request with the page's cookies.
  const cookie = (await hubContext.cookies(hub.origin)).map(({ name, value }) => `${name}=${value}`).join("; ");
  const { host, port } = new URL(hub.origin);
  const raw = openRawHttpConnection(Number(port));
  try {
    raw.socket.write(websocketUpgradeRequest("/_bun/hmr", host, { Origin: hub.origin, Cookie: cookie }));
    await expect.poll(() => finalAnswerHead(raw.received())?.statusLine).toBe("HTTP/1.1 404 Not Found");
  } finally { raw.socket.destroy(); }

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
