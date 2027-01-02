<p align="center">
  <img src="./uatu-logo.svg" alt="uatu" width="156" height="160" />
</p>

<h1 align="center">UatuCode</h1>

<p align="center">
  <strong>Codebase Watcher</strong><br/>
  <em>I observe. I follow. I render.</em>
</p>

<p align="center">
  <a href="https://github.com/tjakobsson/uatu/actions/workflows/ci.yml"><img src="https://github.com/tjakobsson/uatu/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/tjakobsson/uatu"><img src="https://api.scorecard.dev/projects/github.com/tjakobsson/uatu/badge" alt="OpenSSF Scorecard" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/runtime-Bun-000?logo=bun&logoColor=fbf0df" alt="Built with Bun" /></a>
  <a href="https://playwright.dev"><img src="https://img.shields.io/badge/e2e-Playwright-2EAD33?logo=playwright&logoColor=white" alt="Tested with Playwright" /></a>
</p>

<p align="center">
  <img src="./uatu-screenshot.png" alt="uatu previewing a project README — Change Overview, file tree, and plan usage in the sidebar, the rendered Markdown in the preview pane, a Claude Code conversation on the right, and two shells in the embedded terminal" />
</p>

---

`uatu` is a watch UI for following what an AI coding agent is doing in a
codebase. Run the hub, add a folder from its dashboard, and uatu keeps a
preview in sync with the files as they change. Flip the **Follow**
switch on to jump to whichever file just changed; flip it off and click a
file to stay there — the file you're viewing still reloads in place when it
changes on disk. Today it's a live preview and file browser; over time it
grows toward a companion for onboarding, peer review, and self-assessment of
cognitive debt.

## Features

- Markdown / AsciiDoc rendering with unified metadata cards for frontmatter and AsciiDoc header attributes
- Mermaid diagrams (fenced and `[source,mermaid]`)
- Zoom and pan for images, SVGs, Mermaid diagrams and chat visuals: inline within the media's own box (toolbar and drag on desktop, pinch on touch), or in one shared fullscreen viewer; chat attachment thumbnails open that viewer directly, with no inline zoom
- Syntax highlighting for source files, plus per-file copy-to-clipboard on every code block
- Cross-document `.md`/`.adoc` link navigation; live reload over one server-sent-events stream per tab, however many panes are open
- **Rendered / Source / Diff** view chooser per document; Diff renders only the active file's changes against the resolved compare base via [`@pierre/diffs`](https://diffs.com/)
- **Follow switch** for the agent-collab workflow — on = auto-jump to the latest changed file, off = stay on the file you're reading (it still reloads in place when it changes on disk)
- Side-by-side / stacked split layouts for Source + Rendered
- Whole-repo browsing that follows VS Code: Gitignored files and folders show muted, big ignored folders such as `node_modules/` and `build/` are read when expanded, and `.uatu.json ignore.exclude` hides anything else
- Sidebar with Change Overview, Files, and Git Log — toggle individual panes from the per-pane menu
- [All / Recent / Changed Files views](./docs/FILES.md), with disk-write ordering, filename/path filtering, and a saved per-workspace view
- [Audio/video previews and quick auditioning](./docs/FILES.md#audio-and-video), with one persistent player, captured Previous/Next order, current-clip Loop, and explicit Reload for new renders
- Git-aware workspaces: adding a folder outside a repository offers `git init`
- [GitHub pull requests](./docs/PULL-REQUESTS.md): the checked-out branch's pull request and any other open one beside your files — conversation, Files changed, a file view in Rendered / Source / Diff, line comments and your pending review through your own `gh`, and read-only merge readiness with merging left to GitHub
- [Git worktree workspaces](./docs/WORKTREES.md): create and switch branch checkouts from the workspace switcher, with independent terminals and conversations, parent credential policy and guarded cleanup
- Embedded terminal panel (real PTY via Bun) toggled with `Ctrl+`` — dark theme, Nerd Font detection, dock to bottom or right, split for two concurrent PTYs
- Workspace-scoped [Chat](./docs/CHAT.md) with your own OpenCode and Claude Code — resumable history, streamed Markdown and inline images/SVG, tool activity, permissions, questions, plan approvals, task progress, cancellation, and safe file navigation
- Subagent rows show the latest execution-reported reasoning effort and cumulative child-session USD cost when available; a labeled dash means not reported, never an estimated price or inherited parent selection.
- Installable as a PWA so TUI editor shortcuts (`Cmd+W`, `Cmd+T`, `Cmd+L`, `Cmd+R`) reach the embedded terminal

Claude Code and OpenCode are first-class agents in uatu: the aim is to use what each SDK offers, not the subset they share. The [Agent SDK coverage dashboard](https://github.com/tjakobsson/uatu/issues/480) lists everything each SDK declares and what uatu does with it; the gap count is the work still to do.

## Install

### Homebrew (macOS and Linux)

```bash
brew install tjakobsson/tap/uatu
brew upgrade uatu        # stay current
```

### UatuCode Desktop (macOS)

A native macOS app that connects to hubs: add a hub (a remote box, or
`http://localhost:4700` for one on your own machine), sign in once, and
every window is a native view onto that hub's dashboard and sessions.
Requires macOS 26 or later.

```bash
brew install tjakobsson/tap/uatu-desktop
```

The app is a client, not a server — it runs no sessions of its own, so
quitting it never stops anything. Desktop source lives in
[`desktop/macos/`](desktop/macos/).

### Edge channel

Want the bleeding edge instead? Builds of `main` — the CLI for every
platform, plus a signed desktop app — are published after every
merge to the rolling
[`edge` prerelease](https://github.com/tjakobsson/uatu/releases/tag/edge):

```bash
brew install tjakobsson/tap/uatu-edge                 # CLI (macOS and Linux)
brew install --cask tjakobsson/tap/uatu-desktop@edge  # desktop app
brew upgrade              # follows the edge channel
```

Edge is exactly what's merged — expect occasional rough edges. Each
channel conflicts with its stable sibling, so switch back with
`brew uninstall uatu-edge && brew install tjakobsson/tap/uatu` (and
likewise `brew uninstall --cask uatu-desktop@edge && brew install --cask
tjakobsson/tap/uatu-desktop`).

### Manual download

Grab the archive for your platform from the
[latest release](https://github.com/tjakobsson/uatu/releases/latest) —
`uatu-darwin-arm64.zip`, `uatu-darwin-x64.zip`, `uatu-linux-x64.tar.gz`,
or `uatu-linux-arm64.tar.gz` — extract the single `uatu` binary, and put
it on your `PATH`.

**macOS note:** binaries downloaded through a browser are quarantined and
Gatekeeper will refuse to run them (the binaries are not notarized). Either
approve the binary under System Settings → Privacy & Security, or clear the
quarantine flag:

```bash
xattr -d com.apple.quarantine ./uatu
```

Downloads via `curl` or Homebrew never set the quarantine flag and run
as-is.

Every release ships a `SHA256SUMS` file, and all archives carry GitHub
build-provenance attestations:

```bash
gh attestation verify uatu-darwin-arm64.zip --repo tjakobsson/uatu
```

### From source

Requires **Bun ≥ 1.3.5** (for the built-in PTY API; older Bun degrades the
terminal feature gracefully).

```bash
bun install
bun run dev                        # dev hub on testdata/watch-docs (see dev/README.md)
bun run build && ./dist/uatu hub   # standalone binary
bun link                           # expose `uatu` on PATH
```

Windows is pending Bun's upstream PTY work — the terminal stays hidden there;
everything else works. Release binaries are darwin/linux only for now.

## Usage

uatu runs as a hub. `uatu hub` starts a daemon that serves a login-gated
dashboard on one port, runs one session per workspace folder, and serves
each session under `<host>/s/<workspace-id>/`. Run it on your own machine or
on one you own elsewhere. Every session has the full app (live preview,
change overview, detachable terminals, chat), in any browser, in an iPad
that installs the hub as a PWA, or in UatuCode Desktop.

To start a hub on your own machine, hash a password first. The command reads
it from stdin, never from its arguments; run it bare to type the password at a
prompt instead:

```bash
printf '%s' 'a-password' | uatu hub hash-password   # prints an $argon2id$… hash
```

Save the hash as a user in `~/.config/uatu/hub.json`:

```json
{ "users": [{ "name": "you", "passwordHash": "$argon2id$…" }] }
```

Then run the hub and open the URL it prints (`http://127.0.0.1:4700/` by
default):

```bash
uatu hub
```

Sign in and choose **Add Folder** to pick any folder on the machine, or clone
a repository into one. Each folder becomes a workspace with a stable URL.

```text
uatu hub [--config <PATH>] [--port <PORT>] [--exit-on-stdin-close]
uatu hub hash-password
```

Login is required on every interface, localhost included. A hub started
without a configured user prints these steps and exits. Sessions are
server-side records, so signing out, or revoking a device from the
dashboard's Devices pane, ends that session at once for every client holding
it. Terminal sessions detach and reattach across connectivity blips: a shell,
or an agent running in it, keeps working while your train is in a tunnel.

[docs/SELF-HOSTING.md](./docs/SELF-HOSTING.md) is the full guide. It covers
the trust model (hub users share the daemon's OS user, with no isolation
between them), the config reference, certificates (mkcert, `tailscale cert`,
`tailscale serve`), and systemd and launchd service definitions.

**`uatu serve` is gone.** It was deprecated in v0.5.0 and is now removed,
along with the `watch` alias and the bare `uatu <path>` form. Each of them
prints the steps above and exits with an error. Add the folder to a hub
instead.

## Web notifications

The hub can send Web Push notifications when an agent asks a question, requests
permission, or successfully finishes a turn. Open **Notifications** in the hub's
Settings (a workspace reaches it from its workspace switcher) to choose workspaces and event categories for
that browser or installed app. Tick **All workspaces** to cover every workspace
on the hub, including ones registered later, or pick workspaces one by one;
turning All workspaces off brings back the workspaces you had picked.
Permission is requested only when you enable it.

Configure the hub's `hub.json` with a contact for its Web Push sender, then
restart the hub:

```json
"notifications": { "contact": "mailto:you@example.com" }
```

On iPhone and iPad, use HTTPS, add Uatu to the Home Screen, and enable
notifications from the installed app, under **Notifications** in the hub's
Settings (a workspace reaches Settings from its workspace switcher). Supported desktop browsers can enroll
without installation. Plain HTTP to a remote LAN address does not support push.
The hub needs outbound access to the browser's push service; no Apple developer
account or Uatu-hosted relay is needed.

Notifications are for when you are not looking at Uatu. While a workspace page
is visible on any of your devices, the hub holds your pushes. A finished turn is
not pushed; the workspace switcher shows it. A question waits, and if it is
still unanswered 30 seconds after you hide or close your last Uatu page, it is
pushed then. While you work in one workspace, a question in another shows a
notice in the page with an **Open** button that takes you to it. With no Uatu
page visible, alerts go out immediately. The hub dashboard does not count as
looking, and neither does a page left open in a background tab.

The hub and agent must stay running, but the page can be closed or the phone
locked. Tapping an alert opens its conversation. Notifications contain generic
event text and the workspace name, not question text or tool output. Delivery
timing follows browser and OS settings, including Focus. Sends expire after five
minutes, and failures, cancellations, and background-work transitions do not
produce a successful-turn alert.

Preferences are per device. Signing out, login expiration, or session revocation
stops future sends under that login. Return to Notifications and enable it again
after signing in. Disable on this device stops future sends without affecting
other devices. Already submitted platform notifications cannot be recalled.

See [self-hosting](docs/SELF-HOSTING.md#web-push-notifications) for state backups,
troubleshooting, and rollback.

## Configuration: `.uatu.json`

Optional repo-root file carrying content-scoping facts about the
repository — a single `ignore` block. Validation errors are surfaced in
Change Overview rather than aborting the watch session.

```json
{
  "ignore": {
    "exclude": ["bun.lock", "*.log", "!debug.log", ".env*"],
    "respectGitignore": true
  }
}
```

Uatu hides what VS Code's `files.exclude` hides by default: `.git`, `.svn`,
`.hg`, `.jj`, `.DS_Store` and `Thumbs.db`. Everything else, including
`node_modules/`, `build/`, `dist/`, `.venv/` and secret-like files such as
`.env`, is listed unless `ignore.exclude` names it. `ignore.exclude` plays the
role of VS Code's `files.exclude`: excluded paths are not indexed, followed or
served.

Files Git ignores show muted, and **Files options → Show ignored files** hides
them for this browser. A folder Git ignores as a whole is read only when you
expand it, one level at a time, and files written inside it while the session
runs appear in Recent straight away. Follow never jumps to an ignored file.
Explicit `respectGitignore` is a legacy initial visibility default, and a saved
personal choice wins. `ignore.include` no longer has an effect. See
[Files](./docs/FILES.md) for details.

Every monospace surface in the app — rendered Markdown code blocks,
AsciiDoc code blocks, the source view, the diff view, the terminal —
uses the bundled **Hack Nerd Font Mono** so prompt icons (powerline,
devicons, git status, FontAwesome, Material Design, etc.) render
correctly out of the box in every browser, including Safari and the
installed PWA, which hide locally-installed fonts from web pages.

The compare base is resolved automatically. When the checked-out branch has an
open GitHub pull request, **Since base** measures from that pull request's base:
from GitHub's base commit when it is in your clone, which is exactly what
GitHub's Files changed shows; otherwise from your `<remote>/<base>` branch,
which Change Overview marks as possibly out of date. If neither is in your
clone, Change Overview says so and the default order applies. Its **Fetch #n's
refs** button fetches the pull request's head into the private ref
`refs/uatu/pull/<n>/head` and its base branch, without touching your branch,
files or index. Without a pull request the order is `origin/HEAD` →
`origin/main` → `origin/master` → `main` → `master`, then staged + unstaged
worktree changes against `HEAD`. **Since last commit** always compares against
`HEAD`.

In a file's Diff, you can comment on the pull request only when that Diff is
provably GitHub's diff of the file: your HEAD is the pull request's head, the
file has no local changes, and Since base uses the pull request's exact base.
Otherwise the Diff says why and lists the file's review threads, each opening
in the pull request's Files changed, where you can always comment. See
[GitHub pull requests](./docs/PULL-REQUESTS.md) for connecting GitHub, reviews
and merge readiness.

Files at or above 1 MB render without syntax highlighting to keep the
browser responsive. Binary files appear with VS Code-style icons; images use
image previews, recognized audio/video opens paused with browser-native decoding,
and other binaries show "preview unavailable". Git status (added / modified / deleted /
renamed / untracked) is surfaced as ambient row annotations on the tree.

## Security posture of the terminal

The terminal endpoint accepts shell input, so it gets a stricter envelope
than the rest of uatu:

- **Loopback-only children.** Each workspace's session child binds `127.0.0.1`, never `0.0.0.0`, and nothing on the network can reach it. Remote access always ends at the hub's authenticated HTTPS listener.
- **Per-session token.** Each child mints a 32-byte token at startup, and the terminal's WebSocket upgrade requires it. The hub reads the token from the child's startup output and attaches it to proxied requests itself, so it never reaches a browser. Restarting the workspace rotates it.
- **Origin checks at both hops.** The hub compares the browser's `Origin` with the `Host` it receives and refuses a mismatch, so a reverse proxy in front of it must pass `Host` through unchanged (see [SELF-HOSTING](./docs/SELF-HOSTING.md)). It then forwards loopback-shaped `Host` and `Origin` headers, and the child's own allowlist (`127.0.0.1` or `localhost` on the port the request arrived at) holds unchanged.
- **Write-only OSC 52 clipboard bridge.** TUIs that own the mouse (Claude Code, opencode) copy selections by emitting OSC 52 up the PTY. uatu bridges the sequence to the browser's clipboard, which is the clipboard of the machine running the browser, not the hub. Read queries (`ESC ] 52 ; c ; ?`) are never answered, so nothing in the terminal can read your clipboard, and decoded payloads are capped at 100 KB. Every accepted write shows a "Copied N characters" toast, so a hostile escape sequence can't poison your clipboard silently. On browsers that require a user gesture for clipboard writes (Firefox, Safari), a blocked write turns into a Copy-button toast instead of being lost.

**Safari 17+** blocks page-accessible Nerd Fonts (anti-fingerprinting), so
terminal prompts using Powerline glyphs show TOFU squares there. Chrome /
Edge / Brave or "Add to Dock" works around it.

## Watchdog and freeze recovery

Every session child runs a sibling watchdog subprocess. If the child's 1Hz
heartbeat stops advancing for 30 seconds' worth of consecutive watchdog
checks, for example because the JS event loop is wedged on a native fsevents
deadlock, the watchdog captures a forensic dump and force-kills the child
(see [issue #40](https://github.com/tjakobsson/uatu/issues/40)). Staleness is
counted in watchdog checks rather than wall-clock time, so a laptop sleeping
past the timeout does not trigger a false kill on wake.

The hub builds its children's command lines itself, so these settings reach
sessions through the hub's environment:

```bash
UATU_DEBUG=1 uatu hub                      # also write 1Hz NDJSON metrics for every session
UATU_HEARTBEAT_TIMEOUT_MS=60000 uatu hub   # staleness threshold (default 30000)
```

Diagnostic files live under `$XDG_CACHE_HOME/uatu/` (or `~/.cache/uatu/`):
heartbeat, snapshot, optional debug ring-buffer, and forensic dumps on
freeze. With `UATU_DEBUG` set, `GET /s/<workspace-id>/debug/metrics` returns
a session's live counters.

### Chat startup

Chat history and inventory reads have a 30-second client deadline. Cold agent
history and catalog reads allow the configured startup timeout plus 35 seconds
for transport (65 seconds with the default startup setting). A failed read
offers **Retry read**, which preserves the draft and issues only read requests.
Conversation selection cancels obsolete reads. History can load while optional
model, mode, and command catalogs are still pending.

Claude Code history is read incrementally: uatu keeps an in-memory index of
each transcript it read (at most 128 MiB of transcript and 256 transcripts per
workspace, least recently read dropped first, but never the conversation you
opened or refreshed last) and later reads parse only what was appended. A
replaced, shortened or rewritten transcript, a staged revert, or changed model
attribution rebuilds the index. OpenCode history reuse stays in memory, with an
estimated 32 MiB and eight-conversation limit; OpenCode's current API has no
revision covering both history stores, so it shares concurrent reads and
reconciles later reads against both stores. Older-page cursors survive new
messages; only a change to the earlier history requires a fresh snapshot. No
cache files are written to the workspace.

Chat starts OpenCode lazily, waits for it to answer at all, then waits a
shorter slice for it to report healthy. A cold OpenCode start on a slow
filesystem can exceed the 30-second default. Widen it on the hub, which
passes its environment to every session:

```bash
UATU_OPENCODE_STARTUP_TIMEOUT_MS=60000 uatu hub
```

An empty, non-numeric, or non-positive value is ignored and the default
stands — a typo here must not stop documents from being served. When startup
does fail, the Chat surface reports which phase failed and offers a
**Diagnostics** block (resolved executable, shadowed candidates on `PATH`,
version, probed endpoint, elapsed time, probe count, last probe outcome, and
OpenCode's own stdout/stderr) plus a **Retry** that recovers a fixed
environment without restarting the workspace. The ephemeral OpenCode server
password never appears in that block.

> **Privacy note:** forensic dumps include absolute repo paths from `lsof`
> (macOS) or `/proc/<pid>/fd/` (Linux). Review before sharing.

## For contributors

Development setup, validation, pull-request conventions, and the OpenSpec
workflow are documented in [CONTRIBUTING.md](./CONTRIBUTING.md). A
tour of the runtime and its extension points lives in
[ARCHITECTURE.md](./ARCHITECTURE.md).
