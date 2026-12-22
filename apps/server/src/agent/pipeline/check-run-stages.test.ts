/**
 * Runs the guard against a database at the last migration the previous
 * release's shape of `pipeline_runs` has, seeded with raw rows.
 */

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../../db/index.js";
import { migratePerFile } from "../../db/migrate-per-file.js";
import * as schema from "../../db/schemas.js";
import { applyFirstMigrations, migrationIndex } from "../../test/pending-migration.js";
import { insertSlugRun, seedSlugDefinition } from "../../test/pipeline-slug-runs.js";
import { checkPipelineRunStages } from "./check-run-stages.js";
import type { PipelineRunStatus } from "./store/index.js";
import { validPipelineDefinition } from "./test-fixtures.js";
import type { PipelineDefinition, Stage } from "./types.js";

let base: PGlite;
let client: PGlite;
let db: Database;

beforeAll(async () => {
  base = new PGlite();
  await applyFirstMigrations(base, migrationIndex("0120_pipeline_stage_cursor"));
}, 60_000);
afterAll(async () => {
  await base.close();
});
beforeEach(async () => {
  client = new PGlite({ loadDataDir: await base.dumpDataDir() });
  db = drizzle({ client, schema });
});
afterEach(async () => {
  await client.close();
});

async function runAt(status: PipelineRunStatus, currentStage: string): Promise<string> {
  return insertSlugRun(db, await seedSlugDefinition(db), { status, currentStage });
}

describe("checkPipelineRunStages", { timeout: 30_000 }, () => {
  it.each<[PipelineRunStatus, string]>([
    ["running", "SECRET-STAGE"],
    ["queued", "SECRET-STAGE"],
    ["waiting_event", "SECRET-STAGE"],
    ["waiting_gate", "SECRET-STAGE"],
    ["waiting_gate", "gather-context"],
  ])("refuses a run %s at %s, naming its id and status alone", async (status, stage) => {
    const id = await runAt(status, stage);

    const refusal = await checkPipelineRunStages(db).then(
      () => "",
      (error: Error) => error.message,
    );

    expect(refusal).toContain(`${id} (${status})`);
    expect(refusal).not.toContain(stage);
    expect(refusal).not.toContain("issue-to-pr");
  });

  const PLAN: Stage = {
    id: "plan-gate",
    kind: "gate",
    gate: { timeout: "3d", onTimeout: { kind: "abort" } },
  };

  it.each<[string, unknown[]]>([
    ["is of another kind", [{ ...PLAN, kind: "agentic" }]],
    ["has a timeout that is no duration", [{ ...PLAN, gate: { ...PLAN.gate, timeout: "SECRET" } }]],
    ["has a configuration the schema refuses", [{ ...PLAN, gate: { ...PLAN.gate, SECRET: 1 } }]],
    ["is in a definition that doesn't parse", [PLAN, { SECRET: "no id" }]],
  ])("refuses a parked run whose stage %s, naming its id and status alone", async (_, stages) => {
    const definition = await seedSlugDefinition(db, {
      ...validPipelineDefinition(),
      stages,
    } as unknown as PipelineDefinition);
    const id = await insertSlugRun(db, definition, {
      status: "waiting_gate",
      currentStage: "plan-gate",
    });

    const refusal = await checkPipelineRunStages(db).then(
      () => "",
      (error: Error) => error.message,
    );

    expect(refusal).toContain(`${id} (waiting_gate)`);
    expect(refusal).not.toContain("SECRET");
    expect(refusal).not.toContain("plan-gate");
  });

  it("passes a running run on a gate stage whose configuration doesn't parse", async () => {
    const definition = await seedSlugDefinition(db, {
      ...validPipelineDefinition(),
      stages: [{ ...PLAN, gate: { timeout: "SECRET", onTimeout: { kind: "abort" } } }],
    });
    await insertSlugRun(db, definition, { status: "running", currentStage: "plan-gate" });

    await expect(checkPipelineRunStages(db)).resolves.toBeUndefined();
  });

  it("passes runs their definition places, and any ended run", async () => {
    const definition = await seedSlugDefinition(db);
    for (const [status, currentStage] of [
      ["running", "gather-context"],
      ["waiting_gate", "plan-gate"],
      ["failed", "gone"],
      ["cancelled", "gone"],
      ["completed", "gone"],
    ] as const) {
      await insertSlugRun(db, definition, { status, currentStage });
    }

    await expect(checkPipelineRunStages(db)).resolves.toBeUndefined();
  });

  it("passes once the runs have their stage's index", async () => {
    await migratePerFile(db, { migrationsFolder: "./migrations" });

    await expect(checkPipelineRunStages(db)).resolves.toBeUndefined();
  });

  it("passes on a database with no pipeline_runs table", async () => {
    const fresh = new PGlite();
    try {
      await expect(
        checkPipelineRunStages(drizzle({ client: fresh, schema })),
      ).resolves.toBeUndefined();
    } finally {
      await fresh.close();
    }
  });
});
