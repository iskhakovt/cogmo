import type { Database } from "../../db/index.js";
import { tableExists } from "../../db/table-exists.js";
import { orchestrationCutovers } from "../store/schema.js";

/**
 * Whether this database's work was ever handed to a Temporal namespace. Reads
 * `db` directly, since it runs ahead of the migrations: a database from before
 * the Temporal major has no table, and stays as its release left it.
 */
export async function hasHandover(db: Database): Promise<boolean> {
  if (!(await tableExists(db, "orchestration_cutovers"))) return false;
  const rows = await db
    .select({ id: orchestrationCutovers.id })
    .from(orchestrationCutovers)
    .limit(1);
  return rows.length > 0;
}
