// Test doubles for the media boundary's upgrade relay: a timer recorder, to
// observe the linger timer's transitions instead of timing them, and fake
// sockets for the backpressure wait, whose write callback and drain a test
// fires itself.

import { EventEmitter } from "node:events";
import { createClientBackpressureWait } from "../src/server/media-http-boundary";

/** Records the timers set until `stop`: the delay each asked for, and
 * whether it fired or was cleared. The real timers still run. `addDisposal`
 * receives `stop`, so a failing test cannot leave the globals replaced. */
export function recordTimers(addDisposal: (dispose: () => void) => void) {
  const timers: { delay: number; fired: boolean; cleared: boolean; handle: unknown }[] = [];
  const realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((handler: (...args: unknown[]) => void, delay?: number, ...rest: unknown[]) => {
    const timer = { delay: delay ?? 0, fired: false, cleared: false, handle: undefined as unknown };
    timer.handle = realSetTimeout((...args: unknown[]) => { timer.fired = true; handler(...args); }, delay, ...rest);
    timers.push(timer); return timer.handle;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle: Parameters<typeof clearTimeout>[0]) => {
    for (const timer of timers) if (timer.handle === handle) timer.cleared = true;
    realClearTimeout(handle);
  }) as typeof clearTimeout;
  const stop = () => { globalThis.setTimeout = realSetTimeout; globalThis.clearTimeout = realClearTimeout; };
  addDisposal(stop);
  return { timers, delays: () => timers.map(timer => timer.delay), stop };
}

/** A backpressure wait over fake sockets whose write callback and drain the
 * test fires itself, which the wire cannot do; records the pipes the tunnel
 * starts. */
export function controlledHandoff() {
  const pipes: string[] = [];
  let writeCallback: ((error?: Error | null) => void) | undefined;
  const client = Object.assign(new EventEmitter(), {
    writableEnded: false, paused: false,
    pause() { this.paused = true; },
    write(_data: Buffer, callback: (error?: Error | null) => void) { writeCallback = callback; return false; },
    pipe() { pipes.push("client -> application"); },
  });
  const privateSide = { paused: false, pause() { this.paused = true; }, resume() { this.paused = false; }, pipe() { pipes.push("application -> client"); } };
  let gauge = 0;
  const wait = createClientBackpressureWait(client, privateSide, delta => { gauge += delta; });
  return {
    client, privateSide, pipes, wait, gauge: () => gauge,
    handOff: () => wait.writeHandoffThenTunnel(Buffer.from("HTTP/1.1 101 Switching Protocols\r\n\r\n")),
    /** Fires the handoff write's callback. */
    flushHandoff: () => writeCallback!(),
  };
}
