#!/usr/bin/env bun
// Smoke test for the compiled `dist/uatu` binary, run the way users run it:
// `uatu hub` with a throwaway config, testdata/watch-docs registered through
// the Hub API, and its session loaded in a real browser. The hub spawns the
// session child from the same binary, so the compiled child is covered too.
// Exists because the full e2e suite runs in *dev* mode (via
// `tests/e2e/server.ts`) and therefore misses bugs that only surface under
// `bun build --compile` — like the HTMLBundle chunks going unserved, or
// app.ts becoming a lazy `__esm()` module that never runs at boot. Both of
// those bit the feature-folder refactor in PR #57.
//
// Three layers of checks:
//   0. CLI-level — a user-shaped `uatu serve` exits non-zero with the hub
//      bootstrap steps; the SSH guardian mode rejects EOF fail-closed
//   1. HTTP-level — the hub signs in, registers, and starts the workspace;
//      the session's chunk is served as JS, its /api/state has documents, and
//      the brokered live stream delivers document state (cheap; catches the
//      route-table / chunk-serving class of bug)
//   2. Browser-level — headless Chromium, signed in with the hub cookie,
//      loads the session and waits for the connection indicator and the
//      document count (catches anything that keeps `loadInitialState()` from
//      running, which the HTTP probes can't detect)
//   3. Debug run — a second, separate hub with UATU_DEBUG set, whose session
//      must report in /debug/metrics that a transcript scan ran in the bundled
//      worker at boot. The runs above keep the normal configuration.
//
// Runtime: ~15s. Intended for CI after `bun run build`.

import { chromium, expect } from "@playwright/test";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { TRANSCRIPT_SCAN_WORKER_CHECK_GAUGE } from "../src/chat/claude/transcript-scan-check";
import {
  buildLiveStreamQuery,
  LIVE_ENVELOPE_EVENT,
  LIVE_STREAM_PATH,
  parseLiveEnvelope,
} from "../src/shared/live-protocol";

const ROOT = path.resolve(import.meta.dir, "..");
// UATU_SMOKE_BINARY lets the release workflow smoke the cross-compiled
// linux-x64 artifact instead of the default host build.
const BINARY = path.resolve(ROOT, process.env.UATU_SMOKE_BINARY ?? path.join("dist", "uatu"));
const WORKSPACE = path.join(ROOT, "testdata", "watch-docs");
const USER = { name: "smoke", password: "smoke-password" };

let exitCode = 0;
const pass = (msg: string) => console.log(`  ✓ ${msg}`);
const fail = (msg: string) => {
  console.log(`  ✗ ${msg}`);
  exitCode = 1;
};
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type Completed = { code: number | null; stdout: string; stderr: string; timedOut: boolean; error?: Error };

// Runs the binary to completion, killing it after timeoutMs. Without input,
// stdin is closed at once (EOF).
function runBinary(args: string[], options: { input?: string; timeoutMs?: number } = {}): Promise<Completed> {
  return new Promise(resolve => {
    const child = spawn(BINARY, args, { stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout!.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs ?? 10_000);
    child.once("error", error => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr, timedOut, error });
    });
    child.once("close", code => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
    if (options.input !== undefined) child.stdin!.end(options.input);
  });
}

async function checkSshSupervisorDispatch(): Promise<void> {
  const result = await runBinary(["--ssh-agent-supervisor"], { timeoutMs: 5_000 });
  if (result.timedOut) {
    fail("compiled SSH guardian mode did not reject EOF within 5s");
  } else if (result.error) {
    fail(`compiled SSH guardian mode failed to launch: ${result.error.message}`);
  } else if (result.code !== 2) {
    fail(`compiled SSH guardian mode returned ${result.code ?? "no exit code"} for EOF (expected 2)`);
  } else {
    pass("compiled SSH guardian mode rejects EOF fail-closed");
  }
}

async function checkServeRemoved(): Promise<void> {
  const result = await runBinary(["serve", WORKSPACE, "--no-open"], { timeoutMs: 10_000 });
  if (result.timedOut) {
    fail("user-shaped `uatu serve` did not exit; it started a session instead of refusing");
  } else if (result.code === 0 || result.code === null) {
    fail(`user-shaped \`uatu serve\` exited ${result.code ?? "without a code"} (expected non-zero)`);
  } else if (!result.stderr.includes("uatu hub hash-password") || result.stdout !== "") {
    fail(`user-shaped \`uatu serve\` did not print the hub bootstrap steps to stderr only (stderr: ${result.stderr.slice(0, 200)})`);
  } else {
    pass(`user-shaped \`uatu serve\` exits ${result.code} with the hub bootstrap steps`);
  }
}

await checkSshSupervisorDispatch();
await checkServeRemoved();

// A throwaway hub: its own config, user, and state dir under a temp root.
const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "uatu-smoke-"));
const hashed = await runBinary(["hub", "hash-password"], { input: USER.password });
if (hashed.code !== 0 || !hashed.stdout.trim().startsWith("$argon2")) {
  fail(`\`uatu hub hash-password\` failed (code ${hashed.code}): ${hashed.stderr.slice(0, 200)}`);
  await fs.rm(tempRoot, { recursive: true, force: true });
  process.exit(1);
}
// One config per hub run, each with its own state dir.
async function writeConfig(name: string): Promise<string> {
  const configPath = path.join(tempRoot, `${name}.json`);
  await fs.writeFile(
    configPath,
    JSON.stringify({
      host: "127.0.0.1",
      users: [{ name: USER.name, passwordHash: hashed.stdout.trim() }],
      stateDir: path.join(tempRoot, `${name}-state`),
      notifications: { contact: "mailto:smoke@example.com" },
    }),
  );
  return configPath;
}

type Hub = {
  /** The URL origin the hub printed, or null when it exited or printed none. */
  origin: Promise<string | null>;
  /** What the hub said, so a boot failure in CI shows its exit code and
   * stderr instead of a bare "did not start". */
  captured: string[];
  exited: () => { code: number | null; signal: string | null } | undefined;
  /** SIGTERM stops the hub, and the hub stops its session children. Waits
   * for it so no child is left holding a port for later CI steps. */
  stop: () => Promise<void>;
};

const runningHubs = new Set<ReturnType<typeof spawn>>();
process.on("SIGINT", () => { for (const child of runningHubs) child.kill("SIGTERM"); });
process.on("SIGTERM", () => { for (const child of runningHubs) child.kill("SIGTERM"); });

// node:child_process rather than Bun.spawn so the CI environment doesn't
// need to worry about subprocess inheritance quirks; the binary itself is
// still pure Bun. `--port 0` picks a free port, reported by the URL line.
function startHub(configPath: string, env?: NodeJS.ProcessEnv): Hub {
  const child = spawn(BINARY, ["hub", "--config", configPath, "--port", "0"], {
    stdio: ["ignore", "pipe", "pipe"],
    ...(env ? { env } : {}),
  });
  runningHubs.add(child);
  const captured: string[] = [];
  child.stderr?.on("data", (chunk: Buffer) => captured.push(chunk.toString()));
  let exited: { code: number | null; signal: string | null } | undefined;
  child.on("exit", (code, signal) => {
    exited = { code, signal };
    runningHubs.delete(child);
  });
  const origin = new Promise<string | null>(resolve => {
    let buffered = "";
    const timer = setTimeout(() => resolve(null), 20_000);
    child.stdout?.on("data", (chunk: Buffer) => {
      captured.push(chunk.toString());
      buffered += chunk.toString();
      const match = /^(http:\/\/[^\s/]+)\/$/m.exec(buffered);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]!);
      }
    });
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    const stopped = await Promise.race([
      new Promise<boolean>(resolve => child.once("exit", () => resolve(true))),
      sleep(15_000).then(() => false),
    ]);
    if (!stopped) child.kill("SIGKILL");
  };
  return { origin, captured, exited: () => exited, stop };
}

// A failure that leaves nothing further to check. Thrown rather than
// exiting, so the finally block still stops the hub and its children.
class BootFailure extends Error {}

// Reads SSE frames until one satisfies `accept` or the deadline passes.
async function readUntilFrame(
  body: ReadableStream<Uint8Array>,
  accept: (event: string, data: string) => boolean,
  timeoutMs: number,
): Promise<boolean> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const deadline = Date.now() + timeoutMs;
  let buffered = "";
  try {
    while (Date.now() < deadline) {
      const next = await Promise.race([
        reader.read(),
        sleep(Math.max(0, deadline - Date.now())).then(() => null),
      ]);
      if (next === null || next.done) return false;
      buffered += decoder.decode(next.value, { stream: true });
      let boundary = buffered.indexOf("\n\n");
      while (boundary !== -1) {
        const frame = buffered.slice(0, boundary);
        buffered = buffered.slice(boundary + 2);
        const event = /^event: (.*)$/m.exec(frame)?.[1] ?? "";
        const data = /^data: (.*)$/m.exec(frame)?.[1] ?? "";
        if (accept(event, data)) return true;
        boundary = buffered.indexOf("\n\n");
      }
    }
    return false;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

// The hub's origin once it printed its URL.
async function booted(hub: Hub): Promise<string> {
  const base = await hub.origin;
  if (base) return base;
  const exited = hub.exited();
  throw new BootFailure(
    exited
      ? `compiled hub exited during boot (code ${exited.code}, signal ${exited.signal ?? "none"})`
      : "compiled hub printed no URL within 20s",
  );
}

async function signIn(base: string): Promise<{ sessionId: string; cookiePair: string }> {
  const login = await fetch(`${base}/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...USER, deviceLabel: "smoke" }),
  });
  if (!login.ok) {
    throw new BootFailure(`hub login returned ${login.status}`);
  }
  const { sessionId } = (await login.json()) as { sessionId: string };
  return { sessionId, cookiePair: (login.headers.get("set-cookie") ?? "").split(";")[0]! };
}

// Registering starts the session: the hub spawns this same binary as the
// workspace's child and answers 200 once it serves. Only an explicit
// `running: false` means the registration committed without a session.
async function registerWatchDocs(base: string, sessionId: string): Promise<{ id: string; session: string }> {
  const registered = await fetch(`${base}/api/hub/workspaces`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${sessionId}` },
    body: JSON.stringify({ path: WORKSPACE }),
  });
  const workspace = (await registered.json().catch(() => ({}))) as { id?: string; running?: boolean; error?: string };
  if (!registered.ok || !workspace.id || workspace.running === false) {
    throw new BootFailure(`registering testdata/watch-docs returned ${registered.status}: ${JSON.stringify(workspace).slice(0, 200)}`);
  }
  return { id: workspace.id, session: `${base}/s/${encodeURIComponent(workspace.id)}/` };
}

// A boot failure shows the hub's output; anything else only its message.
function reportFailure(error: unknown, hub: Hub): void {
  if (error instanceof BootFailure) {
    fail(error.message);
    console.log(`\n--- ${BINARY} output ---\n${hub.captured.join("").trimEnd() || "(nothing on stdout/stderr)"}\n--- end output ---`);
  } else {
    fail(`smoke aborted: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const hub = startHub(await writeConfig("hub"));
try {
  const BASE = await booted(hub);
  pass(`compiled hub listens at ${BASE}/`);
  for (const asset of ["/push-worker.js", "/hub-assets/notifications.js"]) {
    const response = await fetch(BASE + asset);
    if (!response.ok || !response.headers.get("content-type")?.includes("javascript") || (await response.text()).length < 100) {
      throw new BootFailure(`compiled notification asset ${asset} is unavailable`);
    }
  }
  pass("compiled push worker and notification client assets are served without login");

  // === Layer 1: HTTP-level checks ===

  const { sessionId, cookiePair } = await signIn(BASE);
  const [cookieName, cookieValue] = [cookiePair.slice(0, cookiePair.indexOf("=")), cookiePair.slice(cookiePair.indexOf("=") + 1)];
  const cookie = { cookie: cookiePair };
  pass("hub login returns a session and cookie");
  const notificationState = await fetch(`${BASE}/api/hub/notifications`, { headers: { authorization: `Bearer ${sessionId}` } }).then(response => response.json()) as { configured: boolean; publicKey: string };
  if (!notificationState.configured || notificationState.publicKey.length !== 87) throw new BootFailure("compiled notification sender did not initialize");
  pass("compiled notification sender exposes its persisted VAPID public key");

  const { id: workspaceId, session: SESSION } = await registerWatchDocs(BASE, sessionId);
  pass(`hub registered and started testdata/watch-docs as '${workspaceId}'`);

  // Bug 3 (uatu-2): a first-attempt worktree registration always failed in
  // production ("folder path is reserved by another operation") because two
  // path-reservation fences — WorktreeService's own and the one
  // onboarding.configureWorktree() takes for the registry commit — shared a
  // single PathReservationCoordinator in main.ts and self-conflicted. A
  // real repository, registered and forked here through the same
  // POST /api/hub/worktrees/create route the dashboard's dialog calls, is
  // what the user actually hit: it must succeed on the FIRST attempt.
  const worktreeRepo = path.join(tempRoot, "worktree-repo");
  await fs.mkdir(worktreeRepo, { recursive: true });
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Uatu Smoke",
    GIT_AUTHOR_EMAIL: "uatu-smoke@example.test",
    GIT_COMMITTER_NAME: "Uatu Smoke",
    GIT_COMMITTER_EMAIL: "uatu-smoke@example.test",
  };
  async function git(args: string[]): Promise<void> {
    const child = spawn("git", ["-c", "commit.gpgsign=false", ...args], { cwd: worktreeRepo, env: gitEnv, stdio: "ignore" });
    const code = await new Promise<number | null>(resolve => child.once("close", resolve));
    if (code !== 0) throw new BootFailure(`git ${args.join(" ")} exited ${code} setting up the worktree smoke fixture`);
  }
  await git(["init", "--initial-branch=main"]);
  await fs.writeFile(path.join(worktreeRepo, "README.md"), "# worktree-repo\n");
  // Ignored generated output: build/ is listed on demand, and a client opening
  // the render admits it. All fixture writes stay inside the throwaway workspace.
  const mediaBytes = Uint8Array.from({ length: 1024 * 1024 }, (_, index) => index % 251);
  await fs.writeFile(path.join(worktreeRepo, ".gitignore"), "build/\n");
  await fs.mkdir(path.join(worktreeRepo, "build/renders"), { recursive: true });
  await fs.writeFile(path.join(worktreeRepo, "build/renders/smoke.wav"), mediaBytes);
  await git(["add", "."]);
  await git(["commit", "-m", "initial"]);
  const registeredRepo = await fetch(`${BASE}/api/hub/workspaces`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${sessionId}` },
    body: JSON.stringify({ path: worktreeRepo }),
  });
  const repoWorkspace = (await registeredRepo.json().catch(() => ({}))) as { id?: string; error?: string };
  if (!registeredRepo.ok || !repoWorkspace.id) {
    fail(`registering the worktree smoke fixture repo returned ${registeredRepo.status}: ${JSON.stringify(repoWorkspace).slice(0, 200)}`);
  } else {
    const mediaSession = `${BASE}/s/${encodeURIComponent(repoWorkspace.id)}/`;
    type MediaState = { epoch: string; roots: { docs: { rootId: string; relativePath: string; revision: number }[] }[] };
    let mediaIdentity: { epoch: string; rootId: string; relativePath: string; revision: number } | undefined;
    const deadline = Date.now() + 10_000;
    while (!mediaIdentity && Date.now() < deadline) {
      const state = await fetch(`${mediaSession}api/state?documentPath=${encodeURIComponent("build/renders/smoke.wav")}`, { headers: cookie }).then(response => response.json()) as MediaState;
      const doc = state.roots?.flatMap(root => root.docs).find(doc => doc.relativePath === "build/renders/smoke.wav");
      if (doc && state.epoch) mediaIdentity = { ...doc, epoch: state.epoch };
      else await sleep(50);
    }
    if (!mediaIdentity) throw new BootFailure("compiled child did not admit the opened ignored media output");
    const mediaUrl = new URL("api/media", mediaSession);
    mediaUrl.search = new URLSearchParams({ rootId: mediaIdentity.rootId, path: mediaIdentity.relativePath, epoch: mediaIdentity.epoch, revision: String(mediaIdentity.revision) }).toString();
    if ((await fetch(mediaUrl)).status !== 401) throw new BootFailure("compiled Hub media route did not enforce authentication");
    for (const variant of ["full", "range", "head"] as const) {
      const response = await fetch(mediaUrl, { method: variant === "head" ? "HEAD" : "GET", headers: { ...cookie, ...(variant !== "full" ? { range: "bytes=7-18" } : {}) } });
      const body = new Uint8Array(await response.arrayBuffer());
      const expected = variant === "head" ? new Uint8Array() : variant === "range" ? mediaBytes.subarray(7, 19) : mediaBytes;
      const length = variant === "range" ? 12 : mediaBytes.length;
      if (response.status !== (variant === "range" ? 206 : 200)
        || response.headers.get("content-type") !== "audio/wav"
        || response.headers.get("content-length") !== String(length)
        || response.headers.get("accept-ranges") !== "bytes"
        || response.headers.has("content-encoding")
        || (variant === "range" && response.headers.get("content-range") !== `bytes 7-18/${mediaBytes.length}`)
        || !Buffer.from(body).equals(Buffer.from(expected))) {
        throw new BootFailure(`compiled Hub media ${variant} response violated its internal byte/range/HEAD contract (${response.status})`);
      }
    }
    pass("compiled Hub and child authenticate ignored media and preserve full/range/HEAD bytes and headers");
    const created = await fetch(`${BASE}/api/hub/worktrees/create`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${sessionId}` },
      body: JSON.stringify({
        sourceWorkspaceId: repoWorkspace.id,
        mode: "new-branch",
        branch: "feature/smoke",
        base: { kind: "local", ref: "main" },
      }),
    });
    const outcome = (await created.json().catch(() => ({}))) as { ok?: boolean; registered?: boolean; error?: { message?: string } };
    if (!created.ok || outcome.ok !== true || outcome.registered !== true) {
      fail(`POST /api/hub/worktrees/create did not report ok/registered on the first attempt (${created.status}): ${JSON.stringify(outcome).slice(0, 300)}`);
    } else {
      pass("POST /api/hub/worktrees/create registers on the first attempt (Bug 3)");
    }
  }

  // Chunk URL — Bun generates `chunk-XXXX.js` references in the compiled
  // HTML, relocated under the session's base path. If `routes:
  // buildRoutes(...)` hides the HTMLBundle from Bun's bundler, this URL falls
  // through to the SPA navigation fallback and returns HTML — the bug from
  // PR #57.
  const shell = await fetch(SESSION, { headers: { ...cookie, accept: "text/html" } });
  const shellBody = await shell.text();
  const chunkRef = /["']([^"']*\/chunk-[a-z0-9]+\.js)["']/.exec(shellBody)?.[1];
  if (!shell.ok || !chunkRef) {
    fail(`session shell (${shell.status}) has no chunk-*.js script tag`);
  } else {
    const chunkUrl = new URL(chunkRef, SESSION);
    const chunkResponse = await fetch(chunkUrl, { headers: cookie });
    const contentType = chunkResponse.headers.get("content-type") ?? "";
    if (!contentType.includes("javascript")) {
      fail(`${chunkUrl.pathname}: expected JS content-type, got "${contentType}"`);
    } else {
      pass(`${chunkUrl.pathname} is served as JS (${contentType})`);
    }
  }

  // /api/state shape — we don't pin the fixture's document count because it
  // can grow; non-empty proves the child actually indexed something.
  const stateBody = (await fetch(`${SESSION}api/state`, { headers: cookie }).then(r => r.json())) as {
    roots?: { docs?: unknown[] }[];
  };
  const docCount = stateBody.roots?.[0]?.docs?.length ?? 0;
  if (docCount === 0) {
    fail(`session /api/state returned zero documents (raw: ${JSON.stringify(stateBody).slice(0, 200)})`);
  } else {
    pass(`session /api/state returns ${docCount} documents`);
  }

  // The brokered live stream — the page's only live transport — must open
  // and deliver the workspace's document state.
  const query = buildLiveStreamQuery({ ws: workspaceId, activity: false, subs: [{ topic: "document" }], reconnect: false });
  const live = await fetch(`${BASE}${LIVE_STREAM_PATH}?${query}`, { headers: { ...cookie, accept: "text/event-stream" } });
  const liveType = live.headers.get("content-type") ?? "";
  if (!live.ok || !liveType.includes("text/event-stream") || !live.body) {
    fail(`${LIVE_STREAM_PATH}: expected a text/event-stream, got ${live.status} "${liveType}"`);
  } else {
    const delivered = await readUntilFrame(
      live.body,
      (event, data) => {
        if (event !== LIVE_ENVELOPE_EVENT) return false;
        const envelope = parseLiveEnvelope(data);
        return envelope?.topic === "document" && envelope.event.kind === "data";
      },
      10_000,
    );
    if (delivered) {
      pass(`${LIVE_STREAM_PATH} delivers the session's document state`);
    } else {
      fail(`${LIVE_STREAM_PATH} delivered no document state within 10s`);
    }
  }

  // === Layer 2: Browser-level check ===
  // This is what catches the lazy `__esm()` class of bug: the bundle
  // loaded, /api/state responds to curl, but the SPA never fetches it
  // because its module init was deferred and never triggered. We need a
  // real browser to confirm `loadInitialState()` actually fires.

  const browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    await context.addCookies([{ name: cookieName, value: cookieValue, url: BASE }]);
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", error => pageErrors.push(error.message));

    await page.goto(SESSION, { waitUntil: "load", timeout: 10_000 });
    // Wait for the SPA to settle: live stream connected and the document
    // tree populated. Both come from `loadInitialState()` + the first
    // document state — if either never runs, these waits time out, which is
    // exactly the signal we want.
    await expect(page.locator("#connection-state .connection-label"))
      .toHaveText("Connected", { timeout: 10_000 });
    await expect(page.locator("#document-count"))
      .not.toHaveText("0", { timeout: 10_000 });

    const documentCount = (await page.locator("#document-count").textContent())?.trim() ?? "";
    const connectionLabel = (await page.locator(".connection-label").textContent())?.trim() ?? "";

    if (pageErrors.length > 0) {
      fail(`browser pageerror(s): ${pageErrors.join(" | ")}`);
    } else {
      pass("SPA loaded with no page errors");
    }

    const countMatch = documentCount.match(/^(\d+)$/);
    const reportedCount = countMatch ? Number.parseInt(countMatch[1]!, 10) : 0;
    if (reportedCount === 0) {
      fail(`SPA never populated #document-count (got "${documentCount}")`);
    } else {
      pass(`SPA populated #document-count: "${documentCount}"`);
    }

    if (connectionLabel !== "Connected") {
      fail(`SPA connection-label: "${connectionLabel}" (expected "Connected")`);
    } else {
      pass("SPA connection-label: Connected");
    }

    // Bug 1 (uatu-2): the dashboard's worktree controls inline
    // worktreeDialogScript — installWorktreeDialog stringified — straight
    // into a plain <script> tag (src/hub/pages.ts). The e2e suite runs the
    // Hub from source, so it never minifies that string; only a real
    // `bun build --compile --minify` bundle (this binary) can reproduce the
    // production ReferenceError. Reuse the same page/cookie; keep this
    // short.
    const dashboardErrors: string[] = [];
    page.on("pageerror", error => dashboardErrors.push(error.message));
    await page.goto(`${BASE}/`, { waitUntil: "load", timeout: 10_000 });
    const fork = page.locator('button[aria-label^="Add worktree to "]').first();
    await expect(fork).toBeVisible({ timeout: 10_000 });
    await fork.click();
    const menu = page.getByRole("menu", { name: "Create worktree" });
    await expect(menu).toBeVisible({ timeout: 5_000 });
    const menuItems = menu.getByRole("menuitem");
    await expect(menuItems).toHaveCount(3);
    const menuItemNames = await menuItems.allTextContents();
    const expectedMenuItems = ["New branch / worktree", "Existing branch", "Register worktree…"];
    if (expectedMenuItems.some((label, index) => menuItemNames[index] !== label)) {
      fail(`dashboard fork menu items: ${JSON.stringify(menuItemNames)} (expected ${JSON.stringify(expectedMenuItems)})`);
    } else {
      pass("dashboard fork menu opens with the three New branch/Existing branch/Register worktree… items");
    }
    await menu.getByRole("menuitem", { name: "Register worktree…" }).click();
    const dialogHeading = page.getByRole("heading", { name: "Register worktree" });
    await expect(dialogHeading).toBeVisible({ timeout: 10_000 });
    // The smoke's own repository has one checkout Uatu created and registered
    // above, so Git lists nothing unregistered: the empty state is the
    // truthful answer, and it is what proves the list rendered from the
    // published JSON rather than throwing.
    await expect(page.getByText("Every worktree Git lists is registered.")).toBeVisible({ timeout: 10_000 });
    if (dashboardErrors.length > 0) {
      fail(`dashboard pageerror(s) opening the worktree dialog: ${dashboardErrors.join(" | ")}`);
    } else {
      pass("dashboard opens the Register worktree list with no page errors");
    }
  } finally {
    await browser.close();
  }
} catch (error) {
  reportFailure(error, hub);
} finally {
  await hub.stop();
}

// === Layer 3: Debug run ===
// The compiled binary bundles the transcript scan worker as a second
// entrypoint. A worker missing from the bundle would leave Claude history
// parsing silently on the main thread. A debug session starts the worker at
// boot and runs one small transcript scan through it (descriptor sharing and
// entry cloning included), so this separate hub runs with UATU_DEBUG, which
// reaches its sessions through its environment and mounts their
// /debug/metrics; diagnostics and the scanned file go to the temp root rather
// than the real cache. The gauge reads 1 once that scan ran in the worker and
// returned the expected entries, 0 when it did not (including a worker that
// did not answer within its 5 s startup timeout).
const debugHub = startHub(await writeConfig("debug-hub"), { ...process.env, UATU_DEBUG: "1", XDG_CACHE_HOME: path.join(tempRoot, "cache") });
try {
  const base = await booted(debugHub);
  const { sessionId, cookiePair } = await signIn(base);
  const { session } = await registerWatchDocs(base, sessionId);
  pass(`debug hub (UATU_DEBUG=1) listens at ${base}/ and started testdata/watch-docs`);
  const checked = await (async () => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const response = await fetch(`${session}debug/metrics`, { headers: { cookie: cookiePair } });
      if (!response.ok) return `HTTP ${response.status}`;
      const { counters } = await response.json() as { counters: Record<string, number> };
      const value = counters[TRANSCRIPT_SCAN_WORKER_CHECK_GAUGE];
      if (value !== undefined) return value;
      await sleep(100);
    }
    return "no report within 15s";
  })();
  if (checked === 1) {
    pass("the debug session ran a transcript scan in the bundled worker at boot");
  } else {
    fail(`the debug session's boot transcript scan did not run in the worker (/debug/metrics ${TRANSCRIPT_SCAN_WORKER_CHECK_GAUGE}: ${checked})`);
  }
} catch (error) {
  reportFailure(error, debugHub);
} finally {
  await debugHub.stop();
  await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
}

if (exitCode === 0) {
  console.log("\nSmoke test passed.");
} else {
  console.log("\nSmoke test FAILED.");
}
process.exit(exitCode);
