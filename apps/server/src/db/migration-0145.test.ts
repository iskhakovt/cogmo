/**
 * The `0145_pipeline_tools_notice` migration owes a notice for the stored
 * pipelines whose stages have fewer tools. Runs the committed file over rows
 * in the shape before it.
 */

import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pipelineDefinitions } from "../agent/pipeline/store/schema.js";
import { applyFirstMigrations, migrationIndex } from "../test/pending-migration.js";
import type { Database } from "./index.js";
import * as schema from "./schemas.js";

const BEFORE = migrationIndex("0145_pipeline_tools_notice");

let client: PGlite;
let db: Database;

beforeEach(async () => {
  client = new PGlite();
  await applyFirstMigrations(client, BEFORE);
  db = drizzle({ client, schema });
}, 60_000);

afterEach(async () => {
  await client.close();
});

const agentic = (tools?: string[]) => ({
  id: "work",
  kind: "agentic",
  instructions: "Work.",
  ...(tools && { tools }),
});
const gate = { id: "ok", kind: "gate", instructions: "OK?" };

async function store(name: string, stages: object[], active: boolean): Promise<void> {
  const compiled = { name, trigger: { kind: "command", phrase: "go now" }, stages };
  await db.execute(sql`
    INSERT INTO pipeline_definitions (user_id, name, version, source_text, compiled, active)
    SELECT id, ${name}, 1, 's', ${JSON.stringify(compiled)}::jsonb, ${active} FROM users
  `);
}

describe("migration 0145", { timeout: 30_000 }, () => {
  it("owes a notice for an active version with a stage that lists no tools, or lists a pattern", async () => {
    await db.execute(sql`INSERT INTO users DEFAULT VALUES`);
    await store("no-list", [agentic(), gate], true);
    await store("pattern", [agentic(["web_search", "mcp__github__*"])], true);
    await store("names", [agentic(["web_search", "mcp__my-server__do.it"]), gate], true);
    await store("inactive", [agentic()], false);

    await applyFirstMigrations(client, BEFORE + 1);

    const rows = await db
      .select({ name: pipelineDefinitions.name, notice: pipelineDefinitions.toolsNotice })
      .from(pipelineDefinitions)
      .orderBy(pipelineDefinitions.name);
    expect(rows).toEqual([
      { name: "inactive", notice: null },
      { name: "names", notice: null },
      { name: "no-list", notice: "owed" },
      { name: "pattern", notice: "owed" },
    ]);
  });

  it("owes one for a replaced version only while a run holds it", async () => {
    await db.execute(sql`INSERT INTO users DEFAULT VALUES`);
    for (const [name, status] of [
      ["running", "running"],
      ["done", "completed"],
    ] as const) {
      await store(name, [agentic()], false);
      await db.execute(sql`
        WITH p AS (
          INSERT INTO profiles (name, base_prompt, model, tool_set)
          VALUES (${name}, '', 'm', '{}') RETURNING id
        ),
        c AS (
          INSERT INTO conversations (user_id, profile_id, is_private)
          SELECT u.id, p.id, true FROM users u, p RETURNING id
        )
        INSERT INTO pipeline_runs (definition_id, conversation_id, status, current_stage,
          stage_index, iteration, stage_phase, stage_outputs)
        SELECT d.id, c.id, ${status}::pipeline_run_status, 'work', 0, 0, 'none', '{}'
        FROM pipeline_definitions d, c WHERE d.name = ${name}
      `);
    }

    await applyFirstMigrations(client, BEFORE + 1);

    const rows = await db
      .select({ name: pipelineDefinitions.name, notice: pipelineDefinitions.toolsNotice })
      .from(pipelineDefinitions)
      .orderBy(pipelineDefinitions.name);
    expect(rows).toEqual([
      { name: "done", notice: null },
      { name: "running", notice: "owed" },
    ]);
  });
});
