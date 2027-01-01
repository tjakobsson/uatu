import {
  expect,
  test,
} from "bun:test";
import { RequestError } from "@agentclientprotocol/sdk";
import { OperationOutcomeUnknownError } from "../provider";
import { handoffFailure } from "./handoff";

test("only explicit pre-execution failures settle a dispatched handoff as refused", () => {
  for (const error of [
    RequestError.authRequired(),
    RequestError.invalidParams(),
    RequestError.methodNotFound("session/prompt"),
    RequestError.sessionNotFound("target"),
  ]) expect(handoffFailure(error, "target")).toBe(error);
  for (const error of [
    RequestError.internalError(),
    RequestError.invalidRequest(),
    RequestError.requestCancelled(),
    RequestError.resourceNotFound("file:///example"),
    RequestError.sessionNotFound("other"),
    new RequestError(-32099, "agent error"),
  ]) expect(handoffFailure(error, "target")).toBeInstanceOf(OperationOutcomeUnknownError);
});
