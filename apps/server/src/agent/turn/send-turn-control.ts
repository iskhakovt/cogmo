/**
 * The port that sends a turn's workflow its `turnControl` update
 * (design/turn-workflow.md → Controls), and the retry of a `phase` rejection
 * its senders share. The update goes to the turn's `execution_key`, the
 * workflow id, so it reaches the latest run across a continue-as-new.
 */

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
   * Past it the send ends `unreachable`. Minted with the update id and shared
   * by every resend, so it bounds the request, its resends and their waits.
   */
  deadline: Date;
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

/** Three retries at one second (design/turn-workflow.md → Controls). */
export const PHASE_RETRIES = { retries: 3, delayMs: 1_000 } as const;

/**
 * How long each sender waits for its request's answer, resends included
 * (design/turn-workflow.md → Controls).
 */
export const TURN_CONTROL_DEADLINES = {
  /** Inside `resumePausedTurn`'s 30 s attempt, which also reads the turn. */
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

/** gRPC's `UNAVAILABLE`: the connection can't reach the server. */
const GRPC_UNAVAILABLE = 14;

/**
 * Whether the update's calls ended at the deadline, or on a server the
 * connection can't reach. The client throws
 * `WorkflowUpdateRPCTimeoutOrCancelledError` for a call past its deadline and
 * wraps any other gRPC failure in a `ServiceError`.
 */
function isUnreachable(error: unknown): boolean {
  if (error instanceof WorkflowUpdateRPCTimeoutOrCancelledError) return true;
  return (
    error instanceof ServiceError &&
    isGrpcServiceError(error.cause) &&
    error.cause.code === GRPC_UNAVAILABLE
  );
}

/**
 * The port over a Temporal workflow client. The update's calls run under the
 * client's `withDeadline`: a worker's `NativeConnection` sends the deadline
 * as each call's timeout and ignores an abort signal. The validator rejects
 * with an `ApplicationFailure` whose type is the reason; the server answers
 * an update to a closed or unknown workflow with `NOT_FOUND`, which the
 * client throws as `WorkflowNotFoundError`. Anything else propagates.
 */
export function temporalTurnControl(
  client: Pick<WorkflowClient, "getHandle" | "withDeadline">,
): TurnControlPort {
  return {
    async send({ executionKey, updateId, request, deadline }) {
      try {
        const answer = await client.withDeadline(deadline, () =>
          client
            .getHandle(executionKey)
            .executeUpdate(turnControlUpdate, { args: [request], updateId }),
        );
        return ok({ kind: "answered", answer: TurnControlAnswerSchema.parse(answer) });
      } catch (error) {
        if (error instanceof WorkflowNotFoundError) return ok({ kind: "not_running" });
        if (
          error instanceof WorkflowUpdateFailedError &&
          error.cause instanceof ApplicationFailure
        ) {
          const reason = RejectionSchema.safeParse(error.cause.type);
          if (reason.success) return ok({ kind: "rejected", reason: reason.data });
        }
        if (isUnreachable(error)) return err({ kind: "unreachable" });
        throw error;
      }
    },
  };
}

/**
 * Send `args`, resending it under the same update id and deadline after a
 * `phase` rejection, up to `retry.retries` times `retry.delayMs` apart. A
 * `phase` rejection past them is returned.
 */
export async function sendTurnControl(
  deps: { turnControl: TurnControlPort; phaseRetry: PhaseRetry },
  args: TurnControlSend,
): Promise<Result<TurnControlSent, TurnControlUnreachable>> {
  let sent = await deps.turnControl.send(args);
  for (let retry = 0; retry < deps.phaseRetry.retries && isPhase(sent); retry++) {
    await deps.phaseRetry.wait(deps.phaseRetry.delayMs);
    sent = await deps.turnControl.send(args);
  }
  return sent;
}

function isPhase(sent: Result<TurnControlSent, TurnControlUnreachable>): boolean {
  return sent.isOk() && isMatching({ kind: "rejected", reason: "phase" }, sent.value);
}
