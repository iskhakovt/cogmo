/** The schema of every event the dispatcher accepts: the project's events, and the flow layer's own. */

import type { StandardSchemaV1 } from "inngest";
import { err, ok, type Result } from "neverthrow";
import { z } from "zod";
import * as definedEvents from "../../inngest/events.js";
import { FAILURE_REASONS } from "./types.js";

/** The event a report embeds, its data parsed by that event's own schema. */
const FlowEventEnvelopeSchema = z
  .object({ name: z.string(), id: z.string(), data: z.unknown() })
  .transform(async (event, ctx) => {
    const data = await parseEventData(event.name, event.data);
    if (data.isOk()) return { ...event, data: data.value };
    ctx.addIssue({ code: "custom", message: data.error });
    return z.NEVER;
  });

const flowSchemas: Record<string, StandardSchemaV1> = {
  "flow/function.failed": z.object({
    functionId: z.string(),
    jobId: z.string(),
    childRunId: z.string().optional(),
    event: FlowEventEnvelopeSchema,
    reason: z.enum(FAILURE_REASONS),
    failure: z.object({ type: z.string(), details: z.array(z.unknown()) }).nullable(),
  }),
  "flow/cron.tick": z.object({ functionId: z.string(), scheduledTime: z.iso.datetime() }),
};

function isEventType(value: unknown): value is { name: string; schema: StandardSchemaV1 } {
  return (
    typeof value === "object" &&
    value !== null &&
    "name" in value &&
    typeof value.name === "string" &&
    "schema" in value &&
    typeof value.schema === "object" &&
    value.schema !== null &&
    "~standard" in value.schema
  );
}

const schemas = new Map<string, StandardSchemaV1>([
  ...Object.values<unknown>(definedEvents)
    .filter(isEventType)
    .map((type): [string, StandardSchemaV1] => [type.name, type.schema]),
  ...Object.entries(flowSchemas),
]);

/**
 * `data` as its event's schema returns it, without the fields the schema
 * doesn't declare, or the issues it has. An unknown name is an issue.
 */
export async function parseEventData(
  name: string,
  data: unknown,
): Promise<Result<unknown, string>> {
  const schema = schemas.get(name);
  if (schema === undefined) return err(`no event named ${name}`);
  const result = await schema["~standard"].validate(data);
  if (result.issues === undefined) return ok(result.value);
  return err(result.issues.map((issue) => issue.message).join("; "));
}
