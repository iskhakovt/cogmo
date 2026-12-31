import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { DrizzleAgentStore } from "../agent/store/index.js";
import { bootstrapLock } from "../db/bootstrap-lock.js";
import { pinoNoticeHandler } from "../db/helpers.js";
import * as schema from "../db/schemas.js";
import { transactor } from "../db/transactor.js";
import { env } from "../env.js";
import { validateProviderKey } from "../llm/validate-provider-key.js";
import { logger } from "../logger.js";
import { deriveMasterKey, parseMasterKey } from "../secrets/encryption.js";
import { resolveEnvFile } from "../secrets/env-file.js";
import { DrizzleSecretsStore } from "../secrets/store/index.js";
import { findSkillsRuntimeDir, loadReleaseToolchain } from "../skills/toolchain.js";
import { DrizzleTransportStore } from "../transport/store/index.js";
import { migrateAndSeed } from "./migrate-and-seed.js";
import {
  defaultValidators,
  NonInteractiveValidationError,
  persistNonInteractive,
  SetupEnvError,
  validateNonInteractive,
} from "./non-interactive.js";
import type { ResetScope } from "./reset-scopes.js";
import { runWizard, WizardCancelled } from "./wizard.js";

export interface SetupOptions {
  reset?: ResetScope;
  nonInteractive?: boolean;
}

/**
 * Run the setup wizard or non-interactive setup, resolving to the exit code:
 * 1 when the configuration is missing or invalid, 0 otherwise (a cancelled
 * wizard included).
 *
 * Handles its own DB connection (like `seed`), migrates and seeds defaults
 * (`migrateAndSeed`), then delegates to the interactive wizard or
 * non-interactive mode.
 */
export async function runSetup(opts: SetupOptions = {}): Promise<number> {
  // Master key is required for setup
  const masterKey = resolveEnvFile(process.env, "COGMO_MASTER_KEY");
  if (!masterKey) {
    console.error(
      "COGMO_MASTER_KEY is required for setup.\n" +
        "Generate one with: cogmo gen-key\n" +
        "Then set it in your environment (docker-compose.yml, systemd, etc.)",
    );
    return 1;
  }

  const databaseUrl =
    resolveEnvFile(process.env, "DATABASE_URL") ?? "postgresql://cogmo@localhost/cogmo";
  const client = postgres(databaseUrl, { onnotice: pinoNoticeHandler });
  const db = drizzle({ client, schema });

  try {
    // For non-interactive: validate env + credentials before any DB mutation,
    // so a bad config can't trigger migrations or wipe state via --reset.
    let validatedNonInteractive = null;
    if (opts.nonInteractive) {
      const result = await validateNonInteractive(process.env, defaultValidators);
      if (result.isErr()) {
        console.error(result.error.message);
        return 1;
      }
      validatedNonInteractive = result.value;
    }

    const tx = transactor(db);
    const lock = bootstrapLock(client);
    const agentStore = new DrizzleAgentStore();
    const transportStore = new DrizzleTransportStore();
    const encryptionKey = deriveMasterKey(parseMasterKey(masterKey), "cogmo/secrets-at-rest/v1");
    const secretsStore = new DrizzleSecretsStore(encryptionKey);
    const stores = { runInTx: tx, agentStore, transportStore, secretsStore };

    const { userId } = await migrateAndSeed(
      { bootstrapLock: lock, db, runInTx: tx, agentStore, transportStore },
      { reset: opts.reset ?? null },
    );

    if (validatedNonInteractive) {
      await persistNonInteractive(stores, validatedNonInteractive, userId);
      return 0;
    }

    const releaseToolchain = await loadReleaseToolchain(
      findSkillsRuntimeDir(import.meta.url),
      env.VERSION,
    );
    await runWizard({
      ...stores,
      bootstrapLock: lock,
      validateProviderKey,
      releaseToolchain,
      userId,
    });
    return 0;
  } catch (err) {
    if (err instanceof WizardCancelled) {
      logger.info("setup cancelled by user");
      return 0;
    }
    if (err instanceof SetupEnvError || err instanceof NonInteractiveValidationError) {
      console.error(err.message);
      return 1;
    }
    throw err;
  } finally {
    await db.$client.end();
  }
}
