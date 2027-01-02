import { checkPendingReview, PENDING_CHANGED_MESSAGE, PENDING_CHANGED_STATE, PENDING_UNVERIFIABLE_MESSAGE, type GithubRepositoryRef, type PendingReviewOnGithub, type ShownPendingReview } from "../shared/github-contract";

// A refusal the /api/github/* routes turn into an HTTP status plus a short,
// user-facing message. Nothing else (stack, stderr, environment) reaches a
// client.
// `state` names a refusal the browser tells apart from others with the same
// status (`not-github`: the repository itself isn't on GitHub; `missing`: the
// repository answered and has no such pull request, unlike a repository that
// isn't found or isn't visible to the credential, which is worth a Retry;
// `pending-changed`: Submit or Discard named a pending review that changed).
export class GithubError extends Error {
  constructor(readonly httpStatus: number, message: string, readonly state: string | null = null) {
    super(message);
  }
}

export function repositoryChanged(): GithubError {
  return new GithubError(409, "The GitHub repository changed. Refresh the pull request.", "repository-changed");
}

export function assertWriteRepository(expected: GithubRepositoryRef, actual: GithubRepositoryRef): void {
  if (expected.host !== actual.host || expected.owner !== actual.owner || expected.name !== actual.name) throw repositoryChanged();
}

// Submit or Discard sent with a pending review GitHub no longer has as shown
// (another comment, one gone, another review): refused before any write.
export function pendingReviewChanged(): GithubError {
  return new GithubError(409, PENDING_CHANGED_MESSAGE, PENDING_CHANGED_STATE);
}

// Submit's and Discard's check, before any write: refused when the pending
// review changed, or has more comments than GitHub listed (then a Reload
// wouldn't help, so the refusal says to finish it on GitHub).
export function assertShownPendingReview(shown: ShownPendingReview, actual: PendingReviewOnGithub): void {
  const check = checkPendingReview(shown, actual);
  if (check === "changed") throw pendingReviewChanged();
  if (check === "unverifiable") throw new GithubError(409, PENDING_UNVERIFIABLE_MESSAGE);
}
