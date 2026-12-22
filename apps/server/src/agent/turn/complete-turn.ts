/**
 * Complete (design/turn-batching.md → States): the turn's reply rows, the
 * turn `completed` with its rows `answered`, the reply's `reply_deliveries`
 * rows, the probed cooldown cleared where it is still the epoch the turn
 * probed, and the settlement wake owed when rows were deferred to the turn,
 * in one transaction behind the conversation write.
 */

import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { buildTurnSettledEvent } from "../../inngest/events.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import type { NewReplyDelivery, ReplyDeliveryStore } from "../../transport/store/index.js";
import type { TranscriptStore } from "../store/index.js";
import type { TurnStore } from "../store/turns.js";

export interface CompleteTurnDeps {
  runInTx: Transactor;
  turnStore: Pick<
    TurnStore,
    "lockConversationForTurn" | "getTurn" | "completeTurn" | "clearCooldownEpoch"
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
 * stands, and its reply is the turn's.
 */
export type CompleteTurnOutcome =
  | { kind: "completed"; replyMessageId: string; clearedCooldownEpoch: string | null }
  | { kind: "already_completed"; replyMessageId: string };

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
      .with({ status: "completed" }, async ({ replyMessageId }) =>
        ok({ outcome: { kind: "already_completed", replyMessageId }, owesWake: false }),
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
        return ok({
          outcome: {
            kind: "completed",
            replyMessageId: reply.id,
            clearedCooldownEpoch: cleared ? epoch : null,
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
