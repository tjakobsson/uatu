import { describe, expect, test } from "bun:test";

import { acceptFrameMessage, connectFrameBridge, LOAD_PROBE_TIMEOUT_MS, LOAD_READY_GRACE_MS, RENDER_PAGE_LEFT } from "./host";
import { BRIDGE_CHANNEL, BRIDGE_VERSION, envelope, envelopeLoad, newLoadId, parseHostCommand, type FrameMessage, type HostCommand } from "./protocol";

const LOAD_A = newLoadId();
const LOAD_B = newLoadId();
const scroll = envelope({ kind: "scroll", y: 40 }, LOAD_A);
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
// Long enough for an unpaired load's grace period and the probe that follows.
const LEAVE_DECIDED_MS = LOAD_READY_GRACE_MS + LOAD_PROBE_TIMEOUT_MS + 50;

describe("acceptFrameMessage", () => {
  const frame = { name: "frame" };

  test("accepts a valid message from the frame's window with the opaque origin", () => {
    expect(acceptFrameMessage({ source: frame, origin: "null", data: scroll }, frame)).toEqual({ kind: "scroll", y: 40 });
  });

  test("refuses messages from any other window", () => {
    expect(acceptFrameMessage({ source: { name: "other" }, origin: "null", data: scroll }, frame)).toBeNull();
    expect(acceptFrameMessage({ source: null, origin: "null", data: scroll }, frame)).toBeNull();
    expect(acceptFrameMessage({ source: null, origin: "null", data: scroll }, null)).toBeNull();
  });

  test("refuses a frame that has navigated to a real origin", () => {
    expect(acceptFrameMessage({ source: frame, origin: "https://example.com", data: scroll }, frame)).toBeNull();
  });

  test("refuses invalid payloads from the frame itself", () => {
    expect(acceptFrameMessage({ source: frame, origin: "null", data: { channel: BRIDGE_CHANNEL, v: BRIDGE_VERSION, kind: "scroll", y: "x" } }, frame)).toBeNull();
    expect(acceptFrameMessage({ source: frame, origin: "null", data: { channel: BRIDGE_CHANNEL, v: BRIDGE_VERSION, kind: "unknown" } }, frame)).toBeNull();
  });
});

function harness() {
  const listeners = new Set<(event: MessageEvent) => void>();
  const target = {
    addEventListener: (_: string, listener: (event: MessageEvent) => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: (event: MessageEvent) => void) => listeners.delete(listener),
  } as unknown as Window;
  // What the host posted to the frame, probes aside (`probes` counts those).
  const sent: Array<{ command: HostCommand | null; load: string | null; targetOrigin: string }> = [];
  let probes = 0;
  // Whether the frame has a src: without one, a load is the initial about:blank.
  // `document`: the load id of the bridge in the document the frame shows
  // now, which answers a probe; null for a document without the bridge.
  const frameState: { hasSrc: boolean; document: string | null } = { hasSrc: true, document: null };
  const contentWindow = {
    postMessage: (data: unknown, targetOrigin: string) => {
      const command = parseHostCommand(data);
      if (command?.kind === "probe") {
        probes += 1;
        const answering = frameState.document;
        if (answering !== null) setTimeout(() => deliver(envelope({ kind: "present", requestId: command.requestId }, answering)), 0);
        return;
      }
      sent.push({ command, load: envelopeLoad(data), targetOrigin });
    },
  };
  const loadListeners = new Set<() => void>();
  const iframe = {
    contentWindow,
    hasAttribute: (name: string) => name === "src" && frameState.hasSrc,
    addEventListener: (_: string, listener: () => void) => loadListeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => loadListeners.delete(listener),
  } as unknown as HTMLIFrameElement;
  const deliver = (data: unknown, source: unknown = contentWindow, origin = "null") => {
    for (const listener of listeners) listener({ data, source, origin } as MessageEvent);
  };
  const frameSays = (message: FrameMessage, load = LOAD_A) => deliver(envelope(message, load));
  // The frame element's `load` event: a document finished loading in it.
  const frameLoaded = () => { for (const listener of loadListeners) listener(); };
  return { target, iframe, sent, deliver, frameSays, frameLoaded, listeners, loadListeners, frameState, probes: () => probes };
}

describe("connectFrameBridge", () => {
  test("only the bound document can announce that it left", () => {
    const { target, iframe, frameSays } = harness();
    let unloads = 0;
    connectFrameBridge(iframe, { onUnload: () => { unloads++; } }, { window: target });
    frameSays({ kind: "ready" });
    frameSays({ kind: "unload" }, LOAD_B);
    expect(unloads).toBe(0);
    frameSays({ kind: "unload" });
    frameSays({ kind: "unload" });
    expect(unloads).toBe(1);
  });

  test("routes accepted messages of the bound load to handlers and ignores forged ones", () => {
    const { target, iframe, deliver, frameSays } = harness();
    const seen: unknown[] = [];
    connectFrameBridge(iframe, {
      onReady: () => seen.push("ready"),
      onScroll: y => seen.push(["scroll", y]),
      onSelection: selection => seen.push(["selection", selection?.text ?? null]),
      onCspViolation: violation => seen.push(["csp", violation.directive]),
      onMarks: (elements, limited) => seen.push(["marks", elements.map(element => element.elementPath), limited]),
      onPickCancel: () => seen.push("pick-cancel"),
      onFind: keys => seen.push(["find", keys.ctrl, keys.shift]),
    }, { window: target });
    frameSays({ kind: "ready" });
    deliver(scroll);
    frameSays({ kind: "selection", requestId: null, selection: { text: "hi", truncated: false, elementPath: "p", lines: null, rect: null } });
    frameSays({ kind: "csp-violation", violation: { directive: "img-src", blockedUrl: "https://x/" } });
    frameSays({ kind: "marks", elements: [{ text: "Plans", truncated: false, elementPath: "h2", lines: { start: 6, end: 6 } }, { text: "Lede", truncated: false, elementPath: "p", lines: null }], limited: false });
    frameSays({ kind: "pick-cancel" });
    frameSays({ kind: "find", ctrl: true, meta: false, shift: false });
    deliver(scroll, { other: true });
    deliver({ ...scroll, y: -5 });
    deliver(envelope({ kind: "marks", elements: [{ text: 1 }], limited: false } as never, LOAD_A));
    frameSays({ kind: "marks", elements: [], limited: false }, LOAD_B);
    // No load id, or another document's.
    deliver({ channel: BRIDGE_CHANNEL, v: BRIDGE_VERSION, kind: "scroll", y: 1 });
    frameSays({ kind: "scroll", y: 2 }, LOAD_B);
    expect(seen).toEqual(["ready", ["scroll", 40], ["selection", "hi"], ["csp", "img-src"], ["marks", ["h2", "p"], false], "pick-cancel", ["find", true, false]]);
  });

  test("requestSelection matches the answer by request id and load, and times out to null", async () => {
    const { target, iframe, frameSays, sent } = harness();
    const bridge = connectFrameBridge(iframe, {}, { window: target });
    frameSays({ kind: "ready" });
    const answered = bridge.requestSelection();
    expect(sent.at(-1)).toEqual({ command: { kind: "get-selection", requestId: 1 }, load: LOAD_A, targetOrigin: "*" });
    const quote = { text: "quote", truncated: false, elementPath: "h2", lines: { start: 2, end: 3 }, rect: { x: 0, y: 0, width: 10, height: 10 } };
    frameSays({ kind: "selection", requestId: 99, selection: null });
    frameSays({ kind: "selection", requestId: 1, selection: { ...quote, text: "forged" } }, LOAD_B);
    frameSays({ kind: "selection", requestId: 1, selection: quote });
    expect((await answered)?.text).toBe("quote");
    expect(await bridge.requestSelection(5)).toBeNull();
  });

  test("restoreScroll sends a clamped command; dispose detaches and settles pending requests", async () => {
    const { target, iframe, sent, listeners, loadListeners, frameSays } = harness();
    const bridge = connectFrameBridge(iframe, {}, { window: target });
    frameSays({ kind: "ready" });
    bridge.restoreScroll(-20);
    bridge.restoreScroll(310.6);
    bridge.setPicker(true);
    bridge.clearPicker();
    bridge.setPicker(false);
    expect(sent.map(entry => entry.command)).toEqual([
      { kind: "restore-scroll", y: 0 }, { kind: "restore-scroll", y: 311 },
      { kind: "picker", on: true }, { kind: "picker-clear" }, { kind: "picker", on: false },
    ]);
    expect(sent.every(entry => entry.load === LOAD_A)).toBe(true);
    const pending = bridge.requestSelection(60_000);
    bridge.dispose();
    expect(await pending).toBeNull();
    expect(listeners.size).toBe(0);
    expect(loadListeners.size).toBe(0);
  });

  test("clearSelection names the quoted selection, goes only to the bound load and never waits for the next one", () => {
    const { target, iframe, sent, frameSays, frameLoaded } = harness();
    const bridge = connectFrameBridge(iframe, {}, { window: target });
    // Before any ready: nothing to clear, and nothing queued for later.
    bridge.clearSelection(1);
    frameSays({ kind: "ready" });
    frameLoaded();
    expect(sent).toEqual([]);
    bridge.clearSelection(2);
    expect(sent).toEqual([{ command: { kind: "clear-selection", id: 2 }, load: LOAD_A, targetOrigin: "*" }]);
    // Between documents the old page is gone, and the next has no selection.
    frameSays({ kind: "unload" });
    bridge.clearSelection(2);
    frameSays({ kind: "ready" }, LOAD_B);
    frameLoaded();
    expect(sent).toHaveLength(1);
  });

  test("commands wait for the bridge's ready and then go to that load", () => {
    const { target, iframe, sent, frameSays, frameLoaded, frameState } = harness();
    frameState.hasSrc = false;
    const bridge = connectFrameBridge(iframe, {}, { window: target });
    // The initial about:blank load, before the frame has a src: no document.
    frameLoaded();
    frameState.hasSrc = true;
    bridge.setPicker(true);
    expect(sent).toEqual([]);
    frameSays({ kind: "ready" });
    frameLoaded();
    expect(sent).toEqual([{ command: { kind: "picker", on: true }, load: LOAD_A, targetOrigin: "*" }]);
  });

  test("after unload, commands wait; a new load's ready takes them, and requests to the old load fail", async () => {
    const { target, iframe, sent, frameSays, frameLoaded } = harness();
    const bridge = connectFrameBridge(iframe, {}, { window: target });
    frameSays({ kind: "ready" });
    frameLoaded();
    const unanswered = bridge.render("info", {}, 60_000);
    frameSays({ kind: "unload" });
    const waiting = bridge.render("snapshot", {}, 60_000);
    expect(sent.map(entry => entry.load)).toEqual([LOAD_A]);
    frameSays({ kind: "ready" }, LOAD_B);
    frameLoaded();
    expect(await unanswered).toEqual({ ok: false, error: "The render page moved to another page before answering." });
    expect(sent.map(entry => [entry.command?.kind, entry.load])).toEqual([["render", LOAD_A], ["render", LOAD_B]]);
    // An answer from the old load does not count; the new load's does.
    frameSays({ kind: "render-result", requestId: 2, result: { ok: true, data: { from: "a" } } }, LOAD_A);
    frameSays({ kind: "render-result", requestId: 2, result: { ok: true, data: { from: "b" } } }, LOAD_B);
    expect(await waiting).toEqual({ ok: true, data: { from: "b" } });
  });

  test("a document that loads without the bridge retires the channel: nothing more is sent to it", async () => {
    const { target, iframe, sent, frameSays, frameLoaded } = harness();
    let left = 0;
    const bridge = connectFrameBridge(iframe, { onLeave: () => { left += 1; } }, { window: target });
    frameSays({ kind: "ready" });
    frameLoaded();
    const pending = bridge.render("snapshot", {}, 60_000);
    // The page navigated itself elsewhere: its bridge never said unload (a
    // crash, say), and the next document has no bridge.
    frameLoaded();
    const fill = bridge.render("fill", { ref: "e1", text: "secret" }, 60_000);
    const selection = bridge.requestSelection(60_000);
    await wait(LEAVE_DECIDED_MS);
    expect(left).toBe(1);
    expect(await pending).toEqual({ ok: false, error: RENDER_PAGE_LEFT });
    expect(await fill).toEqual({ ok: false, error: RENDER_PAGE_LEFT });
    expect(await selection).toBeNull();
    expect(await bridge.render("click", { ref: "e1" })).toEqual({ ok: false, error: RENDER_PAGE_LEFT });
    expect(sent.map(entry => entry.command?.kind)).toEqual(["render"]);
    // A bridge that starts again (a workspace page) binds anew.
    frameSays({ kind: "ready" }, LOAD_B);
    bridge.setPicker(true);
    expect(sent.at(-1)).toEqual({ command: { kind: "picker", on: true }, load: LOAD_B, targetOrigin: "*" });
  });

  test("a document's load event may precede its ready; the next document without the bridge still retires the channel", async () => {
    const { target, iframe, frameSays, frameLoaded, sent } = harness();
    let left = 0;
    const bridge = connectFrameBridge(iframe, { onLeave: () => { left += 1; } }, { window: target });
    frameLoaded();
    expect(bridge.isBound()).toBe(false);
    frameSays({ kind: "ready" });
    expect(bridge.isBound()).toBe(true);
    bridge.setPicker(true);
    expect(sent.at(-1)?.load).toBe(LOAD_A);
    // The page leaves; its unload message is lost (the browser may drop a
    // message from a document being unloaded).
    frameLoaded();
    expect(bridge.isBound()).toBe(false);
    bridge.setPicker(false);
    await wait(LEAVE_DECIDED_MS);
    expect(left).toBe(1);
    expect(sent.map(entry => entry.command)).toEqual([{ kind: "picker", on: true }]);
  });

  test("a document restored from the back/forward cache binds the channel without a load, and a later load without the bridge still retires it", async () => {
    const { target, iframe, frameSays, frameLoaded, sent } = harness();
    let left = 0;
    let readies = 0;
    const bridge = connectFrameBridge(iframe, { onLeave: () => { left += 1; }, onReady: () => { readies += 1; } }, { window: target });
    frameSays({ kind: "ready" });
    frameLoaded();
    frameSays({ kind: "unload" });
    frameLoaded();
    frameSays({ kind: "ready" }, LOAD_B);
    frameSays({ kind: "unload" }, LOAD_B);
    // Back: the first document returns from the cache. No frame load event
    // comes with it.
    frameSays({ kind: "restored" });
    expect(readies).toBe(3);
    bridge.setPicker(true);
    expect(sent.at(-1)).toEqual({ command: { kind: "picker", on: true }, load: LOAD_A, targetOrigin: "*" });
    // The page then leaves the workspace: a load with no bridge.
    frameLoaded();
    await wait(LEAVE_DECIDED_MS);
    expect(left).toBe(1);
    expect(await bridge.render("click", { ref: "e1" })).toEqual({ ok: false, error: RENDER_PAGE_LEFT });
  });

  test("a restore that follows a load without the bridge cancels the pending leave", async () => {
    const { target, iframe, frameSays, frameLoaded } = harness();
    let left = 0;
    connectFrameBridge(iframe, { onLeave: () => { left += 1; } }, { window: target });
    frameSays({ kind: "ready" });
    frameLoaded();
    frameSays({ kind: "unload" });
    frameLoaded();
    frameSays({ kind: "restored" });
    await wait(LEAVE_DECIDED_MS);
    expect(left).toBe(0);
  });

  test("a document that leaves before its own load fires does not swallow the next document's load", async () => {
    const { target, iframe, frameSays, frameLoaded } = harness();
    let left = 0;
    connectFrameBridge(iframe, { onLeave: () => { left += 1; } }, { window: target });
    // The bridge says ready at DOMContentLoaded, then the page navigates away
    // before its load event: that load is aborted and never fires.
    frameSays({ kind: "ready" });
    frameSays({ kind: "unload" });
    // The next document has no bridge.
    frameLoaded();
    await wait(LEAVE_DECIDED_MS);
    expect(left).toBe(1);
  });

  test("a load the host starts after the channel retired is checked again", async () => {
    const { target, iframe, frameLoaded } = harness();
    let left = 0;
    const bridge = connectFrameBridge(iframe, { onLeave: () => { left += 1; } }, { window: target });
    // A followed link left the workspace: the channel retired.
    frameLoaded();
    await wait(LEAVE_DECIDED_MS);
    expect(left).toBe(1);
    // Back: the host loads a workspace page again, which (redirecting away
    // before its bridge starts) also loads without the bridge.
    bridge.expectLoad();
    frameLoaded();
    await wait(LEAVE_DECIDED_MS);
    expect(left).toBe(2);
  });

  test("a ready that arrives just after its frame load does not retire the channel", async () => {
    const { target, iframe, frameSays, frameLoaded } = harness();
    let left = 0;
    connectFrameBridge(iframe, { onLeave: () => { left += 1; } }, { window: target });
    frameSays({ kind: "ready" });
    frameLoaded();
    frameSays({ kind: "unload" });
    frameLoaded();
    frameSays({ kind: "ready" }, LOAD_B);
    await wait(LEAVE_DECIDED_MS);
    expect(left).toBe(0);
  });

  // An iframe `load` event names no document, so a load left over from a
  // page without the bridge cannot be told from the next page's own load by
  // counting: the host asks the document now in the frame instead.
  test("a load without the bridge, then a workspace page's ready and load within the grace period, keeps the channel", async () => {
    const { target, iframe, frameSays, frameLoaded, frameState, sent } = harness();
    let left = 0;
    const bridge = connectFrameBridge(iframe, { onLeave: () => { left += 1; } }, { window: target });
    frameSays({ kind: "ready" });
    frameLoaded();
    // The stopped page (or an external page) loads: no bridge.
    frameLoaded();
    // Within the grace period a workspace page loads: ready, then its load.
    frameState.document = LOAD_B;
    frameSays({ kind: "ready" }, LOAD_B);
    frameLoaded();
    expect(bridge.isBound()).toBe(false);
    bridge.setPicker(true);
    await wait(LEAVE_DECIDED_MS);
    expect(left).toBe(0);
    expect(bridge.isBound()).toBe(true);
    expect(sent.at(-1)).toEqual({ command: { kind: "picker", on: true }, load: LOAD_B, targetOrigin: "*" });
  });

  test("a load without the bridge, then a workspace page's load and ready within the grace period, keeps the channel", async () => {
    const { target, iframe, frameSays, frameLoaded, frameState, sent } = harness();
    let left = 0;
    const bridge = connectFrameBridge(iframe, { onLeave: () => { left += 1; } }, { window: target });
    frameLoaded();
    frameState.document = LOAD_B;
    frameLoaded();
    frameSays({ kind: "ready" }, LOAD_B);
    await wait(LEAVE_DECIDED_MS);
    expect(left).toBe(0);
    bridge.setPicker(true);
    expect(sent.at(-1)).toEqual({ command: { kind: "picker", on: true }, load: LOAD_B, targetOrigin: "*" });
  });

  test("a workspace page whose load comes after the grace period of an earlier load without the bridge keeps the channel", async () => {
    const { target, iframe, frameSays, frameLoaded, frameState, sent } = harness();
    let left = 0;
    const bridge = connectFrameBridge(iframe, { onLeave: () => { left += 1; } }, { window: target });
    frameLoaded();
    frameState.document = LOAD_B;
    frameSays({ kind: "ready" }, LOAD_B);
    // A slow image holds the page's load event past the grace period.
    await wait(LOAD_READY_GRACE_MS + 50);
    frameLoaded();
    bridge.setPicker(true);
    await wait(LEAVE_DECIDED_MS);
    expect(left).toBe(0);
    expect(sent.at(-1)).toEqual({ command: { kind: "picker", on: true }, load: LOAD_B, targetOrigin: "*" });
  });

  test("a load without the bridge after such a recovery still retires the channel, and only a page without the bridge is probed for nothing", async () => {
    const { target, iframe, frameSays, frameLoaded, frameState, sent, probes } = harness();
    let left = 0;
    const bridge = connectFrameBridge(iframe, { onLeave: () => { left += 1; } }, { window: target });
    frameLoaded();
    frameState.document = LOAD_B;
    frameSays({ kind: "ready" }, LOAD_B);
    frameLoaded();
    await wait(LEAVE_DECIDED_MS);
    expect(left).toBe(0);
    // The workspace page then takes the frame outside the workspace.
    frameState.document = null;
    frameLoaded();
    await wait(LEAVE_DECIDED_MS);
    expect(left).toBe(1);
    expect(probes()).toBeGreaterThan(0);
    expect(await bridge.render("click", { ref: "e1" })).toEqual({ ok: false, error: RENDER_PAGE_LEFT });
    expect(sent).toEqual([]);
  });

  test("an unmatched load is probed, the answer binds the document that gave it, and a present that answers no probe is ignored", async () => {
    const { target, iframe, frameSays, frameLoaded, frameState, probes, sent } = harness();
    let left = 0;
    const bridge = connectFrameBridge(iframe, { onLeave: () => { left += 1; } }, { window: target });
    frameState.document = LOAD_A;
    frameSays({ kind: "ready" });
    frameLoaded();
    frameLoaded();
    // A present nobody asked for binds nothing.
    frameSays({ kind: "present", requestId: 77 }, LOAD_B);
    bridge.setPicker(true);
    expect(sent).toEqual([]);
    await wait(LEAVE_DECIDED_MS);
    expect(probes()).toBe(1);
    expect(left).toBe(0);
    // The probe's answer bound the load that gave it; the waiting command went there.
    expect(sent).toEqual([{ command: { kind: "picker", on: true }, load: LOAD_A, targetOrigin: "*" }]);
  });
});
