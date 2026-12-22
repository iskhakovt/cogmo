/**
 * The port that sends a turn's workflow its `turnControl` update
 * (design/turn-workflow.md → Controls), and the retry of a `phase` rejection
 * its senders share. The update goes to the turn's `execution_key`, the
 * workflow id, so it reaches the latest run across a continue-as-new.
 */

import { performance } from "node:perf_hooks";
import {
  isGrpcServiceError,
  ServiceError,
  type WorkflowClient,
  WorkflowNotFoundError,
  WorkflowUpdateFailedError,
  WorkflowUpdateRPCTimeoutOrCancelledError,
} from "@temporalio/client";
import { ApplicationFailure } from "@temporalio/common";
import { err, ok, type Result } from "neverthrow";
import { isMatching } from "ts-pattern";
import { z } from "zod";
import { logger } from "../../logger.js";
import { loggableError } from "../../util/loggable-error.js";
import {
  TURN_CONTROL_REJECTIONS,
  TURN_CONTROL_SUPERSEDED_BY,
  type TurnControlAnswer,
  type TurnControlRejection,
  type TurnControlRequest,
  type TurnControlUnreachable,
  turnControlUpdate,
} from "../handle-message/turn-control.js";

/** One `turnControl` to send. */
export interface TurnControlSend {
  /** The turn's `execution_key`: its workflow's id. */
  executionKey: string;
  /**
   * Minted once per request, before the first send, and reused by every
   * retry, so the run answers a resent update once.
   */
  updateId: string;
  request: TurnControlRequest;
  /**
   * The request's one deadline, started before its read and shared by every
   * resend, so it bounds the read, the sends and their waits.
   */
  deadline: Deadline;
}

/**
 * `answered`: the run accepted the request and `decide` answered it.
 * `rejected`: the validator refused it, with its reason. `not_running`: no
 * running workflow has the id, because it closed or never ran.
 */
export type TurnControlSent =
  | { kind: "answered"; answer: TurnControlAnswer }
  | { kind: "rejected"; reason: TurnControlRejection }
  | { kind: "not_running" };

export interface TurnControlPort {
  /**
   * What the workflow made of the request, or `unreachable`. Throws only on
   * a bug: an answer or a failure outside the contract.
   */
  send(args: TurnControlSend): Promise<Result<TurnControlSent, TurnControlUnreachable>>;
}

/** How a `phase` rejection is retried: the run is pausing, closing or continuing as new. */
export interface PhaseRetry {
  retries: number;
  delayMs: number;
  wait: (ms: number) => Promise<void>;
}

/**
 * One request's deadline, the only source of whether it has passed. It
 * latches: once expired, always expired.
 */
export interface Deadline {
  expired(): boolean;
  /** Milliseconds left; 0 once expired. */
  left(): number;
  /** Aborts when the deadline passes. */
  readonly signal: AbortSignal;
}

/** Starts a request's deadline. */
export interface DeadlineTimer {
  start(ms: number): Deadline;
}

/** A monotonic clock in milliseconds and a way to call `fire` after `ms` on it. */
export interface MonotonicClock {
  now(): number;
  schedule(fire: () => void, ms: number): void;
}

/**
 * Deadlines on `clock`: each expires when its scheduled call fires or when
 * a read finds the clock past its end, whichever comes first.
 */
export function deadlineTimer(clock: MonotonicClock): DeadlineTimer {
  return {
    start(ms) {
      const end = clock.now() + ms;
      const expiry = new AbortController();
      clock.schedule(() => expiry.abort(), ms);
      // One clock sample per read decides both the latch and the time left.
      function left(): number {
        if (expiry.signal.aborted) return 0;
        const remaining = end - clock.now();
        if (remaining > 0) return remaining;
        expiry.abort();
        return 0;
      }
      return { expired: () => left() === 0, left, signal: expiry.signal };
    },
  };
}

/**
 * Deadlines on the process's monotonic clock, which a wall-clock step
 * doesn't move. The timer is unref'd, so it holds no process open.
 */
export function systemTimer(): DeadlineTimer {
  return deadlineTimer({
    now: () => performance.now(),
    schedule: (fire, ms) => {
      setTimeout(fire, ms).unref();
    },
  });
}

/** Three retries at one second (design/turn-workflow.md → Controls). */
export const PHASE_RETRIES = { retries: 3, delayMs: 1_000 } as const;

/**
 * How long each sender waits for its request's answer, resends included
 * (design/turn-workflow.md → Controls).
 */
export const TURN_CONTROL_DEADLINES = {
  /** Inside `resumePausedTurn`'s 30 s attempt, the turn's read included. */
  activityMs: 20_000,
  /** An abandon during a model call waits for its cancellation or 15 s heartbeat timeout. */
  cliMs: 60_000,
} as const;

const TurnControlAnswerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("resumed") }).strict(),
  z.object({ kind: z.literal("abandoned") }).strict(),
  z.object({ kind: z.literal("superseded"), by: z.enum(TURN_CONTROL_SUPERSEDED_BY) }).strict(),
]) satisfies z.ZodType<TurnControlAnswer>;

const RejectionSchema = z.enum(TURN_CONTROL_REJECTIONS);

/**
 * gRPC's `UNAVAILABLE`, a server the connection can't reach, and
 * `RESOURCE_EXHAUSTED`, the server's rate limit or update capacity.
 */
const UNREACHABLE_CODES: ReadonlySet<number> = new Set([14, 8]);

function unreachable(): Result<never, TurnControlUnreachable> {
  return err({ kind: "unreachable" });
}

/**
 * Whether the update's calls ended at an RPC's deadline, on a server the
 * connection can't reach, or on a server refusing for load. The client
 * throws `WorkflowUpdateRPCTimeoutOrCancelledError` for a call past its
 * deadline and wraps any other gRPC failure in a `ServiceError`.
 */
function isUnreachable(error: unknown): boolean {
  if (error instanceof WorkflowUpdateRPCTimeoutOrCancelledError) return true;
  return (
    error instanceof ServiceError &&
    isGrpcServiceError(error.cause) &&
    UNREACHABLE_CODES.has(error.cause.code)
  );
}

/**
 * The port over a Temporal workflow client. The send's `Deadline` decides:
 * the call runs `withinDeadline`, and a send past it is `unreachable`. A
 * worker's `NativeConnection` sends a `withDeadline` deadline as each RPC's
 * timeout, which its own retries reapply, and ignores an abort signal, so
 * the time left passed to `withDeadline` only bounds each RPC. The validator
 * rejects with an `ApplicationFailure` whose type is the reason; the server
 * answers an update to a closed or unknown workflow with `NOT_FOUND`, which
 * the client throws as `WorkflowNotFoundError`. Anything else propagates.
 */
export function temporalTurnControl(
  client: Pick<WorkflowClient, "getHandle" | "withDeadline">,
): TurnControlPort {
  async function call({
    executionKey,
    updateId,
    request,
    deadline,
  }: TurnControlSend): Promise<Result<TurnControlSent, TurnControlUnreachable>> {
    // Read once, just before the send: no time left sends nothing.
    const left = deadline.left();
    if (left <= 0) return unreachable();
    try {
      // Each RPC's bound, as the client takes it; `deadline` alone decides expiry.
      const answer = await client.withDeadline(new Date(Date.now() + left), () =>
        client
          .getHandle(executionKey)
          .executeUpdate(turnControlUpdate, { args: [request], updateId }),
      );
      return ok({ kind: "answered", answer: TurnControlAnswerSchema.parse(answer) });
    } catch (error) {
      if (error instanceof WorkflowNotFoundError) return ok({ kind: "not_running" });
      if (error instanceof WorkflowUpdateFailedError && error.cause instanceof ApplicationFailure) {
        const reason = RejectionSchema.safeParse(error.cause.type);
        if (reason.success) return ok({ kind: "rejected", reason: reason.data });
      }
      if (isUnreachable(error)) return unreachable();
      throw error;
    }
  }

  return {
    send: (args) =>
      withinDeadline(
        args.deadline,
        () => call(args),
        (error) =>
          logger.warn(
            {
              executionKey: args.executionKey,
              updateId: args.updateId,
              errorName: errorName(error),
            },
            "turn control call failed after its deadline",
          ),
      ),
  };
}

/**
 * `work`'s result, or `unreachable` if `deadline` passes first; a deadline
 * already passed runs nothing. The deadline bounds the wait, not the
 * result: one that settles is taken, even as the clock reaches the end, since
 * an answer in hand says what the workflow did. Once the deadline has won,
 * nothing awaits `work`: its result is dropped and its failure goes to
 * `onLateFailure`. A failure before then propagates.
 */
export async function withinDeadline<T>(
  deadline: Deadline,
  work: () => Promise<Result<T, TurnControlUnreachable>>,
  onLateFailure: (error: unknown) => void,
): Promise<Result<T, TurnControlUnreachable>> {
  // Listening before `work` starts: a read inside it that latches the
  // deadline aborts the signal synchronously.
  const expiry = Promise.withResolvers<Result<never, TurnControlUnreachable>>();
  const onExpiry = () => expiry.resolve(unreachable());
  deadline.signal.addEventListener("abort", onExpiry, { once: true });
  try {
    if (deadline.expired()) return unreachable();
    const worked = work();
    worked.catch((error: unknown) => {
      if (deadline.expired()) onLateFailure(error);
    });
    return await Promise.race([worked, expiry.promise]);
  } finally {
    deadline.signal.removeEventListener("abort", onExpiry);
  }
}

/** An error's class, or a platform error's own name, never its message, which can carry request content. */
export function errorName(error: unknown): string {
  return loggableError(error).name;
}

/**
 * Send `args`, resending it under the same update id and deadline after a
 * `phase` rejection, up to `retry.retries` times `retry.delayMs` apart. A
 * `phase` rejection past them is returned; one whose wait would reach the
 * deadline is `unreachable`, with nothing more sent.
 */
export async function sendTurnControl(
  deps: { turnControl: TurnControlPort; phaseRetry: PhaseRetry },
  args: TurnControlSend,
): Promise<Result<TurnControlSent, TurnControlUnreachable>> {
  let sent = await deps.turnControl.send(args);
  for (let retry = 0; retry < deps.phaseRetry.retries && isPhase(sent); retry++) {
    if (args.deadline.left() <= deps.phaseRetry.delayMs) return unreachable();
    await deps.phaseRetry.wait(deps.phaseRetry.delayMs);
    sent = await deps.turnControl.send(args);
  }
  return sent;
}

function isPhase(sent: Result<TurnControlSent, TurnControlUnreachable>): boolean {
  return sent.isOk() && isMatching({ kind: "rejected", reason: "phase" }, sent.value);
}
