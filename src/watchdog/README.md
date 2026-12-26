# src/watchdog/

Heartbeat-driven hang recovery: a spawned sibling subprocess + forensic dump bundle.

## Modules

- `capture.ts` — captures the wedged process's stack and file descriptors per platform, for the forensic dump.
- `main.ts` — the watchdog's spawned sibling subprocess.
