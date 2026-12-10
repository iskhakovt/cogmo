/**
 * Writes the schema snapshot that `./pglite-setup.ts` hands to every PGlite
 * test database: pushes the schema into a blank PGlite with `pushSchema` and
 * dumps its data directory to the path in the first argument. The dump lands
 * by rename, so a reader sees the previous file or the new one. The setup runs
 * this as a process of its own, so each build imports the schema as it is on
 * disk.
 */
import { rename, writeFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { pushSchema } from "drizzle-kit/api";
import { drizzle } from "drizzle-orm/pglite";
import * as schema from "../db/schemas.js";

const path = process.argv[2];
if (path === undefined) {
  throw new Error("usage: pglite-snapshot.ts <snapshot path>");
}
await using client = new PGlite();
// biome-ignore lint/suspicious/noExplicitAny: pushSchema expects PgDatabase<any>
const { apply } = await pushSchema(schema, drizzle({ client, schema }) as any);
await apply();
const partial = `${path}.partial`;
await writeFile(partial, Buffer.from(await (await client.dumpDataDir("none")).arrayBuffer()));
await rename(partial, path);
