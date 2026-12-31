import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import type { Sql } from "postgres";
import { single } from "../../db/helpers.js";
import type { Database, Transaction, Transactor } from "../../db/index.js";
import * as schema from "../../db/schemas.js";
import { transactor } from "../../db/transactor.js";
import { abortable } from "../../util/abortable.js";

/**
 * The advisory lock whose holder runs the database's one egress proxy
 * (design/skills-egress.md → Egress proxy → Proxy holder). Beside
 * `BOOTSTRAP_LOCK_KEY`, outside the int4 range `hashtext` keys occupy.
 */
export const EGRESS_PROXY_LOCK_KEY = 427_070_811_505;

/** Past this, the lock's connection counts as lost. */
const ANSWER_TIMEOUT_MS = 10_000;

export interface HeldProxyLock {
  /** Whether the lock is still this process's; false when that cannot be told. */
  held(): Promise<boolean>;
  /**
   * A transaction only the holder commits: it runs on the lock's own
   * connection, whose loss frees the lock and aborts it. Throws once the
   * lock is lost.
   */
  runInTx: Transactor;
  release(): Promise<void>;
}

export interface EgressProxyLock {
  /** The lock, or null while another process holds it. */
  tryTake(): Promise<HeldProxyLock | null>;
}

/**
 * The lock on a client of its own, which `connect` opens with one connection
 * that is never recycled: the lock lives and dies with that connection. The
 * client reconnects by itself, so each use asks for the lock, not for an
 * answer.
 */
export function egressProxyLock(connect: () => Sql): EgressProxyLock {
  return {
    tryTake: async () => {
      const session = connect();
      const release = () => session.end({ timeout: 1 });
      try {
        const { taken } = single(
          await answered(session<{ taken: boolean }[]>`
            SELECT pg_try_advisory_lock(${EGRESS_PROXY_LOCK_KEY}) AS taken`),
        );
        if (!taken) {
          await release();
          return null;
        }
      } catch (e) {
        await release();
        throw e;
      }
      const db = drizzle({ client: session, schema });
      const runInTx = transactor(db);
      return {
        held: () => answered(holds(db)).catch(() => false),
        runInTx: (use) =>
          answered(
            runInTx(async (tx) => {
              if (!(await holds(tx))) throw new Error("the egress proxy lock was lost");
              return use(tx);
            }),
          ),
        release,
      };
    },
  };
}

function answered<T>(work: Promise<T>): Promise<T> {
  return abortable(work, AbortSignal.timeout(ANSWER_TIMEOUT_MS));
}

async function holds(db: Database | Transaction): Promise<boolean> {
  const rows = await db
    .select({ pid: sql`pid` })
    .from(sql`pg_locks`)
    .where(
      and(
        eq(sql`locktype`, "advisory"),
        sql`granted`,
        sql`pid = pg_backend_pid()`,
        eq(sql`objsubid`, 1),
        eq(sql`((classid::bigint << 32) | objid::bigint)`, EGRESS_PROXY_LOCK_KEY),
      ),
    );
  return rows.length > 0;
}
