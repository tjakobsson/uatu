import {
  expect,
  test,
} from "bun:test";
import { ConversationNotFoundError } from "../workspace";
import {
  type SteerAdmission,
  SteerAdmissions,
} from "./steer-admissions";

test("removal preserves only dispatched held identities and a late release cannot retire a replacement", () => {
  const admissions = new SteerAdmissions({
    assertAdmission: () => {},
    existingProjection: () => undefined,
    projection: () => { throw new Error("must not reopen a removed conversation"); },
  }, () => {});
  const create = (id: string): SteerAdmission => ({
    id, conversationId: "moving", requestId: id, submissionId: id, submissionOrder: 1, held: {},
  });
  const dispatched = create("sent"), locating = create("locating");
  const old = admissions.register(dispatched);
  const beforeDispatch = admissions.register(locating);
  dispatched.dispatched = true;
  admissions.forget("moving");
  expect(dispatched.held?.unconfirmedSteerId).toBe("sent");
  expect(locating.held?.unconfirmedSteerId).toBeUndefined();
  expect(beforeDispatch.requireDispatchable).toThrow(ConversationNotFoundError);
  const fresh = admissions.register(create("sent"));
  old.releaseFence();
  expect(admissions.size).toBe(1);
  fresh.releaseFence();
  expect(admissions.size).toBe(0);
});
