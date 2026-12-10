import type { Sql } from "postgres";

/**
 * Advisory lock key serializing schema migration and default seeding across
 * processes. "cogmo" in ASCII, outside the int4 range `hashtext` keys occupy.
 */
export const BOOTSTRAP_LOCK_KEY = 427_070_811_503;

/** Runs `fn` holding the bootstrap lock. */
export type BootstrapLock = <T>(fn: () => Promise<T>) => Promise<T>;

/**
 * The bootstrap lock on `sql`, so concurrent `cogmo serve`, `cogmo seed` and
 * `cogmo setup` runs migrate and seed one at a time, and `pnpm db:migrate`
 * (`scripts/migrate.ts`) migrates in turn with them. Every read-then-insert
 * inside `fn` then sees the previous holder's rows.
 *
 * Session-level, on a reserved connection, taken before `fn` opens a
 * transaction (`.agents/rules/store-pattern.md`). `fn` runs on the pool's
 * other connections, so `sql` needs at least two; a smaller pool throws here.
 */
export function bootstrapLock(sql: Sql): BootstrapLock {
  // Typed `number`, but postgres-js yields NaN for a `?max=` or `PGMAX` that
  // isn't numeric, `false` for one of `false` or `disable`, and whatever an
  // options object it doesn't parse carries. Its pool compares connection
  // counts against `max` as a number, so a numeric `max` opens its value
  // rounded up and anything else none.
  const max: unknown = sql.options.max;
  const requested = Number(max);
  const opens = Number.isNaN(requested) ? 0 : Math.max(0, Math.ceil(requested));
  if (opens < 2) {
    throw new Error(
      `the bootstrap lock needs a connection pool of at least 2, but max=${String(max)} ` +
        `opens ${opens}; set \`max\` to 2 or more, or leave it unset for the default of 10`,
    );
  }
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    const session = await sql.reserve();
    try {
      await session`SELECT pg_advisory_lock(${BOOTSTRAP_LOCK_KEY})`;
      try {
        return await fn();
      } finally {
        await session`SELECT pg_advisory_unlock(${BOOTSTRAP_LOCK_KEY})`;
      }
    } finally {
      session.release();
    }
  };
}
