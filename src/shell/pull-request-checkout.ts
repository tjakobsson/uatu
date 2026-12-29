// Checking a pull request out as a Hub worktree (switcher phase 3; design D12
// of add-github-pr-review). The client already knows the pull request's
// number, head branch and whether it comes from a fork, and the remote that
// is the GitHub repository; the Hub needs nothing else and asks GitHub
// nothing.
//
//   fork             one request: `pull-request` mode, branch `pr/<n>` from
//                    `refs/pull/<n>/head` on that remote.
//   same repository  the existing worktree fetch, then the head branch: an
//                    existing local branch of that name as it is, else a new
//                    tracking branch on `<remote>/<head>`. It stays pushable.
//
// The Hub API lives outside the session's base path (src/shell/hub-nav.ts
// explains why), so `api` is the published family's own path from Hub state.

import { pullRequestLocalBranch } from "../shared/github-contract";
import { parseWorktreeEndpointResult, parseWorktreeInventoryResponse, parseWorktreeRefsResponse, type WorktreeOperationResult } from "../shared/worktree-contract";

export type PullRequestCheckoutTarget = {
  readonly number: number;
  readonly headRefName: string;
  readonly headRefOid: string;
  readonly isCrossRepository: boolean;
  // The local name of the remote that is the pull request's GitHub repository.
  readonly remote: string;
};

export type PullRequestCheckoutOutcome =
  | {
    readonly ok: true;
    readonly branch: string;
    readonly workspaceId: string;
    // An existing branch was checked out as it was. Null if we could
    // not verify its commit after creation.
    readonly differsFromHead: boolean | null;
  }
  | { readonly ok: false; readonly message: string };

const REQUEST_FAILED = "The Hub did not answer. Nothing was retried; try again.";

async function post<T>(fetchImpl: typeof fetch, url: string, body: Record<string, unknown>, parse: (value: unknown) => T): Promise<T> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error(REQUEST_FAILED);
  }
  if (!response.ok) throw new Error(REQUEST_FAILED);
  try {
    return parse(await response.json());
  } catch {
    throw new Error("The Hub's answer could not be read. Nothing was retried; try again.");
  }
}

// A local read, not a fetch. Before confirmation this tells us whether the
// branch exists. After creation it supplies the head omitted by existing-local.
// A failed read must never turn a completed creation into a retry.
async function inventory(api: string, sourceWorkspaceId: string, fetchImpl: typeof fetch) {
  try {
    const response = await fetchImpl(`${api}?source=${encodeURIComponent(sourceWorkspaceId)}`, {
      headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const { inventory } = parseWorktreeInventoryResponse(await response.json());
    return inventory.status === "ready" && inventory.sourceWorkspaceId === sourceWorkspaceId ? inventory : null;
  } catch {
    return null;
  }
}

export async function hasLocalBranch(api: string, sourceWorkspaceId: string, branch: string, fetchImpl: typeof fetch = fetch): Promise<boolean | null> {
  return (await inventory(api, sourceWorkspaceId, fetchImpl))?.refs.local.includes(branch) ?? null;
}

function outcomeOf(result: WorktreeOperationResult, localDiffers: boolean | null = false): PullRequestCheckoutOutcome {
  if (!result.ok) {
    // Git created the checkout and registering it failed: the Hub dashboard
    // offers Retry registration for exactly that checkout.
    const retained = result.retainedCheckout ? " The checkout was kept; finish it from the Hub dashboard." : "";
    return { ok: false, message: `${result.error.message}${retained}` };
  }
  const checkout = result.checkout!;
  return {
    ok: true,
    branch: checkout.branch ?? "",
    workspaceId: checkout.workspaceId!,
    // For forks the Hub has just fetched the PR head, newer than the list.
    differsFromHead: result.pullRequestHead === undefined ? localDiffers
      : checkout.head === undefined ? null : checkout.head !== result.pullRequestHead,
  };
}

export async function checkOutPullRequest(
  api: string,
  sourceWorkspaceId: string,
  target: PullRequestCheckoutTarget,
  fetchImpl: typeof fetch = fetch,
): Promise<PullRequestCheckoutOutcome> {
  const create = (body: Record<string, unknown>) =>
    post(fetchImpl, `${api}/create`, { sourceWorkspaceId, ...body }, value => parseWorktreeEndpointResult(value, "create"));
  try {
    if (target.isCrossRepository) {
      return outcomeOf(await create({ mode: "pull-request", pullRequest: { number: target.number, remote: target.remote } }));
    }
    const fetched = await post(fetchImpl, `${api}/fetch`, { sourceWorkspaceId }, parseWorktreeRefsResponse);
    if (!fetched.ok) return { ok: false, message: fetched.error.message };
    const branch = pullRequestLocalBranch(target);
    if (fetched.refs.local.includes(branch)) {
      const result = await create({ mode: "existing-local", base: { kind: "local", ref: branch } });
      if (!result.ok) return outcomeOf(result);
      const checkout = result.checkout!;
      const head = checkout.head ?? (await inventory(api, sourceWorkspaceId, fetchImpl))?.checkouts.find(entry =>
        entry.repositoryId === checkout.repositoryId && entry.checkoutId === checkout.checkoutId && entry.availability === "present"
      )?.head;
      // The Hub reports a short revision; the session has the full OID.
      return outcomeOf(result, head && target.headRefOid ? !target.headRefOid.startsWith(head) : null);
    }
    const tracking = `${target.remote}/${branch}`;
    if (!fetched.refs.remote.includes(tracking)) {
      return { ok: false, message: `${target.remote} has no branch ${branch}. It may have been deleted or renamed; nothing was created.` };
    }
    return outcomeOf(await create({ mode: "remote-tracking", base: { kind: "remote", ref: tracking } }));
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : REQUEST_FAILED };
  }
}
