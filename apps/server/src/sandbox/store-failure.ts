import { DrizzleQueryError } from "drizzle-orm";

/** How far down the `cause` chain a driver's error is worth looking for. */
const MAX_CAUSE_DEPTH = 4;

/**
 * A five-character SQLSTATE, which every Postgres error carries: its class,
 * the first two characters, starts with a digit or is one of the four
 * lettered classes (`F0`, `HV`, `P0`, `XX`), so a five-letter errno code
 * such as `EPERM` is not one.
 */
const SQLSTATE = /^(?:[0-9][0-9A-Z]|F0|HV|P0|XX)[0-9A-Z]{3}$/;

/**
 * The connection failures raised under these codes: postgres-js's
 * `CONNECT_TIMEOUT` (its `CONNECTION_*` codes are matched by prefix), and
 * those of Node's sockets and resolver under it.
 */
const CONNECTION_CODES: ReadonlySet<string> = new Set([
  "CONNECT_TIMEOUT",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
]);

/**
 * Whether the store or its driver raised `cause`: a statement Drizzle sent
 * (`DrizzleQueryError`), or, on it or down its `cause` chain, an error
 * carrying a SQLSTATE or a connection failure's code, as a transaction's
 * own `begin` or `commit` raises it. A Node `ERR_*` code marks a
 * programmer error, never the store's.
 */
export function isStoreFailure(cause: unknown): boolean {
  let current: unknown = cause;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (current instanceof DrizzleQueryError) return true;
    if (typeof current !== "object" || current === null) return false;
    if ("code" in current && typeof current.code === "string" && isStoreCode(current.code)) {
      return true;
    }
    if (!("cause" in current)) return false;
    current = current.cause;
  }
  return false;
}

function isStoreCode(code: string): boolean {
  return SQLSTATE.test(code) || CONNECTION_CODES.has(code) || code.startsWith("CONNECTION_");
}
