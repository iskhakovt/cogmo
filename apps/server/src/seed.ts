import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { DrizzleAgentStore } from "./agent/store/index.js";
import { bootstrapLock } from "./db/bootstrap-lock.js";
import { pinoNoticeHandler } from "./db/helpers.js";
import * as schema from "./db/schemas.js";
import { transactor } from "./db/transactor.js";
import { logger } from "./logger.js";
import { SandboxBackendSchema } from "./sandbox/backend-config.js";
import { resolveEnvFile } from "./secrets/env-file.js";
import { migrateAndSeed } from "./setup/migrate-and-seed.js";
import { DrizzleTransportStore } from "./transport/store/index.js";

/**
 * Seed the database with default data for single-user deployment.
 *
 * Idempotent — safe to run multiple times.
 * Creates: user, profile, direct and web channels with their wildcard identities.
 *
 * Only requires DATABASE_URL (or DATABASE_URL_FILE) — no other env vars needed. Reads
 * `process.env` directly (no `env.ts` import) so the seed entrypoint
 * stays minimal: an operator running `cogmo seed` shouldn't need to
 * supply the full runtime infra env (HINDSIGHT_URL, TEMPORAL_ADDRESS,
 * etc.) that `env.ts` validates. It checks `SANDBOX_BACKEND` alone, as
 * `env.ts` does and before connecting, so a backend `serve` refuses never
 * migrates the database (design/sandbox.md → Operator upgrade).
 */
export async function seed(): Promise<void> {
  const backend = SandboxBackendSchema.safeParse(process.env.SANDBOX_BACKEND || undefined);
  if (!backend.success) {
    throw new Error(`SANDBOX_BACKEND: ${backend.error.issues.map((i) => i.message).join("; ")}`);
  }
  const databaseUrl =
    resolveEnvFile(process.env, "DATABASE_URL") ?? "postgresql://cogmo@localhost/cogmo";
  const client = postgres(databaseUrl, { onnotice: pinoNoticeHandler });
  const db = drizzle({ client, schema });

  try {
    await migrateAndSeed(
      {
        bootstrapLock: bootstrapLock(client),
        db,
        runInTx: transactor(db),
        agentStore: new DrizzleAgentStore(),
        transportStore: new DrizzleTransportStore(),
      },
      { reset: null },
    );
    logger.info("seed complete");
  } finally {
    await db.$client.end();
  }
}
