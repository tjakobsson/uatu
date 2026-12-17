import { PENDING_CHANGED_MESSAGE, PENDING_CHANGED_STATE } from "../shared/github-contract";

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

// Submit or Discard sent with a pending review GitHub no longer has as shown
// (another comment, one gone, another review): refused before any write.
export function pendingReviewChanged(): GithubError {
  return new GithubError(409, PENDING_CHANGED_MESSAGE, PENDING_CHANGED_STATE);
}
