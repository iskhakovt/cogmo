/**
 * Postgres driver-error narrowing.
 *
 * Postgres reports every failure as a five-character SQLSTATE, but the error
 * carrying it rarely reaches callers untouched. Drizzle wraps each statement
 * error in a `DrizzleQueryError` that sets only `query` / `params` / `cause`,
 * so the SQLSTATE sits one (or more) levels down the `cause` chain. The
 * statements postgres-js issues on its own — `begin`, `commit`, `rollback` —
 * skip that wrapper and surface the driver error with `code` at the top level.
 * Both shapes are live, so a SQLSTATE check walks the chain rather than
 * reading `err.code`.
 *
 * Pure infrastructure: this module knows driver and ORM error shapes and
 * nothing about the domain. It imports nothing, so `db/transactor.ts` — which
 * deliberately stays clear of `db/index.ts` and its eager connection — can
 * depend on it as freely as the domain stores do.
 */

/** How far down the `cause` chain the driver error is worth chasing. */
const MAX_CAUSE_DEPTH = 4;

/**
 * A Postgres driver error narrowed to one of the SQLSTATEs the caller asked
 * for. The constraint name arrives under two spellings: postgres-js maps
 * error field 110 to `constraint_name`, PGlite exposes it as `constraint`.
 * Both are optional — only the integrity-violation classes populate them.
 */
export interface PgError<C extends string = string> {
  code: C;
  constraint_name?: string;
  constraint?: string;
}

/**
 * Walk `err` and its `cause` chain looking for a Postgres error whose `code`
 * is one of `codes`. Returns the matched code alongside the constraint fields
 * so callers can discriminate on both; `null` when nothing in the chain
 * matches.
 */
export function findPgErrorByCode<C extends string>(
  err: unknown,
  codes: ReadonlyArray<C>,
): PgError<C> | null {
  let cur: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
    if (typeof cur !== "object" || cur === null) return null;
    if ("code" in cur) {
      const code = cur.code;
      // `find` rather than `includes` so the match carries `C`, not `string` —
      // the callers' literal unions survive without an assertion.
      const matched = codes.find((c) => c === code);
      if (matched !== undefined) return { code: matched, ...constraintFields(cur) };
    }
    if (!("cause" in cur)) return null;
    cur = cur.cause;
  }
  return null;
}

/** The constraint spellings `err` carries as strings. */
function constraintFields(err: object): Pick<PgError, "constraint_name" | "constraint"> {
  const constraintName = "constraint_name" in err ? err.constraint_name : undefined;
  const constraint = "constraint" in err ? err.constraint : undefined;
  return {
    ...(typeof constraintName === "string" && { constraint_name: constraintName }),
    ...(typeof constraint === "string" && { constraint }),
  };
}

/**
 * The constraint that rejected the write, whichever spelling the driver used.
 * `"unknown"` when neither field is populated — integrity violations always
 * carry one, so the fallback marks a driver shape we don't recognise.
 */
export function constraintNameOf(pg: PgError): string {
  return pg.constraint_name ?? pg.constraint ?? "unknown";
}

/**
 * What a log line may record of `err`. Drizzle's wrapper quotes the failed
 * statement and its bound parameters in its message, stack, `query` and
 * `params`, so a statement failure is reduced to its name, SQLSTATE and
 * constraint. Any other value is returned as it is.
 */
export function loggableDbError(err: unknown): unknown {
  if (typeof err !== "object" || err === null || !("query" in err) || !("params" in err)) {
    return err;
  }
  const name = err instanceof Error ? err.name : "Error";
  let cur: unknown = "cause" in err ? err.cause : undefined;
  for (let depth = 1; depth < MAX_CAUSE_DEPTH; depth++) {
    if (typeof cur !== "object" || cur === null) break;
    if ("code" in cur && typeof cur.code === "string") {
      return { name, code: cur.code, ...constraintFields(cur) };
    }
    cur = "cause" in cur ? cur.cause : undefined;
  }
  return { name };
}
