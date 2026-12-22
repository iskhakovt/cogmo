/**
 * Complete (design/turn-batching.md → States): the turn's reply rows, the
 * turn `completed` with its rows `answered`, the reply's `reply_deliveries`
 * rows, the probed cooldown cleared where it is still the epoch the turn
 * probed, the settlement wake owed when rows were deferred to the turn, and
 * the run of a pipeline stage's turn ended with it, in one transaction behind
 * the conversation write.
 */

import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import type { Transaction, Transactor } from "../../db/index.js";
import { buildTurnSettledEvent } from "../../temporal/events.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import type { NewReplyDelivery, ReplyDeliveryStore } from "../../transport/store/index.js";
import { readTurnEnding, type TurnEnding } from "../handle-message/replay-turn-ending.js";
import {
  endStageTurn,
  readStageTurnEnded,
  type StageTurnEnded,
  type StageTurnFailure,
} from "../pipeline/end-stage-turn.js";
import type { StageRunStore } from "../pipeline/store/stage-runs.js";
import type { TranscriptStore } from "../store/index.js";
import type { TurnIterationStore } from "../store/turn-iterations.js";
import type { Turn, TurnStore } from "../store/turns.js";

export interface CompleteTurnDeps {
  runInTx: Transactor;
  turnStore: Pick<
    TurnStore,
    "lockConversationForTurn" | "getTurn" | "completeTurn" | "clearCooldownEpoch"
  > &
    Pick<TurnIterationStore, "listTurnIterations">;
  stageRuns: Pick<
    StageRunStore,
    "findRunNamingTurn" | "lockStageRun" | "endStageTurn" | "failStageRun"
  >;
  transcriptStore: Pick<TranscriptStore, "insertMessages">;
  deliveryStore: Pick<ReplyDeliveryStore, "insertReplyDeliveries">;
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
}

/** The reply rows, as `insertMessages` writes them on the turn's conversation. */
export type TurnReply = Omit<Parameters<TranscriptStore["insertMessages"]>[1], "conversationId">;

export interface CompleteTurnArgs {
  conversationId: string;
  turnId: string;
  /** Built lazily: a re-run after the commit writes nothing. */
  reply: () => TurnReply;
  /** The reply's delivery rows, and the workflow that owes them. */
  deliveries: { ownerWorkflowId: string; rows: ReadonlyArray<NewReplyDelivery> };
}

/**
 * `completed`: this call wrote the reply; `clearedCooldownEpoch` is the
 * epoch it cleared, if any. `already_completed`: an earlier attempt's commit
 * stands, and its reply is the turn's. `stage` is what Complete did to the run
 * of a pipeline stage's turn, read back from the run by a later attempt; null
 * for a chat turn.
 */
export type CompleteTurnOutcome =
  | {
      kind: "completed";
      replyMessageId: string;
      clearedCooldownEpoch: string | null;
      stage: StageTurnEnded | null;
    }
  | { kind: "already_completed"; replyMessageId: string; stage: StageTurnEnded | null };

/** The turn failed while its run lived, or is paused, which is not runnable: nothing is written. */
export type CompleteTurnError = { kind: "turn_failed" };

interface Settled {
  outcome: CompleteTurnOutcome;
  /** Whether the transaction recorded the settlement wake. */
  owesWake: boolean;
}

export async function completeTurn(
  deps: CompleteTurnDeps,
  args: CompleteTurnArgs,
): Promise<Result<CompleteTurnOutcome, CompleteTurnError>> {
  const { turnStore } = deps;
  const settled = await deps.runInTx(async (tx) => {
    const locked = await turnStore.lockConversationForTurn(tx, args.conversationId);
    // The turn's foreign key keeps its conversation.
    if (locked === undefined) throw new Error(`complete: no conversation ${args.conversationId}`);
    const turn = await turnStore.getTurn(tx, args.turnId);
    if (turn === undefined) throw new Error(`complete: no turn ${args.turnId}`);
    return match(turn)
      .returnType<Promise<Result<Settled, CompleteTurnError>>>()
      .with({ status: "completed" }, async (completed) =>
        ok({
          outcome: {
            kind: "already_completed",
            replyMessageId: completed.replyMessageId,
            stage: await completedStage(tx, deps, completed),
          },
          owesWake: false,
        }),
      )
      .with({ status: P.union("failed", "paused", "interrupted") }, async () =>
        err({ kind: "turn_failed" }),
      )
      .with({ status: "open" }, async (open) => {
        const reply = await deps.transcriptStore.insertMessages(tx, {
          ...args.reply(),
          conversationId: args.conversationId,
        });
        const completed = await turnStore.completeTurn(tx, locked, open.id, reply.id);
        // The conversation write holds the open turn open for the transaction.
        if (completed.kind !== "transitioned") {
          throw new Error(`complete: turn ${open.id} read ${completed.kind} under its lock`);
        }
        await deps.deliveryStore.insertReplyDeliveries(tx, {
          replyMessageId: reply.id,
          ownerWorkflowId: args.deliveries.ownerWorkflowId,
          deliveries: args.deliveries.rows,
        });
        const epoch = open.probedCooldownEpoch;
        const cleared = epoch !== null && (await turnStore.clearCooldownEpoch(tx, locked, epoch));
        const owesWake = completed.turn.settlementWake === "owed";
        if (owesWake) {
          await deps.owedEvents.record(tx, [
            buildTurnSettledEvent({ conversationId: args.conversationId, turnId: open.id }),
          ]);
        }
        const stage = await endStage(tx, deps, open);
        return ok({
          outcome: {
            kind: "completed",
            replyMessageId: reply.id,
            clearedCooldownEpoch: cleared ? epoch : null,
            stage,
          },
          owesWake,
        });
      })
      .exhaustive();
  });
  return settled.map(({ outcome, owesWake }) => {
    // After the commit; the relay's own period covers a lost wake.
    if (owesWake) void deps.relay.wake();
    return outcome;
  });
}

/** The run's part of Complete: a pipeline turn's, `null` for a chat turn, which has no run. */
async function endStage(
  tx: Transaction,
  deps: Pick<CompleteTurnDeps, "turnStore" | "stageRuns">,
  turn: Turn,
): Promise<StageTurnEnded | null> {
  return match(turn.batchSource)
    .returnType<Promise<StageTurnEnded | null>>()
    .with("user", "scheduled", async () => null)
    .with("pipeline", () =>
      endStageTurn(tx, deps, { turnId: turn.id, conversationId: turn.conversationId }, async () =>
        stageFailure(readTurnEnding(await deps.turnStore.listTurnIterations(tx, turn.id))),
      ),
    )
    .exhaustive();
}

/** {@link endStage}'s answer for a turn completed before, from its run's row. */
export async function completedStage(
  tx: Transaction,
  deps: Pick<CompleteTurnDeps, "stageRuns">,
  turn: Turn,
): Promise<StageTurnEnded | null> {
  return match(turn.batchSource)
    .returnType<Promise<StageTurnEnded | null>>()
    .with("user", "scheduled", async () => null)
    .with("pipeline", () =>
      readStageTurnEnded(tx, deps, { turnId: turn.id, conversationId: turn.conversationId }),
    )
    .exhaustive();
}

/** The run's failure for a turn that ended without a whole reply. */
function stageFailure(ending: TurnEnding): StageTurnFailure | null {
  return match(ending)
    .returnType<StageTurnFailure | null>()
    .with({ kind: "final" }, () => null)
    .with({ kind: "truncated" }, () => ({ reason: "turn_truncated", detail: null }))
    .with({ kind: "degraded" }, ({ reason }) => ({ reason: "turn_degraded", detail: reason }))
    .exhaustive();
}
