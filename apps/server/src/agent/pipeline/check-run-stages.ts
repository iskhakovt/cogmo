import { eq, notInArray, sql } from "drizzle-orm";
import { z } from "zod";
import { executeRowsSchema } from "../../db/helpers.js";
import type { Database } from "../../db/index.js";
import { pipelineDefinitions, pipelineRuns } from "./store/schema.js";
import { GateSchema } from "./types.js";

const GuardRowsSchema = executeRowsSchema(z.object({ applies: z.boolean() }));

/** What the check reads of a pinned definition's stages. */
const StagesSchema = z.array(
  z.object({ id: z.string(), kind: z.unknown(), gate: z.unknown().optional() }),
);

/** A stage a run can be parked on. */
const GateStageSchema = z.object({ kind: z.literal("gate"), gate: GateSchema });

/**
 * Refuse a database holding an unfinished pipeline run that can't be placed
 * in its pinned definition: one whose `current_stage` the definition doesn't
 * have, or one parked at `waiting_gate` on a stage that is no gate, or whose
 * gate configuration doesn't parse (design/stage-workflow.md → Cutover). Runs under the bootstrap
 * lock ahead of migrations and writes nothing, so the previous release can
 * start again on the same data. It passes when `pipeline_runs` doesn't exist,
 * and once it has `stage_index`, which the migration backfills from the
 * definition and every later write sets with the stage.
 *
 * The query reads only columns the previous release has. The error names ids
 * and statuses, a definition that doesn't parse included: its stages are user
 * content.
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
      status: pipelineRuns.status,
      currentStage: pipelineRuns.currentStage,
      stages: sql<unknown>`${pipelineDefinitions.compiled}->'stages'`,
    })
    .from(pipelineRuns)
    .innerJoin(pipelineDefinitions, eq(pipelineRuns.definitionId, pipelineDefinitions.id))
    .where(notInArray(pipelineRuns.status, ["completed", "failed", "cancelled"]))
    .orderBy(pipelineRuns.id);
  const misplaced = unfinished.filter((run) => {
    const stages = StagesSchema.safeParse(run.stages);
    const stage = stages.data?.find((s) => s.id === run.currentStage);
    if (stage === undefined) return true;
    return run.status === "waiting_gate" && !GateStageSchema.safeParse(stage).success;
  });
  if (misplaced.length === 0) return;
  throw new Error(
    `${misplaced.length} unfinished pipeline run(s) sit on a stage their definition can't ` +
      `place: ${misplaced.map(({ id, status }) => `${id} (${status})`).join(", ")}. Start the ` +
      "previous release and end each, then start this one " +
      "(deploy.md → Upgrading to the Temporal major).",
  );
}
