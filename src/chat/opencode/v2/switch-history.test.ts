// Exercise the real provider and event coverage against the local V2 fixture.
import {
  expect,
  test,
} from "bun:test";
import { startOpenCodeV2Fake } from "../../../../tests/e2e/opencode-v2-fake";
import { createOpenCodeV2Provider } from "./provider";

for (const scenario of [
  "active",
  "idle",
  "malformed",
  "queue",
  "staged",
  "unavailable",
  "uncertain",
] as const) test(`switch checks the complete native inventory outside a small tail: ${scenario}`, async () => {
  const directory = process.cwd(), fake = startOpenCodeV2Fake({ directory });
  let parent = "", child = "", loads = 0, touches = 0, inventories = 0;
  const lifetime = new AbortController();
  const provider = createOpenCodeV2Provider({
    directory,
    endpoint: fake.url,
    fetch: (async (input, init) => {
      const request = new Request(input, init), route = new URL(request.url).pathname;
      if (route.endsWith("/inbox")) return Response.json({ data: scenario === "queue" ? [{
        delivery: "queue",
        id: "native-input",
        payload: { text: "Still waiting" },
        sessionID: parent,
        time: { created: 1 },
        type: "user",
      }] : [] });
      if (route === "/api/session/active") {
        inventories++;
        if (scenario === "unavailable") return new Response(null, { status: 503 });
        return Response.json({ data: scenario === "active" ? { [child]: { status: "running" } } : {} });
      }
      const response = await fetch(request);
      if (route === `/api/session/${parent}` && scenario === "staged") {
        const body = await response.json();
        body.data.revert = { messageID: "u1" };
        return Response.json(body);
      }
      if (!route.endsWith("/message")) return response;
      loads++;
      const data: unknown[] = Array.from({ length: 2_000 }, (_, i) => ({
        id: `u${i}`,
        text: `body ${i}`,
        time: { created: 100 + i },
        type: "user",
      }));
      if (route === `/api/session/${parent}/message`) {
        const launch = (await response.json()).data[0];
        launch.time = { created: 10 };
        launch.content[0].time = { created: 10, ran: 11, completed: 12 };
        if (scenario === "malformed") delete launch.content[0].state.metadata.sessionID;
        data.unshift(launch);
      } else if (scenario !== "uncertain") {
        data.push({ id: "end", outcome: "succeeded", time: { created: 2200 }, type: "idle" });
      }
      return Response.json({ cursor: {}, data });
    }) as typeof fetch,
    observeHistoryConsumption: (_id, messages) => {
      for (const message of messages as Record<string, unknown>[]) {
        if (Object.getOwnPropertyDescriptor(message, "type")?.get) break;
        for (const key of Object.keys(message)) {
          const value = message[key];
          Object.defineProperty(message, key, { get() { touches++; return value; } });
        }
      }
    },
    password: fake.password,
  });
  let pump: Promise<void> | undefined;
  try {
    parent = (await provider.createSession("switch")).id;
    child = fake.launchRequestWorker(parent).childId;
    pump = (async () => { for await (const _event of provider.events(lifetime.signal)) { /* maintain coverage */ } })();
    await provider.waitForEventStream!(AbortSignal.timeout(3000));
    const admission = async () => {
      const [, inbox, , , tail] = await Promise.all([
        provider.getSession(parent),
        provider.listPendingInbox!(parent),
        provider.listPermissions!(),
        provider.listQuestions!(),
        provider.readThreadPage!(parent, { intent: "background", limit: 32 }),
        provider.verifySwitchIdle!(parent),
      ]);
      expect(inbox).toEqual([]);
      expect(tail.items).toHaveLength(32);
      expect(tail.items.every(item => item.type === "user_message")).toBe(true);
    };
    if (scenario === "idle") {
      await admission();
      expect(touches).toBeGreaterThan(2000);
      touches = 0;
      for (let i = 0; i < 3; i++) await admission();
      expect(loads).toBe(2);
      expect(inventories).toBe(4);
      expect(touches).toBeLessThan(2000);
    } else {
      expect(await provider.listPendingInbox!(parent)).toEqual([]);
      const failures = {
        active: "activity",
        malformed: "Background work could not be verified",
        queue: "pending input",
        staged: "staged history",
        unavailable: undefined,
        uncertain: "Background work is running or its status is unknown",
      };
      await expect(admission()).rejects.toThrow(failures[scenario]);
    }
  } finally {
    lifetime.abort();
    await pump;
    await provider.dispose?.();
    await fake.stop();
  }
});
