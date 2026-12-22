import { loggableDbError } from "../db/pg-errors.js";

/**
 * What a log line may record of a channel send that failed: the error's name,
 * and its code when it has one. A channel library's error holds the request it
 * failed on, the message text included (grammY's `GrammyError.payload`), so
 * the error itself is never logged. The code is the channel API's numeric
 * `error_code`, or the SQLSTATE and constraint of a send that failed on a
 * statement.
 */
export function loggableSendError(error: unknown): unknown {
  const db = loggableDbError(error);
  if (db !== error) return db;
  const name = error instanceof Error ? error.name : typeof error;
  if (typeof error !== "object" || error === null || !("error_code" in error)) return { name };
  return typeof error.error_code === "number" ? { name, code: error.error_code } : { name };
}
