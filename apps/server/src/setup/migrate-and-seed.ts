import { checkNoUnfinishedGitRemoteTasks } from "../agent/coding/check-git-remote-tasks.js";
import { checkPipelineRunStages } from "../agent/pipeline/check-run-stages.js";
import type { AgentStore } from "../agent/store/index.js";
import type { BootstrapLock } from "../db/bootstrap-lock.js";
import type { Database, Transactor } from "../db/index.js";
import { migratePerFile } from "../db/migrate-per-file.js";
import { logger } from "../logger.js";
import type { TransportStore } from "../transport/store/index.js";
import { applyReset } from "./reset.js";
import type { ResetScope } from "./reset-scopes.js";
import { seedDefaults } from "./seed.js";

export interface MigrateAndSeedDeps {
  bootstrapLock: BootstrapLock;
  db: Database;
  runInTx: Transactor;
  agentStore: AgentStore;
  transportStore: TransportStore;
}

/**
 * Refuse unfinished `git-remote` tasks and pipeline runs this release can't
 * carry over, apply pending migrations, run `reset` when given, and seed the
 * default user, profile and fixed channels, all under the bootstrap lock.
 * Shared by `cogmo seed` and `cogmo setup`.
 */
export async function migrateAndSeed(
  deps: MigrateAndSeedDeps,
  args: { reset: ResetScope | null },
): Promise<{ userId: string; profileId: string }> {
  return deps.bootstrapLock(async () => {
    await checkNoUnfinishedGitRemoteTasks(deps.db);
    await checkPipelineRunStages(deps.db);
    await migratePerFile(deps.db, { migrationsFolder: "./migrations" });
    logger.info("migrations applied");
    if (args.reset !== null) await applyReset(args.reset, { db: deps.db });
    return seedDefaults(deps.runInTx, deps.agentStore, deps.transportStore);
  });
}
