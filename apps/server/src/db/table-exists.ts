import { sql } from "drizzle-orm";
import { z } from "zod";
import { executeRowsSchema } from "./helpers.js";
import type { Database } from "./transactor.js";

const PresentRowsSchema = executeRowsSchema(z.object({ present: z.boolean() }));

/** Whether `table` exists, for a read that may run ahead of the migration that creates it. */
export async function tableExists(db: Database, table: string): Promise<boolean> {
  const [row] = PresentRowsSchema.parse(
    await db.execute(sql`SELECT to_regclass(${table}::text) IS NOT NULL AS present`),
  );
  return row?.present ?? false;
}
