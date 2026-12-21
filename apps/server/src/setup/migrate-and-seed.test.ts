/**
 * `migrateAndSeed` runs the git-remote probe ahead of its migrations
 * (design/sandbox.md → Operator upgrade): a refused start leaves the pending
 * migration unapplied. The probe's own cases are in
 * `agent/coding/check-git-remote-tasks.test.ts`.
 */

import type { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DrizzleCodingStore } from "../agent/coding/store/index.js";
import { DrizzleAgentStore } from "../agent/store/index.js";
import * as schema from "../db/schemas.js";
import { transactor } from "../db/transactor.js";
import { insertCodingTaskAt } from "../test/coding-fixtures.js";
import { ALL_MIGRATIONS, appliedMigrations, migrateAllButLast } from "../test/pending-migration.js";
import { DrizzleTransportStore } from "../transport/store/index.js";
import { migrateAndSeed } from "./migrate-and-seed.js";

let client: PGlite;

beforeAll(async () => {
  client = await migrateAllButLast();
}, 60_000);

afterAll(async () => {
  await client.close();
});

describe("migrateAndSeed", { timeout: 30_000 }, () => {
  it("refuses an unfinished git-remote task before migrating", async () => {
    const db = drizzle({ client, schema });
    const runInTx = transactor(db);
    // The store writes every current column, the last migration's included,
    // so that column stands in for the insert and goes before the migrate.
    await db.execute(sql`ALTER TABLE coding_tasks ADD COLUMN verify_output text`);
    const taskId = await insertCodingTaskAt(runInTx, new DrizzleCodingStore(), "executing", {
      type: "git-remote",
      branch: "cogmo/fixture",
    });
    await db.execute(sql`ALTER TABLE coding_tasks DROP COLUMN verify_output`);
    // A database the major hasn't migrated, which the probe guards.
    await db.execute(sql`DROP TABLE orchestration_cutovers, owed_events`);

    await expect(
      migrateAndSeed(
        {
          bootstrapLock: (fn) => fn(),
          db,
          runInTx,
          agentStore: new DrizzleAgentStore(),
          transportStore: new DrizzleTransportStore(),
        },
        { reset: null },
      ),
    ).rejects.toThrow(taskId);
    expect(await appliedMigrations(db)).toBe(ALL_MIGRATIONS - 1);
  });
});
