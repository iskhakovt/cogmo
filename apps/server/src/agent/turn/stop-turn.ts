/**
 * The interrupt's exit write (design/turn-workflow.md → Busy policy and
 * interrupt): one transaction behind the conversation write, under the
 * exit's bounded statements, that stops a held turn carrying a request.
 *
 * - **No user row:** Fail as `released` (`releaseTurn`), then Fail's close of
 *   the rows (`closeFailedTurnRows`); the turn's rows go back to `pending`,
 *   and the settlement wake, always owed, admits them with the newer rows.
 * - **User row:** the iterations closed (`closeInterruptedTurnRows`) under
 *   the lease `10 × turns.pauses + 9`, the kept transcript
 *   (`replayInterruptedTurn`) inserted, each assistant row with its head,
 *   then `interrupted` with the row holding the closing copy as its reply
 *   (`interruptTurn`), the settlement wake owed when rows were deferred to
 *   the turn.
 *
 * Neither arm reads or writes the cooldown. A turn already `interrupted`, or
 * failed `released`, is this write's own commit replayed and returns its
 * verdict; another terminal status returns `terminal`, writing nothing. A
 * user row or `turn_inputs` that appeared since the caller's read returns
 * `rebuild`, writing nothing. The relay is woken after the commit.
 */

import { err, ok, type Result } from "neverthrow";
import * as R from "remeda";
import { match, P } from "ts-pattern";
import type { Transaction, Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { buildTurnSettledEvent } from "../../temporal/events.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import { type OwedEventStore, refusedOf } from "../../temporal/store/index.js";
import { NOT_STARTED_TOOL_RESULT } from "../handle-message/complete-iteration.js";
import {
  INTERRUPT_NOTICE_BLOCK,
  replayInterruptedTurn,
} from "../handle-message/replay-interrupted-turn.js";
import { frozenTools } from "../handle-message/replay-turn-ending.js";
import { firstDivergingRequest } from "../handle-message/replayed-heads.js";
import { type RequestClass, requestClass } from "../handle-message/request-class.js";
import type {
  ConversationNotFound,
  InterruptTurnArgs,
  InterruptTurnVerdict,
} from "../handle-message/turn-activities.js";
import { reportInTurnViolation } from "../in-turn-violation.js";
import type { TranscriptStore } from "../store/index.js";
import type { FrozenTurnInputsValue } from "../store/schema.js";
import type { NewMessageRow } from "../store/transcript.js";
import type { TurnInputStore } from "../store/turn-inputs.js";
import type { TurnIterationStore } from "../store/turn-iterations.js";
import type { LockedConversation, Turn, TurnStore } from "../store/turns.js";
import { toStoredMessage } from "../stored-content.js";
import { type LoopRequests, rowHeads } from "../transcript-head.js";

export interface StopTurnDeps {
  runInTx: Transactor;
  turnStore: Pick<
    TurnStore,
    | "boundExitWrite"
    | "lockConversationForTurn"
    | "lockTurnForExit"
    | "interruptTurn"
    | "releaseTurn"
  > &
    Pick<
      TurnIterationStore,
      "closeInterruptedTurnRows" | "closeFailedTurnRows" | "listTurnIterations"
    > &
    Pick<TurnInputStore, "getTurnInputs">;
  transcriptStore: Pick<TranscriptStore, "insertMessages" | "getMessageStamp">;
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
}

/** The rebuilt view's part in the kept rows' heads (design/prompt-caching.md → Head check). */
interface StopTurnView {
  /** h₀ of the turn's requests. */
  base: string;
  /** The view's length: where the kept messages start. */
  historyLength: number;
  /** The first row after the pinned summary. */
  historyStart: string;
}

/**
 * What the caller read of the turn before the transaction, and built from
 * it: `settled` for a terminal turn, which builds nothing; for a held one,
 * whether it had its user row and its `turn_inputs`, and with both the view.
 */
export type StopTurnRead =
  | { kind: "settled" }
  | { kind: "no_user_row" }
  | { kind: "user_row"; userMessageId: string }
  | {
      kind: "prepared";
      userMessageId: string;
      inputs: FrozenTurnInputsValue;
      view: StopTurnView;
    };

export interface StopTurnArgs extends InterruptTurnArgs {
  read: StopTurnRead;
}

/** `stopped` with the verdict; `rebuild`: the turn moved past `read`, and nothing was written. */
export type StopTurnOutcome =
  { kind: "stopped"; verdict: InterruptTurnVerdict } | { kind: "rebuild" };

interface Written {
  outcome: StopTurnOutcome;
  /** Whether the transaction recorded the settlement wake. */
  owesWake: boolean;
  refused: ReturnType<typeof refusedOf>;
  /** The in-turn head check of the rows the transaction wrote; null when it wrote none with heads. */
  headCheck: HeadCheck | null;
}

type HeadCheck = Pick<LoopRequests, "violatedAt"> & Pick<RequestClass, "site">;

type Held = Extract<Turn, { status: "open" | "paused" }>;

const nothing = (outcome: StopTurnOutcome): Written => ({
  outcome,
  owesWake: false,
  refused: [],
  headCheck: null,
});

export async function stopTurn(
  deps: StopTurnDeps,
  args: StopTurnArgs,
): Promise<Result<StopTurnOutcome, ConversationNotFound>> {
  const { turnStore } = deps;
  const written = await deps.runInTx(async (tx): Promise<Result<Written, ConversationNotFound>> => {
    await turnStore.boundExitWrite(tx);
    const locked = await turnStore.lockConversationForTurn(tx, args.conversationId);
    if (locked === undefined) return err({ kind: "conversation_not_found" });
    const turn = await turnStore.lockTurnForExit(tx, locked, args.turnId);
    // The turn's foreign key keeps its conversation, and the run holds its turn.
    if (turn === undefined) throw new Error(`interrupt: no turn ${args.turnId}`);
    return match(turn)
      .returnType<Promise<Result<Written, ConversationNotFound>>>()
      .with({ status: "interrupted" }, async () => ok(nothing(stopped({ kind: "interrupted" }))))
      .with({ status: "failed", failureKind: "released" }, async () =>
        ok(nothing(stopped({ kind: "released" }))),
      )
      .with({ status: P.union("completed", "failed") }, async ({ status }) =>
        ok(nothing(stopped({ kind: "terminal", status }))),
      )
      .with({ status: P.union("open", "paused") }, async (held) =>
        ok(await stopHeld(deps, tx, locked, held, args)),
      )
      .exhaustive();
  });
  return written.map(({ outcome, owesWake, refused, headCheck }) => {
    if (refused.length > 0) {
      logger.error(
        { conversationId: args.conversationId, turnId: args.turnId, refused },
        "interrupt: owed events refused",
      );
    }
    if (headCheck !== null) {
      reportInTurnViolation(
        headCheck,
        headCheck.site,
        logger.child({ conversationId: args.conversationId, turnId: args.turnId }),
      );
    }
    // After the commit; the relay's own period covers a lost wake.
    if (owesWake) void deps.relay.wake();
    return outcome;
  });
}

function stopped(verdict: InterruptTurnVerdict): StopTurnOutcome {
  return { kind: "stopped", verdict };
}

async function stopHeld(
  deps: StopTurnDeps,
  tx: Transaction,
  locked: LockedConversation,
  held: Held,
  args: StopTurnArgs,
): Promise<Written> {
  // `routeWake` sets the request once and nothing clears it; the run enters the exit on it.
  if (held.interruptWakeId === null) {
    throw new Error(`interrupt: held turn ${held.id} carries no request`);
  }
  const read = match(args.read)
    .returnType<Exclude<StopTurnRead, { kind: "settled" }>>()
    // A terminal turn never returns to held.
    .with({ kind: "settled" }, () => {
      throw new Error(`interrupt: turn ${held.id} read terminal, then ${held.status}`);
    })
    .with({ kind: P.union("no_user_row", "user_row", "prepared") }, (live) => live)
    .exhaustive();
  const inputs = await deps.turnStore.getTurnInputs(tx, held.id);
  if (!sameRead(read, held.userMessageId, inputs !== undefined))
    return nothing({ kind: "rebuild" });
  if (held.pauses !== args.generation) {
    logger.error(
      {
        conversationId: args.conversationId,
        turnId: held.id,
        generation: args.generation,
        pauses: held.pauses,
      },
      "interrupt: the run's generation is not the turn's; the turn's is used",
    );
  }
  const lease = 10 * held.pauses + 9;
  return match(read)
    .returnType<Promise<Written>>()
    .with({ kind: "no_user_row" }, () => release(deps, tx, locked, held))
    .with({ kind: "user_row" }, async ({ userMessageId }) => {
      const stamp = await deps.transcriptStore.getMessageStamp(tx, userMessageId);
      if (stamp === undefined) throw new Error(`interrupt: no user row ${userMessageId}`);
      return interrupt(deps, tx, locked, held, lease, (rows) => {
        // `llmIteration` claims nothing before `turn_inputs` is written.
        if (rows.length > 0) {
          throw new Error(`interrupt: turn ${held.id} has iterations and no inputs`);
        }
        return {
          reply: {
            messages: [
              toStoredMessage({ role: "assistant", content: [{ ...INTERRUPT_NOTICE_BLOCK }] }),
            ],
            ...stamp,
            lastMessageOutputTokens: 0,
          },
          headCheck: null,
        };
      });
    })
    .with({ kind: "prepared" }, async ({ inputs: frozen, view }) =>
      interrupt(deps, tx, locked, held, lease, (rows) => {
        const replayed = replayInterruptedTurn(rows, frozenTools(frozen));
        const violatedAt = firstDivergingRequest(replayed.sent, replayed.kept);
        const heads = rowHeads(
          {
            base: view.base,
            historyLength: view.historyLength,
            sent: replayed.sent,
            diverged: replayed.diverged,
            violatedAt,
          },
          replayed.kept,
          { historyStart: view.historyStart, compacted: frozen.pins.viewRewrite !== null },
        );
        return {
          reply: {
            messages: R.zip(replayed.kept, heads).map(([message, transcriptHead]) => ({
              ...toStoredMessage(message),
              ...(transcriptHead !== null && { transcriptHead }),
            })),
            profileId: frozen.snapshot.profileId,
            model: frozen.snapshot.model,
            lastMessageOutputTokens: replayed.outputTokens,
          },
          headCheck: { violatedAt, site: requestClass(held.batchSource).site },
        };
      }),
    )
    .exhaustive();
}

/** Whether the turn under the lock has what the caller's read found: its user row, and `turn_inputs`. */
function sameRead(
  read: Exclude<StopTurnRead, { kind: "settled" }>,
  userMessageId: string | null,
  hasInputs: boolean,
): boolean {
  return match(read)
    .with({ kind: "no_user_row" }, () => userMessageId === null)
    .with({ kind: "user_row" }, (r) => r.userMessageId === userMessageId && !hasInputs)
    .with({ kind: "prepared" }, (r) => r.userMessageId === userMessageId && hasInputs)
    .exhaustive();
}

async function release(
  deps: StopTurnDeps,
  tx: Transaction,
  locked: LockedConversation,
  held: Held,
): Promise<Written> {
  const released = expectTransitioned(
    await deps.turnStore.releaseTurn(tx, locked, held.id),
    held.id,
  );
  match(await deps.turnStore.closeFailedTurnRows(tx, held.id))
    .with({ kind: "closed" }, () => undefined)
    // The turn this transaction released is `failed` and exists.
    .with({ kind: "turn_stale" }, { kind: "not_found" }, ({ kind }) => {
      throw new Error(`interrupt: closing turn ${held.id}'s rows read ${kind}`);
    })
    .exhaustive();
  return settle(deps, tx, released, { kind: "released" });
}

/** The reply rows, as `insertMessages` writes them for the turn, and their head check. */
interface KeptRows {
  reply: {
    messages: ReadonlyArray<NewMessageRow>;
    profileId: string;
    model: string;
    lastMessageOutputTokens: number;
  };
  headCheck: HeadCheck | null;
}

async function interrupt(
  deps: StopTurnDeps,
  tx: Transaction,
  locked: LockedConversation,
  held: Held,
  lease: number,
  kept: (rows: Parameters<typeof replayInterruptedTurn>[0]) => KeptRows,
): Promise<Written> {
  match(
    await deps.turnStore.closeInterruptedTurnRows(tx, {
      turnId: held.id,
      lease,
      notStartedContent: NOT_STARTED_TOOL_RESULT,
    }),
  )
    .with({ kind: "closed" }, () => undefined)
    // This transaction holds the turn `FOR UPDATE`, held with a request.
    .with({ kind: "turn_stale" }, { kind: "not_found" }, ({ kind }) => {
      throw new Error(`interrupt: closing turn ${held.id}'s rows read ${kind}`);
    })
    .exhaustive();
  const rows = await deps.turnStore.listTurnIterations(tx, held.id);
  const lastInboundMessageId = held.inboundIds.at(-1);
  if (lastInboundMessageId === undefined) {
    throw new Error(`interrupt: turn ${held.id} has no inbound`);
  }
  const { reply: keptReply, headCheck } = kept(rows);
  // No input count: the next turn counts its request (`shouldSkipCounting`).
  const reply = await deps.transcriptStore.insertMessages(tx, {
    ...keptReply,
    conversationId: held.conversationId,
    lastInboundMessageId,
  });
  const interrupted = expectTransitioned(
    await deps.turnStore.interruptTurn(tx, locked, held.id, reply.id),
    held.id,
  );
  return { ...(await settle(deps, tx, interrupted, { kind: "interrupted" })), headCheck };
}

/** The settlement wake, when the store set the turn's `settlement_wake` `owed`. */
async function settle(
  deps: StopTurnDeps,
  tx: Transaction,
  turn: Turn,
  verdict: InterruptTurnVerdict,
): Promise<Written> {
  const owesWake = match(turn.settlementWake)
    .with("owed", () => true)
    .with("none", "consumed", "redriven", () => false)
    .exhaustive();
  const outcomes = owesWake
    ? await deps.owedEvents.record(tx, [
        buildTurnSettledEvent({ conversationId: turn.conversationId, turnId: turn.id }),
      ])
    : [];
  return { outcome: stopped(verdict), owesWake, refused: refusedOf(outcomes), headCheck: null };
}

function expectTransitioned(
  transition: Awaited<ReturnType<TurnStore["interruptTurn"]>>,
  turnId: string,
): Turn {
  return (
    match(transition)
      .with({ kind: "transitioned" }, ({ turn }) => turn)
      // The conversation write and the turn's row lock hold it held for the transaction.
      .with({ kind: "stale" }, { kind: "not_found" }, ({ kind }) => {
        throw new Error(`interrupt: turn ${turnId} read ${kind} under its lock`);
      })
      .exhaustive()
  );
}
