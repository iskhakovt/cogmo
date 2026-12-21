/**
 * One log line when an activity attempt starts and one when it ends, for every
 * activity the worker runs (design/turn-workflow.md → Operability). Placed
 * outside `scrubActivityFailures`, so the end line reads the scrubbed failure.
 *
 * A line holds ids, kinds, counts and durations only. An activity's arguments
 * reach it only through the keys an `AttemptKeyExtractor` picks, each kept only
 * when its value has its key's type; a result only as its `kind`, a failure
 * only as its type, and a kind or type that isn't a snake-case word reads
 * `other`.
 *
 * Logging never changes how an attempt runs: whatever the extractor, the
 * result's inspection or the logger throws, the activity runs once, its result
 * is returned and its error rethrown unchanged.
 */

import type { Context } from "@temporalio/activity";
import { ApplicationFailure } from "@temporalio/common";
import type { ActivityInterceptorsFactory } from "@temporalio/worker";
import type { Logger } from "pino";
import * as R from "remeda";
import { match, P } from "ts-pattern";
import { z } from "zod";
import { UuidSchema } from "../util/uuid.js";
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

const Count = z.int().nonnegative();

/** The only keys an extractor's answer contributes, each with the type its value must have. */
const KEY_SCHEMAS = {
  turnId: UuidSchema,
  conversationId: UuidSchema,
  generation: Count,
  iteration: Count,
  position: Count,
  lease: Count,
} as const satisfies Record<keyof AttemptKeys, z.ZodType>;

/**
 * A result's `kind` and a failure's type are discriminants written in code, and the worker holds no
 * closed list of every activity's, so this filter limits a value's shape, not its content.
 */
const KIND = /^[a-z][a-z_]{0,63}$/;

type Fields = Record<string, unknown>;

export function logActivityAttempts(
  logger: Logger,
  keysOf?: AttemptKeyExtractor,
): ActivityInterceptorsFactory {
  return (ctx) => ({
    inbound: {
      execute: async (input, next) => {
        const fields = { ...total(() => idsOf(ctx), {}), ...keyFields(keysOf, ctx, input.args) };
        write(logger, fields, "activity attempt started");
        const startedAt = performance.now();
        const ended = (settlement: Fields): void =>
          write(
            logger,
            {
              ...fields,
              ...settlement,
              ...total(() => cancellationFields(ctx), {}),
              durationMs: Math.round(performance.now() - startedAt),
              // Present only for an activity whose work runs inside `heartbeating`.
              ...total(() => beatRecordOf(ctx), undefined),
            },
            "activity attempt ended",
          );
        let result: unknown;
        try {
          result = await next(input);
        } catch (error) {
          ended({ settled: "failed", ...total(() => failureOf(error), { failureType: "other" }) });
          throw error;
        }
        const outcome = total(() => outcomeOf(result), "other");
        ended({ settled: "returned", ...(outcome !== undefined && { outcome }) });
        return result;
      },
    },
  });
}

/** `build`'s value, or `fallback` when it throws: a line's fields never stop its activity. */
function total<T>(build: () => T, fallback: T): T {
  try {
    return build();
  } catch {
    return fallback;
  }
}

/** Writes a line; a logger that throws loses the line and nothing else. */
function write(logger: Logger, fields: Fields, msg: string): void {
  try {
    logger.info(fields, msg);
  } catch {
    // The logger is the only channel a failed write could be reported on.
  }
}

function idsOf(ctx: Context): Fields {
  const { activityId, activityType, attempt, workflowExecution } = ctx.info;
  return {
    activityType,
    activityId,
    attempt,
    workflowId: workflowExecution?.workflowId,
    runId: workflowExecution?.runId,
  };
}

/** The extractor's keys whose values have their key's type; a throw reads as the `keys` marker. */
function keyFields(
  keysOf: AttemptKeyExtractor | undefined,
  ctx: Context,
  args: ReadonlyArray<unknown>,
): Fields {
  if (keysOf === undefined) return {};
  return total<Fields>(
    () => {
      const { activityType, attempt } = ctx.info;
      const answer = keysOf({ activityType, attempt, args });
      return R.pipe(
        R.keys(KEY_SCHEMAS),
        R.flatMap((name) => {
          const parsed = KEY_SCHEMAS[name].safeParse(answer[name]);
          return parsed.success ? [[name, parsed.data] as const] : [];
        }),
        R.fromEntries(),
      );
    },
    { keys: "extractor_failed" },
  );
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

function cancellationFields(ctx: Context): { cancellation?: Cancellation } {
  return ctx.cancellationSignal.aborted ? { cancellation: cancellationOf(ctx) } : {};
}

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
