// Change-overview pane — renders the per-repository change context (branch,
// dirty state, compare anchor, warnings, untracked indicator) and the
// changed-file count summary used by the file-count chip. Extracted from
// `app.ts` so the sidebar feature folder owns the change-overview
// presentation in one place.

import { escapeHtml, escapeHtmlAttribute } from "../shared/html";
import type { RepositorySnapshot, CompareTarget } from "../shared/types";
import { identityColor, identityHue, identityTextColor } from "../shell/identity";
import { renderSidebar } from "./shell";
import { showChangedFiles } from "./files-filter";
import { appState } from "../shell/state";
import { persistPersonalWorkspaceState } from "../shell/personal-state";
import { refreshServerStateForContext } from "../shell/events";
import { documentDiffCache, loadDocument } from "../preview/mount";
import type { FilesPaneFilterMembership, GitStatusForView } from "./tree-view";
import { schedulePaneHeightNormalization } from "./panes";

const COMPARE_TARGET_OPTIONS: { target: CompareTarget; label: string }[] = [
  { target: "base", label: "Since base" },
  { target: "last-commit", label: "Since last commit" },
];

const changeOverviewElementMaybe = document.querySelector<HTMLDivElement>("#change-overview");

if (!changeOverviewElementMaybe) {
  throw new Error("uatu UI failed to initialize (sidebar/change-overview)");
}

const changeOverviewElement: HTMLDivElement = changeOverviewElementMaybe;

// The freshness of what the pane shows stands in its header, whose height it
// cannot change. Data being read again is no news until it takes a while: the
// server says "stale" only then (server/repository-refresh.ts).
function syncOverviewStatus(shown: boolean): void {
  const element = document.querySelector<HTMLElement>("#change-overview-status");
  if (!element) return;
  const status = shown ? appState.repositoryFreshness.status : "ready";
  const text = status === "error" ? "Refresh failed" : status === "ready" ? "" : "Refreshing…";
  if (element.textContent !== text) element.textContent = text;
  element.title = status === "error" ? "The repository could not be read again. The last data is shown." : "";
}

// The compare-target toggle is session-global, so it renders once above the
// per-repository sections. Returns "" when no repository can be compared
// (non-git session) — there is nothing to switch between.
function renderCompareTargetControl(): string {
  const available = appState.repositories.filter(
    repository => repository.status === "available",
  );
  if (available.length === 0) {
    return "";
  }
  // When no base is resolvable the two targets describe the same diff; surface
  // that rather than implying a meaningful choice (collapsed state).
  const collapsed = available.every(repository => repository.base.targetsCollapsed);
  const options = COMPARE_TARGET_OPTIONS.map(option => {
    const active = appState.compareTarget === option.target;
    return `
      <button
        type="button"
        class="compare-target-option${active ? " is-active" : ""}"
        data-compare-target="${escapeHtmlAttribute(option.target)}"
        aria-pressed="${active ? "true" : "false"}"
      >${escapeHtml(option.label)}</button>
    `;
  }).join("");
  const note = collapsed
    ? `<p class="compare-target-note">No base branch found. Both show uncommitted changes.</p>`
    : "";
  return `
    <div class="compare-target-control" role="group" aria-label="Compare against"${collapsed ? " data-collapsed=\"true\"" : ""}>
      ${options}
    </div>
    ${note}
  `;
}

// The repository name doubles as the project identity marker (issues
// #101/#102): a badge tinted with the same hue as the tab favicon, so the
// color learned in the tab strip is the color seen in the pane. The hue
// hashes the repository's watched roots' paths — the same inputs the
// favicon uses — so single-repo sessions match exactly. The "+N"-style
// shorthand elsewhere hides paths; here the tooltip carries them all.
function renderRepositoryName(repository: RepositorySnapshot): string {
  const roots = appState.roots.filter(root => repository.watchedRootIds.includes(root.id));
  const hue = identityHue(roots);
  // `id` is the watched entry's absolute path — the file itself for
  // file-scoped sessions, where `path` degrades to the parent directory.
  const tooltip = roots.length > 0 ? roots.map(root => root.id).join("\n") : repository.rootPath;
  return `
    <h3 class="repo-name">
      <span class="project-marker" style="background-color: ${escapeHtmlAttribute(identityColor(hue))}; color: ${identityTextColor(hue)}" title="${escapeHtmlAttribute(tooltip)}">${escapeHtml(repository.label)}</span>
    </h3>
  `;
}

// Which base the changes since the base are measured from, in words.
function baseText({ base }: RepositorySnapshot): string {
  if (base.mode === "unavailable" || base.mode === "dirty-worktree-only" || !base.ref) return "none found";
  const origin = base.mode === "remote-default" ? "default branch of the remote" : "no remote default found";
  return `${base.ref} (${origin})${base.mergeBase ? ` · ${base.mergeBase.slice(0, 7)}` : ""}`;
}

export function changedFilesText(count: number): string {
  return count === 0 ? "No changed files" : `${count} changed ${count === 1 ? "file" : "files"}`;
}

// The count leads to the files it counts.
function changedFilesHtml(repository: RepositorySnapshot): string {
  const text = changedFilesText(repository.changedFiles.length);
  return repository.changedFiles.length === 0 ? `<strong>${text}</strong>`
    : `<button type="button" class="overview-count" data-show-changed="${escapeHtmlAttribute(repository.id)}" title="Show the changed files in Files">${text}</button>`;
}

// The repositories whose details are open: each update rewrites the pane.
const openDetails = new Set<string>();

// Rewritten only when something changed, and with keyboard focus kept on the
// control that had it.
function setOverviewHtml(html: string): void {
  if (changeOverviewElement.innerHTML !== "" && renderedHtml === html) return;
  renderedHtml = html;
  const focused = changeOverviewElement.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
  const selector = focused?.dataset.compareTarget ? `[data-compare-target="${focused.dataset.compareTarget}"]`
    : focused?.dataset.repositoryDetails ? `[data-repository-details="${CSS.escape(focused.dataset.repositoryDetails)}"]`
    : focused?.dataset.showChanged ? `[data-show-changed="${CSS.escape(focused.dataset.showChanged)}"]` : null;
  changeOverviewElement.innerHTML = html;
  if (selector) changeOverviewElement.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
}
let renderedHtml = "";

export function renderChangeOverview() {
  const freshness = appState.repositoryFreshness;
  syncOverviewStatus(appState.repositories.length > 0);
  if (appState.repositories.length === 0) {
    setOverviewHtml(`<div class="pane-empty">${freshness.status === "pending" || freshness.status === "stale"
      ? "Loading repository data…" : "Repository data is unavailable."}</div>`);
    return;
  }

  const several = appState.repositories.length > 1;
  const sections = appState.repositories
    .map(repository => {
      const meta = repository.metadata;
      const warnings = repository.configWarnings.map(warning => `<div class="config-warning">${escapeHtml(warning)}</div>`).join("");
      if (meta.status !== "git" || repository.status !== "available") {
        return `
          <section class="overview-repo">
            ${several ? renderRepositoryName(repository) : ""}
            ${warnings}
            <p class="pane-empty">${escapeHtml(meta.message ?? repository.message ?? "The changes of this repository are unavailable.")}</p>
          </section>
        `;
      }

      // The precise, portable ref the changed files were computed against
      // (e.g. `origin/main`, `HEAD`), so the count carries its meaning when
      // read away from the toggle. The base's origin and merge-base are
      // details, shown only there.
      const compareAnchor = `compared with ${repository.base.comparedAgainstRef}`;
      const hasUntracked = repository.changedFiles.some(file => file.status.startsWith("?"));
      const untrackedIndicator = hasUntracked
        ? `<div class="untracked-indicator" data-untracked-indicator>Includes untracked files</div>`
        : "";
      const id = escapeHtmlAttribute(repository.id);
      const open = openDetails.has(repository.id);

      return `
        <section class="overview-repo">
          <div class="overview-line">
            <p class="overview-summary">${several ? `<b>${escapeHtml(repository.label)}:</b> ` : ""}${changedFilesHtml(repository)}
              <span class="compare-anchor">${escapeHtml(compareAnchor)}</span></p>
            <button type="button" class="overview-details-toggle" data-repository-details="${id}" aria-expanded="${open}" aria-label="Repository details${several ? `, ${escapeHtmlAttribute(repository.label)}` : ""}" title="Branch, commit and base"></button>
          </div>
          <div class="overview-details"${open ? "" : " hidden"}>
            ${renderRepositoryName(repository)}
            <dl class="repo-facts">
              <div><dt>Branch</dt><dd>${escapeHtml(meta.branch ?? `detached ${meta.commitShort ?? ""}`.trim())}</dd></div>
              <div><dt>Commit</dt><dd>${escapeHtml(meta.commitShort ?? "unknown")}</dd></div>
              <div><dt>Uncommitted changes</dt><dd>${meta.dirty ? "yes" : "none"}</dd></div>
              <div><dt>Base</dt><dd>${escapeHtml(baseText(repository))}</dd></div>
            </dl>
            ${untrackedIndicator}
          </div>
          ${warnings}
        </section>
      `;
    })
    .join("");

  setOverviewHtml(sections + renderCompareTargetControl());
}

export function filterMembershipHasAnyPath(filter: FilesPaneFilterMembership): boolean {
  for (const allowed of filter.allowedByRoot.values()) {
    if (allowed.size > 0) return true;
  }
  return false;
}

// First repository with available change data wins; the chip is global
// across multi-root sessions, so a single base label is sufficient (and
// degrading to a generic label is fine when bases differ or aren't available).
// Uses `comparedAgainstRef` (the ref the active compare target actually
// measured against), not `base.ref` — otherwise the "No changes vs <X>" empty
// state would say `origin/main` even in last-commit mode, where the file list
// is measured against `HEAD`.
export function primaryCompareBaseLabel(): string | null {
  for (const repo of appState.repositories) {
    if (repo.status !== "available") {
      continue;
    }
    return repo.base.comparedAgainstRef;
  }
  return null;
}

// Empty-state copy named in `sidebar-shell`: `No changes vs <base>` when at
// least one repository's change data is available, `Changed filter is
// unavailable — no git repository` otherwise.
export function filterEmptyStateCopy(repos: readonly RepositorySnapshot[]): string {
  const anyAvailable = repos.some(repo => repo.status === "available");
  if (!anyAvailable) {
    return "Changed filter is unavailable — no git repository";
  }
  const label = primaryCompareBaseLabel();
  return label ? `No changes vs ${label}` : "No changes vs the compare base";
}

export function formatFileCountDisplay(input: {
  filterOn: boolean;
  visibleCount: number;
  visibleBinaryCount: number;
  totalCount: number;
  totalBinaryCount: number;
}): string {
  // "N of M file(s)" — the noun agrees with the SET size (M), not the
  // subset (N): "1 of 1 file", "1 of 2 files", "2 of 5 files".
  const filesWord = input.totalCount === 1 ? "file" : "files";
  const head = input.filterOn
    ? `${input.visibleCount} of ${input.totalCount} ${filesWord}`
    : `${input.totalCount} ${filesWord}`;
  const binaryCount = input.filterOn ? input.visibleBinaryCount : input.totalBinaryCount;
  if (binaryCount > 0) {
    return `${head} · ${binaryCount} binary`;
  }
  return head;
}

export function collectGitStatusEntries(repos: readonly RepositorySnapshot[]): GitStatusForView[] {
  const out: GitStatusForView[] = [];
  for (const repo of repos) {
    if (repo.status !== "available") {
      continue;
    }
    for (const change of repo.changedFiles) {
      const status = mapChangedFileStatus(change.status);
      if (!status) {
        continue;
      }
      // A repository can span multiple watched roots; emit one entry per root
      // so the annotation lands wherever the file is visible in the tree.
      for (const rootId of repo.watchedRootIds) {
        out.push({ relativePath: change.path, rootId, status });
      }
    }
    // Gitignored files: distinct from "changed" entirely — these are files
    // on disk that git refuses to track. Annotating them as `ignored` lets a
    // reviewer distinguish "this is a clean tracked file" from "git is
    // intentionally not following this" (e.g. local-only settings).
    for (const relativePath of repo.gitIgnoredFiles) {
      for (const rootId of repo.watchedRootIds) {
        out.push({ relativePath, rootId, status: "ignored" });
      }
    }
  }
  return out;
}

function mapChangedFileStatus(raw: string): GitStatusForView["status"] | null {
  const head = (raw[0] ?? "").toUpperCase();
  switch (head) {
    case "A":
      return "added";
    case "M":
      return "modified";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "U":
    case "?":
      return "untracked";
    case "!":
      return "ignored";
    default:
      return null;
  }
}

// Apply a compare-target switch: persist it, drop now-stale cached diffs,
// Owner mutator for `appState.compareTarget`: assign, persist the preference,
// and drop diffs cached against the previous target. Server POST and
// re-render side effects stay with the callers (this pane's change handler
// and the SSE reducer adopting another tab's switch).
export function adoptCompareTarget(target: CompareTarget): void {
  appState.compareTarget = target;
  persistPersonalWorkspaceState({ compareTarget: target });
  // Cached diffs were computed against the previous target.
  documentDiffCache.clear();
}

// optimistically re-render the control, push the choice to the server (which
// recomputes + rebroadcasts the change data over SSE), and refresh the active
// Diff view against the new target. Mirrors the server-session model of
// `setScope`.
async function applyCompareTargetChange(target: CompareTarget): Promise<void> {
  if (appState.compareTarget === target) {
    return;
  }
  adoptCompareTarget(target);
  // Optimistic re-render so the toggle reflects the choice immediately; the
  // changed-files context + anchor refresh when the server rebroadcasts
  // snapshots.
  renderSidebar();
  await refreshServerStateForContext().catch(() => undefined);
  // The server sets its target synchronously before responding, so by now the
  // diff endpoint will resolve against the new target. Re-fetch the active
  // document if it is currently in Diff view.
  if (
    appState.previewMode.kind === "document" &&
    appState.selectedId &&
    appState.viewMode === "diff"
  ) {
    await loadDocument(appState.selectedId);
  }
}

export function initChangeOverviewClickHandler(): void {
  changeOverviewElement.addEventListener("click", event => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) {
      return;
    }

    const compareButton = target.closest<HTMLButtonElement>("button[data-compare-target]");
    if (compareButton) {
      const next = compareButton.dataset.compareTarget;
      if (next === "base" || next === "last-commit") {
        void applyCompareTargetChange(next);
      }
      return;
    }
    if (target.closest("[data-show-changed]")) {
      showChangedFiles();
      return;
    }
    const id = target.closest<HTMLElement>("[data-repository-details]")?.dataset.repositoryDetails;
    if (!id) return;
    if (!openDetails.delete(id)) openDetails.add(id);
    renderChangeOverview();
    // The pane takes the height of what it now shows.
    schedulePaneHeightNormalization();
  });
}
