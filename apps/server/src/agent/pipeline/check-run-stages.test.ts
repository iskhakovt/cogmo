/**
 * Runs the guard against a database at the last migration the previous
 * release's shape of `pipeline_runs` has, seeded with raw rows.
 */

import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../../db/index.js";
import { migratePerFile } from "../../db/migrate-per-file.js";
import * as schema from "../../db/schemas.js";
import { applyFirstMigrations, migrationIndex } from "../../test/pending-migration.js";
import { insertSlugRun, seedSlugDefinition } from "../../test/pipeline-slug-runs.js";
import { checkPipelineRunStages } from "./check-run-stages.js";
import type { PipelineRunStatus } from "./store/index.js";
import { validPipelineDefinition } from "./test-fixtures.js";
import type { PipelineDefinition, Stage } from "./types.js";

let migrated: Awaited<ReturnType<PGlite["dumpDataDir"]>>;
let client: PGlite;
let db: Database;

beforeAll(async () => {
  const base = new PGlite();
  await applyFirstMigrations(base, migrationIndex("0120_pipeline_stage_cursor"));
  migrated = await base.dumpDataDir("none");
  await base.close();
}, 60_000);
beforeEach(async () => {
  client = new PGlite({ loadDataDir: migrated });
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
    instructions: "Approve?",
    gate: { timeout: "3d", onTimeout: { kind: "abort" } },
  };

  it.each<[string, unknown[]]>([
    ["is of another kind", [{ ...PLAN, kind: "agentic" }]],
    ["has a timeout that is no duration", [{ ...PLAN, gate: { ...PLAN.gate, timeout: "SECRET" } }]],
    ["has a configuration the schema refuses", [{ ...PLAN, gate: { ...PLAN.gate, SECRET: 1 } }]],
    ["has a timeout of no length", [{ ...PLAN, gate: { ...PLAN.gate, timeout: "0m" } }]],
    ["sits beside one with no id", [PLAN, { SECRET: "no id" }]],
    ["sits beside one of an unknown kind", [PLAN, { id: "next", kind: "SECRET" }]],
    ["is the first of two with its id, and no gate", [{ ...PLAN, kind: "agentic" }, PLAN]],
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

  it("refuses a running run whose definition doesn't parse", async () => {
    const definition = await seedSlugDefinition(db, {
      ...validPipelineDefinition(),
      stages: [PLAN, { id: "next", kind: "SECRET" }],
    } as unknown as PipelineDefinition);
    const id = await insertSlugRun(db, definition, {
      status: "running",
      currentStage: "plan-gate",
    });

    await expect(checkPipelineRunStages(db)).rejects.toThrow(`${id} (running)`);
  });

  it.each<[PipelineRunStatus, string]>([
    ["running", "gather-context"],
    ["waiting_gate", "plan-gate"],
  ])("refuses a %s run whose recorded outputs don't parse", async (status, stage) => {
    const id = await runAt(status, stage);
    await db.execute(sql`UPDATE pipeline_runs SET stage_outputs = '{"a": {"kind": "SECRET"}}'`);

    const refusal = await checkPipelineRunStages(db).then(
      () => "",
      (error: Error) => error.message,
    );

    expect(refusal).toContain(`${id} (${status})`);
    expect(refusal).not.toContain("SECRET");
  });

  it("refuses a parked run at an iteration no checkpoint can hold", async () => {
    const id = await runAt("waiting_gate", "plan-gate");
    await db.execute(sql`UPDATE pipeline_runs SET iteration = -1`);

    await expect(checkPipelineRunStages(db)).rejects.toThrow(`${id} (waiting_gate)`);
  });

  it("passes a run whose gate claim doesn't parse, which the migration drops", async () => {
    await runAt("running", "gather-context");
    await db.execute(sql`UPDATE pipeline_runs SET gate_resolution = '{"gateKey": 1}'`);

    await expect(checkPipelineRunStages(db)).resolves.toBeUndefined();
  });

  it("passes a running run on a gate stage with no configuration, which its stage fails", async () => {
    const definition = await seedSlugDefinition(db, {
      ...validPipelineDefinition(),
      stages: [{ id: "plan-gate", kind: "gate" }],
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
