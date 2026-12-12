import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { resetAppBasePathForTests } from "../shared/app-url";
import { createLiveChannel, type LiveChannel, type LiveChannelStatus } from "./live-channel";
import { disposeLiveChannel, installLiveChannelForTests, watchPageLifecycle } from "./live";
import { currentSessionRunningFact, onCurrentSessionRunning, resetCurrentSessionRunningForTests } from "./session-running";
import { checkoutStateWord } from "./checkout-model";
import {
  initHubNav,
  installHubNavigationForTests,
  installStopReconcileForTests,
  parseHubState,
  startFailureNeedsHubUnlock,
  startWorkspaceSession,
  workspaceIdFromBasePath,
} from "./hub-nav";

function summary(id: string, running: boolean, displayName = id, path = "/src/" + id) {
  return { id, displayName, path, running };
}

// Polls, a millisecond at a time and at most `attempts` times, until
// `condition` holds. The assertion after it reports a timeout.
async function waitFor(condition: () => boolean, attempts = 100): Promise<void> {
  for (let attempt = 0; attempt < attempts && !condition(); attempt += 1) await Bun.sleep(1);
}

// Resolves once the work already queued has run: every pending microtask
// (a fake fetch's answer and the page's handling of it are microtasks only)
// and every zero-delay timer registered before this call (the stop
// reconcile's schedule in these tests). An ordering, not a delay: used only
// after the positive event a check depends on, to show that something did
// not follow it.
function queuedWorkDone(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0));
}

describe("workspaceIdFromBasePath", () => {
  test("extracts the id from a hub-shaped base path", () => {
    expect(workspaceIdFromBasePath("/s/uatu/")).toBe("uatu");
    expect(workspaceIdFromBasePath("/s/my-project-2/")).toBe("my-project-2");
    expect(workspaceIdFromBasePath("/s/sp%20ace/")).toBe("sp ace");
  });

  test("returns null for the default and non-hub-shaped prefixes", () => {
    expect(workspaceIdFromBasePath("/")).toBeNull();
    expect(workspaceIdFromBasePath("/docs/")).toBeNull();
    expect(workspaceIdFromBasePath("/s/")).toBeNull();
    expect(workspaceIdFromBasePath("/s/a/b/")).toBeNull();
    expect(workspaceIdFromBasePath("/s/%GG/")).toBeNull();
  });
});

describe("startWorkspaceSession", () => {
  const savedFetch = globalThis.fetch;
  const navigations: string[] = [];
  afterEach(() => {
    globalThis.fetch = savedFetch;
    installHubNavigationForTests(null);
    navigations.length = 0;
  });
  const answer = (status: number, body: unknown) => {
    const calls: { url: string; method?: string }[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method });
      return Response.json(body, { status });
    }) as unknown as typeof fetch;
    installHubNavigationForTests(href => navigations.push(href));
    return calls;
  };

  test("posts the hub's start route for the workspace and reports success", async () => {
    const calls = answer(200, { id: "pay ments", running: true });
    const outcome = await startWorkspaceSession("pay ments");
    expect(outcome.ok).toBe(true);
    // Not the current workspace (no hub base path here): nothing to wait for.
    expect(outcome.ok && await outcome.confirmed).toBe("live");
    expect(calls).toEqual([{ url: "/api/hub/sessions/pay%20ments/start", method: "POST" }]);
    expect(navigations).toEqual([]);
  });

  test("a start of the current workspace holds the recovery's reload until the channel confirms, from before the request", async () => {
    const { installManualRecoveryForTests, requestManualRecovery } = await import("./live");
    const html = await Bun.file(`${import.meta.dir}/../index.html`).text();
    const { document, window } = parseHTML(html);
    const meta = document.createElement("meta");
    meta.setAttribute("name", "uatu-base-path");
    meta.setAttribute("content", "/s/uatu/");
    document.head.appendChild(meta);
    const savedDocument = globalThis.document;
    const savedWindow = globalThis.window;
    Reflect.set(globalThis, "document", document);
    Reflect.set(globalThis, "window", window);
    resetAppBasePathForTests();
    try {
      const scheduled: (() => void)[] = [];
      let reloads = 0;
      installManualRecoveryForTests({
        reload: () => { reloads += 1; },
        timers: {
          setTimeout(callback) { scheduled.push(callback); return scheduled.length as unknown as ReturnType<typeof setTimeout>; },
          clearTimeout(timer) { scheduled[(timer as unknown as number) - 1] = () => {}; },
        },
        sessionStopped: () => false,
      });
      const listeners = new Set<(status: "live" | "reconnecting" | "connecting") => void>();
      installLiveChannelForTests({
        connect() {},
        onStatus(listener: (status: "live" | "reconnecting" | "connecting") => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
        suspend() {},
        dispose() {},
      } as unknown as LiveChannel);
      let answerStart!: () => void;
      globalThis.fetch = (async () => {
        await new Promise<void>(resolve => { answerStart = resolve; });
        return Response.json({ id: "uatu", running: true });
      }) as unknown as typeof fetch;
      installHubNavigationForTests(href => navigations.push(href));

      // The start is requested; a recovery is asked for and times out
      // while the hub has not even answered: no reload.
      const started = startWorkspaceSession("uatu");
      const recovery = requestManualRecovery();
      for (const listener of [...listeners]) listener("reconnecting");
      scheduled.at(-1)!();
      await recovery;
      expect(reloads).toBe(0);

      // The channel confirms while the hub's answer is still on the way:
      // the hold goes with the wait, so the next timed-out recovery
      // reloads as it always did, whatever the stalled request does later.
      for (const listener of [...listeners]) listener("live");
      await queuedWorkDone();
      const later = requestManualRecovery();
      scheduled.at(-1)!();
      await later;
      expect(reloads).toBe(1);

      answerStart();
      const outcome = await started;
      expect(outcome.ok).toBe(true);
      expect(outcome.ok && await outcome.confirmed).toBe("live");
    } finally {
      installManualRecoveryForTests(null);
      installLiveChannelForTests(null);
      disposeLiveChannel();
      Reflect.set(globalThis, "document", savedDocument);
      Reflect.set(globalThis, "window", savedWindow);
      resetAppBasePathForTests();
    }
  });

  test("a locked-credential refusal hands off to the dashboard's unlock flow", async () => {
    answer(500, { error: "an assigned SSH credential is locked; unlock it before starting the workspace" });
    expect(await startWorkspaceSession("uatu")).toEqual({ ok: false, unlock: true });
    expect(navigations).toEqual(["/"]);
  });

  test("any other refusal is surfaced with the hub's message, or the status when there is none", async () => {
    answer(409, { error: "a folder mutation is pending" });
    expect(await startWorkspaceSession("uatu")).toEqual({ ok: false, unlock: false, message: "a folder mutation is pending" });
    answer(502, "not json");
    expect(await startWorkspaceSession("uatu")).toEqual({ ok: false, unlock: false, message: "start failed (502)" });
    globalThis.fetch = (async () => { throw new TypeError("network down"); }) as unknown as typeof fetch;
    expect(await startWorkspaceSession("uatu")).toEqual({ ok: false, unlock: false, message: "start failed" });
    expect(navigations).toEqual([]);
  });
});

describe("parseHubState", () => {
  test("keeps a child's explicit repository facts", () => {
    const child = { ...summary("child-a", false, "Old label"), repositoryId: "repo-a", parentId: "a", branch: "feature/login" };
    expect(parseHubState({ workspaces: [child] })?.workspaces[0]).toMatchObject(child);
  });

  test("parseHubState carries the Hub's verified ownership through to the switcher", () => {
    const parsed = parseHubState({
      workspaces: [
        { id: "atlas-ext", running: false, parentId: "atlas", repositoryId: "repo-1", branch: "agent/outside", ownership: "external" },
        { id: "atlas-bogus", running: false, parentId: "atlas", repositoryId: "repo-1", ownership: "invented" },
      ],
    });
    expect(parsed!.workspaces[0]!.ownership).toBe("external");
    expect(parsed!.workspaces[1]!.ownership).toBeUndefined();
  });

  test("unavailable checkouts remain unavailable even while stale activity says running", () => {
    const state = parseHubState({ workspaces: [
      { ...summary("missing", true), repositoryId: "r", parentId: "main", availability: "missing" },
      { ...summary("replaced", true), repositoryId: "r", parentId: "main", availability: "replaced" },
    ] })!;
    const activity = new Map(state.workspaces.map(row => [row.id, { running: true, working: true, awaiting: false, finished: false }]));
    expect(state.workspaces.map(row => checkoutStateWord(row, activity, state.workspaces)?.text)).toEqual(["Missing checkout", "Identity conflict"]);
  });

  // #504: a top-level registration whose folder is gone is reported missing
  // too. The switcher names it the way the dashboard does: a checkout when Hub
  // state says it is one (a linked worktree, a main checkout that can fork,
  // or a main workspace with worktrees still registered under it), and a
  // folder otherwise — a deleted docs workspace is not a checkout.
  test("a missing registration is a checkout or a folder by the dashboard's rule", () => {
    const state = parseHubState({ workspaces: [
      { ...summary("docs", false), availability: "missing" },
      { ...summary("atlas", false), repositoryId: "r", availability: "missing" },
      { ...summary("atlas-a", false), repositoryId: "r", parentId: "atlas", branch: "a", availability: "missing" },
      { ...summary("beacon", false), createWorktree: true, availability: "missing" },
    ] })!;
    const activity = new Map();
    expect(state.workspaces.map(row => checkoutStateWord(row, activity, state.workspaces)?.text))
      .toEqual(["Missing folder", "Missing checkout", "Missing checkout", "Missing checkout"]);
  });

  test("preserves only explicit string source snapshots, never infers from upstream", () => {
    const workspaces = [
      { ...summary("new", false), sourceRef: "release" },
      { ...summary("remote", false), sourceRef: "origin/topic", upstream: "upstream/topic" },
      { ...summary("existing", false), upstream: "origin/main", base: "main" },
      { ...summary("invalid", false), sourceRef: { ref: "main" } },
      { ...summary("empty", false), sourceRef: "" },
    ];
    expect(parseHubState({ workspaces })!.workspaces.map(row => row.sourceRef)).toEqual(["release", "origin/topic", undefined, undefined, undefined]);
  });

  test("extracts well-formed workspace entries with display names and paths", () => {
    const state = parseHubState({
      workspaces: [
        { id: "uatu", displayName: "Uatu Docs", path: "/src/uatu", running: true },
        { id: "junk" },
      ],
    });
    expect(state).toEqual({ workspaces: [{ id: "uatu", displayName: "Uatu Docs", path: "/src/uatu", running: true }] });
  });

  test("pre-display-name hubs fall back to the id as the label", () => {
    const state = parseHubState({ workspaces: [{ id: "uatu", running: false }] });
    expect(state).toEqual({ workspaces: [{ id: "uatu", displayName: "uatu", path: "", running: false }] });
  });

  test("rejects non-hub payloads", () => {
    expect(parseHubState({ workspaces: [] })).toEqual({ workspaces: [] });
    expect(parseHubState({})).toBeNull();
    expect(parseHubState(null)).toBeNull();
  });
});

describe("startFailureNeedsHubUnlock", () => {
  test("locked-credential rejections route to the dashboard's unlock flow", () => {
    // The exact server messages from credential-context resolution.
    expect(startFailureNeedsHubUnlock("an assigned SSH credential is locked; unlock it before starting the workspace")).toBe(true);
    expect(startFailureNeedsHubUnlock("the assigned OpenPGP credential is locked; unlock it before starting the workspace")).toBe(true);
  });

  test("other failures stay inline in the switcher", () => {
    expect(startFailureNeedsHubUnlock("session for 'repo' failed to start: child exited (code 1)")).toBe(false);
    expect(startFailureNeedsHubUnlock("")).toBe(false);
  });
});

describe("initHubNav with the live activity topic", () => {
  const savedGlobals = new Map<string, unknown>();
  const setGlobal = (key: string, value: unknown) => {
    if (!savedGlobals.has(key)) savedGlobals.set(key, Reflect.get(globalThis, key));
    Reflect.set(globalThis, key, value);
  };

  afterEach(() => {
    disposeLiveChannel();
    installLiveChannelForTests(null);
    installHubNavigationForTests(null);
    installStopReconcileForTests(null);
    resetCurrentSessionRunningForTests();
    for (const [key, value] of savedGlobals) Reflect.set(globalThis, key, value);
    savedGlobals.clear();
    resetAppBasePathForTests();
  });

  test("a question elsewhere badges the chip and names the workspace in the open menu; answering clears it", async () => {
    const html = await Bun.file(`${import.meta.dir}/../index.html`).text();
    const { document, window } = parseHTML(html);
    const meta = document.createElement("meta");
    meta.setAttribute("name", "uatu-base-path");
    meta.setAttribute("content", "/s/uatu/");
    document.head.appendChild(meta);
    setGlobal("document", document);
    setGlobal("window", window);
    setGlobal("Node", (window as unknown as Record<string, unknown>).Node);
    resetAppBasePathForTests();

    let stateFetches = 0;
    const workspaces: unknown[] = [
      { id: "uatu", displayName: "Uatu", path: "/src/uatu", running: true },
      { id: "two", displayName: "Payments", path: "/src/two", running: true },
    ];
    setGlobal("fetch", async (url: string) => {
      if (url === "/api/hub/state") {
        stateFetches += 1;
        return Response.json({ workspaces });
      }
      return Response.json({ error: "unexpected" }, { status: 404 });
    });
    let deliver: ((ws: string, activity: { running: boolean; working: boolean; awaiting: boolean; finished?: boolean }) => void) | null = null;
    installLiveChannelForTests({
      onActivity(listener: typeof deliver) { deliver = listener; return () => {}; },
      onStreamOpened() { return () => {}; },
      dispose() {},
    } as unknown as LiveChannel);

    initHubNav();
    const control = document.querySelector<HTMLElement>("#hub-control")!;
    const toggle = document.querySelector<HTMLButtonElement>("#hub-toggle")!;
    const badge = document.querySelector<HTMLElement>("#hub-activity-badge")!;
    const menu = document.querySelector<HTMLElement>("#hub-menu")!;
    await waitFor(() => !control.hidden);
    expect(control.hidden).toBe(false);
    expect(badge.hidden).toBe(true);
    expect(deliver).not.toBeNull();

    // An agent in Payments asks the user a question.
    deliver!("two", { running: true, working: true, awaiting: true });
    expect(badge.hidden).toBe(false);
    expect(badge.className).toBe("hub-activity-badge is-awaiting");
    expect(badge.textContent).toBe("1");
    expect(toggle.getAttribute("aria-label")).toContain("1 workspace awaiting your reply");
    expect(toggle.title).toContain("1 workspace awaiting your reply");

    // The open menu names it, and keeps up without being reopened.
    toggle.dispatchEvent(new window.Event("click", { bubbles: true }));
    expect(menu.hidden).toBe(false);
    const entryState = () => [...menu.querySelectorAll<HTMLElement>(".hub-menu-item")]
      .find(item => item.textContent?.includes("Payments"))
      ?.querySelector<HTMLElement>(".hub-menu-state")?.textContent ?? null;
    expect(entryState()).toBe("Awaiting you");
    // No conversation content or title reaches the menu.
    expect(menu.textContent).not.toContain("question");

    // Answered from another device: the badge falls back to the quieter
    // working note, then clears once the agent goes idle.
    deliver!("two", { running: true, working: true, awaiting: false });
    expect(badge.className).toBe("hub-activity-badge is-working");
    expect(badge.textContent).toBe("");
    expect(toggle.getAttribute("aria-label")).toContain("Agents working in 1 workspace");
    expect(entryState()).toBe("Working");
    deliver!("two", { running: true, working: false, awaiting: false });
    expect(badge.hidden).toBe(true);
    expect(toggle.getAttribute("aria-label")).toMatch(/^Switch\. Working in [^.]+\.$/);
    expect(entryState()).toBeNull();

    // Work finished there unviewed: an accent count pill, the entry named,
    // and the spoken form on the chip. Viewed from another device: gone.
    deliver!("two", { running: true, working: false, awaiting: false, finished: true });
    expect(badge.hidden).toBe(false);
    expect(badge.className).toBe("hub-activity-badge is-finished");
    expect(badge.textContent).toBe("1");
    expect(toggle.getAttribute("aria-label")).toContain("Work finished in 1 workspace");
    expect(entryState()).toBe("Finished");
    expect([...menu.querySelectorAll<HTMLElement>(".hub-menu-state.is-finished")]).toHaveLength(1);
    deliver!("two", { running: true, working: false, awaiting: false, finished: false });
    expect(badge.hidden).toBe(true);
    expect(entryState()).toBeNull();

    // The current workspace stopping elsewhere turns the chip's dot off —
    // and, the list still saying it runs, asks the list once more (one
    // read here; the schedule is the reconcile test's concern).
    installStopReconcileForTests([0]);
    const chipDot = toggle.querySelector<HTMLElement>(".indicator-dot")!;
    expect(chipDot.className).toBe("indicator-dot is-live");
    deliver!("uatu", { running: false, working: false, awaiting: false });
    expect(chipDot.className).toBe("indicator-dot");

    // A workspace the list does not know yet: the list is refetched, and the
    // activity kept meanwhile badges the chip as soon as the entry exists.
    const fetchesBefore = stateFetches;
    workspaces.push({ id: "three", displayName: "New", path: "/src/three", running: true });
    deliver!("three", { running: true, working: false, awaiting: true });
    // Two reads: the one for the unknown workspace, and the stop reconcile's,
    // whose zero-delay timer issues it. The poll wakes in a later timer
    // turn, so the answer to the second read has been handled by then.
    await waitFor(() => !badge.hidden && stateFetches === fetchesBefore + 2);
    expect(stateFetches).toBe(fetchesBefore + 2);
    // The list's stale word on the stopped session does not put the dot back.
    expect(chipDot.className).toBe("indicator-dot");
    expect(badge.className).toBe("hub-activity-badge is-awaiting");
    expect(badge.textContent).toBe("1");
  });

  type Facts = { running: boolean; working: boolean; awaiting: boolean; finished: boolean };
  type Workspace = { id: string; displayName: string; path: string; running: boolean };
  type FakeStream = {
    closed: boolean;
    hello(streamId: string): void;
    activity(ws: string, facts: Facts): void;
    documentState(): void;
    documentUnavailable(): void;
    fail(): void;
    addEventListener(type: string, listener: (event: Event) => void): void;
    close(): void;
  };
  const idle: Facts = { running: true, working: false, awaiting: false, finished: false };
  const working: Facts = { running: true, working: true, awaiting: false, finished: false };
  const awaiting: Facts = { running: true, working: true, awaiting: true, finished: false };
  const stopped: Facts = { running: false, working: false, awaiting: false, finished: false };
  const workspace = (id: string, displayName: string, running = true): Workspace =>
    ({ id, displayName, path: `/src/${id}`, running });

  // A session page at /s/uatu/ on a hub, holding the page's real live channel
  // over fake streams and timers. Its document consumer does what
  // shell/events.ts does: state or `ready` confirms the generation, and
  // `unavailable` invalidates it.
  async function mountHubPage(initial: Workspace[]) {
    const html = await Bun.file(`${import.meta.dir}/../index.html`).text();
    const { document, window } = parseHTML(html);
    const meta = document.createElement("meta");
    meta.setAttribute("name", "uatu-base-path");
    meta.setAttribute("content", "/s/uatu/");
    document.head.appendChild(meta);
    let visibility = "visible";
    Object.defineProperty(document, "visibilityState", { get: () => visibility, configurable: true });
    setGlobal("document", document);
    setGlobal("window", window);
    setGlobal("Node", (window as unknown as Record<string, unknown>).Node);
    resetAppBasePathForTests();

    // The hub answers with its list as it is when asked. While answers are
    // held, each waits for its own release, in request order.
    const hub = {
      workspaces: initial,
      stateFetches: 0,
      starts: [] as string[],
      // How the hub answers a start; null is an immediate 200.
      startAnswer: null as (() => Promise<Response>) | null,
    };
    const held: (() => void)[] = [];
    let holding = false;
    setGlobal("fetch", async (url: string, init?: RequestInit) => {
      const start = /^\/api\/hub\/sessions\/([^/]+)\/start$/.exec(url);
      if (start && init?.method === "POST") {
        hub.starts.push(decodeURIComponent(start[1]!));
        return hub.startAnswer ? hub.startAnswer() : Response.json({ id: start[1], running: true });
      }
      if (url !== "/api/hub/state") return Response.json({ error: "unexpected" }, { status: 404 });
      hub.stateFetches += 1;
      const answer = Response.json({ workspaces: hub.workspaces });
      if (holding) await new Promise<void>(resolve => { held.push(resolve); });
      return answer;
    });

    let cursor = 0;
    const sources: FakeStream[] = [];
    const timers = new Map<number, () => void>();
    let nextTimer = 1;
    const channel = createLiveChannel({
      ws: "uatu",
      activity: true,
      fetcher: async () => Response.json({ ok: true }),
      timers: {
        setTimeout(callback) {
          const id = nextTimer++;
          timers.set(id, callback);
          return id as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout(timer) { timers.delete(timer as unknown as number); },
      },
      openSource: () => {
        const listeners = new Map<string, (event: Event) => void>();
        const emit = (type: string, data?: unknown) =>
          listeners.get(type)?.({ type, data: data === undefined ? undefined : JSON.stringify(data) } as unknown as Event);
        const document = (event: unknown) =>
          emit("live", { ws: "uatu", topic: "document", key: "scope=folder", cursor: `d${++cursor}`, event });
        const stream: FakeStream = {
          closed: false,
          hello: streamId => emit("hello", { streamId }),
          activity: (ws, facts) => emit("live", { ws, topic: "activity", cursor: `a${++cursor}`, event: { kind: "data", data: facts } }),
          documentState: () => document({ kind: "data", data: {} }),
          documentUnavailable: () => document({ kind: "unavailable" }),
          fail: () => emit("error"),
          addEventListener(type, listener) { listeners.set(type, listener); },
          close() { stream.closed = true; },
        };
        sources.push(stream);
        return stream;
      },
    });
    const statuses: LiveChannelStatus[] = [];
    channel.onStatus(status => statuses.push(status));
    const facts: (boolean | null)[] = [];
    onCurrentSessionRunning(fact => facts.push(fact));
    const navigations: string[] = [];
    installHubNavigationForTests(href => navigations.push(href));
    channel.subscribe({ topic: "document", key: "scope=folder" }, {
      data: (_data, _cursor, generation) => channel.confirm(generation),
      ready: generation => channel.confirm(generation),
      unavailable: generation => channel.invalidate(generation),
    });
    installLiveChannelForTests(channel);

    const control = document.querySelector<HTMLElement>("#hub-control")!;
    const toggle = document.querySelector<HTMLButtonElement>("#hub-toggle")!;
    const badge = document.querySelector<HTMLElement>("#hub-activity-badge")!;
    const menu = document.querySelector<HTMLElement>("#hub-menu")!;
    const setVisibility = (next: "visible" | "hidden") => {
      visibility = next;
      document.dispatchEvent(new window.Event("visibilitychange"));
    };
    return {
      hub,
      sources,
      statuses,
      // Every value the session fact took, starting with the unknown it
      // held before the probe.
      facts,
      navigations,
      badge,
      toggle,
      menu,
      latest: () => sources.at(-1)!,
      hold() { holding = true; },
      heldAnswers: () => held.length,
      release: (index: number) => held[index]!(),
      runPendingTimer() {
        const [id, run] = [...timers][0]!;
        timers.delete(id);
        run();
      },
      hide: () => setVisibility("hidden"),
      show: () => setVisibility("visible"),
      // The menu as it renders the moment it opens, before the refresh that
      // opening starts has answered: what the page already believed.
      openMenu() {
        toggle.dispatchEvent(new window.Event("click", { bubbles: true }));
        expect(menu.hidden).toBe(false);
        return [...menu.querySelectorAll<HTMLAnchorElement>(".hub-menu-item")];
      },
      // Boot as the app does: the stream opens, the lifecycle watch is
      // installed, and the switcher probes. Then the stream says hello, the
      // document state lands, and the hub sends its activity snapshot.
      async boot(snapshot: [string, Facts][]) {
        channel.connect();
        watchPageLifecycle();
        initHubNav();
        await waitFor(() => !control.hidden);
        expect(control.hidden).toBe(false);
        sources[0]!.hello("stream-boot");
        sources[0]!.documentState();
        for (const [ws, facts] of snapshot) sources[0]!.activity(ws, facts);
      },
    };
  }
  const hrefs = (items: HTMLAnchorElement[]) => items.map(item => item.getAttribute("href"));

  test("a workspace forgotten while the page was hidden leaves no badge and no Checkouts row, though the stopped current workspace never lets the stream count as live", async () => {
    const page = await mountHubPage([workspace("uatu", "Uatu"), workspace("two", "Payments"), workspace("scratch", "Scratch")]);
    // An agent in Scratch is waiting on the user.
    await page.boot([["uatu", idle], ["two", idle], ["scratch", awaiting]]);
    expect(page.badge.hidden).toBe(false);
    expect(page.badge.className).toBe("hub-activity-badge is-awaiting");

    // The page goes to the background and releases its stream. Meanwhile,
    // from another device, this workspace is stopped, and Scratch is stopped
    // and forgotten.
    page.hide();
    expect(page.sources[0]!.closed).toBe(true);
    page.hub.workspaces = [workspace("uatu", "Uatu", false), workspace("two", "Payments")];

    // Shown again: a replacement stream opens. Nothing is asked of the hub
    // before it says hello.
    const fetchesBefore = page.hub.stateFetches;
    const statusesBefore = page.statuses.length;
    page.show();
    expect(page.sources).toHaveLength(2);
    // A read here would be issued as the stream opens; a later one would
    // still show in the exact count once hello's answer has landed.
    expect(page.hub.stateFetches).toBe(fetchesBefore);

    // It says hello, its snapshot no longer mentions Scratch, and the stopped
    // workspace's document topic is unavailable.
    const replacement = page.latest();
    replacement.hello("stream-shown");
    replacement.activity("uatu", stopped);
    replacement.activity("two", idle);
    replacement.documentUnavailable();

    await waitFor(() => page.badge.hidden === true);
    // The stream never counted as live.
    expect(page.statuses.slice(statusesBefore)).toEqual(["reconnecting"]);
    expect(page.hub.stateFetches).toBe(fetchesBefore + 1);
    expect(page.badge.hidden).toBe(true);
    expect(page.toggle.getAttribute("aria-label")).toMatch(/^Switch\. Working in [^.]+\.$/);
    const entries = hrefs(page.openMenu());
    expect(entries).toContain("/s/two/");
    expect(entries).not.toContain("/s/scratch/");
    expect(page.menu.textContent).not.toContain("Scratch");
    expect(page.menu.textContent).not.toContain("awaiting you");
  });

  for (const [interruption, failedAttempts] of [["a dropped connection", 0], ["a hub restart", 2]] as const) {
    test(`after ${interruption}, the list is read once, when the replacement stream says hello`, async () => {
      const page = await mountHubPage([workspace("uatu", "Uatu"), workspace("two", "Payments"), workspace("scratch", "Scratch")]);
      await page.boot([["uatu", idle], ["two", idle], ["scratch", awaiting]]);
      expect(page.badge.hidden).toBe(false);
      const fetchesBefore = page.hub.stateFetches;

      // The stream is lost; Scratch is forgotten before one is back. While
      // the hub restarts, the first reconnect attempts fail before hello.
      page.sources[0]!.fail();
      page.hub.workspaces = [workspace("uatu", "Uatu"), workspace("two", "Payments")];
      page.runPendingTimer();
      for (let attempt = 0; attempt < failedAttempts; attempt += 1) {
        page.latest().fail();
        page.runPendingTimer();
      }
      expect(page.sources).toHaveLength(2 + failedAttempts);
      // As above: the exact count after hello catches a read issued late.
      expect(page.hub.stateFetches).toBe(fetchesBefore);

      page.latest().hello("stream-back");
      page.latest().activity("uatu", idle);
      page.latest().activity("two", idle);
      await waitFor(() => page.badge.hidden === true);
      expect(page.hub.stateFetches).toBe(fetchesBefore + 1);
      expect(page.badge.hidden).toBe(true);
      expect(hrefs(page.openMenu())).not.toContain("/s/scratch/");

      // The document confirming the stream live asks nothing more.
      const fetchesAtOpen = page.hub.stateFetches;
      page.latest().documentState();
      expect(page.statuses.at(-1)).toBe("live");
      await queuedWorkDone();
      expect(page.hub.stateFetches).toBe(fetchesAtOpen);
    });
  }

  for (const order of ["after", "before"] as const) {
    test(`the reconnect list answer landing ${order} the new stream's activity drops the forgotten workspace and keeps what the stream reported since`, async () => {
      const page = await mountHubPage([workspace("uatu", "Uatu"), workspace("two", "Payments"), workspace("scratch", "Scratch")]);
      await page.boot([["uatu", idle], ["two", idle], ["scratch", awaiting]]);
      page.hide();
      page.hub.workspaces = [workspace("uatu", "Uatu", false), workspace("two", "Payments")];
      page.hold();
      page.show();

      // Hello: the reconnect's request goes out, and its answer is the list
      // as it is at this moment.
      const replacement = page.latest();
      replacement.hello("stream-shown");
      expect(page.heldAnswers()).toBe(1);
      if (order === "before") {
        page.release(0);
        await waitFor(() => page.badge.hidden === true);
        expect(page.badge.hidden).toBe(true);
      }

      // The stream reports: the snapshot, then a workspace registered after
      // that request, whose agent at once asks a question. Scratch is
      // registered again too, and not started.
      page.hub.workspaces = [
        workspace("uatu", "Uatu", false),
        workspace("two", "Payments"),
        workspace("three", "New"),
        workspace("scratch", "Scratch", false),
      ];
      replacement.activity("uatu", stopped);
      replacement.activity("two", working);
      replacement.activity("three", awaiting);
      // "three" is not in the list the page holds, so the list is read again.
      expect(page.heldAnswers()).toBe(2);
      if (order === "after") {
        // The reconnect's answer lands only now. It does not list "three",
        // whose report is newer than the answer and is kept; Scratch's old
        // question, reported before the request, is dropped.
        page.release(0);
        await waitFor(() => page.badge.className === "hub-activity-badge is-working");
        expect(page.badge.className).toBe("hub-activity-badge is-working");
      }

      page.release(1);
      await waitFor(() => page.badge.className === "hub-activity-badge is-awaiting");
      // Only New's question counts: Scratch, listed again but not started,
      // carries nothing of its old one.
      expect(page.badge.className).toBe("hub-activity-badge is-awaiting");
      expect(page.badge.textContent).toBe("1");
      const items = page.openMenu();
      expect(hrefs(items)).toContain("/s/three/");
      const scratch = items.find(item => item.getAttribute("href") === "/s/scratch/");
      expect(scratch?.querySelector(".hub-menu-state")?.textContent).toBe("Stopped");
    });
  }

  test("the stream saying the current workspace stopped is checked against the list on a bounded schedule: a running list keeps the fact, a stopped one publishes it", async () => {
    installStopReconcileForTests([0, 0, 0]);
    const page = await mountHubPage([workspace("uatu", "Uatu"), workspace("two", "Payments")]);
    await page.boot([["uatu", idle], ["two", idle]]);
    expect(page.facts).toEqual([null, true]);
    const fetchesBefore = page.hub.stateFetches;

    // The child is unreachable: the stream says not running, the document
    // topic is unavailable, but the hub's list keeps saying the session
    // runs. The list is asked as many times as the schedule allows, then
    // left alone. No `Stopped`; the chip's dot stays off.
    page.latest().activity("uatu", stopped);
    page.latest().documentUnavailable();
    await waitFor(() => page.hub.stateFetches === fetchesBefore + 3);
    // The third answer has been handled; a fourth read would be queued now.
    await queuedWorkDone();
    expect(page.hub.stateFetches).toBe(fetchesBefore + 3);
    expect(currentSessionRunningFact()).toBe(true);
    expect(page.facts).toEqual([null, true]);
    expect(page.toggle.querySelector(".indicator-dot")!.className).toBe("indicator-dot");

    // The child is back: no read, the fact is untouched.
    page.latest().activity("uatu", idle);
    await queuedWorkDone();
    expect(page.hub.stateFetches).toBe(fetchesBefore + 3);
    expect(currentSessionRunningFact()).toBe(true);

    // Stopped for real, as a stop happens: the child goes first, so the
    // first read still says running; the next sees the table updated.
    page.latest().activity("uatu", stopped);
    await waitFor(() => page.hub.stateFetches === fetchesBefore + 4);
    page.hub.workspaces = [workspace("uatu", "Uatu", false), workspace("two", "Payments")];
    await waitFor(() => currentSessionRunningFact() === false);
    expect(page.hub.stateFetches).toBe(fetchesBefore + 5);
    expect(page.facts).toEqual([null, true, false]);
    expect(page.toggle.querySelector(".indicator-dot")!.className).toBe("indicator-dot");

    // Started from elsewhere: a running report clears it at once, no read.
    page.hub.workspaces = [workspace("uatu", "Uatu"), workspace("two", "Payments")];
    page.latest().activity("uatu", idle);
    expect(currentSessionRunningFact()).toBe(true);
    await queuedWorkDone();
    expect(page.hub.stateFetches).toBe(fetchesBefore + 5);
    expect(page.toggle.querySelector(".indicator-dot")!.className).toBe("indicator-dot is-live");
  });

  test("a list answer already on its way confirms the stop without a second read", async () => {
    installStopReconcileForTests([0, 0]);
    const page = await mountHubPage([workspace("uatu", "Uatu"), workspace("two", "Payments")]);
    await page.boot([["uatu", idle], ["two", idle]]);
    const fetchesBefore = page.hub.stateFetches;

    // A replacement stream's hello reads the list; the stop arrives while
    // that answer is held.
    page.hide();
    page.hub.workspaces = [workspace("uatu", "Uatu", false), workspace("two", "Payments")];
    page.hold();
    page.show();
    page.latest().hello("stream-shown");
    expect(page.heldAnswers()).toBe(1);
    page.latest().activity("uatu", stopped);
    page.latest().documentUnavailable();
    // The reconcile's zero-delay attempt runs, finds the read outstanding,
    // and issues none of its own.
    await queuedWorkDone();
    expect(page.heldAnswers()).toBe(1);
    expect(currentSessionRunningFact()).toBe(true);

    page.release(0);
    await waitFor(() => currentSessionRunningFact() === false);
    expect(page.hub.stateFetches).toBe(fetchesBefore + 1);
  });

  test("a list answer asked for while stopped does not undo a running report that arrived after it", async () => {
    installStopReconcileForTests([0]);
    const page = await mountHubPage([workspace("uatu", "Uatu"), workspace("two", "Payments")]);
    await page.boot([["uatu", idle], ["two", idle]]);
    page.hub.workspaces = [workspace("uatu", "Uatu", false), workspace("two", "Payments")];
    page.latest().activity("uatu", stopped);
    await waitFor(() => currentSessionRunningFact() === false);

    // Opening the menu asks for the list; the answer (stopped) is held.
    page.hold();
    page.openMenu();
    expect(page.heldAnswers()).toBe(1);
    // The session is started meanwhile and the stream says so first.
    page.hub.workspaces = [workspace("uatu", "Uatu"), workspace("two", "Payments")];
    page.latest().activity("uatu", idle);
    expect(currentSessionRunningFact()).toBe(true);

    page.release(0);
    await queuedWorkDone();
    expect(currentSessionRunningFact()).toBe(true);
    expect(page.facts).toEqual([null, true, false, true]);
    expect(page.toggle.querySelector(".indicator-dot")!.className).toBe("indicator-dot is-live");
    // The current workspace is the status card, never a row; it no longer
    // says Stopped or offers Start.
    expect(page.menu.querySelector('.hub-menu-item[href="/s/uatu/"]')).toBeNull();
    expect(page.menu.querySelector("#switcher-status")!.textContent).not.toContain("Stopped");
    expect(page.menu.querySelector("[data-switcher-start]")).toBeNull();
  });

  test("a read already on its way that answers stale does not use up the schedule: the reconcile resumes with its own read", async () => {
    installStopReconcileForTests([0]);
    const page = await mountHubPage([workspace("uatu", "Uatu"), workspace("two", "Payments")]);
    await page.boot([["uatu", idle], ["two", idle]]);
    const fetchesBefore = page.hub.stateFetches;

    // The menu opens and asks for the list; that answer is slow. The stop
    // happens meanwhile: the child goes, and the list catches up later.
    page.hold();
    page.openMenu();
    expect(page.heldAnswers()).toBe(1);
    page.latest().activity("uatu", stopped);
    page.latest().documentUnavailable();
    // As above: the reconcile's attempt finds the read outstanding.
    await queuedWorkDone();
    expect(page.heldAnswers()).toBe(1);
    expect(page.hub.stateFetches).toBe(fetchesBefore + 1);

    // The slow answer is from before the stop: still running. The reconcile
    // reads for itself now, and that read sees the stop.
    page.hub.workspaces = [workspace("uatu", "Uatu", false), workspace("two", "Payments")];
    page.release(0);
    await waitFor(() => page.heldAnswers() === 2);
    expect(currentSessionRunningFact()).toBe(true);
    page.release(1);
    await waitFor(() => currentSessionRunningFact() === false);
    expect(page.hub.stateFetches).toBe(fetchesBefore + 2);
  });

  test("the status card offers Start only on the hub's word, not on an unreachable child", async () => {
    installStopReconcileForTests([0]);
    const page = await mountHubPage([workspace("uatu", "Uatu"), workspace("two", "Payments")]);
    await page.boot([["uatu", idle], ["two", idle]]);
    const fetchesBefore = page.hub.stateFetches;

    // The stream says not running; the list keeps saying running. The
    // reconcile's read, issued from its zero-delay timer, has been answered
    // by the time the poll (a later timer turn) sees it.
    page.latest().activity("uatu", stopped);
    page.latest().documentUnavailable();
    await waitFor(() => page.hub.stateFetches === fetchesBefore + 1);
    expect(page.hub.stateFetches).toBe(fetchesBefore + 1);
    expect(currentSessionRunningFact()).toBe(true);
    const items = page.openMenu();
    // The current workspace is not a row; the card says neither Stopped nor
    // Start, and the chip's dot is dark.
    expect(items.some(item => item.getAttribute("href") === "/s/uatu/")).toBe(false);
    expect(page.toggle.querySelector(".indicator-dot")!.className).toBe("indicator-dot");
    expect(page.menu.querySelector("#switcher-status")!.textContent).not.toContain("Stopped");
    expect(page.menu.querySelector("[data-switcher-start]")).toBeNull();
    expect(page.hub.starts).toEqual([]);
  });

  test("the page's first stream saying hello asks the hub for nothing beyond the boot probe", async () => {
    const page = await mountHubPage([workspace("uatu", "Uatu"), workspace("two", "Payments")]);
    await page.boot([["uatu", idle], ["two", working]]);
    await queuedWorkDone();
    expect(page.hub.stateFetches).toBe(1);
    expect(page.statuses).toEqual(["live"]);
    expect(page.badge.className).toBe("hub-activity-badge is-working");
  });

  test("an older list answer landing last does not bring back a workspace a newer one dropped", async () => {
    const html = await Bun.file(`${import.meta.dir}/../index.html`).text();
    const { document, window } = parseHTML(html);
    const meta = document.createElement("meta");
    meta.setAttribute("name", "uatu-base-path");
    meta.setAttribute("content", "/s/uatu/");
    document.head.appendChild(meta);
    setGlobal("document", document);
    setGlobal("window", window);
    setGlobal("Node", (window as unknown as Record<string, unknown>).Node);
    resetAppBasePathForTests();

    let workspaces = [
      { id: "uatu", displayName: "Uatu", path: "/src/uatu", running: true },
      { id: "scratch", displayName: "Scratch", path: "/src/scratch", running: true },
    ];
    let hold: Promise<void> | null = null;
    setGlobal("fetch", async (url: string) => {
      if (url !== "/api/hub/state") return Response.json({ error: "unexpected" }, { status: 404 });
      // The hub answers with the list as it is now; delivery may be held.
      const answer = Response.json({ workspaces });
      const gate = hold;
      hold = null;
      if (gate) await gate;
      return answer;
    });
    let deliver: ((ws: string, activity: { running: boolean; working: boolean; awaiting: boolean; finished?: boolean }) => void) | null = null;
    installLiveChannelForTests({
      onActivity(listener: typeof deliver) { deliver = listener; return () => {}; },
      onStreamOpened() { return () => {}; },
      dispose() {},
    } as unknown as LiveChannel);

    initHubNav();
    const control = document.querySelector<HTMLElement>("#hub-control")!;
    const toggle = document.querySelector<HTMLButtonElement>("#hub-toggle")!;
    const badge = document.querySelector<HTMLElement>("#hub-activity-badge")!;
    const menu = document.querySelector<HTMLElement>("#hub-menu")!;
    await waitFor(() => !control.hidden);
    deliver!("scratch", { running: true, working: true, awaiting: true });
    expect(badge.hidden).toBe(false);

    // Opening the menu asks for the list; that answer is slow to arrive.
    let release!: () => void;
    hold = new Promise<void>(resolve => { release = resolve; });
    const click = () => toggle.dispatchEvent(new window.Event("click", { bubbles: true }));
    click();
    // Scratch is forgotten; reopening the menu asks again and hears at once.
    workspaces = workspaces.filter(workspace => workspace.id !== "scratch");
    click();
    click();
    await waitFor(() => badge.hidden === true);
    expect(badge.hidden).toBe(true);
    const entries = () => [...menu.querySelectorAll<HTMLAnchorElement>(".hub-menu-item")].map(item => item.getAttribute("href"));
    expect(entries()).not.toContain("/s/scratch/");

    // The first, older answer finally lands.
    release();
    // Its answer is handled; a resurrected entry would be on screen now.
    await queuedWorkDone();
    expect(menu.hidden).toBe(false);
    expect(entries()).not.toContain("/s/scratch/");
    expect(badge.hidden).toBe(true);
  });

  test("activity the stream delivered before the hub probe answered still badges the chip", async () => {
    const html = await Bun.file(`${import.meta.dir}/../index.html`).text();
    const { document, window } = parseHTML(html);
    const meta = document.createElement("meta");
    meta.setAttribute("name", "uatu-base-path");
    meta.setAttribute("content", "/s/uatu/");
    document.head.appendChild(meta);
    setGlobal("document", document);
    setGlobal("window", window);
    setGlobal("Node", (window as unknown as Record<string, unknown>).Node);
    resetAppBasePathForTests();

    // The hub probe is held until the stream has already sent its snapshot.
    let answerState!: () => void;
    const stateHeld = new Promise<void>(resolve => { answerState = resolve; });
    setGlobal("fetch", async (url: string) => {
      if (url === "/api/hub/state") {
        await stateHeld;
        return Response.json({ workspaces: [
          { id: "uatu", displayName: "Uatu", path: "/src/uatu", running: true },
          { id: "two", displayName: "Payments", path: "/src/two", running: true },
        ] });
      }
      return Response.json({ error: "unexpected" }, { status: 404 });
    });
    let live: ((data: string) => void) | null = null;
    const channel = createLiveChannel({
      ws: "uatu",
      activity: true,
      fetcher: async () => Response.json({ ok: true }),
      openSource: () => ({
        addEventListener(type, listener) {
          if (type === "live") live = data => listener({ type, data } as unknown as Event);
        },
        close() {},
      }),
    });
    installLiveChannelForTests(channel);
    channel.connect();

    initHubNav();
    // The per-workspace snapshot the hub sends once, as the stream opens.
    live!(JSON.stringify({ ws: "two", topic: "activity", cursor: "a1", event: { kind: "data", data: { running: true, working: true, awaiting: true } } }));
    answerState();

    const control = document.querySelector<HTMLElement>("#hub-control")!;
    const badge = document.querySelector<HTMLElement>("#hub-activity-badge")!;
    await waitFor(() => !control.hidden);
    expect(control.hidden).toBe(false);
    expect(badge.hidden).toBe(false);
    expect(badge.className).toBe("hub-activity-badge is-awaiting");
    expect(badge.textContent).toBe("1");
    channel.dispose();
  });
});

// Items A and E of the 2026-09-19 live-test decisions: the selector says
// which repository the current checkout belongs to, groups the menu by
// repository, and labels a checkout Uatu did not create for what it is.
describe("the viewed acknowledgement", () => {
  const savedGlobals = new Map<string, unknown>();
  const setGlobal = (key: string, value: unknown) => {
    if (!savedGlobals.has(key)) savedGlobals.set(key, Reflect.get(globalThis, key));
    Reflect.set(globalThis, key, value);
  };

  afterEach(() => {
    disposeLiveChannel();
    installLiveChannelForTests(null);
    resetCurrentSessionRunningForTests();
    for (const [key, value] of savedGlobals) Reflect.set(globalThis, key, value);
    savedGlobals.clear();
    resetAppBasePathForTests();
  });

  type Facts = { running: boolean; working: boolean; awaiting: boolean; finished: boolean };
  const idle: Facts = { running: true, working: false, awaiting: false, finished: false };
  const working: Facts = { running: true, working: true, awaiting: false, finished: false };
  const finished: Facts = { running: true, working: false, awaiting: false, finished: true };

  // A session page at /s/uatu/ whose hub probe answers (or, without a hub,
  // 404s), recording every POST the switcher makes. `answer` stands in for
  // the hub's reply to each POST; it defaults to an immediate 204.
  async function mountPage(options: { hub?: boolean; answer?: () => Promise<Response> } = {}) {
    const html = await Bun.file(`${import.meta.dir}/../index.html`).text();
    const { document, window } = parseHTML(html);
    const meta = document.createElement("meta");
    meta.setAttribute("name", "uatu-base-path");
    meta.setAttribute("content", "/s/uatu/");
    document.head.appendChild(meta);
    let visibility = "visible";
    Object.defineProperty(document, "visibilityState", { get: () => visibility, configurable: true });
    setGlobal("document", document);
    setGlobal("window", window);
    setGlobal("Node", (window as unknown as Record<string, unknown>).Node);
    resetAppBasePathForTests();

    const posts: string[] = [];
    let probes = 0;
    setGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url === "/api/hub/state") {
        probes += 1;
        if (options.hub === false) return Response.json({ error: "not a hub" }, { status: 404 });
        return Response.json({ workspaces: [
          { id: "uatu", displayName: "Uatu", path: "/src/uatu", running: true },
          { id: "two", displayName: "Payments", path: "/src/two", running: true },
        ] });
      }
      if (init?.method === "POST") {
        posts.push(url);
        return options.answer ? options.answer() : new Response(null, { status: 204 });
      }
      return Response.json({ error: "unexpected" }, { status: 404 });
    });
    let deliver: ((ws: string, activity: Facts) => void) | null = null;
    installLiveChannelForTests({
      onActivity(listener: typeof deliver) { deliver = listener; return () => {}; },
      onStreamOpened() { return () => {}; },
      dispose() {},
    } as unknown as LiveChannel);
    initHubNav();
    // A hub's probe answer registers the activity listener; a page without
    // a hub registers nothing once the 404 has been handled.
    if (options.hub === false) await queuedWorkDone();
    else await waitFor(() => deliver !== null);
    expect(probes).toBe(1);
    return {
      document,
      posts,
      deliver: (ws: string, facts: Facts) => deliver!(ws, facts),
      delivered: () => deliver !== null,
      chatInView: (open: boolean) => document.documentElement.setAttribute("data-chat-panel", open ? "open" : "collapsed"),
      hide: () => { visibility = "hidden"; },
      surfaceActive: () => document.dispatchEvent(new window.Event("uatu:chat-surface-active")),
      // Lets the POSTs already answered be handled, as they would be
      // between the hub's answer and the next activity update.
      settle: queuedWorkDone,
    };
  }

  test("posts once when this workspace reads finished while the chat is in view, and not again until the state cycles", async () => {
    const page = await mountPage();
    page.chatInView(true);
    page.deliver("uatu", finished);
    expect(page.posts).toEqual(["/s/uatu/api/activity-viewed"]);
    // Neither a repeat of the same fact nor the surface cue posts again.
    page.deliver("uatu", finished);
    page.surfaceActive();
    await page.settle();
    expect(page.posts).toHaveLength(1);
    // The hub's answer clears it; work runs and finishes once more: posted
    // again.
    page.deliver("uatu", idle);
    page.deliver("uatu", working);
    page.deliver("uatu", finished);
    expect(page.posts).toHaveLength(2);
  });

  test("a finish that arrives while the POST is in flight is acknowledged once the POST succeeds", async () => {
    const held: Array<() => void> = [];
    const page = await mountPage({
      answer: () => new Promise<Response>(resolve => held.push(() => resolve(new Response(null, { status: 204 })))),
    });
    page.chatInView(true);
    page.deliver("uatu", finished);
    expect(page.posts).toHaveLength(1);
    // The hub clears the mark and the next turn runs and finishes, all
    // before the first POST's answer reaches the page.
    page.deliver("uatu", idle);
    page.deliver("uatu", working);
    page.deliver("uatu", finished);
    expect(page.posts).toHaveLength(1);
    // The answer lands; the user is still looking at a finished chat, and
    // nothing else will cue.
    held.shift()!();
    await waitFor(() => page.posts.length === 2);
    expect(page.posts).toHaveLength(2);
    held.shift()!();
    await page.settle();
    // The second answer finds that finish already acknowledged.
    expect(page.posts).toHaveLength(2);
  });

  test("a failing POST re-arms for the next cue without retrying on its own", async () => {
    const page = await mountPage({ answer: async () => new Response(null, { status: 500 }) });
    page.chatInView(true);
    page.deliver("uatu", finished);
    await page.settle();
    expect(page.posts).toHaveLength(1);
    // The next cue retries, once.
    page.surfaceActive();
    await waitFor(() => page.posts.length === 2);
    await page.settle();
    expect(page.posts).toHaveLength(2);
  });

  test("an idle workspace, another workspace's finish, and a hidden chat post nothing; the surface coming into view posts", async () => {
    const page = await mountPage();
    page.chatInView(true);
    page.deliver("uatu", idle);
    page.deliver("uatu", working);
    page.deliver("two", finished);
    page.surfaceActive();
    expect(page.posts).toEqual([]);
    // The chat panel is collapsed: the user cannot see the chat.
    page.chatInView(false);
    page.deliver("uatu", finished);
    expect(page.posts).toEqual([]);
    // Opening the panel is the cue.
    page.chatInView(true);
    page.surfaceActive();
    expect(page.posts).toEqual(["/s/uatu/api/activity-viewed"]);
  });

  test("a hidden page never posts, whatever the panel says", async () => {
    const page = await mountPage();
    page.chatInView(true);
    page.hide();
    page.deliver("uatu", finished);
    page.surfaceActive();
    expect(page.posts).toEqual([]);
  });

  test("a page without a hub never posts", async () => {
    const page = await mountPage({ hub: false });
    page.document.documentElement.setAttribute("data-chat-panel", "open");
    page.surfaceActive();
    expect(page.delivered()).toBe(false);
    expect(page.posts).toEqual([]);
  });
});

describe("initHubNav renders the status card, the chip and the Checkouts rows", () => {
  const savedGlobals = new Map<string, unknown>();
  const setGlobal = (key: string, value: unknown) => {
    if (!savedGlobals.has(key)) savedGlobals.set(key, Reflect.get(globalThis, key));
    Reflect.set(globalThis, key, value);
  };

  afterEach(() => {
    disposeLiveChannel();
    installLiveChannelForTests(null);
    for (const [key, value] of savedGlobals) Reflect.set(globalThis, key, value);
    savedGlobals.clear();
    resetAppBasePathForTests();
  });

  // Boots hub-nav against a parsed index.html and a stubbed hub state, and
  // resolves once the probe has unhidden the control.
  async function mount(basePath: string, workspaces: unknown[]) {
    const html = await Bun.file(`${import.meta.dir}/../index.html`).text();
    const { document, window } = parseHTML(html);
    const meta = document.createElement("meta");
    meta.setAttribute("name", "uatu-base-path");
    meta.setAttribute("content", basePath);
    document.head.appendChild(meta);
    setGlobal("document", document);
    setGlobal("window", window);
    setGlobal("Node", (window as unknown as Record<string, unknown>).Node);
    resetAppBasePathForTests();
    setGlobal("fetch", async (url: string) => {
      if (url !== "/api/hub/state") return Response.json({ error: "unexpected" }, { status: 404 });
      return Response.json({ worktreeApi: "/api/hub/worktrees", workspaces });
    });
    installLiveChannelForTests({
      onActivity() { return () => {}; },
      onStreamOpened() { return () => {}; },
      subscribe() { return { close() {} }; },
      dispose() {},
    } as unknown as LiveChannel);

    initHubNav();
    const control = document.querySelector<HTMLElement>("#hub-control")!;
    await waitFor(() => !control.hidden, 200);
    expect(control.hidden).toBe(false);
    return { document, window };
  }

  test("a refresh keeps the rows as the nodes on screen; with one repository and a plain folder, one list by who needs you", async () => {
    const workspaces = [
      { id: "atlas", displayName: "atlas", path: "/src/atlas", running: true, repositoryId: "repo-1", branch: "main", createWorktree: true },
      { id: "atlas-trst", displayName: "Trst", path: "/src/atlas.worktrees/trst", running: true, repositoryId: "repo-1", parentId: "atlas", branch: "Trst", ownership: "uatu", sourceRef: "main" },
      { id: "atlas-ext", displayName: "agent/outside", path: "/src/atlas-agent", running: false, repositoryId: "repo-1", parentId: "atlas", branch: "agent/outside", ownership: "external" },
      { id: "notes", displayName: "Notes", path: "/src/notes", running: true },
    ];
    const { document, window } = await mount("/s/atlas-trst/", workspaces);
    const toggle = document.querySelector<HTMLElement>("#hub-toggle")!;
    toggle.dispatchEvent(new window.Event("click", { bubbles: true }));
    const menu = document.querySelector<HTMLElement>("#hub-menu")!;
    const row = (id: string) => menu.querySelector<HTMLElement>(`.hub-menu-item[data-workspace-id="${id}"]`)!;
    // Every checkout but the current one, with no headings: the running
    // main checkout and plain folder before the stopped external worktree.
    expect(menu.querySelector("#switcher-checkouts > .switcher-repo-group")).toBeNull();
    expect([...menu.querySelectorAll<HTMLElement>(".hub-menu-item[data-workspace-id]")].map(entry => entry.dataset.workspaceId)).toEqual(["atlas", "notes", "atlas-ext"]);
    // Provenance stays on the dashboard.
    expect(menu.querySelector(".hub-menu-provenance")).toBeNull();

    // Reopening refreshes the list; Notes, stopped meanwhile, shows the
    // refresh has been rendered.
    const atlasRow = row("atlas");
    workspaces[3]!.running = false;
    toggle.dispatchEvent(new window.Event("click", { bubbles: true }));
    toggle.dispatchEvent(new window.Event("click", { bubbles: true }));
    const notesState = () => row("notes").querySelector(".switcher-row-line2")?.textContent;
    await waitFor(() => notesState() === "Stopped", 200);
    expect(notesState()).toBe("Stopped");
    // Identity, compared as a boolean: a linkedom node diff never finishes printing.
    expect(row("atlas") === atlasRow).toBe(true);
  });

  test("a missing docs folder is labelled a folder in the switcher, a missing worktree a checkout", async () => {
    const { document, window } = await mount("/s/notes/", [
      { id: "notes", displayName: "Notes", path: "/src/notes", running: true },
      { id: "docs", displayName: "Docs", path: "/src/docs", running: false, availability: "missing" },
      { id: "atlas", displayName: "atlas", path: "/src/atlas", running: false, repositoryId: "repo-1", branch: "main", createWorktree: true },
      { id: "atlas-gone", displayName: "gone", path: "/src/atlas.worktrees/gone", running: false, repositoryId: "repo-1", parentId: "atlas", branch: "gone", ownership: "uatu", availability: "missing" },
    ]);
    document.querySelector<HTMLElement>("#hub-toggle")!.dispatchEvent(new window.Event("click", { bubbles: true }));
    const menu = document.querySelector<HTMLElement>("#hub-menu")!;
    const row = (id: string) => menu.querySelector<HTMLElement>(`.hub-menu-item[data-workspace-id="${id}"]`)!;
    // The missing folder's row (label, no link, not actionable) is
    // workspace-switcher.e2e's; here, its tooltip and a missing worktree's.
    expect(row("docs").title).toBe("Folder missing. Restore it externally, then choose Retry refresh from its actions.");
    expect(row("atlas-gone").getAttribute("aria-disabled")).toBe("true");
    expect(row("atlas-gone").querySelector(".hub-menu-state.is-stopped")!.textContent).toBe("Missing checkout");
    expect(row("atlas-gone").title).toBe("Checkout missing. Restore it externally, then choose Retry refresh from its actions.");
    expect(row("atlas-gone").hasAttribute("href")).toBe(false);
  });

});

describe("the Checkouts rows in the switcher", () => {
  const savedGlobals = new Map<string, unknown>();
  const setGlobal = (key: string, value: unknown) => {
    if (!savedGlobals.has(key)) savedGlobals.set(key, Reflect.get(globalThis, key));
    Reflect.set(globalThis, key, value);
  };

  afterEach(() => {
    disposeLiveChannel();
    installLiveChannelForTests(null);
    installHubNavigationForTests(null);
    installStopReconcileForTests(null);
    resetCurrentSessionRunningForTests();
    for (const [key, value] of savedGlobals) Reflect.set(globalThis, key, value);
    savedGlobals.clear();
    resetAppBasePathForTests();
  });

  // A hub page on `/s/uatu/` whose list holds the current workspace, a
  // running sibling that shares its display name, and a stopped one.
  async function mountSwitcher(currentRunning: boolean) {
    const html = await Bun.file(`${import.meta.dir}/../index.html`).text();
    const { document, window } = parseHTML(html);
    const meta = document.createElement("meta");
    meta.setAttribute("name", "uatu-base-path");
    meta.setAttribute("content", "/s/uatu/");
    document.head.appendChild(meta);
    setGlobal("document", document);
    setGlobal("window", window);
    setGlobal("Node", (window as unknown as Record<string, unknown>).Node);
    resetAppBasePathForTests();

    const starts: string[] = [];
    const workspaces = [
      { id: "uatu", displayName: "Uatu", path: "/src/uatu", running: currentRunning },
      { id: "twin", displayName: "Uatu", path: "/src/twin", running: true },
      { id: "cold", displayName: "Cold", path: "/src/cold", running: false },
    ];
    let stateReads = 0;
    setGlobal("fetch", async (url: string, init?: { method?: string }) => {
      if (url === "/api/hub/state") {
        stateReads += 1;
        return Response.json({ workspaces });
      }
      const start = /^\/api\/hub\/sessions\/([^/]+)\/start$/.exec(url);
      if (start && init?.method === "POST") {
        starts.push(decodeURIComponent(start[1]!));
        return Response.json({ ok: true });
      }
      return Response.json({ error: "unexpected" }, { status: 404 });
    });
    installLiveChannelForTests({
      onActivity() { return () => {}; },
      onStreamOpened() { return () => {}; },
      // A start of the current workspace waits for the channel to confirm
      // live; the wait subscribes here and is released on teardown.
      onStatus() { return () => {}; },
      dispose() {},
    } as unknown as LiveChannel);
    const navigations: string[] = [];
    installHubNavigationForTests(href => navigations.push(href));

    initHubNav();
    const control = document.querySelector<HTMLElement>("#hub-control")!;
    const toggle = document.querySelector<HTMLButtonElement>("#hub-toggle")!;
    const menu = document.querySelector<HTMLElement>("#hub-menu")!;
    await waitFor(() => !control.hidden);
    expect(control.hidden).toBe(false);
    // linkedom's focus() does not move activeElement; count the calls.
    let toggleFocused = 0;
    toggle.focus = () => { toggleFocused += 1; };

    const list = document.querySelector<HTMLElement>("#switcher-checkouts")!;
    const open = () => {
      toggle.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(menu.hidden).toBe(false);
    };
    const entry = (id: string) => menu.querySelector<HTMLAnchorElement>(`.hub-menu-item[data-workspace-id="${id}"]`)!;
    // A click as the browser dispatches one: cancelable, with the gesture's
    // button and modifiers. Whether the anchor's navigation then happens is
    // what `defaultPrevented` reports.
    const click = (target: HTMLElement, init: { button?: number; metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean } = {}) => {
      const event = Object.assign(new window.Event("click", { bubbles: true, cancelable: true }), { button: 0, ...init });
      target.dispatchEvent(event);
      return event;
    };
    return { document, window, toggle, menu, list, open, entry, click, starts, navigations, workspaces, stateReads: () => stateReads, toggleFocused: () => toggleFocused };
  }

  test("the refresh an opening starts keeps every unchanged entry as the node already on screen", async () => {
    const page = await mountSwitcher(true);
    const readsBefore = page.stateReads();
    page.open();
    const shown = [...page.list.children];
    const twin = page.entry("twin");
    const cold = page.entry("cold");
    // The opening's background read answers with the same list: nothing a
    // pointer, a keyboard focus or an in-flight click is on may be replaced.
    // The read goes out as the menu opens; its answer is handled once the
    // queued work has run, and anything it replaced would be gone by then.
    await waitFor(() => page.stateReads() === readsBefore + 1);
    await queuedWorkDone();
    expect(page.stateReads()).toBe(readsBefore + 1);
    // Identity, compared as booleans: a linkedom node diff never finishes printing.
    expect(page.list.children.length).toBe(shown.length);
    expect([...page.list.children].every((node, index) => node === shown[index])).toBe(true);

    // A changed workspace updates its link in place without replacing the node.
    page.workspaces[1] = { ...page.workspaces[1]!, path: "/src/twin-moved" };
    page.toggle.dispatchEvent(new page.window.Event("click", { bubbles: true }));
    expect(page.menu.hidden).toBe(true);
    page.open();
    await waitFor(() => page.entry("twin").textContent?.includes("twin-moved") === true);
    expect(page.entry("twin").textContent).toContain("…/twin-moved");
    expect(page.entry("twin") === twin).toBe(true);
    expect(page.entry("cold") === cold).toBe(true);
    expect(page.list.children.length).toBe(shown.length);
  });

  // Reopens the menu so its opening's refresh reads `page.workspaces` again,
  // and resolves once the menu shows what `rendered` waits for.
  async function refresh(page: Awaited<ReturnType<typeof mountSwitcher>>, rendered: () => boolean) {
    page.toggle.dispatchEvent(new page.window.Event("click", { bubbles: true }));
    expect(page.menu.hidden).toBe(true);
    page.open();
    await waitFor(rendered);
    expect(rendered()).toBe(true);
  }
  const rowOrder = (menu: HTMLElement) =>
    [...menu.querySelectorAll(".hub-menu-item[data-workspace-id]")].map(node => node.getAttribute("data-workspace-id"));

  test("a workspace inserted above the row being pressed leaves that row the same node", async () => {
    const page = await mountSwitcher(true);
    page.open();
    const twin = page.entry("twin");
    const cold = page.entry("cold");
    page.workspaces.splice(1, 0, { id: "alpha", displayName: "Alpha", path: "/src/alpha", running: true });
    await refresh(page, () => page.entry("alpha") !== null);
    expect(rowOrder(page.menu)).toEqual(["alpha", "twin", "cold"]);
    // Identity, compared as booleans: a linkedom node diff never finishes printing.
    expect(page.entry("twin") === twin).toBe(true);
    expect(page.entry("cold") === cold).toBe(true);
  });

  test("a workspace removed above the row being pressed leaves that row the same node", async () => {
    const page = await mountSwitcher(true);
    page.workspaces.splice(1, 0, { id: "alpha", displayName: "Alpha", path: "/src/alpha", running: true });
    page.open();
    await waitFor(() => page.entry("alpha") !== null);
    const twin = page.entry("twin");
    const cold = page.entry("cold");
    page.workspaces.splice(1, 1);
    await refresh(page, () => page.entry("alpha") === null);
    expect(rowOrder(page.menu)).toEqual(["twin", "cold"]);
    expect(page.entry("twin") === twin).toBe(true);
    expect(page.entry("cold") === cold).toBe(true);
  });

  test("a reordered list keeps every unchanged entry's node and ends in the new order", async () => {
    const page = await mountSwitcher(true);
    page.open();
    const twin = page.entry("twin");
    const cold = page.entry("cold");
    const dashboard = page.menu.querySelector('a[href="/"]');
    // Cold starts running and moves up among the running rows, above twin,
    // keeping its link node intact so a press on it is not lost.
    page.workspaces[2] = { ...page.workspaces[2]!, running: true };
    await refresh(page, () => !page.entry("cold").textContent?.includes("Stopped"));
    expect(rowOrder(page.menu)).toEqual(["cold", "twin"]);
    expect(page.entry("cold") === cold).toBe(true);
    expect(page.entry("twin") === twin).toBe(true);
    expect(page.menu.querySelector('a[href="/"]') === dashboard).toBe(true);
  });

  test("the current workspace is the status card, not a row; a same-named sibling is a link of its own", async () => {
    const page = await mountSwitcher(true);
    page.open();
    expect(page.entry("uatu")).toBeNull();
    expect(page.menu.querySelector("#switcher-status")!.textContent).toContain("Uatu");
    expect(page.menu.querySelector("[data-switcher-start]")).toBeNull();

    // A sibling with the same display name is matched by id, not name: its
    // link navigates as any other running workspace's does, and the path
    // tells them apart.
    const twin = page.entry("twin");
    expect(twin.getAttribute("href")).toBe("/s/twin/");
    expect(twin.textContent).toContain("…/twin");
    expect(twin.getAttribute("aria-label")).toContain("/src/twin");
    expect(page.click(twin).defaultPrevented).toBe(false);
    // Open-elsewhere gestures are the anchor's to handle.
    expect(page.click(twin, { metaKey: true }).defaultPrevented).toBe(false);
    expect(page.navigations).toEqual([]);
  });

});

describe("+ New when main checkouts share a display name", () => {
  const savedGlobals = new Map<string, unknown>();
  const setGlobal = (key: string, value: unknown) => {
    if (!savedGlobals.has(key)) savedGlobals.set(key, Reflect.get(globalThis, key));
    Reflect.set(globalThis, key, value);
  };

  afterEach(() => {
    disposeLiveChannel();
    installLiveChannelForTests(null);
    for (const [key, value] of savedGlobals) Reflect.set(globalThis, key, value);
    savedGlobals.clear();
    resetAppBasePathForTests();
  });

  // Two registered repositories whose main checkouts are both named "docs":
  // legal, and their fork controls both read "Add worktree to docs".
  async function mountTwins() {
    const html = await Bun.file(`${import.meta.dir}/../index.html`).text();
    const { document, window } = parseHTML(html);
    const meta = document.createElement("meta");
    meta.setAttribute("name", "uatu-base-path");
    meta.setAttribute("content", "/s/docs-a/");
    document.head.appendChild(meta);
    setGlobal("document", document);
    setGlobal("window", window);
    setGlobal("Node", (window as unknown as Record<string, unknown>).Node);
    resetAppBasePathForTests();
    const workspaces = [
      { id: "docs-a", displayName: "docs", path: "/src/a/docs", running: true, repositoryId: "repo-a", branch: "main", createWorktree: true },
      { id: "docs-b", displayName: "docs", path: "/src/b/docs", running: true, repositoryId: "repo-b", branch: "main", createWorktree: true },
    ];
    setGlobal("fetch", async (url: string) => {
      if (url !== "/api/hub/state") return Response.json({ error: "unexpected" }, { status: 404 });
      return Response.json({ worktreeApi: "/api/hub/worktrees", workspaces });
    });
    installLiveChannelForTests({
      onActivity() { return () => {}; },
      onStreamOpened() { return () => {}; },
      subscribe() { return { close() {} }; },
      dispose() {},
    } as unknown as LiveChannel);

    initHubNav();
    const control = document.querySelector<HTMLElement>("#hub-control")!;
    const toggle = document.querySelector<HTMLButtonElement>("#hub-toggle")!;
    const menu = document.querySelector<HTMLElement>("#hub-menu")!;
    await waitFor(() => !control.hidden, 200);
    expect(control.hidden).toBe(false);
    const open = () => {
      toggle.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(menu.hidden).toBe(false);
    };
    // Reopens the menu so its opening's refresh reads `workspaces` again, and
    // resolves once the menu shows what `rendered` waits for.
    const refresh = async (rendered: () => boolean) => {
      toggle.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(menu.hidden).toBe(true);
      open();
      await waitFor(rendered);
      expect(rendered()).toBe(true);
    };
    const fork = () => menu.querySelector<HTMLButtonElement>("#switcher-new-slot [data-fork-for]");
    return { document, menu, open, refresh, fork, workspaces };
  }

  test("a refresh that changes another repository keeps + New's node", async () => {
    const page = await mountTwins();
    page.open();
    const fork = page.fork();
    page.workspaces[1] = { ...page.workspaces[1]!, path: "/src/b/docs-moved" };
    await page.refresh(() => page.menu.querySelector('[data-workspace-id="docs-b"]')?.textContent?.includes("docs-moved") === true);
    // Identity, compared as booleans: a linkedom node diff never finishes printing.
    expect(page.fork() === fork).toBe(true);
  });

  test("when the slug was reused before the first /api/hub/state read, uatu-hub-path blocks writing Back for the replacement", async () => {
    const { document, window } = parseHTML(
      `<!doctype html><html><head><meta name="uatu-base-path" content="/s/docs-a/"><meta name="uatu-hub-user" content="YWxpY2U"><meta name="uatu-hub-path" content="/src/original/docs-a"></head><body>`
        + `<div id="hub-control" hidden><button id="hub-toggle"><span id="hub-label"></span></button></div>`
        + `<div id="hub-menu" hidden></div></body></html>`,
    );
    const stored = new Map<string, string>();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    Object.assign(window, {
      location: new URL("http://hub.test/s/docs-a/NOTES.md"),
      localStorage: {
        getItem: (k: string) => stored.get(k) ?? null,
        setItem: (k: string, v: string) => { stored.set(k, v); },
      },
    });
    setGlobal("document", document);
    setGlobal("window", window);
    setGlobal("fetch", async (url: string) => {
      if (url !== "/api/hub/state") return Response.json({ error: "unexpected" }, { status: 404 });
      return Response.json({
        workspaces: [{ id: "docs-a", displayName: "docs-a", path: "/src/replacement/docs-a", running: true }],
      });
    });
    installLiveChannelForTests({
      onActivity() { return () => {}; },
      onStreamOpened() { return () => {}; },
      subscribe() { return { close() {} }; },
      dispose() {},
    } as unknown as LiveChannel);
    initHubNav();
    const control = document.querySelector<HTMLElement>("#hub-control")!;
    await waitFor(() => !control.hidden, 200);
    expect(stored.size).toBe(0);
  });
});
