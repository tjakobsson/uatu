import { appUrl } from "../shared/app-url";
import { setPageOpenName } from "../shell/identity";

// Preview header chrome — title chip, path label, type chip, and the
// per-document `<base href>` that anchors relative URLs inside rendered
// documents. Extracted from `app.ts` so the preview/ feature folder owns
// the small block of DOM that frames the rendered body.

const previewTitleElementMaybe = document.querySelector<HTMLElement>("#preview-title");
const previewPathElementMaybe = document.querySelector<HTMLElement>("#preview-path");
const previewTypeElementMaybe = document.querySelector<HTMLElement>("#preview-type");
const previewBaseElementMaybe = document.querySelector<HTMLBaseElement>("#preview-base");
const outlineToggleButtonMaybe = document.querySelector<HTMLButtonElement>("#outline-toggle");
const copySourceButtonMaybe = document.querySelector<HTMLButtonElement>("#copy-source-action");

if (
  !previewTitleElementMaybe
  || !previewPathElementMaybe
  || !previewTypeElementMaybe
  || !previewBaseElementMaybe
  || !outlineToggleButtonMaybe
  || !copySourceButtonMaybe
) {
  throw new Error("uatu UI failed to initialize (preview/header)");
}

// Locally-scoped non-null aliases. TypeScript's narrowing from the
// throw-if-null guard above doesn't survive into function bodies (the
// hoisted function declarations sit outside the if-block's control-flow
// scope), so we re-alias to `T` here.
const previewTitleElement: HTMLElement = previewTitleElementMaybe;
const previewPathElement: HTMLElement = previewPathElementMaybe;
const previewTypeElement: HTMLElement = previewTypeElementMaybe;
const previewBaseElement: HTMLBaseElement = previewBaseElementMaybe;
const outlineToggleButton: HTMLButtonElement = outlineToggleButtonMaybe;
const copySourceButton: HTMLButtonElement = copySourceButtonMaybe;

// Re-exported so other preview/ modules don't have to redo the throw-if-null
// dance.
export { previewBaseElement };

// The heading of a file: its title, its path and the page's title. The path is
// two boxes so a narrow header shortens the folders and keeps the file's name;
// their text together is the whole path.
export function setFileHeading(title: string, relativePath: string): void {
  previewTitleElement.textContent = title;
  setFilePath(relativePath);
}

// Keep the real heading (including its anchor, links and outline entry) in
// the document. Compact touch layouts can omit the duplicate in the chrome.
export function markDocumentTitle(content: DocumentFragment, title: string): void {
  const first = content.querySelector("h1, h2, h3, h4, h5, h6");
  if (!first || first.parentNode !== content || first.tagName !== "H1") return;
  const plain = (value: string) => value.replace(/\s+/g, " ").trim();
  first.toggleAttribute("data-document-title", !!title && plain(first.textContent ?? "") === plain(title));
}

export function setFilePath(relativePath: string): void {
  const nameAt = relativePath.lastIndexOf("/") + 1;
  const name = relativePath.slice(nameAt);
  const nameElement = document.createElement("span");
  nameElement.className = "preview-path-name";
  nameElement.textContent = name;
  const parts: HTMLElement[] = [nameElement];
  if (nameAt > 0) {
    const folders = document.createElement("span");
    folders.className = "preview-path-folders";
    folders.textContent = relativePath.slice(0, nameAt);
    parts.unshift(folders);
  }
  previewPathElement.classList.add("is-file");
  previewPathElement.title = relativePath;
  previewPathElement.replaceChildren(...parts);
  setPageOpenName(name);
}

// The heading of anything else: a commit, or the empty state's message.
export function setPreviewHeading(title: string, detail: string, openName: string | null = null): void {
  previewTitleElement.textContent = title;
  previewPathElement.classList.remove("is-file");
  previewPathElement.removeAttribute("title");
  previewPathElement.textContent = detail;
  setPageOpenName(openName);
}

// The preview action-icon bar buttons. `outline.ts` owns their behaviour and
// per-render visibility (it knows the rendered DOM's heading count); header
// just owns the throw-if-null query so all `#preview-*` chrome lives here.
export { outlineToggleButton, copySourceButton };

// Hide the entire action-icon bar. Called when leaving document mode (commit /
// empty previews) where neither copy-source nor an outline
// makes sense. The Rendered-view + heading-count gating for the document case
// lives in `outline.ts`'s refresh, which runs on every document render.
export function hidePreviewActionBar(): void {
  outlineToggleButton.hidden = true;
  outlineToggleButton.setAttribute("aria-pressed", "false");
  copySourceButton.hidden = true;
}

type PreviewTypePayload = {
  kind: "markdown" | "asciidoc" | "html" | "text";
  view: "rendered" | "source" | "diff";
  language: string | null;
};

export function setPreviewType(payload: PreviewTypePayload) {
  const baseLabel =
    payload.kind === "markdown"
      ? "markdown"
      : payload.kind === "asciidoc"
        ? "asciidoc"
        : payload.kind === "html"
          ? "html"
          : payload.language ?? "text";
  // When the user has flipped a markdown / asciidoc / html document into
  // source view, surface that in the type badge so it is obvious why the body
  // looks different. Text / source files are always source-rendered and do
  // not get the suffix.
  const label =
    payload.view === "source" && payload.kind !== "text"
      ? `${baseLabel} (source)`
      : baseLabel;
  previewTypeElement.textContent = label;
  previewTypeElement.hidden = false;
}

export function clearPreviewType() {
  previewTypeElement.textContent = "";
  previewTypeElement.hidden = true;
}

// The base URL a document's relative references resolve against: its
// directory under the session's base path.
export function previewBaseUrl(relativePath: string): string {
  const lastSlash = relativePath.lastIndexOf("/");
  const directory = lastSlash === -1 ? "" : relativePath.slice(0, lastSlash + 1);
  return new URL(appUrl(`/${directory}`), window.location.origin).toString();
}

export function setPreviewBase(relativePath: string) {
  // The preview's base href points at the document's directory so relative
  // references inside the markdown (e.g. <img src="./hero.svg">) resolve to
  // URLs the server's static file fallback already knows how to serve.
  previewBaseElement.href = previewBaseUrl(relativePath);
}
