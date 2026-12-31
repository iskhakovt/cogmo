/**
 * Migrations 0100 and 0101 give `scheduled_tasks` its `lateness`: 0100 adds
 * the column and fills it from the existing ones (recurring
 * `next_occurrence`; one-offs and `catchup_missed` rows `none`), 0101 sets it
 * NOT NULL, drops `catchup_missed` and installs the CHECK that keeps
 * `next_occurrence` off one-offs. Runs the raw SQL against PGlite over rows
 * as a build before them wrote them (the table put back with
 * `catchup_missed` and without `lateness`).
 */

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { DrizzleAgentStore } from "../agent/store/index.js";
import { expectOk } from "../test/assertions.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import type { Database, Transactor } from "./index.js";
import { constraintNameOf, findPgErrorByCode } from "./pg-errors.js";

async function migration(name: string): Promise<string> {
  return readFile(fileURLToPath(new URL(`../../migrations/${name}`, import.meta.url)), "utf8");
}
const FILL_SQL = await migration("0100_scheduled_tasks_lateness_fill.sql");
const FINAL_SQL = await migration("0101_scheduled_tasks_lateness.sql");

const CursorRowsSchema = z.object({
  rows: z.array(
    z.object({
      prompt: z.string(),
      next_run_at: z.coerce.date(),
      last_run_at: z.coerce.date().nullable(),
      enabled: z.boolean(),
    }),
  ),
});
const LatenessRowsSchema = z.object({
  rows: z.array(z.object({ prompt: z.string(), lateness: z.unknown() })),
});
const ColumnRowsSchema = z.object({ rows: z.array(z.object({ column_name: z.string() })) });

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleAgentStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

beforeEach(async () => {
  await truncateAll(db);
  // The table as 0100 found it.
  await db.execute(
    sql`ALTER TABLE scheduled_tasks DROP CONSTRAINT IF EXISTS chk_scheduled_tasks_lateness`,
  );
  await db.execute(sql`
    ALTER TABLE scheduled_tasks
      DROP COLUMN IF EXISTS schedule_id,
      ADD COLUMN IF NOT EXISTS kind schedule_kind NOT NULL,
      ADD COLUMN IF NOT EXISTS cron text,
      ADD COLUMN IF NOT EXISTS timezone text NOT NULL,
      ADD COLUMN IF NOT EXISTS next_run_at timestamptz NOT NULL,
      ADD COLUMN IF NOT EXISTS last_run_at timestamptz,
      ADD COLUMN IF NOT EXISTS enabled boolean NOT NULL`);
  await db.execute(sql`ALTER TABLE scheduled_tasks DROP COLUMN IF EXISTS lateness`);
  await db.execute(sql`ALTER TABLE scheduled_tasks DROP COLUMN IF EXISTS catchup_missed`);
  await db.execute(sql`ALTER TABLE scheduled_tasks ADD COLUMN catchup_missed boolean`);
});

afterAll(async () => {
  await close();
});

/** Apply a file as `migratePerFile` does: one transaction. */
async function apply(file: string): Promise<void> {
  const statements = file
    .split("--> statement-breakpoint")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  await db.transaction(async (trx) => {
    for (const stmt of statements) {
      await trx.execute(sql.raw(stmt));
    }
  });
}

async function seedProfile(): Promise<{ userId: string; profileId: string }> {
  const userId = (await tx((trx) => store.createUser(trx))).id;
  const profile = await tx((trx) =>
    store
      .createProfile(trx, { userId, name: "p", basePrompt: "b", model: "m", toolSet: [] })
      .then(expectOk),
  );
  return { userId, profileId: profile.id };
}

async function insertTask(
  owner: { userId: string; profileId: string },
  row: { prompt: string; kind: "recurring" | "one_off"; catchupMissed: boolean; fired: boolean },
): Promise<void> {
  const cron = row.kind === "recurring" ? "0 9 * * *" : null;
  const lastRunAt = row.fired ? "2026-05-31T09:00:00Z" : null;
  await db.execute(sql`
    INSERT INTO scheduled_tasks
      (user_id, profile_id, kind, cron, timezone, prompt, next_run_at, last_run_at, enabled,
       catchup_missed, source)
    VALUES (${owner.userId}, ${owner.profileId}, ${row.kind}::schedule_kind, ${cron}, 'UTC',
      ${row.prompt}, '2026-06-01T09:00:00Z', ${lastRunAt}::timestamptz, ${!row.fired || row.kind === "recurring"},
      ${row.catchupMissed}, 'agent')
  `);
}

/** Each task's cursor: what the migrations must leave as it is. */
async function cursors(): Promise<z.infer<typeof CursorRowsSchema>["rows"]> {
  return CursorRowsSchema.parse(
    await db.execute(
      sql`SELECT prompt, next_run_at, last_run_at, enabled FROM scheduled_tasks ORDER BY prompt`,
    ),
  ).rows;
}

describe("migrations 0100 and 0101", () => {
  it("fill lateness from kind and catchup_missed, leave every cursor, and drop catchup_missed", async () => {
    const owner = await seedProfile();
    await insertTask(owner, {
      prompt: "a-recurring",
      kind: "recurring",
      catchupMissed: false,
      fired: true,
    });
    await insertTask(owner, {
      prompt: "b-catchup",
      kind: "recurring",
      catchupMissed: true,
      fired: true,
    });
    await insertTask(owner, {
      prompt: "c-one-off",
      kind: "one_off",
      catchupMissed: false,
      fired: false,
    });
    await insertTask(owner, {
      prompt: "d-fired-one-off",
      kind: "one_off",
      catchupMissed: false,
      fired: true,
    });
    const before = await cursors();

    await apply(FILL_SQL);
    await apply(FINAL_SQL);

    const filled = LatenessRowsSchema.parse(
      await db.execute(sql`SELECT prompt, lateness FROM scheduled_tasks ORDER BY prompt`),
    ).rows;
    expect(filled.map(({ prompt, lateness }) => [prompt, lateness])).toEqual([
      ["a-recurring", { kind: "next_occurrence" }],
      ["b-catchup", { kind: "none" }],
      ["c-one-off", { kind: "none" }],
      ["d-fired-one-off", { kind: "none" }],
    ]);
    expect(await cursors()).toEqual(before);
    const columns = ColumnRowsSchema.parse(
      await db.execute(
        sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'scheduled_tasks'`,
      ),
    ).rows.map(({ column_name }) => column_name);
    expect(columns).toContain("lateness");
    expect(columns).not.toContain("catchup_missed");
  });

  it("then refuse a missing lateness, and a next_occurrence one on a one-off", async () => {
    const owner = await seedProfile();
    await apply(FILL_SQL);
    await apply(FINAL_SQL);

    const failure = async (lateness: string | null, kind: string, cron: string | null) => {
      const error = await db
        .execute(sql`
          INSERT INTO scheduled_tasks
            (user_id, profile_id, kind, cron, timezone, prompt, next_run_at, enabled, lateness, source)
          VALUES (${owner.userId}, ${owner.profileId}, ${kind}::schedule_kind, ${cron}, 'UTC', 'x',
            now(), true, ${lateness}::jsonb, 'agent')
        `)
        .then(
          () => null,
          (e: unknown) => e,
        );
      const pg = error === null ? null : findPgErrorByCode(error, ["23502", "23514"]);
      return pg === null ? error : { code: pg.code, constraint: constraintNameOf(pg) };
    };

    expect(await failure(null, "recurring", "0 9 * * *")).toMatchObject({ code: "23502" });
    expect(await failure('{"kind":"next_occurrence"}', "one_off", null)).toEqual({
      code: "23514",
      constraint: "chk_scheduled_tasks_lateness",
    });
    expect(await failure('{"kind":"next_occurrence"}', "recurring", "0 9 * * *")).toBeNull();
    expect(await failure('{"kind":"grace","seconds":600}', "one_off", null)).toBeNull();
  });
});
