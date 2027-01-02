# Self-hosting the UatuCode Hub

`uatu hub` turns a machine you own — a homelab box, a spare Mac mini, a VPS —
into a session server: it serves a dashboard over one HTTPS port, supervises
one session child per workspace, and reverse-proxies every session under
`https://<your-host>/s/<workspace-id>/`. Any browser is a client; an iPad can
install the hub as a PWA and every session lives inside it, and UatuCode
Desktop is a native hub client — Add Hub… on its splash screen signs in and
opens the hub's dashboard. The hub is the only front door: `uatu hub` is the
way to run uatu, and every client authenticates the same way.

This document is the operator runbook: the trust model, the config
reference, certificate walkthroughs (mkcert and both tailscale shapes), and
service definitions for systemd and launchd.

## Quick start

A hub on your own machine takes four steps.

1. Hash a password. The command reads it from stdin, never from its
   arguments, and prompts for it when run bare in a terminal:

   ```sh
   printf '%s' 'your-password-here' | uatu hub hash-password
   ```

2. Save the printed `$argon2id$…` string as a user in
   `~/.config/uatu/hub.json` (or `$XDG_CONFIG_HOME/uatu/hub.json`):

   ```json
   { "users": [{ "name": "you", "passwordHash": "$argon2id$…" }] }
   ```

3. Start the hub. It listens on `http://127.0.0.1:4700/` and prints that URL:

   ```sh
   uatu hub
   ```

4. Open the URL, sign in, and choose **Add workspace**. The folder becomes a
   workspace, and its session opens at `/s/<workspace-id>/`.

To reach the hub from other devices, give it a certificate
([Certificates](#certificates--three-worked-paths)) and run it as a
service ([Running as a service](#running-as-a-service)). Read the trust
model below before you add anyone else as a user.

`uatu serve`, deprecated since v0.5.0, has been removed. Running it (or the
old `watch` alias, or a bare `uatu <path>`) prints these steps and exits
with an error.

## The trust model — read this first

- **Hub login answers "may this person enter", nothing more.** Every
  session's terminal is a real shell running as the OS user the hub daemon
  runs as. There is **no isolation between hub users or between sessions**:
  anyone you configure in `users` can read, modify, and execute anything
  that OS user can. Configure only people you would trust with the account
  itself.
- **Login is required on every interface, loopback included.** There is no
  trusted local mode: `127.0.0.1` is gated exactly like a remote address,
  and a hub on your own machine still takes a one-user config and a login.
- **Sign-out is server-side revocation.** Sessions are records in the hub's
  state dir, not self-contained tokens: signing out (or revoking a device
  from the dashboard's Devices pane) kills that session immediately for
  every client holding it — browser cookie and native app alike. The
  dashboard lists your active sessions per device so you can revoke a lost
  or stale one.
- **Sessions are children of the hub.** If the hub process dies, its
  children exit too (they hold a stdin pipe from the hub and exit on EOF —
  the same orphan backstop the desktop app uses). A `systemctl restart`
  therefore restarts sessions: workspaces stay registered and resume from
  the dashboard, but running shells are lost. Plan restarts like you would
  plan rebooting a machine people are working on.
- **HTTPS is functionally required for remote use**, not just prudent:
  browsers gate service workers (the PWA install) and the clipboard API
  behind secure contexts. Plain HTTP is only permitted on loopback — the
  hub refuses to bind a non-loopback address without TLS.
- **Local credential assignments are tool configuration, not isolation.**
  Every workspace runs under the Hub daemon's OS UID. Normal Git, SSH, GnuPG,
  `gh`, and `glab` use only the credentials assigned when the workspace starts,
  but another same-UID process can inspect runtime files, reach shared Hub
  agents, unset that configuration, and use a credential assigned elsewhere.
  Restart a running workspace after changing its assignments.
- **Signed-in users can browse the daemon user's filesystem.** The
  Add workspace page lists directories so users can pick any
  folder to serve. This adds nothing to the threat model — the embedded
  terminal already grants a full shell as the daemon user — but be aware
  that the login is the *only* boundary.

## Configuration

The hub reads one JSON file — `uatu hub --config /path/hub.json`, defaulting
to `$XDG_CONFIG_HOME/uatu/hub.json` (usually `~/.config/uatu/hub.json`):

```json
{
  "port": 4700,
  "host": "0.0.0.0",
  "tls": {
    "cert": "/etc/uatu/fullchain.pem",
    "key": "/etc/uatu/key.pem"
  },
  "users": [
    { "name": "tobias", "passwordHash": "$argon2id$…" }
  ],
  "stateDir": "~/.local/state/uatu-hub"
}
```

| Field | Default | Meaning |
|---|---|---|
| `port` | `4700` | Listen port |
| `host` | `127.0.0.1` | Bind address. Non-loopback requires `tls`. |
| `tls` | none | PEM certificate + private key paths. Omit only for loopback (dev, or behind your own HTTPS proxy). |
| `users` | — | Required, non-empty. Password hashes only — generate with `uatu hub hash-password`. |
| `stateDir` | `~/.local/state/uatu-hub` | Workspace registry, personal workspace state, and the session store (secret-bearing files are created owner-only) |

Generate a password hash. The command reads the password from stdin, never
from its arguments; run `uatu hub hash-password` bare to type it at a prompt
instead of leaving it in shell history:

```sh
printf '%s' 'your-password-here' | uatu hub hash-password
```

Paste the printed `$argon2id$…` string into `users[].passwordHash`.

**Workspaces are folders you add**, anywhere on the machine: the
Add workspace page has a directory browser (starting at the daemon user's home)
— drill to a folder and add it, and `git clone` checks out into whichever
directory you have browsed to; **Change folder** beside the destination takes
you back to the browser. There is no configured workspaces root; a
`workspacesDir` key in the config is rejected at startup (it existed only in
pre-release edge builds — delete the key).

Clone credentials are selected under **More options** in Add workspace's clone
section, once the Hub has a credential that fits the URL. The Hub runs
Git in a dedicated pseudo-terminal and disables ambient Git/SSH askpass
programs, credential helpers, and agent sockets for that clone. Select a
compatible Hub credential or answer Git and OpenSSH prompts in the browser.
Interactive responses go only to that clone terminal; the Hub does not store
them or echo them in its log.

State that persists across restarts includes the workspace registry, Hub
credentials and assignments, tool overrides, the session store, and
`personal-workspace-state.json`. Workspace ids are stable. Delete
`sessions.json` in the state directory to force everyone to sign in again, or
revoke individual devices from the dashboard. Personal state is isolated by
signed-in user and workspace and contains resume choices such as document,
Follow, preview/filter/compare modes, and the last-active PTY reference.
Browser layout, dock, split, and dimensions remain client-local. Forgetting a
stopped workspace removes every user's personal record and its credential
assignments as part of the same coordinated operation.

## Web Push notifications

Add `"notifications": { "contact": "mailto:operator@example.com" }` to the hub
configuration. An HTTPS contact URL is also accepted. Restart the hub after a
configuration change. Without this setting, normal use continues and the
Notifications form explains that sender configuration is required.

Each browser profile or Home Screen installation enrolls independently through
**Manage notifications** in the Hub's Settings (a workspace reaches Settings through
its switcher). Users choose needs-answer and successful turn-completion
alerts, and either **All workspaces** or a list of workspaces. All workspaces is
a standing rule: a workspace registered later is covered from the moment the
hub sees it, with no further configuration. A device with a workspace list does
not gain newly registered workspaces until they are ticked. On iOS/iPadOS 16.4
and later, enrollment requires opening the Home
Screen installation and responding to the permission prompt from the Enable
notifications action. Use a trusted HTTPS URL on remote devices.

The hub sends encrypted Web Push requests to browser-issued Apple, Google,
Mozilla, or Windows push endpoints over HTTPS. Allow outbound access to these
services when using an egress firewall. The phone does not need an open Uatu
connection to receive a push; it does need access to the hub when opening the
conversation. Keep the hub and relevant agent running.

`notifications.json` in the private hub state directory contains the persistent
VAPID identity, enrollment endpoints/keys, login ownership, preferences, delivery
journal, and source cursors. Back it up with the rest of that state directory and
preserve its owner-only permissions. Do not publish it. Restart reuses the keys;
deleting the file loses the sender identity and requires device re-enrollment.
Unsent events expire after five minutes. Pushes wait while the user has a
visible Uatu workspace page on any device. A question held that way can still
be sent up to an hour after it was asked, once the user has been away for
30 seconds, and it then gets its own five minutes. Deduplication records have a bounded
24-hour retention window. Browser acceptance is not proof that the OS displayed
an alert immediately, and delivery is not exactly once.

If alerts seem missing while you work, that is expected: a visible Uatu page on
any of your devices, including a window left open on another screen, holds them.
If alerts stop, check the browser/OS permission and Focus settings, hub sender
configuration, the enrolled workspaces/categories, and whether the enrollment's
login expired or was revoked. The form reports a missing subscription when the
device returns. Sign in and explicitly enable again to renew its authorization.
Another application's root service worker is an enrollment conflict; Uatu does
not replace it. Close older Uatu pages during an upgrade if they still run legacy
worker cleanup, then reopen the current version to reconcile registration.

To stop sending during rollback, remove the notification contact configuration
and restart the hub, or disable enrollment on each device. Retain
`notifications.json` if returning to this version later. Older binaries can
remove the root registration through their legacy cleanup, so verify device
enrollment when upgrading again. A binary from before the All workspaces option
ignores that rule and sends from each device's stored workspace list only, until
the device is saved again on a current build. The push worker does not intercept requests or
cache application content offline.

Home Screen icons use opaque, padded artwork and versioned image URLs. iOS can
retain an installed app's old icon after a hub update. If reopening the app
does not refresh it, re-add it to the Home Screen, then check its login and
notification enrollment again.

## Credential setup and migration

The Hub no longer inherits `SSH_AUTH_SOCK`, system GnuPG homes, provider CLI
sessions, or ambient Git credential helpers for clone jobs and workspaces.
This is an intentional breaking change. Existing installations must create or
import Hub credentials and assign them before unattended `fetch`, `pull`,
`push`, provider CLI, or signed-commit jobs resume. Interactive clone prompts
remain available when no stored credential is selected.

The dashboard shows this migration warning once per signed-in user and browser
profile. Dismissing it stores only a versioned, user-scoped flag in that Hub
origin's browser storage. The login page does not read or render the flag.

### Install and check tools

The service account needs `git` and OpenSSH for SSH authentication or signing.
The Hub detects the `ssh` client separately from `ssh-agent`, `ssh-add`, and
`ssh-keygen`; workspace and selected-clone SSH commands use the validated
absolute `ssh` path.
Install GnuPG only for OpenPGP signing, `gh` only for GitHub CLI access, and
`glab` only for GitLab CLI access.

```sh
# macOS with Homebrew
brew install git openssh gnupg gh glab

# Debian or Ubuntu
sudo apt-get update
sudo apt-get install git openssh-client gnupg gh
# Install glab from GitLab's supported package repository if needed.
```

Run the Hub under the same service account it will use in production, open
**Credentials > Credential tools**, and use **Test** for each required tool.
Service managers often provide a shorter `PATH` than an interactive shell. If
discovery misses an installed executable, save its absolute path in that pane
and test again. A bad override does not replace the last usable path. Missing
GnuPG, `gh`, or `glab` disables only the capability that needs it.

### Create credentials

1. Open the authenticated dashboard's **Credentials** pane.
2. Generate a passphrase-protected SSH key, import an existing SSH private
   key with its current passphrase (or no passphrase if it has none), generate
   or import an OpenPGP signing key, or add an HTTPS/provider token. Select
   only the capabilities the credential needs.
3. For SSH and OpenPGP credentials, use **Copy public key** and register the
   public material with the provider or Git server. The Hub does not register
   keys remotely.
4. Unlock protected SSH and OpenPGP credentials, then run **Test**.
   Passphrases are used for that operation and discarded. Protected SSH and
   OpenPGP credentials return to a locked state after a Hub restart. Imported
   SSH keys without a passphrase are loaded automatically; tokens remain
   usable until disabled or deleted.
5. Assign an authentication default for each required provider host and, when
   needed, one commit-signing default per workspace. Restart any running
   workspace marked **Restart required**.

For GitHub, add an SSH authentication key under **Settings > SSH and GPG
keys > New SSH key**. Add SSH signing keys as a signing key in the same area,
or add an OpenPGP public key under **New GPG key**. For GitLab, use
**Preferences > SSH Keys** or **GPG Keys**. Other providers use their own key
registration pages. Provider access controls still decide what the key or
token may do.

New credentials have no assignments. A clone can use a credential once and
optionally retain it as the new workspace's authentication assignment. With no
selection, Git prompts in the clone panel and the supplied values are not
promoted to stored credentials.

### Managed agents and the shared UID

The Hub owns a dedicated SSH agent socket under `credential-runtime/` and a
dedicated GnuPG home under `credential-gnupg/`. It never loads keys into,
locks, reconfigures, or stops the service account's system agents. On graceful
shutdown it stops clone jobs and workspaces before stopping only the agents it
can prove it owns. Existing runtime files are preserved on startup so another
live Hub's sockets and generated session configuration are never removed before
ownership can be checked. Runtime files are not backup material.

Assignments configure normal Git, SSH, GnuPG, `gh`, and `glab` selection. They
are not an access-control boundary in the local backend. Every workspace and
Hub user runs as the daemon's OS UID. A same-UID process can inspect generated
runtime files, reach a shared managed agent, remove the generated settings, or
use a credential assigned to another workspace. Use a separate machine, VM,
container, or OS account when credentials must be isolated from one another.

### Back up and restore credentials

The state directory contains workspace and login state plus these credential
files:

- `credentials.json` stores public metadata and assignments.
- `credential-tools.json` stores validated executable overrides.
- `credential-secrets/` stores SSH private keys with their existing native
  protection and the owner-only token store.
- `credential-gnupg/` stores the Hub's private OpenPGP home.
- `credential-runtime/` is temporary and must not be backed up or restored.

Stop the Hub before taking a consistent backup. Copy the config and state
directory to encrypted storage while preserving ownership and mode bits. The
token store relies on filesystem permissions, so anyone who can read the
backup can use its tokens. Keep SSH/OpenPGP passphrases separately. On restore,
leave the Hub stopped, restore the files to the configured `stateDir`, set the
tree to the service account, and ensure private directories are mode `0700`
and private files are mode `0600`. Do not restore `credential-runtime/`.
Start the Hub, test tools and credentials, unlock keys, and restart workspaces.

### Revoke and remove access

Use **Lock** to remove an SSH identity from the Hub-managed agent. OpenPGP
credentials share one Hub-managed GnuPG agent, so disabling one blocks its new
use without locking unrelated OpenPGP credentials; the agent stops on Hub
shutdown. Use **Disable** or **Unassign** to prevent new Hub-selected use, and **Delete**
to remove local backing after confirming assignment removal. These actions do
not terminate an existing SSH multiplexed connection or revoke provider-side
tokens and sessions. For a lost or compromised credential, also delete the
public key or revoke the token at every provider, close persistent remote
connections, rotate the credential, update assignments, and restart affected
workspaces. Device revocation in the dashboard revokes Hub login only; it does
not revoke Git credentials.

### Roll back the migration

To return temporarily to a pre-managed-credential release, stop the Hub, back
up its state directory, install the previous binary, and start the service with
the old environment and agent sockets configured as that release expected.
Restart all workspaces so they inherit the old process environment. The old
binary ignores the new credential files; it does not convert Hub-managed keys
into system-agent identities. Do not delete the new state until the rollback
has been verified. Restoring the current binary restores managed behavior, but
SSH and OpenPGP keys must be unlocked again.

## Certificates — three worked paths

### Path A: mkcert (LAN homelab, no domain)

[mkcert](https://github.com/FiloSottile/mkcert) runs a private CA on your
machine and issues certificates your own devices trust.

```sh
# On the server
brew install mkcert   # or: apt install mkcert / the release binary
mkcert -install
mkcert -cert-file ~/.config/uatu/cert.pem -key-file ~/.config/uatu/key.pem \
  homebox.lan 192.168.1.50
```

Point the config at the two files:

```json
"host": "0.0.0.0",
"tls": { "cert": "~/.config/uatu/cert.pem", "key": "~/.config/uatu/key.pem" }
```

**Trust the CA on your iPad/iPhone** (once): run `mkcert -CAROOT` to find
`rootCA.pem`, get it onto the device (AirDrop works), then Settings →
General → VPN & Device Management → install the profile, and Settings →
General → About → Certificate Trust Settings → enable full trust for it.
Safari will then treat `https://homebox.lan:4700` as secure, which is what
makes the PWA install and clipboard work.

**Trust the CA on other Macs (UatuCode Desktop)**: the desktop app connects
to hubs with system trust only — there is no certificate-exception dialog.
On any Mac that isn't the mkcert machine, import `rootCA.pem` into the
System keychain and mark it trusted:

```sh
sudo security add-trusted-cert -d -r trustRoot \
  -k /Library/Keychains/System.keychain rootCA.pem
```

Certificates from a public CA (Path B/C, Let's Encrypt via tailscale) need
none of this — they are trusted everywhere already.

Finish with the [systemd unit](#systemd) or [launchd plist](#launchd) below.

### Path B: tailscale, native TLS (`tailscale cert`)

Tailscale can mint a real Let's Encrypt certificate for your machine's
tailnet name — no CA installs on any device.

1. In the [tailscale admin console](https://login.tailscale.com/admin/dns),
   enable **MagicDNS** and **HTTPS certificates**.
2. On the server:

```sh
tailscale cert homebox.tail1234.ts.net
# → homebox.tail1234.ts.net.crt / homebox.tail1234.ts.net.key in $PWD
mkdir -p ~/.config/uatu
mv homebox.tail1234.ts.net.crt ~/.config/uatu/cert.pem
mv homebox.tail1234.ts.net.key ~/.config/uatu/key.pem
```

3. Config:

```json
"host": "0.0.0.0",
"tls": { "cert": "~/.config/uatu/cert.pem", "key": "~/.config/uatu/key.pem" }
```

The hub is now `https://homebox.tail1234.ts.net:4700` from every device on
your tailnet.

**Renewal is on you** — these certificates expire after ~90 days. A systemd
timer re-running `tailscale cert` monthly keeps them fresh:

```ini
# /etc/systemd/system/uatu-hub-cert.service
[Unit]
Description=Renew tailscale certificate for uatu hub

[Service]
Type=oneshot
User=uatu
ExecStart=/bin/sh -c 'cd /home/uatu/.config/uatu && tailscale cert \
  --cert-file cert.pem --key-file key.pem homebox.tail1234.ts.net'
ExecStartPost=/usr/bin/systemctl restart uatu-hub.service
```

```ini
# /etc/systemd/system/uatu-hub-cert.timer
[Unit]
Description=Monthly uatu hub certificate renewal

[Timer]
OnCalendar=monthly
Persistent=true

[Install]
WantedBy=timers.target
```

```sh
sudo systemctl enable --now uatu-hub-cert.timer
```

(Note the restart in `ExecStartPost` — the hub reads the PEM files at
startup, and remember that a restart restarts sessions.)

Finish with the [systemd unit](#systemd) below.

### Path C: tailscale, fronted (`tailscale serve`)

Zero certificate management: the hub listens plain-HTTP on loopback and
`tailscale serve` terminates HTTPS in front of it, minting and renewing
certificates itself.

Config — note loopback host and **no `tls` block**:

```json
"port": 4700,
"host": "127.0.0.1"
```

Then:

```sh
tailscale serve --bg --https=443 http://127.0.0.1:4700
tailscale serve status   # verify
```

The hub is now `https://homebox.tail1234.ts.net/` on your tailnet. The
`--bg` configuration persists across reboots on its own; you only need the
hub service below.

Finish with the [systemd unit](#systemd) or [launchd plist](#launchd) below.

### Path C variant: your own reverse proxy (Caddy, nginx)

The same loopback shape works with any HTTPS-terminating proxy — with one
requirement: **the proxy must pass the browser's `Host` through unchanged**,
because the hub validates the browser's `Origin` against the `Host` it
receives (login, state-changing APIs, and session WebSockets all 403 on a
mismatch). It should also forward the scheme and client address so cookies
gain `Secure` and login rate limiting keys per client.

Caddy does all of this by default — `reverse_proxy 127.0.0.1:4700` is a
complete config. nginx does **not**: a default `proxy_pass` rewrites `Host`
to the upstream address. A working block:

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ""      close;
}

server {
    listen 443 ssl;
    server_name hub.example.com;
    # ssl_certificate / ssl_certificate_key as usual

    location / {
        proxy_pass http://127.0.0.1:4700;
        proxy_http_version 1.1;
        # REQUIRED: the hub's origin gate compares Origin against this, and
        # the session cookie is named for its port. $http_host is the
        # browser's header verbatim; $host would drop a non-default port.
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        # WebSockets (the terminal) and SSE (the live stream).
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_buffering off;
        proxy_read_timeout 1d;
    }
}
```

## Running as a service

### systemd (Linux) {#systemd}

```ini
# /etc/systemd/system/uatu-hub.service
[Unit]
Description=UatuCode Hub
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
Type=simple
User=uatu
ExecStart=/usr/local/bin/uatu hub --config /home/uatu/.config/uatu/hub.json
Restart=on-failure
# Keep the unit running when the kernel OOM-kills one process in its cgroup.
OOMPolicy=continue
# The hub prints its URL on stdout and operational notes on stderr.
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now uatu-hub.service
journalctl -u uatu-hub -f     # watch it come up
```

`OOMPolicy=continue` matters because systemd's default (`stop`) stops the
whole unit when the kernel OOM-kills any process in its cgroup. One session
process (an agent, a test run, a browser) running out of memory would then
end every session, and `Restart=on-failure` would bring the hub back with
none of them. With `continue`, the kill affects only that process. If the
hub process itself is killed, the unit still fails and `Restart=on-failure`
restarts it. Don't set a negative `OOMScoreAdjust` to protect the hub: the
value is inherited by child processes, so it would shield the session
workloads too and push the OOM killer onto other host processes.

Upgrading `uatu` doesn't change a unit file you've already installed. If
yours doesn't set `OOMPolicy`, add it with a drop-in:

```sh
sudo systemctl edit uatu-hub
```

In the editor, add:

```ini
[Service]
OOMPolicy=continue
```

Then check that it applies: `systemctl show -p OOMPolicy uatu-hub` should
print `OOMPolicy=continue`.

When the hub stops, its journal line names the signal it received, for
example `uatu hub: shutting down (SIGTERM)`. The line can't tell you why the
signal was sent: under the default `stop` policy, systemd sends the same
`SIGTERM` for `systemctl stop` and for an out-of-memory stop. If the kernel
kills the hub process itself, the hub writes no shutdown line at all. For
the cause, look in the journal around the restart: systemd usually notes an
out-of-memory kill in `journalctl -u uatu-hub` (the wording varies by
systemd version), and the kernel log (`journalctl -k`, usually root-only)
names the process the kernel killed. `systemctl show -p Result` doesn't
help once the unit has restarted, because systemd resets it on every start.

Remember: `systemctl restart uatu-hub` terminates running sessions'
shells. Workspaces resume from the dashboard.

### launchd (macOS) {#launchd}

```xml
<!-- ~/Library/LaunchAgents/se.coll8.uatu-hub.plist -->
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>se.coll8.uatu-hub</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/uatu</string>
    <string>hub</string>
    <string>--config</string>
    <string>/Users/you/.config/uatu/hub.json</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>/tmp/uatu-hub.log</string>
  <key>StandardErrorPath</key><string>/tmp/uatu-hub.log</string>
</dict>
</plist>
```

```sh
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/se.coll8.uatu-hub.plist
launchctl kickstart -k gui/$(id -u)/se.coll8.uatu-hub
tail -f /tmp/uatu-hub.log
```

## Day-2 notes

- **Dashboard**: running workspaces show their terminals (how many are open or
  running in the background, and what runs in each) and whether an agent is
  **Working**. Jump-in URLs and bookmarks are stable per
  workspace.
- **Losing connectivity is fine**: closing the iPad's lid, a train tunnel, a
  hub-reachability blip — terminal sessions detach and reattach with their
  scrollback and active TUI state; the shell keeps running as long as the
  *child* stays up. A different client sees the PTY in the session picker and
  must explicitly attach or take it over; saved last-active state never causes
  an automatic cross-client attachment.
- **Stopping a session** from the dashboard terminates its shells — the
  dashboard asks for confirmation naming the workspace, and says when terminals
  or running agents will be ended. On a phone, **Stop workspace** is in the
  row's **More**. A row says **Needs your answer** while its agent waits for
  you, and **Working** while one runs; select either to open that conversation.
- **Login lockout**: five failed attempts per minute per address; wait a
  minute. Revoke a single device from the dashboard's Devices pane; rotate
  everyone's sessions by deleting `sessions.json` in the state dir.
- **Several hubs through port forwards** (`ssh -L`, AWS SSM, WSL2) reached
  as `127.0.0.1:4700`, `:4701`, and so on keep separate logins. Browsers
  scope cookies by host, not port, so the hub names its session cookie for
  the port the browser used (`uatu_hub_4701`). At a default port the name
  stays `uatu_hub`. Nothing to configure. Browsers still send every hub's
  cookie to every port on that host (cookies never isolate by port), so
  forward only hubs you would hand your password to. A fronting proxy must
  still pass `Host` through unchanged (see Path C).
- **Egress for subscription costs**: when OpenCode 2.x reports a zero cost for an OpenAI model (as under a ChatGPT plan),
  a session fetches OpenCode's model catalog from `models.opencode.ai` (about
  11 MB, at most hourly) to price that usage at list prices. Blocked or
  offline, those costs read as "no price reported". OpenCode's own
  `OPENCODE_MODELS_URL`, `OPENCODE_MODELS_PATH` and
  `OPENCODE_DISABLE_MODELS_FETCH` settings apply. See
  [CHAT.md](CHAT.md#opencode).
- **Sizing**: each running session is one Bun process (plus a watchdog and
  your shells). A handful of sessions is well within a small homelab box.
