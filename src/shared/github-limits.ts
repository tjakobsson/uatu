// Per gh invocation. The browser's write deadline must cover several
// invocations plus local Git checks and delivery of the response.
export const GITHUB_READ_TIMEOUT_MS = 15_000;
export const GITHUB_WRITE_TIMEOUT_MS = 30_000;
export const FILES_PAGE_LIMIT = 30;
export const REVIEW_WRITE_TIMEOUT_MS = GITHUB_READ_TIMEOUT_MS + 2 * GITHUB_WRITE_TIMEOUT_MS + 45_000;
// A new line comment may also need to verify the path against a cold
// changed-files cache. Each REST page can use a separate read budget.
export const NEW_THREAD_TIMEOUT_MS = REVIEW_WRITE_TIMEOUT_MS + FILES_PAGE_LIMIT * GITHUB_READ_TIMEOUT_MS;

// Git's timer starts after the session reads PR detail and checks local
// commits. Allow extra time for those steps, pruning, a possible detail
// refresh if the head moved, and delivery of the result (including a 504).
export const PULL_REQUEST_FETCH_TIMEOUT_MS = 120_000;
export const PULL_REQUEST_FETCH_REQUEST_TIMEOUT_MS = PULL_REQUEST_FETCH_TIMEOUT_MS + 60_000;
