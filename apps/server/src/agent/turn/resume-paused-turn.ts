/**
 * `resumePausedTurn`, the activity of `resume-paused-turn`
 * (design/turn-workflow.md → Pauses): `/repair`'s `turn/resume.requested`
 * sent to the turn's workflow as `turnControl { resume_now, generation }`,
 * with the event id as the update id, so a retried attempt or a redelivered
 * event is answered once per run, and the generation check refuses a request
 * whose pause has ended. A `phase` rejection is resent before the verdict.
 */

import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type {
  ResumePausedTurnArgs,
  ResumePausedTurnVerdict,
} from "../handle-message/turn-activities.js";
import type { TurnStore } from "../store/turns.js";
import { type PhaseRetry, sendTurnControl, type TurnControlPort } from "./send-turn-control.js";

export interface ResumePausedTurnDeps {
  runInTx: Transactor;
  turnStore: Pick<TurnStore, "getTurn">;
  turnControl: TurnControlPort;
  phaseRetry: PhaseRetry;
}

/**
 * The workflow's verdict on the request. A turn with no row has no running
 * workflow to resume: `not_running`.
 */
export async function resumePausedTurn(
  deps: ResumePausedTurnDeps,
  args: ResumePausedTurnArgs,
): Promise<ResumePausedTurnVerdict> {
  const turn = await deps.runInTx((tx) => deps.turnStore.getTurn(tx, args.turnId));
  if (turn === undefined) return { kind: "not_running" };
  const sent = await sendTurnControl(deps, {
    executionKey: turn.executionKey,
    updateId: args.requestId,
    request: { action: "resume_now", generation: args.generation },
  });
  return match(sent)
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
    .exhaustive();
}
