// Presentation/input rules only. Ref inventory and operations belong to callers.

// A branch IS the child's display name (src/hub/worktree-registrar.ts), so it
// must satisfy the registry's own display-name ceiling
// (src/hub/registry.ts WORKSPACE_DISPLAY_NAME_MAX_LENGTH) or registration
// throws after Git has already created the checkout and branch — an
// unrecoverable "Retry registration" loop. worktree-branches.test.ts asserts
// the two ceilings stay in sync.
// Self-contained scope: serialized clients receive dependencies by stable
// property keys, never by concatenating independently minified identifiers.
export function createWorktreeBranchRules() {
  const WORKTREE_BRANCH_NAME_MAX_LENGTH = 64;
  /** Why Git or Uatu would refuse the name, in words for the field's hint;
   *  null for a usable name. */
  function worktreeBranchProblem(branch: string): string | null {
    if (!branch) return "Enter a branch name.";
    if ([...branch].length > WORKTREE_BRANCH_NAME_MAX_LENGTH) return `Branch names are limited to ${WORKTREE_BRANCH_NAME_MAX_LENGTH} characters in UatuCode.`;
    if (/\s/.test(branch)) {
      const hyphenated = branch.trim().replace(/\s+/g, "-");
      return `Branch names cannot contain spaces.${worktreeBranchProblem(hyphenated) === null ? ` Try ${hyphenated}.` : ""}`;
    }
    if (branch === "@") return "A branch cannot be named @.";
    if (/^[-/]/.test(branch)) return `Branch names cannot start with ${branch[0]}.`;
    const character = /[\x00-\x1f\x7f~^:?*\\\[]/.exec(branch)?.[0];
    if (character !== undefined) return character < " " || character === "\x7f" ? "Branch names cannot contain control characters." : `Branch names cannot contain ${character}.`;
    const sequence = /\.\.|@\{|\/\//.exec(branch)?.[0];
    if (sequence) return `Branch names cannot contain ${sequence}.`;
    if (/[/.]$/.test(branch)) return `Branch names cannot end with ${branch.slice(-1)}.`;
    for (const part of branch.split("/")) {
      if (part.startsWith(".")) return "No part of a branch name can start with a dot.";
      if (part.endsWith(".lock")) return "No part of a branch name can end with .lock.";
    }
    return null;
  }
  function validWorktreeBranch(branch: string): boolean {
    return worktreeBranchProblem(branch) === null;
  }
  function initialWorktreeBase(local: readonly string[], remote: readonly string[]): string {
    if (local.includes("main")) return "local:main";
    const mains = remote.filter(ref => ref.slice(ref.indexOf("/") + 1) === "main");
    return mains.length === 1 ? `remote:${mains[0]}` : "";
  }
  function localTrackingBranch(remoteRef: string): string {
    const separator = remoteRef.indexOf("/");
    return separator < 0 ? remoteRef : remoteRef.slice(separator + 1);
  }

  // The destination folder name. Only the FOLDER is sanitized — the branch and
  // the child's display name keep their exact spelling, slashes included.
  // Kept deliberately narrow (ASCII, lowercase) so the path is typable in a
  // terminal on every filesystem; two branches can therefore sanitize to the
  // same folder, which worktreeDestinationCandidates disambiguates.
  function worktreeFolderName(branch: string): string {
    return branch.replace(/[^a-zA-Z0-9_-]/g, "-").toLowerCase().slice(0, 100).replace(/^-+/, "") || "branch";
  }

  // FNV-1a over the exact branch: a deterministic, collision-disambiguating
  // suffix that is stable across restarts and hosts, so a retried creation
  // targets the same destination rather than accumulating siblings.
  function branchSuffix(branch: string): string {
    let hash = 2166136261;
    for (const character of branch) hash = Math.imul(hash ^ character.codePointAt(0)!, 16777619);
    return (hash >>> 0).toString(16).padStart(8, "0");
  }

  // The predetermined sibling destination `<main-folder>.worktrees/<folder>`
  // and its one deterministic fallback. There is no destination form and no
  // third guess: when both are occupied the caller refuses rather than
  // overwriting or inventing another path (design §3).
  function worktreeDestinationCandidates(mainPath: string, branch: string): [string, string] {
    const separator = mainPath.includes("\\") && !mainPath.includes("/") ? "\\" : "/";
    const parent = `${mainPath.replace(/[/\\]+$/, "")}.worktrees`;
    const folder = worktreeFolderName(branch);
    return [`${parent}${separator}${folder}`, `${parent}${separator}${folder}-${branchSuffix(branch)}`];
  }
  return { WORKTREE_BRANCH_NAME_MAX_LENGTH, worktreeBranchProblem, validWorktreeBranch, initialWorktreeBase, localTrackingBranch, worktreeFolderName, worktreeDestinationCandidates };
}
const branchRules = createWorktreeBranchRules();

export const WORKTREE_BRANCH_NAME_MAX_LENGTH = branchRules.WORKTREE_BRANCH_NAME_MAX_LENGTH;
export const validWorktreeBranch = branchRules.validWorktreeBranch;
export const worktreeBranchProblem = branchRules.worktreeBranchProblem;
export const initialWorktreeBase = branchRules.initialWorktreeBase;
export const localTrackingBranch = branchRules.localTrackingBranch;
export const worktreeFolderName = branchRules.worktreeFolderName;
export const worktreeDestinationCandidates = branchRules.worktreeDestinationCandidates;
