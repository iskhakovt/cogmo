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
        throw new NonRetriableError(
          `a batch a Temporal function concerns needs an id on every event: ${unkeyed.join(", ")}`,
        );
      }
      const checked = await deps.dispatcher.check(routed);
      if (checked.isErr()) {
        throw new NonRetriableError(`dispatch refused: ${JSON.stringify(checked.error)}`);
      }
      const keyed = routed.flatMap((event): FlowEvent[] =>
        event.id === undefined ? [] : [{ ...event, id: event.id }],
      );
      const sent = await deps.inngest.send(events);
      const dispatched = await deps.dispatcher.emit(keyed);
      if (dispatched.isErr()) {
        throw new NonRetriableError(`dispatch refused: ${JSON.stringify(dispatched.error)}`);
      }
      return sent;
    },
  };
}
