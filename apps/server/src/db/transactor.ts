import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { Result } from "neverthrow";
import { withRetry } from "../util/with-retry.js";
import { findPgErrorByCode } from "./pg-errors.js";
import type * as schema from "./schemas.js";

/**
 * Driver-agnostic database type — works with postgres-js, PGlite, or any
 * PG driver. Defined here (separate from the eager `db` instance in
 * `./index.js`) so consumers that need only the type — or the
 * `Transactor` / `transactor()` helper — can import without triggering
 * the connection-and-env side effects of `./index.js`. The minimal
 * entrypoints (`seed`, `setup/*`) read `DATABASE_URL` directly from
 * `process.env` and rely on this contract.
 */
export type Database = PgDatabase<PgQueryResultHKT, typeof schema>;

/**
 * The transaction handle Drizzle hands back inside `db.transaction(cb)`.
 * Inferred from the `Database` type so it tracks driver / schema changes
 * automatically — stores never have to know the concrete `PgTransaction`
 * generic.
 */
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * Runs a callback inside a transaction. Stores accept a `Transactor`
 * instead of a full `Database` so non-transactional access becomes
 * unrepresentable — the store's field is a function, not a connection,
 * and every read or write has to go through `tx`. Narrows the
 * dependency surface stores can reach for and enforces the project's
 * "all DB operations use transactions" rule at the type level.
 */
export type Transactor = <T>(callback: (tx: Transaction) => Promise<T>) => Promise<T>;

/**
 * Adapter from a `Database` to a `Transactor`. Wraps each call in
 * `db.transaction(cb, { isolationLevel: "repeatable read" })` so every
 * tx gets snapshot isolation by default. `withRetry` handles the rare
 * `40001 serialization_failure` — 3 attempts total with jittered
 * exponential backoff (≈5 ms → 20 ms). Non-40001 errors propagate
 * immediately via `shouldRetry` (which preserves the caller's error
 * type, unlike `AbortError`). Worst-case added latency under ~50 ms,
 * well below Inngest's per-step overhead, so the inner retries are
 * effectively free for genuinely transient snapshot staleness;
 * persistent conflicts surface to Inngest's step-level retry budget. The
 * retry is `essential`: `RETRY_DISABLED` in tests leaves it on, since it is
 * how concurrent writers resolve, not a transient failure being masked.
 * A retried attempt is logged by its error name and SQLSTATE.
 *
 * Re-execution hazard: the `cb` may run up to 3 times on 40001. DB
 * work is safe — the failed attempt's tx rolls back — but anything
 * the callback does OUTSIDE the tx (logger calls, event emits,
 * metric increments) will fire per attempt. Keep `runInTx` callbacks
 * side-effect-free outside the tx.
 */
export function transactor(db: Database): Transactor {
  return <T>(cb: (tx: Transaction) => Promise<T>): Promise<T> =>
    withRetry(() => db.transaction(cb, { isolationLevel: "repeatable read" }), {
      retries: 2, // 3 attempts total
      minTimeoutMs: 5,
      maxTimeoutMs: 50,
      shouldRetry: isSerializationFailure,
      context: "tx-serialization-retry",
      // Drizzle's message quotes the statement's bound parameters.
      describeError: (error) => ({ name: error.name, code: "40001" }),
      essential: true,
    });
}

/** Thrown through the transaction to roll it back; never escapes `commitIfOk`. */
const ROLLBACK = new Error("commitIfOk: rollback on Err");

/**
 * Run `fn` in a transaction that commits only when it returns `Ok`: an `Err`
 * rolls the work back and is returned as is, a throw rolls back and
 * propagates. `runInTx` is any `Transactor`, so this covers a top-level
 * transaction and, given `(cb) => tx.transaction(cb)`, a savepoint.
 */
export async function commitIfOk<T, E>(
  runInTx: Transactor,
  fn: (tx: Transaction) => Promise<Result<T, E>>,
): Promise<Result<T, E>> {
  let failed: Result<T, E> | undefined;
  try {
    return await runInTx(async (tx) => {
      const result = await fn(tx);
      if (result.isErr()) {
        failed = result;
        throw ROLLBACK;
      }
      return result;
    });
  } catch (e) {
    if (e === ROLLBACK && failed !== undefined) return failed;
    throw e;
  }
}

/**
 * Postgres's `serialization_failure` SQLSTATE — what a REPEATABLE READ or
 * SERIALIZABLE tx raises when a concurrent commit invalidated its snapshot.
 */
const SERIALIZATION_FAILURE_CODES = ["40001"] as const;

/**
 * True when a serialization failure appears anywhere in the error's `cause`
 * chain. Under REPEATABLE READ the conflict is raised by the conflicting
 * statement, and Drizzle wraps every statement error in a `DrizzleQueryError`
 * that carries the driver error on `cause` — so the SQLSTATE is one level
 * down, not on the thrown error itself. See `findPgErrorByCode`.
 */
function isSerializationFailure(err: unknown): boolean {
  return findPgErrorByCode(err, SERIALIZATION_FAILURE_CODES) !== null;
}
