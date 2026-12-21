/**
 * The port that sends a turn's workflow its `turnControl` update
 * (design/turn-workflow.md → Controls), and the retry of a `phase` rejection
 * its senders share. The update goes to the turn's `execution_key`, the
 * workflow id, so it reaches the latest run across a continue-as-new.
 */

import {
  type WorkflowClient,
  WorkflowNotFoundError,
  WorkflowUpdateFailedError,
} from "@temporalio/client";
import { ApplicationFailure } from "@temporalio/common";
import { isMatching } from "ts-pattern";
import { z } from "zod";
import {
  TURN_CONTROL_REJECTIONS,
  type TurnControlAnswer,
  type TurnControlRejection,
  type TurnControlRequest,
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
  /** Throws on a transport failure or an answer outside the contract, both retried by the caller. */
  send(args: TurnControlSend): Promise<TurnControlSent>;
}

/** How a `phase` rejection is retried: the run is closing or continuing as new. */
export interface PhaseRetry {
  retries: number;
  delayMs: number;
  wait: (ms: number) => Promise<void>;
}

/** Three retries at one second (design/turn-workflow.md → Controls). */
export const PHASE_RETRIES = { retries: 3, delayMs: 1_000 } as const;

const TurnControlAnswerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("resumed") }).strict(),
  z.object({ kind: z.literal("abandoned") }).strict(),
  z
    .object({
      kind: z.literal("superseded"),
      by: z.enum(["deadline", "abandon", "completed", "failed"]),
    })
    .strict(),
]) satisfies z.ZodType<TurnControlAnswer>;

const RejectionSchema = z.enum(TURN_CONTROL_REJECTIONS);

/**
 * The port over a Temporal workflow client. The validator rejects with an
 * `ApplicationFailure` whose type is the reason; the server answers an update
 * to a closed or unknown workflow with `NOT_FOUND`, which the client throws
 * as `WorkflowNotFoundError`. Anything else propagates.
 */
export function temporalTurnControl(client: Pick<WorkflowClient, "getHandle">): TurnControlPort {
  return {
    async send({ executionKey, updateId, request }) {
      try {
        const answer = await client
          .getHandle(executionKey)
          .executeUpdate(turnControlUpdate, { args: [request], updateId });
        return { kind: "answered", answer: TurnControlAnswerSchema.parse(answer) };
      } catch (error) {
        if (error instanceof WorkflowNotFoundError) return { kind: "not_running" };
        if (
          error instanceof WorkflowUpdateFailedError &&
          error.cause instanceof ApplicationFailure
        ) {
          const reason = RejectionSchema.safeParse(error.cause.type);
          if (reason.success) return { kind: "rejected", reason: reason.data };
        }
        throw error;
      }
    },
  };
}

/**
 * Send `args`, resending it under the same update id after a `phase`
 * rejection, up to `retry.retries` times `retry.delayMs` apart. A `phase`
 * rejection past them is returned.
 */
export async function sendTurnControl(
  deps: { turnControl: TurnControlPort; phaseRetry: PhaseRetry },
  args: TurnControlSend,
): Promise<TurnControlSent> {
  let sent = await deps.turnControl.send(args);
  for (let retry = 0; retry < deps.phaseRetry.retries && isPhase(sent); retry++) {
    await deps.phaseRetry.wait(deps.phaseRetry.delayMs);
    sent = await deps.turnControl.send(args);
  }
  return sent;
}

const isPhase = isMatching({ kind: "rejected", reason: "phase" });
