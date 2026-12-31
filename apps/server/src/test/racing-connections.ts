/**
 * Two transactions racing on a real Postgres, for the integration tier:
 * PGlite has one connection, so the unit tier can't hold one open while
 * another waits on it.
 */

import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { expect, vi } from "vitest";
import * as schema from "../db/schemas.js";
import { type Transactor, transactor } from "../db/transactor.js";
import { expectDefined } from "./assertions.js";

export type RacingConnections = Awaited<ReturnType<typeof openRacingConnections>>;

export async function openRacingConnections(databaseUrl: string) {
  // One backend per client, so the loser's transaction runs on the pid polled below.
  const winnerSql = postgres(databaseUrl, { max: 1 });
  const loserSql = postgres(databaseUrl, { max: 1 });
  const observerSql = postgres(databaseUrl, { max: 1 });
  const [row] = await loserSql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  const loserPid = expectDefined(row, "loser pid").pid;

  /**
   * The winner runs in a transaction it commits once the loser, run through
   * the transactor, waits on a lock.
   */
  async function race<W, L>(
    winner: (runInTx: Transactor) => Promise<W>,
    loser: (runInTx: Transactor) => Promise<L>,
  ) {
    let attempts = 0;
    const counted: Transactor = (cb) =>
      transactor(drizzle(loserSql, { schema }))((t) => {
        attempts += 1;
        return cb(t);
      });
    const { won, outcome } = await drizzle(winnerSql, { schema }).transaction(
      async (trx) => {
        const won = await winner((cb) => cb(trx));
        let settled = false;
        const outcome = loser(counted)
          .then(
            (value) => ({ kind: "fulfilled" as const, value }),
            (error: unknown) => ({ kind: "rejected" as const, error }),
          )
          .finally(() => {
            settled = true;
          });
        await vi.waitFor(
          async () => {
            // A loser that waits for nothing has decided on its stale snapshot; its verdict shows it.
            if (settled) return;
            const [activity] = await observerSql<{ wait: string | null }[]>`
              SELECT wait_event_type AS wait FROM pg_stat_activity WHERE pid = ${loserPid}`;
            expect(activity?.wait).toBe("Lock");
          },
          { timeout: 5_000, interval: 10 },
        );
        return { won, outcome };
      },
      { isolationLevel: "repeatable read" },
    );
    return { won, lost: await outcome, attempts };
  }

  return {
    observer: transactor(drizzle(observerSql, { schema })),
    race,
    close: async () => {
      await Promise.all([winnerSql.end(), loserSql.end(), observerSql.end()]);
    },
  };
}
