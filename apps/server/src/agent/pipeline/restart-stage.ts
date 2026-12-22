/**
 * A stage started again (design/stage-workflow.md → States), beside Fail's arm
 * (`fail-stage-turn.ts`): `turn(T)` → `none` at the same cursor, T `failed`
 * `abandoned` with its own rows closed as any Fail closes them. The run stays
 * `running` with its outputs, and the caller owes the job that opens the
 * stage's next turn, in the same transaction.
 */

import { match } from "ts-pattern";
import type { Transaction } from "../../db/index.js";
import type { OwedEvent } from "../../temporal/owed/events.js";
import type { Turn, TurnStore } from "../store/turns.js";
import { type FailHeldTurnDeps, failHeldTurn } from "../turn/fail-held-turn.js";
import type { StageRunState, StageRunStore } from "./store/stage-runs.js";

export interface RestartStageDeps extends FailHeldTurnDeps {
  turnStore: Pick<TurnStore, "lockConversationForTurn" | "getTurn"> & FailHeldTurnDeps["turnStore"];
  stageRuns: Pick<StageRunStore, "lockStageRun" | "restartStage">;
}

/**
 * `restarted`: with the settlement wake T owes, for the caller to record.
 * `left`: the run's turn holds nothing, which no transition leaves behind, so
 * nothing was written.
 */
export type StageRestart =
  | { kind: "restarted"; settlement: ReadonlyArray<OwedEvent> }
  | { kind: "left"; turnStatus: Turn["status"] | null };

/** `run`, read in this transaction, is `running` with `turnId` its stage's turn. */
export async function restartStage(
  tx: Transaction,
  deps: RestartStageDeps,
  { runId, conversationId }: Pick<StageRunState, "runId" | "conversationId">,
  turnId: string,
): Promise<StageRestart> {
  // The documented lock order: the conversation, its turn and rows, the run.
  const locked = await deps.turnStore.lockConversationForTurn(tx, conversationId);
  const turn = await deps.turnStore.getTurn(tx, turnId);
  if (locked === undefined || turn === undefined) return { kind: "left", turnStatus: null };
  return match(turn)
    .returnType<Promise<StageRestart>>()
    .with({ status: "open" }, { status: "paused" }, async (held) => {
      const settlement = await failHeldTurn(tx, deps, locked, held, "abandoned");
      // The lock reads the snapshot's row, or raises 40001 for the transactor to retry.
      const run = await deps.stageRuns.lockStageRun(tx, runId);
      if (run === undefined) throw new Error(`run ${runId}: gone since this transaction read it`);
      await deps.stageRuns.restartStage(tx, run);
      return { kind: "restarted", settlement };
    })
    .with(
      { status: "completed" },
      { status: "interrupted" },
      { status: "failed" },
      async ({ status }) => ({ kind: "left", turnStatus: status }),
    )
    .exhaustive();
}
