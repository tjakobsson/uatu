import { describe, expect, test } from "bun:test";
import * as errors from "./errors";

// The routes match these by class and send the message to the client, so
// each class keeps its name and its message is user-visible text.
const defaults: Array<[new () => Error, string]> = [
  [errors.InteractionConflictError, "interaction request is stale or already resolved"],
  [errors.UsageUnsupportedError, "this agent does not report plan usage"],
  [errors.SideGenerationUnsupportedError, "Side answers are not supported by this agent"],
  [errors.BackgroundTasksUnsupportedError, "this agent does not run background tasks"],
  [errors.ScheduledWakeupsUnsupportedError, "this agent does not schedule wakeups"],
  [errors.InvalidModelSelectionError, "selected model is not available"],
  [errors.InvalidModeSelectionError, "selected mode is not available"],
  [errors.InvalidVariantSelectionError, "selected variant is not available"],
  [errors.InvalidConversationTitleError, "conversation title must be non-empty and at most 200 bytes"],
  [errors.ConversationRenameUnsupportedError, "conversation rename is not supported"],
  [errors.ReversibleHistoryUnsupportedError, "reversible conversation history is not supported"],
  [errors.QueuedMessageNotHeldError, "message is no longer held"],
  [errors.QueuedMessageBeingEditedError, "the message is being edited"],
  [errors.QueuedMessageEditEndedError, "the message is no longer being edited here"],
  [errors.ChatQueueFullError, "the message queue is full"],
  [errors.SteerAlreadyDeliveredError, "the message was already delivered"],
  [errors.SteerWithdrawalUnconfirmedError, "the agent has not confirmed the withdrawal; delivery is unconfirmed, so the message was not returned or queued again"],
  [errors.SteeringUnsupportedError, "this agent does not support steering"],
  [errors.SendNowUnsupportedError, "this agent does not support sending a held message now"],
  [errors.SendNowUnavailableError, "a turn is running; the message is delivered when it ends"],
  [errors.CommandSteeringError, "a command cannot be steered; it stays queued"],
  [errors.UnknownAttachmentError, "prompt references an attachment the workspace has not stored"],
  [errors.CommandAttachmentsError, "attachments cannot be sent with a slash command"],
];

// These take the message from the caller, sometimes with a default.
const caller: Array<[new (message: string) => Error, string]> = [
  [errors.InteractionConflictError, "question was already answered"],
  [errors.InvalidPermissionChoiceError, "choice is not offered"],
  [errors.SideGenerationUnsupportedError, "side answers are unavailable now"],
  [errors.InvalidVariantSelectionError, "variant needs a model"],
  [errors.InvalidConversationTitleError, "title is too large"],
  [errors.SteerRefusedError, "the agent is not accepting steers"],
];

describe("chat adapter errors", () => {
  test("every exported error is covered", () => {
    const covered = new Set([...defaults, ...caller].map(([type]) => type.name));
    expect(Object.keys(errors).sort()).toEqual([...covered].sort());
    expect(covered.size).toBe(25);
  });

  for (const [type, message] of defaults) test(`${type.name} names itself and keeps its message`, () => {
    const error = new type();
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(type);
    expect(error.name).toBe(type.name);
    expect(error.message).toBe(message);
  });

  for (const [type, message] of caller) test(`${type.name} carries the caller's message`, () => {
    const error = new type(message);
    expect(error).toBeInstanceOf(type);
    expect(error.name).toBe(type.name);
    expect(error.message).toBe(message);
  });
});
