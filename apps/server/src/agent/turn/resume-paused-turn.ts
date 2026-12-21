/**
 * `resumePausedTurn`, the activity of `resume-paused-turn`
 * (design/turn-workflow.md → Pauses): `/repair`'s `turn/resume.requested`
 * sent to the turn's workflow as `turnControl { resume_now, generation }`,
 * with the event id as the update id, so a retried attempt or a redelivered
 * event is answered once per run, and the generation check refuses a request
 * whose pause has ended. A `phase` rejection is resent before the verdict,
 * and `unreachable` fails the attempt for the activity's retry.
 */

import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { resultActivity } from "../../temporal/activity.js";
import type {
  ResumePausedTurnActivities,
  ResumePausedTurnArgs,
  ResumePausedTurnVerdict,
} from "../handle-message/turn-activities.js";
import type { TurnControlUnreachable } from "../handle-message/turn-control.js";
import type { TurnStore } from "../store/turns.js";
import {
  type PhaseRetry,
  sendTurnControl,
  TURN_CONTROL_DEADLINES,
  type TurnControlPort,
} from "./send-turn-control.js";

export interface ResumePausedTurnDeps {
  runInTx: Transactor;
  turnStore: Pick<TurnStore, "getTurn">;
  turnControl: TurnControlPort;
  phaseRetry: PhaseRetry;
  clock: () => Date;
}

/**
 * The workflow's verdict on the request, sent under a deadline
 * `TURN_CONTROL_DEADLINES.activityMs` from the attempt's start, before the
 * turn's read. A turn with no row has no running workflow to resume:
 * `not_running`.
 */
export async function resumePausedTurn(
  deps: ResumePausedTurnDeps,
  args: ResumePausedTurnArgs,
): Promise<Result<ResumePausedTurnVerdict, TurnControlUnreachable>> {
  const deadline = new Date(deps.clock().getTime() + TURN_CONTROL_DEADLINES.activityMs);
  const turn = await deps.runInTx((tx) => deps.turnStore.getTurn(tx, args.turnId));
  if (turn === undefined) return ok({ kind: "not_running" });
  const sent = await sendTurnControl(
    { ...deps, now: () => deps.clock().getTime() },
    {
      executionKey: turn.executionKey,
      updateId: args.requestId,
      request: { action: "resume_now", generation: args.generation },
      deadline,
    },
  );
  if (sent.isErr()) return err(sent.error);
  return ok(
    match(sent.value)
      .returnType<ResumePausedTurnVerdict>()
      .with({ kind: "answered" }, ({ answer }) =>
        match(answer)
          .returnType<ResumePausedTurnVerdict>()
          .with({ kind: "resumed" }, () => ({ kind: "resumed" }))
          .with({ kind: "superseded" }, ({ by }) => ({ kind: "superseded", by }))
          .with({ kind: "abandoned" }, () => {
            // `decide` answers `abandoned` only to an abandon.
            throw new Error(`resume-paused-turn: turn ${args.turnId} answered a resume abandoned`);
          })
          .exhaustive(),
      )
      .with({ kind: "rejected" }, ({ reason }) => ({ kind: "rejected", reason }))
      .with({ kind: "not_running" }, () => ({ kind: "not_running" }))
      .exhaustive(),
  );
}

/** `resumePausedTurn` bound to its deps, `unreachable` retried. */
export function createResumePausedTurnActivities(
  deps: ResumePausedTurnDeps,
): ResumePausedTurnActivities {
  return {
    resumePausedTurn: resultActivity((args: ResumePausedTurnArgs) => resumePausedTurn(deps, args), {
      unreachable: "retryable",
    }),
  };
}
