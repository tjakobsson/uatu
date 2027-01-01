// Decide when a destination ACP session has taken a switched prompt.
import { OperationOutcomeUnknownError } from "../provider";

/** ACP has no prompt acknowledgement. An execution frame can arrive before
 * the result (and permission requests can block that result indefinitely). */
export function handoffAdmission(milliseconds: number, accept: () => void, discard: (unknown: boolean) => void) {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const timer = setTimeout(() => finish(new OperationOutcomeUnknownError()), milliseconds);
  let pending = true;
  function finish(error?: unknown) {
    if (!pending) return;
    pending = false;
    clearTimeout(timer);
    if (error === undefined) {
      accept();
      resolve();
    } else {
      discard(error instanceof OperationOutcomeUnknownError);
      reject(error);
    }
  }
  return { promise, finish };
}

export function executionUpdate(update: { sessionUpdate?: unknown; content?: unknown; toolCallId?: unknown } | undefined): boolean {
  switch (update?.sessionUpdate) {
    case "agent_message_chunk":
    case "agent_thought_chunk": {
      const text = (update.content as { text?: unknown } | null)?.text;
      return typeof text === "string" && text.length > 0;
    }
    case "tool_call":
    case "tool_call_update":
      return typeof update.toolCallId === "string" && update.toolCallId.length > 0;
    default:
      return false;
  }
}
