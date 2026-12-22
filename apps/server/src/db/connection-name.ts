/**
 * How another process finds a running `cogmo serve` in Postgres, whichever
 * Temporal it polls: `serve` names its connections, and a command looks for
 * the name in `pg_stat_activity` (design/temporal-rebuild.md → The command).
 */

import { sql } from "drizzle-orm";
import { z } from "zod";
import { executeRowsSchema } from "./helpers.js";
import type { Database } from "./transactor.js";

/** The `application_name` of `cogmo serve`'s connections: its pool's and the egress proxy lock's. */
export const SERVE_CONNECTIONS = "cogmo serve";
/** That of `cogmo temporal rebuild`'s, so it never takes its own for a `serve`. */
export const REBUILD_CONNECTIONS = "cogmo temporal rebuild";

type ConnectionName = typeof SERVE_CONNECTIONS | typeof REBUILD_CONNECTIONS;

export interface ConnectionTarget {
  url: string;
  connection: { application_name?: string };
}

const naming: { name: ConnectionName | null; opened: boolean } = { name: null, opened: false };

/** Name this process's connections. Throws once the pool has its options. */
export function nameConnections(name: ConnectionName): void {
  if (naming.opened) throw new Error(`the connection pool was built before it was named "${name}"`);
  naming.name = name;
}

/**
 * Where and under what name this process connects to `databaseUrl`. A
 * name in the URL goes when the process has its own: postgres.js takes it over
 * the option. The rest stays byte for byte, a list of hosts, which `URL` can't
 * parse, included.
 */
export function connectionTarget(databaseUrl: string): ConnectionTarget {
  naming.opened = true;
  if (naming.name === null) return { url: databaseUrl, connection: {} };
  const [base = "", ...rest] = databaseUrl.split("?");
  const kept = rest
    .join("?")
    .split("&")
    .filter((pair) => pair !== "" && !new URLSearchParams(pair).has("application_name"));
  return {
    url: kept.length === 0 ? base : `${base}?${kept.join("&")}`,
    connection: { application_name: naming.name },
  };
}

const CountRowsSchema = executeRowsSchema(z.object({ connections: z.coerce.number() }));

/**
 * How many connections a running `serve` holds on this database. A role reads
 * the names of its own sessions. Zero is no proof: a `serve` between
 * connections, or behind a pooler that hides the name, isn't seen.
 */
export async function countServeConnections(db: Database): Promise<number> {
  const [row] = CountRowsSchema.parse(
    await db.execute(sql`
      SELECT count(*) AS connections FROM pg_stat_activity
      WHERE datname = current_database() AND application_name = ${SERVE_CONNECTIONS}`),
  );
  return row?.connections ?? 0;
}
