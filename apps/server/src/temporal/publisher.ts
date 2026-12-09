/**
 * The one publisher while both engines run (design/orchestration-temporal.md
 * → Migration plan): every event goes to Inngest as it does today, and an
 * event a Temporal function concerns also goes to the dispatcher, from whose
 * id every workflow id it reaches derives.
 */

import { NonRetriableError } from "inngest";
import type { DefinedEvent, EventPublisher } from "../inngest/durable.js";
import type { Dispatcher } from "./flow/dispatcher.js";
import type { FlowEvent } from "./flow/types.js";

/**
 * A batch the publisher refused on its contract: an event without an id, or
 * data the dispatcher's schema rejects. A bug in the emitter, never transient,
 * so retrying it changes nothing. Any other throw from `send` is a transport
 * failure of one engine.
 */
export class PublishRefusedError extends NonRetriableError {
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

export function createDualPublisher(deps: {
  inngest: EventPublisher;
  dispatcher: Dispatcher;
}): EventPublisher {
  return {
    async send(events) {
      const batch: DefinedEvent[] = Array.isArray(events) ? events : [events];
      const routed = batch.filter((event) => deps.dispatcher.concerns(event.name));
      if (routed.length === 0) return deps.inngest.send(events);

      // A failed dispatch is retried by resending the whole batch, so every event in it needs an
      // id for Inngest to drop the copy it already accepted.
      const unkeyed = batch
        .filter((event) => event.id === undefined || event.id === "")
        .map((event) => event.name);
      if (unkeyed.length > 0) {
        throw new PublishRefusedError(
          `a batch a Temporal function concerns needs an id on every event: ${unkeyed.join(", ")}`,
        );
      }
      const checked = await deps.dispatcher.check(routed);
      if (checked.isErr()) {
        throw new PublishRefusedError(`dispatch refused: ${JSON.stringify(checked.error)}`);
      }
      const keyed = routed.flatMap((event): FlowEvent[] =>
        event.id === undefined ? [] : [{ ...event, id: event.id }],
      );
      const sent = await deps.inngest.send(events);
      const dispatched = await deps.dispatcher.emit(keyed);
      if (dispatched.isErr()) {
        throw new PublishRefusedError(`dispatch refused: ${JSON.stringify(dispatched.error)}`);
      }
      return sent;
    },
  };
}
