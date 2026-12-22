import type { z } from "zod";

/** One event the project defines: its name and the schema its data satisfies. */
export interface EventType<N extends string, S extends z.ZodType> {
  readonly name: N;
  readonly schema: S;
  /** The event over `data`, unvalidated: the dispatcher parses it (`flow/events.ts`). */
  create(data: z.input<S>): { name: N; data: z.input<S> };
}

export function eventType<const N extends string, S extends z.ZodType>(
  name: N,
  { schema }: { schema: S },
): EventType<N, S> {
  return { name, schema, create: (data) => ({ name, data }) };
}
