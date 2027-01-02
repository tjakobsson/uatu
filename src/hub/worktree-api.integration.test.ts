import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { testRunningSession } from "../../tests/contracts/session-link";
import { hashPassword, hubCookieName, HubSessionStore } from "./auth";
import type { RunningSession, SessionBackend } from "./backend";
import type { HubConfig } from "./config";
import { EMPTY_CREDENTIAL_CONTEXT_RESOLVER } from "./credential-context";
import { CredentialMetadataStore } from "./credential-store";
import { WorkspaceOnboardingCoordinator, type OnboardingGit } from "./onboarding";
import { PathReservationCoordinator } from "./path-reservations";
import { PersonalWorkspaceStateStore } from "./personal-state";
import { WorkspaceRegistry } from "./registry";
import { startHubServer } from "./server";
import { SessionManager } from "./sessions";
import { WorktreeJournal, WorktreeProvenanceStore } from "./worktree-journal";
import { WorktreeOperationCoordinator } from "./worktree-coordinator";
import { createOnboardingWorktreeRegistrar } from "./worktree-registrar";
import { WorktreeService } from "./worktree-service";
import { createParentFetchPolicy } from "./worktree-fetch";
import { WORKTREE_API_PATH } from "./worktree-api";
import {
  parseWorktreeDeletionPreflight,
  parseWorktreeInventory,
  parseWorktreeOperationResult,
  parseWorktreeRefsResponse,
} from "../shared/worktree-contract";
import { parseLiveEnvelope, type LiveEnvelope } from "../shared/live-protocol";

// Task 6.2 against the REAL Hub: Bun.serve, the registry, onboarding, the
// worktree service and the published JSON family, over real temporary Git
// repositories. No workspace child is spawned — the backend is a stub, so
// "running" is a Hub-side fact. The Git environment is explicit, never
// inherited from a Hub-managed development workspace.

const temporaryDirectories: string[] = [];
let root = "";
let home = "";
let origin = "";
let cookie = "";
let server: ReturnType<typeof startHubServer>;
let registry: WorkspaceRegistry;
let onboarding: WorkspaceOnboardingCoordinator;
let worktreeService: WorktreeService;
let sessionManager: SessionManager;
let atlasId = "";
// Every session the stub backend was asked to stop, by workspace id.
const stoppedSessions: string[] = [];

function cleanEnvironment(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Uatu Test",
    GIT_AUTHOR_EMAIL: "uatu@example.test",
    GIT_COMMITTER_NAME: "Uatu Test",
    GIT_COMMITTER_EMAIL: "uatu@example.test",
  };
}

async function git(cwd: string, args: string[]): Promise<string> {
  const child = Bun.spawn(["git", "-c", "commit.gpgsign=false", ...args], {
    cwd, env: cleanEnvironment(), stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  return stdout;
}

async function repository(name: string): Promise<string> {
  const folder = path.join(root, name);
  await mkdir(folder);
  await git(folder, ["init", "--initial-branch=main"]);
  await writeFile(path.join(folder, "README.md"), `# ${name}\n`);
  await git(folder, ["add", "."]);
  await git(folder, ["commit", "-m", "initial"]);
  await git(folder, ["branch", "release"]);
  return folder;
}

const onboardingGit: OnboardingGit = {
  async probe(folder) {
    const isRepository = await Bun.file(path.join(folder, ".git", "HEAD")).exists();
    return isRepository ? { kind: "repository", toplevel: folder } : { kind: "not-a-repository" };
  },
  async init() {
    throw new Error("these tests never initialize a repository");
  },
};

const backend: SessionBackend = {
  async start(workspace, basePath): Promise<RunningSession> {
    return testRunningSession({
      workspaceId: workspace.id,
      basePath,
      port: 1,
      token: null,
      async stop() { stoppedSessions.push(workspace.id); },
    });
  },
};

beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "uatu-worktree-api-")));
  temporaryDirectories.push(root);
  home = path.join(root, "home");
  await mkdir(home);
  const state = path.join(root, "state");
  await mkdir(state);
  const atlas = await repository("atlas");

  const config: HubConfig = {
    port: 0,
    host: "127.0.0.1",
    tls: null,
    users: [{ name: "reviewer", passwordHash: await hashPassword("open sesame") }],
    stateDir: state,
  };
  registry = new WorkspaceRegistry(path.join(state, "registry.json"));
  const personalState = new PersonalWorkspaceStateStore(path.join(state, "personal-state.json"));
  const credentials = new CredentialMetadataStore(path.join(state, "credentials.json"));
  const sessionStore = new HubSessionStore(path.join(state, "sessions.json"));
  await Promise.all([registry.load(), personalState.load(), credentials.load(), sessionStore.load()]);
  let service!: WorktreeService;
  const sessions = new SessionManager(
    registry,
    { local: backend },
    EMPTY_CREDENTIAL_CONTEXT_RESOLVER,
    workspaceId => service.assertStartable(workspaceId),
  );
  // One PathReservationCoordinator shared by onboarding and the worktree
  // coordinator, exactly like main.ts composes them. Separate coordinators
  // hid Bug 3 (a first-attempt worktree registration always failing in
  // production): the create's own path fence and the registration step it
  // triggers never actually contended for the same reservation coordinator.
  const reservations = new PathReservationCoordinator();
  onboarding = new WorkspaceOnboardingCoordinator({
    journalPath: path.join(state, "pending-onboarding.json"),
    registry,
    credentials,
    sessions,
    reservations,
    git: onboardingGit,
  });
  atlasId = (await onboarding.configureExisting({ path: atlas, displayName: "Atlas", authentication: [], signing: null, init: false, start: false })).entry.id;
  service = new WorktreeService({
    registry,
    sessions,
    journal: new WorktreeJournal(path.join(state, "pending-worktree-operation.json")),
    provenance: new WorktreeProvenanceStore(path.join(state, "worktree-provenance.json")),
    registrar: createOnboardingWorktreeRegistrar({ onboarding, registry }),
    coordinator: new WorktreeOperationCoordinator(reservations),
    git: { env: cleanEnvironment() },
    unregister: async workspaceId => {
      await personalState.forgetWorkspace(workspaceId, () => registry.remove(workspaceId), async () => {
        await credentials.removeWorkspaceAssignments(workspaceId);
      });
    },
  });
  worktreeService = service;
  sessionManager = sessions;
  server = startHubServer({
    config, registry, sessions, sessionStore, personalState, onboarding,
    worktrees: service,
    credentialApi: {
      metadata: credentials,
      tools: { list: () => [], async set() { throw new Error("unused"); } } as never,
      ssh: null,
      openpgp: null as never,
      tokens: null as never,
      workspaceExists: workspaceId => registry.byId(workspaceId) !== undefined,
      policyWorkspaceId: workspaceId => registry.policyWorkspaceId(workspaceId),
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
  cookie = `${hubCookieName(new URL(origin))}=${(await sessionStore.issue("reviewer", "test")).id}`;
});

afterAll(async () => {
  server?.worktreeReconciler?.dispose();
  server?.live.endAll();
  server?.stop(true);
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

function withSession(init: RequestInit = {}): RequestInit {
  return { ...init, headers: { ...(init.headers as Record<string, string>), cookie } };
}

async function post(action: string, body: unknown, init: RequestInit = withSession()): Promise<Response> {
  return fetch(`${origin}${WORKTREE_API_PATH}/${action}`, {
    method: "POST",
    ...init,
    headers: { ...(init.headers as Record<string, string>), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function result(response: Response) {
  expect(response.status).toBe(200);
  return parseWorktreeOperationResult(await response.json());
}

async function refsResult(response: Response) {
  expect(response.status).toBe(200);
  return parseWorktreeRefsResponse(await response.json());
}

async function preflight(response: Response) {
  expect(response.status).toBe(200);
  return parseWorktreeDeletionPreflight(await response.json());
}

// A live stream as a page holds it, trimmed to what these tests need:
// whether a committed operation publishes an invalidation on the
// `worktrees` topic. See worktree-lifecycle.integration.test.ts (5.2) for
// the fuller version this mirrors.
async function openLive(ws: string) {
  const controller = new AbortController();
  const params = new URLSearchParams({ ws, subs: JSON.stringify([{ topic: "worktrees" }]) });
  const response = await fetch(`${origin}/api/hub/live?${params}`, withSession({ signal: controller.signal }));
  expect(response.status).toBe(200);
  const envelopes: LiveEnvelope[] = [];
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  void (async () => {
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        let boundary: number;
        while ((boundary = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          if (!frame.startsWith("event: live")) continue;
          const envelope = parseLiveEnvelope(frame.split("\n").find(line => line.startsWith("data: "))!.slice(6));
          if (envelope) envelopes.push(envelope);
        }
      }
    } catch {
      // Aborted.
    }
  })();
  const worktrees = () => envelopes.filter(envelope => envelope.topic === "worktrees" && envelope.event.kind === "data");
  return {
    worktrees,
    async waitFor(predicate: () => boolean, what: string, timeoutMs = 4_000) {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await Bun.sleep(10);
      }
    },
    close: () => controller.abort(),
  };
}

async function inventory(init: RequestInit = withSession()) {
  const response = await fetch(`${origin}${WORKTREE_API_PATH}?source=${atlasId}`, init);
  expect(response.status).toBe(200);
  return parseWorktreeInventory((await response.json() as { inventory: unknown }).inventory);
}

describe("worktree API authorization", () => {
  test("an anonymous JSON request never reaches the service", async () => {
    const response = await fetch(`${origin}${WORKTREE_API_PATH}?source=${atlasId}`);
    expect(response.status).toBe(401);
  });

  test("a Hub session reaches its workspaces, with the same-origin rule on mutations", async () => {
    const listed = await fetch(`${origin}${WORKTREE_API_PATH}?source=${atlasId}`, withSession());
    expect(listed.status).toBe(200);
    expect((await inventory()).sourceWorkspaceId).toBe(atlasId);
    const crossSite = await post("create", { sourceWorkspaceId: atlasId, mode: "existing-local", base: { kind: "local", ref: "release" } }, {
      headers: { cookie, origin: "https://evil.example" },
    });
    expect(crossSite.status).toBe(403);
    expect(await crossSite.json()).toEqual({ error: "cross-origin request rejected" });
    expect(existsSync(path.join(root, "atlas.worktrees"))).toBe(false);
  });

  test("an unknown operation or method is refused rather than guessed", async () => {
    expect((await post("rename", { sourceWorkspaceId: atlasId })).status).toBe(404);
    expect((await post("configure", { sourceWorkspaceId: atlasId })).status).toBe(404);
    expect((await fetch(`${origin}${WORKTREE_API_PATH}`, withSession({ method: "POST" }))).status).toBe(405);
    expect((await fetch(`${origin}${WORKTREE_API_PATH}/create`, withSession())).status).toBe(405);
    expect((await fetch(`${origin}${WORKTREE_API_PATH}/fetch`, withSession())).status).toBe(405);
    expect((await fetch(`${origin}${WORKTREE_API_PATH}/preflight-delete`, withSession())).status).toBe(405);
    expect((await fetch(`${origin}${WORKTREE_API_PATH}/register`, withSession())).status).toBe(405);
    expect((await fetch(`${origin}${WORKTREE_API_PATH}/forget`, withSession())).status).toBe(405);
  });

  test("an invalid JSON body is refused as a transport problem, not a refusal", async () => {
    for (const action of ["fetch", "preflight-delete", "register", "forget"]) {
      const response = await fetch(`${origin}${WORKTREE_API_PATH}/${action}`, withSession({ method: "POST", headers: { "content-type": "application/json" }, body: "not json" }));
      expect(response.status).toBe(400);
    }
  });

  test("unauthenticated and cross-origin-cookie requests reach none of the new operations", async () => {
    for (const action of ["fetch", "preflight-delete", "register", "forget"]) {
      const anonymous = await fetch(`${origin}${WORKTREE_API_PATH}/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sourceWorkspaceId: atlasId, reference: atlasId }),
      });
      expect(anonymous.status).toBe(401);
      const crossOrigin = await post(action, { sourceWorkspaceId: atlasId, reference: atlasId }, {
        headers: { cookie, origin: "https://evil.example" },
      });
      expect(crossOrigin.status).toBe(403);
    }
  });
});

describe("worktree operations over JSON", () => {
  test("list reports the repository's own checkouts", async () => {
    const listed = await inventory();
    expect(listed.status).toBe("ready");
    expect(listed.checkouts.filter(checkout => checkout.main)).toHaveLength(1);
    expect(listed.refs.local).toContain("release");
  });

  test("create resolves an unqualified base against the authoritative listing", async () => {
    const created = await result(await post("create", {
      sourceWorkspaceId: atlasId, mode: "new-branch", branch: "feature/login", baseRef: "main",
    }));
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    // The Hub chose the destination; no path was ever sent or returned as
    // an instruction.
    expect(created.checkout!.path).toBe(path.join(root, "atlas.worktrees", "feature-login"));
    expect(created.checkout!.branch).toBe("feature/login");
    expect(created.checkout!.ownership).toBe("uatu");
    expect(created.started).toBe(false);
    expect(await git(path.join(root, "atlas.worktrees", "feature-login"), ["rev-parse", "--abbrev-ref", "HEAD"]))
      .toBe("feature/login\n");
  });

  test("a base that is not in the listing is refused without substituting one", async () => {
    const refused = await result(await post("create", {
      sourceWorkspaceId: atlasId, mode: "new-branch", branch: "feature/other", baseRef: "no-such-branch",
    }));
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.error.code).toBe("ref-unavailable");
    expect(refused.error.retry).toBe("retry-fetch");
    expect(existsSync(path.join(root, "atlas.worktrees", "feature-other"))).toBe(false);
  });

  test("the UI's safety rules hold identically for an agent request", async () => {
    // The branch is already checked out: refused, never forced, and the
    // existing checkout is named.
    const refused = await result(await post("create", {
      sourceWorkspaceId: atlasId, mode: "existing-local", base: { kind: "local", ref: "feature/login" },
    }));
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(["branch-in-use", "branch-exists", "destination-occupied"]).toContain(refused.error.code);
    // Ported from the retired `/worktrees` flow (section 9): the refusal
    // NAMES the occupying checkout, which is what lets the dialog offer its
    // Open/Start instead of a force option.
    expect(refused.error.conflictCheckoutId).toBeTruthy();
    const occupied = (await inventory()).checkouts.find(checkout =>
      checkout.checkoutId === refused.error.conflictCheckoutId
      || checkout.workspaceId === refused.error.conflictCheckoutId
      || checkout.path === refused.error.conflictCheckoutId);
    expect(occupied?.branch).toBe("feature/login");
  });

  // Ported from the retired `/worktrees` flow (section 9): the journal's
  // one-operation guard must surface over the wire as an ordinary refusal
  // that mutated nothing, not as a transport failure.
  test("a second creation while one is pending is refused before Git, not queued behind it", async () => {
    const atlas = registry.byId(atlasId)!.path;
    const journal = new WorktreeJournal(path.join(root, "state", "pending-worktree-operation.json"));
    await journal.begin({
      operationId: "operation-pending",
      kind: "create",
      phase: "creating",
      user: "reviewer",
      repositoryId: "repository-atlas",
      sourceWorkspaceId: atlasId,
      sourcePath: atlas,
      destination: `${atlas}.worktrees/feature-pending`,
      mode: "new-branch",
      branch: "feature/pending",
      base: { kind: "local", ref: "main" },
    });
    try {
      const refused = await result(await post("create", {
        sourceWorkspaceId: atlasId, mode: "new-branch", branch: "feature/second", baseRef: "main",
      }));
      expect(refused.ok).toBe(false);
      if (refused.ok) return;
      expect(refused.error.message).toContain("still in progress");
      expect(await git(atlas, ["branch", "--list", "feature/second"])).toBe("");
      expect(existsSync(`${atlas}.worktrees/feature-second`)).toBe(false);
    } finally {
      await journal.clear("operation-pending");
    }
  });

  test("an option-shaped branch cannot reach Git through the API either", async () => {
    const refused = await result(await post("create", {
      sourceWorkspaceId: atlasId, mode: "new-branch", branch: "--force", baseRef: "main",
    }));
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.error.code).toBe("invalid-input");
  });

  // W2: a 65-character branch would otherwise let Git create the worktree
  // and branch, then fail registration forever (the registry's display-name
  // ceiling is 64). It must never reach Git at all.
  test("a branch name over 64 characters is refused before Git runs anything", async () => {
    const longBranch = `feature/${"x".repeat(60)}`;
    expect(longBranch.length).toBe(68);
    const refused = await result(await post("create", {
      sourceWorkspaceId: atlasId, mode: "new-branch", branch: longBranch, baseRef: "main",
    }));
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.error.code).toBe("invalid-input");
    expect(refused.error.message).toBe("Branch names are limited to 64 characters in UatuCode.");
    expect(await git(path.join(root, "atlas"), ["branch", "--list", longBranch])).toBe("");
    expect(existsSync(path.join(root, "atlas.worktrees", `feature-${"x".repeat(60)}`))).toBe(false);
    expect((await inventory()).checkouts.some(checkout => checkout.branch === longBranch)).toBe(false);
  });

  test("open reports an existing checkout by branch, and starts only when asked", async () => {
    const reported = await result(await post("open", { sourceWorkspaceId: atlasId, reference: "feature/login" }));
    expect(reported.ok).toBe(true);
    if (!reported.ok) return;
    expect(reported.started).toBe(false);
    expect(reported.checkout!.branch).toBe("feature/login");

    const started = await result(await post("open", { sourceWorkspaceId: atlasId, reference: "feature/login", start: true }));
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(started.started).toBe(true);
  });

  test("a name that matches nothing, or is ambiguous, is refused", async () => {
    const missing = await result(await post("open", { sourceWorkspaceId: atlasId, reference: "not-a-branch" }));
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error.code).toBe("not-found");
  });

  test("delete requires the explicit confirmation and keeps the branch", async () => {
    const unconfirmed = await result(await post("delete", { sourceWorkspaceId: atlasId, reference: "feature/login" }));
    expect(unconfirmed.ok).toBe(false);
    if (unconfirmed.ok) return;
    expect(unconfirmed.error.message).toContain("Nothing was removed");
    expect(existsSync(path.join(root, "atlas.worktrees", "feature-login"))).toBe(true);

    // It is running (opened above), so stopping it must be authorized too.
    const withoutStop = await result(await post("delete", {
      sourceWorkspaceId: atlasId, reference: "feature/login", confirm: true,
    }));
    expect(withoutStop.ok).toBe(false);
    expect(existsSync(path.join(root, "atlas.worktrees", "feature-login"))).toBe(true);

    const deleted = await result(await post("delete", {
      sourceWorkspaceId: atlasId, reference: "feature/login", confirm: true, stop: true,
    }));
    expect(deleted.ok).toBe(true);
    expect(existsSync(path.join(root, "atlas.worktrees", "feature-login"))).toBe(false);
    // The branch always remains.
    expect(await git(path.join(root, "atlas"), ["branch", "--list", "feature/login"])).toContain("feature/login");
  });

  test("the main checkout can never be deleted through the API", async () => {
    const refused = await result(await post("delete", { sourceWorkspaceId: atlasId, reference: atlasId, confirm: true, stop: true }));
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(["ownership-required", "not-found", "invalid-input"]).toContain(refused.error.code);
    expect(existsSync(path.join(root, "atlas"))).toBe(true);
  });

  test("a creation is in the authoritative listing immediately, and the retired HTML flow is gone", async () => {
    const created = await result(await post("create", {
      sourceWorkspaceId: atlasId, mode: "existing-local", base: { kind: "local", ref: "release" },
    }));
    expect(created.ok).toBe(true);
    // One family backs every surface: the dialog's own next read shows it,
    // with no second registration path.
    expect((await inventory()).checkouts.some(checkout => checkout.branch === "release")).toBe(true);
    // The server-rendered fragment flow the dialog replaced is unmounted.
    for (const retired of ["/worktrees", "/worktrees/create", "/worktrees/operation"]) {
      expect((await fetch(`${origin}${retired}`, { headers: { cookie, origin } })).status).toBe(404);
    }
  });
});

describe("fetch, preflight-delete, register and forget over JSON (8.1)", () => {
  test("fetch reports refs even when it is refused, and validates its own body", async () => {
    // This fixture configures no fetch policy, so a fetch is refused before
    // touching Git — and still reports the cached listing rather than
    // looking like an empty repository.
    const outcome = await refsResult(await post("fetch", { sourceWorkspaceId: atlasId }));
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("fetch-authentication");
    expect(outcome.refs?.local).toContain("release");

    const invalid = await refsResult(await post("fetch", { sourceWorkspaceId: atlasId, bogus: true }));
    expect(invalid.ok).toBe(false);
    if (invalid.ok) return;
    expect(invalid.error.code).toBe("invalid-input");
    expect(invalid.refs).toBeUndefined();
  });

  test("preflight-delete is read-only: it reports the checkout and requiresStop without removing anything", async () => {
    const created = await result(await post("create", {
      sourceWorkspaceId: atlasId, mode: "new-branch", branch: "feature/preflight", base: { kind: "local", ref: "main" },
    }));
    expect(created.ok).toBe(true);
    const checked = await preflight(await post("preflight-delete", { sourceWorkspaceId: atlasId, reference: "feature/preflight" }));
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.requiresStop).toBe(false);
    expect(checked.checkout.branch).toBe("feature/preflight");
    // Read-only: nothing was removed or unregistered.
    expect(existsSync(path.join(root, "atlas.worktrees", "feature-preflight"))).toBe(true);
    expect(registry.byId(checked.checkout.workspaceId!)).toBeDefined();
  });

  test("preflight-delete never offers the main checkout, and refuses a reference that does not exist", async () => {
    const mainCheckout = await preflight(await post("preflight-delete", { sourceWorkspaceId: atlasId, reference: atlasId }));
    expect(mainCheckout.ok).toBe(false);
    if (mainCheckout.ok) return;
    expect(mainCheckout.error.code).toBe("ownership-required");

    const unknown = await preflight(await post("preflight-delete", { sourceWorkspaceId: atlasId, reference: "not-a-checkout" }));
    expect(unknown.ok).toBe(false);
    if (unknown.ok) return;
    expect(unknown.error.code).toBe("not-found");
  });

  test("register brings an externally created tree under UatuCode, invalidating the family; re-registering it is refused", async () => {
    await git(path.join(root, "atlas"), ["worktree", "add", path.join(root, "atlas.worktrees", "external"), "-b", "feature/external"]);
    const page = await openLive(atlasId);
    await page.waitFor(() => page.worktrees().length === 1, "fresh invalidation on subscribe");

    const registered = await result(await post("register", { sourceWorkspaceId: atlasId, reference: "feature/external" }));
    expect(registered.ok).toBe(true);
    if (!registered.ok) return;
    expect(registered.checkout!.ownership).toBe("external");
    expect(registered.registered).toBe(true);
    expect(registered.started).toBe(false);
    await page.waitFor(() => page.worktrees().length >= 2, "invalidation after registration");
    page.close();

    const again = await result(await post("register", { sourceWorkspaceId: atlasId, reference: "feature/external" }));
    expect(again.ok).toBe(false);
    if (again.ok) return;
    expect(again.error.code).toBe("conflict");
  });

  test("forget releases a running workspace stopped — there is no stop:false variant — keeping checkout, branch and files, and invalidates with the vacated reference", async () => {
    const created = await result(await post("create", {
      sourceWorkspaceId: atlasId, mode: "new-branch", branch: "feature/forget", base: { kind: "local", ref: "main" }, start: true,
    }));
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const workspaceId = created.checkout!.workspaceId!;
    expect(created.started).toBe(true);

    const page = await openLive(atlasId);
    await page.waitFor(() => page.worktrees().length === 1, "fresh invalidation on subscribe");

    const forgotten = await result(await post("forget", { sourceWorkspaceId: atlasId, reference: workspaceId }));
    expect(forgotten.ok).toBe(true);
    expect(registry.byId(workspaceId)).toBeUndefined();
    expect(existsSync(path.join(root, "atlas.worktrees", "feature-forget"))).toBe(true);
    expect(await git(path.join(root, "atlas"), ["branch", "--list", "feature/forget"])).toContain("feature/forget");
    await page.waitFor(() => page.worktrees().length >= 2, "invalidation after forget, carrying the vacated reference");
    page.close();
  });

  test("forget refuses a reference that is not a registered workspace", async () => {
    const refused = await result(await post("forget", { sourceWorkspaceId: atlasId, reference: "not-a-workspace" }));
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.error.code).toBe("not-found");
  });
});

// Issue #504: a repository workspace and its worktrees whose files were
// deleted outside Uatu stay listed, and "Remove from Uatu" must still clear
// them. Forgetting never touches the filesystem, so a repository Git can no
// longer read must not block it; deletion's guards are unchanged.
describe("removing registrations whose files were deleted outside UatuCode (#504)", () => {
  async function onboardFamily(name: string): Promise<{ folder: string; parentId: string; children: string[] }> {
    const folder = await repository(name);
    const parentId = (await onboarding.configureExisting({ path: folder, displayName: name, authentication: [], signing: null, init: false, start: false })).entry.id;
    const children: string[] = [];
    for (const branch of [`${name}/one`, `${name}/two`]) {
      const created = await result(await post("create", { sourceWorkspaceId: parentId, mode: "new-branch", branch, base: { kind: "local", ref: "main" } }));
      if (!created.ok || !created.checkout?.workspaceId) throw new Error(`expected ${branch} to be created`);
      children.push(created.checkout.workspaceId);
    }
    return { folder, parentId, children };
  }

  async function stateOf(id: string): Promise<Record<string, unknown>> {
    const response = await fetch(`${origin}/api/hub/state`, withSession());
    expect(response.status).toBe(200);
    return (await response.json() as { workspaces: Array<Record<string, unknown>> }).workspaces.find(workspace => workspace.id === id)!;
  }

  async function hubWorkspaceIds(): Promise<string[]> {
    const response = await fetch(`${origin}/api/hub/state`, withSession());
    expect(response.status).toBe(200);
    return (await response.json() as { workspaces: Array<{ id: string }> }).workspaces.map(workspace => workspace.id);
  }

  test("a repository whose main checkout and worktrees are all gone is removed child by child, then the repository", async () => {
    const { folder, parentId, children } = await onboardFamily("derelict");
    const childPaths = children.map(id => registry.byId(id)!.path);
    await rm(folder, { recursive: true, force: true });
    await rm(`${folder}.worktrees`, { recursive: true, force: true });
    expect(await hubWorkspaceIds()).toEqual(expect.arrayContaining([parentId, ...children]));
    // The main row is reported missing like its worktrees, and is still
    // their parent: the dashboard keeps calling it the main checkout.
    const missing = await stateOf(parentId);
    expect(missing).toMatchObject({ availability: "missing" });
    expect(missing.createWorktree).toBeUndefined();
    for (const child of children) expect(await stateOf(child)).toMatchObject({ availability: "missing", parentId });
    // The inventory says what happened rather than blaming Git.
    const unreadable = await fetch(`${origin}${WORKTREE_API_PATH}?source=${parentId}`, withSession());
    const listing = parseWorktreeInventory((await unreadable.json() as { inventory: unknown }).inventory);
    expect(listing.status).toBe("error");
    expect(listing.error).toMatchObject({ code: "not-found" });
    expect(listing.error!.message).toContain("folder no longer exists");

    // The parent still governs its registered children, so it goes last.
    const parentFirst = await result(await post("forget", { sourceWorkspaceId: parentId, reference: parentId }));
    expect(parentFirst.ok).toBe(false);
    if (parentFirst.ok) return;
    expect(parentFirst.error.message).toContain("worktrees from UatuCode first");
    expect(registry.byId(parentId)).toBeDefined();

    // A child's dashboard row names its own id; the API maps it to the parent.
    const first = await result(await post("forget", { sourceWorkspaceId: children[0], reference: children[0] }));
    expect(first.ok).toBe(true);
    const second = await result(await post("forget", { sourceWorkspaceId: parentId, reference: children[1] }));
    expect(second.ok).toBe(true);
    // With no folder left there is no `.git` to fork from, so the dashboard
    // offers the main row the plain unregister, which needs no Git either.
    const state = await (await fetch(`${origin}/api/hub/state`, withSession())).json() as { workspaces: Array<Record<string, unknown>> };
    expect(state.workspaces.find(workspace => workspace.id === parentId)!.createWorktree).toBeUndefined();
    const parent = await fetch(`${origin}/api/hub/workspaces/${parentId}/forget`, withSession({ method: "POST", headers: { origin } }));
    expect(parent.status).toBe(200);

    for (const id of [parentId, ...children]) expect(registry.byId(id)).toBeUndefined();
    expect((await hubWorkspaceIds()).some(id => id === parentId || children.includes(id))).toBe(false);
    // Nothing was recreated on the way.
    for (const gone of [folder, ...childPaths]) expect(existsSync(gone)).toBe(false);
  });

  // Demo 02/04a: a folder deleted moments after the dashboard last read the
  // state stayed "present" for the rest of a two-second presentation cache,
  // and a reload then showed it healthy until the next five-second poll.
  test("a checkout deleted right after a state read is missing on the very next read", async () => {
    const { children } = await onboardFamily("prompt");
    const [childId] = children as [string, string];
    expect((await stateOf(childId)).availability).toBeUndefined();
    await rm(registry.byId(childId)!.path, { recursive: true, force: true });
    expect(await stateOf(childId)).toMatchObject({ availability: "missing" });
  });

  // The state list's branch is HEAD's fact alone. A worktree whose HEAD
  // cannot be read (or whose folder is gone) reports no branch, so the
  // switcher says `Branch unknown` rather than the registered name.
  test("a worktree with an unreadable HEAD reports no branch, never its registered name", async () => {
    const { children } = await onboardFamily("headless");
    const [unreadableId, goneId] = children as [string, string];
    const unreadable = registry.byId(unreadableId)!;
    expect(await stateOf(unreadableId)).toMatchObject({ branch: unreadable.displayName });
    // The worktree's `.git` file points at a gitdir that is not there.
    await writeFile(path.join(unreadable.path, ".git"), "gitdir: /nonexistent/uatu-headless\n");
    const state = await stateOf(unreadableId);
    expect(state.branch).toBeUndefined();
    expect(state.detached).toBeUndefined();
    expect(state.displayName).toBe(unreadable.displayName);
    await rm(registry.byId(goneId)!.path, { recursive: true, force: true });
    const gone = await stateOf(goneId);
    expect(gone).toMatchObject({ availability: "missing" });
    expect(gone.branch).toBeUndefined();
  });

  test("a plain folder deleted outside UatuCode is reported missing, and a present one is not", async () => {
    const folder = path.join(path.dirname(registry.byId(atlasId)!.path), "plain-docs");
    await mkdir(folder, { recursive: true });
    const entry = await registry.register(folder);
    expect((await stateOf(entry.id)).availability).toBeUndefined();
    expect((await stateOf(atlasId)).availability).toBeUndefined();
    await rm(folder, { recursive: true, force: true });
    expect(await stateOf(entry.id)).toMatchObject({ availability: "missing" });
    await registry.remove(entry.id);
  });

  // PR #515 review: a workspace still running when its folder is deleted
  // keeps its child alive on an unlinked cwd, so its dashboard row is a
  // running row. Remove from Uatu must stop it and then unregister it, with
  // no Git and no prior Stop; the inventory names it neutrally, because
  // the Hub cannot tell a deleted repository from a deleted docs folder.
  test("a running workspace whose folder was deleted is stopped, then removed from UatuCode", async () => {
    const docs = path.join(root, "running-docs");
    await mkdir(docs);
    const plain = await registry.register(docs);
    const repositoryFolder = await repository("running-repository");
    const repositoryId = (await onboarding.configureExisting({ path: repositoryFolder, displayName: "running-repository", authentication: [], signing: null, init: false, start: false })).entry.id;
    for (const [id, folder] of [[plain.id, docs], [repositoryId, repositoryFolder]] as const) {
      await sessionManager.start(id);
      await rm(folder, { recursive: true, force: true });
      expect(await stateOf(id)).toMatchObject({ running: true, availability: "missing" });

      const listing = parseWorktreeInventory((await (await fetch(`${origin}${WORKTREE_API_PATH}?source=${id}`, withSession())).json() as { inventory: unknown }).inventory);
      expect(listing.error).toMatchObject({ code: "not-found", message: "This workspace's folder no longer exists, so UatuCode cannot read it." });

      const forgotten = await result(await post("forget", { sourceWorkspaceId: id, reference: id }));
      expect(forgotten.ok).toBe(true);
      expect(stoppedSessions).toContain(id);
      expect(sessionManager.isRunning(id)).toBe(false);
      expect(registry.byId(id)).toBeUndefined();
      expect(existsSync(folder)).toBe(false);
    }
  });

  // Only ENOENT/ENOTDIR establish that a folder is gone. A folder the Hub
  // cannot stat — here an ancestor that denies traversal, as EACCES from a
  // permission change or a failing mount would — is unreadable, not missing,
  // exactly as inspectCheckout already decides for a linked worktree.
  // Root ignores directory permissions, so these cannot deny it anything.
  const denying = process.getuid?.() === 0;
  async function withDeniedAncestor(ancestor: string, run: () => Promise<void>): Promise<void> {
    await chmod(ancestor, 0o000);
    try {
      await run();
    } finally {
      await chmod(ancestor, 0o755);
    }
  }

  test.skipIf(denying)("a plain folder that cannot be read is not reported missing", async () => {
    const ancestor = path.join(root, "veiled-docs");
    const folder = path.join(ancestor, "docs");
    await mkdir(folder, { recursive: true });
    const entry = await registry.register(folder);
    try {
      await withDeniedAncestor(ancestor, async () => {
        const fact = await stateOf(entry.id);
        expect(fact.availability).toBeUndefined();
      });
    } finally {
      await registry.remove(entry.id);
    }
  });

  test.skipIf(denying)("a worktree that becomes unreadable is not served as missing from the cache", async () => {
    const { children } = await onboardFamily("veiled");
    const [childId] = children as [string, string];
    const childPath = registry.byId(childId)!.path;
    await rm(childPath, { recursive: true, force: true });
    expect(await worktreeService.registeredAvailability(childId)).toBe("missing");
    // Within the presentation cache's lifetime the folder is back but its
    // parent denies the stat: absence is no longer established.
    await mkdir(childPath);
    await withDeniedAncestor(path.dirname(childPath), async () => {
      expect(await worktreeService.registeredAvailability(childId)).toBe("present");
      expect(await worktreeService.registeredOwnership(childId)).toBe("uncertain");
    });
  });

  test.skipIf(denying)("an inventory of a repository that cannot be read does not say its folder no longer exists", async () => {
    const ancestor = path.join(root, "veiled-repository");
    const folder = path.join(ancestor, "repository");
    await mkdir(folder, { recursive: true });
    await git(folder, ["init", "--initial-branch=main"]);
    await writeFile(path.join(folder, "README.md"), "# veiled\n");
    await git(folder, ["add", "."]);
    await git(folder, ["commit", "-m", "initial"]);
    const sourceId = (await onboarding.configureExisting({ path: folder, displayName: "veiled-repository", authentication: [], signing: null, init: false, start: false })).entry.id;
    try {
      await withDeniedAncestor(ancestor, async () => {
        const response = await fetch(`${origin}${WORKTREE_API_PATH}?source=${sourceId}`, withSession());
        const listing = parseWorktreeInventory((await response.json() as { inventory: unknown }).inventory);
        expect(listing.status).toBe("error");
        expect(listing.error!.message).not.toContain("no longer exists");
        expect(listing.error!.code).not.toBe("not-found");
      });
    } finally {
      await registry.remove(sourceId);
    }
  });

  test("the worktree API removes a deleted main workspace by id once no worktree depends on it", async () => {
    const folder = await repository("vanished");
    const parentId = (await onboarding.configureExisting({ path: folder, displayName: "vanished", authentication: [], signing: null, init: false, start: false })).entry.id;
    await rm(folder, { recursive: true, force: true });
    const forgotten = await result(await post("forget", { sourceWorkspaceId: parentId, reference: parentId }));
    expect(forgotten.ok).toBe(true);
    expect(registry.byId(parentId)).toBeUndefined();
    // A name that only the inventory could resolve still needs it.
    const byBranch = await result(await post("forget", { sourceWorkspaceId: atlasId, reference: "no-such-branch" }));
    expect(byBranch.ok).toBe(false);
  });

  test("a branch named like another repository's workspace id is still forgotten by branch", async () => {
    // Another repository owns a workspace whose id is also a branch name in
    // this one. The id shortcut is for this repository's own registrations
    // only; the branch still resolves through the inventory.
    const foreign = await repository("lookalike-foreign");
    const foreignId = (await onboarding.configureExisting({ path: foreign, displayName: "feature-login", authentication: [], signing: null, init: false, start: false })).entry.id;
    const local = await repository("lookalike-local");
    const localId = (await onboarding.configureExisting({ path: local, displayName: "lookalike-local", authentication: [], signing: null, init: false, start: false })).entry.id;
    const created = await result(await post("create", { sourceWorkspaceId: localId, mode: "new-branch", branch: foreignId, base: { kind: "local", ref: "main" } }));
    if (!created.ok || !created.checkout?.workspaceId) throw new Error("expected the lookalike branch to be created");
    const childId = created.checkout.workspaceId;
    expect(childId).not.toBe(foreignId);

    const forgotten = await result(await post("forget", { sourceWorkspaceId: localId, reference: foreignId }));
    expect(forgotten.ok).toBe(true);
    expect(registry.byId(childId)).toBeUndefined();
    expect(registry.byId(foreignId)).toBeDefined();
    expect(registry.byId(localId)).toBeDefined();
  });

  test("with the main checkout intact, a deleted worktree is removed from UatuCode while its sibling stays guarded", async () => {
    const { folder, parentId, children } = await onboardFamily("partial");
    const [goneId, keptId] = children as [string, string];
    const gonePath = registry.byId(goneId)!.path;
    const keptPath = registry.byId(keptId)!.path;
    await rm(gonePath, { recursive: true, force: true });

    // Deletion still refuses a checkout it cannot verify.
    const preflightGone = await preflight(await post("preflight-delete", { sourceWorkspaceId: parentId, reference: goneId }));
    expect(preflightGone.ok).toBe(false);

    const forgotten = await result(await post("forget", { sourceWorkspaceId: parentId, reference: goneId }));
    expect(forgotten.ok).toBe(true);
    expect(registry.byId(goneId)).toBeUndefined();
    expect(existsSync(gonePath)).toBe(false);

    // The sibling that still exists keeps every deletion guard: its local
    // data must be acknowledged before anything is removed.
    await writeFile(path.join(keptPath, "draft.txt"), "keep me\n");
    const unacknowledged = await result(await post("delete", { sourceWorkspaceId: parentId, reference: keptId, confirm: true }));
    expect(unacknowledged.ok).toBe(false);
    if (unacknowledged.ok) return;
    expect(unacknowledged.error.code).toBe("local-data");
    expect(existsSync(path.join(keptPath, "draft.txt"))).toBe(true);
    expect(registry.byId(keptId)).toBeDefined();
    expect(existsSync(folder)).toBe(true);
  });
});

describe("register recovers a retained checkout over the wire (8.1)", () => {
  // A dedicated Hub, service and registrar: the first registration attempt
  // must fail AFTER Git succeeds, which the shared fixture's real registrar
  // cannot simulate. Git succeeding and registration failing is exactly what
  // leaves a checkout "retained" for the wire's /register to recover.
  let retryRoot = "";
  let retryOrigin = "";
  let retryCookie = "";
  let retryAtlasId = "";
  let retryServer: ReturnType<typeof startHubServer> | undefined;
  let retryRegistry: WorkspaceRegistry | undefined;
  let failNextRegistration = true;

  beforeAll(async () => {
    retryRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "uatu-worktree-api-retry-")));
    temporaryDirectories.push(retryRoot);
    const retryHome = path.join(retryRoot, "home");
    await mkdir(retryHome);
    const state = path.join(retryRoot, "state");
    await mkdir(state);
    const env = { ...cleanEnvironment(), HOME: retryHome };
    const atlas = path.join(retryRoot, "atlas");
    await mkdir(atlas);
    await Bun.spawn(["git", "init", "--initial-branch=main"], { cwd: atlas, env, stdout: "ignore", stderr: "ignore" }).exited;
    await writeFile(path.join(atlas, "README.md"), "# atlas\n");
    await Bun.spawn(["git", "add", "."], { cwd: atlas, env, stdout: "ignore", stderr: "ignore" }).exited;
    await Bun.spawn(["git", "-c", "commit.gpgsign=false", "commit", "-m", "initial"], { cwd: atlas, env, stdout: "ignore", stderr: "ignore" }).exited;

    const config: HubConfig = {
      port: 0, host: "127.0.0.1", tls: null,
      users: [{ name: "reviewer", passwordHash: await hashPassword("open sesame") }],
      stateDir: state,
    };
    retryRegistry = new WorkspaceRegistry(path.join(state, "registry.json"));
    const personalState = new PersonalWorkspaceStateStore(path.join(state, "personal-state.json"));
    const credentials = new CredentialMetadataStore(path.join(state, "credentials.json"));
    const sessionStore = new HubSessionStore(path.join(state, "sessions.json"));
    await Promise.all([retryRegistry.load(), personalState.load(), credentials.load(), sessionStore.load()]);
    let service!: WorktreeService;
    const sessions = new SessionManager(
      retryRegistry, { local: backend }, EMPTY_CREDENTIAL_CONTEXT_RESOLVER,
      workspaceId => service.assertStartable(workspaceId),
    );
    // One PathReservationCoordinator shared by onboarding and the worktree
    // coordinator, exactly like main.ts composes them — see the comment on
    // the other beforeAll's `reservations` above.
    const retryReservations = new PathReservationCoordinator();
    const onboarding = new WorkspaceOnboardingCoordinator({
      journalPath: path.join(state, "pending-onboarding.json"),
      registry: retryRegistry, credentials, sessions,
      reservations: retryReservations,
      git: onboardingGit,
    });
    retryAtlasId = (await onboarding.configureExisting({
      path: atlas, displayName: "Atlas", authentication: [], signing: null, init: false, start: false,
    })).entry.id;
    const realRegistrar = createOnboardingWorktreeRegistrar({ onboarding, registry: retryRegistry });
    service = new WorktreeService({
      registry: retryRegistry,
      sessions,
      journal: new WorktreeJournal(path.join(state, "pending-worktree-operation.json")),
      provenance: new WorktreeProvenanceStore(path.join(state, "worktree-provenance.json")),
      coordinator: new WorktreeOperationCoordinator(retryReservations),
      // Fails exactly the first registration, so create() reports a retained
      // checkout; every later call (the retry included) goes to the real one.
      registrar: {
        register: input => {
          if (failNextRegistration) {
            failNextRegistration = false;
            return Promise.reject(new Error("registry persistence failed"));
          }
          return realRegistrar.register(input);
        },
      },
      git: { env },
      fetchEnv: env,
      // No credential is assigned to the parent, and this repository has no
      // remote, so a fetch's own remote enumeration never calls `resolve` —
      // the policy exists only to prove a configured fetch actually runs.
      fetchPolicy: createParentFetchPolicy({
        assignments: () => credentials.snapshot().assignments,
        resolve: async () => { throw new Error("no credential is selected on the parent"); },
      }),
      unregister: async workspaceId => {
        await personalState.forgetWorkspace(workspaceId, () => retryRegistry!.remove(workspaceId), async () => {
          await credentials.removeWorkspaceAssignments(workspaceId);
        });
      },
    });
    retryServer = startHubServer({
      config, registry: retryRegistry, sessions, sessionStore, personalState, onboarding,
      worktrees: service,
      credentialApi: {
        metadata: credentials,
        tools: { list: () => [], async set() { throw new Error("unused"); } } as never,
        ssh: null, openpgp: null as never, tokens: null as never,
        workspaceExists: workspaceId => retryRegistry!.byId(workspaceId) !== undefined,
        policyWorkspaceId: workspaceId => retryRegistry!.policyWorkspaceId(workspaceId),
      },
    });
    retryOrigin = `http://127.0.0.1:${retryServer.port}`;
    retryCookie = `${hubCookieName(new URL(retryOrigin))}=${(await sessionStore.issue("reviewer", "test")).id}`;
  });

  afterAll(async () => {
    retryServer?.worktreeReconciler?.dispose();
    retryServer?.live.endAll();
    retryServer?.stop(true);
  });

  test("fetch succeeds and stamps freshness when a policy is configured", async () => {
    const response = await fetch(`${retryOrigin}${WORKTREE_API_PATH}/fetch`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: retryCookie },
      body: JSON.stringify({ sourceWorkspaceId: retryAtlasId }),
    });
    expect(response.status).toBe(200);
    const outcome = parseWorktreeRefsResponse(await response.json());
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.refs.fetchedAt).toBeGreaterThan(0);
  });

  test("register retries a retained checkout instead of creating a second one", async () => {
    const createResponse = await fetch(`${retryOrigin}${WORKTREE_API_PATH}/create`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: retryCookie },
      body: JSON.stringify({
        sourceWorkspaceId: retryAtlasId, mode: "new-branch", branch: "feature/retained", base: { kind: "local", ref: "main" },
      }),
    });
    const createdResult = parseWorktreeOperationResult(await createResponse.json());
    expect(createdResult.ok).toBe(false);
    if (createdResult.ok) return;
    expect(createdResult.error.code).toBe("registration-failed");
    expect(createdResult.error.retry).toBe("retry-registration");
    const retainedId = createdResult.retainedCheckout!.checkoutId;
    // Git succeeded: the branch and the tree are already there.
    expect(existsSync(path.join(retryRoot, "atlas.worktrees", "feature-retained"))).toBe(true);

    const registerResponse = await fetch(`${retryOrigin}${WORKTREE_API_PATH}/register`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: retryCookie },
      body: JSON.stringify({ sourceWorkspaceId: retryAtlasId, reference: retainedId }),
    });
    const registerResult = parseWorktreeOperationResult(await registerResponse.json());
    expect(registerResult.ok).toBe(true);
    if (!registerResult.ok) return;
    expect(registerResult.checkout?.checkoutId).toBe(retainedId);
    expect(registerResult.checkout?.ownership).toBe("uatu");
    expect(registerResult.registered).toBe(true);
    // Exactly one registration exists for it — the retry, not a second tree.
    expect(retryRegistry!.list().filter(entry => entry.worktree?.checkoutId === retainedId)).toHaveLength(1);
  });
});

describe("local-data acknowledgement over JSON", () => {
  async function createWithLocalData(branch: string, folder: string) {
    const created = await result(await post("create", {
      sourceWorkspaceId: atlasId, mode: "new-branch", branch, base: { kind: "local", ref: "main" },
    }));
    expect(created.ok).toBe(true);
    const checkout = path.join(root, "atlas.worktrees", folder);
    await writeFile(path.join(checkout, "README.md"), "# changed\n");
    await writeFile(path.join(checkout, "scratch.txt"), "scratch\n");
    return checkout;
  }

  test("a malformed fingerprint is invalid input, answered with 200 and nothing removed", async () => {
    const checkout = await createWithLocalData("feature/malformed-ack", "feature-malformed-ack");
    for (const malformed of ["not-a-fingerprint", "F".repeat(64), true]) {
      const refused = await result(await post("delete", {
        sourceWorkspaceId: atlasId, reference: "feature/malformed-ack", confirm: true, localDataFingerprint: malformed,
      }));
      expect(refused.ok).toBe(false);
      if (refused.ok) return;
      expect(refused.error.code).toBe("invalid-input");
    }
    expect(existsSync(path.join(checkout, "scratch.txt"))).toBe(true);
    expect((await inventory()).checkouts.some(candidate => candidate.branch === "feature/malformed-ack" && candidate.registered)).toBe(true);
  });

  test("preflight-delete describes local data, a matching fingerprint deletes it, a stale one is refused", async () => {
    const checkout = await createWithLocalData("feature/local-data", "feature-local-data");
    const checked = await preflight(await post("preflight-delete", { sourceWorkspaceId: atlasId, reference: "feature/local-data" }));
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.localData?.tracked).toEqual({ count: 1, sample: ["README.md"] });
    expect(checked.localData?.untracked).toEqual({ count: 1, sample: ["scratch.txt"] });
    expect(checked.localData?.ignored).toBeUndefined();
    const fingerprint = checked.localData!.fingerprint;

    // The data changes after review: the old fingerprint is stale.
    await writeFile(path.join(checkout, "another.txt"), "new\n");
    const stale = await result(await post("delete", {
      sourceWorkspaceId: atlasId, reference: "feature/local-data", confirm: true, localDataFingerprint: fingerprint,
    }));
    expect(stale.ok).toBe(false);
    if (stale.ok) return;
    expect(stale.error.code).toBe("local-data");
    expect(stale.error.message).toContain("Review the deletion again");
    expect(stale.error.retry).toBe("refresh");
    expect(existsSync(path.join(checkout, "another.txt"))).toBe(true);

    const reviewed = await preflight(await post("preflight-delete", { sourceWorkspaceId: atlasId, reference: "feature/local-data" }));
    if (!reviewed.ok) throw new Error("expected a deletable checkout");
    expect(reviewed.localData?.untracked?.count).toBe(2);
    const deleted = await result(await post("delete", {
      sourceWorkspaceId: atlasId, reference: "feature/local-data", confirm: true, localDataFingerprint: reviewed.localData!.fingerprint,
    }));
    expect(deleted.ok).toBe(true);
    expect(existsSync(checkout)).toBe(false);
    expect(await git(path.join(root, "atlas"), ["branch", "--list", "feature/local-data"])).toContain("feature/local-data");
    // Three preflights and a delete over real Git: past the 5-second default
    // under `bun test --parallel=4`. Nothing here waits on wall-clock time.
  }, 30_000);
});
