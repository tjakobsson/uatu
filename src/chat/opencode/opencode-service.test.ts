import { describe, expect, spyOn, test } from "bun:test";

import {
  OpenCodeService,
  buildOpenCodeEnvironment,
  classifyProbeFailure,
  normalizeOpenCodeVersion,
  resolveStartupTimeoutMs,
  type SpawnedOpenCode,
  uatuToolPermissionPatterns,
  withToolPermissions,
} from "./opencode-service";
import { UatuToolRegistry } from "../uatu-tools/registry";

const presentationGuidanceFile = { prepare: async () => "/uatu-state/instructions.md", remove: async () => {} };

// What each generation's server answers on the two readiness resources,
// verified against real binaries: 1.x knows `/global/health` and 404s the
// rest; 2.x knows `/api/info` and answers every unknown path — including the
// 1.x health path — with its web UI's HTML page and a 200.
function v1Server(version = "1.18.18") {
  return async (url: string | URL | Request) =>
    String(url).endsWith("/global/health")
      ? Response.json({ healthy: true, version })
      : new Response("Not Found", { status: 404 });
}

function v2Server(version = "2.0.13") {
  return async (url: string | URL | Request) =>
    String(url).endsWith("/api/info")
      ? Response.json({ version, pid: 4242, urls: ["http://127.0.0.1:43210"], paths: { tmp: "/tmp/opencode" } })
      : new Response("<!doctype html><html><body>opencode</body></html>", { status: 200, headers: { "content-type": "text/html" } });
}

// A clock the stubbed `sleep` drives. Without it a no-op `sleep` spins the
// readiness loop against the real wall clock for the whole budget.
function fakeClock(step = 100) {
  let current = 0;
  return {
    elapsed: () => current,
    options: {
      now: () => current,
      sleep: async (milliseconds: number) => { current += Math.max(milliseconds, step); },
    },
  };
}

// The shapes Bun actually produces, verified against a live server.
function refusal(): Error {
  return Object.assign(new Error("Unable to connect."), { code: "ConnectionRefused" });
}

function abandoned(): Error {
  return Object.assign(new Error("The operation timed out."), { name: "TimeoutError", code: 23 });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

// A fresh child per spawn, each with its own unresolved `exited` that the
// paired killGroup settles. The single-child fixture cannot serve retry: the
// first terminate() resolves `exited`, so the second attempt would see an
// already-dead process before it ever probed.
function respawning(output: { stdout?: string; stderr?: string } = {}) {
  const exits: Array<{ resolve: (value: number | null) => void }> = [];
  return {
    spawn(): SpawnedOpenCode {
      const exit = deferred<number | null>();
      exits.push(exit);
      return {
        pid: 42 + exits.length,
        exited: exit.promise,
        stderr: stream(output.stderr ?? ""),
        stdout: output.stdout === undefined ? undefined : stream(output.stdout),
        kill() {},
      };
    },
    killGroup(_pid: number, signal: NodeJS.Signals | 0) {
      exits.at(-1)?.resolve(signal === "SIGTERM" ? 143 : 137);
    },
  };
}

function stream(text = ""): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      if (text) controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

function fixture(overrides: Record<string, unknown> = {}) {
  const exit = deferred<number | null>();
  const signals: Array<NodeJS.Signals | 0> = [];
  const calls: Array<{ argv: string[]; options: Record<string, unknown> }> = [];
  const child: SpawnedOpenCode = {
    pid: 42,
    exited: exit.promise,
    stderr: stream(),
    kill: signal => signals.push(signal),
  };
  const service = new OpenCodeService({
    presentationGuidanceFile,
    workspacePath: "/workspace",
    env: { PATH: "/bin", HOME: "/home/user" },
    discoverCandidates: async () => ["/bin/opencode"],
    allocatePort: async () => 43210,
    randomPassword: () => "secret-password",
    spawn(argv, options) {
      calls.push({ argv, options: options as Record<string, unknown> });
      return child;
    },
    fetch: v1Server(),
    killGroup(_pid, signal) {
      signals.push(signal);
      exit.resolve(signal === "SIGTERM" ? 143 : 137);
    },
    sleep: async () => undefined,
    termGraceMs: 1,
    ...overrides,
  });
  return { service, exit, signals, calls, child };
}

describe("OpenCodeService startup", () => {
  test("adds process-only guidance while preserving inherited config and cleans up on disposal", async () => {
    const removed: string[] = [];
    const source = { PATH: "/bin", OPENCODE_CONFIG: "/existing/config.jsonc", OPENCODE_CONFIG_CONTENT: '{"instructions":["team.md"],"permissions":[{"effect":"deny","action":"edit","resource":"*"}]}' };
    const { service, calls } = fixture({ env: source, presentationGuidanceFile: {
      prepare: async () => "/uatu-state/owned/instructions.md",
      remove: async (file: string) => { removed.push(file); },
    } });
    expect(await service.status()).toMatchObject({ state: "ready" });
    const env = calls[0]!.options.env as Record<string, string>;
    expect(env.OPENCODE_CONFIG).toBe(source.OPENCODE_CONFIG);
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!)).toEqual({ ...JSON.parse(source.OPENCODE_CONFIG_CONTENT), instructions: ["team.md", "/uatu-state/owned/instructions.md"] });
    expect(JSON.parse(source.OPENCODE_CONFIG_CONTENT).instructions).toEqual(["team.md"]);
    await service.dispose();
    expect(removed).toEqual(["/uatu-state/owned/instructions.md"]);
  });

  test.each(["not-json-secret", "null", "[]", '{"instructions":"secret"}', '{"instructions":[1]}'])("starts without optional guidance and preserves unmergeable inline config: %s", async content => {
    let prepared = false;
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    const { service, calls } = fixture({ env: { OPENCODE_CONFIG_CONTENT: content }, presentationGuidanceFile: {
      prepare: async () => { prepared = true; return "/unused"; }, remove: async () => {},
    }, probeVersion: async () => null });
    try {
      expect(await service.status()).toMatchObject({ state: "ready" });
      expect(calls).toHaveLength(1);
      expect((calls[0]!.options.env as Record<string, string>).OPENCODE_CONFIG_CONTENT).toBe(content);
      expect(prepared).toBe(false);
      expect(warning).toHaveBeenCalledTimes(1);
      expect(String(warning.mock.calls[0])).toContain("without Uatu presentation hints");
      expect(String(warning.mock.calls[0])).not.toContain("secret");
    } finally { await service.dispose(); warning.mockRestore(); }
  });

  test("a read-only guidance state directory does not block native startup", async () => {
    const content = '{"instructions":["team.md"],"permissions":[{"effect":"deny","action":"edit","resource":"*"}]}';
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    const { service, calls } = fixture({ env: { OPENCODE_CONFIG_CONTENT: content }, presentationGuidanceFile: {
      prepare: async () => { throw Object.assign(new Error("private-path-secret"), { code: "EROFS" }); }, remove: async () => {},
    } });
    try {
      expect(await service.status()).toMatchObject({ state: "ready" });
      const env = calls[0]!.options.env as Record<string, string>;
      expect(env.OPENCODE_CONFIG_CONTENT).toBe(content);
      expect(env.OPENCODE_PASSWORD).toBe("secret-password");
      expect(env.OPENCODE_SERVER_PASSWORD).toBe("secret-password");
      expect(warning).toHaveBeenCalledTimes(1);
      expect(String(warning.mock.calls[0])).not.toContain("private-path-secret");
    } finally { await service.dispose(); warning.mockRestore(); }
  });

  test("reports missing OpenCode without spawning", async () => {
    const { service, calls } = fixture({ discoverCandidates: async () => [] });
    expect(await service.status()).toEqual(expect.objectContaining({ state: "unavailable", reason: "not-installed" }));
    expect(calls).toHaveLength(0);
  });

  test("joins concurrent starts and uses authenticated no-shell loopback arguments", async () => {
    let authorization = "";
    const server = v1Server();
    const { service, calls } = fixture({
      fetch: async (url: string | URL | Request, init?: RequestInit) => {
        authorization = new Headers(init?.headers).get("authorization") ?? "";
        return server(url);
      },
    });
    const [first, second] = await Promise.all([service.status(), service.status()]);

    expect(first).toEqual({ state: "ready", version: "1.18.18" });
    expect(second).toEqual(first);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.argv).toEqual(["/bin/opencode", "serve", "--hostname", "127.0.0.1", "--port", "43210"]);
    expect(calls[0]?.options.cwd).toBe("/workspace");
    expect(calls[0]?.options).not.toHaveProperty("shell");
    // Both generations' names carry the one secret: 1.x reads the SERVER
    // name, 2.x prefers the short one.
    expect((calls[0]?.options.env as Record<string, string>).OPENCODE_SERVER_PASSWORD).toBe("secret-password");
    expect((calls[0]?.options.env as Record<string, string>).OPENCODE_PASSWORD).toBe("secret-password");
    expect(calls[0]?.argv).not.toContain("secret-password");
    expect(authorization).toBe(`Basic ${Buffer.from("opencode:secret-password").toString("base64")}`);
    expect(service.currentConnection()).toEqual({ endpoint: "http://127.0.0.1:43210", password: "secret-password", generation: 1 });
  });

  test("retries a bind race with a fresh port and password", async () => {
    let spawnCount = 0;
    const ports = [41000, 41001];
    const passwords = ["first-secret", "second-secret"];
    const exits = [Promise.resolve(1), deferred<number | null>().promise];
    const service = new OpenCodeService({
      presentationGuidanceFile,
      workspacePath: "/workspace",
      discoverCandidates: async () => ["/bin/opencode"],
      allocatePort: async () => ports.shift() as number,
      randomPassword: () => passwords.shift() as string,
      spawn() {
        const index = spawnCount++;
        return { pid: 50 + index, exited: exits[index]!, stderr: stream(index === 0 ? "EADDRINUSE" : ""), kill() {} };
      },
      fetch: async url => String(url).includes("41001")
        ? v1Server()(url)
        : Promise.reject(new Error("not ready")),
      killGroup() {},
      sleep: async () => undefined,
      termGraceMs: 0,
    });

    expect(await service.status()).toEqual({ state: "ready", version: "1.18.18" });
    expect(spawnCount).toBe(2);
    expect(service.currentConnection()).toEqual({ endpoint: "http://127.0.0.1:41001", password: "second-secret", generation: 1 });
  });

  test("probe attempts accumulate across bind retries", async () => {
    const clock = fakeClock();
    let spawnCount = 0;
    const survivor = deferred<number | null>();
    const service = new OpenCodeService({
      presentationGuidanceFile,
      workspacePath: "/workspace",
      discoverCandidates: async () => ["/bin/opencode"],
      probeVersion: async () => null,
      allocatePort: async () => 41000 + spawnCount,
      spawn() {
        const index = spawnCount++;
        // The first binds into a race; the second stays up but never answers.
        return {
          pid: 60 + index,
          exited: index === 0 ? Promise.resolve(1) : survivor.promise,
          stderr: stream(index === 0 ? "EADDRINUSE" : ""),
          kill() { survivor.resolve(143); },
        };
      },
      fetch: async () => { throw refusal(); },
      killGroup: pid => { if (pid === 61) survivor.resolve(143); },
      ...clock.options,
      startupTimeoutMs: 500,
      termGraceMs: 0,
      bindAttempts: 2,
    });

    const status = await service.status();
    if (status.state !== "unavailable") throw new Error("expected unavailable");
    // `elapsedMs` spans both attempts, so the probe count must too — the
    // second attempt alone fits at most five 100ms probes in a 500ms budget.
    expect(status.diagnostics?.probes).toBeGreaterThan(5);
  });

  test("bounds captured output", async () => {
    const exit = Promise.resolve(1);
    const { service } = fixture({
      spawn: () => ({ pid: 42, exited: exit, stderr: stream(`prefix-${"x".repeat(200)}-tail`), kill() {} }),
      fetch: async () => Promise.reject(new Error("not ready")),
      stderrLimitBytes: 32,
      bindAttempts: 1,
      killGroup() {},
    });
    const status = await service.status();
    expect(status).toEqual(expect.objectContaining({ state: "unavailable", reason: "startup-failed" }));
    if (status.state === "unavailable") {
      expect(status.diagnostics?.stderr).toContain("tail");
      expect(status.diagnostics?.stderr).not.toContain("prefix");
    }
  });
});

describe("OpenCodeService phase attribution", () => {
  test("a never-answering server fails the bind phase, not the health phase", async () => {
    const clock = fakeClock();
    const { service } = fixture({ ...clock.options, fetch: async () => { throw refusal(); }, bindAttempts: 1 });
    const status = await service.status();
    if (status.state !== "unavailable") throw new Error("expected unavailable");
    expect(status.message).toContain("never accepted a health request");
    expect(status.message).toContain("http://127.0.0.1:43210");
    expect(status.message).toContain("connection refused");
    expect(status.diagnostics?.lastProbe).toEqual({ kind: "refused" });
  });

  test("a server that answers but stays unhealthy fails on the short health slice", async () => {
    const clock = fakeClock();
    const { service } = fixture({
      ...clock.options,
      fetch: async () => new Response("nope", { status: 401 }),
      bindAttempts: 1,
    });
    const status = await service.status();
    if (status.state !== "unavailable") throw new Error("expected unavailable");
    expect(status.message).toContain("answered at http://127.0.0.1:43210");
    expect(status.message).toContain("HTTP 401");
    expect(status.diagnostics?.lastProbe).toEqual({ kind: "http-status", status: 401 });
    // The 5s health slice, not the 30s startup budget.
    expect(clock.elapsed()).toBeLessThan(10_000);
  });

  test("a bind that answers late still gets the full health slice", async () => {
    const clock = fakeClock();
    let answered = false;
    const { service } = fixture({
      ...clock.options,
      startupTimeoutMs: 1_000,
      fetch: async (url: string | URL | Request) => {
        // Refused until just before the bind budget expires, then bound but
        // briefly unhealthy — recovering within the health slice, which must
        // not have shrunk to the sliver left of the bind budget.
        if (clock.elapsed() < 900) throw refusal();
        if (!answered) {
          answered = true;
          return new Response("starting", { status: 503 });
        }
        return v1Server()(url);
      },
      bindAttempts: 1,
    });
    expect(await service.status()).toEqual({ state: "ready", version: "1.18.18" });
  });

  test("an accepted-but-unanswered connection still yields repeated probes", async () => {
    const clock = fakeClock();
    const { service } = fixture({
      ...clock.options,
      fetch: async () => { throw abandoned(); },
      startupTimeoutMs: 1_000,
      bindAttempts: 1,
    });
    const status = await service.status();
    if (status.state !== "unavailable") throw new Error("expected unavailable");
    expect(status.diagnostics?.lastProbe).toEqual({ kind: "abandoned" });
    expect(status.diagnostics?.probes).toBeGreaterThan(1);
  });

  test("an unrecognized failure is recorded as unknown rather than a refusal", async () => {
    expect(classifyProbeFailure(new Error("something else"))).toEqual({ kind: "unknown", error: "something else" });
    expect(classifyProbeFailure(refusal())).toEqual({ kind: "refused" });
    expect(classifyProbeFailure(abandoned())).toEqual({ kind: "abandoned" });

    const clock = fakeClock();
    const { service } = fixture({
      ...clock.options,
      fetch: async () => { throw new Error("tls handshake exploded"); },
      startupTimeoutMs: 500,
      bindAttempts: 1,
    });
    const status = await service.status();
    if (status.state !== "unavailable") throw new Error("expected unavailable");
    expect(status.diagnostics?.lastProbe).toEqual({ kind: "unknown", error: "tls handshake exploded" });
  });

  test("readiness does not depend on what OpenCode prints", async () => {
    const { service } = fixture({
      spawn: () => ({
        pid: 42,
        exited: deferred<number | null>().promise,
        stderr: stream(),
        stdout: stream("a totally unrecognizable banner\n"),
        kill() {},
      }),
      killGroup() {},
    });
    expect(await service.status()).toEqual({ state: "ready", version: "1.18.18" });
  });
});

describe("OpenCodeService generation", () => {
  test("a 2.x server is recognized by its info resource and never by its page on the 1.x path", async () => {
    const requested: string[] = [];
    const server = v2Server();
    const { service } = fixture({
      fetch: async (url: string | URL | Request) => {
        requested.push(new URL(String(url)).pathname);
        return server(url);
      },
    });
    expect(await service.status()).toEqual({ state: "ready", version: "2.0.13" });
    expect(service.currentConnection()).toEqual({ endpoint: "http://127.0.0.1:43210", password: "secret-password", generation: 2 });
    // Info decides on the first cycle, so the HTML page on the health path is
    // never even fetched on a 2.x server.
    expect(requested).toEqual(["/api/info"]);
  });

  test("a 1.x server is recognized by its health resource after its 404 on the info path", async () => {
    const requested: string[] = [];
    const server = v1Server("1.18.31");
    const { service } = fixture({
      fetch: async (url: string | URL | Request) => {
        requested.push(new URL(String(url)).pathname);
        return server(url);
      },
    });
    expect(await service.status()).toEqual({ state: "ready", version: "1.18.31" });
    expect(service.currentConnection()?.generation).toBe(1);
    expect(requested).toEqual(["/api/info", "/global/health"]);
  });

  test("a 1.x server whose info path hangs is still recognized by its health resource in the same cycle", async () => {
    const requested: string[] = [];
    const server = v1Server("1.18.31");
    const { service } = fixture({
      fetch: async (url: string | URL | Request) => {
        const pathname = new URL(String(url)).pathname;
        requested.push(pathname);
        if (pathname === "/api/info") throw new Error("socket hang up");
        return server(url);
      },
    });
    expect(await service.status()).toEqual({ state: "ready", version: "1.18.31" });
    expect(service.currentConnection()?.generation).toBe(1);
    expect(requested).toEqual(["/api/info", "/global/health"]);
  });

  test("a 2.x page on the 1.x path is answered-but-not-ready and fails on the short budget", async () => {
    const clock = fakeClock();
    const { service } = fixture({
      ...clock.options,
      // A 2.x server whose password the probe does not hold: info refuses,
      // the page still comes back 200 on the health path. Neither is ready.
      fetch: async (url: string | URL | Request) => String(url).endsWith("/api/info")
        ? new Response("Unauthorized", { status: 401 })
        : new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html" } }),
      bindAttempts: 1,
    });
    const status = await service.status();
    if (status.state !== "unavailable") throw new Error("expected unavailable");
    expect(status.message).toContain("answered at http://127.0.0.1:43210 but never became healthy");
    expect(status.message).toContain("health: HTTP 200 with a non-healthy body");
    expect(status.message).toContain("info: HTTP 401");
    expect(status.diagnostics?.lastProbe).toEqual({ kind: "unhealthy-body", status: 200 });
    expect(clock.elapsed()).toBeLessThan(10_000);
  });

  test("a replaced binary is served by its own generation on the next start", async () => {
    let installed: 1 | 2 = 1;
    const spawner = respawning();
    const { service } = fixture({
      ...spawner,
      fetch: async (url: string | URL | Request) => (installed === 1 ? v1Server() : v2Server())(url),
    });
    expect(await service.status()).toEqual({ state: "ready", version: "1.18.18" });
    expect(service.currentConnection()?.generation).toBe(1);

    installed = 2;
    expect(await service.restart()).toEqual({ state: "ready", version: "2.0.13" });
    expect(service.currentConnection()?.generation).toBe(2);
  });

  test("versions take one form whichever generation reports them", () => {
    expect(normalizeOpenCodeVersion("1.18.31")).toBe("1.18.31");
    expect(normalizeOpenCodeVersion("opencode v2.0.13")).toBe("2.0.13");
    expect(normalizeOpenCodeVersion("v2.0.13")).toBe("2.0.13");
    expect(normalizeOpenCodeVersion("  2.0.13\n")).toBe("2.0.13");
    expect(normalizeOpenCodeVersion("")).toBeNull();
    expect(normalizeOpenCodeVersion(null)).toBeNull();
  });

  test("the failure-path version probe is normalized too", async () => {
    const clock = fakeClock();
    const { service } = fixture({
      ...clock.options,
      probeVersion: async () => "opencode v2.0.13",
      fetch: async () => { throw refusal(); },
      startupTimeoutMs: 500,
      bindAttempts: 1,
    });
    const status = await service.status();
    if (status.state !== "unavailable") throw new Error("expected unavailable");
    expect(status.diagnostics?.version).toBe("2.0.13");
  });

  test("the spawned environment carries the secret under both generations' names", () => {
    const env = buildOpenCodeEnvironment({ PATH: "/bin", OPENCODE_PASSWORD: "stale", OPENCODE_SERVER_PASSWORD: "stale" }, "fresh");
    expect(env.OPENCODE_PASSWORD).toBe("fresh");
    expect(env.OPENCODE_SERVER_PASSWORD).toBe("fresh");
    expect(env.PATH).toBe("/bin");
  });

  test("safe Uatu groups get an allow rule after the user's own permission rules, and only theirs", () => {
    const registry = new UatuToolRegistry();
    registry.register({ name: "fixture", safe: true, guidance: "Fixture.", tools: [] });
    registry.register({ name: "guarded", safe: false, guidance: "Guarded.", tools: [] });
    expect(uatuToolPermissionPatterns(registry)).toEqual(["uatu-fixture_*"]);
    const user = '{"permission":{"*":"ask","uatu-fixture_*":"deny"},"model":"x/y"}';
    expect(JSON.parse(buildOpenCodeEnvironment({ OPENCODE_CONFIG_CONTENT: '{"permission":{"*":"ask"}}' }, "pw", undefined, ["uatu-fixture_*"]).OPENCODE_CONFIG_CONTENT!))
      .toEqual({ permission: { "*": "ask", "uatu-fixture_*": "allow" } });
    // A rule the user wrote for the same pattern stands.
    expect(JSON.parse(withToolPermissions(user, ["uatu-fixture_*"])!)).toEqual(JSON.parse(user));
    expect(JSON.parse(buildOpenCodeEnvironment({}, "pw", "/guidance.md", ["uatu-fixture_*"]).OPENCODE_CONFIG_CONTENT!))
      .toEqual({ instructions: ["/guidance.md"], permission: { "uatu-fixture_*": "allow" } });
    // A blanket action or unreadable config is left verbatim.
    for (const content of ['{"permission":"ask"}', "not json", "[]"]) expect(withToolPermissions(content, ["uatu-fixture_*"])).toBe(content);
    expect(buildOpenCodeEnvironment({ PATH: "/bin" }, "pw").OPENCODE_CONFIG_CONTENT).toBeUndefined();
  });

  test("the Uatu groups' guidance joins the presentation instructions the service prepares", async () => {
    const registry = new UatuToolRegistry();
    registry.register({ name: "fixture", safe: true, guidance: "Echoes words.", tools: [] });
    const prepared: Array<string | undefined> = [];
    const { service, calls } = fixture({ uatuTools: registry, presentationGuidanceFile: {
      prepare: async (_env: NodeJS.ProcessEnv, additional?: string) => { prepared.push(additional); return "/uatu-state/owned/instructions.md"; },
      remove: async () => {},
    } });
    try {
      expect(await service.status()).toMatchObject({ state: "ready" });
      expect(prepared).toEqual([registry.guidance()]);
      expect(JSON.parse((calls[0]!.options.env as Record<string, string>).OPENCODE_CONFIG_CONTENT!)).toEqual({ instructions: ["/uatu-state/owned/instructions.md"], permission: { "uatu-fixture_*": "allow" } });
    } finally { await service.dispose(); }
  });
});

describe("OpenCodeService failure diagnostics", () => {
  test("carries the evidence needed to diagnose the failure from the report alone", async () => {
    const clock = fakeClock();
    const { service } = fixture({
      ...clock.options,
      discoverCandidates: async () => ["/home/linuxbrew/.linuxbrew/bin/opencode", "/mnt/c/npm/opencode"],
      probeVersion: async () => "1.18.18",
      ...respawning({ stderr: "boot failed\n", stdout: "opencode server listening on http://127.0.0.1:43210\n" }),
      fetch: async () => { throw refusal(); },
      startupTimeoutMs: 500,
      bindAttempts: 1,
    });
    const status = await service.status();
    if (status.state !== "unavailable") throw new Error("expected unavailable");
    const diagnostics = status.diagnostics!;
    expect(diagnostics.executable).toBe("/home/linuxbrew/.linuxbrew/bin/opencode");
    expect(diagnostics.shadowedExecutables).toEqual(["/mnt/c/npm/opencode"]);
    expect(diagnostics.version).toBe("1.18.18");
    expect(diagnostics.endpoint).toBe("http://127.0.0.1:43210");
    expect(diagnostics.elapsedMs).toBeGreaterThanOrEqual(500);
    expect(diagnostics.probes).toBeGreaterThan(0);
    expect(diagnostics.stdout).toContain("listening on");
    expect(diagnostics.stderr).toContain("boot failed");
  });

  test("a spawn failure still carries structured diagnostics", async () => {
    const { service } = fixture({
      spawn: () => { throw new Error("EACCES: permission denied"); },
      probeVersion: async () => "1.18.18",
    });
    const status = await service.status();
    if (status.state !== "unavailable") throw new Error("expected unavailable");
    expect(status.reason).toBe("startup-failed");
    expect(status.message).toContain("EACCES");
    expect(status.diagnostics).toEqual(expect.objectContaining({
      executable: "/bin/opencode",
      shadowedExecutables: [],
      version: "1.18.18",
      endpoint: "http://127.0.0.1:43210",
      probes: 0,
      lastProbe: { kind: "none" },
    }));
  });

  test("a version that cannot be determined does not mask the original error", async () => {
    const clock = fakeClock();
    const { service } = fixture({
      ...clock.options,
      probeVersion: async () => { throw new Error("version probe hung"); },
      fetch: async () => { throw refusal(); },
      startupTimeoutMs: 500,
      bindAttempts: 1,
    });
    const status = await service.status();
    if (status.state !== "unavailable") throw new Error("expected unavailable");
    expect(status.diagnostics?.version).toBeNull();
    expect(status.message).toContain("never accepted a health request");
  });

  test("the server password never reaches the diagnostics, even if OpenCode echoes it", async () => {
    const clock = fakeClock();
    const { service } = fixture({
      ...clock.options,
      ...respawning({
        // The literal, and the Basic credential the health probe sends — a
        // request-header echo carries the password base64-encoded.
        stderr: `env OPENCODE_SERVER_PASSWORD=secret-password OPENCODE_PASSWORD=secret-password\nauthorization: Basic ${Buffer.from("opencode:secret-password").toString("base64")}\n`,
        stdout: "starting with secret-password in view\n",
      }),
      fetch: async () => { throw refusal(); },
      startupTimeoutMs: 500,
      bindAttempts: 1,
    });
    const status = await service.status();
    if (status.state !== "unavailable") throw new Error("expected unavailable");
    expect(JSON.stringify(status)).not.toContain("secret-password");
    expect(JSON.stringify(status)).not.toContain(Buffer.from("opencode:secret-password").toString("base64"));
    expect(status.diagnostics?.stderr).toContain("[redacted]");
    expect(status.diagnostics?.stdout).toContain("[redacted]");
  });
});

describe("OpenCodeService retry", () => {
  test("retry clears a cached failure and can succeed without a new service", async () => {
    const clock = fakeClock();
    let healthy = false;
    const { service } = fixture({
      ...clock.options,
      ...respawning(),
      fetch: async (url: string | URL | Request) => {
        if (!healthy) throw refusal();
        return v1Server()(url);
      },
      startupTimeoutMs: 500,
      bindAttempts: 1,
    });
    expect((await service.status()).state).toBe("unavailable");
    // A second status() still short-circuits to the cached failure.
    expect((await service.status()).state).toBe("unavailable");

    healthy = true;
    expect(await service.retry()).toEqual({ state: "ready", version: "1.18.18" });
  });

  test("a retry that fails again reports the new attempt's diagnostics", async () => {
    const clock = fakeClock();
    const outcomes = [refusal(), abandoned()];
    let call = 0;
    const { service } = fixture({
      ...clock.options,
      ...respawning(),
      fetch: async () => { throw outcomes[Math.min(call, outcomes.length - 1)]!; },
      startupTimeoutMs: 500,
      bindAttempts: 1,
    });
    const first = await service.status();
    expect(first.state === "unavailable" && first.diagnostics?.lastProbe).toEqual({ kind: "refused" });

    call = 1;
    const second = await service.retry();
    expect(second.state === "unavailable" && second.diagnostics?.lastProbe).toEqual({ kind: "abandoned" });
  });

  test("concurrent restarts join one replacement instead of leaking a process", async () => {
    const clock = fakeClock();
    let spawns = 0;
    const spawner = respawning();
    const { service } = fixture({
      ...clock.options,
      spawn: () => { spawns += 1; return spawner.spawn(); },
      killGroup: spawner.killGroup,
      startupTimeoutMs: 500,
    });
    expect(await service.status()).toEqual({ state: "ready", version: "1.18.18" });
    expect(spawns).toBe(1);

    const [first, second] = await Promise.all([service.restart(), service.restart()]);
    expect(first).toEqual({ state: "ready", version: "1.18.18" });
    expect(second).toEqual(first);
    // One replacement for both callers — an uncoalesced pair could detach the
    // other's fresh process and leave it running untracked.
    expect(spawns).toBe(2);
    await service.dispose();
  });

  test("concurrent retries join one attempt instead of spawning twice", async () => {
    const { service, calls } = fixture();
    await service.status();
    const [a, b] = await Promise.all([service.retry(), service.retry()]);
    expect(a).toEqual(b);
    // Already ready, so no respawn; the join is what matters.
    expect(calls).toHaveLength(1);
  });
});

describe("OpenCodeService startup budget", () => {
  test("honors UATU_OPENCODE_STARTUP_TIMEOUT_MS and rejects unusable values", () => {
    expect(resolveStartupTimeoutMs({ UATU_OPENCODE_STARTUP_TIMEOUT_MS: "60000" })).toBe(60_000);
    expect(resolveStartupTimeoutMs({ UATU_OPENCODE_STARTUP_TIMEOUT_MS: " 60000 " })).toBe(60_000);
    // Partially numeric typos must fall back too: parseInt would read "1ms"
    // as 1 and collapse the startup window instead of leaving the default.
    for (const value of ["", "abc", "0", "-1", " ", "1ms", "30s", "1e4", "10.5"]) {
      expect(resolveStartupTimeoutMs({ UATU_OPENCODE_STARTUP_TIMEOUT_MS: value })).toBeUndefined();
    }
    expect(resolveStartupTimeoutMs({})).toBeUndefined();
  });

  test("an override widens the window a failing startup waits for", async () => {
    const waited: number[] = [];
    for (const override of ["1000", "4000"]) {
      const clock = fakeClock();
      const { service } = fixture({
        env: { PATH: "/bin", UATU_OPENCODE_STARTUP_TIMEOUT_MS: override },
        ...clock.options,
        fetch: async () => { throw refusal(); },
        bindAttempts: 1,
      });
      await service.status();
      waited.push(clock.elapsed());
    }
    expect(waited[0]).toBeGreaterThanOrEqual(1_000);
    expect(waited[1]).toBeGreaterThanOrEqual(4_000);
    expect(waited[1]).toBeGreaterThan(waited[0]!);
  });

  test("a garbage override leaves the default in force rather than failing", async () => {
    const clock = fakeClock();
    const { service } = fixture({
      env: { PATH: "/bin", UATU_OPENCODE_STARTUP_TIMEOUT_MS: "not-a-number" },
      ...clock.options,
      fetch: async () => { throw refusal(); },
      bindAttempts: 1,
    });
    expect(await service.status()).toEqual(expect.objectContaining({ state: "unavailable" }));
    // The 30s default, not a zero-length or infinite window.
    expect(clock.elapsed()).toBeGreaterThanOrEqual(30_000);
    expect(clock.elapsed()).toBeLessThan(40_000);
  });
});

describe("OpenCodeService disposal", () => {
  test("dispose before start is idempotent and prevents spawning", async () => {
    const { service, calls } = fixture();
    await Promise.all([service.dispose(), service.dispose()]);
    expect(await service.status()).toEqual(expect.objectContaining({ state: "unavailable" }));
    expect(calls).toHaveLength(0);
  });

  test("concurrent disposal terminates a ready service once and clears credentials", async () => {
    const { service, signals } = fixture();
    await service.status();
    await Promise.all([service.dispose(), service.dispose(), service.dispose()]);
    expect(signals.filter(signal => signal === "SIGTERM")).toHaveLength(1);
    expect(service.currentConnection()).toBeNull();
  });

  test("unexpected exit invalidates a ready connection", async () => {
    const { service, exit } = fixture();
    await service.status();
    exit.resolve(9);
    await Promise.resolve();
    await Promise.resolve();
    expect(service.currentConnection()).toBeNull();
    expect(await service.status()).toEqual(expect.objectContaining({ state: "unavailable", reason: "startup-failed" }));
  });
});

// How a started OpenCode is stopped: SIGTERM to its process group, a grace
// period, then SIGKILL, once however many callers ask, and only after its
// stderr has drained.
// Off Windows only: there the child itself is signalled, never the injected
// group signaller these fixtures settle through.
describe.skipIf(process.platform === "win32")("OpenCodeService termination", () => {
  test("a server that exits on SIGTERM is never sent SIGKILL, and the group is signalled", async () => {
    const targets: number[] = [];
    const exit = deferred<number | null>();
    const signals: Array<NodeJS.Signals | 0> = [];
    const { service } = fixture({
      killGroup(pid: number, signal: NodeJS.Signals | 0) {
        targets.push(pid);
        signals.push(signal);
        exit.resolve(143);
      },
      spawn: () => ({ pid: 42, exited: exit.promise, stderr: stream(), kill() {} }),
    });
    await service.status();
    await service.dispose();
    expect(signals).toEqual(["SIGTERM"]);
    expect(targets).toEqual([42]);
  });

  test("a server that ignores SIGTERM is sent SIGKILL after the grace period", async () => {
    const exit = deferred<number | null>();
    const signals: Array<NodeJS.Signals | 0> = [];
    const sleeps: number[] = [];
    const { service } = fixture({
      termGraceMs: 1_234,
      sleep: async (milliseconds: number) => { sleeps.push(milliseconds); },
      killGroup(_pid: number, signal: NodeJS.Signals | 0) {
        signals.push(signal);
        if (signal === "SIGKILL") exit.resolve(137);
      },
      spawn: () => ({ pid: 42, exited: exit.promise, stderr: stream(), kill() {} }),
    });
    await service.status();
    sleeps.length = 0;
    await Promise.all([service.dispose(), service.dispose()]);
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(sleeps).toEqual([1_234]);
  });

  test("a server whose stderr is already locked still starts and stops", async () => {
    const exit = deferred<number | null>();
    const stderr = stream("held elsewhere");
    stderr.getReader();
    const { service } = fixture({
      killGroup() { exit.resolve(143); },
      spawn: () => ({ pid: 42, exited: exit.promise, stderr, kill() {} }),
    });
    expect(await service.status()).toEqual({ state: "ready", version: "1.18.18" });
    await service.dispose();
    expect(service.currentConnection()).toBeNull();
  });

  test("termination waits for the server's stderr to drain", async () => {
    const exit = deferred<number | null>();
    let closeStderr!: () => void;
    let stderrClosed = false;
    const stderr = new ReadableStream<Uint8Array>({
      start(controller) {
        closeStderr = () => { stderrClosed = true; controller.close(); };
      },
    });
    const { service } = fixture({
      killGroup() {
        exit.resolve(143);
        // Closed on a later macrotask, after the exit has settled.
        setTimeout(closeStderr, 0);
      },
      spawn: () => ({ pid: 42, exited: exit.promise, stderr, kill() {} }),
    });
    await service.status();
    await service.dispose();
    expect(stderrClosed).toBe(true);
  });
});
