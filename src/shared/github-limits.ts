// Per gh invocation. Browser deadlines for multi-step operations must
// also cover local Git checks and delivery of the response.
export const GITHUB_READ_TIMEOUT_MS = 15_000;
export const GITHUB_WRITE_TIMEOUT_MS = 30_000;
export const FILES_PAGE_LIMIT = 30;
export const REVIEW_WRITE_TIMEOUT_MS = GITHUB_READ_TIMEOUT_MS + 2 * GITHUB_WRITE_TIMEOUT_MS + 45_000;
// A cold comparison reads the REST pages, then rechecks the head and base.
const FILES_READ_MS = (FILES_PAGE_LIMIT + 1) * GITHUB_READ_TIMEOUT_MS;
export const NEW_THREAD_TIMEOUT_MS = REVIEW_WRITE_TIMEOUT_MS + FILES_READ_MS;
// Conversation and threads run together, before the files read. Leave
// room for local Git, transport setup, scheduling and response delivery.
export const PULL_REQUEST_DETAIL_TIMEOUT_MS = GITHUB_READ_TIMEOUT_MS + FILES_READ_MS + 45_000;

// Git's timer starts after the session reads PR detail and checks local
// commits. Allow extra time for those steps, pruning, a possible detail
// refresh if the head moved, and delivery of the result (including a 504).
export const PULL_REQUEST_FETCH_TIMEOUT_MS = 120_000;
export const PULL_REQUEST_FETCH_REQUEST_TIMEOUT_MS = PULL_REQUEST_FETCH_TIMEOUT_MS + 2 * PULL_REQUEST_DETAIL_TIMEOUT_MS + 30_000;
