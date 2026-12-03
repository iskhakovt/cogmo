/** How an insert raced against its create's cut-off ended. */
export type InsertOutcome<T> =
  | { kind: "inserted"; row: T }
  | { kind: "failed"; cause: unknown }
  | { kind: "cut_off" };

/**
 * The insert's outcome, or the cut-off's, whichever comes first; the abort
 * listener goes with the race. `cutOff` has not aborted yet: the caller
 * answers a create already cut off without inserting.
 */
export async function raceCutOff<T>(
  inserting: Promise<T>,
  cutOff: AbortSignal,
): Promise<InsertOutcome<T>> {
  const settled = inserting.then(
    (row): InsertOutcome<T> => ({ kind: "inserted", row }),
    (cause: unknown): InsertOutcome<T> => ({ kind: "failed", cause }),
  );
  let onAbort = () => {};
  const passed = new Promise<InsertOutcome<T>>((resolve) => {
    onAbort = () => resolve({ kind: "cut_off" });
    cutOff.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([settled, passed]);
  } finally {
    cutOff.removeEventListener("abort", onAbort);
  }
}
