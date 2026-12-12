// Child processes the e2e fixtures spawn (the real-CLI runs, the e2e server
// fixture, the hub fixture), and the one way they are stopped.

import type { ChildProcess } from "node:child_process";

// Stop a spawned server: SIGTERM, then SIGKILL if it has not exited after
// `graceMs` (2 s by default).
export function stopChild(child: ChildProcess, graceMs = 2_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise<void>(resolve => {
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, graceMs);
    child.once("exit", () => {
      clearTimeout(timeout);
      resolve();
    });
    child.kill("SIGTERM");
  });
}
