// Decide when a destination ACP session has taken a switched prompt.
import { OperationOutcomeUnknownError } from "../provider";
import {
  AUTH_REQUIRED_CODE,
  rpcErrorCode,
} from "./connection";

/** Once sent, an internal error or cancellation can follow a recorded prompt.
 * Even -32600 can be the SDK rejecting a malformed *response*. */
export function handoffFailure(error: unknown, sessionId: string): unknown {
  switch (rpcErrorCode(error)) {
    case AUTH_REQUIRED_CODE:
    case -32601: // Method not found
    case -32602: // Invalid parameters
      return error;
    case -32002: // Only the session itself, not a missing file or other resource.
      if ((error as { data?: { sessionId?: unknown } }).data?.sessionId === sessionId) return error;
  }
  return new OperationOutcomeUnknownError();
}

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
