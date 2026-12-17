import { describe, expect, test } from "bun:test";

import { cornerTopAllowance, keepClearOfCorners } from "./corner-allowance";

/** An installed Hub page on an unfolded iPhone Duo in landscape: 1268 by 892 CSS px resting at 0.75, a 112 px status column on the right. */
function hubPage() {
  const properties = new Map<string, string>([["--rest-scale", "0.75"]]);
  const root = {
    clientWidth: 1268,
    clientHeight: 864,
    style: {
      getPropertyValue: (name: string) => properties.get(name) ?? "",
      setProperty: (name: string, value: string) => { properties.set(name, value); },
      removeProperty: (name: string) => { properties.delete(name); },
    },
    appendChild: () => {},
    removeChild: () => {},
  };
  const listeners = new Map<string, () => void>();
  const win = {
    innerWidth: 1268,
    innerHeight: 892,
    navigator: { standalone: true },
    getComputedStyle: () => ({ paddingTop: "0px", paddingRight: "112px", paddingBottom: "45.33px", paddingLeft: "0px" }),
    addEventListener: (type: string, listener: () => void) => { listeners.set(type, listener); },
    visualViewport: { addEventListener: () => {} },
  };
  const doc = { documentElement: root, createElement: () => ({ style: { cssText: "" } }) };
  keepClearOfCorners(doc as unknown as Parameters<typeof keepClearOfCorners>[0], win as unknown as Parameters<typeof keepClearOfCorners>[1], cornerTopAllowance);
  return { win, root, corner: () => properties.get("--corner-top"), resized: () => listeners.get("resize")!() };
}

describe("the corner allowance on a page with no layout script", () => {
  test("is written for a bare top corner, in the page's own pixels", () => {
    expect(hubPage().corner()).toBe("24px");
  });

  test("stays while the page is pinched in or a keyboard shortens the window", () => {
    const page = hubPage();
    // WebKit reports the magnified window: 714 px is 536 points, under the rule's 600.
    Object.assign(page.win, { innerWidth: 1014, innerHeight: 714 });
    page.resized();
    expect(page.corner()).toBe("24px");
    // The installed app's keyboard: the window is 449 px tall and the root keeps its height.
    Object.assign(page.win, { innerWidth: 1268, innerHeight: 449 });
    page.resized();
    expect(page.corner()).toBe("24px");
  });

  test("goes when the display itself is the smaller one", () => {
    const page = hubPage();
    // Folded: the cover display, 621 by 904 px, 466 points on its short side.
    Object.assign(page.root, { clientWidth: 621, clientHeight: 876 });
    Object.assign(page.win, { innerWidth: 621, innerHeight: 904 });
    page.resized();
    expect(page.corner()).toBeUndefined();
  });
});
