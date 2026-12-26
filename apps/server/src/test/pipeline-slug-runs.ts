/**
 * Raw `pipeline_runs` rows as the release before `stage_index` wrote them, for
 * tests of the boot guard and the migration that adds it.
 */

import { sql } from "drizzle-orm";

import { z } from "zod";
import type { PipelineRunStatus } from "../agent/pipeline/store/index.js";
import { validPipelineDefinition } from "../agent/pipeline/test-fixtures.js";
import type { PipelineDefinition } from "../agent/pipeline/types.js";
import { executeRowsSchema } from "../db/helpers.js";
import type { Database } from "../db/index.js";
import { expectDefined } from "./assertions.js";

const IdRowsSchema = executeRowsSchema(z.object({ id: z.string() }));

export interface SlugDefinition {
  definitionId: string;
  conversationId: string;
}

/** Raw rows, since the stores write columns added after that release. */
async function seedOldConversation(
  db: Database,
): Promise<{ userId: string; conversationId: string }> {
  const [user] = IdRowsSchema.parse(
    await db.execute(sql`INSERT INTO users DEFAULT VALUES RETURNING id`),
  );
  const userId = expectDefined(user, "user").id;
  const [profile] = IdRowsSchema.parse(
    await db.execute(sql`
      INSERT INTO profiles (name, base_prompt, model, tool_set)
      VALUES ('test', 'You are a test assistant.', 'claude-test', '[]'::jsonb)
      RETURNING id
    `),
  );
  const [conversation] = IdRowsSchema.parse(
    await db.execute(sql`
      INSERT INTO conversations (user_id, profile_id, is_private)
      VALUES (${userId}, ${expectDefined(profile, "profile").id}, true)
      RETURNING id
    `),
  );
  return { userId, conversationId: expectDefined(conversation, "conversation").id };
}

/** A conversation and a definition for {@link insertSlugRun}. */
export async function seedSlugDefinition(
  db: Database,
  compiled: PipelineDefinition = validPipelineDefinition(),
): Promise<SlugDefinition> {
  const { userId, conversationId } = await seedOldConversation(db);
  const rows = IdRowsSchema.parse(
    await db.execute(sql`
      INSERT INTO pipeline_definitions (user_id, name, version, source_text, compiled, active)
      VALUES (${userId}, ${compiled.name}, 1, 'source', ${JSON.stringify(compiled)}::jsonb, true)
      RETURNING id
    `),
  );
  return { definitionId: expectDefined(rows[0], "definition").id, conversationId };
}

/** One run at `currentStage`, with the failure reason its status requires. */
export async function insertSlugRun(
  db: Database,
  definition: SlugDefinition,
  run: { status: PipelineRunStatus; currentStage: string },
): Promise<string> {
  const reason =
    run.status === "failed"
      ? "unknown_stage"
      : run.status === "cancelled"
        ? "cancelled_by_user"
        : null;
  const rows = IdRowsSchema.parse(
    await db.execute(sql`
      INSERT INTO pipeline_runs
        (definition_id, conversation_id, status, current_stage, iteration, stage_outputs, failure_reason)
      VALUES (
        ${definition.definitionId}, ${definition.conversationId}, ${run.status}::pipeline_run_status,
        ${run.currentStage}, 0, '{}'::jsonb, ${reason}::pipeline_run_failure_reason
      )
      RETURNING id
    `),
  );
  return expectDefined(rows[0], "run").id;
}
