// The media boundary in front of a real Bun listener, for tests that need
// Bun's own HTTP and WebSocket handling behind it (tests that must shape the
// private wire use tests/private-listener-boundary.ts instead).

import type { Server } from "bun";
import type { MetricsRegistry } from "../src/debug/metrics";
import { startMediaHttpBoundary, type MediaHttpBoundary } from "../src/server/media-http-boundary";
import { PeakMetrics, upgradeMetricReaders } from "./private-listener-boundary";
import { loopbackEndpoint } from "./raw-http";

export type BoundaryDispatch = (request: Request, server: Server<{ context: string }>) => Response | undefined | Promise<Response | undefined>;

/** Starts the boundary over a Bun listener that answers with `dispatch`,
 * treating `/api/media` as media. Accepted WebSockets send their `context`
 * when they open and echo each message; `webSocketEvents` records what they
 * saw, in order: `message:<text>` and `close`. `addDisposal` receives the
 * forced stop. */
export function startBunBoundary(dispatch: BoundaryDispatch, addDisposal: (dispose: () => unknown) => void,
  { tls, metrics }: { tls?: { cert: Buffer; key: Buffer }; metrics?: MetricsRegistry } = {}) {
  const webSocketEvents: string[] = [];
  let boundary: MediaHttpBoundary<Server<{ context: string }>> | undefined;
  const inner = Bun.serve<{ context: string }>({ hostname: "127.0.0.1", port: 0, idleTimeout: 0,
    fetch: (request, server) => dispatch(boundary?.normalizeRequest(request) ?? request, boundary?.server ?? server),
    websocket: { open(socket) { socket.send(socket.data.context); },
      message(socket, value) { webSocketEvents.push(`message:${String(value)}`); socket.send(value); },
      close() { webSocketEvents.push("close"); } },
  });
  boundary = startMediaHttpBoundary({ server: inner, hostname: "127.0.0.1", port: 0, tls, metrics,
    isMediaRequest: request => new URL(request.url).pathname === "/api/media", fetch: dispatch,
  });
  addDisposal(() => boundary!.server.stop(true));
  // The public listener has its port as soon as the boundary starts.
  return { ...boundary, ...loopbackEndpoint(boundary.server.port), inner, webSocketEvents };
}

/** A boundary whose application refuses `/refused` and `/stream` upgrades
 * (the latter with an open-ended body, answered once `releaseStreamResponse`
 * is called), accepts `/socket`, and records any request that carries
 * `X-After-Handshake`, which only bytes sent after a handshake carry. */
export function startUpgradeFixture(addDisposal: (dispose: () => unknown) => void) {
  const release = Promise.withResolvers<void>();
  const seen = { afterHandshake: 0, streamRequested: false, streamAborted: false, streamCancelled: false };
  const metrics = new PeakMetrics();
  const app = startBunBoundary(async (request, server) => {
    if (request.headers.has("x-after-handshake")) seen.afterHandshake++;
    const { pathname } = new URL(request.url);
    if (pathname === "/socket" && server.upgrade(request, { data: { context: "open" } })) return;
    if (pathname === "/stream") {
      seen.streamRequested = true;
      request.signal.addEventListener("abort", () => { seen.streamAborted = true; });
      await release.promise;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode(": open\n\n")); },
        cancel() { seen.streamCancelled = true; },
      }), { headers: { "content-type": "text/event-stream" } });
    }
    return pathname === "/refused" ? new Response(`refused ${pathname}`, { status: 404 }) : new Response(`served ${pathname}`);
  }, addDisposal, { metrics });
  return { ...app, seen, releaseStreamResponse: release.resolve, ...upgradeMetricReaders(metrics) };
}

/** Records how `inner.stop` is called. A released listener is checked this
 * way rather than by dialing its port, which another test may bind again. */
export function recordStops(inner: { stop: (force?: boolean) => Promise<void> }) {
  const forces: (boolean | undefined)[] = [];
  const stop = inner.stop.bind(inner);
  inner.stop = force => { forces.push(force); return stop(force); };
  return forces;
}
