/**
 * Each test runs the probe against a database migrated to every committed
 * file. Dropping `owed_events`, the table the probe's gate checks
 * and the major's first migration creates, and `orchestration_cutovers`, a
 * later one's, stands in for a database the major hasn't migrated.
 */

import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { migratePerFile } from "../../db/migrate-per-file.js";
import * as schema from "../../db/schemas.js";
import { transactor } from "../../db/transactor.js";
import { insertCodingTaskAt } from "../../test/coding-fixtures.js";
import { type CutoverStatusValue, orchestrationCutovers } from "../store/schema.js";
import { checkNoUnfinishedGitRemoteTasks } from "./check-git-remote-tasks.js";
import { type CodingTaskStatus, DrizzleCodingStore } from "./store/index.js";

const GIT_REMOTE = { type: "git-remote", branch: "cogmo/fixture" } as const;
const HOST_PATH = {
  type: "host-path",
  branch: "cogmo/fixture",
  worktreePath: "/var/lib/cogmo/worktrees/fixture",
} as const;

let migrated: Awaited<ReturnType<PGlite["dumpDataDir"]>>;
let client: PGlite;
let db: Database;
let tx: Transactor;
const codingStore = new DrizzleCodingStore();

beforeAll(async () => {
  const base = new PGlite();
  await migratePerFile(drizzle({ client: base, schema }), { migrationsFolder: "./migrations" });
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

async function unmigratedByTheMajor(): Promise<void> {
  await db.execute(sql`DROP TABLE orchestration_cutovers, owed_events`);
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
    await unmigratedByTheMajor();

    await expect(checkNoUnfinishedGitRemoteTasks(db)).rejects.toThrow(taskId);
  });

  it("passes with only terminal git-remote tasks", async () => {
    for (const status of ["pr_open", "failed", "cancelled"] as const) {
      await insertCodingTaskAt(tx, codingStore, status, GIT_REMOTE);
    }
    await unmigratedByTheMajor();

    await expect(checkNoUnfinishedGitRemoteTasks(db)).resolves.toBeUndefined();
  });

  it("passes with an unfinished host-path task", async () => {
    await insertCodingTaskAt(tx, codingStore, "executing", HOST_PATH);
    await unmigratedByTheMajor();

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

  it.each<[string, CutoverStatusValue | null]>([
    ["no", null],
    ["a rearming", "rearming"],
    ["a done", "done"],
  ])("passes once the major has migrated, with %s cutover row", async (_label, status) => {
    await insertCodingTaskAt(tx, codingStore, "executing", GIT_REMOTE);
    if (status !== null) {
      await db
        .insert(orchestrationCutovers)
        .values({ kind: "inngest_to_temporal", status, namespaceId: "namespace-1" });
    }

    await expect(checkNoUnfinishedGitRemoteTasks(db)).resolves.toBeUndefined();
  });

  it("passes after the major's first migration, before orchestration_cutovers", async () => {
    await insertCodingTaskAt(tx, codingStore, "executing", GIT_REMOTE);
    await db.execute(sql`DROP TABLE orchestration_cutovers`);

    await expect(checkNoUnfinishedGitRemoteTasks(db)).resolves.toBeUndefined();
  });
});
