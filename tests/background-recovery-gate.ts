// A ChatTaskScheduler for ChatAdapter unit tests that can hold the adapter's
// background recovery. Native events (a session's content update, a connect)
// schedule recovery cycles that run detached from history() and the event
// pump, through the same provider reconcile and history reads. Under load such
// a cycle can land inside a window a test is measuring: it takes a hold meant
// for history()'s own reconcile, adds a read to a request count, or refills a
// cached record that a later read must fetch. A held cycle looks like a slow
// one: it has been admitted, so its rows may show the Checking presentation.
//
// `hold()` waits for the cycles already admitted, and for the session discovery
// that admits one per conversation after a connect, then defers new ones until
// `release()`. Everything else runs at once, as without a scheduler.

import type { ChatTaskScheduler } from "../src/chat/task-scheduler";

export type BackgroundRecoveryGate = {
  taskScheduler: ChatTaskScheduler;
  hold(): Promise<void>;
  release(): void;
};

export function backgroundRecoveryGate(): BackgroundRecoveryGate {
  const running = new Set<Promise<unknown>>();
  let gate: Promise<void> | undefined, open = () => {};
  const taskScheduler: ChatTaskScheduler = {
    run(name, work) {
      const recovery = name.startsWith("background.recovery:");
      if (!recovery && name !== "stream.discovery") return (async () => work())();
      const held = recovery ? gate : undefined, task = held ? held.then(work) : (async () => work())();
      running.add(task);
      void task.catch(() => undefined).finally(() => running.delete(task));
      return task;
    },
    setTimeout: (_name, work, ms) => setTimeout(work, ms),
    clearTimeout: timer => { if (timer != null) clearTimeout(timer); },
  };
  return {
    taskScheduler,
    async hold() {
      while (running.size) await Promise.allSettled([...running]);
      gate = new Promise(resolve => { open = resolve; });
    },
    release() { gate = undefined; open(); },
  };
}
