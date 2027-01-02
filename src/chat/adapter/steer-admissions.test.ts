import {
  expect,
  test,
} from "bun:test";
import { ConversationNotFoundError } from "../workspace";
import {
  type SteerAdmission,
  SteerAdmissions,
  steerKey,
} from "./steer-admissions";

function registry() {
  return new SteerAdmissions({
    assertAdmission: () => {},
    existingProjection: () => undefined,
    projection: () => { throw new Error("must not reopen a removed conversation"); },
  }, () => {});
}

test("removal preserves only dispatched held identities and a late release cannot retire a replacement", () => {
  const admissions = registry();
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

test("departed direct evidence is bounded, scoped and transferred once without dispatch authority", () => {
  const admissions = registry();
  for (let i = 0; i <= 64; i++) {
    const conversationId = `owner-${i}`;
    const fence = admissions.register({
      conversationId, id: "native", requestId: `request-${i}`, submissionId: `submission-${i}`, submissionOrder: i,
      direct: { text: `input-${i}`, queuedAt: i }, dispatched: true,
    });
    admissions.forget(conversationId);
    expect(fence.requireDispatchable).toThrow(ConversationNotFoundError);
  }
  expect(admissions.size).toBe(0);
  expect([...admissions.identities()]).toHaveLength(64);
  expect([...admissions.takeDirect("owner-0")]).toEqual([]);
  expect([...admissions.takeDirect("owner-1")]).toMatchObject([{ text: "input-1", submissionId: "submission-1", requestId: "request-1" }]);
  expect([...admissions.takeDirect("owner-1")]).toEqual([]);
  expect(admissions.identity(steerKey("owner-1", "native"))?.requestId).toBe("request-1");
  admissions.dispose();
  expect([...admissions.identities()]).toEqual([]);
});

test("a late unknown cannot grant discard on a replacement with the same native handle", () => {
  const admissions = registry();
  const original: SteerAdmission = {
    conversationId: "moving", id: "native", requestId: "first", submissionId: "native", submissionOrder: 1,
    direct: { text: "first", queuedAt: 1 }, dispatched: true,
  };
  const replacement: SteerAdmission = {
    ...original, requestId: "second", submissionOrder: 2, direct: { text: "second", queuedAt: 2 },
  };
  for (const fence of [original, replacement]) {
    admissions.register(fence);
    admissions.forget("moving");
  }
  admissions.settleRemoved(original, "unknown", "native");
  const [owner] = admissions.takeDirect("moving");
  expect(owner).toMatchObject({ text: "second", requestId: "second" });
  expect(owner).not.toHaveProperty("admissionUncertaintyId");
});
