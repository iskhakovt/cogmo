/**
 * A turn's tool table: frozen once by its preparation, bound to live handlers
 * by every activity. Shared by the chat turn and the pipeline stage's.
 *
 * The catalogs a turn's tools come from — image models, skills, sub-agents,
 * MCP servers, the profile's `toolSet` — are live reads, so a later activity of
 * the same turn can load a different list. The frozen table decides what the
 * model is offered and how each call runs, so every request of the turn carries
 * the same `tools`. The live build only supplies handlers.
 */

import * as R from "remeda";
import { z } from "zod";
import type { JsonSchema } from "../llm/types.js";
import { isReservedFromSkills, TOOL_SOURCES, type ToolSource } from "./tool-matchers.js";
import {
  reject,
  TOOL_RETRY_CLASSES,
  type ToolHandler,
  ToolRegistry,
  type ToolSpec,
} from "./tools.js";

function isObjectJsonSchema(value: unknown): value is JsonSchema {
  return R.isPlainObject(value) && value.type === "object";
}

/**
 * The data half of a `ToolSpec`: the definition sent to the provider and
 * the policy the loop dispatches on (the retry class, grouping, the Class D
 * flags).
 */
const FrozenToolSpecSchema = z.object({
  name: z.string(),
  description: z.string(),
  // Checked, not rebuilt: its key order is what the provider sees.
  inputSchema: z.custom<JsonSchema>(isObjectJsonSchema),
  parallelSafe: z.boolean().exactOptional(),
  sideEffectful: z.boolean().exactOptional(),
  invocationBudget: z.number().int().positive().exactOptional(),
  // Absent in a table frozen before the class existed, which reads as `once`.
  retry: z.enum(TOOL_RETRY_CLASSES).exactOptional(),
  // Whose tool it is. Absent in a table frozen before it was kept.
  source: z.enum(TOOL_SOURCES).exactOptional(),
});

const FROZEN_KEYS = FrozenToolSpecSchema.omit({ source: true }).keyof().options;

/**
 * The tool table as `turn_inputs` stores it: JSON text. JSONB reorders object
 * keys, so an object would come back with every schema reordered, and later
 * requests of the turn would send different `tools` bytes from the first. A
 * string comes back as it went in.
 */
export function freezeToolTable(registry: ToolRegistry): string {
  return JSON.stringify(
    registry
      .snapshot()
      .map((spec) => ({ ...R.pick(spec, FROZEN_KEYS), source: spec.source ?? "cogmo" })),
  );
}

/**
 * The registry the turn runs on: the frozen specs, in frozen order, each with
 * its handler from `live`. Every activity, the preparation included, parses
 * the same `table`, so each builds identical definitions.
 *
 * A spec frozen without a retry class binds as `once`, the class that never
 * runs a handler twice.
 *
 * A live tool of another source isn't the frozen one's handler, since another
 * tool has come to the name, such as a skill's where a built-in was. Nor is one
 * of a stricter retry class: the turn retries by the frozen class.
 *
 * `requires` comes from `live`, as the handler does, so the running build's
 * policy is the one that applies.
 *
 * A frozen tool without its handler in `live` keeps its definition and policy and gets a
 * handler that rejects every call, so the model reads an `is_error` result; it
 * binds as `any_turn`, which lets every call reach that handler. A live tool
 * the turn didn't freeze is not offered.
 */
export function bindFrozenTools(table: string, live: ToolRegistry): ToolRegistry {
  const registry = new ToolRegistry();
  for (const { source, ...spec } of z.array(FrozenToolSpecSchema).parse(JSON.parse(table))) {
    const named = live.get(spec.name);
    const found = named !== undefined && answers(named, spec.name, source) ? named : undefined;
    const retry = spec.retry ?? "once";
    const liveSpec = retry !== "once" && found?.retry === "once" ? undefined : found;
    registry.register({
      ...spec,
      retry,
      requires: liveSpec?.requires ?? "any_turn",
      handler: liveSpec?.handler ?? unavailable(spec.name),
      ...(source !== undefined && source !== "cogmo" && { source }),
      ...(liveSpec?.normalizeInput !== undefined && { normalizeInput: liveSpec.normalizeInput }),
    });
  }
  return registry;
}

/** Whether a live tool is of the frozen one's source, as far as an older table tells. */
function answers(live: ToolSpec, name: string, frozen: ToolSource | undefined): boolean {
  const source = live.source ?? "cogmo";
  return frozen === undefined
    ? !(source === "skill" && isReservedFromSkills(name))
    : source === frozen;
}

function unavailable(name: string): ToolHandler {
  return async () => reject(`the ${name} tool could not be loaded, so it did not run`);
}
