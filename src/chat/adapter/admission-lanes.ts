// Serialize provider operations and their configuration commits per
// conversation. Removal retires the current operation's dispatch authority
// even while it awaits attachment lookup. Only a later operation, with its
// own workspace check, may send again.
import {
  type ChatTaskScheduler,
  chatTask,
} from "../task-scheduler";
import { ConversationNotFoundError } from "../workspace";

export class AdmissionLanes {
  private readonly lanes = new Map<string, { tail: Promise<void>; removed: boolean }>();

  constructor(private readonly scheduler: ChatTaskScheduler | undefined, private readonly settled: () => void) {}

  has(id: string): boolean { return this.lanes.has(id); }

  retire(id: string): void {
    const lane = this.lanes.get(id);
    if (lane) lane.removed = true;
  }

  retired(id: string): boolean { return this.lanes.get(id)?.removed === true; }

  assertCurrent(id: string): void {
    if (this.retired(id)) throw new ConversationNotFoundError();
  }

  admit<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const lane = this.lanes.get(id) ?? { tail: Promise.resolve(), removed: false };
    const previous = lane.tail;
    const next = chatTask(this.scheduler, `prompt.admission:${id}`, () => previous.then(() => {
      lane.removed = false;
      return operation();
    }));
    // A refusal reaches its caller but must not block subsequent operations.
    const tail = next.then(() => undefined, () => undefined);
    lane.tail = tail;
    this.lanes.set(id, lane);
    void tail.then(() => {
      if (lane.tail === tail) this.lanes.delete(id);
      this.settled();
    });
    return next;
  }
}
