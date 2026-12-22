/**
 * Migrations 0117 and 0118 add the interrupt (design/turn-workflow.md →
 * Busy policy): 0117 the enum values, `interrupt_wake_id`, its unique index
 * and `chk_turns_interrupt`; 0118 the CHECKs that name the new values, in a
 * file of its own because Postgres refuses a value its own transaction added.
 * Runs every migration before them, then both files through `migratePerFile`.
 */

import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  appliedMigrations,
  applyFirstMigrations,
  migrationIndex,
} from "../test/pending-migration.js";
import { executeRowsSchema } from "./helpers.js";
import type { Database } from "./index.js";
import * as schema from "./schemas.js";

const ValuesSchema = executeRowsSchema(z.object({ value: z.string() }));
const BEFORE = migrationIndex("0117_turn_interrupt_values");

let client: PGlite;
let db: Database;

beforeAll(async () => {
  client = new PGlite();
  await applyFirstMigrations(client, BEFORE);
  db = drizzle({ client, schema });
}, 60_000);

afterAll(async () => {
  await client.close();
});

async function values(enumType: "turn_status" | "turn_failure_kind" | "turn_iteration_status") {
  const rows = ValuesSchema.parse(
    await db.execute(sql.raw(`SELECT unnest(enum_range(NULL::${enumType}))::text AS value`)),
  );
  return rows.map((row) => row.value);
}

async function turnsCheck(name: string): Promise<string | undefined> {
  const rows = ValuesSchema.parse(
    await db.execute(
      sql`SELECT pg_get_constraintdef(oid) AS value FROM pg_constraint WHERE conname = ${name}`,
    ),
  );
  return rows[0]?.value;
}

describe("migrations 0117 and 0118", { timeout: 30_000 }, () => {
  it("append the interrupt's values, and the request and the CHECKs that name them", async () => {
    const statuses = await values("turn_status");
    const kinds = await values("turn_failure_kind");
    const iterationStatuses = await values("turn_iteration_status");
    expect(statuses).not.toContain("interrupted");
    expect(await turnsCheck("chk_turns_interrupt")).toBeUndefined();

    await applyFirstMigrations(client, BEFORE + 2);

    expect(await appliedMigrations(db)).toBe(BEFORE + 2);
    expect(await values("turn_status")).toEqual([...statuses, "interrupted"]);
    expect(await values("turn_failure_kind")).toEqual([...kinds, "released"]);
    expect(await values("turn_iteration_status")).toEqual([...iterationStatuses, "interrupted"]);
    expect(
      ValuesSchema.parse(
        await db.execute(
          sql`SELECT indexdef AS value FROM pg_indexes WHERE indexname = 'uq_turns_interrupt_wake'`,
        ),
      ),
    ).toEqual([{ value: expect.stringMatching(/UNIQUE.*interrupt_wake_id IS NOT NULL/) }]);
    expect(await turnsCheck("chk_turns_interrupt")).toMatch(/batch_source = 'user'/);
    expect(await turnsCheck("chk_turns_interrupted")).toMatch(/interrupt_wake_id IS NOT NULL/);
    expect(await turnsCheck("chk_turns_released")).toMatch(/'released'/);
    expect(await turnsCheck("chk_turns_reply")).toMatch(/'interrupted'/);
    expect(await turnsCheck("chk_turns_user_message")).toMatch(/'interrupted'/);
    expect(await turnsCheck("chk_turns_settlement_wake")).toMatch(/'released'/);
    expect(await turnsCheck("chk_turn_iterations_outcome")).toMatch(/'interrupted'/);
  });
});
