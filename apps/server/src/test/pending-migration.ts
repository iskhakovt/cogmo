/**
 * A PGlite database migrated to every committed migration but the last, for
 * tests of what runs ahead of `migratePerFile`: a refused start shows as that
 * file left unapplied.
 */

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { z } from "zod";
import { executeRowsSchema } from "../db/helpers.js";
import type { Database } from "../db/index.js";
import { migratePerFile } from "../db/migrate-per-file.js";
import * as schema from "../db/schemas.js";

const MIGRATIONS_FOLDER = "./migrations";

const JournalSchema = z.object({ entries: z.array(z.unknown()) }).loose();
const journal = JournalSchema.parse(
  JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, "meta/_journal.json"), "utf-8")),
);

/** How many migrations are committed. */
export const ALL_MIGRATIONS = journal.entries.length;

const CountRowsSchema = executeRowsSchema(z.object({ applied: z.coerce.number() }));

/** A fresh PGlite with every committed migration but the last applied; the caller closes it. */
export async function migrateAllButLast(): Promise<PGlite> {
  const folder = mkdtempSync(join(tmpdir(), "cogmo-migrations-"));
  try {
    cpSync(MIGRATIONS_FOLDER, folder, { recursive: true });
    writeFileSync(
      join(folder, "meta/_journal.json"),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, -1) }),
    );
    const client = new PGlite();
    await migratePerFile(drizzle({ client, schema }), { migrationsFolder: folder });
    return client;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** How many migrations `database` has applied. */
export async function appliedMigrations(database: Database): Promise<number> {
  const [row] = CountRowsSchema.parse(
    await database.execute(sql`SELECT count(*) AS applied FROM drizzle.__drizzle_migrations`),
  );
  return row?.applied ?? 0;
}
