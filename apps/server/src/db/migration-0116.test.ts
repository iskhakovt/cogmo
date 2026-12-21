/**
 * Migration 0116 adds `operator` to `turn_failure_kind`, the kind an
 * operator's abandon fails a turn with (design/turn-workflow.md → `turns`).
 * Runs every migration before it, then the file through `migratePerFile`.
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

const KindsSchema = executeRowsSchema(z.object({ kind: z.string() }));
const BEFORE = migrationIndex("0116_turn_operator_kind");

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

async function failureKinds(): Promise<ReadonlyArray<string>> {
  const rows = KindsSchema.parse(
    await db.execute(sql`SELECT unnest(enum_range(NULL::turn_failure_kind))::text AS kind`),
  );
  return rows.map((row) => row.kind);
}

describe("migration 0116", { timeout: 30_000 }, () => {
  it("adds operator to turn_failure_kind after every kind before it", async () => {
    const before = await failureKinds();
    expect(before).not.toContain("operator");

    await applyFirstMigrations(client, BEFORE + 1);

    expect(await appliedMigrations(db)).toBe(BEFORE + 1);
    expect(await failureKinds()).toEqual([...before, "operator"]);
  });
});
