/// <reference path="../../test/vitest.d.ts" />
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { inject } from "vitest";
import * as schema from "../db/schemas.js";
import { type Database, type Transactor, transactor } from "../db/transactor.js";

/**
 * An in-memory PGlite database with the full schema, restored from the dump
 * `./pglite-setup.ts` builds once per project, which must be in the project's
 * `globalSetup`. Each call gets a database of its own.
 *
 * Returns:
 * - `db` — the Drizzle handle, for direct test setup like `truncateAll`
 *   or seeding rows that don't go through a store.
 * - `tx` — a `Transactor` derived from `db`, ready to hand to store
 *   constructors. Stores never see `db` itself.
 * - `close` — releases the PGlite client.
 */
export async function createTestDatabase(): Promise<{
  db: Database;
  tx: Transactor;
  close: () => Promise<void>;
}> {
  const snapshot = inject("pgliteSnapshot");
  if (!snapshot) {
    throw new Error(
      "createTestDatabase needs src/test/pglite-setup.ts in the project's globalSetup",
    );
  }
  const client = new PGlite({ loadDataDir: new Blob([await readFile(snapshot)]) });
  const db = drizzle({ client, schema });
  return {
    db,
    tx: transactor(db),
    close: () => client.close(),
  };
}

/**
 * Empty every public table.
 *
 * Deletes rather than truncates: `TRUNCATE` writes a new relation file per
 * table and index, tens of milliseconds per call even on an empty schema.
 * Foreign-key triggers are off for the deletes (`session_replication_role =
 * replica`, which PGlite's superuser may set), so table order doesn't matter.
 * The block puts the previous setting back, so a caller's open transaction
 * keeps its foreign keys. No table has a sequence to reset.
 */
export async function truncateAll(db: Database): Promise<void> {
  await db.execute(sql`
    DO $$ DECLARE r RECORD; previous text := current_setting('session_replication_role');
    BEGIN
      PERFORM set_config('session_replication_role', 'replica', true);
      FOR r IN (SELECT tablename FROM pg_tables WHERE schemaname = 'public') LOOP
        EXECUTE format('DELETE FROM %I', r.tablename);
      END LOOP;
      PERFORM set_config('session_replication_role', previous, true);
    END $$;
  `);
}
