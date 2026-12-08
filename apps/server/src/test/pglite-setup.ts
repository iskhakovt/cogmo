/// <reference path="../../test/vitest.d.ts" />
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { pushSchema } from "drizzle-kit/api";
import { drizzle } from "drizzle-orm/pglite";
import type { TestProject } from "vitest/node";
import * as schema from "../db/schemas.js";

/**
 * Global setup behind `createTestDatabase()` (`./pglite.ts`): applies the
 * schema once with `pushSchema` and dumps the data directory, which each test
 * database restores. PGlite bundles PostgreSQL 18, so the schema's `uuidv7()`
 * PK default resolves against core, as on the `pgvector/pgvector:pg18` image.
 */
export async function setup(project: TestProject): Promise<() => Promise<void>> {
  const dir = await mkdtemp(join(tmpdir(), "cogmo-pglite-"));
  const removeDir = () => rm(dir, { recursive: true, force: true });
  const snapshot = join(dir, "schema.tar");
  const client = new PGlite();
  try {
    // biome-ignore lint/suspicious/noExplicitAny: pushSchema expects PgDatabase<any>
    const { apply } = await pushSchema(schema, drizzle({ client, schema }) as any);
    await apply();
    await writeFile(snapshot, Buffer.from(await (await client.dumpDataDir("none")).arrayBuffer()));
  } catch (e) {
    await removeDir();
    throw e;
  } finally {
    await client.close();
  }
  project.provide("pgliteSnapshot", snapshot);
  return removeDir;
}
