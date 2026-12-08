// A media boundary in front of a raw TCP private listener instead of Bun, for
// tests that must see or shape the private wire: what the boundary forwards,
// when it closes the private side, and answers Bun would never send (one
// that leaves the connection open, or arrives in chosen pieces).

import type { Server } from "bun";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { MetricsRegistry } from "../src/debug/metrics";
import { startMediaHttpBoundary, UPGRADE_METRICS, type MediaHttpBoundaryOptions } from "../src/server/media-http-boundary";
import { bodyAfterHead, loopbackEndpoint, openRawHttpConnection, websocketUpgradeRequest, type HttpEndpoint, type RawHttpConnection } from "./raw-http";
import { waitFor } from "./wait";

/** A registry that also records the highest value each gauge reached. */
export class PeakMetrics extends MetricsRegistry {
  private readonly peaks = new Map<string, number>();
  override inc(name: string, delta = 1): void {
    super.inc(name, delta); this.peaks.set(name, Math.max(this.peak(name), this.get(name)));
  }
  /** The highest value `name` has reached (0 if never set). */
  peak(name: string): number { return this.peaks.get(name) ?? 0; }
  /** Starts `name`'s peak again from its current value, so a test can see
   * what one request raises it to. */
  resetPeak(name: string): void { this.peaks.set(name, this.get(name)); }
}

/** The boundary's upgrade gauges: bytes and client EOFs held for upgrades
 * awaiting their final answer, bytes of unfinished answer header blocks, and
 * upgrades paused for a slow client, and connections retiring. */
export function upgradeMetricReaders(metrics: PeakMetrics) {
  return {
    heldBytes: () => metrics.get(UPGRADE_METRICS.heldBytes),
    heldEnds: () => metrics.get(UPGRADE_METRICS.heldEnds),
    peakHeldEnds: () => metrics.peak(UPGRADE_METRICS.heldEnds),
    peakHeldBytes: () => metrics.peak(UPGRADE_METRICS.heldBytes),
    backpressure: () => metrics.get(UPGRADE_METRICS.backpressure),
    peakBackpressure: () => metrics.peak(UPGRADE_METRICS.backpressure),
    answerHead: () => metrics.get(UPGRADE_METRICS.answerHeadBytes),
    peakAnswerHead: () => metrics.peak(UPGRADE_METRICS.answerHeadBytes),
    answerBytes: () => metrics.get(UPGRADE_METRICS.answerBytes),
    retiring: () => metrics.get(UPGRADE_METRICS.retiring),
    /** The most connections retiring at once: whether retirement started,
     * even if the connection has been destroyed since. */
    peakRetiring: () => metrics.peak(UPGRADE_METRICS.retiring),
    discardedBytes: () => metrics.get(UPGRADE_METRICS.discardedBytes),
  };
}

/** Private connections a boundary opens (pass `connectPrivate` to it), so a
 * test can watch or drive them. `onPipe` runs whenever the boundary pipes
 * one of them, before it does. */
export function capturePrivateConnections(onPipe: (socket: Socket) => void = () => {}) {
  const opened: Socket[] = [];
  return { opened, connectPrivate: (options: { host: string; port: number }) => {
    const socket = connect(options);
    const pipe = socket.pipe.bind(socket);
    socket.pipe = (destination, pipeOptions) => { onPipe(socket); return pipe(destination, pipeOptions); };
    opened.push(socket); return socket;
  } };
}

/** A complete 404 refusal with a Content-Length `body`, as an application
 * sends it. */
export const refusalWithBody = (body: string) => `HTTP/1.1 404 Not Found\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;

/** A well-formed 101 for a WebSocket upgrade, as an application sends it. */
export const ACCEPTED_101 = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n";

/** How the private listener answers the upgrade request: `refuseAndClose`
 * sends a complete 404 and closes its socket, `accept` sends a 101 and keeps
 * the socket open, and a function gets the socket to answer as it likes
 * (it may keep the connection open). */
export type PrivateAnswer = "refuseAndClose" | "accept" | ((socket: Socket) => unknown);

/** Starts the boundary over a raw private listener that records its wire,
 * including the boundary's EOF. The listener answers once `wire.answer()` is
 * called, so a test can send bytes while the answer is pending. `addDisposal` receives the
 * teardown, which destroys accepted sockets so a test that fails before its
 * answer cannot leave half-open connections holding the listener. */
export async function startPrivateListenerBoundary(answerWith: PrivateAnswer,
  addDisposal: (dispose: () => Promise<unknown>) => void,
  boundaryOptions: Pick<MediaHttpBoundaryOptions<Server<undefined>>, "upgradeLingerMs" | "connectPrivate"> = {}) {
  const answer = Promise.withResolvers<void>();
  const wire = { received: "", connections: 0, requested: false, ended: false, closed: false, answer: answer.resolve };
  const accepted = new Set<Socket>();
  const listener = createServer({ allowHalfOpen: true }, socket => {
    wire.connections++; accepted.add(socket);
    socket.on("data", data => {
      wire.received += data.toString("latin1");
      if (wire.requested || !wire.received.includes("\r\n\r\n")) return;
      wire.requested = true;
      void answer.promise.then(() => {
        if (typeof answerWith === "function") answerWith(socket);
        else if (answerWith === "refuseAndClose") socket.end(refusalWithBody("refused"));
        else socket.write(ACCEPTED_101);
      });
    });
    socket.on("error", () => {});
    socket.on("end", () => { wire.ended = true; });
    socket.on("close", () => { wire.closed = true; accepted.delete(socket); });
  });
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
  const port = (listener.address() as AddressInfo).port;
  const inner = { hostname: "127.0.0.1", port, url: new URL(`http://127.0.0.1:${port}/`), stop: async () => {
    for (const socket of accepted) socket.destroy();
    await new Promise(resolve => listener.close(resolve));
  } } as unknown as Server<undefined>;
  const metrics = new PeakMetrics();
  const boundary = startMediaHttpBoundary({ server: inner, hostname: "127.0.0.1", port: 0, metrics, isMediaRequest: () => false,
    fetch: () => undefined, ...boundaryOptions });
  addDisposal(() => boundary.server.stop(true)); await boundary.ready;
  // What reached the private wire after the upgrade request's headers.
  const afterRequest = () => bodyAfterHead(wire.received);
  // The application's sockets that are still open.
  const applicationSockets = () => [...accepted];
  return { ...boundary, wire, ...upgradeMetricReaders(metrics), afterRequest, applicationSockets, ...loopbackEndpoint(boundary.server.port) };
}

type AddDisposal = (dispose: () => unknown) => void;
type BoundaryOptions = Parameters<typeof startPrivateListenerBoundary>[2];

/** A raw client connection to `endpoint`, destroyed by `addDisposal`'s
 * dispose. */
export function openClientConnection(endpoint: HttpEndpoint, addDisposal: AddDisposal, options?: { allowHalfOpen?: boolean }) {
  const connection = openRawHttpConnection(endpoint.port, options);
  addDisposal(() => connection.socket.destroy());
  return connection;
}

/** A client that reads nothing yet and asks `endpoint` to upgrade `target`;
 * it keeps its side open unless `allowHalfOpen` is false. */
export function pausedUpgradeClient(endpoint: HttpEndpoint, addDisposal: AddDisposal, target = "/refused", allowHalfOpen = true) {
  const connection = openClientConnection(endpoint, addDisposal, { allowHalfOpen });
  connection.socket.pause();
  connection.socket.write(websocketUpgradeRequest(target, endpoint.host));
  return connection;
}

/** A boundary whose application answers by running `write` on its socket
 * (answering is released at once); `getApplicationSocket()` is that socket
 * once it has answered. */
export async function startAnsweringBoundary(write: (socket: Socket) => void, addDisposal: AddDisposal, boundaryOptions?: BoundaryOptions) {
  let applicationSocket: Socket | undefined;
  const app = await startPrivateListenerBoundary(socket => { applicationSocket = socket; write(socket); }, addDisposal, boundaryOptions);
  app.wire.answer();
  return { app, getApplicationSocket: () => applicationSocket };
}

/** The application answers an upgrade of `/refused` by running `write` on
 * its socket, for a client that keeps its side open and reads nothing yet;
 * `getApplicationSocket()` is the application's socket once it has
 * answered. */
export async function answerToPausedClient(write: (socket: Socket) => void, addDisposal: AddDisposal, boundaryOptions?: BoundaryOptions) {
  const { app, getApplicationSocket } = await startAnsweringBoundary(write, addDisposal, boundaryOptions);
  const connection = pausedUpgradeClient(app, addDisposal);
  return { app, connection, getApplicationSocket };
}

/** As answerToPausedClient, resolving once the boundary has paused the
 * application for that client, with the application's socket. */
export async function answerQueuedForPausedClient(write: (socket: Socket) => void, addDisposal: AddDisposal, boundaryOptions?: BoundaryOptions) {
  const { app, connection, getApplicationSocket } = await answerToPausedClient(write, addDisposal, boundaryOptions);
  await waitFor(() => app.backpressure() === 1, "the boundary to pause for the client");
  return { app, connection, applicationSocket: getApplicationSocket()! };
}

/** An upgrade of `/socket` the application answers with `answer`, for a
 * client that is paused until the 101 handoff counts as waiting; records,
 * where the boundary starts relaying the tunnel, whether the private side
 * was still paused and the handoff still counted as waiting. */
export async function observeTunnelStart(answer: string, addDisposal: AddDisposal) {
  const tunnelStarts: { paused: boolean; waiting: number }[] = [];
  const privateConnections = capturePrivateConnections(socket => tunnelStarts.push({ paused: socket.isPaused(), waiting: app.backpressure() }));
  const app = await startPrivateListenerBoundary(socket => socket.write(answer), addDisposal, { connectPrivate: privateConnections.connectPrivate });
  app.wire.answer();
  const connection = pausedUpgradeClient(app, addDisposal, "/socket", false);
  await waitFor(() => app.peakBackpressure() === 1, "the 101 handoff to wait");
  connection.socket.resume();
  return { app, connection, tunnelStarts };
}

/** An upgrade of `/refused` the application answers by writing `answer`
 * (latin1) and keeping its connection open, from a client that reads;
 * `getApplicationSocket()` is the application's socket once it has
 * answered. Callers wait for their own condition. */
export async function upgradeAnsweredWith(answer: string, addDisposal: AddDisposal) {
  const { app, getApplicationSocket } = await startAnsweringBoundary(socket => socket.write(answer, "latin1"), addDisposal);
  const connection = openClientConnection(app, addDisposal);
  connection.socket.write(websocketUpgradeRequest("/refused", app.host));
  return { app, connection, getApplicationSocket };
}

/** A refused answer the private listener sends whole while keeping its
 * connection open, which a test closes later through `applicationSocket`;
 * resolves once the answer has begun to arrive. */
export async function refusedAnswerThatStaysOpen(answer: string, addDisposal: AddDisposal) {
  const { app, connection, getApplicationSocket } = await upgradeAnsweredWith(answer, addDisposal);
  await waitFor(() => getApplicationSocket() !== undefined && connection.received().length > 0, "the answer to begin arriving");
  return { app, connection, applicationSocket: getApplicationSocket()! };
}

/** A refusal the application sends and keeps open until the client has
 * received up to `tail`; `whileOpen` runs then, before the application
 * closes and the connection with it. */
export async function refusalRelayedUntilApplicationCloses(answer: string, tail: string, addDisposal: AddDisposal,
  whileOpen?: (connection: RawHttpConnection, app: Awaited<ReturnType<typeof startPrivateListenerBoundary>>) => void) {
  const { app, connection, applicationSocket } = await refusedAnswerThatStaysOpen(answer, addDisposal);
  await waitFor(() => connection.received().endsWith(tail), "the answer up to its tail");
  whileOpen?.(connection, app);
  applicationSocket.end();
  await waitFor(() => connection.closed(), "the client connection to close");
  return { app, connection };
}

/** An upgrade the application answers with `start`, from a client that
 * reads; resolves with the application's socket, to write more of the
 * answer. `bothEnded` waits until the client's connection has closed and
 * the application has seen the boundary end its connection (its EOF: the
 * listener keeps its own side open, so it does not close). */
export async function answerHeadToClient(start: string, addDisposal: AddDisposal) {
  const { app, connection, getApplicationSocket } = await upgradeAnsweredWith(start, addDisposal);
  await waitFor(() => getApplicationSocket() !== undefined, "the application to answer");
  const bothEnded = () => waitFor(() => connection.closed() && app.wire.ended, "the client connection to close and the application to see its EOF");
  return { app, connection, applicationSocket: getApplicationSocket()!, bothEnded };
}
