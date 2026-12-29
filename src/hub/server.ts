// The hub's HTTP surface: auth gate, login flow, dashboard + its APIs, and
// the /s/<id>/ proxy dispatch. Assembled as a single fetch handler so the
// gate provably runs before anything session- or dashboard-shaped executes.

import { promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ServerWebSocket } from "bun";
import { startMediaHttpBoundary, type MediaHttpBoundary } from "../server/media-http-boundary";

import hubMonoFontAsset from "../assets/fonts/HackNerdFontMono-Regular.woff2" with { type: "file" };
import hubIcon192Asset from "../assets/icon-192.png" with { type: "file" };
import hubIcon512Asset from "../assets/icon-512.png" with { type: "file" };
import pushWorkerAsset from "../pwa/push-worker.js" with { type: "file" };
import notificationClientAsset from "../pwa/notification-client.js" with { type: "file" };
import { PWA_ICON_VERSION } from "../pwa/icons";

import {
  clientKeyForRateLimit,
  formatHubCookie,
  formatHubCookieClear,
  isSameOriginRequest,
  isSameOriginValue,
  LoginRateLimiter,
  readPresentedSession,
  safeReturnPath,
  sanitizeDeviceLabel,
  sessionHandle,
  verifyLogin,
  type HubSessionStore,
} from "./auth";
import type { HubConfig } from "./config";
import { CloneJobManager, type CloneJobEvent } from "./clone-jobs";
import { CloneProcessAdapter } from "./clone-process";
import type { CloneCredentialResolver } from "./credential-context";
import { normalizeProviderHost } from "./credential-types";
import {
  CredentialApi,
  CredentialOperationRateLimiter,
  credentialApiError,
  readCredentialJson,
  type CredentialApiServices,
} from "./credential-api";
import { cloneSourceCanExist, cloneTargetName, gitInit, probeGitRepository, validCloneFolderName } from "./git";
import { FolderManagerError, reconcileRegisteredAliasPaths, type FolderManager } from "./folder-manager";
import { clonePage, dashboardPage, loginPage, settingsPage, stoppedSessionPage } from "./pages";
import { hubUserScope } from "./hub-return";
import { isPathAtOrBelow, normalizeAbsolutePath, pathsOverlap, type PathReservationCoordinator } from "./path-reservations";
import {
  bridgeWebSocketHandlers,
  framedAsProxied,
  proxyHttp,
  upgradeToBridge,
  type BridgeData,
  type UpgradableServer,
} from "./proxy";
import { LiveBroker } from "./live-broker";
import { NotificationRequestError, type HubNotifications } from "./notifications";
import { AGENT_ACCOUNTS_PATH, handleAgentAccountRequest } from "./agent-account-api";
import type { AgentAccountsApi } from "./agent-account-service";
import { createWorktreeApi, isWorktreeApiPath, WORKTREE_API_PATH, type WorktreeStartOutcome } from "./worktree-api";
import { assertNoRegisteredWorktreeDependents, type WorktreeService } from "./worktree-service";
import { WorktreeReconciler } from "./worktree-reconciler";
import { checkoutGitLink, folderPresence, readCheckoutHead } from "./worktree-git";
import { WorktreeOperationError } from "../shared/worktree-contract";
import { LiveEndpoint } from "./live-endpoint";
import { createHubUpstreamSource } from "./live-source";
import { defaultWorkspaceDisplayName, validateWorkspaceDisplayName, type WorkspaceRegistry } from "./registry";
import { OnboardingError, resolveOnboardingAssignments, type WorkspaceOnboardingCoordinator } from "./onboarding";
import { HubPreferencesError, type HubPreferencesStore } from "./preferences";
import { PAGE_ORIGIN_HEADER } from "../session-contract/headers";
import { classifySessionPath, classifySessionRequest, parseSessionPath, SESSION_TERMINAL_SESSIONS_PATH } from "../session-contract/paths";
import type { VerifiedChatPolicy } from "../session-contract/policy";
import { htmlViewRefusal } from "../session-contract/html-view-refusal";
import { PersonalChatPreferencesError, type PersonalChatPreferencesStore } from "./personal-chat-preferences";
import type { PersonalWorkspaceStateStore } from "./personal-state";
import { ReviewCommentsError, type ReviewCommentStore } from "./review-comments";
import type { WorkerDismissalsStore } from "./worker-dismissals";
import { handleWorkerDismissals, readAuthoritativeWorkerEvidence, WORKER_DISMISSALS_PATH } from "./worker-dismissals-api";
import { observeWorkerProjection } from "./worker-dismissals-observation";
import type { ActivityMarkSink } from "./activity-marks";
import type { SessionManager } from "./sessions";
import type { TerminalSessionInfo } from "../terminal/server";
import { MetricsRegistry } from "../debug/metrics";
import { LIVE_STREAM_PATH } from "../shared/live-protocol";
import type { HubApiCompatibility } from "../shared/types";
import {
  BUILD,
  formatBuildIdentifier,
  HUB_API_REVISION,
  WORKSPACE_API_REVISION,
} from "../shared/version";

export type HubDeps = {
  config: HubConfig;
  registry: WorkspaceRegistry;
  sessions: SessionManager;
  sessionStore: HubSessionStore;
  personalState: PersonalWorkspaceStateStore;
  // Where the live broker's finished/viewed marks survive a restart. Absent
  // (tests, the e2e harness) they live for the broker's lifetime only.
  activityMarks?: ActivityMarkSink;
  // Whether the assembled live broker watches every running workspace's
  // activity from the start, so a finish is recorded even for a session no
  // page ever opened (D11). The production hub sets it; tests and the e2e
  // harness leave the broker lazy, watching from its first activity feed.
  watchActivityFromStart?: boolean;
  preferences?: HubPreferencesStore;
  personalChatPreferences?: PersonalChatPreferencesStore;
  workerDismissals?: WorkerDismissalsStore;
  reviewComments?: ReviewCommentStore;
  onboarding?: WorkspaceOnboardingCoordinator;
  folderManager?: Pick<FolderManager, "create" | "rename" | "remove" | "assertNoPendingMutation">;
  reservations?: PathReservationCoordinator;
  cloneJobs?: CloneJobManager;
  // The worktree operation service. Absent (tests, the e2e harness) leaves
  // the worktree routes unmounted rather than half-answering.
  worktrees?: WorktreeService;
  cloneCredentials?: CloneCredentialResolver;
  credentialApi?: CredentialApiServices;
  // The machine's agent logins (Settings → Agent accounts). Absent (tests,
  // the e2e harness) answers its routes with 503.
  agentAccounts?: AgentAccountsApi;
  gitCommand?: () => string;
  // The brokered live stream. startHubServer assembles them when absent;
  // a handler built directly gets its own pair.
  live?: LiveEndpoint;
  liveBroker?: LiveBroker;
  // Git reconciliation for the worktree inventory. startHubServer assembles
  // one when `worktrees` is present.
  worktreeReconciler?: WorktreeReconciler;
  // Test seam for the reconciler's cadence.
  worktreeReconcilerOptions?: Pick<ConstructorParameters<typeof WorktreeReconciler>[0], "minIntervalMs" | "periodMs" | "now" | "timers">;
  metrics?: MetricsRegistry;
  notifications?: HubNotifications;
  // Test seam: how long a user stays `recent` after their last visible
  // session page goes (src/hub/presence.ts). Production uses the default.
  presenceGraceMs?: number;
};

// The Hub-side worktree invalidation loop (tasks 5.1–5.2): the reconciler
// reads Git when a page opens the topic, when observed activity or a
// session start/stop suggests something changed, and on a bounded cadence
// while any page holds the topic; a changed inventory — or a committed Uatu
// operation — invalidates every page showing that repository over the
// existing live stream.
function assembleWorktreeReconciler(deps: HubDeps, liveBroker: LiveBroker): WorktreeReconciler | undefined {
  const service = deps.worktrees;
  if (!service) return undefined;
  if (deps.worktreeReconciler) return deps.worktreeReconciler;
  const reconciler = new WorktreeReconciler({
    inventory: source => service.inventory(source),
    sourceFor: workspaceId => service.sourceFor(workspaceId),
    onChange: source => liveBroker.publishWorktrees(service.familyOf(source)),
    onError: error => console.error(`uatu hub: worktree reconciliation failed: ${error instanceof Error ? error.message : String(error)}`),
    ...deps.worktreeReconcilerOptions,
  });
  const retained = new Map<string, () => void>();
  liveBroker.observeWorktrees({
    attached: workspaceId => { void reconciler.request(workspaceId, "subscribe").catch(() => undefined); },
    interest: (workspaceId, interested) => {
      retained.get(workspaceId)?.();
      retained.delete(workspaceId);
      if (interested) retained.set(workspaceId, reconciler.retain(workspaceId));
    },
    // An agent that started or finished working may have run `git worktree`.
    activity: workspaceId => { void reconciler.request(workspaceId, "activity").catch(() => undefined); },
  });
  deps.sessions.onChange(change => { void reconciler.request(change.workspaceId, "activity").catch(() => undefined); });
  return reconciler;
}

type HubServer = UpgradableServer & {
  requestIP?(request: Request): { address: string } | null;
};

const LIVE_SUBSCRIPTIONS_PATH = /^\/api\/hub\/live\/([^/]+)\/subscriptions$/;
const CREDENTIAL_PATH = "/api/hub/credentials";
const CREDENTIAL_TOOL_PATH = "/api/hub/credential-tools";

function json(status: number, body: unknown, headers?: Record<string, string>): Response {
  return Response.json(body, { status, headers });
}

const NO_STORE_HEADERS = { "cache-control": "no-store" };

const ONBOARDING_ASSIGNMENT_FENCE = "a pending onboarding requires Hub recovery before credential assignment changes";

// The onboarding fence's refusal raised from INSIDE a lifecycle operation,
// where a Response cannot be returned directly. Every assignment route
// answers it as the same 409 the admission check produces, ahead of the
// credential-error mapping (whose message heuristics would call it a 500).
class OnboardingAssignmentFenceError extends Error {
  constructor() {
    super(ONBOARDING_ASSIGNMENT_FENCE);
  }
}

function closedJsonObject(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("request body must be an object");
  const body = value as Record<string, unknown>;
  const accepted = new Set(allowed);
  if (Object.keys(body).some(key => !accepted.has(key))) throw new Error("request contains an unknown field");
  return body;
}

function parseRetainedAuthentication(value: unknown): Array<{ credentialId: string; host: string }> {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("retainedAuthentication must be an array of credential selections");
  return value.map(item => {
    const selection = closedJsonObject(item, ["credentialId", "host"]);
    if (typeof selection.credentialId !== "string" || selection.credentialId === "") {
      throw new Error("retainedAuthentication requires a credentialId");
    }
    if (typeof selection.host !== "string" || selection.host === "") {
      throw new Error("retainedAuthentication requires a host");
    }
    return { credentialId: selection.credentialId, host: selection.host };
  });
}

function htmlResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

// The canonical path a not-yet-created folder will have: realpath resolves
// the nearest existing ancestor and the absent components are re-attached.
// Read-only by construction — it is what lets a clone reserve and fence its
// destination before creating it. Errors other than the absence being walked
// past propagate: an unreadable ancestor must not silently downgrade to the
// uncanonicalized spelling, which folder mutations would not overlap.
async function canonicalizeAbsentPath(folderPath: string): Promise<string> {
  const absent: string[] = [];
  let current = normalizeAbsolutePath(folderPath);
  for (;;) {
    try {
      return normalizeAbsolutePath(path.join(await fs.realpath(current), ...absent));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const parent = path.dirname(current);
      if ((code !== "ENOENT" && code !== "ENOTDIR") || parent === current) throw error;
      absent.unshift(path.basename(current));
      current = parent;
    }
  }
}

// The return-to target as the login form should carry it. "/" is the default
// the form falls back to anyway, so rendering it would only put a redundant
// value in the markup and the URL.
function formTarget(target: string): string | undefined {
  return target === "/" ? undefined : target;
}

export function createHubFetchHandler(deps: HubDeps) {
  const { config, registry, sessions, sessionStore, personalState } = deps;
  const cloneJobs = deps.cloneJobs ?? new CloneJobManager({
    processFactory: new CloneProcessAdapter({ gitCommand: deps.gitCommand }),
    registry,
    sessions,
    credentials: deps.cloneCredentials,
    reservations: deps.reservations,
  });
  const { live, liveBroker } = assembleLive(deps);
  const worktreeReconciler = assembleWorktreeReconciler(deps, liveBroker);
  const limiter = new LoginRateLimiter();
  const credentialLimiter = new CredentialOperationRateLimiter();
  const credentialApi = deps.credentialApi ? new CredentialApi(deps.credentialApi) : null;
  const withCredentialLocks = <T>(credentialIds: string[], operation: () => Promise<T>): Promise<T> => {
    const ids = [...new Set(credentialIds)].sort();
    const acquire = (index: number): Promise<T> => index === ids.length
      ? operation()
      : deps.credentialApi!.metadata.runExclusiveCredential(ids[index]!, () => acquire(index + 1));
    return acquire(0);
  };
  // Disable, lock, and delete are revocations: they run under the lifecycle
  // queues for current assignments and live session projections (acquired in
  // sorted order, so concurrent revocations cannot deadlock). Assignments
  // commit while holding the credential's lock (inside their single
  // workspace queue — workspace queues always outermost, credential lock
  // always innermost), so once the revocation holds that lock a fresh union
  // is authoritative; if it names a workspace we have not locked, the
  // attempt retries with the wider set.
  const REVOKE_RETRY = Symbol("revoke-retry");
  const revokeExclusive = async <T>(credentialId: string, operation: () => Promise<T>): Promise<T> => {
    const affectedWorkspaces = () => [...new Set([
      ...(deps.credentialApi?.metadata.snapshot().assignments ?? [])
        .filter(assignment => assignment.credentialId === credentialId)
        .map(assignment => assignment.workspaceId),
      ...sessions.runningWorkspaceIdsUsingCredential(credentialId),
    ])].sort();
    const attempt = (workspaceIds: string[]): Promise<T | typeof REVOKE_RETRY> => {
      const acquire = (index: number): Promise<T | typeof REVOKE_RETRY> =>
        index < workspaceIds.length
          ? sessions.runExclusive(workspaceIds[index]!, () => acquire(index + 1))
          : deps.credentialApi!.metadata.runExclusiveCredential(credentialId, async () =>
              affectedWorkspaces().every(id => workspaceIds.includes(id)) ? operation() : REVOKE_RETRY);
      return acquire(0);
    };
    let workspaceIds = affectedWorkspaces();
    for (;;) {
      const result = await attempt(workspaceIds);
      if (result !== REVOKE_RETRY) return result;
      workspaceIds = [...new Set([...workspaceIds, ...affectedWorkspaces()])].sort();
    }
  };
  // Assignment mutations freeze while a pending onboarding journal exists:
  // its recovery decides between completing and preserving by comparing
  // the current assignment set against the journaled pre-commit set, and a
  // mutation in between would make a deliberate revocation back to that
  // set indistinguishable from an unfinished commit. Mirrors the folder
  // manager's mutation freeze.
  //
  // A pure lstat of the journal path: it takes no lock, so it can be
  // called at any depth without disturbing the locking order (workspace
  // queues outermost, credential lock innermost).
  const onboardingFencesAssignments = (): Promise<boolean> =>
    deps.onboarding ? deps.onboarding.hasPendingRecovery() : Promise.resolve(false);
  // Cheap admission fast-fail. NOT authoritative: onboarding publishes its
  // journal from inside runExclusive on the workspace id it planned, so a
  // check made before the request asks for that queue can read a clear
  // journal and then queue behind the very commit that writes one.
  const assignmentsFencedByOnboarding = async (): Promise<Response | null> =>
    await onboardingFencesAssignments() ? json(409, { error: ONBOARDING_ASSIGNMENT_FENCE }, NO_STORE_HEADERS) : null;
  // The authoritative check. Runs INSIDE the lifecycle operation that
  // serializes against the onboarding commit: under the workspace queue no
  // onboarding for this id can be mid-commit, while one that already
  // finished — including one whose journal clear failed — has left its
  // record on disk where this sees it. Without it an unassignment could
  // return the set to its recorded pre-commit value and be reinstated
  // later by recovery.
  //
  // Both recovery journals fence assignments, so both are checked — the
  // same layering the start route uses. A registered folder removal writes
  // its journal, rmdirs the directory, and only then strips assignments and
  // unregisters; if that tail fails, the journal stays pending while the
  // registry entry can still be visible. An assignment written against that
  // doomed workspace would answer 200 and then be deleted by
  // FolderManager.recover() finishing the removal. The folder fence covers
  // the onboarding journal too when it is wired as a sibling recovery path,
  // but the onboarding check runs first so assemblies that wire onboarding
  // without a folder manager — and the message callers already see — are
  // unchanged.
  //
  // Serialization matches the onboarding argument exactly: registered
  // folder mutations journal from inside runWithSessionsStopped, which
  // holds the lifecycle queue of every affected workspace, so under the
  // queue no removal of THIS workspace can be mid-journal while one that
  // already passed the point of no return has left its record on disk.
  // Both checks are pure lstats that take no lock, so they sit at any depth
  // without disturbing the locking order (workspace queues outermost,
  // credential lock innermost).
  const assertAssignmentsUnfenced = async (): Promise<void> => {
    if (await onboardingFencesAssignments()) throw new OnboardingAssignmentFenceError();
    await deps.folderManager?.assertNoPendingMutation();
  };
  const stopProviderCliSessions = async (credentialId: string): Promise<void> => {
    const workspaceIds = sessions.runningWorkspaceIdsUsingCredential(credentialId);
    const results = await Promise.allSettled(workspaceIds.map(id => sessions.stopWhileLifecycleQueueHeld(id)));
    const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
    if (failures.length > 0) {
      throw new AggregateError(failures, "one or more workspace sessions failed to stop before provider credential revocation");
    }
  };

  // Whether the browser-facing connection is HTTPS: either the hub
  // terminates TLS itself, or a fronting proxy (tailscale serve, Caddy,
  // nginx) says so via X-Forwarded-Proto. The header can only ADD the
  // Secure attribute — a forged value on a plain-HTTP hop hardens the
  // cookie, never weakens it — so trusting it needs no proxy allowlist.
  const secureCookies = (request: Request): boolean =>
    config.tls !== null ||
    (request.headers.get("x-forwarded-proto") ?? "").toLowerCase().includes("https");

  // The gate's verdict: a presented session id — cookie or bearer, one
  // verification path — that resolves in the store (known, unrevoked,
  // unexpired) AND belongs to a user that still exists in the config.
  // Removing a user from the config (plus a restart) kills their
  // outstanding sessions even without explicit revocation.
  const authenticatedSession = (request: Request) => {
    const presented = readPresentedSession(request);
    if (!presented) return null;
    const record = sessionStore.resolve(presented.id);
    if (!record) return null;
    if (!config.users.some(user => user.name === record.user)) return null;
    return { user: record.user, sessionId: record.id, transport: presented.transport };
  };

  // CSRF: cookie-authenticated state changes need the same-origin check; a
  // bearer credential is attached explicitly by the client and cannot be
  // ridden by a cross-site page.
  const csrfOk = (request: Request, transport: "cookie" | "bearer"): boolean =>
    transport === "bearer" || isSameOriginRequest(request);

  const handleLogin = async (request: Request, server: HubServer): Promise<Response> => {
    // The validated return-to target, carried by the gate's redirect
    // (?next=…) and echoed by the form through BOTH its action and a hidden
    // field, so every branch of the POST — including the ones that answer
    // before the body is read — can honor it.
    const nextTarget = safeReturnPath(new URL(request.url).searchParams.get("next"));
    if (request.method === "GET") {
      if (authenticatedSession(request)) {
        return Response.redirect(nextTarget, 303);
      }
      return htmlResponse(loginPage({ next: formTarget(nextTarget) }));
    }
    if (request.method !== "POST") {
      return new Response("method not allowed", { status: 405, headers: NO_STORE_HEADERS });
    }
    // Where this request returns to. Seeded from the URL — the form posts to
    // /login?next=… precisely so the branches that answer before the body is
    // read still have it — and narrowed to the posted value once there is one.
    let returnTarget = nextTarget;
    // Every HTML failure renders through here. Passing the target at four
    // separate call sites is how it came to be dropped at all four; one
    // helper means a branch added later cannot quietly lose it again.
    const errorPage = (error: string, status: number, name?: string): Response =>
      htmlResponse(loginPage({ error, next: formTarget(returnTarget), name }), status);
    // JSON logins are the native-client path (no page to render, no
    // Origin header sent) — their failures answer as JSON so a client can
    // distinguish "wrong password" from transport trouble.
    const isJson = (request.headers.get("content-type") ?? "").includes("application/json");
    if (!isSameOriginRequest(request)) {
      return isJson
        ? json(403, { error: "cross-origin login rejected" }, NO_STORE_HEADERS)
        : errorPage("This sign-in came from another site, so it was refused. Open the Hub at its own address and sign in there.", 403);
    }

    const ip = clientKeyForRateLimit(
      server.requestIP?.(request)?.address ?? null,
      request.headers.get("x-forwarded-for"),
    );
    if (!limiter.allow(ip)) {
      return isJson
        ? json(429, { error: "too many attempts — wait a minute and try again" }, NO_STORE_HEADERS)
        : errorPage("Too many attempts. Wait a minute, then try again.", 429);
    }

    let name = "";
    let password = "";
    let requestedLabel: unknown;
    // Browser form flow only — native JSON logins have no page to return to.
    let postedNext: string | null = null;
    try {
      if (isJson) {
        const body = (await request.json()) as { name?: unknown; password?: unknown; deviceLabel?: unknown };
        name = typeof body.name === "string" ? body.name : "";
        password = typeof body.password === "string" ? body.password : "";
        requestedLabel = body.deviceLabel;
      } else {
        const form = await request.formData();
        name = String(form.get("name") ?? "");
        password = String(form.get("password") ?? "");
        const rawNext = form.get("next");
        postedNext = typeof rawNext === "string" && rawNext ? rawNext : null;
        // The posted value is the more specific statement of intent, so it
        // wins over the URL's — including when it fails validation, where
        // narrowing to "/" is the point rather than a fallback to something
        // the attacker did not supply.
        if (postedNext) {
          returnTarget = safeReturnPath(postedNext);
        }
      }
    } catch {
      return isJson
        ? json(400, { error: "malformed login request" }, NO_STORE_HEADERS)
        : errorPage("The sign-in could not be read. Try again.", 400);
    }

    const user = await verifyLogin(config, name, password);
    if (!user) {
      limiter.recordFailure(ip);
      // Deliberately identical for wrong password and unknown user.
      return isJson
        ? json(401, { error: "invalid credentials" }, NO_STORE_HEADERS)
        : errorPage("Wrong user name or password.", 401, name);
    }
    limiter.reset(ip);

    const record = await sessionStore.issue(
      user.name,
      sanitizeDeviceLabel(requestedLabel, request.headers.get("user-agent")),
    );
    const setCookie = formatHubCookie(record.id, new URL(request.url), { secure: secureCookies(request) });
    if (isJson) {
      // The session id doubles as the bearer credential for native
      // clients; the cookie is set too so a web view sharing the client's
      // cookie jar is signed in at once.
      return Response.json(
        { sessionId: record.id, user: user.name },
        { status: 200, headers: { "set-cookie": setCookie, ...NO_STORE_HEADERS } },
      );
    }
    return new Response(null, {
      status: 303,
      headers: {
        // Back to the page the gate bounced from, when a validated target
        // rode the form or the URL; the dashboard otherwise.
        location: returnTarget,
        "set-cookie": setCookie,
        ...NO_STORE_HEADERS,
      },
    });
  };

  // The worktree presentation facts for the state list, read WITHOUT running
  // Git: this endpoint is polled. `repositoryId` comes from the registry's
  // worktree links (a main workspace takes its children's shared identity),
  // the branch from the checkout's HEAD file, and `sourceRef` only from
  // recorded creation history. `createWorktree` marks a main checkout that
  // can host worktrees (a `.git` directory) — it is the fork entry point.
  // `availability: "missing"` marks any registration whose folder is gone,
  // a top-level one included (#504), read with one stat and no Git. A stat
  // that fails for any reason but ENOENT/ENOTDIR does not make it missing.
  const worktreeStateFacts = async (): Promise<Map<string, Record<string, unknown>>> => {
    const facts = new Map<string, Record<string, unknown>>();
    const service = deps.worktrees;
    if (!service) return facts;
    const entries = registry.list();
    const familyRepository = new Map<string, string>();
    for (const entry of entries) {
      if (entry.worktree) familyRepository.set(entry.worktree.parentWorkspaceId, entry.worktree.repositoryId);
    }
    await Promise.all(entries.map(async entry => {
      const head = await readCheckoutHead(entry.path);
      const link = entry.worktree;
      const repositoryId = link?.repositoryId ?? familyRepository.get(entry.id);
      const fact: Record<string, unknown> = {
        ...(repositoryId === undefined ? {} : { repositoryId }),
        ...(head.kind === "branch" ? { branch: head.branch } : {}),
        ...(head.kind === "detached" ? { detached: true } : {}),
      };
      if (link) {
        fact.parentId = link.parentWorkspaceId;
        fact.ownership = await service.registeredOwnership(entry.id);
        // The branch is only ever HEAD's: a detached or unreadable HEAD
        // reports none, and the registration's name (the branch it was
        // registered on) stays its display name, never a branch fact.
        // Creation history is still found by that name.
        const origin = await service.branchOrigin(link.repositoryId, head.kind === "branch" ? head.branch : entry.displayName);
        if (origin !== undefined) fact.sourceRef = origin;
        const availability = await service.registeredAvailability(entry.id);
        if (availability !== "present") fact.availability = availability;
      } else {
        const gitLink = await checkoutGitLink(entry.path);
        if (gitLink === "directory") fact.createWorktree = true;
        // Only a folder established to be gone (ENOENT/ENOTDIR) is missing.
        // One the Hub cannot stat stays as listed, as an unreadable linked
        // worktree does: absence was never established.
        else if (gitLink === "none" && await folderPresence(entry.path, { follow: true }) === "missing") {
          fact.availability = "missing";
        }
      }
      facts.set(entry.id, fact);
    }));
    return facts;
  };

  const hubState = async (): Promise<Response> => {
    const worktreeFacts = await worktreeStateFacts();
    const credentialState = deps.credentialApi?.metadata.snapshot();
    const credentialNames = new Map(credentialState?.credentials.map(credential => [credential.id, credential.name]));
    const workspaces = await Promise.all(
      registry.list().map(async entry => {
        const running = sessions.get(entry.id);
        let shells: Pick<TerminalSessionInfo, "attached" | "label">[] | undefined;
        if (running) {
          try {
            const url = running.link.url(SESSION_TERMINAL_SESSIONS_PATH);
            // Bounded: a wedged child that accepts but never answers must
            // degrade to an omitted summary, not hang the whole dashboard
            // state endpoint. Two seconds is generous for a loopback call.
            const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
            if (response.ok) {
              const payload = (await response.json()) as { sessions?: TerminalSessionInfo[] };
              shells = (payload.sessions ?? []).map(({ attached, label }) => ({ attached, label }));
            }
          } catch {
            // Shell summary is best-effort decoration.
          }
        }
        const authentication = new Set<string>();
        const signing = new Set<string>();
        for (const assignment of credentialState?.assignments ?? []) {
          if (assignment.workspaceId !== entry.id) continue;
          const name = credentialNames.get(assignment.credentialId);
          if (name) (assignment.role === "authentication" ? authentication : signing).add(name);
        }
        return {
          id: entry.id,
          displayName: entry.displayName,
          path: entry.path,
          backend: entry.backend,
          running: running !== undefined,
          // Present only when true: what the activity topic says about the
          // running workspace's agent, for the dashboard's rows.
          ...(running !== undefined ? deps.liveBroker?.agentState(entry.id) : undefined),
          credentialRestartRequired: sessions.credentialRestartRequired(entry.id),
          // A linked worktree's OWN assignment rows — normally none. Its
          // effective credentials are its parent's, inherited live through
          // `parentId` (credential-context's policyWorkspaceId); they are
          // deliberately NOT substituted here, so this field never claims
          // the child holds assignments it does not, and clients show the
          // inherited policy by reading the parent named in `parentId`.
          credentialAssignments: {
            authentication: [...authentication],
            signing: [...signing],
          },
          ...(worktreeFacts.get(entry.id) ?? {}),
          // The local-process backend always spawns this build's binary, so
          // every child speaks this constant. A backend that runs children
          // of other builds (the deferred container backend) must report
          // the child's own revision here instead of the hub's.
          workspaceApiRevision: WORKSPACE_API_REVISION,
          shells,
        };
      }),
    );
    const compatibility: HubApiCompatibility = {
      hubApiRevision: HUB_API_REVISION,
      workspaceApiRevision: WORKSPACE_API_REVISION,
    };
    const workspaceDefaults = await workspaceDefaultsState();
    return json(200, {
      version: formatBuildIdentifier(BUILD),
      ...compatibility,
      workspaces,
      ...(workspaceDefaults === undefined ? {} : { workspaceDefaults }),
      // Present only when this Hub serves worktree operations: the switcher
      // and dashboard read `worktreeApi`'s presence to mount their worktree
      // affordances. Its value is the published JSON family, not a page —
      // no server-rendered worktree URL is published here.
      ...(deps.worktrees === undefined ? {} : { worktreeApi: WORKTREE_API_PATH }),
    });
  };

  // The configured/effective default workspace parent, shaped for clients:
  // the saved value stays visible while unavailable so Settings can repair it.
  const workspaceDefaultsState = async () => {
    if (!deps.preferences) return undefined;
    const state = await deps.preferences.resolveDefaultWorkspaceParent();
    return {
      configured: state.configured,
      configuredAvailable: state.configuredAvailable,
      effective: state.effective,
    };
  };

  // GET /api/hub/browse?path=<abs> — one level of the hub host's directory
  // tree, for the dashboard's Add Folder drill-down (and the desktop's
  // clone-destination picker). Directories only, dot-directories hidden,
  // symlinks not followed (a symlinked dirent is not a directory dirent).
  // Filesystem visibility here is within the documented trust model: hub
  // users already hold shell access through the embedded terminal.
  const browse = async (url: URL): Promise<Response> => {
    // Pathless browsing starts from the effective default workspace parent
    // (the configured one while usable, the daemon user's home otherwise).
    // An explicit path is never constrained to that subtree.
    const requested = url.searchParams.get("path")
      ?? (await deps.preferences?.resolveDefaultWorkspaceParent())?.effective
      ?? os.homedir();
    if (!path.isAbsolute(requested)) {
      return json(400, { error: "Enter the folder's full path, such as /srv/projects." });
    }
    let resolved = path.resolve(requested);
    let dirents;
    try {
      resolved = await fs.realpath(resolved);
      dirents = await fs.readdir(resolved, { withFileTypes: true });
    } catch (error) {
      // Missing or refused, as the folder routes tell apart too. A folder
      // hidden behind an unreadable one is "may not read", never "missing".
      const code = (error as NodeJS.ErrnoException).code;
      const reason = code === "ENOENT" || code === "ENOTDIR"
        ? "This folder does not exist"
        : code === "EACCES" || code === "EPERM"
          ? "UatuCode may not read this folder"
          : "This folder could not be read";
      return json(404, { error: `${reason}: ${path.resolve(requested)}` });
    }
    const dirs = await Promise.all(
      dirents
        .filter(dirent => dirent.isDirectory() && !dirent.name.startsWith("."))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(async dirent => {
          const folder = path.join(resolved, dirent.name);
          // A repository root carries .git — a directory normally, a file
          // for linked worktrees. Decoration only; registration re-probes.
          const git = await fs
            .stat(path.join(folder, ".git"))
            .then(() => true)
            .catch(() => false);
          const registered = registry.byPath(folder);
          return {
            name: dirent.name,
            git,
            registeredId: registered?.id ?? null,
            // Lifecycle-aware registration data: the browser row can offer
            // Add workspace / Start / Open without a second round trip.
            displayName: registered?.displayName ?? null,
            running: registered !== undefined && sessions.isRunning(registered.id),
          };
        }),
    );
    const parent = path.dirname(resolved);
    return json(200, { path: resolved, parent: parent === resolved ? null : parent, dirs });
  };

  // Folder-state failures answer with the manager's own code, whatever
  // route observed them; anything that is not a FolderManagerError never
  // carries a caller-actionable message and stays a Hub-internal 500.
  const folderError = (error: unknown): Response => {
    if (!(error instanceof FolderManagerError)) {
      return json(500, { error: "folder operation failed" }, NO_STORE_HEADERS);
    }
    const status = error.code === "invalid-input"
      ? 400
      : error.code === "permission-denied"
        ? 403
        : error.code === "not-found"
          ? 404
          : error.code === "conflict" || error.code === "not-empty"
            ? 409
            : 500;
    return json(status, { error: error.message }, NO_STORE_HEADERS);
  };

  // POST /api/hub/workspaces {path, init?} — registers any absolute folder
  // path. The git preflight mirrors the desktop launcher's rules: a
  // definitive not-a-repository answer yields a 409 {needsInit:true} the
  // client turns into a confirmation; confirming re-posts with init:true.
  // Declining posts nothing — no registration. An indeterminate probe skips
  // the offer and serves; the CLI's own preflight reports (and --force is
  // never passed).
  // body.start === false registers without starting a session — the
  // desktop's one-time recents import needs registered-but-stopped entries.
  const createWorkspace = async (request: Request): Promise<Response> => {
    let body: { path?: unknown; init?: unknown; start?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return json(400, { error: "invalid JSON body" });
    }
    const requested = typeof body.path === "string" ? body.path : "";
    if (requested === "" || !path.isAbsolute(requested)) {
      return json(400, { error: "an absolute folder path is required" });
    }
    const requestedFolder = path.resolve(requested);
    let folder = requestedFolder;
    let isDirectory = false;
    try {
      folder = await fs.realpath(requestedFolder);
      isDirectory = (await fs.stat(folder)).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) {
      return json(404, { error: `no such folder: ${folder}` });
    }
    // Compatibility shorthand: when the onboarding coordinator is wired
    // (the real hub assembly), the legacy operation adapts into it with a
    // basename-derived display name and no initial assignments, keeping its
    // historical start-by-default behavior and failed-start rollback.
    if (deps.onboarding) {
      let result;
      try {
        result = await deps.onboarding.configureExisting({
          path: folder,
          displayName: defaultWorkspaceDisplayName(folder),
          init: body.init === true,
          start: false,
        });
      } catch (error) {
        if (error instanceof OnboardingError) {
          if (error.committedEntry) {
            // Same reasoning as onboardingErrorResponse, in the legacy
            // shape: the registration fully committed and only the journal
            // failed to clear, so a 500 would falsely say nothing happened
            // while retries are fenced by the pending journal. The commit
            // raises this before it reaches the start step, so no session
            // was spawned and none is spawned now — a start requested here
            // is left to the client to retry after recovery.
            return json(200, { id: error.committedEntry.id, running: false, recoveryRequired: error.message });
          }
          if (error.code === "needs-init") return json(409, { needsInit: true, error: `${folder} is not a git repository` });
          if (error.code === "not-found") return json(404, { error: `no such folder: ${folder}` });
          if (error.code === "conflict") return json(409, { error: error.message });
          if (error.code === "invalid-input") return json(400, { error: error.message });
          // The admission fence refuses before any commit — a pending
          // recovery journal is a caller-actionable conflict here, like the
          // session-start and assignment fences, not a Hub-internal failure.
          if (error.code === "recovery-pending") return json(409, { error: error.message });
          return json(500, { error: error.message });
        }
        return json(500, { error: error instanceof Error ? error.message : String(error) });
      }
      const { entry, created } = result;
      if (body.start === false) {
        return json(200, { id: entry.id, running: false });
      }
      try {
        await sessions.start(entry.id, created ? async () => {
          if (!(await registry.remove(entry.id))) throw new Error(`workspace registration was not removed: ${entry.id}`);
          await deps.credentialApi?.metadata.removeWorkspaceAssignments(entry.id);
        } : undefined);
      } catch (error) {
        // A folder that fails to serve is not left registered — mirroring the
        // launcher rule that a declined/failed folder leaves no trace.
        return json(500, { error: error instanceof Error ? error.message : String(error) });
      }
      return json(200, { id: entry.id });
    }
    const reservation = cloneJobs.reserveTarget(folder);
    if (!reservation) {
      return json(409, { error: `folder is currently being cloned: ${folder}` });
    }
    try {
      // Registration is a registered-state mutation and is fenced by the
      // folder-mutation journal exactly as create/rename/remove are. A
      // journal that outlived its mutation is the only record tying a
      // moved-or-removed directory back to its old registration, and
      // startup recovery restores that entry at its journaled path: minting
      // a fresh id for the same directory here would make the restore
      // collide, leaving the Hub unstartable without manual state repair.
      // Checked under the reservation, so no mutation of this folder can be
      // journaling concurrently, and failing closed — an uninspectable
      // journal is treated as pending.
      try {
        await deps.folderManager?.assertNoPendingMutation();
      } catch (error) {
        return folderError(error);
      }

      // The canonicalization above ran before the lease, so a folder
      // rename can have completed in between — the lease would then cover
      // a stale path and the git probe treats a missing directory as
      // indeterminate, persisting a dead registration. Re-checked under
      // the lease, no further rename can move the folder.
      try {
        if ((await fs.realpath(folder)) !== folder) {
          return json(409, { error: `folder moved during registration: ${folder}` });
        }
      } catch {
        return json(404, { error: `no such folder: ${folder}` });
      }
      const gitCommand = deps.gitCommand?.() ?? "git";
      const probe = await probeGitRepository(folder, gitCommand);
      if (probe.kind === "not-a-repository") {
        if (body.init !== true) {
          return json(409, { needsInit: true, error: `${folder} is not a git repository` });
        }
        const initialized = await gitInit(folder, gitCommand);
        if (!initialized.ok) {
          return json(500, { error: `git init failed: ${initialized.error}` });
        }
      }

      // Legacy registrations can persist alias spellings of this folder;
      // reconciled first, the exact-path lookup inside registerWithStatus
      // finds them instead of minting a duplicate id for the same repo.
      try {
        await reconcileRegisteredAliasPaths(registry);
      } catch (error) {
        const status = error instanceof FolderManagerError
          ? error.code === "permission-denied" ? 403 : error.code === "conflict" ? 409 : 500
          : 500;
        return json(status, { error: error instanceof Error ? error.message : String(error) });
      }
      const { entry, created } = await registry.registerWithStatus(folder);
      if (body.start === false) {
        return json(200, { id: entry.id, running: false });
      }
      try {
        await sessions.start(entry.id, created ? async () => {
          if (!(await registry.remove(entry.id))) throw new Error(`workspace registration was not removed: ${entry.id}`);
          await deps.credentialApi?.metadata.removeWorkspaceAssignments(entry.id);
        } : undefined);
      } catch (error) {
        // A folder that fails to serve is not left registered — mirroring the
        // launcher rule that a declined/failed folder leaves no trace. The
        // journal fence inside the start is the exception: a mutation that
        // journalled after the check above refuses before anything spawns
        // and must not itself unregister while recovery is pending, so the
        // registration stays and the start is retried after recovery.
        if (error instanceof FolderManagerError) return folderError(error);
        return json(500, { error: error instanceof Error ? error.message : String(error) });
      }
      return json(200, { id: entry.id });
    } finally {
      reservation.release();
    }
  };

  // Maps coordinator failures onto documented actionable responses:
  // validation 400, missing folder 404, conflicts/init-confirmation/
  // credential incompatibility 409, git and internal failures 500. A
  // retained initialized repository is always identified for retry.
  const onboardingErrorResponse = (error: unknown): Response => {
    if (error instanceof OnboardingError) {
      if (error.committedEntry) {
        // The configuration fully committed; only the journal failed to
        // clear. A 500 would read as "nothing happened" while retries are
        // fenced by the pending recovery journal — report the preserved
        // stopped workspace instead. startError stays reserved for an
        // explicitly requested start; the recovery requirement travels in
        // its own field.
        return json(200, {
          ...onboardingSuccess({ entry: error.committedEntry, started: false, startError: null }),
          recoveryRequired: error.message,
        }, NO_STORE_HEADERS);
      }
      const body: Record<string, unknown> = { error: error.message };
      if (error.retainedPath !== undefined) body.retainedPath = error.retainedPath;
      if (error.code === "needs-init") return json(409, { needsInit: true, ...body }, NO_STORE_HEADERS);
      const status = error.code === "invalid-input" ? 400
        : error.code === "not-found" ? 404
        : error.code === "conflict" || error.code === "credential" || error.code === "recovery-pending" ? 409
        : 500;
      return json(status, body, NO_STORE_HEADERS);
    }
    return json(500, { error: error instanceof Error ? error.message : String(error) }, NO_STORE_HEADERS);
  };

  // Closed success payload shared by configure and create: the committed
  // workspace plus explicit start outcome. startError is non-null exactly
  // when an explicitly requested start failed after the configuration
  // committed — the workspace is preserved stopped for retry.
  const onboardingSuccess = (result: {
    entry: { id: string; displayName: string; path: string; backend: string };
    started: boolean;
    startError: string | null;
  }) => ({
    workspace: {
      id: result.entry.id,
      displayName: result.entry.displayName,
      path: result.entry.path,
      backend: result.entry.backend,
      running: result.started,
    },
    started: result.started,
    startError: result.startError,
  });

  // POST /api/hub/workspaces/configure — register an existing folder with a
  // display name, credential selections, and explicit start intent.
  const configureWorkspace = async (request: Request): Promise<Response> => {
    if (!deps.onboarding) return json(503, { error: "workspace onboarding is unavailable" }, NO_STORE_HEADERS);
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json(400, { error: "invalid JSON body" }, NO_STORE_HEADERS);
    }
    try {
      const result = await deps.onboarding.configureExisting(body);
      if (result.alreadyRegistered) {
        return json(409, { error: `folder is already a registered workspace: ${result.entry.path}` }, NO_STORE_HEADERS);
      }
      return json(200, onboardingSuccess(result), NO_STORE_HEADERS);
    } catch (error) {
      return onboardingErrorResponse(error);
    }
  };

  // POST /api/hub/workspaces/create — create a new child Git repository
  // under a parent and register it configured and stopped.
  const createConfiguredWorkspace = async (request: Request): Promise<Response> => {
    if (!deps.onboarding) return json(503, { error: "workspace onboarding is unavailable" }, NO_STORE_HEADERS);
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json(400, { error: "invalid JSON body" }, NO_STORE_HEADERS);
    }
    try {
      return json(200, onboardingSuccess(await deps.onboarding.createWorkspace(body)), NO_STORE_HEADERS);
    } catch (error) {
      return onboardingErrorResponse(error);
    }
  };

  // POST /api/hub/workspaces/<id>/display-name — rename the workspace label
  // only. Valid while running or stopped; never touches the session, path,
  // stable id, or assignments.
  const updateWorkspaceDisplayName = async (request: Request, workspaceId: string): Promise<Response> => {
    let body: Record<string, unknown>;
    try {
      body = closedJsonObject(await request.json(), ["displayName"]);
    } catch {
      return json(400, { error: "invalid JSON body or unknown field" }, NO_STORE_HEADERS);
    }
    // Validation happens here so the update call can only fail on
    // persistence — a 400 is a request correction, a 500 is retryable.
    let displayName: string;
    try {
      displayName = validateWorkspaceDisplayName(body.displayName);
    } catch (error) {
      return json(400, { error: error instanceof Error ? error.message : String(error) }, NO_STORE_HEADERS);
    }
    if (!registry.byId(workspaceId)) {
      return json(404, { error: `unknown workspace: ${workspaceId}` }, NO_STORE_HEADERS);
    }
    try {
      // The display name lives in the registry entry, so it is fenced by
      // the recovery journals exactly as the other registered-state
      // mutations are. A registered rename or removal that outlived its
      // mutation journalled whole entries — display name included — and
      // recovery restores them verbatim: renaming now would report success
      // and then be silently reverted to the journalled label at the next
      // restart, with nothing left to tell the user their rename was lost.
      // Fails closed, so an uninspectable journal is treated as pending.
      //
      // The check runs INSIDE this workspace's lifecycle operation, not
      // before it. Registered renames and removals journal from within
      // their runWithSessionsStopped callback, which holds the lifecycle
      // queue of every affected workspace — this one included, since the
      // journalled entries are exactly the registrations at or below the
      // mutated folder. Under the queue no mutation of this workspace can
      // be mid-journal, while one that already finished (including a
      // rename that failed its rollback) has left its record on disk where
      // this check sees it. A check before the queue would instead admit
      // the rename and let a folder mutation reserve the workspace,
      // journal, and release the queue before the update lands. Holding
      // the queue costs one registry save; nothing here starts or stops a
      // session, so a running workspace is renamed without interruption.
      const updated = await sessions.runExclusive(workspaceId, async () => {
        await deps.folderManager?.assertNoPendingMutation();
        return registry.updateDisplayName(workspaceId, displayName);
      });
      if (!updated) return json(404, { error: `unknown workspace: ${workspaceId}` }, NO_STORE_HEADERS);
      return json(200, {
        workspace: {
          id: updated.id,
          displayName: updated.displayName,
          path: updated.path,
          backend: updated.backend,
          running: sessions.isRunning(updated.id),
        },
      }, NO_STORE_HEADERS);
    } catch (error) {
      if (error instanceof FolderManagerError) return folderError(error);
      return json(500, { error: "workspace display name could not be persisted" }, NO_STORE_HEADERS);
    }
  };

  // POST /api/hub/settings/workspace-defaults — configure or clear (null)
  // the Hub-wide default workspace parent.
  const updateWorkspaceDefaults = async (request: Request): Promise<Response> => {
    if (!deps.preferences) return json(503, { error: "workspace defaults are unavailable" }, NO_STORE_HEADERS);
    let body: Record<string, unknown>;
    try {
      body = closedJsonObject(await request.json(), ["defaultWorkspaceParent"]);
    } catch {
      return json(400, { error: "invalid JSON body or unknown field" }, NO_STORE_HEADERS);
    }
    try {
      if (body.defaultWorkspaceParent === null) {
        await deps.preferences.clearDefaultWorkspaceParent();
      } else {
        await deps.preferences.setDefaultWorkspaceParent(body.defaultWorkspaceParent);
      }
    } catch (error) {
      const invalid = error instanceof HubPreferencesError && error.code === "invalid-input";
      return json(invalid ? 400 : 500, { error: error instanceof Error ? error.message : String(error) }, NO_STORE_HEADERS);
    }
    return json(200, await workspaceDefaultsState(), NO_STORE_HEADERS);
  };

  // A clone is a user-owned, addressable job: creation returns immediately;
  // output is replayable SSE; input and cancellation are POST mutations.
  const createCloneJob = async (request: Request, owner: string): Promise<Response> => {
    let body: Record<string, unknown>;
    try {
      body = closedJsonObject(await request.json(), [
        "url", "dest", "folderName", "credentialId", "retainAssignment",
        "displayName", "retainedAuthentication", "signing", "start",
      ]);
    } catch {
      return json(400, { error: "invalid JSON body or unknown field" });
    }
    const url = typeof body.url === "string" ? body.url.trim() : "";
    if (url === "" || cloneTargetName(url) === null) {
      return json(400, { error: "a git clone URL is required", field: "url" });
    }
    const dest = typeof body.dest === "string" ? body.dest : "";
    if (dest === "" || !path.isAbsolute(dest)) {
      return json(400, { error: "an absolute destination directory is required" });
    }
    const requestedFolderName = typeof body.folderName === "string" ? body.folderName.trim() : "";
    if (requestedFolderName !== "" && !validCloneFolderName(requestedFolderName)) {
      return json(400, { error: "checkout folder name must be a single folder name", field: "folderName" });
    }
    if (!(await cloneSourceCanExist(url, path.resolve(dest)))) {
      return json(400, { error: "This is not a Git address, and no repository was found on this machine under that name. Use an https or ssh address, or a folder's path.", field: "url" });
    }
    if (body.credentialId !== undefined && (typeof body.credentialId !== "string" || body.credentialId.trim() === "")) {
      return json(400, { error: "credentialId must be a non-empty string" });
    }
    if (body.retainAssignment !== undefined && typeof body.retainAssignment !== "boolean") {
      return json(400, { error: "retainAssignment must be a boolean" });
    }
    if (body.start !== undefined && typeof body.start !== "boolean") {
      return json(400, { error: "start must be a boolean" });
    }
    // The workspace display name is independent of the checkout folder name;
    // omitted, it defaults from the checkout folder at registration time.
    let workspaceDisplayName: string | undefined;
    if (body.displayName !== undefined) {
      try {
        workspaceDisplayName = validateWorkspaceDisplayName(body.displayName);
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : String(error) });
      }
    }
    // Retained workspace authentication is a separate explicit choice from
    // the clone identity; the legacy retainAssignment flag maps onto it.
    let retainedAuthentication: Array<{ credentialId: string; host: string }>;
    try {
      retainedAuthentication = parseRetainedAuthentication(body.retainedAuthentication);
    } catch (error) {
      return json(400, { error: error instanceof Error ? error.message : String(error) });
    }
    if (body.signing !== undefined && body.signing !== null && (typeof body.signing !== "string" || body.signing === "")) {
      return json(400, { error: "signing must be a credential id" });
    }
    const signing = typeof body.signing === "string" ? body.signing : null;
    const credentialId = typeof body.credentialId === "string" ? body.credentialId : undefined;
    if (body.retainAssignment === true && !credentialId) {
      return json(400, { error: "retainAssignment requires credentialId" });
    }
    // Preflight the retained selections against the catalog so an invalid
    // choice fails before a potentially long clone rather than after it.
    if (deps.credentialApi && (retainedAuthentication.length > 0 || signing !== null)) {
      try {
        resolveOnboardingAssignments("preflight", { authentication: retainedAuthentication, signing }, deps.credentialApi.metadata.snapshot());
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : String(error) });
      }
    }
    try {
      const credential = await cloneJobs.resolveCredential(url, credentialId);
      // A clone-only host (a valid OpenSSH alias, say) can never back an
      // assignment; rejecting retention here beats cloning fully and then
      // rolling the registration back over an assign the metadata parser
      // was always going to refuse.
      let retainedHost: string | undefined;
      if (body.retainAssignment === true && credential) {
        try {
          retainedHost = normalizeProviderHost(credential.host);
        } catch {
          throw new Error(`selected credential cannot retain an assignment for this clone host: ${credential.host}`);
        }
      }
      // Legacy retention flag: retain the clone identity as the workspace
      // authentication default for its host — still an explicit request,
      // never an implicit consequence of selecting a clone credential. The
      // merge compares normalized hosts: the identical selection dedupes,
      // and a different credential for the same logical host is a request
      // conflict surfaced now — either variant slipping through would fail
      // only after the clone completed, leaving the checkout unregistered.
      // Decided here, with the other request validation: it reads the
      // request fields and the credential metadata just resolved, and
      // nothing the reservation or the journal fence protects — no registry,
      // no disk. So it is settled before the target is reserved and long
      // before the mkdir below, and a conflicting request cannot leave the
      // destination hierarchy it named behind on disk.
      const retained = [...retainedAuthentication];
      if (retainedHost !== undefined && credential && deps.onboarding) {
        const sameHost = retained.find(selection => {
          try {
            return normalizeProviderHost(selection.host) === retainedHost;
          } catch {
            return selection.host === retainedHost;
          }
        });
        if (sameHost && sameHost.credentialId !== credential.credentialId) {
          return json(400, { error: `retainAssignment conflicts with a retainedAuthentication selection for host: ${retainedHost}` });
        }
        if (!sameHost) {
          retained.push({ credentialId: credential.credentialId, host: retainedHost });
        }
      }
      const resolvedDest = path.resolve(dest);
      // Nothing on disk may change before a fence that runs under a
      // reservation overlapping the path being changed — and the mkdir
      // below is such a change: recreating a directory a pending removal
      // journal expects to be absent makes startup recovery validate
      // identity against an unrelated folder, leaving the Hub unstartable.
      // So the target is predicted, reserved, and fenced before anything is
      // created. Predicting it means canonicalizing without touching disk
      // (realpath needs an existing path, hence the walk up to the nearest
      // existing ancestor): folder mutations reserve canonical spellings, so
      // only a canonical reservation is guaranteed to overlap theirs.
      const target = await canonicalizeAbsentPath(
        path.join(resolvedDest, requestedFolderName || cloneTargetName(url)!),
      );
      // Both checks below decide whether this clone may populate the target,
      // and a folder mutation completing after them would void that verdict:
      // a create can leave an empty directory here, a rename can move a
      // registered workspace onto it, and the clone would then fill a folder
      // it never inspected — reusing that workspace's stable id and
      // metadata. Folder mutations reserve every path they touch (ancestors
      // included, since reservations overlap), so the reservation is taken
      // first and handed to the job: no mutation can slip between the
      // verdict and the clone.
      const reservation = cloneJobs.reserveTarget(target);
      if (!reservation) {
        return json(409, { error: `clone target is already reserved: ${target}` });
      }
      let job: { jobId: string } | undefined;
      try {
        // A clone populates a directory and registers it, so it is fenced by
        // the folder-mutation journal exactly as registration is. A journal
        // that outlived its mutation is the only record tying a moved-or-
        // removed directory back to its old registration, and startup
        // recovery validates identity at the journaled paths: creating a
        // directory where recovery expects a removed folder — or minting a
        // fresh id for one it must restore an older entry onto — leaves the
        // Hub unstartable without manual state repair. Checked before the
        // reconciliation and claim checks below, since a pending journal
        // means the registry those checks read is exactly what recovery may
        // still rewrite; before the mkdir below, so a journaled destination
        // is refused while it is still absent; and under the reservation, so
        // no folder mutation of this target can be journaling concurrently.
        // Fails closed: an uninspectable journal is treated as pending.
        try {
          await deps.folderManager?.assertNoPendingMutation();
        } catch (error) {
          return folderError(error);
        }

        // Legacy registrations can persist alias spellings of the target, of
        // a folder beneath it, or of one of its ancestors; reconciled first,
        // the claim checks below see them at the canonical paths this clone
        // would populate or recreate. Reconciliation only rewrites how a
        // registration spells its path — a registered directory that vanished
        // stays registered, at the canonical spelling of its recorded path —
        // so it never hides the stale claims those checks look for. It reads
        // the registry and realpaths existing ancestors, touching nothing on
        // disk, and so runs before the mkdir below.
        let collided: string[];
        try {
          collided = await reconcileRegisteredAliasPaths(registry);
        } catch (error) {
          return folderError(error);
        }
        if (collided.some(canonical => pathsOverlap(canonical, target))) {
          return json(409, { error: "folder has duplicate alias registrations that require manual cleanup" });
        }
        // A registered workspace whose directory is missing keeps its
        // registration deliberately, and that claim covers the whole
        // subtree: cloning into an absent /src/repo that still holds a
        // registered /src/repo/sub would hand that stable workspace id —
        // with its personal state and credential assignments — unrelated
        // cloned content. Rejected at or below the target, as the folder
        // create and rename paths already do.
        const claimed = registry.atOrBelow(target);
        if (claimed.length > 0) {
          return json(409, { error: `workspace is already registered: ${claimed[0]!.path}` });
        }
        // The claim above sees only the target's subtree, but the recursive
        // mkdir below reaches further up: it recreates every missing ancestor
        // of the target too. An ancestor whose directory vanished keeps its
        // registration just as deliberately, so resurrecting it and cloning
        // underneath would point that stable id — with its personal state and
        // credential assignments — at a hierarchy this clone just made.
        // Refused while the ancestor is still absent, which is also the only
        // way the refusal can leave it that way. Scoped to ancestors that are
        // actually missing: an existing registered ancestor is untouched by
        // the mkdir and keeps meaning what it always did, so cloning into a
        // live workspace's folder stays allowed, exactly as creating a folder
        // there does. Under the reservation, which overlaps every ancestor,
        // so no folder mutation can create or move one between here and the
        // mkdir.
        for (const entry of registry.list()) {
          const ancestor = normalizeAbsolutePath(entry.path);
          if (!isPathAtOrBelow(target, ancestor)) continue;
          if (await fs.stat(ancestor).then(() => true).catch(() => false)) continue;
          return json(409, { error: `workspace is registered at a missing ancestor: ${ancestor}` });
        }

        // realpath needs the destination to exist, so the clone creates it —
        // the first filesystem change, and only now that the fence and the
        // claim checks have passed under the reservation. The prediction
        // above holds unless the hierarchy changed under us: a symlink
        // planted between the two would put the real target outside the
        // reservation just taken. Refused rather than chased.
        await fs.mkdir(resolvedDest, { recursive: true });
        const created = path.join(await fs.realpath(resolvedDest), requestedFolderName || cloneTargetName(url)!);
        if (normalizeAbsolutePath(created) !== target) {
          return json(409, { error: `clone destination changed while it was being prepared: ${resolvedDest}` });
        }
        if (await fs.stat(target).then(() => true).catch(() => false)) {
          return json(409, { error: `target already exists: ${target}` });
        }
        job = cloneJobs.create(owner, url, target, {
          credential,
          retainAssignment: body.retainAssignment === true,
          displayName: workspaceDisplayName,
          retainedAuthentication: retained,
          signing,
          start: body.start === true,
          reservation,
        });
        return json(202, job);
      } finally {
        if (!job) reservation.release();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const requestError = /credential|clone URL|SSH or HTTPS/.test(message);
      const conflict = /already reserved|locked|disabled|unavailable/.test(message);
      return json(conflict ? 409 : requestError ? 400 : 500, { error: message });
    }
  };

  const cloneEvents = (request: Request, owner: string, jobId: string): Response => {
    if (!cloneJobs.has(owner, jobId)) return json(404, { error: "clone job not found" });
    const afterEventId = Number.parseInt(request.headers.get("last-event-id") ?? "0", 10);
    let unsubscribe: (() => void) | undefined;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (event: CloneJobEvent) => {
          try {
            controller.enqueue(encoder.encode(
              `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`,
            ));
            if (event.type === "result") controller.close();
          } catch {
            unsubscribe?.();
          }
        };
        unsubscribe = cloneJobs.subscribe(
          owner,
          jobId,
          Number.isFinite(afterEventId) ? afterEventId : 0,
          send,
        ) ?? undefined;
      },
      cancel() {
        unsubscribe?.();
      },
    });
    return new Response(body, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      },
    });
  };

  // One workspace start, with the recovery fences that must run before a
  // child can spawn. Shared by POST /api/hub/sessions/<id>/start and the
  // worktree flow's Open action, so neither of them can drift from the
  // other's safety checks.
  const startWorkspaceSession = async (workspaceId: string): Promise<{ ok: true } | { ok: false; response: Response }> => {
    // A pending onboarding journal can cover a partially configured
    // registration (an assignment commit whose rollback also failed);
    // starting it would project the previous or empty assignment set.
    // Frozen until recovery, like assignment mutations and folder changes.
    if (deps.onboarding && await deps.onboarding.hasPendingRecovery()) {
      return { ok: false, response: json(409, { error: "a pending onboarding requires Hub recovery before session starts" }, NO_STORE_HEADERS) };
    }
    // A pending folder mutation freezes starts for the mirror-image reason:
    // a registered rename or removal whose filesystem and registry halves
    // diverged leaves the registry pointing at the journaled source path.
    // Starting now either fails against a directory that is gone or — if
    // something recreated that path — serves the workspace from unrelated
    // content. Failing closed on an uninspectable journal, as the mutation
    // routes do.
    try {
      await deps.folderManager?.assertNoPendingMutation();
    } catch (error) {
      return { ok: false, response: folderError(error) };
    }
    try {
      // Starting is fenced by the folder-mutation journal from inside the
      // workspace's lifecycle operation (see SessionManager.start): a
      // journal that outlived its mutation means the registry may still
      // point at a path recovery has to move or restore, and a child
      // spawned there would carry this workspace's credentials and personal
      // identity into unrelated content. The refusal arrives as a
      // FolderManagerError and answers 409.
      await sessions.start(workspaceId);
      return { ok: true };
    } catch (error) {
      if (error instanceof FolderManagerError) return { ok: false, response: folderError(error) };
      // A worktree whose checkout is missing or replaced is refused before
      // any spawn; the sanitized reason is the answer.
      if (error instanceof WorktreeOperationError) return { ok: false, response: json(409, { error: error.detail.message }) };
      return { ok: false, response: json(500, { error: error instanceof Error ? error.message : String(error) }) };
    }
  };

  const worktreeService = deps.worktrees;

  // The Hub's whole worktree surface: one published JSON family, rendered by
  // src/shell/worktree-dialog.ts in both the workspace switcher and the
  // dashboard. The retired server-rendered `/worktrees` flow had a second
  // dependency object here; there is only this one now.
  const worktreeApi = worktreeService === undefined ? undefined : createWorktreeApi({
    service: worktreeService,
    registry,
    async inventory(sourceWorkspaceId, reason) {
      return (await worktreeReconciler?.request(sourceWorkspaceId, reason)) ?? worktreeService.inventory(sourceWorkspaceId);
    },
    changed(sourceWorkspaceId, also = []) {
      liveBroker.publishWorktrees([...worktreeService.familyOf(sourceWorkspaceId), ...also]);
      void worktreeReconciler?.rebaseline(sourceWorkspaceId).catch(() => undefined);
    },
    async startWorkspace(workspaceId): Promise<WorktreeStartOutcome> {
      const outcome = await startWorkspaceSession(workspaceId);
      if (outcome.ok) return { ok: true };
      const body = await outcome.response.clone().json().catch(() => ({})) as { error?: string };
      return { ok: false, message: body.error ?? "The workspace could not be started." };
    },
  });

  const mutateFolder = async (
    request: Request,
    operation: "create" | "rename" | "remove",
  ): Promise<Response> => {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json(400, { error: "invalid JSON body" }, NO_STORE_HEADERS);
    }
    try {
      if (operation === "create") {
        return json(200, await deps.folderManager!.create(body), NO_STORE_HEADERS);
      }
      const result = operation === "rename"
        ? await deps.folderManager!.rename(body)
        : await deps.folderManager!.remove(body);
      if (result.status === "needs-stop") {
        return json(409, {
          error: "affected workspace sessions must be stopped",
          needsStop: true,
          workspaceIds: result.workspaceIds,
        }, NO_STORE_HEADERS);
      }
      return json(200, result.value, NO_STORE_HEADERS);
    } catch (error) {
      return folderError(error);
    }
  };

  return async (request: Request, server: HubServer): Promise<Response | undefined> => {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // Un-gated: the login flow and the dashboard's static assets.
    if (pathname === "/push-worker.js" || pathname === "/hub-assets/notifications.js") {
      return new Response(Bun.file(pathname === "/push-worker.js" ? pushWorkerAsset : notificationClientAsset), {
        headers: { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-cache", "service-worker-allowed": "/" },
      });
    }
    if (pathname === "/login") {
      return handleLogin(request, server);
    }
    if (pathname === "/logout" && request.method === "POST") {
      const presented = readPresentedSession(request);
      // Cross-origin logout (a cookie-riding forced sign-out) is refused
      // before anything is revoked; an explicit bearer credential cannot
      // be cross-site-ridden and needs no Origin.
      if (presented?.transport !== "bearer" && !isSameOriginRequest(request)) {
        return json(403, { error: "cross-origin request rejected" });
      }
      // Server-side revocation: the presented session dies for every
      // transport immediately. An absent or already-dead id still clears
      // the cookie — logout is idempotent.
      if (presented) {
        await sessionStore.revoke(presented.id);
        live.endStreamsForSession(presented.id);
      }
      if (presented?.transport === "bearer") {
        return json(200, { revoked: true });
      }
      return new Response(null, {
        status: 303,
        headers: {
          location: "/login",
          "set-cookie": formatHubCookieClear(new URL(request.url), { secure: secureCookies(request) }),
        },
      });
    }
    if (pathname === "/hub-assets/mono.woff2") {
      return new Response(Bun.file(hubMonoFontAsset), {
        headers: { "content-type": "font/woff2", "cache-control": "public, max-age=31536000, immutable" },
      });
    }
    // The hub's own web-app manifest, ungated: install-time fetches may be
    // anonymous (Safari fetches it when adding to the home screen) and a
    // 401 would silently degrade installs — the manifest carries only
    // branding. Scope "/" makes the whole hub origin — login, dashboard,
    // and every /s/<id>/ session — one installed app, so navigating
    // between them never shows iOS's out-of-scope browser chrome.
    if (pathname === "/manifest.webmanifest") {
      return Response.json(
        {
          name: "UatuCode Hub",
          short_name: "Uatu Hub",
          description: "Self-hosted hub for UatuCode sessions.",
          start_url: "/",
          scope: "/",
          display: "standalone",
          background_color: "#ffffff",
          theme_color: "#0a1c38",
          icons: [
            { src: `/hub-assets/icon-192.png?v=${PWA_ICON_VERSION}`, sizes: "192x192", type: "image/png", purpose: "any maskable" },
            { src: `/hub-assets/icon-512.png?v=${PWA_ICON_VERSION}`, sizes: "512x512", type: "image/png", purpose: "any maskable" },
          ],
        },
        {
          headers: {
            "content-type": "application/manifest+json",
            "cache-control": "public, max-age=3600",
          },
        },
      );
    }
    if (pathname === "/hub-assets/icon-192.png" || pathname === "/hub-assets/icon-512.png") {
      const asset = pathname.endsWith("icon-192.png") ? hubIcon192Asset : hubIcon512Asset;
      return new Response(Bun.file(asset), {
        headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" },
      });
    }

    // The sandboxed HTML view, ahead of the gate: its pages have an opaque
    // origin and send no Hub cookie, so the session authorizes each request
    // by its view token alone (api/exclusions.yaml, workspace-html-view).
    // GET/HEAD only; nothing else on the prefix reaches a session. A stopped
    // or unknown workspace, or a non-canonical spelling of a slug, gets
    // exactly the session's answer to a token it never minted, so an
    // anonymous caller learns nothing about which workspaces exist or run.
    const htmlViewMatch = parseSessionPath(pathname);
    if (htmlViewMatch) {
      const htmlViewClass = classifySessionPath(request.method, htmlViewMatch.suffix);
      if (htmlViewClass === "html-view-refused") {
        return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD", ...NO_STORE_HEADERS } });
      }
      if (htmlViewClass === "html-view") {
        let workspaceId: string | null = null;
        try { workspaceId = decodeURIComponent(htmlViewMatch.workspaceId); } catch { /* Answered 404 below. */ }
        // Only the canonical spelling names a workspace: the path is
        // forwarded as written, and an encoded slug (`%6Dyproject`) would
        // reach the session outside its base prefix and answer differently.
        if (workspaceId !== null && encodeURIComponent(workspaceId) !== htmlViewMatch.workspaceId) workspaceId = null;
        const running = workspaceId === null ? undefined : sessions.get(workspaceId);
        if (!running) return framedAsProxied(htmlViewRefusal(request));
        return proxyHttp(request, running);
      }
    }

    // The gate. Everything below requires an authenticated hub session
    // belonging to a still-configured user — on every interface, loopback
    // included.
    const session = authenticatedSession(request);
    if (!session) {
      const wantsHtml = (request.headers.get("accept") ?? "").includes("text/html");
      if (request.method === "GET" && wantsHtml && !pathname.startsWith("/api/")) {
        // Carry the originally requested path so a successful sign-in
        // returns here instead of dumping the user on the dashboard —
        // critical for installed webapps launching straight into a
        // session URL. Validated again at login time; "/" is the noise
        // case not worth carrying.
        const next = safeReturnPath(pathname + url.search);
        return Response.redirect(next === "/" ? "/login" : `/login?next=${encodeURIComponent(next)}`, 303);
      }
      return json(401, { error: "authentication required" }, NO_STORE_HEADERS);
    }

    if (pathname === "/api/hub/notifications") {
      const notifications = deps.notifications;
      if (!notifications) return json(503, { error: "notifications are unavailable" }, NO_STORE_HEADERS);
      if (!csrfOk(request, session.transport)) return json(403, { error: "cross-origin request rejected" }, NO_STORE_HEADERS);
      try {
        const id = url.searchParams.get("device") ?? undefined;
        if (id && id.length > 128) return json(400, { error: "invalid device id" }, NO_STORE_HEADERS);
        if (request.method === "GET") return json(200, notifications.state(session, id), NO_STORE_HEADERS);
        if (request.method === "PUT") {
          const text = await request.text();
          if (Buffer.byteLength(text) > 16 * 1024) return json(413, { error: "notification enrollment is too large" }, NO_STORE_HEADERS);
          let body: unknown;
          try { body = JSON.parse(text); } catch { return json(400, { error: "invalid JSON body" }, NO_STORE_HEADERS); }
          return json(200, await notifications.enroll(session, body), NO_STORE_HEADERS);
        }
        if (request.method === "DELETE") {
          if (!id) return json(400, { error: "device id required" }, NO_STORE_HEADERS);
          await notifications.remove(session, id);
          return json(200, { removed: true }, NO_STORE_HEADERS);
        }
        return new Response(null, { status: 405, headers: { allow: "GET, PUT, DELETE" } });
      } catch (error) {
        return error instanceof NotificationRequestError
          ? json(error.status, { error: error.message }, NO_STORE_HEADERS)
          : json(500, { error: "failed to persist notification state" }, NO_STORE_HEADERS);
      }
    }

    // The brokered live stream (design D2/D3): one SSE connection per page,
    // authenticated exactly as everything below the gate is; subscription
    // changes are cookie-CSRF-checked state changes bound to the stream and
    // to this session. The GET is origin-checked like the proxied /s/
    // routes it replaced: SameSite=Lax attaches the cookie to a same-site
    // cross-origin GET (another port on this host), and an open stream
    // makes the hub open upstreams, which can spawn agent runtimes. A
    // same-origin EventSource sends no Origin and passes. Neither does a
    // followed link (a top-level navigation also sends no Origin), so a
    // cookie request is refused, too, when Fetch Metadata reports anything
    // but `same-origin` or `none` (a typed URL). `same-site` is refused as
    // well: another port or a sibling subdomain is a different origin. An
    // absent header (a non-browser client, an older browser) passes, as it
    // does for the Origin check.
    if (pathname === LIVE_STREAM_PATH && request.method === "GET") {
      const fetchSite = request.headers.get("sec-fetch-site");
      const crossSiteFetch = fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "none";
      if (!csrfOk(request, session.transport) || (session.transport === "cookie" && crossSiteFetch)) {
        return json(403, { error: "cross-origin request rejected" }, NO_STORE_HEADERS);
      }
      // `ws` is required (api/openapi.yaml): absent is a malformed request,
      // not an unknown workspace. The generic endpoint leaves the absent
      // case to its resolver because the e2e harness serves one fixed
      // workspace without it.
      if (!url.searchParams.has("ws")) {
        return json(400, { error: "workspace id required" }, NO_STORE_HEADERS);
      }
      return live.openStream(request, { user: session.user, sessionId: session.sessionId });
    }
    const liveSubscriptions = LIVE_SUBSCRIPTIONS_PATH.exec(pathname);
    if (liveSubscriptions && request.method === "POST") {
      if (!csrfOk(request, session.transport)) {
        return json(403, { error: "cross-origin request rejected" }, NO_STORE_HEADERS);
      }
      let streamId: string;
      try {
        streamId = decodeURIComponent(liveSubscriptions[1]!);
      } catch {
        return json(400, { error: "malformed stream id" }, NO_STORE_HEADERS);
      }
      return live.changeSubscriptions(request, streamId, { user: session.user, sessionId: session.sessionId });
    }

    // Proxied session traffic. Validate the browser's origin BEFORE any
    // rewriting: SameSite=Lax still attaches the cookie on same-site
    // cross-origin requests (another port, a sibling subdomain), and the
    // proxy deliberately replaces Origin with a loopback one the child
    // trusts — so an unchecked hostile Origin here would ride the rewrite
    // straight past the child's own gate to an interactive shell. Browsers
    // always send Origin on WebSocket upgrades and cross-origin fetches;
    // absent Origin (same-origin GETs, non-browser clients) passes.
    const sessionMatch = parseSessionPath(pathname);
    if (sessionMatch) {
      if (!csrfOk(request, session.transport)) {
        return json(403, { error: "cross-origin request rejected" }, NO_STORE_HEADERS);
      }
      // The origin a page asserts for a request that carries no Origin (the
      // terminal inventory read) is judged here, by the same rule as a
      // browser-set Origin: the proxy replaces Origin with the child's
      // loopback one, so only the hub can tell a page whose real address
      // fails the gate — the address the WebSocket upgrade is refused for —
      // and answer the 403 the pane's recovery turns into the origin notice.
      const pageOrigin = request.headers.get(PAGE_ORIGIN_HEADER);
      if (pageOrigin !== null && session.transport !== "bearer" && !isSameOriginValue(pageOrigin, request)) {
        return json(403, { error: "cross-origin request rejected" }, NO_STORE_HEADERS);
      }
      let workspaceId: string;
      try {
        workspaceId = decodeURIComponent(sessionMatch.workspaceId);
      } catch {
        return json(400, { error: "malformed workspace id" });
      }
      const { suffix } = sessionMatch;
      if (suffix === WORKER_DISMISSALS_PATH) {
        // Shares the session route's authenticated principal and cookie-origin
        // protection. The lifecycle lock excludes concurrent forget/restart.
        const workspace = registry.byId(workspaceId);
        if (!workspace) return json(404, { error: "unknown workspace" }, NO_STORE_HEADERS);
        const admittedRunning = sessions.get(workspaceId);
        // Parse and bound exact-action admission BEFORE waiting. The callback
        // still holds the lifecycle lock throughout authoritative I/O and save.
        return handleWorkerDismissals(request, {
          user: session.user, workspaceId, store: deps.workerDismissals,
          runExclusive: operation => sessions.runExclusive(workspaceId, async () => {
            if (registry.byId(workspaceId) !== workspace || sessions.get(workspaceId) !== admittedRunning) throw new Error("workspace generation changed");
            return operation();
          }),
          read: async conversationId => {
            const running = sessions.get(workspaceId);
            if (!running) throw new Error("workspace unavailable");
            const evidence = await readAuthoritativeWorkerEvidence(running, conversationId);
            if (sessions.get(workspaceId) !== running) throw new Error("workspace generation changed");
            return evidence;
          },
        });
      }
      if (suffix === "/api/personal-state") {
        if (!registry.byId(workspaceId)) {
          return json(404, { error: `unknown workspace: ${workspaceId}` });
        }
        if (request.method === "GET") {
          return json(200, personalState.get(session.user, workspaceId));
        }
        if (request.method !== "PATCH") {
          return new Response(JSON.stringify({ error: "method not allowed" }), {
            status: 405,
            headers: { "content-type": "application/json", allow: "GET, PATCH" },
          });
        }
        let body: unknown;
        try {
          body = await request.json();
        } catch {
          return json(400, { error: "invalid JSON body" });
        }
        try {
          const state = await sessions.runExclusive(workspaceId, async () => {
            if (!registry.byId(workspaceId)) throw new Error(`unknown workspace: ${workspaceId}`);
            return personalState.patch(session.user, workspaceId, body);
          });
          return json(200, state);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (message.startsWith("unknown workspace:")) return json(404, { error: message });
          if (/personal state|documentPath|follow|previewMode|compareTarget|filesFilter|showIgnored|lastPtyId|unknown/.test(message)) {
            return json(400, { error: message });
          }
          return json(500, { error: "failed to persist personal state" });
        }
      }
      // The viewing page says the user has this workspace's chat in view:
      // whatever finished there is seen for this user, on every device.
      // Hub-served like personal state — the fact is composed at the hub's
      // live broker, and the child knows nothing of it.
      if (suffix === "/api/activity-viewed") {
        if (!registry.byId(workspaceId)) {
          return json(404, { error: `unknown workspace: ${workspaceId}` });
        }
        if (request.method !== "POST") {
          return new Response(JSON.stringify({ error: "method not allowed" }), {
            status: 405,
            headers: { "content-type": "application/json", allow: "POST" },
          });
        }
        liveBroker.acknowledgeViewed(session.user, workspaceId);
        return new Response(null, { status: 204, headers: NO_STORE_HEADERS });
      }
      // The session's per-stream SSE routes, and its activity summary, are
      // internal sources the live broker subscribes to; the session contract
      // names them and through the hub they are refused, never proxied.
      const refusal = classifySessionPath(request.method, suffix);
      if (refusal === "refused-stream") {
        // Gone, not proxied: no request reaches the session for these. The
        // body names the replacement so an old client or integration knows
        // where to go.
        return json(410, {
          error: `${suffix} is not served through the hub; live updates are delivered by the brokered stream at ${LIVE_STREAM_PATH}`,
          replacement: LIVE_STREAM_PATH,
        }, NO_STORE_HEADERS);
      }
      // Routes only the Hub calls, on the session's own listener: the
      // readiness proof and the account-change notice. No page uses them and
      // nothing replaces them, so through the hub they do not exist. Answered
      // before the running-session check, so no request reaches the session.
      if (refusal === "refused-internal") {
        return json(404, { error: "not found" }, NO_STORE_HEADERS);
      }
      const running = sessions.get(workspaceId);
      if (!running) {
        const registered = registry.byId(workspaceId);
        const policyOwner = registry.policyWorkspaceId(workspaceId);
        const assigned = deps.credentialApi?.metadata.snapshot().assignments.some(item => item.workspaceId === policyOwner);
        return htmlResponse(stoppedSessionPage(
          workspaceId,
          registered !== undefined,
          registered?.displayName,
          registered ? { user: session.user, path: registered.path } : undefined,
          assigned ? undefined : policyOwner,
        ), 503);
      }
      if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        return upgradeToBridge(request, server, running);
      }
      const pathClass = classifySessionRequest(request.method, url.pathname, running.link.basePath);
      if (pathClass === "local-discard") {
        // Identity only: discard cannot consult or apply automatic policy.
        return proxyHttp(request, running, { principal: session.user, revision: 0, autoBackgroundOnSteer: false });
      }
      if (pathClass === "policy-action") {
        let policy: VerifiedChatPolicy;
        try {
          const state = deps.personalChatPreferences?.get(session.user);
          if (!state) throw new Error("personal preferences unavailable");
          policy = { principal: session.user, revision: state.revision, autoBackgroundOnSteer: state.autoBackgroundOnSteer };
        } catch {
          policy = { principal: session.user, revision: 0, autoBackgroundOnSteer: false, unavailable: true };
        }
        return proxyHttp(request, running, policy);
      }
      return proxyHttp(request, running, undefined, {
        ...(pathClass === "render-action" ? { hubUser: session.user } : {}),
        ...(deps.workerDismissals
          ? { observeSnapshot: (conversationId: string, value: unknown) => observeWorkerProjection(deps.workerDismissals!, workspaceId, conversationId, value) }
          : {}),
        hubUserScope: hubUserScope(session.user),
        hubWorkspacePath: registry.byId(workspaceId)?.path,
      });
    }

    // Dashboard + its APIs.
    if (pathname === "/" && request.method === "GET") {
      return htmlResponse(dashboardPage(session.user));
    }
    if (pathname === "/clone" && request.method === "GET") {
      return htmlResponse(clonePage(session.user));
    }
    if (pathname === "/settings" && request.method === "GET") {
      return htmlResponse(settingsPage(session.user));
    }
    if (pathname === "/api/hub/settings/chat-preferences") {
      if (request.method !== "GET" && !csrfOk(request, session.transport)) {
        return json(403, { error: "cross-origin request rejected" }, NO_STORE_HEADERS);
      }
      if (request.method !== "GET" && request.method !== "PUT") {
        return json(405, { error: "method not allowed" }, { ...NO_STORE_HEADERS, allow: "GET, PUT" });
      }
      // Identity is selected exclusively from the verified session. There
      // are no query/header selectors on this closed personal resource.
      if (url.search !== "" || request.headers.has("x-hub-user") || request.headers.has("x-hub-account")) {
        return json(400, { error: "personal identity selectors are not supported" }, NO_STORE_HEADERS);
      }
      if (!deps.personalChatPreferences) return json(503, { error: "personal chat preferences are unavailable" }, NO_STORE_HEADERS);
      try {
        if (request.method === "GET") return json(200, deps.personalChatPreferences.get(session.user), NO_STORE_HEADERS);
        let input: unknown;
        try { input = await request.json(); } catch { return json(400, { error: "invalid JSON body" }, NO_STORE_HEADERS); }
        return json(200, await deps.personalChatPreferences.update(session.user, input), NO_STORE_HEADERS);
      } catch (error) {
        if (error instanceof PersonalChatPreferencesError) {
          return json(error.code === "conflict" ? 409 : error.code === "invalid-input" ? 400 : 503, {
            error: error.message,
            ...(error.current ? { current: error.current } : {}),
          }, NO_STORE_HEADERS);
        }
        return json(503, { error: "personal chat preferences are unavailable" }, NO_STORE_HEADERS);
      }
    }
    if (pathname === "/api/hub/review-comments") {
      if (request.method !== "GET" && !csrfOk(request, session.transport)) {
        return json(403, { error: "cross-origin request rejected" }, NO_STORE_HEADERS);
      }
      if (request.method !== "GET" && request.method !== "PUT") {
        return json(405, { error: "method not allowed" }, { ...NO_STORE_HEADERS, allow: "GET, PUT" });
      }
      // Identity comes only from the verified session. The workspace is
      // selected by its slug and the folder the page was served for (meta
      // uatu-hub-path), since a forgotten workspace's slug can be taken by
      // another folder while an old tab is still open.
      const workspaceId = url.searchParams.get("workspace");
      const servedPath = url.searchParams.get("path");
      if (!workspaceId || !servedPath || [...url.searchParams.keys()].some(key => key !== "workspace" && key !== "path")
        || request.headers.has("x-hub-user") || request.headers.has("x-hub-account")) {
        return json(400, { error: "workspace and path query parameters are required" }, NO_STORE_HEADERS);
      }
      const workspace = registry.byId(workspaceId);
      if (!workspace) return json(404, { error: `unknown workspace: ${workspaceId}` }, NO_STORE_HEADERS);
      const replaced = () => json(404, { error: "this page was opened for a workspace that has since been removed; reopen it from the Hub", code: "workspace-replaced" }, NO_STORE_HEADERS);
      if (workspace.path !== servedPath) return replaced();
      const reviewComments = deps.reviewComments;
      if (!reviewComments) return json(503, { error: "review comments are unavailable" }, NO_STORE_HEADERS);
      try {
        if (request.method === "GET") return json(200, reviewComments.get(session.user, workspaceId), NO_STORE_HEADERS);
        let input: unknown;
        try { input = await request.json(); } catch { return json(400, { error: "invalid JSON body" }, NO_STORE_HEADERS); }
        // The body can arrive after the workspace was forgotten (and its slug
        // even re-registered for another folder). Write only under the
        // workspace's lifecycle lock, which forget holds through its
        // cleanup, and only while the registration admitted above is still
        // the one registered, so a late write never recreates a forgotten
        // workspace's comments.
        const saved = await sessions.runExclusive(workspaceId, async () => {
          if (registry.byId(workspaceId) !== workspace) return null;
          return reviewComments.replace(session.user, workspaceId, input);
        });
        if (!saved) return registry.byId(workspaceId) ? replaced() : json(404, { error: `unknown workspace: ${workspaceId}` }, NO_STORE_HEADERS);
        return json(200, saved, NO_STORE_HEADERS);
      } catch (error) {
        if (error instanceof ReviewCommentsError) {
          const status = error.code === "conflict" ? 409
            : error.code === "invalid-input" ? 400
            : error.code === "unavailable" ? 503 : 413;
          return json(status, {
            error: error.message,
            code: error.code,
            ...(error.current ? { current: error.current } : {}),
          }, NO_STORE_HEADERS);
        }
        return json(503, { error: "review comments are unavailable", code: "unavailable" }, NO_STORE_HEADERS);
      }
    }
    // The published JSON worktree family, behind the same gate as the
    // dashboard. A cookie transport keeps the same-origin rule on every
    // mutation; refusals are ordinary 200 answers the dialog renders.
    if (worktreeApi && isWorktreeApiPath(pathname)) {
      if (request.method !== "GET" && !csrfOk(request, session.transport)) {
        return json(403, { error: "cross-origin request rejected" }, NO_STORE_HEADERS);
      }
      return worktreeApi.handle(request, url, { user: session.user });
    }
    if (pathname === "/api/hub/state" && request.method === "GET") {
      return hubState();
    }
    if (pathname === "/api/hub/browse" && request.method === "GET") {
      return browse(url);
    }
    if (pathname === "/api/hub/settings/workspace-defaults" && request.method === "GET") {
      if (!deps.preferences) return json(503, { error: "workspace defaults are unavailable" }, NO_STORE_HEADERS);
      return json(200, await workspaceDefaultsState(), NO_STORE_HEADERS);
    }
    if (pathname === CREDENTIAL_PATH && request.method === "GET" && credentialApi) {
      return json(200, { credentials: await credentialApi.listCredentials() }, { "cache-control": "no-store" });
    }
    if (pathname === CREDENTIAL_TOOL_PATH && request.method === "GET" && credentialApi) {
      return json(200, { tools: credentialApi.listTools() }, { "cache-control": "no-store" });
    }
    const publicKey = new RegExp(`^${CREDENTIAL_PATH}/([^/]+)/public-key$`).exec(pathname);
    if (publicKey && request.method === "GET" && credentialApi) {
      try {
        return json(200, credentialApi.publicKey(decodeURIComponent(publicKey[1]!)), { "cache-control": "no-store" });
      } catch (error) {
        const mapped = credentialApiError(error);
        return json(mapped.status, { error: mapped.message }, { "cache-control": "no-store" });
      }
    }
    const cloneJobEvents = /^\/api\/hub\/clone-jobs\/([^/]+)\/events$/.exec(pathname);
    if (cloneJobEvents && (request.method === "GET" || request.method === "HEAD")) {
      const jobId = decodeURIComponent(cloneJobEvents[1]!);
      if (request.method === "HEAD") {
        return cloneJobs.has(session.user, jobId)
          ? new Response(null, { status: 204 })
          : json(404, { error: "clone job not found" });
      }
      return cloneEvents(request, session.user, jobId);
    }
    // The device-session list: the signed-in user's active sessions, with
    // per-session revocation handles. Handles are id prefixes — never the
    // full id, which is a live credential the page has no business holding.
    if (pathname === "/api/hub/sessions" && request.method === "GET") {
      return json(200, {
        sessions: sessionStore.listForUser(session.user).map(record => ({
          handle: sessionHandle(record),
          deviceLabel: record.deviceLabel,
          issuedAt: record.issuedAt,
          current: record.id === session.sessionId,
        })),
      });
    }

    if (pathname === AGENT_ACCOUNTS_PATH || pathname.startsWith(`${AGENT_ACCOUNTS_PATH}/`)) {
      if (!deps.agentAccounts) return json(503, { error: "agent accounts are unavailable" }, NO_STORE_HEADERS);
      if (request.method !== "GET" && !csrfOk(request, session.transport)) {
        return json(403, { error: "cross-origin request rejected" }, NO_STORE_HEADERS);
      }
      return (await handleAgentAccountRequest(request, pathname, deps.agentAccounts))!;
    }

    // State-changing endpoints: POST-only + same-origin (CSRF) for
    // cookie-authenticated requests; bearer requests carry no ambient
    // credential and skip the Origin check.
    if (pathname.startsWith("/api/hub/")) {
      if (request.method !== "POST") {
        return json(405, { error: "method not allowed" });
      }
      if (!csrfOk(request, session.transport)) {
        return json(403, { error: "cross-origin request rejected" }, NO_STORE_HEADERS);
      }
      const workspaceCredentialAssignments = /^\/api\/hub\/workspaces\/([^/]+)\/credential-assignments$/.exec(pathname);
      if (workspaceCredentialAssignments && credentialApi) {
        const headers = NO_STORE_HEADERS;
        const fenced = await assignmentsFencedByOnboarding();
        if (fenced) return fenced;
        try {
          const workspaceId = decodeURIComponent(workspaceCredentialAssignments[1]!);
          const body = await readCredentialJson(request);
          const credentialIds = [body.authentication, body.signing].flatMap(value => {
            if (!value || typeof value !== "object" || Array.isArray(value)) return [];
            return typeof (value as Record<string, unknown>).credentialId === "string"
              ? [(value as Record<string, string>).credentialId]
              : [];
          });
          const assignments = await sessions.runExclusive(workspaceId, async () => {
            await assertAssignmentsUnfenced();
            return withCredentialLocks(credentialIds, () => credentialApi.assignWorkspace(workspaceId, body));
          });
          return json(200, { assignments }, headers);
        } catch (error) {
          if (error instanceof OnboardingAssignmentFenceError) return json(409, { error: error.message }, headers);
          // The folder-journal fence raised under the queue; answered with
          // the manager's own code (409 for a pending journal) rather than
          // the credential mapping, whose heuristics would call it a 500.
          if (error instanceof FolderManagerError) return folderError(error);
          const mapped = credentialApiError(error);
          return json(mapped.status, { error: mapped.message }, headers);
        }
      }
      if (credentialApi && (pathname.startsWith(`${CREDENTIAL_PATH}/`) || pathname.startsWith(`${CREDENTIAL_TOOL_PATH}/`))) {
        const headers = { "cache-control": "no-store" };
        try {
          const body = await readCredentialJson(request);
          const generation = new RegExp(`^${CREDENTIAL_PATH}/(ssh|openpgp)/(generate|import)$`).exec(pathname);
          if (generation) {
            const client = clientKeyForRateLimit(server.requestIP?.(request)?.address ?? null, request.headers.get("x-forwarded-for"));
            if (!credentialLimiter.allow(`${session.user}:${client}:generate`, 5)) return json(429, { error: "too many credential operations; wait a minute and try again" }, headers);
            const result = generation[1] === "ssh"
              ? generation[2] === "generate" ? await credentialApi.generateSsh(body) : await credentialApi.importSsh(body)
              : generation[2] === "generate" ? await credentialApi.generateOpenPgp(body) : await credentialApi.importOpenPgp(body);
            return json(200, { credential: result }, headers);
          }
          if (pathname === `${CREDENTIAL_PATH}/token`) {
            return json(200, { credential: await credentialApi.createToken(body) }, headers);
          }
          const toolTest = new RegExp(`^${CREDENTIAL_TOOL_PATH}/([^/]+)/test$`).exec(pathname);
          if (toolTest) return json(200, { tool: await credentialApi.testTool(decodeURIComponent(toolTest[1]!), body) }, headers);
          const tool = new RegExp(`^${CREDENTIAL_TOOL_PATH}/([^/]+)$`).exec(pathname);
          if (tool) return json(200, { tool: await credentialApi.setTool(decodeURIComponent(tool[1]!), body) }, headers);
          const action = new RegExp(`^${CREDENTIAL_PATH}/([^/]+)/(unlock|lock|enable|disable|assign|unassign|test|delete)$`).exec(pathname);
          if (action) {
            const credentialId = decodeURIComponent(action[1]!);
            const operation = action[2]!;
            if (operation === "assign" || operation === "unassign" || operation === "delete") {
              const fenced = await assignmentsFencedByOnboarding();
              if (fenced) return fenced;
            }
            if (operation === "unlock" || operation === "test") {
              const client = clientKeyForRateLimit(server.requestIP?.(request)?.address ?? null, request.headers.get("x-forwarded-for"));
              if (!credentialLimiter.allow(`${session.user}:${client}:passphrase`, 10)) return json(429, { error: "too many credential operations; wait a minute and try again" }, headers);
            }
            if (operation === "unlock") return json(200, { credential: await credentialApi.unlock(credentialId, body) }, headers);
            if (operation === "lock") return json(200, { credential: await revokeExclusive(credentialId, () => credentialApi.lock(credentialId, body)) }, headers);
            if (operation === "enable") {
              return json(200, { credential: await deps.credentialApi!.metadata.runExclusiveCredential(credentialId, () => credentialApi.setEnabled(credentialId, body, true)) }, headers);
            }
            if (operation === "disable") {
              return json(200, { credential: await revokeExclusive(credentialId, async () => {
                if (credentialApi.preflightProviderCliRevocation(credentialId, body, "disable")) {
                  await stopProviderCliSessions(credentialId);
                }
                return credentialApi.setEnabled(credentialId, body, false);
              }) }, headers);
            }
            if (operation === "assign") {
              const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId : "";
              const assignment = await sessions.runExclusive(workspaceId, async () => {
                await assertAssignmentsUnfenced();
                return deps.credentialApi!.metadata.runExclusiveCredential(credentialId, () => credentialApi.assign(credentialId, body));
              });
              return json(200, { assignment }, headers);
            }
            if (operation === "unassign") {
              const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId : "";
              // stop: true makes stop-and-remove one lifecycle operation: the
              // unassignment runs inside the stop, so a concurrent start
              // cannot slip between them and keep the removed credential
              // projected into a live session. Either way this is the single
              // lifecycle operation sessions.stop() would have taken, opened
              // directly so the onboarding fence is rechecked BEFORE the stop:
              // a refused unassignment must not leave the workspace stopped
              // for a change it never made.
              const removed = await sessions.runExclusive(workspaceId, async () => {
                await assertAssignmentsUnfenced();
                // The target check `unassign` performs would run only after
                // the stop (or after the running-session refusal) below; a
                // refused id must not cost the workspace its session, nor be
                // reported as a lifecycle conflict it could act on.
                credentialApi.assertAssignmentTarget(workspaceId);
                if (body.stop === true) await sessions.stopWhileLifecycleQueueHeld(workspaceId);
                // A running workspace keeps its projected credential
                // configuration, and the Hub-side helper serves tokens by
                // id — removing only the catalog assignment would report a
                // revocation that is not in effect. The page sends
                // stop: true for running workspaces; other clients must too.
                else if (sessions.isRunning(workspaceId)) {
                  throw new Error("credential assignment removal conflicts with the running workspace session; stop it first or pass stop: true");
                }
                return credentialApi.unassign(credentialId, body);
              });
              return json(200, { removed }, headers);
            }
            if (operation === "test") return json(200, { results: await credentialApi.test(credentialId, body) }, headers);
            return json(200, { deleted: await revokeExclusive(credentialId, async () => {
              // Deleting takes the assignments with it, so it rechecks the
              // fence under the queues it acquired, like the assignment
              // routes above.
              await assertAssignmentsUnfenced();
              if (credentialApi.preflightProviderCliRevocation(credentialId, body, "delete")) {
                await stopProviderCliSessions(credentialId);
              }
              return credentialApi.delete(credentialId, body);
            }) }, headers);
          }
        } catch (error) {
          if (error instanceof OnboardingAssignmentFenceError) return json(409, { error: error.message }, headers);
          // As above: the folder-journal fence keeps the manager's status.
          if (error instanceof FolderManagerError) return folderError(error);
          const mapped = credentialApiError(error);
          return json(mapped.status, { error: mapped.message }, headers);
        }
      }
      // Revoke one of the current user's sessions by handle. Revoking the
      // session serving this request behaves as sign-out: the response
      // clears the cookie and the client lands on /login.
      const revoke = /^\/api\/hub\/sessions\/([^/]+)\/revoke$/.exec(pathname);
      if (revoke) {
        const record = sessionStore.findByHandle(session.user, decodeURIComponent(revoke[1]!));
        if (!record) {
          return json(404, { error: "unknown session" });
        }
        await sessionStore.revoke(record.id);
        live.endStreamsForSession(record.id);
        const current = record.id === session.sessionId;
        if (current && session.transport === "cookie") {
          return json(200, { revoked: true, current }, {
            "set-cookie": formatHubCookieClear(new URL(request.url), { secure: secureCookies(request) }),
          });
        }
        return json(200, { revoked: true, current });
      }
      if (pathname === "/api/hub/workspaces") {
        return createWorkspace(request);
      }
      if (pathname === "/api/hub/workspaces/configure") {
        return configureWorkspace(request);
      }
      if (pathname === "/api/hub/workspaces/create") {
        return createConfiguredWorkspace(request);
      }
      const displayNameUpdate = /^\/api\/hub\/workspaces\/([^/]+)\/display-name$/.exec(pathname);
      if (displayNameUpdate) {
        return updateWorkspaceDisplayName(request, decodeURIComponent(displayNameUpdate[1]!));
      }
      if (pathname === "/api/hub/settings/workspace-defaults") {
        return updateWorkspaceDefaults(request);
      }
      if (deps.folderManager) {
        if (pathname === "/api/hub/folders/create") return mutateFolder(request, "create");
        if (pathname === "/api/hub/folders/rename") return mutateFolder(request, "rename");
        if (pathname === "/api/hub/folders/remove") return mutateFolder(request, "remove");
      }
      if (pathname === "/api/hub/clone-jobs") {
        return createCloneJob(request, session.user);
      }
      const cloneJobAction = /^\/api\/hub\/clone-jobs\/([^/]+)\/(input|cancel)$/.exec(pathname);
      if (cloneJobAction) {
        const jobId = decodeURIComponent(cloneJobAction[1]!);
        if (cloneJobAction[2] === "cancel") {
          const result = await cloneJobs.cancel(session.user, jobId);
          if (result === "not-found") return json(404, { error: "clone job not found" });
          if (result === "cleanup-failed") return json(500, { error: "clone job cleanup failed; review the job output and workspace state" });
          return json(200, { status: result });
        }
        let body: Record<string, unknown>;
        try {
          body = closedJsonObject(await request.json(), ["input"]);
        } catch {
          return json(400, { error: "invalid JSON body or unknown field" }, NO_STORE_HEADERS);
        }
        if (typeof body.input !== "string") return json(400, { error: "a terminal response is required" }, NO_STORE_HEADERS);
        const result = cloneJobs.input(session.user, jobId, body.input);
        if (result === "not-found") return json(404, { error: "clone job not found" }, NO_STORE_HEADERS);
        if (result === "inactive") return json(409, { error: "clone job is not accepting input" }, NO_STORE_HEADERS);
        if (result === "too-large") return json(413, { error: "terminal response is too large" }, NO_STORE_HEADERS);
        return json(200, { accepted: true }, NO_STORE_HEADERS);
      }
      const action = /^\/api\/hub\/sessions\/([^/]+)\/(start|stop)$/.exec(pathname);
      if (action) {
        const workspaceId = decodeURIComponent(action[1]!);
        if (!registry.byId(workspaceId)) {
          return json(404, { error: `unknown workspace: ${workspaceId}` });
        }
        if (action[2] === "start") {
          const outcome = await startWorkspaceSession(workspaceId);
          if (!outcome.ok) return outcome.response;
          return json(200, { id: workspaceId, running: true });
        }
        const stopped = await sessions.stop(workspaceId);
        return json(200, { id: workspaceId, running: false, wasRunning: stopped });
      }

      // Forget = unregister only. The folder stays on disk and reappears in
      // the folder listing as an unregistered candidate; a running session
      // must be stopped first so a forget can never orphan a live shell.
      const forget = /^\/api\/hub\/workspaces\/([^/]+)\/forget$/.exec(pathname);
      if (forget) {
        const workspaceId = decodeURIComponent(forget[1]!);
        const workspace = registry.byId(workspaceId);
        if (!workspace) {
          return json(404, { error: `unknown workspace: ${workspaceId}` });
        }
        if (cloneJobs.isTargetReserved(workspace.path)) {
          return json(409, { error: `workspace is being finalized by a clone job: ${workspaceId}` });
        }
        // Forgetting is a registered-state mutation and is fenced by the
        // folder-mutation journal exactly as registration and cloning are.
        // A journal that outlived its mutation records registry entries
        // recovery will restore verbatim: forgetting one first deletes its
        // personal state and credential assignments, and the restore then
        // resurrects the registration alone — a half-alive workspace the
        // user explicitly removed. Fails closed, so an uninspectable
        // journal is treated as pending.
        //
        // The check runs INSIDE the lifecycle operation, not before it.
        // Registered folder renames and removals journal from inside their
        // runWithSessionsStopped callback, which holds this workspace's
        // lifecycle queue for the whole journalled window; under the queue
        // no mutation of this workspace can be mid-journal, while one that
        // already finished — including a rename that failed its rollback —
        // has left its record on disk where this check sees it. A check
        // before runWhileStopped() would instead admit the forget and let a
        // rename reserve the workspace, journal, and release the queue
        // first, so the forget would delete the personal state and
        // credential assignments of a registration recovery then restores.
        try {
          type ForgetOutcome = "forgotten" | "unknown" | "reused";
          const outcome = await sessions.runWhileStopped(workspaceId, async (): Promise<ForgetOutcome> => {
            await deps.folderManager?.assertNoPendingMutation();
            // Every deletion below is keyed by the id alone, and that id can
            // have been re-minted for a DIFFERENT folder while this callback
            // waited for the queue: a registered removal ahead of it frees
            // the basename slug (and clears the journal the fence just
            // read), and an already-admitted start:false registration or
            // clone at a non-overlapping path takes no lifecycle queue at
            // all, so it can claim the freed slug before the queue grants
            // this callback. The registry's current occupant is therefore
            // the workspace this request resolved only when it IS the
            // complete captured entry — same id, same path, same backend.
            const current = registry.byId(workspaceId);
            if (!current) {
              // The registration this request resolved is already gone, and
              // whatever took it — a registered folder removal, another
              // forget — deleted the personal state and credential
              // assignments with it; one that failed partway would still be
              // holding the journal the fence above reads. So nothing is
              // left to finish under this id, while deleting by id anyway
              // would destroy the records of whichever workspace mints the
              // freed slug next. Answered as the same unknown workspace the
              // route reports at admission: identical condition, observed
              // one queue grant later.
              return "unknown";
            }
            if (
              normalizeAbsolutePath(current.path) !== normalizeAbsolutePath(workspace.path)
              || current.backend !== workspace.backend
            ) {
              // A live workspace this request never described. Refused
              // without touching anything: forgetting it would delete a
              // registration, personal state and credential assignments the
              // user never asked about, and the workspace they did ask about
              // is gone either way.
              return "reused";
            }
            // Child onboarding holds this same parent lifecycle queue through
            // its commit. Keep the dependent check AND all cleanup under it:
            // no child may appear while personal-state persistence yields.
            assertNoRegisteredWorktreeDependents(registry, workspaceId);
            await personalState.forgetWorkspace(
              workspaceId,
              () => registry.remove(workspaceId),
              async () => {
                await deps.workerDismissals?.forgetWorkspace(workspaceId);
                await deps.reviewComments?.forgetWorkspace(workspaceId);
                await deps.credentialApi?.metadata.removeWorkspaceAssignments(workspaceId);
              },
            );
            return "forgotten";
          });
          if (outcome === "unknown") return json(404, { error: `unknown workspace: ${workspaceId}` });
          if (outcome === "reused") {
            return json(409, { error: `workspace id now names a different registration: ${workspaceId}` });
          }
          return json(200, { id: workspaceId, forgotten: true });
        } catch (error) {
          if (error instanceof FolderManagerError) return folderError(error);
          if (error instanceof WorktreeOperationError) return json(409, { error: error.detail.message });
          const message = error instanceof Error ? error.message : String(error);
          if (message.includes("before forgetting")) return json(409, { error: message });
          return json(500, { error: "failed to forget workspace" });
        }
      }
      return json(404, { error: "not found" });
    }

    return new Response("Not Found", { status: 404 });
  };
}

/** The Hub's metrics registry: the one in its deps, or a new one. Each Hub
 * resolves it once: startHubServer for its whole process, or a fetch
 * handler assembled without one, lazily, for the live endpoint it builds. */
const hubMetricsRegistry = (deps: HubDeps) => deps.metrics ?? new MetricsRegistry();

// The live broker and its endpoint over the hub's own session table and
// registry. Every configured user may access every registered workspace, so
// the workspace resolver is registry membership alone.
function assembleLive(deps: HubDeps): { live: LiveEndpoint; liveBroker: LiveBroker } {
  // A registry (the deps' or a new one) is made only to build what the deps
  // lack, and then once: a Hub that passes its live endpoint and broker in
  // keeps its own.
  let metricsRegistry: MetricsRegistry | undefined;
  const getMetrics = () => metricsRegistry ??= hubMetricsRegistry(deps);
  const liveBroker = deps.liveBroker ?? new LiveBroker(
    createHubUpstreamSource({ sessions: deps.sessions, registry: deps.registry }),
    { metrics: getMetrics(), marks: deps.activityMarks, watchActivityFromStart: deps.watchActivityFromStart ?? false,
      ...(deps.presenceGraceMs !== undefined ? { presenceGraceMs: deps.presenceGraceMs } : {}) },
  );
  const live = deps.live ?? new LiveEndpoint({
    broker: liveBroker,
    resolveWorkspace: requested => requested !== null && deps.registry.byId(requested) ? requested : null,
    principalStillValid: principal => {
      const record = deps.sessionStore.resolve(principal.sessionId);
      return record !== null && deps.config.users.some(user => user.name === record.user);
    },
    metrics: getMetrics(),
  });
  if (deps.workerDismissals) liveBroker.observeWorkerConversations((workspaceId, conversationId, value) => {
    observeWorkerProjection(deps.workerDismissals!, workspaceId, conversationId, value);
  });
  // Installed once per endpoint/store pair, including the separately assembled
  // production endpoint. Changed marks notify after atomic commits; storage
  // health invalidations make personal reads report failure without touching chat.
  if (deps.workerDismissals) bindWorkerDismissals(deps.workerDismissals, live);
  if (deps.reviewComments) bindReviewComments(deps.reviewComments, live);
  return { live, liveBroker };
}

const reviewCommentBindings = new WeakMap<LiveEndpoint, WeakSet<ReviewCommentStore>>();
function bindReviewComments(store: ReviewCommentStore, live: LiveEndpoint): void {
  let stores = reviewCommentBindings.get(live);
  if (!stores) { stores = new WeakSet(); reviewCommentBindings.set(live, stores); }
  if (stores.has(store)) return;
  stores.add(store);
  store.subscribe((user, workspaceId) => live.invalidatePersonal(user, workspaceId));
}

const dismissalBindings = new WeakMap<LiveEndpoint, WeakSet<WorkerDismissalsStore>>();
function bindWorkerDismissals(store: WorkerDismissalsStore, live: LiveEndpoint): void {
  let stores = dismissalBindings.get(live);
  if (!stores) { stores = new WeakSet(); dismissalBindings.set(live, stores); }
  if (stores.has(store)) return;
  stores.add(store);
  store.subscribe((scope, notice) => live.invalidatePersonal(scope.user, scope.workspaceId, notice));
}

// Starts the public HTTP/TLS media boundary around the private Bun router
// and its existing WebSocket bridge handlers.
// Which requests the Hub's media boundary streams: a session's media path,
// under any workspace prefix, as the session contract classifies it. The
// classification is method-independent; the boundary admits only GET and
// HEAD itself.
export function isHubMediaRequest(request: Request): boolean {
  const session = parseSessionPath(new URL(request.url).pathname);
  return session !== null && classifySessionPath(request.method, session.suffix) === "media";
}

export function startHubServer(deps: HubDeps) {
  const cloneJobs = deps.cloneJobs ?? new CloneJobManager({
    processFactory: new CloneProcessAdapter({ gitCommand: deps.gitCommand }),
    registry: deps.registry,
    sessions: deps.sessions,
    credentials: deps.cloneCredentials,
    reservations: deps.reservations,
  });
  // The Hub owns one registry for its process, for the live broker's and
  // the media boundary's gauges.
  const metrics = hubMetricsRegistry(deps);
  const { live, liveBroker } = assembleLive({ ...deps, metrics });
  // Pushes wait while the user has a visible session page (src/hub/presence.ts).
  deps.notifications?.usePresence(liveBroker);
  const worktreeReconciler = assembleWorktreeReconciler(deps, liveBroker);
  const handler = createHubFetchHandler({ ...deps, metrics, cloneJobs, live, liveBroker, ...(worktreeReconciler ? { worktreeReconciler } : {}) });
  let boundary: MediaHttpBoundary<ReturnType<typeof Bun.serve<BridgeData>>> | undefined;
  const tls = deps.config.tls ? { cert: readFileSync(deps.config.tls.cert), key: readFileSync(deps.config.tls.key) } : undefined;
  const inner = Bun.serve<BridgeData>({
    hostname: "127.0.0.1",
    port: 0,
    // SSE and long-lived terminal sockets must never be idle-reaped.
    idleTimeout: 0,
    fetch: (request, server) => handler(boundary?.normalizeRequest(request) ?? request, boundary?.server ?? server),
    websocket: {
      open(socket: ServerWebSocket<BridgeData>) {
        bridgeWebSocketHandlers.open(socket);
      },
      message(socket: ServerWebSocket<BridgeData>, data: string | Buffer) {
        bridgeWebSocketHandlers.message(socket, data);
      },
      close(socket: ServerWebSocket<BridgeData>, code: number, reason: string) {
        bridgeWebSocketHandlers.close(socket, code, reason);
      },
    },
  });
  boundary = startMediaHttpBoundary({ server: inner, hostname: deps.config.host, port: deps.config.port, tls, metrics,
    isMediaRequest: isHubMediaRequest,
    fetch: (request, server) => handler(request, server),
  });
  return Object.assign(boundary.server, { ready: boundary.ready, cloneJobs, live, liveBroker, worktreeReconciler });
}
