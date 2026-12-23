#!/usr/bin/env tsx
/**
 * Apply pending migrations the way boot does: under the bootstrap advisory
 * lock, refuse unfinished `git-remote` coding tasks and pipeline runs this
 * release can't carry over, then `migratePerFile`, one transaction per file. A
 * file that adds an enum value commits before the file that uses it opens.
 *
 * Usage:
 *   pnpm db:migrate
 *
 * Requires:
 *   DATABASE_URL — PostgreSQL connection (default: postgresql://cogmo@localhost/cogmo)
 */
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { checkNoUnfinishedGitRemoteTasks } from "../src/agent/coding/check-git-remote-tasks.js";
import { checkPipelineRunStages } from "../src/agent/pipeline/check-run-stages.js";
import { bootstrapLock } from "../src/db/bootstrap-lock.js";
import { pinoNoticeHandler } from "../src/db/helpers.js";
import { migratePerFile } from "../src/db/migrate-per-file.js";
import * as schema from "../src/db/schemas.js";

const databaseUrl = process.env.DATABASE_URL ?? "postgresql://cogmo@localhost/cogmo";
const client = postgres(databaseUrl, { onnotice: pinoNoticeHandler });
const db = drizzle({ client, schema });

try {
  await bootstrapLock(client)(async () => {
    await checkNoUnfinishedGitRemoteTasks(db);
    await checkPipelineRunStages(db);
    await migratePerFile(db, { migrationsFolder: "./migrations" });
  });
  console.log("Migrations applied.");
} finally {
  await client.end();
}
