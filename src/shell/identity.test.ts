import { describe, expect, it } from "bun:test";

import type { RootGroup } from "../shared/types";
import { faviconSvg, identityColor, identityHue, identityTextColor, pageTitle, projectLabel } from "./identity";

function root(label: string, path: string): RootGroup {
  return { id: path, label, path, docs: [], hiddenCount: 0 };
}

describe("projectLabel", () => {
  it("uses the single root's label", () => {
    expect(projectLabel([root("my-project", "/home/me/my-project")])).toBe("my-project");
  });

  it("uses the first label plus a count for multi-root sessions", () => {
    const roots = [root("docs", "/a/docs"), root("api", "/a/api"), root("web", "/a/web")];
    expect(projectLabel(roots)).toBe("docs +2");
  });

  it("returns null for no roots", () => {
    expect(projectLabel([])).toBeNull();
  });
});

describe("identityHue", () => {
  it("is stable for the same paths", () => {
    const roots = [root("docs", "/a/docs"), root("api", "/a/api")];
    expect(identityHue(roots)).toBe(identityHue(roots));
  });

  it("is independent of root order", () => {
    const forward = [root("docs", "/a/docs"), root("api", "/a/api")];
    const reversed = [root("api", "/a/api"), root("docs", "/a/docs")];
    expect(identityHue(forward)).toBe(identityHue(reversed));
  });

  it("derives from paths, not labels", () => {
    // Two projects both named "docs" in different locations must differ.
    const a = identityHue([root("docs", "/a/docs")]);
    const b = identityHue([root("docs", "/b/docs")]);
    expect(a).not.toBe(b);
  });

  it("stays within the hue circle", () => {
    const hue = identityHue([root("x", "/some/very/long/path/x")]);
    expect(hue).toBeGreaterThanOrEqual(0);
    expect(hue).toBeLessThan(360);
  });

  it("distinguishes file-scoped sessions sharing a parent directory", () => {
    // For `uatu serve <file>` the server sets RootGroup.path to the PARENT
    // directory and RootGroup.id to the file itself — hashing must use the
    // id, or two file sessions in one directory share a color.
    const fileRoot = (file: string): RootGroup => ({
      id: `/repo/${file}`,
      label: file,
      path: "/repo",
      docs: [],
      hiddenCount: 0,
    });
    expect(identityHue([fileRoot("README.md")])).not.toBe(identityHue([fileRoot("CHANGELOG.md")]));
  });
});

describe("pageTitle", () => {
  it("prefixes the label", () => {
    expect(pageTitle("my-project")).toBe("my-project — UatuCode");
  });

  it("puts the open file first, where a tab strip shows it", () => {
    expect(pageTitle("my-project", "guide.md")).toBe("guide.md · my-project — UatuCode");
  });

  it("falls back to the product name without a label", () => {
    expect(pageTitle(null)).toBe("UatuCode");
  });
});

describe("faviconSvg", () => {
  it("contains the identity hue and the label's first character", () => {
    const svg = faviconSvg("my-project", 137);
    expect(svg).toContain(identityColor(137));
    expect(svg).toContain(">m</text>");
  });

  it("escapes XML-significant initials", () => {
    const svg = faviconSvg("<weird>", 0);
    expect(svg).toContain("&lt;");
    expect(svg).not.toContain("><</text>");
  });
});

describe("identityTextColor", () => {
  it("reads at 4.5:1 or better on every marker hue", () => {
    const luminance = (rgb: number[]) => {
      const [r, g, b] = rgb.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    for (let hue = 0; hue < 360; hue += 1) {
      // hsl(hue, 60%, 45%): chroma 0.54 around lightness 0.45.
      const x = 0.54 * (1 - Math.abs(((hue / 60) % 2) - 1));
      const sector = [[0.54, x, 0], [x, 0.54, 0], [0, 0.54, x], [0, x, 0.54], [x, 0, 0.54], [0.54, 0, x]][Math.floor(hue / 60)]!;
      const background = luminance(sector.map(value => value + 0.18));
      const text = identityTextColor(hue) === "#ffffff" ? 1 : 0;
      const ratio = (Math.max(text, background) + 0.05) / (Math.min(text, background) + 0.05);
      expect(ratio).toBeGreaterThanOrEqual(4.5);
    }
  });
});
