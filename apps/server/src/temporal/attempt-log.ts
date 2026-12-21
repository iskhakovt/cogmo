/**
 * One log line when an activity attempt starts and one when it ends, for every
 * activity the worker runs (design/turn-workflow.md → Operability). Placed
 * outside `scrubActivityFailures`, so the end line reads the scrubbed failure.
 *
 * A line holds ids, kinds, counts and durations only. An activity's arguments
 * reach it only through the keys an `AttemptKeyExtractor` picks, a result only
 * as its `kind`, a failure only as its type, and a kind or type that isn't a
 * snake-case word reads `other`.
 */

import type { Context } from "@temporalio/activity";
import { ApplicationFailure } from "@temporalio/common";
import type { ActivityInterceptorsFactory } from "@temporalio/worker";
import type { Logger } from "pino";
import * as R from "remeda";
import { match, P } from "ts-pattern";
import { beatRecordOf } from "./heartbeat.js";

/**
 * The domain keys an attempt's lines carry, each only where its activity's arguments hold it.
 *
 * @public The turn's `turnAttemptKeys` returns it from build step 5.
 */
export interface AttemptKeys {
  turnId?: string;
  conversationId?: string;
  generation?: number;
  iteration?: number;
  position?: number;
  lease?: number;
}

/** Picks an attempt's domain keys from its activity's arguments; `src/temporal/` reads none itself. */
export type AttemptKeyExtractor = (attempt: {
  activityType: string;
  attempt: number;
  args: ReadonlyArray<unknown>;
}) => AttemptKeys;

/** What the worker observed of an attempt's cancellation, the first of its flags in this order. */
type Cancellation =
  "timed_out" | "worker_shutdown" | "reset" | "paused" | "cancelled" | "not_found" | "unknown";

/** The only keys an extractor's answer contributes, whatever else it holds. */
const KEY_NAMES = [
  "turnId",
  "conversationId",
  "generation",
  "iteration",
  "position",
  "lease",
] as const satisfies ReadonlyArray<keyof AttemptKeys>;

const KIND = /^[a-z][a-z_]{0,63}$/;

export function logActivityAttempts(
  logger: Logger,
  keysOf?: AttemptKeyExtractor,
): ActivityInterceptorsFactory {
  return (ctx) => ({
    inbound: {
      execute: async (input, next) => {
        const { activityId, activityType, attempt, workflowExecution } = ctx.info;
        const fields = {
          activityType,
          activityId,
          attempt,
          workflowId: workflowExecution?.workflowId,
          runId: workflowExecution?.runId,
          ...(keysOf && R.pick(keysOf({ activityType, attempt, args: input.args }), KEY_NAMES)),
        };
        logger.info(fields, "activity attempt started");
        const startedAt = performance.now();
        const ended = (settlement: Record<string, unknown>): void => {
          const beats = beatRecordOf(ctx);
          logger.info(
            {
              ...fields,
              ...settlement,
              ...(ctx.cancellationSignal.aborted && { cancellation: cancellationOf(ctx) }),
              durationMs: Math.round(performance.now() - startedAt),
              ...(beats !== undefined && beats),
            },
            "activity attempt ended",
          );
        };
        try {
          const result = await next(input);
          const outcome = outcomeOf(result);
          ended({ settled: "returned", ...(outcome !== undefined && { outcome }) });
          return result;
        } catch (error) {
          ended({ settled: "failed", ...failureOf(error) });
          throw error;
        }
      },
    },
  });
}

/** `Context.cancellationDetails`' flags in precedence order, each with the value it reads as. */
const CANCELLATION_FLAGS = [
  ["timedOut", "timed_out"],
  ["workerShutdown", "worker_shutdown"],
  ["reset", "reset"],
  ["paused", "paused"],
  ["cancelRequested", "cancelled"],
  ["notFound", "not_found"],
] as const satisfies ReadonlyArray<
  readonly [keyof NonNullable<Context["cancellationDetails"]>, Cancellation]
>;

function cancellationOf(ctx: Context): Cancellation {
  const details = ctx.cancellationDetails;
  if (details === undefined) return "unknown";
  return CANCELLATION_FLAGS.find(([flag]) => details[flag])?.[1] ?? "unknown";
}

/** A result's kind, unwrapping `resultActivity`'s `{ ok, value }` and `{ ok, error }`. */
function outcomeOf(result: unknown): string | undefined {
  const kind = match(result)
    .with({ ok: true, value: { kind: P.select() } }, (k) => k)
    .with({ ok: false, error: { kind: P.select() } }, (k) => k)
    .with({ ok: P.boolean }, () => undefined)
    .with({ kind: P.select() }, (k) => k)
    .otherwise(() => undefined);
  return kind === undefined ? undefined : asKind(kind);
}

/** The scrubbed failure's type and retry flag; any other throw reads `other`, with no flag. */
function failureOf(error: unknown): { failureType: string; retryable?: boolean } {
  if (!(error instanceof ApplicationFailure)) return { failureType: "other" };
  return { failureType: asKind(error.type), retryable: !error.nonRetryable };
}

function asKind(value: unknown): string {
  return typeof value === "string" && KIND.test(value) ? value : "other";
}
