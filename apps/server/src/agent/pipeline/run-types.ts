/**
 * Run-state schemas — the typed artifacts a pipeline run accumulates as it
 * advances through its stages. Distinct lifecycle from the definition
 * schemas in `types.ts`: those compile once and freeze per version; these
 * are produced and mutated per run.
 *
 * A stage's `output` declaration (definition-side {@link StageOutput})
 * names the *kind* a stage will produce; a {@link StageArtifact} is the
 * produced *value*. The engine produces `text` and `json`; `start_pipeline`
 * refuses definitions whose stages declare `plan` or `pr_metadata`.
 */

import { z } from "zod";
import { turnDegradeReason } from "../store/schema.js";

/**
 * A value an agentic stage produced, keyed by the same `kind` discriminant
 * as the definition's `StageOutput`. Stored on the run so later stages can
 * read prior handoffs deterministically (the full transcript stays in the
 * run conversation for the prose context — see design/pipelines.md → Context
 * handoff).
 */
export const StageArtifactSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), text: z.string() }).strict(),
  z.object({ kind: z.literal("json"), value: z.record(z.string(), z.unknown()) }).strict(),
]);

export type StageArtifact = z.infer<typeof StageArtifactSchema>;

/**
 * `stageId → latest artifact`. A loop keeps only the latest iteration's
 * artifact per stage (latest-wins, intentional — earlier iterations'
 * reasoning survives in the run conversation). Empty `{}` at run start.
 */
export const StageOutputsSchema = z.record(z.string(), StageArtifactSchema);

export type StageOutputs = z.infer<typeof StageOutputsSchema>;

/**
 * The resolution that claimed the run's latest gate. `resolverRunId` is the
 * resolving workflow's id, stable across its activity's retries, so a re-run
 * activity recognises its own claim. Written with the `waiting_gate → running`
 * flip.
 */
export const GateResolutionSchema = z
  .object({ gateKey: z.string().min(1), resolverRunId: z.string().min(1) })
  .strict();

export type GateResolution = z.infer<typeof GateResolutionSchema>;

/**
 * How a stage's completed turn ended: a reply, a reply cut at the output cap,
 * or a degraded turn's apology. Only a `replied` stage goes on.
 */
const StageTurnEndingSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("replied") }).strict(),
  z.object({ kind: z.literal("truncated") }).strict(),
  z.object({ kind: z.literal("degraded"), reason: z.enum(turnDegradeReason.enumValues) }).strict(),
]);

export type StageTurnEnding = z.infer<typeof StageTurnEndingSchema>;

const stageCursorShape = {
  stageIndex: z.number().int().nonnegative(),
  iteration: z.number().int().nonnegative(),
};

const stageTurnShape = { owner: z.string().min(1), turnId: z.uuid() };

/**
 * What the run's `stage_phase` carries, discriminated on `kind`, which equals
 * the phase (design/stage-workflow.md → Storage). Every variant repeats the
 * cursor it was written at; `chk_pipeline_runs_stage_phase` holds the pairing
 * with the row's columns.
 *
 * - `gate`: the run is parked, and `waiter` is its current gate waiter's
 *   generation. The CHECK takes nine digits at most.
 * - `turn`: the stage's turn `turnId` is held, opened by the job `owner`
 *   names (`stageOwner`).
 * - `ended`: that turn completed, and `ending` is how.
 * - `extracted`: the reply's artifact, null for a stage that declares no
 *   output, which the advance records.
 */
export const StageCheckpointSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("gate"),
      ...stageCursorShape,
      waiter: z.number().int().nonnegative().max(999_999_999),
    })
    .strict(),
  z.object({ kind: z.literal("turn"), ...stageCursorShape, ...stageTurnShape }).strict(),
  z
    .object({
      kind: z.literal("ended"),
      ...stageCursorShape,
      ...stageTurnShape,
      ending: StageTurnEndingSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("extracted"),
      ...stageCursorShape,
      ...stageTurnShape,
      artifact: StageArtifactSchema.nullable(),
    })
    .strict(),
]);

export type StageCheckpoint = z.infer<typeof StageCheckpointSchema>;
