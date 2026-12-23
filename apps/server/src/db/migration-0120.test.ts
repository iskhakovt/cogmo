/**
 * The `0120_pipeline_stage_cursor` migration places each run in its pinned
 * definition by index, marks a parked run's gate phase at waiter 0, and drops
 * the gate claims that name a gate by its stage's slug. Runs the committed file
 * over rows in the shape before it.
 */

import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DrizzlePipelineRunStore } from "../agent/pipeline/store/index.js";
import type { PipelineDefinition } from "../agent/pipeline/types.js";
import {
  appliedMigrations,
  applyFirstMigrations,
  migrationIndex,
} from "../test/pending-migration.js";
import { insertSlugRun, seedSlugDefinition } from "../test/pipeline-slug-runs.js";
import type { Database, Transactor } from "./index.js";
import * as schema from "./schemas.js";
import { transactor } from "./transactor.js";

const BEFORE = migrationIndex("0120_pipeline_stage_cursor");

let migrated: Awaited<ReturnType<PGlite["dumpDataDir"]>>;
let client: PGlite;
let db: Database;
let tx: Transactor;
const runStore = new DrizzlePipelineRunStore();

beforeAll(async () => {
  const base = new PGlite();
  await applyFirstMigrations(base, BEFORE);
  migrated = await base.dumpDataDir("none");
  await base.close();
}, 60_000);
beforeEach(async () => {
  client = new PGlite({ loadDataDir: migrated });
  db = drizzle({ client, schema });
  tx = transactor(db);
});
afterEach(async () => {
  await client.close();
});

const migrate = () => applyFirstMigrations(client, BEFORE + 1);
const read = (runId: string) => tx((trx) => runStore.getRun(trx, runId));

describe("migration 0120", { timeout: 30_000 }, () => {
  it.each([
    ["running", "implement", { stageIndex: 2, stagePhase: "none", stageCheckpoint: null }],
    [
      "waiting_gate",
      "plan-gate",
      {
        stageIndex: 1,
        stagePhase: "gate",
        stageCheckpoint: { kind: "gate", stageIndex: 1, iteration: 0, waiter: 0 },
      },
    ],
    ["completed", "implement", { stageIndex: 2, stagePhase: "none", stageCheckpoint: null }],
    ["failed", "plan-gate", { stageIndex: 1, stagePhase: "none", stageCheckpoint: null }],
    ["failed", "gone", { stageIndex: 0, stagePhase: "none", stageCheckpoint: null }],
  ] as const)("places a %s run at %s", async (status, currentStage, expected) => {
    const runId = await insertSlugRun(db, await seedSlugDefinition(db), { status, currentStage });

    await migrate();

    expect(await read(runId)).toMatchObject({
      status,
      currentStage,
      originTurnId: null,
      ...expected,
    });
  });

  it("fails on an unfinished run its definition can't place, changing nothing", async () => {
    await insertSlugRun(db, await seedSlugDefinition(db), {
      status: "running",
      currentStage: "gone",
    });

    await expect(migrate()).rejects.toThrow();
    expect(await appliedMigrations(db)).toBe(BEFORE);
  });

  describe("with an earlier gate named for the run's own index", () => {
    const gate = { timeout: "1h", onTimeout: { kind: "abort" } } as const;
    const definition: PipelineDefinition = {
      name: "two-gates",
      trigger: { kind: "command", phrase: "go now" },
      stages: [
        { id: "1", kind: "gate", instructions: "First?", gate },
        { id: "second", kind: "gate", instructions: "Second?", gate },
      ],
    };

    /** A run at the second gate, holding the first's claim: `<run>:1:0` in either key form. */
    async function claimedRun(status: "running" | "waiting_gate"): Promise<string> {
      const seeded = await seedSlugDefinition(db, definition);
      const runId = await insertSlugRun(db, seeded, { status, currentStage: "second" });
      const claim = JSON.stringify({ gateKey: `${runId}:1:0`, resolverRunId: "r-1" });
      await db.execute(
        sql`UPDATE pipeline_runs SET gate_resolution = ${claim}::jsonb WHERE id = ${runId}`,
      );
      return runId;
    }

    it("migrates the run parked there", async () => {
      const runId = await claimedRun("waiting_gate");

      await migrate();

      expect(await read(runId)).toMatchObject({ status: "waiting_gate", gateResolution: null });
    });

    it("lets a run still running there park", async () => {
      const runId = await claimedRun("running");
      await migrate();

      expect(
        await tx((trx) => runStore.parkAtGate(trx, { runId, stageIndex: 1, iteration: 0 })),
      ).toEqual({ kind: "transitioned" });
    });
  });
});
