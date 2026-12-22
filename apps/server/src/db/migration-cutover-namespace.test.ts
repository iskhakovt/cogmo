/**
 * The migration that gives a handover its namespace, over the committed file:
 * it applies to a database that handed nothing over, and stops on one that
 * holds a handover with no namespace to name.
 */

import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DrizzleCutoverStore } from "../agent/store/cutovers.js";
import {
  appliedMigrations,
  applyFirstMigrations,
  migrationIndex,
} from "../test/pending-migration.js";
import type { Database } from "./index.js";
import * as schema from "./schemas.js";
import { transactor } from "./transactor.js";

const BEFORE = migrationIndex("0125_cutover_namespace");

let migrated: Awaited<ReturnType<PGlite["dumpDataDir"]>>;
let client: PGlite;
let db: Database;

beforeAll(async () => {
  const base = new PGlite();
  await applyFirstMigrations(base, BEFORE);
  migrated = await base.dumpDataDir("none");
  await base.close();
}, 60_000);
beforeEach(async () => {
  client = new PGlite({ loadDataDir: migrated });
  db = drizzle({ client, schema });
});
afterEach(() => client.close());

const migrate = () => applyFirstMigrations(client, BEFORE + 1);

describe("the cutover namespace migration", { timeout: 30_000 }, () => {
  it("applies to an empty table, which then takes a handover and its rebuild", async () => {
    await migrate();

    const store = new DrizzleCutoverStore();
    const tx = transactor(db);
    const first = await tx((trx) => store.insertOrReadCutover(trx, "namespace-1"));
    const rebuild = await tx(async (trx) => {
      await store.supersedeCutover(trx, first.id, "rearming");
      return store.insertRebuild(trx, "namespace-2");
    });
    expect(await tx((trx) => store.findCurrentCutover(trx))).toEqual(rebuild);
  });

  it("takes a second rebuild once the first is superseded, and refuses a second current row", async () => {
    await migrate();
    const row = (status: "superseded" | "done", namespaceId: string) =>
      db
        .insert(schema.orchestrationCutovers)
        .values({ kind: "temporal_rebuild", status, namespaceId });

    await row("superseded", "namespace-1");
    await row("done", "namespace-2");

    await expect(row("done", "namespace-3")).rejects.toMatchObject({
      cause: { constraint: "uq_orchestration_cutovers_current" },
    });
  });

  it("fails whole on a database that holds a row", async () => {
    await db.execute(
      sql`INSERT INTO orchestration_cutovers (kind, status) VALUES ('inngest_to_temporal', 'done')`,
    );

    await expect(migrate()).rejects.toThrow();

    expect(await appliedMigrations(db)).toBe(BEFORE);
  });
});
