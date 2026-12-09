import { describe, expect, test } from "bun:test";

import { hubLocationDetail, hubLocationLabel, hubReturnLocation } from "./hub-return";

const base = "/s/uatu/";
const url = (path: string) => new URL(`http://hub.test${path}`);

describe("what the Back control names", () => {
  test("a document by its path, a commit by its short sha, the workspace root by nothing", () => {
    expect(hubLocationDetail(url("/s/uatu/docs/hub%20guide.md#setup"), base)).toBe("docs/hub guide.md");
    expect(hubLocationDetail(url("/s/uatu/?repository=r&commit=0123456789abcdef"), base)).toBe("commit 0123456");
    expect(hubLocationDetail(url("/s/uatu/"), base)).toBeNull();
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
