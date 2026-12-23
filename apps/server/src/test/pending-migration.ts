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
  const client = new PGlite();
  await applyFirstMigrations(client, ALL_MIGRATIONS - 1);
  return client;
}

/** Applies the journal's first `count` migrations to `client`, as `migratePerFile` does. */
export async function applyFirstMigrations(client: PGlite, count: number): Promise<void> {
  await migrateFirst(drizzle({ client, schema }), count);
}

/** {@link applyFirstMigrations} on any driver's database. */
export async function migrateFirst(database: Database, count: number): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), "cogmo-migrations-"));
  try {
    cpSync(MIGRATIONS_FOLDER, folder, { recursive: true });
    writeFileSync(
      join(folder, "meta/_journal.json"),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, count) }),
    );
    await migratePerFile(database, { migrationsFolder: folder });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const TaggedEntrySchema = z.object({ tag: z.string() }).loose();

/** The journal position of the migration tagged `tag`: how many migrations precede it. */
export function migrationIndex(tag: string): number {
  const index = journal.entries.findIndex((entry) => TaggedEntrySchema.parse(entry).tag === tag);
  if (index === -1) throw new Error(`no migration tagged ${tag}`);
  return index;
}

/** How many migrations `database` has applied. */
export async function appliedMigrations(database: Database): Promise<number> {
  const [row] = CountRowsSchema.parse(
    await database.execute(sql`SELECT count(*) AS applied FROM drizzle.__drizzle_migrations`),
  );
  return row?.applied ?? 0;
}
