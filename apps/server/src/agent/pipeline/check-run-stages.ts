import { eq, notInArray, sql } from "drizzle-orm";
import { z } from "zod";
import { executeRowsSchema } from "../../db/helpers.js";
import type { Database } from "../../db/index.js";
import { pipelineDefinitions, pipelineRuns } from "./store/schema.js";

const GuardRowsSchema = executeRowsSchema(z.object({ applies: z.boolean() }));

/** What the check reads of a pinned definition's stages. */
const StagesSchema = z.array(z.object({ id: z.string(), gate: z.unknown().optional() }));

/**
 * Refuse a database holding an unfinished pipeline run that can't be placed
 * in its pinned definition: one whose `current_stage` the definition doesn't
 * have, or one parked at `waiting_gate` on a stage that is no gate with its
 * configuration (design/stage-workflow.md → Cutover). Runs under the bootstrap
 * lock ahead of migrations and writes nothing, so the previous release can
 * start again on the same data. It passes when `pipeline_runs` doesn't exist,
 * and once it has `stage_index`, which the migration backfills from the
 * definition and every later write sets with the stage.
 *
 * The query reads only columns the previous release has. The error names ids
 * and statuses: a stage's slug is user content.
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
    const stage = StagesSchema.parse(run.stages).find((s) => s.id === run.currentStage);
    return stage === undefined || (run.status === "waiting_gate" && stage.gate === undefined);
  });
  if (misplaced.length === 0) return;
  throw new Error(
    `${misplaced.length} unfinished pipeline run(s) sit on a stage their definition can't ` +
      `place: ${misplaced.map(({ id, status }) => `${id} (${status})`).join(", ")}. Start the ` +
      "previous release and end each, then start this one " +
      "(deploy.md → Upgrading to the Temporal major).",
  );
}
