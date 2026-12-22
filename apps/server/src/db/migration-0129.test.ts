/**
 * The `0129_coding_author_runs_code` migration takes the shell from the skills
 * repo's author and leaves every other repo's. Runs the committed file over
 * rows in the shape before it.
 */

import { PGlite } from "@electric-sql/pglite";
import { asc, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { codingRepos } from "../agent/coding/store/schema.js";
import { applyFirstMigrations, migrationIndex } from "../test/pending-migration.js";
import type { Database } from "./index.js";
import * as schema from "./schemas.js";

const BEFORE = migrationIndex("0129_coding_author_runs_code");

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

describe("migration 0129", { timeout: 30_000 }, () => {
  it("keeps every author's shell but the skills repo's, and gives none an install command", async () => {
    await db.execute(sql`
      INSERT INTO coding_repos
        (name, local_path, default_branch, remote_url, allowed_backends, verify_command,
         task_token_budget, task_wall_time_seconds, max_concurrent_tasks)
      SELECT name, '/r', 'main', 'https://example.com/r.git', '{claude}', 'true', 1, 1, 1
      FROM unnest(ARRAY['other', 'skills']) AS name`);

    await applyFirstMigrations(client, BEFORE + 1);

    const rows = await db
      .select({
        name: codingRepos.name,
        authorRunsCode: codingRepos.authorRunsCode,
        verifyInstallCommand: codingRepos.verifyInstallCommand,
      })
      .from(codingRepos)
      .orderBy(asc(codingRepos.name));
    expect(rows).toEqual([
      { name: "other", authorRunsCode: true, verifyInstallCommand: null },
      { name: "skills", authorRunsCode: false, verifyInstallCommand: null },
    ]);
  });
});
