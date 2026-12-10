/**
 * Each test runs the probe against a database migrated to all but the last
 * committed file: the schema an upgrade finds before `migratePerFile` runs.
 */

import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import * as schema from "../../db/schemas.js";
import { transactor } from "../../db/transactor.js";
import { insertCodingTaskAt } from "../../test/coding-fixtures.js";
import { migrateAllButLast } from "../../test/pending-migration.js";
import type { CutoverStatusValue } from "../store/schema.js";
import { orchestrationCutovers } from "../store/schema.js";
import { checkNoUnfinishedGitRemoteTasks } from "./check-git-remote-tasks.js";
import { type CodingTaskStatus, DrizzleCodingStore } from "./store/index.js";

const GIT_REMOTE = { type: "git-remote", branch: "cogmo/fixture" } as const;
const HOST_PATH = {
  type: "host-path",
  branch: "cogmo/fixture",
  worktreePath: "/var/lib/cogmo/worktrees/fixture",
} as const;

let base: PGlite;
let client: PGlite;
let db: Database;
let tx: Transactor;
const codingStore = new DrizzleCodingStore();

beforeAll(async () => {
  base = await migrateAllButLast();
}, 60_000);

afterAll(async () => {
  await base.close();
});

beforeEach(async () => {
  client = new PGlite({ loadDataDir: await base.dumpDataDir() });
  db = drizzle({ client, schema });
  tx = transactor(db);
});

afterEach(async () => {
  await client.close();
});

async function cutoverAt(status: CutoverStatusValue): Promise<void> {
  await db.insert(orchestrationCutovers).values({ kind: "inngest_to_temporal", status });
}

describe("checkNoUnfinishedGitRemoteTasks", { timeout: 30_000 }, () => {
  it.each<CodingTaskStatus>([
    "planning",
    "awaiting_approval",
    "executing",
    "pending_verify",
    "verifying",
    "pending_fix",
    "pushed",
  ])("refuses a git-remote task at %s, naming it", async (status) => {
    const taskId = await insertCodingTaskAt(tx, codingStore, status, GIT_REMOTE);

    await expect(checkNoUnfinishedGitRemoteTasks(db)).rejects.toThrow(taskId);
  });

  it("passes with only terminal git-remote tasks", async () => {
    for (const status of ["pr_open", "failed", "cancelled"] as const) {
      await insertCodingTaskAt(tx, codingStore, status, GIT_REMOTE);
    }

    await expect(checkNoUnfinishedGitRemoteTasks(db)).resolves.toBeUndefined();
  });

  it("passes with an unfinished host-path task", async () => {
    await insertCodingTaskAt(tx, codingStore, "executing", HOST_PATH);

    await expect(checkNoUnfinishedGitRemoteTasks(db)).resolves.toBeUndefined();
  });

  it("passes on a database with no coding_tasks table", async () => {
    const fresh = new PGlite();
    try {
      await expect(
        checkNoUnfinishedGitRemoteTasks(drizzle({ client: fresh, schema })),
      ).resolves.toBeUndefined();
    } finally {
      await fresh.close();
    }
  });

  it("passes once the inngest_to_temporal cutover is done", async () => {
    await insertCodingTaskAt(tx, codingStore, "executing", GIT_REMOTE);
    await cutoverAt("done");

    await expect(checkNoUnfinishedGitRemoteTasks(db)).resolves.toBeUndefined();
  });

  it("refuses while the cutover is still rearming", async () => {
    const taskId = await insertCodingTaskAt(tx, codingStore, "executing", GIT_REMOTE);
    await cutoverAt("rearming");

    await expect(checkNoUnfinishedGitRemoteTasks(db)).rejects.toThrow(taskId);
  });

  it("refuses on a database with no orchestration_cutovers table", async () => {
    const taskId = await insertCodingTaskAt(tx, codingStore, "executing", GIT_REMOTE);
    await db.execute(sql`DROP TABLE orchestration_cutovers`);

    await expect(checkNoUnfinishedGitRemoteTasks(db)).rejects.toThrow(taskId);
  });
});
