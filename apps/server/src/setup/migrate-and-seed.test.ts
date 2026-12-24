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
import { z } from "zod";
import { DrizzleAgentStore } from "../agent/store/index.js";
import { executeRowsSchema } from "../db/helpers.js";
import type { Database } from "../db/index.js";
import * as schema from "../db/schemas.js";
import { transactor } from "../db/transactor.js";
import { expectDefined } from "../test/assertions.js";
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

const IdRowsSchema = executeRowsSchema(z.object({ id: z.string() }));

async function insertGitRemoteTask(db: Database): Promise<string> {
  const rows = IdRowsSchema.parse(
    await db.execute(sql`
      WITH repo AS (
        INSERT INTO coding_repos (name, local_path, default_branch, remote_url, allowed_backends,
          verify_command, task_token_budget, task_wall_time_seconds, max_concurrent_tasks,
          verify_timeout_seconds, author_runs_code)
        VALUES ('fixture', '/repos/fixture', 'main', 'https://github.com/example/fixture.git',
          ARRAY['claude']::coding_backend[], 'true', 200000, 1800, 1, 30, true)
        RETURNING id
      )
      INSERT INTO coding_tasks (repo_id, goal, trigger_source, backend, status, plan,
        plan_approved_at, worktree_assignment)
      SELECT id, 'a task', 'user', 'claude', 'executing', '1. step', now(),
        '{"type":"git-remote","branch":"cogmo/fixture"}'::jsonb
      FROM repo
      RETURNING id
    `),
  );
  return expectDefined(rows[0], "the task").id;
}

describe("migrateAndSeed", { timeout: 30_000 }, () => {
  it("refuses an unfinished git-remote task before migrating", async () => {
    const db = drizzle({ client, schema });
    const runInTx = transactor(db);
    // By SQL: the store writes every column, those of the pending migration too.
    const taskId = await insertGitRemoteTask(db);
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
