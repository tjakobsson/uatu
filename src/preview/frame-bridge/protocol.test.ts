import { describe, expect, test } from "bun:test";

import { ANY_LOAD, BRIDGE_CHANNEL, BRIDGE_LIMITS, BRIDGE_VERSION, envelope, envelopeLoad, newLoadId, parseFrameMessage, parseHostCommand } from "./protocol";

const wire = (payload: Record<string, unknown>) => ({ channel: BRIDGE_CHANNEL, v: BRIDGE_VERSION, ...payload });
const element = { text: "Choose your plan", truncated: false, elementPath: "main > section.pricing > h2", lines: { start: 42, end: 57 } };
const selection = { ...element, rect: { x: -4, y: 120.5, width: 300, height: 20 } };

describe("frame messages", () => {
  test("valid messages parse to copies holding only known fields", () => {
    expect(parseFrameMessage(wire({ kind: "ready", extra: 1 }))).toEqual({ kind: "ready" });
    expect(parseFrameMessage(wire({ kind: "selection", requestId: null, selection: { ...selection, extra: "x" } })))
      .toEqual({ kind: "selection", requestId: null, selection });
    expect(parseFrameMessage(wire({ kind: "selection", requestId: 7, selection: null }))).toEqual({ kind: "selection", requestId: 7, selection: null });
    // The frame's identity for the selection, echoed back by clear-selection.
    expect(parseFrameMessage(wire({ kind: "selection", requestId: null, selection: { ...selection, id: 3 } })))
      .toEqual({ kind: "selection", requestId: null, selection: { ...selection, id: 3 } });
    expect(parseFrameMessage(wire({ kind: "selection", requestId: null, selection: { ...selection, lines: null } }))?.kind).toBe("selection");
    expect(parseFrameMessage(wire({ kind: "selection", requestId: null, selection: { ...selection, rect: null } }))?.kind).toBe("selection");
    expect(parseFrameMessage(wire({ kind: "scroll", y: 120.5 }))).toEqual({ kind: "scroll", y: 120.5 });
    expect(parseFrameMessage(wire({ kind: "marks", elements: [{ ...element, extra: 1 }, { ...element, lines: null }], limited: false, extra: 1 })))
      .toEqual({ kind: "marks", elements: [element, { ...element, lines: null }], limited: false });
    expect(parseFrameMessage(wire({ kind: "marks", elements: [], limited: true }))).toEqual({ kind: "marks", elements: [], limited: true });
    expect(parseFrameMessage(wire({ kind: "pick-cancel", extra: 1 }))).toEqual({ kind: "pick-cancel" });
    expect(parseFrameMessage(wire({ kind: "find", ctrl: true, meta: false, shift: false, extra: 1 }))).toEqual({ kind: "find", ctrl: true, meta: false, shift: false });
    expect(parseFrameMessage(wire({ kind: "find", ctrl: false, meta: true, shift: true }))).toEqual({ kind: "find", ctrl: false, meta: true, shift: true });
    // A find with no primary modifier, or a field of the wrong type, is dropped.
    expect(parseFrameMessage(wire({ kind: "find", ctrl: false, meta: false, shift: false }))).toBeNull();
    expect(parseFrameMessage(wire({ kind: "find", ctrl: "yes", meta: false, shift: false }))).toBeNull();
    expect(parseFrameMessage(wire({ kind: "find", ctrl: true, meta: false }))).toBeNull();
    expect(parseFrameMessage(wire({ kind: "resources", paths: ["site/style.css", "site/app.js"], extra: 1 }))).toEqual({ kind: "resources", paths: ["site/style.css", "site/app.js"] });
    expect(parseFrameMessage(wire({ kind: "resources", paths: ["site/b.css"], page: "site/b.html" }))).toEqual({ kind: "resources", paths: ["site/b.css"], page: "site/b.html" });
    expect(parseFrameMessage(wire({ kind: "marks", elements: [{ ...element, path: "site/details.html" }], limited: false })))
      .toEqual({ kind: "marks", elements: [{ ...element, path: "site/details.html" }], limited: false });
    expect(parseFrameMessage(wire({ kind: "csp-violation", violation: { directive: "img-src", blockedUrl: "https://cdn.example/a.png" } })))
      .toEqual({ kind: "csp-violation", violation: { directive: "img-src", blockedUrl: "https://cdn.example/a.png" } });
  });

  test("the envelope round-trips and carries the load id", () => {
    const load = newLoadId();
    expect(parseFrameMessage(envelope({ kind: "scroll", y: 3 }, load))).toEqual({ kind: "scroll", y: 3 });
    expect(parseHostCommand(envelope({ kind: "restore-scroll", y: 3 }, load))).toEqual({ kind: "restore-scroll", y: 3 });
    expect(parseFrameMessage(envelope({ kind: "unload" }, load))).toEqual({ kind: "unload" });
    expect(parseFrameMessage({ ...envelope({ kind: "restored" }, load), extra: 1 })).toEqual({ kind: "restored" });
    expect(envelopeLoad(envelope({ kind: "restored" }, load))).toBe(load);
    expect(envelopeLoad(envelope({ kind: "ready" }, load))).toBe(load);
    // A probe asks whichever document is shown; its answer names the load.
    expect(parseHostCommand({ ...envelope({ kind: "probe", requestId: 4 }, ANY_LOAD), extra: 1 })).toEqual({ kind: "probe", requestId: 4 });
    expect(envelopeLoad(envelope({ kind: "probe", requestId: 4 }, ANY_LOAD))).toBe(ANY_LOAD);
    expect(parseFrameMessage({ ...envelope({ kind: "present", requestId: 4 }, load), extra: 1 })).toEqual({ kind: "present", requestId: 4 });
    for (const requestId of [undefined, -1, 1.5, "4"]) {
      expect(parseHostCommand(wire({ kind: "probe", requestId }))).toBeNull();
      expect(parseFrameMessage(wire({ kind: "present", requestId }))).toBeNull();
    }
    // Each is one side's only.
    expect(parseFrameMessage(wire({ kind: "probe", requestId: 4 }))).toBeNull();
    expect(parseHostCommand(wire({ kind: "present", requestId: 4 }))).toBeNull();
  });

  test("load ids are fresh 32-digit hex; anything else is no load id", () => {
    const load = newLoadId();
    expect(load).toMatch(/^[0-9a-f]{32}$/);
    expect(newLoadId()).not.toBe(load);
    for (const bad of [undefined, null, 7, "", "A".repeat(32), "0".repeat(31), "0".repeat(33), `${"0".repeat(31)}g`]) {
      expect(envelopeLoad(wire({ kind: "ready", load: bad }))).toBeNull();
    }
    expect(envelopeLoad("ready")).toBeNull();
  });

  test("wrong channel, version, unknown kinds and non-objects are refused", () => {
    for (const data of [
      null, undefined, "ready", 42, [], [wire({ kind: "ready" })],
      { kind: "ready" },
      { ...wire({ kind: "ready" }), channel: "other" },
      { ...wire({ kind: "ready" }), v: 2 },
      wire({ kind: "marks" }),
      // The single-pick message the picker no longer sends.
      wire({ kind: "pick", element, confirm: true }),
      wire({ kind: "toString" }),
      wire({ kind: "__proto__" }),
      wire({ kind: 1 }),
      // A host command is not a frame message.
      wire({ kind: "restore-scroll", y: 1 }),
    ]) expect(parseFrameMessage(data)).toBeNull();
  });

  test("wrong field types are refused", () => {
    for (const payload of [
      { kind: "scroll", y: "10" },
      { kind: "scroll", y: -1 },
      { kind: "scroll", y: Number.NaN },
      { kind: "scroll", y: Number.POSITIVE_INFINITY },
      { kind: "scroll" },
      { kind: "selection", selection },
      { kind: "selection", requestId: "1", selection },
      { kind: "selection", requestId: 1.5, selection },
      { kind: "selection", requestId: null },
      { kind: "selection", requestId: null, selection: "text" },
      { kind: "selection", requestId: null, selection: { ...selection, text: 1 } },
      { kind: "selection", requestId: null, selection: { ...selection, truncated: "no" } },
      { kind: "selection", requestId: null, selection: { ...selection, elementPath: null } },
      { kind: "selection", requestId: null, selection: { ...selection, lines: undefined } },
      { kind: "selection", requestId: null, selection: { ...selection, lines: { start: 0, end: 3 } } },
      { kind: "selection", requestId: null, selection: { ...selection, lines: { start: 5, end: 4 } } },
      { kind: "selection", requestId: null, selection: { ...selection, lines: { start: "1", end: 2 } } },
      { kind: "selection", requestId: null, selection: { ...selection, lines: [1, 2] } },
      { kind: "selection", requestId: null, selection: element },
      { kind: "selection", requestId: null, selection: { ...selection, id: "3" } },
      { kind: "selection", requestId: null, selection: { ...selection, id: -1 } },
      { kind: "selection", requestId: null, selection: { ...selection, rect: { x: 0, y: 0, width: -1, height: 1 } } },
      { kind: "selection", requestId: null, selection: { ...selection, rect: { x: "0", y: 0, width: 1, height: 1 } } },
      { kind: "selection", requestId: null, selection: { ...selection, rect: { x: 0, y: Number.NaN, width: 1, height: 1 } } },
      { kind: "marks", elements: [element] },
      { kind: "marks", elements: element, limited: false },
      { kind: "marks", elements: [null], limited: false },
      { kind: "marks", elements: [element, { ...element, text: 3 }], limited: false },
      { kind: "marks", elements: [element], limited: "no" },
      { kind: "csp-violation", violation: { directive: "img-src" } },
      { kind: "csp-violation", violation: "img-src" },
    ]) expect(parseFrameMessage(wire(payload)), JSON.stringify(payload)).toBeNull();
  });

  test("oversized fields are refused", () => {
    const long = (n: number) => "x".repeat(n);
    expect(parseFrameMessage(wire({ kind: "selection", requestId: null, selection: { ...selection, text: long(BRIDGE_LIMITS.selectionText) } }))).not.toBeNull();
    expect(parseFrameMessage(wire({ kind: "selection", requestId: null, selection: { ...selection, text: long(BRIDGE_LIMITS.selectionText + 1) } }))).toBeNull();
    expect(parseFrameMessage(wire({ kind: "selection", requestId: null, selection: { ...selection, elementPath: long(BRIDGE_LIMITS.elementPath + 1) } }))).toBeNull();
    expect(parseFrameMessage(wire({ kind: "selection", requestId: null, selection: { ...selection, lines: { start: 1, end: BRIDGE_LIMITS.line + 1 } } }))).toBeNull();
    expect(parseFrameMessage(wire({ kind: "selection", requestId: BRIDGE_LIMITS.requestId + 1, selection: null }))).toBeNull();
    expect(parseFrameMessage(wire({ kind: "scroll", y: BRIDGE_LIMITS.scrollY + 1 }))).toBeNull();
    expect(parseFrameMessage(wire({ kind: "selection", requestId: null, selection: { ...selection, rect: { x: BRIDGE_LIMITS.coordinate + 1, y: 0, width: 1, height: 1 } } }))).toBeNull();
    const marks = (elements: unknown[]) => wire({ kind: "marks", elements, limited: false });
    expect(parseFrameMessage(marks(Array.from({ length: BRIDGE_LIMITS.marks }, () => element)))).not.toBeNull();
    expect(parseFrameMessage(marks(Array.from({ length: BRIDGE_LIMITS.marks + 1 }, () => element)))).toBeNull();
    expect(parseFrameMessage(marks([{ ...element, text: long(BRIDGE_LIMITS.selectionText + 1) }]))).toBeNull();
    expect(parseFrameMessage(marks([{ ...element, path: long(BRIDGE_LIMITS.pagePath + 1) }]))).toBeNull();
    expect(parseFrameMessage(marks([{ ...element, path: "" }]))).toBeNull();
    expect(parseFrameMessage(marks([{ ...element, path: 7 }]))).toBeNull();
    expect(parseFrameMessage(wire({ kind: "resources", paths: Array.from({ length: BRIDGE_LIMITS.resources + 1 }, (_, index) => `f${index}.css`) }))).toBeNull();
    expect(parseFrameMessage(wire({ kind: "resources", paths: [long(BRIDGE_LIMITS.pagePath + 1)] }))).toBeNull();
    expect(parseFrameMessage(wire({ kind: "resources", paths: [""] }))).toBeNull();
    expect(parseFrameMessage(wire({ kind: "resources", paths: [], page: "" }))).toBeNull();
    expect(parseFrameMessage(wire({ kind: "resources", paths: [], page: long(BRIDGE_LIMITS.pagePath + 1) }))).toBeNull();
    expect(parseFrameMessage(wire({ kind: "resources", paths: "site/style.css" }))).toBeNull();
    expect(parseFrameMessage(wire({ kind: "csp-violation", violation: { directive: long(BRIDGE_LIMITS.directive + 1), blockedUrl: "u" } }))).toBeNull();
    expect(parseFrameMessage(wire({ kind: "csp-violation", violation: { directive: "img-src", blockedUrl: long(BRIDGE_LIMITS.blockedUrl + 1) } }))).toBeNull();
  });
});

describe("host commands", () => {
  test("valid commands parse", () => {
    expect(parseHostCommand(wire({ kind: "get-selection", requestId: 3 }))).toEqual({ kind: "get-selection", requestId: 3 });
    expect(parseHostCommand(wire({ kind: "restore-scroll", y: 0 }))).toEqual({ kind: "restore-scroll", y: 0 });
    expect(parseHostCommand(wire({ kind: "picker", on: true }))).toEqual({ kind: "picker", on: true });
    expect(parseHostCommand(wire({ kind: "picker", on: false, extra: 1 }))).toEqual({ kind: "picker", on: false });
    expect(parseHostCommand(wire({ kind: "picker-clear", extra: 1 }))).toEqual({ kind: "picker-clear" });
    expect(parseHostCommand(wire({ kind: "clear-selection", id: 4, extra: 1 }))).toEqual({ kind: "clear-selection", id: 4 });
    expect(parseHostCommand(envelope({ kind: "clear-selection", id: 0 }, newLoadId()))).toEqual({ kind: "clear-selection", id: 0 });
  });

  test("invalid commands are refused", () => {
    for (const data of [
      wire({ kind: "get-selection" }),
      wire({ kind: "get-selection", requestId: -1 }),
      wire({ kind: "restore-scroll", y: "5" }),
      wire({ kind: "restore-scroll", y: BRIDGE_LIMITS.scrollY + 1 }),
      wire({ kind: "ready" }),
      wire({ kind: "eval", code: "alert(1)" }),
      wire({ kind: "picker" }),
      wire({ kind: "picker", on: "true" }),
      wire({ kind: "pick-cancel" }),
      wire({ kind: "marks", elements: [], limited: false }),
      { kind: "restore-scroll", y: 5 },
      { kind: "picker-clear" },
      { kind: "clear-selection", id: 1 },
      { ...wire({ kind: "clear-selection", id: 1 }), v: 2 },
      // A clear names the selection it was quoted from.
      wire({ kind: "clear-selection" }),
      wire({ kind: "clear-selection", id: "1" }),
      wire({ kind: "clear-selection", id: -1 }),
      wire({ kind: "clear-selection", id: 1.5 }),
    ]) expect(parseHostCommand(data)).toBeNull();
    // A host command is not a frame message.
    expect(parseFrameMessage(wire({ kind: "clear-selection" }))).toBeNull();
  });
});

describe("render operations", () => {
  test("render commands parse per operation into fresh arguments", () => {
    expect(parseHostCommand(wire({ kind: "render", requestId: 3, op: "info", args: {} }))).toEqual({ kind: "render", requestId: 3, op: "info", args: {} });
    expect(parseHostCommand(wire({ kind: "render", requestId: 3, op: "screenshot", args: { mode: "full" } }))).toEqual({ kind: "render", requestId: 3, op: "screenshot", args: { mode: "full" } });
    expect(parseHostCommand(wire({ kind: "render", requestId: 3, op: "screenshot", args: { mode: "element", ref: "abcde7" } })))
      .toEqual({ kind: "render", requestId: 3, op: "screenshot", args: { mode: "element", ref: "abcde7" } });
    expect(parseHostCommand(wire({ kind: "render", requestId: 3, op: "fill", args: { ref: "abcde7", text: "Ada" } })))
      .toEqual({ kind: "render", requestId: 3, op: "fill", args: { ref: "abcde7", text: "Ada" } });
    expect(parseHostCommand(wire({ kind: "render", requestId: 3, op: "press", args: { key: "Enter" } }))?.kind).toBe("render");
    expect(parseHostCommand(wire({ kind: "render", requestId: 3, op: "scroll", args: { dy: -200 } }))).toEqual({ kind: "render", requestId: 3, op: "scroll", args: { dy: -200 } });
    expect(parseHostCommand(wire({ kind: "render", requestId: 3, op: "scroll", args: { ref: "abcde7" } }))).toEqual({ kind: "render", requestId: 3, op: "scroll", args: { ref: "abcde7" } });
  });

  test("invalid render commands are refused", () => {
    for (const command of [
      { op: "open", args: {} },
      { op: "info", args: { extra: 1 } },
      { op: "info", args: null },
      { op: "screenshot", args: { mode: "element" } },
      { op: "screenshot", args: { mode: "viewport", ref: "abcde7" } },
      { op: "screenshot", args: { mode: "page" } },
      { op: "click", args: { ref: "ABC" } },
      { op: "click", args: { ref: "a".repeat(BRIDGE_LIMITS.renderRef + 1) } },
      { op: "fill", args: { ref: "abcde7", text: "x".repeat(BRIDGE_LIMITS.renderFillText + 1) } },
      { op: "press", args: { key: "" } },
      { op: "scroll", args: {} },
      { op: "scroll", args: { dy: 10, ref: "abcde7" } },
      { op: "scroll", args: { dy: Number.POSITIVE_INFINITY } },
    ]) {
      expect(parseHostCommand(wire({ kind: "render", requestId: 1, ...command })), JSON.stringify(command)).toBeNull();
    }
    expect(parseHostCommand(wire({ kind: "render", requestId: -1, op: "info", args: {} }))).toBeNull();
  });

  test("render results carry bounded JSON data and a PNG data URL, or an error", () => {
    const png = "data:image/png;base64,iVBORw0KGgo=";
    expect(parseFrameMessage(wire({ kind: "render-result", requestId: 4, result: { ok: true, data: { title: "T" }, image: png } })))
      .toEqual({ kind: "render-result", requestId: 4, result: { ok: true, data: { title: "T" }, image: png } });
    expect(parseFrameMessage(wire({ kind: "render-result", requestId: 4, result: { ok: false, error: "stale" } })))
      .toEqual({ kind: "render-result", requestId: 4, result: { ok: false, error: "stale" } });
    for (const result of [
      { ok: true, data: { x: "y".repeat(BRIDGE_LIMITS.renderData) } },
      { ok: true, data: [] },
      { ok: true, data: {}, image: "data:image/jpeg;base64,AAAA" },
      { ok: true, data: {}, image: `${png}${"A".repeat(BRIDGE_LIMITS.renderImage)}` },
      { ok: false, error: "" },
      { ok: false, error: "e".repeat(BRIDGE_LIMITS.renderError + 1) },
      { ok: "yes", data: {} },
    ]) {
      expect(parseFrameMessage(wire({ kind: "render-result", requestId: 4, result })), JSON.stringify(result).slice(0, 80)).toBeNull();
    }
  });
});
