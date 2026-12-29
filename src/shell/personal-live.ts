// The page's one `personal` live subscription, shared. The channel holds one
// consumer per subscription key, and the Hub's `personal` invalidation
// carries no payload worth routing, so every consumer (worker dismissals,
// review comments) hears every event and re-reads its own state.

import type { LiveChannel, LiveSubscriptionHandle, LiveTopicConsumer } from "./live-channel";

type Subscribe = Pick<LiveChannel, "subscribe">;

export function createPersonalTopic(channel: Subscribe): Subscribe {
  const consumers = new Set<LiveTopicConsumer>();
  let handle: LiveSubscriptionHandle | null = null;
  const each = (call: (consumer: LiveTopicConsumer) => void) => { for (const consumer of [...consumers]) call(consumer); };
  const fanOut: LiveTopicConsumer = {
    data: (data, cursor, generation) => each(consumer => consumer.data?.(data, cursor, generation)),
    ready: generation => each(consumer => consumer.ready?.(generation)),
    resync: (data, generation) => each(consumer => consumer.resync?.(data, generation)),
    unavailable: generation => each(consumer => consumer.unavailable?.(generation)),
    dropped: drops => each(consumer => consumer.dropped?.(drops)),
  };
  return {
    subscribe(key, consumer, options) {
      if (key.topic !== "personal") return channel.subscribe(key, consumer, options);
      consumers.add(consumer);
      handle ??= channel.subscribe({ topic: "personal" }, fanOut);
      let closed = false;
      return {
        resubscribe(cursor) { if (!closed) handle?.resubscribe(cursor); },
        close() {
          if (closed) return;
          closed = true;
          consumers.delete(consumer);
          if (consumers.size === 0) { handle?.close(); handle = null; }
        },
      };
    },
  };
}

let shared: { channel: Subscribe; topic: Subscribe } | null = null;

// The shared topic over `channel` (the page's live channel).
export function personalTopic(channel: Subscribe): Subscribe {
  if (shared?.channel !== channel) shared = { channel, topic: createPersonalTopic(channel) };
  return shared.topic;
}
