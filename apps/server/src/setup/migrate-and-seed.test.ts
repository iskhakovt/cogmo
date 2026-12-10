/**
 * `migrateAndSeed` refuses to migrate a database holding an unfinished coding
 * task on the `git-remote` transport, which no build of this release can run
 * (design/sandbox.md → Operator upgrade). Each test starts from a database
 * migrated to all but the last committed file, so a refused start shows as
 * that file left unapplied.
 */

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { type CodingTaskStatus, DrizzleCodingStore } from "../agent/coding/store/index.js";
import { DrizzleAgentStore } from "../agent/store/index.js";
import type { Database, Transactor } from "../db/index.js";
import { migratePerFile } from "../db/migrate-per-file.js";
import * as schema from "../db/schemas.js";
import { transactor } from "../db/transactor.js";
import { expectOk } from "../test/assertions.js";
import { parkCodingTaskAt } from "../test/coding-fixtures.js";
import { DrizzleTransportStore } from "../transport/store/index.js";
import { migrateAndSeed } from "./migrate-and-seed.js";

const MIGRATIONS_FOLDER = "./migrations";

const JournalSchema = z.object({ entries: z.array(z.unknown()) }).loose();
const journal = JournalSchema.parse(
  JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, "meta/_journal.json"), "utf-8")),
);
const ALL_MIGRATIONS = journal.entries.length;

const CountRowsSchema = z.object({ rows: z.array(z.object({ applied: z.coerce.number() })) });

/** Every committed migration but the last, applied once and cloned per test. */
let base: PGlite;
let client: PGlite;
let db: Database;
let tx: Transactor;
const codingStore = new DrizzleCodingStore();

beforeAll(async () => {
  const folder = mkdtempSync(join(tmpdir(), "cogmo-migrations-"));
  try {
    cpSync(MIGRATIONS_FOLDER, folder, { recursive: true });
    writeFileSync(
      join(folder, "meta/_journal.json"),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, -1) }),
    );
    base = new PGlite();
    await migratePerFile(drizzle({ client: base, schema }), { migrationsFolder: folder });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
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

function run(database: Database) {
  return migrateAndSeed(
    {
      bootstrapLock: (fn) => fn(),
      db: database,
      runInTx: transactor(database),
      agentStore: new DrizzleAgentStore(),
      transportStore: new DrizzleTransportStore(),
    },
    { reset: null },
  );
}

async function appliedMigrations(database: Database): Promise<number> {
  const result = await database.execute(
    sql`SELECT count(*) AS applied FROM drizzle.__drizzle_migrations`,
  );
  return CountRowsSchema.parse(result).rows[0]?.applied ?? 0;
}

/** A task parked at `status`, whose worktree assignment `allocate-worktree` wrote at `planning`. */
async function taskAt(
  status: CodingTaskStatus,
  assignment: "git-remote" | "host-path",
): Promise<string> {
  const repo = await tx((trx) =>
    codingStore
      .insertRepo(trx, {
        name: `fixture-${status}-${assignment}`,
        localPath: "/var/lib/cogmo/repos/fixture",
        defaultBranch: "main",
        remoteUrl: "https://github.com/example/fixture.git",
        devcontainer: null,
        allowedBackends: ["claude"],
        verifyCommand: "true",
        taskTokenBudget: 200_000,
        taskWallTimeSeconds: 1800,
        maxConcurrentTasks: 1,
        verifyTimeoutSeconds: 30,
      })
      .then(expectOk),
  );
  const task = await tx((trx) =>
    codingStore.insertTask(trx, {
      repoId: repo.id,
      goal: "a task the previous release started",
      triggerSource: "user",
      backend: "claude",
    }),
  );
  const branch = `cogmo/${task.id.slice(0, 8)}`;
  await parkCodingTaskAt(tx, codingStore, task.id, "planning");
  await tx((trx) =>
    codingStore.setTaskWorktreeAssignment(
      trx,
      task.id,
      assignment === "git-remote"
        ? { type: "git-remote", branch }
        : { type: "host-path", branch, worktreePath: `/var/lib/cogmo/worktrees/${task.id}` },
    ),
  );
  if (status !== "planning") await parkCodingTaskAt(tx, codingStore, task.id, status);
  return task.id;
}

describe("migrateAndSeed's git-remote probe", { timeout: 30_000 }, () => {
  it.each<CodingTaskStatus>([
    "planning",
    "awaiting_approval",
    "executing",
    "pending_verify",
    "verifying",
    "pending_fix",
    "pushed",
  ])(
    "refuses a git-remote task at %s, naming it, with the pending migration unapplied",
    async (status) => {
      const taskId = await taskAt(status, "git-remote");

      await expect(run(db)).rejects.toThrow(taskId);
      expect(await appliedMigrations(db)).toBe(ALL_MIGRATIONS - 1);
    },
  );

  it("passes with only terminal git-remote tasks", async () => {
    for (const status of ["pr_open", "failed", "cancelled"] as const) {
      await taskAt(status, "git-remote");
    }

    await run(db);

    expect(await appliedMigrations(db)).toBe(ALL_MIGRATIONS);
  });

  it("passes with an unfinished host-path task", async () => {
    await taskAt("executing", "host-path");

    await run(db);

    expect(await appliedMigrations(db)).toBe(ALL_MIGRATIONS);
  });

  it("passes on a database with no coding_tasks table", async () => {
    const fresh = new PGlite();
    try {
      const freshDb = drizzle({ client: fresh, schema });

      await run(freshDb);

      expect(await appliedMigrations(freshDb)).toBe(ALL_MIGRATIONS);
    } finally {
      await fresh.close();
    }
  });
});
