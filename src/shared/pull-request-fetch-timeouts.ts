// Git's timer starts after the session reads PR detail and checks local
// commits. Allow extra time for those steps, pruning, a possible detail
// refresh if the head moved, and delivery of the result (including a 504).
export const PULL_REQUEST_FETCH_TIMEOUT_MS = 120_000;
export const PULL_REQUEST_FETCH_REQUEST_TIMEOUT_MS = PULL_REQUEST_FETCH_TIMEOUT_MS + 60_000;
