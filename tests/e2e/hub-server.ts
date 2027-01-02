#!/usr/bin/env bun

// The hub-served e2e server: a REAL hub (src/hub/server.ts — auth gate,
// proxy, brokered live stream, dashboard API) whose session backend spawns
// the e2e harness (tests/e2e/server.ts) as each workspace's child instead
// of `uatu serve`. Real children need real chat agents, so conversations,
// permissions, and statuses could never be staged there; the harness
// carries the fake chat service and its `/__e2e/chat` controls, and under a
// hub prefix it serves exactly what a child serves.
//
// Spawned by tests/e2e/hub-fixtures.ts (Playwright workers run under Node;
// a hub is Bun.serve, so it lives in its own Bun process). Configuration is
// env:
//
//   UATU_E2E_HUB_PORT            the hub's port (default 21000)
//   UATU_E2E_HUB_CHILD_BASE_PORT first child port; children take
//                                consecutive ports (default hub port + 1)
//   UATU_E2E_HUB_CHILD_PORT_END  first port past this hub's block; a child
//                                that would need it fails to start instead
//                                of taking the next worker's hub port
//                                (default: no bound)
//   UATU_E2E_HUB_WORKSPACES      comma-separated workspace folder names;
//                                each becomes a registered, started
//                                workspace with that id (default "alpha")
//   UATU_E2E_HUB_WORKTREES       "1" makes every workspace a committed Git
//                                repository and serves the worktree API
//   UATU_E2E_HUB_GIT_REMOTES     JSON `{ "<workspace>": "<url>" }`: that
//                                repository's `origin` (with WORKTREES)
//   UATU_E2E_HUB_FOLDERS         JSON `{ "<id>": "<path>" }`: more started
//                                workspaces, each a folder at that path under
//                                the workspaces root holding a README.md and
//                                no repository of its own (`atlas/guides`: a
//                                folder inside atlas's repository; `notes`:
//                                a plain folder). Ids as for WORKSPACES.
//   UATU_E2E_HUB_PUSH            "1" observes the children's notification
//                                feeds as the real hub does and records every
//                                push it would send, one JSON line each, in
//                                the file named by the readiness line's
//                                `pushLog`; presence holds pushes while a
//                                session page is visible, with the grace
//                                period shortened to
//                                UATU_E2E_HUB_PRESENCE_GRACE_MS (default 1500)
//   UATU_E2E_HUB_AGENT_ACCOUNTS  "1" serves Agent accounts over fake agent
//                                runtimes (tests/e2e/agent-accounts-fake.ts)
//                                and tells running children about changes as
//                                the real Hub does; the readiness line's
//                                `agentAccountsControl` drives the fakes
//   UATU_E2E_HUB_CREDENTIALS     "1" serves the credential API (token
//                                credentials only — no ssh/gpg tooling) with
//                                a resolver that reads a linked worktree's
//                                policy from its parent, exactly as the real
//                                Hub's stored resolver does, so the state
//                                API's credentialRestartRequired flag is real
//   UATU_E2E_HUB_SECOND_USER     "1" adds a second Hub user (`otherUser` in
//                                the readiness line), as the chat-policy and
//                                worker-dismissal modes also do
//
// Readiness is one stdout line, `uatu-e2e-hub <json>`, describing the hub
// origin, the user, and every workspace with its id, folder, session URL,
// and the child's direct origin (for the fake chat controls, which need no
// hub credential). After that, stdin takes one command, `reset <serial>`,
// which puts the hub back to its booted state between tests (see
// resetForTest below).
//
// Under UATU_E2E_EXIT_ON_STDIN_CLOSE=1 (hub-fixtures.ts sets it) the hub
// shuts down with its children when stdin closes — the worker gone, however
// it went. Each child always exits when the hub's pipe to it closes. So
// nothing outlives the worker to hold the ports its replacement is given
// (ports.ts).

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";

import { hashPassword, HubSessionStore } from "../../src/hub/auth";
import type { RunningSession, SessionBackend } from "../../src/hub/backend";
import { LocalProcessBackend } from "../../src/hub/backend";
import type { HubConfig } from "../../src/hub/config";
import { createSessionLink } from "../../src/session-contract/link";
import { createReadyLineScanner } from "../../src/session-contract/spawn";
import {
  EMPTY_CREDENTIAL_CONTEXT_RESOLVER,
  EMPTY_RESOLVED_CREDENTIAL_CONTEXT,
  type CredentialContextResolver,
} from "../../src/hub/credential-context";
import { PersonalWorkspaceStateStore } from "../../src/hub/personal-state";
import { PersonalChatPreferencesStore } from "../../src/hub/personal-chat-preferences";
import { WorkerDismissalsStore } from "../../src/hub/worker-dismissals";
import { ReviewCommentStore } from "../../src/hub/review-comments";
import { WorkspaceRegistry, type WorkspaceEntry } from "../../src/hub/registry";
import { startHubServer } from "../../src/hub/server";
import { SessionManager } from "../../src/hub/sessions";
import { NotificationStore } from "../../src/hub/notification-store";
import { HubNotifications } from "../../src/hub/notifications";
import { createHubUpstreamSource } from "../../src/hub/live-source";
import { CredentialMetadataStore, CredentialTokenStore, CredentialToolOverrideStore } from "../../src/hub/credential-store";
import { CredentialToolManager } from "../../src/hub/credential-tools";
import { OpenPgpCredentialManager } from "../../src/hub/openpgp-credentials";
import { TokenCredentialManager } from "../../src/hub/token-credentials";
import { WorkspaceOnboardingCoordinator } from "../../src/hub/onboarding";
import { PathReservationCoordinator } from "../../src/hub/path-reservations";
import { WorktreeOperationCoordinator } from "../../src/hub/worktree-coordinator";
import { WorktreeJournal, WorktreeProvenanceStore } from "../../src/hub/worktree-journal";
import { createOnboardingWorktreeRegistrar } from "../../src/hub/worktree-registrar";
import { WorktreeService } from "../../src/hub/worktree-service";
import { waitForPortsFree } from "./ports";
import { createFakeAgentAccounts } from "./agent-accounts-fake";
import { AgentAccountService, type AgentAccountsApi } from "../../src/hub/agent-account-service";
import { createAccountChangeNotifier } from "../../src/hub/agent-account-propagation";

export const HUB_E2E_USER = { name: "e2e", password: "e2e-hub-password" };
const POLICY_OTHER_USER = { name: "other", password: "e2e-other-password" };
export const HUB_E2E_READY_PREFIX = "uatu-e2e-hub ";
export const HUB_E2E_RESET_PREFIX = "uatu-e2e-hub-reset ";

export type HubE2EWorkspace = {
  id: string;
  // The watched folder — tests write here to trigger live reload.
  path: string;
  // `${hub origin}/s/<id>/`
  sessionUrl: string;
  // The child's own origin; `${childOrigin}/s/<id>/__e2e/chat` drives its fake chat.
  childOrigin: string;
};

export type HubE2EInfo = {
  origin: string;
  user: { name: string; password: string };
  otherUser?: { name: string; password: string };
  workspaces: HubE2EWorkspace[];
  // With UATU_E2E_HUB_PUSH: the file each recorded push is appended to, and
  // the notification journal (src/hub/notification-store.ts), whose
  // deliveries show what the hub decided — held, sent, or discarded.
  pushLog?: string;
  notificationStore?: string;
  // With UATU_E2E_HUB_AGENT_ACCOUNTS: POST `{ action, … }` here to approve a
  // device login, shorten the next login's deadline, or set Claude's login.
  agentAccountsControl?: string;
};

const HUB_PORT = Number.parseInt(process.env.UATU_E2E_HUB_PORT ?? "21000", 10);
const CHILD_BASE_PORT = Number.parseInt(process.env.UATU_E2E_HUB_CHILD_BASE_PORT ?? String(HUB_PORT + 1), 10);
const CHILD_PORT_END = Number.parseInt(process.env.UATU_E2E_HUB_CHILD_PORT_END ?? String(Number.MAX_SAFE_INTEGER), 10);
const WORKSPACE_NAMES = (process.env.UATU_E2E_HUB_WORKSPACES ?? "alpha")
  .split(",")
  .map(name => name.trim())
  .filter(name => name.length > 0);
const HARNESS_PATH = path.resolve(import.meta.dir, "server.ts");
// The harness reads tests/e2e/bunfig.toml (see there for why); keep this in
// step with the worker fixture's command in fixtures.ts.
const HARNESS_BUNFIG = path.resolve(import.meta.dir, "bunfig.toml");
const CHILD_START_TIMEOUT_MS = 30_000;
const TERM_GRACE_MS = 2_000;
const KILL_WAIT_MS = 3_000;
const WORKTREES = process.env.UATU_E2E_HUB_WORKTREES === "1";
// `{ "<workspace>": "<url>" }`: an `origin` remote for that workspace's
// repository (with WORKTREES), so the GitHub fake answers for the repository
// it names. Nothing is fetched from it.
const GIT_REMOTES = JSON.parse(process.env.UATU_E2E_HUB_GIT_REMOTES || "{}") as Record<string, string>;
const FOLDERS = JSON.parse(process.env.UATU_E2E_HUB_FOLDERS || "{}") as Record<string, string>;
const CREDENTIALS = process.env.UATU_E2E_HUB_CREDENTIALS === "1";
const PUSH = process.env.UATU_E2E_HUB_PUSH === "1";
const AGENT_ACCOUNTS = process.env.UATU_E2E_HUB_AGENT_ACCOUNTS === "1";
const CHAT_POLICY = process.env.UATU_E2E_HUB_CHAT_POLICY === "1";
const WORKER_DISMISSALS = process.env.UATU_E2E_HUB_WORKER_DISMISSALS === "1";
const SECOND_USER = CHAT_POLICY || WORKER_DISMISSALS || process.env.UATU_E2E_HUB_SECOND_USER === "1";
const EXIT_ON_STDIN_CLOSE = process.env.UATU_E2E_EXIT_ON_STDIN_CLOSE === "1";
const PRESENCE_GRACE_MS = Number.parseInt(process.env.UATU_E2E_HUB_PRESENCE_GRACE_MS ?? "1500", 10);

const tempRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "uatu-hub-e2e-")));

// One harness process per workspace. The session contract is kept where it
// matters — a RunningSession whose session link holds the loopback endpoint
// and the harness's session token (so brokered requests authenticate), plus
// `exited`/`stop` — but the workspace session is the e2e harness, told its
// port, folder, and hub-shaped base path through env.
class HarnessBackend implements SessionBackend {
  private nextPort = CHILD_BASE_PORT;
  // A workspace keeps its port across restarts, so the `childOrigin` the
  // readiness line published stays true after a test (or the per-test
  // reset) stops and starts it, and restarts do not walk the port counter
  // out of this worker's block.
  private readonly ports = new Map<string, number>();
  readonly children = new Map<string, ChildProcess>();
  readonly trustedChildren = new Set<RunningSession>();

  async start(workspace: WorkspaceEntry, basePath: string, credentials = EMPTY_RESOLVED_CREDENTIAL_CONTEXT): Promise<RunningSession> {
    let port = this.ports.get(workspace.id);
    if (port === undefined) {
      if (this.nextPort >= CHILD_PORT_END) {
        throw new Error(`no port left for '${workspace.id}': this hub's block ends at ${CHILD_PORT_END}`);
      }
      port = this.nextPort++;
      this.ports.set(workspace.id, port);
    } else {
      // A restart reuses the port; make sure the predecessor let go of it.
      await waitForPortsFree([port]);
    }
    if (CHAT_POLICY && process.env.UATU_E2E_HUB_CHAT_POLICY_TRUST !== "0") {
      const backend = new LocalProcessBackend({
        uatuArgv: [process.execPath, `--config=${HARNESS_BUNFIG}`, "run", HARNESS_PATH],
        env: {
          ...process.env, UATU_E2E_PORT: String(port), UATU_E2E_WORKSPACE: workspace.path,
          UATU_E2E_BASE_PATH: basePath, UATU_E2E_EXIT_ON_STDIN_CLOSE: "1",
          ...(WORKTREES ? { UATU_E2E_PRESERVE_WORKSPACE: "1" } : {}),
        },
      });
      const session = await backend.start(workspace, basePath, credentials);
      if (session.link.policyTrust !== "ready") { await session.stop(); throw new Error("trusted E2E child did not establish private policy trust"); }
      this.trustedChildren.add(session);
      const stop = session.stop;
      session.stop = async () => { await stop(); this.trustedChildren.delete(session); };
      void session.exited.then(() => { this.trustedChildren.delete(session); });
      return session;
    }
    const child = spawn("bun", [`--config=${HARNESS_BUNFIG}`, "run", HARNESS_PATH], {
      cwd: path.resolve(import.meta.dir, "..", ".."),
      env: {
        ...process.env,
        UATU_E2E_PORT: String(port),
        UATU_E2E_WORKSPACE: workspace.path,
        UATU_E2E_BASE_PATH: basePath,
        ...(WORKTREES ? { UATU_E2E_PRESERVE_WORKSPACE: "1" } : {}),
        UATU_E2E_EXIT_ON_STDIN_CLOSE: "1",
      },
      stdio: ["pipe", "pipe", "inherit"],
    });
    this.children.set(workspace.id, child);

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error(`harness child for '${workspace.id}' did not announce within ${CHILD_START_TIMEOUT_MS / 1000}s`)),
        CHILD_START_TIMEOUT_MS,
      );
      // The harness announces with the contract's ready line, here without
      // a token (see below). The listener keeps draining stdout for the
      // child's whole life, but scans only until the ready line: after it,
      // the scanner no longer trims its buffer.
      const scanner = createReadyLineScanner();
      let announced = false;
      child.stdout!.on("data", (chunk: Buffer) => {
        if (announced) return;
        const ready = scanner.push(chunk.toString());
        if (!ready) return;
        announced = true;
        clearTimeout(timeout);
        if (ready.endpoint.port === port) resolve();
        else reject(new Error(`harness child for '${workspace.id}' announced ${ready.text}, expected port ${port}`));
      });
      child.on("error", reject);
      child.on("exit", code => {
        clearTimeout(timeout);
        reject(new Error(`harness child for '${workspace.id}' exited (code ${code}) before announcing`));
      });
    });

    // In this mode the harness does not print its session token the way
    // cli.ts does; its e2e-only route exposes it.
    const tokenResponse = await fetch(`http://127.0.0.1:${port}${basePath}__e2e/terminal-token`);
    if (!tokenResponse.ok) {
      throw new Error(`harness child for '${workspace.id}' refused its token probe (${tokenResponse.status})`);
    }
    const { token } = (await tokenResponse.json()) as { token: string };

    const exited = new Promise<number | null>(resolve => {
      child.on("exit", code => resolve(code));
    });
    return {
      // No policy authority: this mode models a session that never
      // established policy trust.
      link: createSessionLink({
        workspaceId: workspace.id,
        instanceId: crypto.randomUUID(),
        basePath,
        endpoint: { hostname: "127.0.0.1", port },
        token,
      }),
      exited,
      stop: async () => {
        this.children.delete(workspace.id);
        await terminate(child);
      },
    };
  }
}

// Resolves once the child has exited, not merely once it was signalled: a
// workspace's replacement reuses its predecessor's port, so returning while
// a SIGKILLed child is still dying would hand the restart EADDRINUSE. The
// wait after SIGKILL is bounded (a kernel-stuck process must not wedge the
// reset); `start` then also waits for the port itself to be free.
async function terminate(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
  child.kill("SIGTERM");
  if (await settlesWithin(exited, TERM_GRACE_MS)) return;
  child.kill("SIGKILL");
  await settlesWithin(exited, KILL_WAIT_MS);
}

async function settlesWithin(promise: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<false>(resolve => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise.then(() => true as const), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

const config: HubConfig = {
  port: HUB_PORT,
  host: "127.0.0.1",
  tls: null,
  users: [
    { name: HUB_E2E_USER.name, passwordHash: await hashPassword(HUB_E2E_USER.password) },
    ...(SECOND_USER ? [{ name: POLICY_OTHER_USER.name, passwordHash: await hashPassword(POLICY_OTHER_USER.password) }] : []),
  ],
  stateDir: path.join(tempRoot, "state"),
};
const registry = new WorkspaceRegistry(path.join(tempRoot, "registry.json"));
await registry.load();
const personalState = new PersonalWorkspaceStateStore(path.join(tempRoot, "personal-state.json"));
await personalState.load();
const personalChatPreferences = new PersonalChatPreferencesStore(path.join(tempRoot, "personal-chat-preferences.json"));
await personalChatPreferences.load();
const workerDismissalsPath = path.join(tempRoot, "worker-dismissals.json");
let workerDismissals = WORKER_DISMISSALS ? new WorkerDismissalsStore(workerDismissalsPath) : undefined;
await workerDismissals?.load();
const reviewComments = new ReviewCommentStore(path.join(tempRoot, "review-comments.json"));
await reviewComments.load();
const sessionStore = new HubSessionStore(path.join(tempRoot, "sessions.json"));
await sessionStore.load();
const backend = new HarnessBackend();
let worktreesService: WorktreeService | undefined;
const credentials = new CredentialMetadataStore(path.join(tempRoot, "credentials.json"));
await credentials.load();
// The harness child never receives a credential projection (it has no Git
// to configure), so the resolver's only observable work is the REVISION:
// the session manager records it at start and flags credentialRestartRequired
// once it drifts. Like main.ts's stored resolver, a linked worktree's revision
// is its parent's assignments, read live through the registry link.
const policyAssignments = (workspaceId: string) =>
  JSON.stringify(credentials.snapshot().assignments.filter(item => item.workspaceId === registry.policyWorkspaceId(workspaceId)));
const credentialContexts: CredentialContextResolver = CREDENTIALS
  ? {
    revision: workspaceId => policyAssignments(workspaceId),
    resolve: async entry => ({ ...structuredClone(EMPTY_RESOLVED_CREDENTIAL_CONTEXT), revision: policyAssignments(entry.id) }),
    runExclusive: operation => operation(),
  }
  : EMPTY_CREDENTIAL_CONTEXT_RESOLVER;
const sessions = new SessionManager(registry, { local: backend }, credentialContexts,
  workspaceId => worktreesService?.assertStartable(workspaceId) ?? Promise.resolve());
let credentialTools: CredentialToolManager | undefined;
let credentialApi: NonNullable<Parameters<typeof startHubServer>[0]["credentialApi"]> | undefined;
if (CREDENTIALS) {
  const tokenStore = new CredentialTokenStore(path.join(tempRoot, "credential-tokens.json"));
  // An empty service PATH: the tool manager discovers nothing, so no ambient
  // git/ssh/gpg (or a Hub-managed workspace's projected wrappers) takes part.
  credentialTools = new CredentialToolManager(new CredentialToolOverrideStore(path.join(tempRoot, "credential-tools.json")), "");
  await Promise.all([tokenStore.load(), credentialTools.load()]);
  credentialApi = {
    metadata: credentials,
    tools: credentialTools,
    ssh: null,
    openpgp: new OpenPgpCredentialManager({
      gnupgHome: path.join(tempRoot, "gnupg"), metadataStore: credentials, gpgPath: null, gpgconfPath: null,
    }),
    tokens: new TokenCredentialManager(credentials, tokenStore),
    workspaceExists: workspaceId => registry.byId(workspaceId) !== undefined,
    policyWorkspaceId: workspaceId => registry.policyWorkspaceId(workspaceId),
  };
}
// One PathReservationCoordinator shared by onboarding and the worktree
// coordinator, exactly like src/hub/main.ts composes them — a rename, a
// clone and a worktree creation must not be able to race for one hierarchy.
// Handing each its own (the bug this harness used to hide, uatu-2 Bug 3)
// lets a worktree create's own path fence and its own registration step
// both "win" a path that was never actually contested, which the real Hub
// can never do.
const reservations = new PathReservationCoordinator();
const onboarding = new WorkspaceOnboardingCoordinator({
  journalPath: path.join(tempRoot, "onboarding.json"), registry, credentials, sessions,
  reservations,
});
if (WORKTREES) {
  worktreesService = new WorktreeService({
    registry, sessions,
    journal: new WorktreeJournal(path.join(tempRoot, "worktree-operation.json")),
    provenance: new WorktreeProvenanceStore(path.join(tempRoot, "worktree-provenance.json")),
    registrar: createOnboardingWorktreeRegistrar({ onboarding, registry }),
    coordinator: new WorktreeOperationCoordinator(reservations),
    // Worktree suites fetch from local fixture repositories without credentials.
    // A missing policy disables Fetch entirely, even for those local remotes.
    fetchPolicy: { async select() { return { kind: "none" }; } },
    fetchEnv: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
    unregister: async id => {
      await personalState.forgetWorkspace(id, () => registry.remove(id), async () => {
        await credentials.removeWorkspaceAssignments(id);
      });
    },
  });
}

async function git(folder: string, args: string[]) {
  const child = Bun.spawn(["git", "-c", "commit.gpgsign=false", ...args], {
    cwd: folder, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    stdout: "pipe", stderr: "pipe",
  });
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`fixture Git failed: ${stderr}`);
}

// Workspace ids are the registry's slugs of the folder basenames, so the
// requested names are the ids — as long as they are slug-shaped.
const workspaces: HubE2EWorkspace[] = [];
for (const name of WORKSPACE_NAMES) {
  const folder = path.join(tempRoot, "workspaces", name);
  await fs.mkdir(folder, { recursive: true });
  if (WORKTREES) {
    await git(folder, ["init", "--initial-branch=main"]);
    await fs.writeFile(path.join(folder, "README.md"), `# ${name} main checkout\n`);
    await fs.writeFile(path.join(folder, "NOTES.md"), `${name} source notes\n`);
    await git(folder, ["add", "."]);
    await git(folder, ["-c", "user.name=Uatu Test", "-c", "user.email=uatu@example.test", "commit", "-m", "initial"]);
    const remote = GIT_REMOTES[name];
    if (remote) await git(folder, ["remote", "add", "origin", remote]);
  }
  const entry = await registry.register(folder);
  if (entry.id !== name) {
    throw new Error(`workspace '${name}' registered as '${entry.id}'; use slug-shaped names`);
  }
  workspaces.push({ id: entry.id, path: folder, sessionUrl: "", childOrigin: "" });
}
for (const [name, relative] of Object.entries(FOLDERS)) {
  const folder = path.join(tempRoot, "workspaces", relative);
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, "README.md"), `# ${name}\n`);
  const entry = await registry.register(folder);
  if (entry.id !== name) throw new Error(`folder '${relative}' registered as '${entry.id}'; name it by its basename`);
  workspaces.push({ id: entry.id, path: folder, sessionUrl: "", childOrigin: "" });
}
for (const workspace of workspaces) {
  const running = await sessions.start(workspace.id);
  workspace.childOrigin = running.link.origin;
}

const notificationStorePath = path.join(tempRoot, "notifications.json");
const notificationStore = new NotificationStore(notificationStorePath);
await notificationStore.load();
const pushLog = path.join(tempRoot, "push-sends.jsonl");
const notifications = new HubNotifications({ store: notificationStore,
  sender: async (subscription, payload) => {
    if (PUSH) await fs.appendFile(pushLog, `${JSON.stringify({ endpoint: subscription.endpoint, payload: JSON.parse(payload) })}\n`);
    return { kind: "accepted" };
  },
  source: PUSH ? createHubUpstreamSource({ sessions, registry })
    : { isRunning: () => false, workspaceIds: () => registry.list().map(entry => entry.id), open: async () => { throw new Error("browser suite does not open push upstreams"); } },
  authorized: (principal, id) => sessionStore.resolve(principal.sessionId)?.user === principal.user && (id === undefined || Boolean(registry.byId(id))),
  workspaceName: id => registry.byId(id)?.displayName ?? id,
});
// Agent accounts over fake runtimes. The service is rebuilt on every test
// reset (its attempts and runtimes are one test's state); the server holds
// a delegate, so the routes always reach the current one.
const fakeAccounts = AGENT_ACCOUNTS ? createFakeAgentAccounts() : null;
const newAccountService = () => new AgentAccountService({
  runtimes: fakeAccounts!.runtimes,
  onChanged: createAccountChangeNotifier({ sessions }),
});
let accountService = fakeAccounts ? newAccountService() : null;
const agentAccounts: AgentAccountsApi | undefined = fakeAccounts ? {
  read: () => accountService!.read(),
  connectKey: (...args) => accountService!.connectKey(...args),
  startLogin: (...args) => accountService!.startLogin(...args),
  submitCode: (...args) => accountService!.submitCode(...args),
  submitRedirect: (...args) => accountService!.submitRedirect(...args),
  cancel: (...args) => accountService!.cancel(...args),
  logout: (...args) => accountService!.logout(...args),
  activate: (...args) => accountService!.activate(...args),
} : undefined;
const accountsControl = fakeAccounts ? Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const body = await request.json().catch(() => ({})) as { action?: string; target?: string; ms?: number; source?: string };
    switch (body.action) {
      case "approve": return Response.json({ approved: fakeAccounts.control.approve(String(body.target)) });
      case "expireNextAfter": fakeAccounts.control.expireNextAfter(Number(body.ms)); return Response.json({ ok: true });
      case "claudeSource": fakeAccounts.control.setClaudeSource(String(body.source) as never); return Response.json({ ok: true });
      case "twoGroqKeys": fakeAccounts.control.twoGroqKeys(); return Response.json({ ok: true });
      default: return Response.json({ error: "unknown action" }, { status: 400 });
    }
  },
}) : null;

const startServer = () => startHubServer({ config, registry, sessions, sessionStore, personalState, personalChatPreferences, notifications, reviewComments,
  ...(workerDismissals ? { workerDismissals } : {}),
  ...(agentAccounts ? { agentAccounts } : {}),
  ...(PUSH ? { presenceGraceMs: PRESENCE_GRACE_MS } : {}),
  ...(WORKTREES ? { onboarding, worktrees: worktreesService,
    worktreeReconcilerOptions: { minIntervalMs: 100, periodMs: 500 } } : {}),
  ...(credentialApi ? { credentialApi } : {}),
});
let server = startServer();
await server.ready;
const origin = `http://127.0.0.1:${server.port}`;
for (const workspace of workspaces) {
  workspace.sessionUrl = `${origin}/s/${encodeURIComponent(workspace.id)}/`;
}

if (PUSH) notifications.start();
const info: HubE2EInfo = {
  origin,
  user: HUB_E2E_USER,
  ...(SECOND_USER ? { otherUser: POLICY_OTHER_USER } : {}),
  workspaces,
  ...(PUSH ? { pushLog, notificationStore: notificationStorePath } : {}),
  ...(accountsControl ? { agentAccountsControl: `http://127.0.0.1:${accountsControl.port}/` } : {}),
};
console.log(`${HUB_E2E_READY_PREFIX}${JSON.stringify(info)}`);

// The per-test reset: hub-fixtures.ts writes `reset <serial>` to stdin and
// waits for `uatu-e2e-hub-reset <serial> ok`. The hub is worker-scoped, so
// without it a test inherits whatever the previous one left: a stopped
// session, a child's staged chat, live PTYs or armed terminal delays, the
// broker's finished/viewed marks, and the personal state. Every workspace
// the hub started with is restarted (a stop the hub observes is what
// forgets the marks, and a fresh child has no conversations and no shells),
// and the personal state of every registered workspace is dropped.
// Workspaces a test registered (linked worktrees) stay registered, for the
// suites that make them once per worker, but are stopped: a worktree left
// running would answer for its repository in the next test.
// The first test of a worker gets the hub exactly as it booted.
let pristine = true;
async function resetForTest(): Promise<void> {
  if (pristine) {
    pristine = false;
    return;
  }
  if (fakeAccounts) {
    const previous = accountService;
    fakeAccounts.control.reset();
    accountService = newAccountService();
    await previous?.dispose();
  }
  const chatPreference = personalChatPreferences.get(HUB_E2E_USER.name);
  await personalChatPreferences.update(HUB_E2E_USER.name, { version: 1, expectedRevision: chatPreference.revision, autoBackgroundOnSteer: true });
  if (CHAT_POLICY) {
    const otherPreference = personalChatPreferences.get(POLICY_OTHER_USER.name);
    await personalChatPreferences.update(POLICY_OTHER_USER.name, { version: 1, expectedRevision: otherPreference.revision, autoBackgroundOnSteer: true });
  }
  await Promise.all(workspaces.map(async workspace => {
    await sessions.stop(workspace.id);
    await sessions.start(workspace.id);
  }));
  const seeded = new Set(workspaces.map(workspace => workspace.id));
  await Promise.all(registry.list().filter(entry => !seeded.has(entry.id)).map(entry => sessions.stop(entry.id)));
  for (const entry of registry.list()) await personalState.removeWorkspace(entry.id);
  for (const entry of registry.list()) await workerDismissals?.forgetWorkspace(entry.id);
  for (const entry of registry.list()) await reviewComments.forgetWorkspace(entry.id);
}

async function restartWorkerDismissals(): Promise<void> {
  if (!WORKER_DISMISSALS) throw new Error("worker dismissal fixture is not enabled");
  server.worktreeReconciler?.dispose();
  server.live.endAll();
  server.liveBroker.dispose();
  await server.stop(true);
  workerDismissals = new WorkerDismissalsStore(workerDismissalsPath);
  await workerDismissals.load();
  server = startServer();
  await server.ready;
}

let controlBuffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  controlBuffer += chunk;
  let newline = controlBuffer.indexOf("\n");
  while (newline >= 0) {
    const [command, serial] = controlBuffer.slice(0, newline).trim().split(" ");
    controlBuffer = controlBuffer.slice(newline + 1);
    newline = controlBuffer.indexOf("\n");
    if (command !== "reset" && command !== "restart-worker-dismissals") continue;
    void (command === "reset" ? resetForTest() : restartWorkerDismissals()).then(
      () => console.log(`${HUB_E2E_RESET_PREFIX}${serial} ok`),
      error => console.log(`${HUB_E2E_RESET_PREFIX}${serial} error ${JSON.stringify(String(error))}`),
    );
  }
});

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  await notifications.dispose();
  await accountService?.dispose();
  accountsControl?.stop(true);
  fakeAccounts?.listener.stop();
  server.worktreeReconciler?.dispose();
  server.live.endAll();
  server.liveBroker.dispose();
  await sessions.stopAll().catch(() => undefined);
  await credentialTools?.shutdown().catch(() => undefined);
  // Children stopped outside the manager (a test's /stop) are gone already;
  // anything still tracked is reaped here.
  await Promise.all([...backend.children.values()].map(child => terminate(child)));
  await Promise.all([...backend.trustedChildren].map(child => child.stop()));
  server.stop(true);
  await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  process.exit(0);
};
process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});
// Set by hub-fixtures.ts, which holds our stdin for the worker's lifetime:
// EOF means the worker is gone. Opt-in, because a spawner that leaves stdin
// unset (tests/worktree-native-smoke.ts) hands us an EOF at once. Bun
// reports one EOF as both `end` and `close`; shutdown runs once.
if (EXIT_ON_STDIN_CLOSE) {
  process.stdin.on("end", () => void shutdown());
  process.stdin.on("close", () => void shutdown());
}
