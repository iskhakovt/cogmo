/// <reference path="../../test/vitest.d.ts" />

/** `pnpm db:migrate` (`scripts/migrate.ts`) as a process, on a database of its own. */

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withDatabase } from "../../test/integration-database.js";
import { fileDatabaseUrl } from "../test/integration-file.js";
import { appliedMigrations, migrateFirst, migrationIndex } from "../test/pending-migration.js";
import { insertSlugRun, seedSlugDefinition } from "../test/pipeline-slug-runs.js";
import type { Database } from "./index.js";
import * as schema from "./schemas.js";

const name = `it_migrate_script_${randomBytes(4).toString("hex")}`;
const before = migrationIndex("0120_pipeline_stage_cursor");

let admin: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let db: Database;

beforeAll(async () => {
  admin = postgres(fileDatabaseUrl(), { max: 1 });
  await admin`CREATE DATABASE ${admin(name)} TEMPLATE template0`;
  client = postgres(withDatabase(fileDatabaseUrl(), name), { max: 1, onnotice: () => {} });
  db = drizzle({ client, schema });
  await migrateFirst(db, before);
});

afterAll(async () => {
  await client.end();
  await admin`DROP DATABASE ${admin(name)} WITH (FORCE)`;
  await admin.end();
});

describe("pnpm db:migrate", () => {
  it("refuses a pipeline run the release can't carry over, before any migration", async () => {
    const runId = await insertSlugRun(db, await seedSlugDefinition(db), {
      status: "running",
      currentStage: "no-such-stage",
    });

    const failure: unknown = await promisify(execFile)(
      process.execPath,
      ["--import", "tsx", "scripts/migrate.ts"],
      // The script reads nothing else from the environment.
      { env: { DATABASE_URL: withDatabase(fileDatabaseUrl(), name) } },
    ).then(
      () => null,
      (error: unknown) => error,
    );

    expect(failure).toMatchObject({
      code: 1,
      stderr: expect.stringContaining(`${runId} (running)`),
    });
    expect(await appliedMigrations(db)).toBe(before);
  });
});
