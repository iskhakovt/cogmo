/**
 * Registers a `Result`-returning use case as an activity
 * (design/orchestration-temporal.md → Errors). The `Result` converts here,
 * once: an outcome the workflow branches on is the return value, and a
 * failure is an `ApplicationFailure` whose type is the error's `kind` and
 * whose first detail is the error itself. A throw out of the use case is a
 * bug and passes through untyped.
 */

import { ApplicationFailure } from "@temporalio/common";
import type { Result } from "neverthrow";

/** How an error kind leaves the activity. */
export type Disposition = "outcome" | "retryable" | "non_retryable";

/** What a wrapped activity returns: a neverthrow `Result` doesn't serialize. */
export type ActivityOutcome<T, E> = { ok: true; value: T } | { ok: false; error: E };

type OutcomeKinds<M> = { [K in keyof M]: M[K] extends "outcome" ? K : never }[keyof M];

export function resultActivity<
  A extends unknown[],
  T,
  E extends { kind: string },
  const M extends Record<E["kind"], Disposition>,
>(
  useCase: (...args: A) => Promise<Result<T, E>>,
  dispositions: M,
): (...args: A) => Promise<ActivityOutcome<T, Extract<E, { kind: OutcomeKinds<M> }>>> {
  const table: Readonly<Record<string, Disposition>> = dispositions;
  const isOutcome = (error: E): error is Extract<E, { kind: OutcomeKinds<M> }> =>
    table[error.kind] === "outcome";
  return async (...args) => {
    const result = await useCase(...args);
    if (result.isOk()) return { ok: true, value: result.value };
    const error = result.error;
    if (isOutcome(error)) return { ok: false, error };
    throw ApplicationFailure.create({
      type: error.kind,
      message: error.kind,
      nonRetryable: table[error.kind] === "non_retryable",
      details: [error],
    });
  };
}
