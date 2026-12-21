/**
 * Admission (design/turn-batching.md → Admission): whether a wake starts a
 * turn, and which rows it takes, decided in one transaction behind the
 * conversation write. Consume, Defer and Admit are the transitions it runs,
 * each on the {@link LockedConversation} the write returns.
 */

import { err, ok, type Result } from "neverthrow";
import * as R from "remeda";
import { match } from "ts-pattern";
import type { Transaction, Transactor } from "../../db/index.js";
import { isInCooldown } from "../cooldown.js";
import type { CooldownState } from "../store/schema.js";
import type {
  LockedConversation,
  Turn,
  TurnBatchSource,
  TurnInboundRow,
  TurnStore,
} from "../store/turns.js";
import { authorisedRows, owesCooldownNotice, type Wake } from "./wake-authority.js";

export type { Wake } from "./wake-authority.js";

export interface AdmitWakeDeps {
  runInTx: Transactor;
  turnStore: Pick<
    TurnStore,
    | "lockConversationForTurn"
    | "findTurnByExecutionKey"
    | "findOpenTurn"
    | "getInboundBatching"
    | "listPendingInbound"
    | "listInboundRows"
    | "admitTurn"
    | "deferToTurn"
    | "consumeSettlementWake"
    | "failTurn"
  >;
}

export interface AdmitWakeArgs {
  conversationId: string;
  /** The turn's execution key: the turn workflow's id, or `turn/execution-key.ts`'s on Inngest. */
  executionKey: string;
  wake: Wake;
}

/** The turn an admission opened, or the one its execution key opened before. */
export interface AdmittedTurn {
  id: string;
  batchSource: TurnBatchSource;
  /** The turn's rows, in id order; never empty. */
  rows: ReadonlyArray<TurnInboundRow>;
  /** The `lastErroredAt` of the elapsed cooldown the turn probes, or null. */
  probedCooldownEpoch: string | null;
  /** The claim's time (`turns.created_at`, RFC 3339): the pause clock's origin. */
  createdAt: string;
}

/**
 * What the admission decided. `none`: the wake authorises no pending row.
 * `deferred`: a turn is open, and holds the wake's rows in its `deferred_ids`.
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

/**
 * Steps 1–5 of Admission, in one transaction that opens with the conversation
 * write, so every input is read after it: a replay of an open turn returns
 * the turn its key recorded, with the rows that are left (none left fails it
 * `rows_deleted`, and is `none`), and a replay of a terminal one is
 * `settled`; a settlement wake runs Consume first; a wake with no authorised
 * row is `none`; an open turn takes the rows by Defer; an open cooldown
 * claims nothing; otherwise Admit takes the authorised rows of the oldest
 * row's class and defers the other class to the new turn.
 */
export async function admitWake(
  deps: AdmitWakeDeps,
  args: AdmitWakeArgs,
): Promise<Result<Admission, AdmitWakeError>> {
  const { turnStore } = deps;
  return deps.runInTx(async (tx): Promise<Result<Admission, AdmitWakeError>> => {
    const locked = await turnStore.lockConversationForTurn(tx, args.conversationId);
    if (locked === undefined) return err({ kind: "conversation_not_found" });

    const replayed = await turnStore.findTurnByExecutionKey(tx, args.executionKey);
    if (replayed !== undefined) return replay(tx, deps, locked, replayed);

    const authorised = await authorisedRows(tx, turnStore, locked, args.wake);
    // Authorised rows are in id order, so the first is the oldest.
    const [oldest] = authorised;
    if (oldest === undefined) return ok({ kind: "none" });

    const open = await turnStore.findOpenTurn(tx, args.conversationId);
    if (open !== undefined) {
      const deferred = await turnStore.deferToTurn(
        tx,
        locked,
        open.id,
        authorised.map((row) => row.id),
      );
      // The conversation write holds the open turn open for the transaction.
      if (deferred.kind !== "transitioned") {
        throw new Error(`admission: Defer to open turn ${open.id} read ${deferred.kind}`);
      }
      return ok({ kind: "deferred", turnId: open.id });
    }

    const cooldown = locked.cooldownState;
    if (cooldown !== null && isInCooldown(cooldown, locked.now)) {
      return ok({
        kind: "cooldown",
        cooldownState: cooldown,
        now: locked.now.toISOString(),
        notify: await owesCooldownNotice(tx, turnStore, args.wake),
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
    return ok({ kind: "admitted", turn: await admittedTurn(tx, deps, turn) });
  });
}

/**
 * Step 1: the turn this execution key opened. While it holds the
 * conversation it is `admitted` with the rows that are left; every row
 * deleted with its channel fails it `rows_deleted`, which frees the
 * conversation, and is `none`. Once terminal it is `settled`.
 */
async function replay(
  tx: Transaction,
  deps: AdmitWakeDeps,
  locked: LockedConversation,
  replayed: Turn,
): Promise<Result<Admission, AdmitWakeError>> {
  return match(replayed)
    .returnType<Promise<Result<Admission, AdmitWakeError>>>()
    .with({ status: "open" }, async (open) => {
      const turn = await admittedTurn(tx, deps, open);
      if (turn.rows.length > 0) return ok({ kind: "admitted", turn });
      const failed = await deps.turnStore.failTurn(tx, locked, open.executionKey, "rows_deleted");
      return match(failed)
        .returnType<Result<Admission, AdmitWakeError>>()
        .with({ kind: "transitioned" }, () => ok({ kind: "none" }))
        .with({ kind: "stale" }, { kind: "not_found" }, ({ kind }) => {
          // The conversation write holds the open turn open for the transaction.
          throw new Error(`admission: Fail of emptied turn ${open.id} read ${kind}`);
        })
        .exhaustive();
    })
    .with({ status: "completed" }, { status: "failed" }, async () => ok({ kind: "settled" }))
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
    createdAt: turn.createdAt.toISOString(),
  };
}
