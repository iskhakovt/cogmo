/**
 * The one publisher while both engines run (design/orchestration-temporal.md
 * → Migration plan): every event goes to Inngest as it does today, and an
 * event a Temporal function concerns also goes to the dispatcher. Such an
 * event must carry an id, from which every workflow id it reaches derives.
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
      const unkeyed = routed.filter((event) => event.id === undefined).map((event) => event.name);
      if (unkeyed.length > 0) {
        throw new NonRetriableError(
          `events a Temporal function concerns need an id: ${unkeyed.join(", ")}`,
        );
      }
      const keyed = routed.flatMap((event): FlowEvent[] =>
        event.id === undefined ? [] : [{ ...event, id: event.id }],
      );
      const sent = await deps.inngest.send(events);
      if (keyed.length === 0) return sent;
      const dispatched = await deps.dispatcher.emit(keyed);
      if (dispatched.isErr()) {
        throw new NonRetriableError(`dispatch refused: ${JSON.stringify(dispatched.error)}`);
      }
      return sent;
    },
  };
}
