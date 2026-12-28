import { expect, test } from "bun:test";

import type { LiveSubscriptionKey } from "../shared/live-protocol";
import type { LiveTopicConsumer } from "./live-channel";
import { createPersonalTopic } from "./personal-live";

test("every personal consumer hears every event over one channel subscription, which closes with the last", () => {
  const subscribed: { key: LiveSubscriptionKey; consumer: LiveTopicConsumer; closed: boolean }[] = [];
  const channel = {
    subscribe(key: LiveSubscriptionKey, consumer: LiveTopicConsumer) {
      const entry = { key, consumer, closed: false };
      subscribed.push(entry);
      return { resubscribe() {}, close() { entry.closed = true; } };
    },
  };
  const topic = createPersonalTopic(channel);
  const heard: string[] = [];
  const a = topic.subscribe({ topic: "personal" }, { data: () => heard.push("a"), ready: () => heard.push("a-ready") });
  const b = topic.subscribe({ topic: "personal" }, { data: () => heard.push("b") });
  expect(subscribed).toHaveLength(1);
  subscribed[0]!.consumer.data?.({ category: "worker-dismissals" }, "", 1);
  subscribed[0]!.consumer.ready?.(1);
  expect(heard).toEqual(["a", "b", "a-ready"]);
  a.close();
  subscribed[0]!.consumer.data?.({}, "", 1);
  expect(heard).toEqual(["a", "b", "a-ready", "b"]);
  expect(subscribed[0]!.closed).toBe(false);
  b.close();
  expect(subscribed[0]!.closed).toBe(true);
});
