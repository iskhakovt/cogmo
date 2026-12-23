/**
 * The publisher every module emits through (design/orchestration-temporal.md
 * → Event fan-out): an event some registered function is triggered or
 * cancelled by goes to the dispatcher, from whose id every workflow id it
 * reaches derives. Nothing records an event no function concerns.
 */

import type { DefinedEvent, EventPublisher } from "./event-publisher.js";
import type { Dispatcher } from "./flow/dispatcher.js";
import type { FlowEvent } from "./flow/types.js";

/**
 * A batch the publisher refused on its contract: an event without an id, or
 * data the dispatcher's schema rejects. A bug in the emitter, never transient,
 * so retrying it changes nothing. Any other throw from `send` is a transport
 * failure.
 */
export class PublishRefusedError extends Error {
  readonly kind = "publish_refused";
}

/** Whether `send` threw on its contract rather than on a transport failure. */
export function isPublishRefused(error: unknown): error is PublishRefusedError {
  return (
    typeof error === "object" &&
    error !== null &&
    "kind" in error &&
    error.kind === "publish_refused"
  );
}

export function createPublisher(deps: { dispatcher: Dispatcher }): EventPublisher {
  return {
    async send(events) {
      const batch: DefinedEvent[] = Array.isArray(events) ? events : [events];
      const routed = batch.filter((event) => deps.dispatcher.concerns(event.name));
      if (routed.length === 0) return;

      const checked = await deps.dispatcher.check(routed);
      if (checked.isErr()) {
        throw new PublishRefusedError(`dispatch refused: ${JSON.stringify(checked.error)}`);
      }
      // `check` refused an event with no id; this narrows the type.
      const keyed = routed.flatMap((event): FlowEvent[] =>
        event.id === undefined ? [] : [{ ...event, id: event.id }],
      );
      const dispatched = await deps.dispatcher.emit(keyed);
      if (dispatched.isErr()) {
        throw new PublishRefusedError(`dispatch refused: ${JSON.stringify(dispatched.error)}`);
      }
    },
  };
}
