// Commit-message preview renderer — writes the per-commit detail card
// (author, sha, message body, changed files) into the preview body when a commit link in
// the git-log pane is activated. Extracted from `app.ts` so the preview/
// feature folder owns this body writer alongside the other preview
// renderers.

import { previewSettled } from "./busy";
import { appUrl } from "../shared/app-url";
import { escapeHtml, escapeHtmlAttribute } from "../shared/html";
import { isPreviewableFile, type CommitFiles, type RepositorySnapshot } from "../shared/types";
import { rootOffset } from "./diff-input-key";
import { clearPreviewType, setPreviewHeading } from "./header";
import { releasePreviewZoom } from "./media-zoom";
import { hideViewToggle } from "./view-mode";
import { commitAgesRendered, commitBylineHtml } from "../shell/commit-ages";
import { buildDocumentPath } from "../shell/history";
import { appState } from "../shell/state";
import { findDocumentById } from "../shell/storage";
import { contextualAppUrl } from "../shell/watch-context";
import { releaseMediaPreview } from "../media/preview";
import { setReloadNotice } from "./presented-render";
import { leaveShownDocument } from "./scroll-memory";

const previewBaseElementMaybe = document.querySelector<HTMLBaseElement>("#preview-base");
const previewElementMaybe = document.querySelector<HTMLElement>("#preview");

if (
  !previewBaseElementMaybe ||
  !previewElementMaybe
) {
  throw new Error("uatu UI failed to initialize (preview/commit-message)");
}

// Locally-scoped non-null aliases. TypeScript's narrowing from the
// throw-if-null guard above doesn't survive into function bodies (the
// hoisted function declarations sit outside the if-block's control-flow
// scope), so we re-alias to `T` here.
const previewBaseElement: HTMLBaseElement = previewBaseElementMaybe;
const previewElement: HTMLElement = previewElementMaybe;

type Commit = RepositorySnapshot["commitLog"][number];

export function renderCommitMessage(repository: RepositorySnapshot, commit: Commit) {
  leaveShownDocument();
  releaseMediaPreview();
  releasePreviewZoom();
  setReloadNotice("hidden");
  setPreviewHeading(commit.subject, `${repository.label} · ${commit.sha}`, commit.subject);
  clearPreviewType();
  hideViewToggle();
  previewBaseElement.href = new URL(appUrl("/"), window.location.origin).toString();
  previewSettled();
  previewElement.classList.remove("empty");
  const body = commitBody(commit);
  const focused = document.activeElement?.closest(".commit-files a")?.getAttribute("href");
  previewElement.innerHTML = `
    <section class="commit-preview">
      <header>
        <p>${commitBylineHtml(commit)}</p>
        <code>${escapeHtml(commit.sha)}</code>
      </header>
      ${body ? `<pre>${escapeHtml(body)}</pre>` : ""}
      <div class="commit-files"></div>
    </section>
  `;
  commitAgesRendered();
  const files = previewElement.querySelector<HTMLElement>(".commit-files")!;
  void showCommitFiles(files, repository, commit);
  if (focused) files.querySelector<HTMLElement>(`a[href="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
}

// The message without its subject, which the header has as its title.
function commitBody({ message }: Pick<Commit, "message">): string {
  return message.replace(/^[^\n]*(?:\n[^\S\n]*\S[^\n]*)*/, "").trim();
}

// A commit never changes, and its page is drawn again with every repository
// update: what was read once is drawn at once. A few commits are enough.
const KEPT_COMMITS = 20;
const readCommits = new Map<string, CommitFiles>();

async function readCommitFiles(key: string, repository: RepositorySnapshot, commit: Commit): Promise<CommitFiles> {
  const query = new URLSearchParams({ repository: repository.id, commit: commit.sha });
  const response = await fetch(contextualAppUrl(appUrl(`/api/repositories/commit?${query}`)));
  if (!response.ok) throw new Error(`status ${response.status}`);
  const changed = await response.json() as CommitFiles;
  readCommits.set(key, changed);
  if (readCommits.size > KEPT_COMMITS) readCommits.delete(readCommits.keys().next().value!);
  return changed;
}

async function showCommitFiles(host: HTMLElement, repository: RepositorySnapshot, commit: Commit): Promise<void> {
  const key = `${repository.id}\n${commit.sha}`;
  const kept = readCommits.get(key);
  if (kept) {
    host.innerHTML = commitFilesHtml(repository, kept);
    return;
  }
  host.innerHTML = `<p class="commit-files-note">Reading the changed files…</p>`;
  try {
    host.innerHTML = commitFilesHtml(repository, await readCommitFiles(key, repository, commit));
  } catch {
    host.innerHTML = `<p class="commit-files-note">The changed files could not be read.</p>`;
  }
}

// Git uses the real path. For a renamed symlink, prefer the longest matching
// directory suffix before falling back to the whole path, as for diff entries.
function* watchedPaths(directory: string, offset: string | null, path: string) {
  if (offset) {
    if (path.startsWith(`${offset}/`)) yield `${directory}/${path.slice(offset.length + 1)}`;
    return;
  }
  if (offset === null) {
    for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
      if (directory.endsWith(`/${path.slice(0, slash)}`)) yield `${directory}/${path.slice(slash + 1)}`;
    }
  }
  yield `${directory}/${path}`;
}

function commitDocumentLookup(repository: RepositorySnapshot) {
  const watched = appState.roots
    .filter(root => repository.watchedRootIds.includes(root.id))
    .map(({ id, path }) => ({ id, directory: path.replace(/\/$/, ""), offset: rootOffset(repository, path) }));
  return (path: string) => {
    for (const { id, directory, offset } of watched) {
      for (const candidate of watchedPaths(directory, offset, path)) {
        const doc = findDocumentById(candidate);
        if (doc?.rootId === id) return doc;
      }
    }
  };
}

function commitFilesHtml(repository: RepositorySnapshot, { files, total }: CommitFiles): string {
  if (total === 0) return `<p class="commit-files-note">No changed files</p>`;
  const documentFor = commitDocumentLookup(repository);
  const rows = files.map(({ path, lines }) => {
    // Only a file that still exists opens; the preview's link handler takes it there.
    const doc = documentFor(path);
    const name = doc && isPreviewableFile(doc)
      ? `<a href="${escapeHtmlAttribute(buildDocumentPath(doc.relativePath))}">${escapeHtml(path)}</a>`
      : `<span>${escapeHtml(path)}</span>`;
    const counts = lines
      ? `<span class="file-facts-added">+${lines.added}</span> <span class="file-facts-removed">−${lines.removed}</span>`
      : "binary";
    return `<li>${name}<small>${counts}</small></li>`;
  }).join("");
  const more = total - files.length;
  return `
    <h3>${total} changed ${total === 1 ? "file" : "files"}</h3>
    <ul>${rows}</ul>
    ${more > 0 ? `<p class="commit-files-note">${more} more not listed</p>` : ""}
  `;
}
