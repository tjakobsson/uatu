// Limits both the server and the browser must agree on.

// The largest chat prompt text, in UTF-8 bytes. The prompt route refuses more
// with 413; the review panel measures its message against it before sending.
export const CHAT_PROMPT_BYTES = 64 * 1024;
