import { expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { createPersonalChatPreferencesPane } from "./personal-chat-preferences-pane";
import { settingsPage } from "./pages";

type Saved = { version: 1; revision: number; autoBackgroundOnSteer: boolean };

// The pane over the real Settings markup and a Hub whose answers the test
// scripts: `answer` sees each request and may refuse, delay or fail it.
function setup(answer: (method: string, body: { expectedRevision: number; autoBackgroundOnSteer: boolean } | undefined, saved: Saved) => Promise<Response | undefined> | Response | undefined = () => undefined) {
  const { document, window } = parseHTML(settingsPage("alice"));
  const hub = { saved: { version: 1, revision: 0, autoBackgroundOnSteer: true } as Saved, writes: [] as number[] };
  const pane = createPersonalChatPreferencesPane(document, window as unknown as Window, (async (_url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    if (body) hub.writes.push(body.expectedRevision);
    const scripted = await answer(method, body, hub.saved);
    if (scripted) return scripted;
    if (body) {
      if (body.expectedRevision !== hub.saved.revision) return Response.json({ error: "changed", current: hub.saved }, { status: 409 });
      hub.saved = { version: 1, revision: hub.saved.revision + 1, autoBackgroundOnSteer: body.autoBackgroundOnSteer };
    }
    return Response.json(hub.saved);
  }) as unknown as typeof fetch);
  const input = document.querySelector<HTMLInputElement>("#personal-chat-auto-background")!;
  return {
    document, window, hub, pane, input,
    status: document.querySelector("#personal-chat-preferences-status")!,
    error: document.querySelector<HTMLElement>("#personal-chat-preferences-error")!,
    // What a click does: the switch moves, then its change is handled.
    flip: () => { input.checked = !input.checked; return (input.onchange as unknown as () => Promise<void>)(); },
  };
}

test("a change saves at once, says so only when the Hub confirms, and leaves the switch usable", async () => {
  let release!: () => void;
  const page = setup(method => method === "PUT" ? new Promise<undefined>(resolve => { release = () => resolve(undefined); }) : undefined);
  await page.pane.reload();
  // At rest there is nothing to report.
  expect(page.status.textContent).toBe("");
  expect(page.input.checked).toBe(true);
  const saving = page.flip();
  expect(page.status.textContent).toBe("Saving…");
  expect(page.input.disabled).toBe(false);
  expect(page.hub.saved.autoBackgroundOnSteer).toBe(true);
  release();
  await saving;
  expect(page.status.textContent).toBe("Saved");
  expect(page.hub.saved).toEqual({ version: 1, revision: 1, autoBackgroundOnSteer: false });
  expect(page.error.hidden).toBe(true);
  page.pane.stop();
});

test("a change made while a save is out is saved after it", async () => {
  const releases: Array<() => void> = [];
  const page = setup(method => method === "PUT" ? new Promise<undefined>(resolve => releases.push(() => resolve(undefined))) : undefined);
  await page.pane.reload();
  const saving = page.flip();
  void page.flip();
  // A refresh meanwhile does not disturb it.
  await page.pane.reload();
  expect(page.hub.writes).toEqual([0]);
  releases[0]!();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(page.hub.writes).toEqual([0, 1]);
  releases[1]!();
  await saving;
  expect(page.status.textContent).toBe("Saved");
  expect(page.input.checked).toBe(true);
  expect(page.hub.saved).toEqual({ version: 1, revision: 2, autoBackgroundOnSteer: true });
  page.pane.stop();
});

test("a competing change is never overwritten: the switch shows it, and switching again applies", async () => {
  const page = setup();
  await page.pane.reload();
  page.hub.saved = { version: 1, revision: 2, autoBackgroundOnSteer: true }; // OFF and ON again elsewhere.
  await page.flip();
  expect(page.hub.saved.revision).toBe(2);
  expect(page.input.checked).toBe(true);
  expect(page.status.textContent).toBe("");
  expect(page.error.textContent).toBe("Not saved: this setting was changed on another device. It is ON now; switch it again to change it.");
  // A refresh that finds the same value keeps the explanation on screen.
  await page.pane.reload();
  expect(page.error.hidden).toBe(false);
  await page.flip();
  expect(page.hub.writes).toEqual([0, 2]);
  expect(page.hub.saved).toEqual({ version: 1, revision: 3, autoBackgroundOnSteer: false });
  expect(page.status.textContent).toBe("Saved");
  expect(page.error.hidden).toBe(true);
  page.pane.stop();
});

test("a competing change to the same value needs no attention", async () => {
  const page = setup();
  await page.pane.reload();
  page.hub.saved = { version: 1, revision: 1, autoBackgroundOnSteer: false };
  await page.flip();
  expect(page.input.checked).toBe(false);
  expect(page.status.textContent).toBe("Saved");
  expect(page.error.hidden).toBe(true);
  page.pane.stop();
});

test("an unconfirmed save ends on what the Hub says is saved", async () => {
  for (const stored of [true, false]) {
    const page = setup((method, _body, saved) => {
      if (method !== "PUT") return undefined;
      // The connection is lost, before or after the Hub stored it.
      if (stored) Object.assign(saved, { revision: 1, autoBackgroundOnSteer: false });
      throw new Error("offline");
    });
    await page.pane.reload();
    await page.flip();
    expect(page.input.checked).toBe(!stored);
    expect(page.input.disabled).toBe(false);
    expect(page.status.textContent).toBe("");
    expect(page.error.textContent).toBe(`Could not confirm the change. The saved setting is ${stored ? "OFF" : "ON"}; switch it to try again.`);
    page.pane.stop();
  }
});

test("a setting that cannot be read is disabled and claims nothing, until a read succeeds", async () => {
  let down = false;
  const page = setup(() => down ? Response.json({ error: "unavailable" }, { status: 503 }) : undefined);
  await page.pane.reload();
  down = true;
  await page.flip();
  expect(page.input.disabled).toBe(true);
  expect(page.status.textContent).toBe("Personal chat preferences are unavailable.");
  expect(page.error.textContent).toContain("cannot confirm");
  expect(page.error.textContent).toContain("saved preferences may still apply");
  expect(page.error.textContent).not.toContain("is skipped");
  down = false;
  await page.pane.reload();
  expect(page.input.disabled).toBe(false);
  expect(page.input.checked).toBe(true);
  expect(page.status.textContent).toBe("");
  expect(page.error.hidden).toBe(true);
  page.pane.stop();
});

test("Settings loads personal preferences on entry, focus, visibility and reconnect", async () => {
  const { document, window } = parseHTML(settingsPage("alice"));
  let reads = 0;
  const pane = createPersonalChatPreferencesPane(document, window as unknown as Window, (async () => {
    reads++;
    return Response.json({ version: 1, revision: reads, autoBackgroundOnSteer: reads === 1 });
  }) as unknown as typeof fetch);
  await pane.start();
  window.dispatchEvent(new window.Event("focus"));
  window.dispatchEvent(new window.Event("online"));
  Object.defineProperty(document, "visibilityState", { value: "visible" });
  document.dispatchEvent(new window.Event("visibilitychange"));
  await pane.reload();
  expect(reads).toBe(5);
  expect(document.querySelector<HTMLInputElement>("#personal-chat-auto-background")!.checked).toBe(false);
  pane.stop();
  window.dispatchEvent(new window.Event("focus"));
  expect(reads).toBe(5);
});

test("outdated reads and save completions after stop cannot replace the current pane", async () => {
  const { document, window } = parseHTML(settingsPage("alice"));
  const pending: Array<(response: Response) => void> = [];
  const pane = createPersonalChatPreferencesPane(document, window as unknown as Window, (async () => new Promise<Response>(resolve => pending.push(resolve))) as unknown as typeof fetch);
  const older = pane.reload();
  const newer = pane.reload();
  pending[1]!(Response.json({ version: 1, revision: 2, autoBackgroundOnSteer: false }));
  await newer;
  pending[0]!(Response.json({ version: 1, revision: 0, autoBackgroundOnSteer: true }));
  await older;
  const input = document.querySelector<HTMLInputElement>("#personal-chat-auto-background")!;
  const status = document.querySelector("#personal-chat-preferences-status")!;
  expect(input.checked).toBe(false);
  input.checked = true;
  const save = (input.onchange as unknown as () => Promise<void>)();
  expect(status.textContent).toBe("Saving…");
  pane.stop();
  pending[2]!(Response.json({ version: 1, revision: 3, autoBackgroundOnSteer: true }));
  await save;
  expect(status.textContent).toBe("Saving…");
});

test("the setting's scope and the shells it reaches are stated apart from machine agent logins", () => {
  const { document } = parseHTML(settingsPage("alice"));
  const section = document.querySelector("#personal-chat-preferences-pane")!;
  expect(section.textContent).toContain("Personal chat preferences");
  expect(section.textContent).toContain("Keep workers running when I steer");
  expect(section.querySelector('[role="switch"]')).not.toBeNull();
  expect(section.querySelector(".personal-chat-details")!.textContent).toContain("applies to your account on this Hub.");
  expect(section.textContent).toContain("shell commands");
  expect(document.querySelector("#agent-accounts-pane")!.textContent).toContain("this machine");
});
