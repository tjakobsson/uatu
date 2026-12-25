import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { withoutRevision } from "../shared/revision-url";

import {
  describeImage,
  devicePixelScale,
  enclosingLink,
  rasterEnlarged,
  imageKind,
  isRasterMimeType,
  isSmallMedia,
  isMermaidIdentity,
  mermaidIdentityAt,
  mermaidIndexOf,
  zoomCarriesTo,
  occurrenceIdentities,
  sameAspectRatio,
  SMALL_MEDIA_PX,
} from "./media";

const BASE = "http://localhost:4711/docs/guide.md";

function dom(body: string) {
  const { document } = parseHTML(`<html><body>${body}</body></html>`);
  return document as unknown as Document;
}

describe("occurrence identities", () => {
  test("media sharing a key are told apart by their order among that key's copies only", () => {
    expect(occurrenceIdentities(["a", "b", "a", "a", "b"])).toEqual(
      occurrenceIdentities(["a", "b", "a", "a", "b"]),
    );
    const [a0, b0, a1, a2, b1] = occurrenceIdentities(["a", "b", "a", "a", "b"]);
    expect(new Set([a0, b0, a1, a2, b1]).size).toBe(5);
    // Removing a copy under another key shifts nothing.
    expect(occurrenceIdentities(["a", "a", "a", "b"])).toEqual([a0, a1, a2, b0]);
  });

  test("never take a diagram's form", () => {
    for (const identity of occurrenceIdentities(["mermaid:0", "mermaid:0"])) expect(isMermaidIdentity(identity)).toBe(false);
  });
});

describe("media kind", () => {
  test("SVG is vector by path or data URL, ignoring query and fragment; a raster extension is raster", () => {
    expect(imageKind("./a.svg?revision=1", BASE)).toBe("svg-image");
    expect(imageKind("./A.SVG", BASE)).toBe("svg-image");
    expect(imageKind("data:image/svg+xml,%3Csvg%2F%3E", BASE)).toBe("svg-image");
    expect(imageKind("./a.png", BASE)).toBe("raster");
    expect(imageKind("./a.svg.png", BASE)).toBe("raster");
  });

  test("an encoded file name is read decoded, as the server reads it; a malformed encoding is read as written", () => {
    expect(imageKind("./figure%2Esvg?revision=1", BASE)).toBe("svg-image");
    expect(imageKind("./figure%2esvg", BASE)).toBe("svg-image");
    expect(imageKind("./figure%2Epng", BASE)).toBe("raster");
    expect(imageKind("./bad%E0%A4%A.svg", BASE)).toBe("svg-image");
    expect(imageKind("./bad%E0%A4%A.png", BASE)).toBe("raster");
  });
});

describe("image kind", () => {
  test("an encoded extension is read decoded", () => {
    expect(imageKind("./figure%2Esvg?revision=1", BASE)).toBe("svg-image");
    expect(imageKind("https://cdn.example.com/shot%2Epng", BASE)).toBe("raster");
    expect(imageKind("https://cdn.example.com/bad%E0%A4%A", BASE)).toBe("svg-image");
  });

  test("SVG sources are vector, wherever they come from", () => {
    expect(imageKind("./a.svg?revision=1", BASE)).toBe("svg-image");
    expect(imageKind("data:image/svg+xml,%3Csvg%2F%3E", BASE)).toBe("svg-image");
    expect(imageKind("https://example.com/logo.svg", BASE)).toBe("svg-image");
  });

  test("a same-origin image is raster only when its extension names a raster format", () => {
    expect(imageKind("./a.png?revision=2", BASE)).toBe("raster");
    expect(imageKind("/docs/photo.JPEG", BASE)).toBe("raster");
    // No extension says nothing about the format: the response may be an SVG.
    expect(imageKind("./shot", BASE)).toBe("svg-image");
    expect(imageKind("/api/chart?id=3", BASE)).toBe("svg-image");
    expect(imageKind("./notes.txt", BASE)).toBe("svg-image");
  });

  test("raster data: URLs and cross-origin raster extensions are raster", () => {
    expect(imageKind("data:image/png;base64,iVBORw0KGgo=", BASE)).toBe("raster");
    expect(imageKind("data:image/jpeg;base64,/9j/", BASE)).toBe("raster");
    for (const name of ["a.png", "a.jpg", "a.jpeg", "a.gif", "a.webp", "a.avif", "a.bmp", "a.ico", "a.apng"]) {
      expect(imageKind(`https://cdn.example.com/img/${name}?v=1`, BASE)).toBe("raster");
    }
  });

  test("JPEG XL and TIFF are raster, by extension, data: MIME type and recorded MIME type", () => {
    for (const name of ["a.jxl", "a.tif", "a.tiff", "A.TIFF"]) {
      expect(imageKind(`https://cdn.example.com/img/${name}`, BASE)).toBe("raster");
      expect(imageKind(`./${name}?revision=1`, BASE)).toBe("raster");
    }
    for (const mime of ["image/jxl", "image/tiff"]) {
      expect(imageKind(`data:${mime};base64,AAAA`, BASE)).toBe("raster");
      expect(isRasterMimeType(mime)).toBe(true);
    }
  });

  test("HEIC and HEIF, which Safari shows, are raster, by extension, data: MIME type and recorded MIME type", () => {
    for (const name of ["a.heic", "a.heif", "A.HEIC"]) expect(imageKind(`https://cdn.example.com/img/${name}`, BASE)).toBe("raster");
    for (const mime of ["image/heic", "image/heif"]) {
      expect(imageKind(`data:${mime};base64,AAAA`, BASE)).toBe("raster");
      expect(isRasterMimeType(mime)).toBe(true);
    }
  });

  test("a Windows cursor (.cur), which browsers decode as an icon, is raster", () => {
    for (const name of ["a.cur", "A.CUR"]) expect(imageKind(`https://cdn.example.com/img/${name}`, BASE)).toBe("raster");
  });

  test("every JPEG file extension is raster", () => {
    for (const name of ["a.jpe", "a.jfif", "a.pjpeg", "a.pjp", "A.JFIF"]) {
      expect(imageKind(`https://cdn.example.com/img/${name}`, BASE)).toBe("raster");
    }
  });

  test("a cross-origin image of unknown format is treated as vector", () => {
    // shields.io badges are SVG; GitHub attachments are usually PNG. Neither
    // URL says which, and a cross-origin response's type is not readable.
    expect(imageKind("https://img.shields.io/badge/build-passing-green", BASE)).toBe("svg-image");
    expect(imageKind("https://github.com/user-attachments/assets/0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0", BASE)).toBe("svg-image");
    expect(imageKind("https://example.com/image.php?id=3", BASE)).toBe("svg-image");
  });
});

describe("small media", () => {
  test("either side below 96 CSS px is small; 96 is not", () => {
    expect(SMALL_MEDIA_PX).toBe(96);
    expect(isSmallMedia({ width: 95, height: 400 })).toBe(true);
    expect(isSmallMedia({ width: 400, height: 95 })).toBe(true);
    expect(isSmallMedia({ width: 96, height: 96 })).toBe(false);
    expect(isSmallMedia({ width: 95.9, height: 200 })).toBe(true);
    expect(isSmallMedia({ width: 80, height: 20 })).toBe(true);
  });
});

describe("enclosing link", () => {
  test("finds the link around an image, or none", () => {
    const document = dom('<p><a id="l" href="other.md"><img id="linked" src="a.png"></a> <img id="plain" src="b.png"></p>');
    expect(enclosingLink(document.getElementById("linked") as HTMLImageElement)?.id).toBe("l");
    expect(enclosingLink(document.getElementById("plain") as HTMLImageElement)).toBeNull();
  });

  test("an anchor without href is not a link", () => {
    const document = dom('<a id="n" name="x"><img id="i" src="a.png"></a>');
    expect(enclosingLink(document.getElementById("i") as HTMLImageElement)).toBeNull();
  });
});

describe("descriptors", () => {
  test("an image descriptor carries kind, the resolved real source and the link", () => {
    const document = dom('<a id="l" href="x.md"><img id="i" src="data:image/svg+xml,placeholder"></a>');
    const image = document.getElementById("i") as HTMLImageElement;
    const descriptor = describeImage(image, "./figure.svg?revision=4", BASE);
    expect(descriptor).toEqual({
      kind: "svg-image",
      source: "http://localhost:4711/docs/figure.svg?revision=4",
      link: document.getElementById("l") as HTMLAnchorElement,
    });
  });

  test("a cross-origin image of unknown format gets vector treatment", () => {
    const document = dom('<img id="i" src="https://img.shields.io/badge/ci-passing-green">');
    const descriptor = describeImage(document.getElementById("i") as HTMLImageElement, "https://img.shields.io/badge/ci-passing-green", BASE);
    expect(descriptor.kind).toBe("svg-image");
  });

  test("an unlinked raster image has no link", () => {
    const document = dom('<img id="i" src="a.png">');
    const descriptor = describeImage(document.getElementById("i") as HTMLImageElement, "./a.png", BASE);
    expect(descriptor.kind).toBe("raster");
    expect(descriptor.link).toBeNull();
  });

  test("a Mermaid diagram is identified by the position its surface gives it, and the identity gives the position back", () => {
    expect([0, 1, 2].map(mermaidIdentityAt)).toEqual(["mermaid:0", "mermaid:1", "mermaid:2"]);
    expect(mermaidIndexOf(mermaidIdentityAt(2))).toBe(2);
    expect(mermaidIndexOf("img:a")).toBeNull();
  });
});

describe("whether a zoom carries to another copy", () => {
  const box = (width: number, height: number) => ({ width, height });
  test("a copy that became small does not; one small all along, unchanged, does", () => {
    expect(zoomCarriesTo({ box: box(400, 300), intrinsic: null }, { box: box(80, 60), intrinsic: null })).toBe(false);
    expect(zoomCarriesTo({ box: box(60, 60), intrinsic: null }, { box: box(60, 60), intrinsic: null })).toBe(true);
    // Nothing known of the copy before: it cannot be said to have become small.
    expect(zoomCarriesTo({ box: null, intrinsic: null }, { box: box(60, 60), intrinsic: null })).toBe(true);
  });

  test("a stand-in's box is no shape, yet still says whether the copy became small", () => {
    expect(zoomCarriesTo({ box: null, laidOut: box(400, 200), intrinsic: null }, { box: box(400, 400), intrinsic: null })).toBe(true);
    expect(zoomCarriesTo({ box: null, laidOut: box(400, 200), intrinsic: null }, { box: box(60, 60), intrinsic: null })).toBe(false);
  });

  test("a new shape, of the box or of the intrinsic size, does not carry", () => {
    expect(zoomCarriesTo({ box: box(400, 300), intrinsic: null }, { box: box(400, 400), intrinsic: null })).toBe(false);
    expect(zoomCarriesTo({ box: box(400, 300), intrinsic: box(800, 600) }, { box: box(400, 300), intrinsic: box(600, 600) })).toBe(false);
    expect(zoomCarriesTo({ box: box(400, 300), intrinsic: box(800, 600) }, { box: box(200, 150), intrinsic: box(1600, 1200) })).toBe(true);
  });
});

describe("aspect ratio matching", () => {
  test("holds within 1% and fails beyond it", () => {
    expect(sameAspectRatio({ width: 400, height: 300 }, { width: 800, height: 600 })).toBe(true);
    expect(sameAspectRatio({ width: 400, height: 300 }, { width: 400, height: 302 })).toBe(true);
    expect(sameAspectRatio({ width: 400, height: 300 }, { width: 400, height: 304 })).toBe(false);
    expect(sameAspectRatio({ width: 400, height: 300 }, { width: 300, height: 400 })).toBe(false);
  });

  test("an empty box matches nothing", () => {
    expect(sameAspectRatio({ width: 0, height: 0 }, { width: 0, height: 0 })).toBe(false);
    expect(sameAspectRatio({ width: 400, height: 0 }, { width: 400, height: 300 })).toBe(false);
  });

  test("diagram identities are told apart from image identities", () => {
    expect(isMermaidIdentity("mermaid:3")).toBe(true);
    expect(isMermaidIdentity(withoutRevision("./mermaid.png", BASE))).toBe(false);
  });
});

describe("device pixel scale", () => {
  test("multiplies the device pixel ratio by the page's pinch zoom", () => {
    expect(devicePixelScale({ devicePixelRatio: 2, visualViewport: { scale: 1.5 } })).toBe(3);
    expect(devicePixelScale({ devicePixelRatio: 2, visualViewport: null })).toBe(2);
  });

  test("treats a missing or unusable value as 1", () => {
    expect(devicePixelScale(undefined)).toBe(1);
    expect(devicePixelScale({ devicePixelRatio: 0, visualViewport: { scale: Number.NaN } })).toBe(1);
  });
});

describe("raster enlargement", () => {
  test("counts device pixels, at fit as when zoomed, on either axis", () => {
    const square = (side: number) => ({ width: side, height: side });
    // A 200px image shown 200 CSS px wide on a 2× screen covers 400 device px.
    expect(rasterEnlarged(square(200), square(200), 2)).toBe(true);
    expect(rasterEnlarged(square(200), square(200), 1)).toBe(false);
    expect(rasterEnlarged(square(400), square(200), 2)).toBe(false);
    // Exactly native size (actual pixels), give or take rounding, is not enlarged.
    expect(rasterEnlarged(square(3000), square(3000 / 3 + 1e-9), 3)).toBe(false);
    // Past its native height alone (a 400×100 image shown 250×250) is enlarged.
    expect(rasterEnlarged({ width: 400, height: 100 }, square(250), 1)).toBe(true);
    // An image with no known size never is.
    expect(rasterEnlarged(square(0), square(200), 2)).toBe(false);
  });
});
