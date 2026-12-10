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
  PendingInbound,
  TurnBatchSource,
  TurnInboundRow,
  TurnStore,
} from "../store/turns.js";

/**
 * What woke the admission. A `window` wake fires with its trigger inbound,
 * null for an event that names none; a `maxwait` wake with the inbound that
 * started its timer; a `settlement` wake names the settled turn.
 */
export type Wake =
  | { origin: "window"; triggerInboundId: string | null }
  | { origin: "maxwait"; triggerInboundId: string }
  | { origin: "settlement"; turnId: string };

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
  /** The turn's durable id: `inngest:<runId>`. */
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
}

/**
 * What the admission decided. `none`: the wake authorises no pending row.
 * `stale`: a maxwait wake whose inbound is not pending. `deferred`: a
 * turn is open, and holds the wake's rows in its `deferred_ids`. `cooldown`:
 * the cooldown is open on the database's clock; `notify` is whether the wake
 * owes the in-cooldown notice.
 */
export type Admission =
  | { kind: "admitted"; turn: AdmittedTurn }
  | { kind: "none" }
  | { kind: "stale" }
  | { kind: "deferred"; turnId: string }
  | { kind: "cooldown"; cooldownState: CooldownState; now: string; notify: boolean };

export type AdmitWakeError = { kind: "conversation_not_found" };

/**
 * Steps 1–5 of Admission, in one transaction that opens with the conversation
 * write, so every input is read after it: a replay returns the turn its key
 * recorded, with the rows that are left (none left fails it `rows_deleted`,
 * and is `none`); a settlement wake runs Consume first; a wake with no
 * authorised row is `none`; an open turn takes the rows by Defer; an open
 * cooldown claims nothing; otherwise Admit takes the authorised rows of the
 * oldest row's class and defers the other class to the new turn.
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
    if (replayed !== undefined) {
      const turn = await admittedTurn(tx, deps, replayed);
      if (turn.rows.length > 0) return ok({ kind: "admitted", turn });
      // Every row was deleted with its channel: nothing is left to answer, so
      // the turn settles and the conversation is free.
      if (replayed.status === "open") {
        const failed = await turnStore.failTurn(tx, locked, args.executionKey, "rows_deleted");
        // The conversation write holds the open turn open for the transaction.
        if (failed.kind !== "transitioned") {
          throw new Error(`admission: Fail of emptied turn ${replayed.id} read ${failed.kind}`);
        }
      }
      return ok({ kind: "none" });
    }

    const authority = await authorisedRows(tx, deps, locked, args.wake);
    if (authority.kind !== "rows") return ok(authority);
    const authorised = authority.rows;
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
        notify: await owesCooldownNotice(tx, deps, args.wake),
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

type Authority = { kind: "rows"; rows: ReadonlyArray<PendingInbound> } | { kind: "stale" };

/** Step 2: the pending rows this wake may admit. */
async function authorisedRows(
  tx: Transaction,
  deps: AdmitWakeDeps,
  locked: LockedConversation,
  wake: Wake,
): Promise<Authority> {
  const { turnStore } = deps;
  const pending = await turnStore.listPendingInbound(tx, locked.conversationId);
  return match(wake)
    .returnType<Promise<Authority>>()
    .with({ origin: "settlement" }, async ({ turnId }) => {
      // Consume runs whatever the admission's outcome, so the authority is used once.
      const consumed = await turnStore.consumeSettlementWake(tx, locked, turnId);
      return match(consumed)
        .returnType<Authority>()
        .with({ kind: "transitioned" }, ({ turn }) => {
          const deferred = new Set(turn.deferredIds);
          return { kind: "rows", rows: pending.filter((row) => deferred.has(row.id)) };
        })
        .with({ kind: "stale" }, { kind: "not_found" }, () => ({ kind: "rows", rows: [] }))
        .exhaustive();
    })
    .with({ origin: "maxwait" }, async ({ triggerInboundId }) => {
      const trigger = await turnStore.getInboundBatching(tx, triggerInboundId);
      return trigger?.batchStatus === "pending"
        ? { kind: "rows", rows: pending }
        : { kind: "stale" };
    })
    .with({ origin: "window" }, async () => ({ kind: "rows", rows: pending }))
    .exhaustive();
}

/** The cooldown notice goes to a window wake whose trigger is a `user` row. */
async function owesCooldownNotice(
  tx: Transaction,
  deps: AdmitWakeDeps,
  wake: Wake,
): Promise<boolean> {
  if (wake.origin !== "window" || wake.triggerInboundId === null) return false;
  const trigger = await deps.turnStore.getInboundBatching(tx, wake.triggerInboundId);
  return trigger?.source === "user";
}

async function admittedTurn(
  tx: Transaction,
  deps: AdmitWakeDeps,
  turn: {
    id: string;
    batchSource: TurnBatchSource;
    inboundIds: ReadonlyArray<string>;
    probedCooldownEpoch: string | null;
  },
): Promise<AdmittedTurn> {
  return {
    id: turn.id,
    batchSource: turn.batchSource,
    rows: await deps.turnStore.listInboundRows(tx, turn.inboundIds),
    probedCooldownEpoch: turn.probedCooldownEpoch,
  };
}
