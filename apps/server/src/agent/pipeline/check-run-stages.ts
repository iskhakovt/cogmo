import { eq, notInArray, sql } from "drizzle-orm";
import { z } from "zod";
import { executeRowsSchema } from "../../db/helpers.js";
import type { Database } from "../../db/index.js";
import { pipelineGatePending } from "../../temporal/events.js";
import { gatePendingEvent } from "./gate-functions.js";
import { StageCheckpointSchema, StageOutputsSchema } from "./run-types.js";
import type { PipelineRunRow } from "./store/index.js";
import { pipelineDefinitions, pipelineRuns } from "./store/schema.js";
import { PipelineDefinitionSchema } from "./types.js";

const GuardRowsSchema = executeRowsSchema(z.object({ applies: z.boolean() }));

/** An unfinished run as stored, its JSON columns unparsed. */
interface UnfinishedRun
  extends Pick<PipelineRunRow, "id" | "conversationId" | "status" | "currentStage" | "iteration"> {
  compiled: unknown;
  stageOutputs: unknown;
}

/**
 * Whether the migration can place `run` and the store can read it after. A
 * parked run also needs what the cutover's re-arm writes for it: a checkpoint
 * and a `pipeline/gate.pending` its schema takes. Its `gate_resolution` needs
 * nothing, since the migration clears it.
 */
function carriesOver(run: UnfinishedRun): boolean {
  const definition = PipelineDefinitionSchema.safeParse(run.compiled);
  if (!definition.success || !StageOutputsSchema.safeParse(run.stageOutputs).success) return false;
  const { stages } = definition.data;
  // The first stage with the id, as the migration's backfill takes it.
  const stageIndex = stages.findIndex((stage) => stage.id === run.currentStage);
  const stage = stages[stageIndex];
  if (stage === undefined) return false;
  if (run.status !== "waiting_gate") return true;
  if (stage.kind !== "gate" || stage.gate === undefined) return false;
  const { id: runId, conversationId, iteration } = run;
  const { gate } = stage;
  const pending = gatePendingEvent({
    runId,
    conversationId,
    stageIndex,
    iteration,
    waiter: 1,
    gate,
  });
  return (
    StageCheckpointSchema.safeParse({ kind: "gate", stageIndex, iteration, waiter: 0 }).success &&
    pipelineGatePending.schema.safeParse(pending.data).success
  );
}

/**
 * Refuse a database holding an unfinished pipeline run this release can't
 * carry over (design/stage-workflow.md → Cutover): its pinned definition or
 * its outputs don't parse, the definition lacks its `current_stage`, or it is
 * parked at `waiting_gate` on a stage the re-arm can't start a waiter for.
 *
 * Runs under the bootstrap lock ahead of migrations and writes nothing, so the
 * previous release can start again on the same data. It passes when
 * `pipeline_runs` doesn't exist, and once it has `stage_index`, which the
 * migration backfills from the definition and every later write sets with the
 * stage. The query reads only columns the previous release has.
 *
 * The error names ids and statuses alone: the rest is user content.
 */
export async function checkPipelineRunStages(db: Database): Promise<void> {
  const [guard] = GuardRowsSchema.parse(
    await db.execute(
      sql`SELECT to_regclass('pipeline_runs') IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM pg_attribute
        WHERE attrelid = to_regclass('pipeline_runs') AND attname = 'stage_index' AND NOT attisdropped
      ) AS applies`,
    ),
  );
  if (guard?.applies !== true) return;
  const unfinished = await db
    .select({
      id: pipelineRuns.id,
      conversationId: pipelineRuns.conversationId,
      status: pipelineRuns.status,
      currentStage: pipelineRuns.currentStage,
      iteration: pipelineRuns.iteration,
      stageOutputs: sql<unknown>`${pipelineRuns.stageOutputs}`,
      compiled: sql<unknown>`${pipelineDefinitions.compiled}`,
    })
    .from(pipelineRuns)
    .innerJoin(pipelineDefinitions, eq(pipelineRuns.definitionId, pipelineDefinitions.id))
    .where(notInArray(pipelineRuns.status, ["completed", "failed", "cancelled"]))
    .orderBy(pipelineRuns.id);
  const refused = unfinished.filter((run) => !carriesOver(run));
  if (refused.length === 0) return;
  throw new Error(
    `${refused.length} unfinished pipeline run(s) can't be carried over to this release: ` +
      `${refused.map(({ id, status }) => `${id} (${status})`).join(", ")}. Start the previous ` +
      "release and end each, then start this one " +
      "(deploy.md → Upgrading to the Temporal major).",
  );
}
