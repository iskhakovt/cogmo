/**
 * Admission (design/turn-batching.md → Admission): whether a wake starts a
 * turn, and which rows it takes, decided in one transaction behind the
 * conversation write. Consume, Defer and Admit are the transitions it runs,
 * each on the {@link LockedConversation} the write returns.
 */

import { err, ok, type Result } from "neverthrow";
import * as R from "remeda";
import { match, P } from "ts-pattern";
import type { Transaction, Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { buildTurnSettledEvent } from "../../temporal/events.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import { type OwedEventStore, refusedOf } from "../../temporal/store/index.js";
import { isInCooldown } from "../cooldown.js";
import type {
  AdmitTurnArgs,
  AdmitTurnVerdict,
  ConversationNotFound,
} from "../handle-message/turn-activities.js";
import type { CooldownState } from "../store/schema.js";
import type {
  LockedConversation,
  Turn,
  TurnBatchSource,
  TurnInboundRow,
  TurnStore,
} from "../store/turns.js";
import { authorisedRows, owesUserNotice, type Wake } from "./wake-authority.js";

export type { Wake } from "./wake-authority.js";

export interface AdmitWakeDeps {
  runInTx: Transactor;
  turnStore: Pick<
    TurnStore,
    | "lockConversationForTurn"
    | "findTurnByExecutionKey"
    | "findHeldTurn"
    | "getInboundBatching"
    | "listPendingInbound"
    | "listInboundRows"
    | "admitTurn"
    | "deferToTurn"
    | "consumeSettlementWake"
    | "failTurn"
  >;
  /** Where a replay that fails its emptied turn records the settlement wake it owes. */
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
}

export interface AdmitWakeArgs {
  conversationId: string;
  /** The turn's execution key: the turn workflow's id. */
  executionKey: string;
  wake: Wake;
}

/** The turn an admission opened, or the one its execution key opened before. */
export interface AdmittedTurn {
  id: string;
  batchSource: TurnBatchSource;
  /** The turn's rows, in id order; empty only when they were deleted after its user row. */
  rows: ReadonlyArray<TurnInboundRow>;
  /** The `lastErroredAt` of the elapsed cooldown the turn probes, or null. */
  probedCooldownEpoch: string | null;
  /** `turns.created_at`: the claim's time, the pause clock's origin. */
  admittedAt: Date;
}

/**
 * What the admission decided. `none`: the wake authorises no pending row.
 * `deferred`: a turn is held, and holds the wake's rows in its `deferred_ids`.
 * `settled`: the execution key's turn is terminal, so the admission claims
 * nothing and a duplicate start can't revive it. `cooldown`: the cooldown is
 * open on the database's clock; `notify` is whether the wake owes the
 * in-cooldown notice.
 */
export type Admission =
  | { kind: "admitted"; turn: AdmittedTurn }
  | { kind: "none" }
  | { kind: "deferred"; turnId: string }
  | { kind: "settled" }
  | { kind: "cooldown"; cooldownState: CooldownState; now: string; notify: boolean };

export type AdmitWakeError = { kind: "conversation_not_found" };

/** An admission, and the settlement wake its transaction recorded, if any. */
interface Decided {
  admission: Admission;
  recorded: number;
  refused: ReturnType<typeof refusedOf>;
}

function decided(admission: Admission): Result<Decided, AdmitWakeError> {
  return ok({ admission, recorded: 0, refused: [] });
}

/**
 * Steps 1–5 of Admission, in one transaction that opens with the conversation
 * write, so every input is read after it: a replay of a held turn returns
 * the turn its key recorded, with the rows that are left (none left before
 * its user row fails it `rows_deleted`, and is `none`), and a replay of a terminal one is
 * `settled`; a settlement wake runs Consume first; a wake with no authorised
 * row is `none`; a held turn takes the rows by Defer; an open cooldown
 * claims nothing; otherwise Admit takes the authorised rows of the oldest
 * row's class and defers the other class to the new turn. A `rows_deleted`
 * Fail that owes its settlement wake records it in the same transaction, and
 * the relay is woken after the commit.
 */
export async function admitWake(
  deps: AdmitWakeDeps,
  args: AdmitWakeArgs,
): Promise<Result<Admission, AdmitWakeError>> {
  const result = await deps.runInTx((tx) => decide(tx, deps, args));
  return result.map(({ admission, recorded, refused }) => {
    if (refused.length > 0) {
      logger.error(
        { conversationId: args.conversationId, refused },
        "admission: owed events refused",
      );
    }
    // After the commit; the relay's own period covers a lost wake.
    if (recorded > 0) void deps.relay.wake();
    return admission;
  });
}

async function decide(
  tx: Transaction,
  deps: AdmitWakeDeps,
  args: AdmitWakeArgs,
): Promise<Result<Decided, AdmitWakeError>> {
  const { turnStore } = deps;
  const locked = await turnStore.lockConversationForTurn(tx, args.conversationId);
  if (locked === undefined) return err({ kind: "conversation_not_found" });

  const replayed = await turnStore.findTurnByExecutionKey(tx, args.executionKey);
  if (replayed !== undefined) return replay(tx, deps, locked, replayed);

  const authorised = await authorisedRows(tx, turnStore, locked, args.wake);
  // Authorised rows are in id order, so the first is the oldest.
  const [oldest] = authorised;
  if (oldest === undefined) return decided({ kind: "none" });

  const held = await turnStore.findHeldTurn(tx, args.conversationId);
  if (held !== undefined) {
    const deferred = await turnStore.deferToTurn(
      tx,
      locked,
      held.id,
      authorised.map((row) => row.id),
    );
    // The conversation write holds the held turn for the transaction.
    if (deferred.kind !== "transitioned") {
      throw new Error(`admission: Defer to held turn ${held.id} read ${deferred.kind}`);
    }
    return decided({ kind: "deferred", turnId: held.id });
  }

  const cooldown = locked.cooldownState;
  if (cooldown !== null && isInCooldown(cooldown, locked.now)) {
    return decided({
      kind: "cooldown",
      cooldownState: cooldown,
      now: locked.now.toISOString(),
      notify: await owesUserNotice(tx, turnStore, args.wake),
    });
  }

  const batchSource = oldest.source;
  const [own, other] = R.partition(authorised, (row) => row.source === batchSource);
  const turn = await turnStore.admitTurn(tx, locked, {
    executionKey: args.executionKey,
    batchSource,
    inboundIds: own.map((row) => row.id),
    deferredIds: other.map((row) => row.id),
    probedCooldownEpoch: cooldown?.lastErroredAt ?? null,
  });
  return decided({ kind: "admitted", turn: await admittedTurn(tx, deps, turn) });
}

/**
 * Step 1: the turn this execution key opened. While it holds the
 * conversation it is `admitted` with the rows that are left; every row
 * deleted with its channel before its user row fails it `rows_deleted`,
 * which frees the conversation, records the settlement wake when rows were
 * deferred to it, and is `none`. Once terminal it is `settled`.
 */
async function replay(
  tx: Transaction,
  deps: AdmitWakeDeps,
  locked: LockedConversation,
  replayed: Turn,
): Promise<Result<Decided, AdmitWakeError>> {
  return match(replayed)
    .returnType<Promise<Result<Decided, AdmitWakeError>>>()
    .with({ status: P.union("open", "paused") }, async (open) => {
      const turn = await admittedTurn(tx, deps, open);
      // Preparation owns a turn once its user row is written, whatever rows are left.
      if (turn.rows.length > 0 || open.userMessageId !== null) {
        return decided({ kind: "admitted", turn });
      }
      const emptied = await failEmptiedTurn(tx, deps, locked, open);
      return ok({ admission: { kind: "none" }, ...emptied });
    })
    .with({ status: "completed" }, { status: "interrupted" }, { status: "failed" }, async () =>
      decided({ kind: "settled" }),
    )
    .exhaustive();
}

/**
 * A held turn none of whose rows is left, every one deleted with its
 * channel, failed `rows_deleted` in `tx` behind the conversation write,
 * recording the settlement wake when rows were deferred to it. The caller
 * wakes the relay after the commit for what it recorded.
 */
export async function failEmptiedTurn(
  tx: Transaction,
  deps: { turnStore: Pick<TurnStore, "failTurn">; owedEvents: Pick<OwedEventStore, "record"> },
  locked: LockedConversation,
  open: Turn,
): Promise<{ recorded: number; refused: ReturnType<typeof refusedOf> }> {
  const failed = await deps.turnStore.failTurn(tx, locked, open.executionKey, "rows_deleted");
  return match(failed)
    .returnType<Promise<{ recorded: number; refused: ReturnType<typeof refusedOf> }>>()
    .with({ kind: "transitioned" }, async ({ turn: emptied }) =>
      match(emptied.settlementWake)
        .returnType<Promise<{ recorded: number; refused: ReturnType<typeof refusedOf> }>>()
        .with("owed", async () => {
          const outcomes = await deps.owedEvents.record(tx, [
            buildTurnSettledEvent({ conversationId: emptied.conversationId, turnId: emptied.id }),
          ]);
          return { recorded: 1, refused: refusedOf(outcomes) };
        })
        .with("none", "consumed", "redriven", async () => ({ recorded: 0, refused: [] }))
        .exhaustive(),
    )
    .with({ kind: "stale" }, { kind: "not_found" }, ({ kind }) => {
      // The conversation write holds the held turn for the transaction.
      throw new Error(`Fail of emptied turn ${open.id} read ${kind}`);
    })
    .exhaustive();
}

async function admittedTurn(
  tx: Transaction,
  deps: AdmitWakeDeps,
  turn: Turn,
): Promise<AdmittedTurn> {
  return {
    id: turn.id,
    batchSource: turn.batchSource,
    rows: await deps.turnStore.listInboundRows(tx, turn.inboundIds),
    probedCooldownEpoch: turn.probedCooldownEpoch,
    admittedAt: turn.createdAt,
  };
}

/**
 * Admission as the turn workflow's `admitTurn` returns it: the admitted turn
 * by id, and an open cooldown by its epoch.
 */
export async function admitTurn(
  deps: AdmitWakeDeps,
  args: AdmitTurnArgs,
): Promise<Result<AdmitTurnVerdict, ConversationNotFound>> {
  const admitted = await admitWake(deps, args);
  return admitted.map((admission) =>
    match(admission)
      .returnType<AdmitTurnVerdict>()
      .with({ kind: "admitted" }, ({ turn }) => ({
        kind: "admitted",
        turnId: turn.id,
        admittedAt: turn.admittedAt.toISOString(),
      }))
      .with({ kind: "cooldown" }, ({ notify, cooldownState }) => ({
        kind: "cooldown",
        notify,
        lastErroredAt: cooldownState.lastErroredAt,
      }))
      .with({ kind: "deferred" }, ({ turnId }) => ({ kind: "deferred", turnId }))
      .with({ kind: "none" }, { kind: "settled" }, ({ kind }) => ({ kind }))
      .exhaustive(),
  );
}
