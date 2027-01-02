// The errors ChatAdapter throws to its callers. The service and the HTTP
// routes match them by class to choose a status, and pass each message
// through to the client, so a message here is user-visible text.

export class InteractionConflictError extends Error {
  constructor(message = "interaction request is stale or already resolved") {
    super(message);
    this.name = "InteractionConflictError";
  }
}

export class InvalidPermissionChoiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidPermissionChoiceError";
  }
}

export class UsageUnsupportedError extends Error {
  constructor() {
    super("this agent does not report plan usage");
    this.name = "UsageUnsupportedError";
  }
}

export class SideGenerationUnsupportedError extends Error {
  constructor(message = "Side answers are not supported by this agent") { super(message); this.name = "SideGenerationUnsupportedError"; }
}

export class BackgroundTasksUnsupportedError extends Error {
  constructor() {
    super("this agent does not run background tasks");
    this.name = "BackgroundTasksUnsupportedError";
  }
}

export class ScheduledWakeupsUnsupportedError extends Error {
  constructor() {
    super("this agent does not schedule wakeups");
    this.name = "ScheduledWakeupsUnsupportedError";
  }
}

export class InvalidModelSelectionError extends Error {
  constructor() {
    super("selected model is not available");
    this.name = "InvalidModelSelectionError";
  }
}

export class InvalidModeSelectionError extends Error {
  constructor() {
    super("selected mode is not available");
    this.name = "InvalidModeSelectionError";
  }
}

export class InvalidVariantSelectionError extends Error {
  constructor(message = "selected variant is not available") {
    super(message);
    this.name = "InvalidVariantSelectionError";
  }
}

export class InvalidConversationTitleError extends Error {
  constructor(message = "conversation title must be non-empty and at most 200 bytes") {
    super(message);
    this.name = "InvalidConversationTitleError";
  }
}

export class ConversationRenameUnsupportedError extends Error {
  constructor() {
    super("conversation rename is not supported");
    this.name = "ConversationRenameUnsupportedError";
  }
}

export class ReversibleHistoryUnsupportedError extends Error {
  constructor() {
    super("reversible conversation history is not supported");
    this.name = "ReversibleHistoryUnsupportedError";
  }
}

export class QueuedMessageNotHeldError extends Error {
  constructor() {
    super("message is no longer held");
    this.name = "QueuedMessageNotHeldError";
  }
}

export class QueuedMessageBeingEditedError extends Error {
  constructor() {
    super("the message is being edited");
    this.name = "QueuedMessageBeingEditedError";
  }
}

export class QueuedMessageEditEndedError extends Error {
  constructor() {
    super("the message is no longer being edited here");
    this.name = "QueuedMessageEditEndedError";
  }
}

export class ChatQueueFullError extends Error {
  constructor() {
    super("the message queue is full");
    this.name = "ChatQueueFullError";
  }
}

// opencode-v2-steering D7: the agent delivered the steer into its turn
// before the withdrawal reached it. The message stays delivered — never
// held, returned, or sent again — and the user is told it was too late.
export class SteerAlreadyDeliveredError extends Error {
  constructor() {
    super("the message was already delivered");
    this.name = "SteerAlreadyDeliveredError";
  }
}

// The agent neither confirmed nor denied a withdrawal within the bounded
// wait, and the available list/history cannot establish its outcome. The
// mutation refuses to return or requeue the input rather than guessing (D7).
export class SteerWithdrawalUnconfirmedError extends Error {
  constructor() {
    super("the agent has not confirmed the withdrawal; delivery is unconfirmed, so the message was not returned or queued again");
    this.name = "SteerWithdrawalUnconfirmedError";
  }
}

// add-antigravity-chat D9: an immediate-steering agent definitely did not
// take the steer. Nothing was delivered or published, so the submitting
// client restores the draft with the agent's own reason.
export class SteerRefusedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "SteerRefusedError";
  }
}

export class SteeringUnsupportedError extends Error {
  constructor() {
    super("this agent does not support steering");
    this.name = "SteeringUnsupportedError";
  }
}

export class SendNowUnsupportedError extends Error {
  constructor() {
    super("this agent does not support sending a held message now");
    this.name = "SendNowUnsupportedError";
  }
}

// Send now is refused while a turn runs on an agent without steering, and a
// steer cannot be woken while the turn it would join is still running.
export class SendNowUnavailableError extends Error {
  constructor() {
    super("a turn is running; the message is delivered when it ends");
    this.name = "SendNowUnavailableError";
  }
}

// Skills, slash commands, and /reload are always the workspace queue's:
// the agent's inbox cannot run them under Uatu's own built-ins.
export class CommandSteeringError extends Error {
  constructor() {
    super("a command cannot be steered; it stays queued");
    this.name = "CommandSteeringError";
  }
}

export class UnknownAttachmentError extends Error {
  constructor() {
    super("prompt references an attachment the workspace has not stored");
    this.name = "UnknownAttachmentError";
  }
}

// Attachments cannot ride a slash command: the provider's command dispatch
// has no attachment surface, and silently dropping images the user attached
// would be worse than refusing. Checked at admission against the live
// command list; dispatch pins attachment-bearing prompts to the prose route,
// so a held message can never fail on this at delivery time.
export class CommandAttachmentsError extends Error {
  constructor() {
    super("attachments cannot be sent with a slash command");
    this.name = "CommandAttachmentsError";
  }
}
