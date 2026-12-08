// Test doubles for the media boundary's upgrade relay: a timer recorder, to
// observe the linger timer's transitions instead of timing them, and fake
// sockets for the backpressure wait, whose write callback and drain a test
// fires itself.

import { EventEmitter } from "node:events";
import { Socket } from "node:net";
import { waitFor } from "./wait";
import { createClientBackpressureWait, UPGRADE_LINGER_MS } from "../src/server/media-http-boundary";

/** Records the timers set until `stop`: the delay each asked for, and
 * whether it fired or was cleared. Timers whose delay is in `hold` are never
 * scheduled: the test fires one itself, with `fire()`, or not at all, so a
 * stalled test worker cannot make a timer fire early. The others still run.
 * `addDisposal` receives `stop`, so a failing test cannot leave the globals
 * replaced. */
export function recordTimers(addDisposal: (dispose: () => void) => void, { hold = [] }: { hold?: number[] } = {}) {
  type RecordedTimer = { delay: number; fired: boolean; cleared: boolean; handle: unknown; fire: () => void };
  const timers: RecordedTimer[] = [], held = new Set<unknown>();
  const realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((handler: (...args: unknown[]) => void, delay?: number, ...rest: unknown[]) => {
    const timer: RecordedTimer = { delay: delay ?? 0, fired: false, cleared: false, handle: undefined, fire: () => {
      if (timer.fired || timer.cleared) return;
      timer.fired = true; handler(...rest);
    } };
    // A held timer's handle is a token only clearTimeout below knows.
    if (hold.includes(timer.delay)) { timer.handle = Symbol("held timer"); held.add(timer.handle); }
    else timer.handle = realSetTimeout(timer.fire, delay);
    timers.push(timer); return timer.handle;
  }) as unknown as typeof setTimeout;
  // Handles this recorder did not hold go on to the clearTimeout it
  // replaced, which may be another recorder's, so recorders nest.
  globalThis.clearTimeout = ((handle: unknown) => {
    for (const timer of timers) if (timer.handle === handle) timer.cleared = true;
    if (!held.has(handle)) realClearTimeout(handle as Parameters<typeof clearTimeout>[0]);
  }) as typeof clearTimeout;
  const stop = () => { globalThis.setTimeout = realSetTimeout; globalThis.clearTimeout = realClearTimeout; };
  addDisposal(stop);
  return { timers, delays: () => timers.map(timer => timer.delay), stop };
}

/** Holds the callbacks that `end(callback)` registers on the sockets `match`
 * picks, until `release`: the callback runs when the socket's write side has
 * finished, so holding it keeps code that waits for that finish waiting,
 * however much the kernel buffers. The FIN is still sent. Patches
 * `net.Socket.prototype.end` until `addDisposal`'s dispose runs. */
export function holdEndCallbacks(match: (socket: Socket) => boolean, addDisposal: (dispose: () => void) => void) {
  const realEnd = Socket.prototype.end;
  const held: (() => void)[] = [];
  let released = false, gated = 0;
  Socket.prototype.end = function (this: Socket, ...args: unknown[]) {
    const index = args.findIndex(arg => typeof arg === "function");
    if (index >= 0 && match(this)) {
      gated++;
      const callback = args[index] as (...callbackArgs: unknown[]) => void;
      args[index] = (...callbackArgs: unknown[]) => { if (released) callback(...callbackArgs); else held.push(() => callback(...callbackArgs)); };
    }
    return (realEnd as (...endArgs: unknown[]) => Socket).apply(this, args);
  } as typeof Socket.prototype.end;
  addDisposal(() => { Socket.prototype.end = realEnd; });
  return {
    /** How many `end(callback)` calls were gated: their callbacks run only
     * after `release`, even once the write side has finished. */
    gated: () => gated,
    /** Runs the held callbacks, and lets later ones run at once. */
    release: () => { released = true; for (const run of held.splice(0)) run(); },
  };
}

/** Makes `socket`'s low-level writes never complete: the bytes are never
 * sent, and their callbacks are kept, so the socket's own buffer fills and
 * it needs a drain that never comes until `release()`. Uncorking or ending
 * the socket does not release them. */
export function holdLowLevelWrites(socket: Socket) {
  type LowLevel = { _write?: (...args: unknown[]) => unknown; _writev?: (...args: unknown[]) => unknown };
  const writable = socket as unknown as LowLevel;
  const own = { _write: Object.hasOwn(writable, "_write"), _writev: Object.hasOwn(writable, "_writev") };
  const real = { _write: writable._write, _writev: writable._writev };
  const held: (() => void)[] = [];
  writable._write = (...args: unknown[]) => { held.push(() => real._write!.apply(socket, args)); };
  if (real._writev) writable._writev = (...args: unknown[]) => { held.push(() => real._writev!.apply(socket, args)); };
  return {
    /** Restores the socket's own writes and performs the held ones, in
     * order, so their bytes are sent and their callbacks run. */
    release() {
      for (const name of ["_write", "_writev"] as const) {
        if (own[name]) writable[name] = real[name]; else delete writable[name];
      }
      for (const run of held.splice(0)) run();
    },
  };
}

/** Runs `then` once for each socket `match` picks, when the code under
 * test first registers a `data` listener on it: for a server's sockets,
 * before it answers. Patches `net.Socket.prototype.on` until
 * `addDisposal`'s dispose runs. */
export function whenSocketListens(match: (socket: Socket) => boolean, addDisposal: (dispose: () => void) => void, then: (socket: Socket) => void): void {
  const seen = new WeakSet<Socket>();
  onDataListenerRegistered(addDisposal, (socket) => {
    if (!seen.has(socket) && match(socket)) { seen.add(socket); then(socket); }
  });
}

/** Patches `net.Socket.prototype.on` so `observe` sees each `data`
 * listener as it is registered, before the registration; restores it when
 * `addDisposal`'s dispose runs. */
function onDataListenerRegistered(addDisposal: (dispose: () => void) => void, observe: (socket: Socket, listener: (data: Buffer) => void) => void): void {
  const realOn = Socket.prototype.on;
  Socket.prototype.on = function (this: Socket, event: string | symbol, listener: (...args: unknown[]) => void) {
    if (event === "data") observe(this, listener as (data: Buffer) => void);
    return realOn.call(this, event, listener);
  } as typeof Socket.prototype.on;
  addDisposal(() => { Socket.prototype.on = realOn; });
}

/** Waits until retirement has reached its linger: the client has seen the
 * boundary's end, and the linger timer of `delay` (recorded by `timers`) is
 * armed. Returns that timer. */
export async function waitForArmedLinger(connection: { ended(): boolean }, timers: ReturnType<typeof recordTimers>, delay = UPGRADE_LINGER_MS) {
  await waitFor(() => connection.ended() && timers.delays().includes(delay), "the boundary's end and its armed linger timer");
  return timers.timers.find(timer => timer.delay === delay)!;
}

/** Runs `run` with the boundary's default linger timer held (recordTimers),
 * for a boundary in this process (a Hub's, say), and restores the timers
 * afterwards, however `run` ends. */
export async function withDefaultLingerHeld<T>(run: (timers: ReturnType<typeof recordTimers>) => Promise<T>): Promise<T> {
  const timers = recordTimers(() => {}, { hold: [UPGRADE_LINGER_MS] });
  try { return await run(timers); } finally { timers.stop(); }
}

/** Runs `then` once, synchronously, right after `socket` is first
 * destroyed, so a test can deliver an event at a moment the wire cannot
 * force: before the destruction's own events, and before the other
 * socket's. Later destroy calls do not run it again. */
export function afterDestroy(socket: Socket, then: () => void): void {
  const destroy = socket.destroy.bind(socket);
  let ran = false;
  socket.destroy = (error?: Error) => { destroy(error); if (!ran) { ran = true; then(); } return socket; };
}

/** Records the `data` listeners registered on the sockets `match` picks,
 * in order, so a test can call one directly, as a read already dispatched
 * to it would. Patches `net.Socket.prototype.on` until `addDisposal`'s
 * dispose runs. */
export function captureDataListeners(match: (socket: Socket) => boolean, addDisposal: (dispose: () => void) => void) {
  const listeners: ((data: Buffer) => void)[] = [];
  onDataListenerRegistered(addDisposal, (socket, listener) => { if (match(socket)) listeners.push(listener); });
  return listeners;
}

/** A backpressure wait over fake sockets whose write callback and drain the
 * test fires itself, which the wire cannot do; records the pipes the tunnel
 * starts (piping the private side resumes it, as a real pipe does). */
export function controlledHandoff() {
  const pipes: string[] = [];
  let writeCallback: ((error?: Error | null) => void) | undefined;
  const client = Object.assign(new EventEmitter(), {
    writableEnded: false, destroyed: false, paused: false,
    pause() { this.paused = true; },
    write(_data: Buffer, callback: (error?: Error | null) => void) { writeCallback = callback; return false; },
    pipe() { pipes.push("client -> application"); },
  });
  const privateSide = { paused: false, destroyed: false, pause() { this.paused = true; }, resume() { this.paused = false; }, pipe() { pipes.push("application -> client"); this.paused = false; } };
  /** Whether the relay still wants the tunnel: false once it has retired. */
  let tunnelWanted = true;
  let gauge = 0;
  const wait = createClientBackpressureWait(client, privateSide, delta => { gauge += delta; });
  return {
    client, privateSide, pipes, wait, gauge: () => gauge,
    handOff: () => wait.writeHandoffThenTunnel(Buffer.from("HTTP/1.1 101 Switching Protocols\r\n\r\n"), () => tunnelWanted),
    /** The relay retires (an abort, say) while the handoff is pending. */
    retire: () => { tunnelWanted = false; },
    /** Fires the handoff write's callback. */
    flushHandoff: () => writeCallback!(),
  };
}
