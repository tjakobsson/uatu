# src/terminal/

The embedded xterm panel — the full xterm + PTY subsystem: client + server + auth + pty + pane-state + panel UI. See "Terminal subsystem" in [ARCHITECTURE.md](../../ARCHITECTURE.md#terminal-subsystem).

## Modules

- `auth.ts` — cookie/origin auth.
- `client.ts` — the xterm client.
- `pane-state.ts` — persisted pane state.
- `panel.ts` — panel UI and chrome.
- `pty.ts` — the PTY backend.
- `server.ts` — the WebSocket server.
