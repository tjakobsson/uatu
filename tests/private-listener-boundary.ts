// A media boundary in front of a raw TCP private listener instead of Bun, for
// tests that must see or shape the private wire: what the boundary forwards,
// when it closes the private side, and answers Bun would never send (one
// that leaves the connection open, or arrives in chosen pieces).

import type { Server } from "bun";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { startMediaHttpBoundary, UPGRADE_LINGER_MS, type MediaHttpBoundaryOptions } from "../src/server/media-http-boundary";
import { PeakMetrics, upgradeMetricReaders } from "./upgrade-metrics";
import { bodyAfterHead, h2cUpgradeRequest, loopbackEndpoint, openRawHttpConnection, websocketUpgradeRequest, type HttpEndpoint, type RawHttpConnection } from "./raw-http";
import { holdLowLevelWrites, recordTimers, waitForArmedLinger } from "./media-boundary-doubles";
import { waitFor } from "./wait";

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
  boundaryOptions: Pick<MediaHttpBoundaryOptions<Server<undefined>>, "upgradeLingerMs" | "connectPrivate" | "onUpgradeSocket"> = {}) {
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

/** A raw client connection to `endpoint` that has sent a WebSocket upgrade
 * request for `target`, in one write; with `paused`, it is paused before
 * the write, so it reads nothing until resumed. */
export function openUpgradeClient(endpoint: HttpEndpoint, addDisposal: AddDisposal, target = "/refused",
  { allowHalfOpen, paused = false }: { allowHalfOpen?: boolean; paused?: boolean } = {}) {
  const connection = openClientConnection(endpoint, addDisposal, { allowHalfOpen });
  if (paused) connection.socket.pause();
  connection.socket.write(websocketUpgradeRequest(target, endpoint.host));
  return connection;
}

/** The boundary over a raw private listener, as startPrivateListenerBoundary
 * starts it. */
export type PrivateListenerApp = Awaited<ReturnType<typeof startPrivateListenerBoundary>>;
/** An upgrade whose application has answered (or begun to): the boundary,
 * the client's connection, and the application's socket, to write more of
 * the answer or end it. */
export type AnsweredUpgrade = { app: PrivateListenerApp; connection: RawHttpConnection; applicationSocket: Socket };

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
  const connection = openUpgradeClient(app, addDisposal, "/refused", { allowHalfOpen: true, paused: true });
  return { app, connection, getApplicationSocket };
}

/** As answerToPausedClient, resolving once the boundary has paused the
 * application for that client, with the application's socket. */
export async function answerQueuedForPausedClient(write: (socket: Socket) => void, addDisposal: AddDisposal, boundaryOptions?: BoundaryOptions): Promise<AnsweredUpgrade> {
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
  const connection = openUpgradeClient(app, addDisposal, "/socket", { paused: true });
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
  const connection = openUpgradeClient(app, addDisposal);
  return { app, connection, getApplicationSocket };
}

/** A refused answer the private listener sends whole while keeping its
 * connection open, which a test closes later through `applicationSocket`;
 * resolves once the answer has begun to arrive. */
export async function refusalStarted(answer: string, addDisposal: AddDisposal): Promise<AnsweredUpgrade> {
  const { app, connection, getApplicationSocket } = await upgradeAnsweredWith(answer, addDisposal);
  await waitFor(() => getApplicationSocket() !== undefined && connection.received().length > 0, "the answer to begin arriving");
  return { app, connection, applicationSocket: getApplicationSocket()! };
}

/** A refusal the application sends and keeps open until the client has
 * received up to `tail`; `whileOpen` runs then, before the application
 * closes and the connection with it. */
export async function refusalRelayedUntilApplicationCloses(answer: string, tail: string, addDisposal: AddDisposal,
  whileOpen?: (connection: RawHttpConnection, app: PrivateListenerApp) => void | Promise<void>) {
  const { app, connection, applicationSocket } = await refusalStarted(answer, addDisposal);
  await waitFor(() => connection.received().endsWith(tail), "the answer up to its tail");
  await whileOpen?.(connection, app);
  applicationSocket.end();
  await waitFor(() => connection.closed(), "the client connection to close");
  return { app, connection };
}

/** An upgrade the application answers with `start`, from a client that
 * reads; resolves with the application's socket, to write more of the
 * answer. */
export async function answerHeadToClient(start: string, addDisposal: AddDisposal): Promise<AnsweredUpgrade> {
  const { app, connection, getApplicationSocket } = await upgradeAnsweredWith(start, addDisposal);
  await waitFor(() => getApplicationSocket() !== undefined, "the application to answer");
  return { app, connection, applicationSocket: getApplicationSocket()! };
}

/** A small complete refusal, "refused" with Content-Length framing. */
export const SMALL_REFUSAL = refusalWithBody("refused");

/** A refusal the application starts with 8 MiB of a longer body, queued
 * for a client that reads nothing yet. */
export function refusalQueuedForPausedClient(addDisposal: AddDisposal, boundaryOptions?: BoundaryOptions) {
  const sent = 8 * 1024 * 1024;
  return answerQueuedForPausedClient(socket => socket.write(`HTTP/1.1 404 Not Found\r\nContent-Length: ${sent * 2}\r\n\r\n${"x".repeat(sent)}`), addDisposal, boundaryOptions);
}

/** Informational answers (128 large 103s) and no final answer yet, queued
 * for a client that reads nothing yet. */
export function informationalFloodToPausedClient(addDisposal: AddDisposal, boundaryOptions?: BoundaryOptions) {
  const hint = `HTTP/1.1 103 Early Hints\r\nLink: <${"l".repeat(60 * 1024)}>\r\n\r\n`;
  return answerQueuedForPausedClient(socket => { for (let i = 0; i < 128; i++) socket.write(hint); }, addDisposal, boundaryOptions);
}

/** A chunked refusal with `body`, sent whole by an application that keeps
 * its connection open, to a client that reads; resolves once the client's
 * connection has closed and the application has seen its EOF. */
export async function chunkedRefusalToClient(body: string, addDisposal: AddDisposal) {
  const { app, connection } = await upgradeAnsweredWith(`HTTP/1.1 404 Not Found\r\nTransfer-Encoding: chunked\r\n\r\n${body}`, addDisposal);
  await waitForClientClosedAndApplicationEof(connection, app);
  return { app, connection };
}

/** A refused upgrade of SMALL_REFUSAL from a client that keeps its side
 * open, under the given injected linger; resolves once the client has seen
 * the boundary's end and the boundary has armed its linger timer, which
 * records the retirement transition itself. The linger timer is held: it
 * fires only when the test calls `linger.fire()`. Timers are still being
 * recorded; the caller stops the recording. */
export async function lingeringRefusal(upgradeLingerMs: number, expectedDelay: number, addDisposal: AddDisposal) {
  const app = await startPrivateListenerBoundary(socket => socket.write(SMALL_REFUSAL), addDisposal, { upgradeLingerMs });
  app.wire.answer();
  const timers = recordTimers(addDisposal, { hold: [expectedDelay] });
  const connection = openUpgradeClient(app, addDisposal, "/refused", { allowHalfOpen: true });
  const linger = await waitForArmedLinger(connection, timers, expectedDelay);
  return { app, connection, timers, linger };
}

/** Keeps writing as a client would until the boundary's side is gone and a
 * write is reset: while the connection lingers, writes are discarded. */
export const waitForClosureWhileWriting = (connection: RawHttpConnection) =>
  waitFor(() => { if (!connection.socket.destroyed) connection.socket.write("x"); return connection.closed(); }, "the connection to close while the client writes");

/** An upgrade of `target` whose application never answers by itself, with
 * the boundary's private connections captured (`onPipe` runs as in
 * capturePrivateConnections) and, with `holdWrites`, the boundary's writes
 * toward the application held from the start (holdLowLevelWrites). Callers
 * wait for their own condition. */
async function upgradeWithCapturedUpstream(target: string, addDisposal: AddDisposal,
  { onPipe, holdWrites = false, allowHalfOpen = false }: { onPipe?: (socket: Socket) => void; holdWrites?: boolean; allowHalfOpen?: boolean } = {}) {
  const privateConnections = capturePrivateConnections(onPipe);
  const app = await startPrivateListenerBoundary(() => {}, addDisposal, { connectPrivate: options => {
    const socket = privateConnections.connectPrivate(options);
    if (holdWrites) holdLowLevelWrites(socket);
    return socket;
  } });
  app.wire.answer();
  const connection = openUpgradeClient(app, addDisposal, target, { allowHalfOpen });
  return { app, connection, privateConnections };
}

/** An upgrade of `/refused` whose application has accepted the connection
 * but has not answered, while the boundary's writes toward it never
 * complete (the request itself stays queued), so the boundary's private
 * socket cannot finish its own side and close after the application's FIN.
 * The test answers through `applicationSocket`. */
export async function upgradeWithWritesTowardApplicationHeld(addDisposal: AddDisposal): Promise<AnsweredUpgrade & { boundaryUpstream: Socket }> {
  const { app, connection, privateConnections } = await upgradeWithCapturedUpstream("/refused", addDisposal, { holdWrites: true, allowHalfOpen: true });
  await waitFor(() => app.applicationSockets().length === 1, "the application connection");
  return { app, connection, applicationSocket: app.applicationSockets()[0]!, boundaryUpstream: privateConnections.opened[0]! };
}

/** Waits until the client's connection has closed and the application has
 * seen the boundary end its connection (its EOF: the listener keeps its own
 * side open, so it does not close). */
export const waitForClientClosedAndApplicationEof = (connection: RawHttpConnection, app: { wire: { ended: boolean } }) =>
  waitFor(() => connection.closed() && app.wire.ended, "the client connection to close and the application to see its EOF");

/** An upgrade of `target` the application has received but not answered,
 * with the boundary's private connection captured (`onPipe` runs as in
 * capturePrivateConnections), so the test can answer by feeding reads to
 * `boundaryUpstream`. */
export async function pendingUpgradeWithCapturedUpstream(target: string, addDisposal: AddDisposal, onPipe?: (socket: Socket) => void) {
  const { app, connection, privateConnections } = await upgradeWithCapturedUpstream(target, addDisposal, { onPipe });
  await waitFor(() => app.wire.requested, "the application to receive the upgrade request");
  return { app, connection, boundaryUpstream: privateConnections.opened[0]! };
}

/** An upgrade request that declares a body ("hello"), from a client that
 * keeps its side open, to a boundary that answers it 400 and lingers, with
 * the default linger timer held (it fires only through `linger.fire()`).
 * Resolves once the 400 has drained and the linger timer is armed, with the
 * boundary's public socket for that client and its upgrade request, as the
 * boundary received them. */
export async function lingeringBoundary400(addDisposal: AddDisposal) {
  let publicSocket: Duplex | undefined, request: IncomingMessage | undefined;
  const app = await startPrivateListenerBoundary("refuseAndClose", addDisposal, { onUpgradeSocket: (socket, upgradeRequest) => { publicSocket = socket; request = upgradeRequest; } });
  const timers = recordTimers(addDisposal, { hold: [UPGRADE_LINGER_MS] });
  const connection = openClientConnection(app, addDisposal, { allowHalfOpen: true });
  connection.socket.write(h2cUpgradeRequest("POST", "/state", app.host, "Content-Length: 5\r\n", "hello"));
  const linger = await waitForArmedLinger(connection, timers);
  return { app, connection, timers, linger, publicSocket: publicSocket!, request: request! };
}

/** A complete refusal with `body` (small enough to be queued whole) whose
 * relay to the client never leaves the boundary until the test says so: the
 * boundary's public socket for that client has its low-level writes held
 * from the start (`clientWrites.release()` lets them go). Answering is
 * released at once; the test waits for the state it needs. */
export async function refusalWithClientWritesHeld(body: string, addDisposal: AddDisposal, boundaryOptions?: Omit<BoundaryOptions, "onUpgradeSocket" | "connectPrivate">) {
  let clientWrites: ReturnType<typeof holdLowLevelWrites> | undefined;
  const privateConnections = capturePrivateConnections();
  const app = await startPrivateListenerBoundary(socket => socket.write(refusalWithBody(body)), addDisposal,
    { ...boundaryOptions, connectPrivate: privateConnections.connectPrivate, onUpgradeSocket: socket => { clientWrites = holdLowLevelWrites(socket); } });
  const connection = openUpgradeClient(app, addDisposal, "/refused", { allowHalfOpen: true });
  app.wire.answer();
  return { app, connection, privateConnections, clientWrites: () => clientWrites };
}

/** A complete refusal (1 KiB of body) still draining toward a client whose
 * writes are held at the boundary (refusalWithClientWritesHeld), under an
 * injected linger of `lingerMs`, a delay no other timer uses, with the timers
 * recorded so a test can show that linger was never armed. Resolves once the
 * answer is complete and retirement is draining, with nothing sent yet. */
export async function refusalDrainingWithClientWritesHeld(addDisposal: AddDisposal, lingerMs = 1234) {
  const timers = recordTimers(addDisposal);
  const body = "x".repeat(1024);
  const held = await refusalWithClientWritesHeld(body, addDisposal, { upgradeLingerMs: lingerMs });
  await waitFor(() => held.app.wire.ended && held.app.retiring() === 1, "the refusal to be complete and draining");
  return { ...held, body, timers, lingerMs };
}
