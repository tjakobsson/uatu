// A pass-through ChatTaskScheduler for tests that drive a ChatAdapter (or a
// coordinator built from its modules) through provider events. It runs every
// task at once and every timer natively, exactly as an omitted scheduler does,
// and only watches the named work go by, so a test can wait for the event it
// asserts on instead of a fixed delay.
import type { ChatTaskScheduler } from "../../src/chat/task-scheduler";

type Timer = ReturnType<typeof setTimeout>;

async function until(predicate: () => boolean, attempts = 1_000): Promise<void> {
  for (let attempt = 0; attempt < attempts && !predicate(); attempt++) await Bun.sleep(1);
  if (!predicate()) throw new Error("settling scheduler: condition not reached");
}

export function settlingScheduler() {
  const windows = new Set<Timer>();
  // Retry timers by name, so a test can bring a scheduled retry forward.
  const retries = new Map<string, { timer: Timer; work: () => void }>();
  const recoveries = new Set<Promise<unknown>>();
  const admissions = new Set<Promise<unknown>>();
  let running = 0;
  const track = (tasks: Set<Promise<unknown>>, result: Promise<unknown>) => {
    const tracked = result.then(() => undefined, () => undefined).finally(() => { tasks.delete(tracked); });
    tasks.add(tracked);
  };
  const scheduler: ChatTaskScheduler = {
    run<T>(name: string, work: () => T | Promise<T>): Promise<T> {
      let result: Promise<T>;
      try { result = Promise.resolve(work()); } catch (error) { return Promise.reject(error); }
      if (name.startsWith("stream.event:") || name.startsWith("coalescer.flush:")) {
        running++;
        void result.finally(() => { running--; }).catch(() => undefined);
      } else if (name.startsWith("background.recovery:")) track(recoveries, result);
      else if (name.startsWith("prompt.admission:")) track(admissions, result);
      return result;
    },
    setTimeout(name, work, delay) {
      if (name === "coalescer.window") {
        const timer = setTimeout(() => { windows.delete(timer); work(); }, delay);
        windows.add(timer);
        return timer;
      }
      if (name.startsWith("background.retry:")) {
        const timer = setTimeout(() => { if (retries.get(name)?.timer === timer) retries.delete(name); work(); }, delay);
        retries.set(name, { timer, work });
        return timer;
      }
      return setTimeout(work, delay);
    },
    clearTimeout(timer) {
      if (timer == null) return;
      windows.delete(timer);
      for (const [name, retry] of retries) if (retry.timer === timer) retries.delete(name);
      clearTimeout(timer);
    },
  };
  /** No event task, coalescer window or flush is outstanding. */
  const idle = () => windows.size === 0 && running === 0;
  return {
    scheduler,
    /** Every live event pushed so far has been handled and its updates applied. */
    eventsApplied: (provider: { eventQueue: { waiting: boolean } }) => until(() => provider.eventQueue.waiting && idle()),
    /** The pump and coalescer have nothing in hand (for a provider without a test queue). */
    idle: () => until(idle),
    /** No coalescer window is open, so nothing is buffered. */
    windowsClosed: () => windows.size === 0,
    /** The background recovery reads admitted so far. */
    recoveries: (): Promise<unknown>[] => [...recoveries],
    /** Every admitted background recovery read, including any admitted meanwhile, has finished. */
    async recoveriesSettled(): Promise<void> {
      while (recoveries.size) await Promise.all([...recoveries]);
    },
    /** Every prompt admission so far has committed. */
    async admissionsSettled(): Promise<void> {
      while (admissions.size) await Promise.all([...admissions]);
    },
    /** Runs the named scheduled retry now instead of at its deadline. False when none is scheduled. */
    retryNow(name: string): boolean {
      const retry = retries.get(name);
      if (!retry) return false;
      retries.delete(name);
      clearTimeout(retry.timer);
      retry.work();
      return true;
    },
  };
}
