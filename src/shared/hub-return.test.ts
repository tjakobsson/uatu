import { describe, expect, test } from "bun:test";

import { hubLocationDetail, hubLocationLabel, hubReturnLocation, writeWhileShown } from "./hub-return";

const base = "/s/uatu/";
const url = (path: string) => new URL(`http://hub.test${path}`);

describe("what the Back control names", () => {
  test("a document by its path, a commit by its short sha, the workspace root by nothing", () => {
    expect(hubLocationDetail(url("/s/uatu/docs/hub%20guide.md#setup"), base)).toBe("docs/hub guide.md");
    expect(hubLocationDetail(url("/s/uatu/?repository=r&commit=0123456789abcdef"), base)).toBe("commit 0123456");
    expect(hubLocationDetail(url("/s/uatu/"), base)).toBeNull();
    expect(hubLocationDetail(url("/s/uatu/?pr=642&tab=files"), base, n => (n === 642 ? "Add review" : null))).toBe("#642 Add review");
    expect(hubLocationDetail(url("/s/uatu/?pr=642"), base)).toBe("#642");
    expect(hubLocationDetail(url("/s/uatu/?pr=0"), base)).toBeNull();
  });

  test("the label is the workspace name, then what is open", () => {
    expect(hubLocationLabel("uatu", "docs/hub.md")).toBe("uatu · docs/hub.md");
    expect(hubLocationLabel("uatu", null)).toBe("uatu");
  });

  test("the record keeps the registration's folder and the exact in-app location: path, query and fragment", () => {
    expect(hubReturnLocation("uatu-sandbox", "/home/me/uatu-sandbox", "uatu-sandbox", url("/s/uatu-sandbox/docs/guide.md?view=source#install"), "/s/uatu-sandbox/")).toEqual({
      workspace: "uatu-sandbox",
      path: "/home/me/uatu-sandbox",
      label: "uatu-sandbox · docs/guide.md",
      href: "/s/uatu-sandbox/docs/guide.md?view=source#install",
    });
  });

  test("a credential in the URL is never part of the record", () => {
    expect(hubReturnLocation("uatu", "/home/me/uatu", "uatu", url("/s/uatu/docs/a.md?t=secret&view=source#install"), base).href).toBe("/s/uatu/docs/a.md?view=source#install");
    expect(hubReturnLocation("uatu", "/home/me/uatu", "uatu", url("/s/uatu/?t=secret"), base).href).toBe("/s/uatu/");
    expect(hubReturnLocation("uatu", "/home/me/uatu", "uatu", url("/s/uatu/?commit=0123456&t=a&t=b"), base).href).toBe("/s/uatu/?commit=0123456");
  });
});

describe("when the Back location is written", () => {
  test("now and on every page event while shown; never while hidden", () => {
    const doc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
    const win = new EventTarget();
    let writes = 0;
    const write = writeWhileShown(doc as unknown as Document, win as unknown as Window, () => { writes += 1; });
    expect(writes).toBe(1);
    for (const type of ["pageshow", "popstate", "pagehide"]) win.dispatchEvent(new Event(type));
    doc.dispatchEvent(new Event("visibilitychange"));
    write();
    expect(writes).toBe(6);
    doc.visibilityState = "hidden";
    for (const type of ["pageshow", "popstate", "pagehide"]) win.dispatchEvent(new Event(type));
    doc.dispatchEvent(new Event("visibilitychange"));
    write();
    expect(writes).toBe(6);
  });

  test("survives toString() inlining: the stopped-session page runs the same rule", () => {
    const inlined = new Function(`return (${writeWhileShown.toString()})`)() as typeof writeWhileShown;
    const doc = Object.assign(new EventTarget(), { visibilityState: "hidden" as DocumentVisibilityState });
    let writes = 0;
    inlined(doc as unknown as Document, new EventTarget() as unknown as Window, () => { writes += 1; });
    expect(writes).toBe(0);
    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(writes).toBe(1);
  });
});
