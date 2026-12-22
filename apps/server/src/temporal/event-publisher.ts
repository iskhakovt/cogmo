/** What a module emits, and the port it emits through (`publisher.ts` implements it). */

import type { z } from "zod";
import type { EventType } from "./event-type.js";
import type * as events from "./events.js";

type Definitions = typeof events;

/** One event as an emitter hands it over: `create()`'s output, plus the `id` every workflow id it reaches derives from. */
type EmittedEvent<E> =
  E extends EventType<infer N, infer S> ? { name: N; data: z.input<S>; id?: string } : never;

/**
 * Any event this project defines: one variant per `eventType` in `events.ts`,
 * discriminated by `name`. The other exports map to `never`.
 */
export type DefinedEvent = {
  [K in keyof Definitions]: EmittedEvent<Definitions[K]>;
}[keyof Definitions];

/**
 * Publishes events to the functions they trigger or cancel. An emitter in an
 * activity may send again on a retry; the event's id makes the copy land on
 * the same workflows.
 */
export interface EventPublisher {
  send(events: DefinedEvent | DefinedEvent[]): Promise<void>;
}
