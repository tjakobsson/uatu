// What a chat feature module reads from the coordinator (initChat in ui.ts):
// getters, because a selection or an agent change replaces the values. A module
// takes only the members it needs and adds its own beside them.

import type { ChatProjection } from "./projection";
import type { ChatCapability, ChatModel } from "./types";

export interface ChatContext {
  /** The selected conversation, or null while none is loaded. */
  projection(): ChatProjection | null;
  /** Whether the agent has a capability; true until it has declared itself. */
  declares(capability: ChatCapability): boolean;
  /** The selected agent's model catalog. */
  models(): readonly ChatModel[];
}
