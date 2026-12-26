import { afterAll, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { appState } from "../shell/state";

const saved = new Map<string, unknown>();
const { document, window } = parseHTML(await Bun.file(`${import.meta.dir}/../index.html`).text());
for (const [name, value] of Object.entries({
  document, window, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node,
  HTMLButtonElement: window.HTMLButtonElement, MutationObserver: window.MutationObserver,
  matchMedia: () => ({ matches: false, addEventListener() {} }),
})) {
  saved.set(name, (globalThis as Record<string, unknown>)[name]);
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
afterAll(() => { for (const [name, value] of saved) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true }); });

test("without a document the preview is busy only while the file list is being read", async () => {
  const { renderNoDocumentPreview } = await import("./empty");
  const { discovery, roots } = appState;
  const shown = (status: string, listed = false) => {
    appState.discovery = { ...discovery, status } as typeof discovery;
    appState.roots = listed ? [{ docs: [{ id: "/a.md" }] }] as unknown as typeof roots : [];
    renderNoDocumentPreview();
    return [document.querySelector("#preview-title")!.textContent, document.querySelector("#preview")!.getAttribute("aria-busy") === "true"];
  };
  try {
    expect(shown("indexing")).toEqual(["Loading…", true]);
    expect(shown("error")).toEqual(["The file list could not be read", false]);
    expect(shown("error", true)).toEqual(["No document selected", false]);
    expect(shown("recovering")).toEqual(["Loading…", true]);
    expect(shown("recovering", true)).toEqual(["No document selected", false]);
  } finally {
    Object.assign(appState, { discovery, roots });
  }
});
