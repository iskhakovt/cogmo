/**
 * A wake's authority (design/turn-batching.md → Admission, step 2): the
 * pending rows a wake may answer, read inside the transaction that opened
 * with the conversation write. Admission and routing read it the same way.
 */

import { match, P } from "ts-pattern";
import type { Transaction } from "../../db/index.js";
import type { TurnWakeOrigin } from "../handle-message/turn-activities.js";
import type { LockedConversation, PendingInbound, Turn, TurnStore } from "../store/turns.js";

/**
 * What woke a turn: a debounce `window` with its trigger inbound (null for an
 * event that names none), a turn's `settlement` naming the settled turn, or a
 * `cooldown_lapse`, which has neither and reads as a window with no trigger.
 */
export type Wake = TurnWakeOrigin;

/**
 * A window's authority, and a lapse wake's: every pending chat row of the
 * conversation, in id order, with no time guard.
 */
export async function windowAuthority(
  tx: Transaction,
  turnStore: Pick<TurnStore, "listPendingInbound">,
  locked: LockedConversation,
): Promise<ReadonlyArray<PendingInbound>> {
  return turnStore.listPendingInbound(tx, locked.conversationId);
}

/**
 * The pending rows `wake` may admit, in id order. A settlement wake runs
 * Consume first, whatever the admission then decides, so its authority is
 * used once: the settled turn's deferred rows still `pending`, and an
 * `abandoned` turn's own rows too. A duplicate's Consume reads `stale` and
 * authorises nothing.
 */
export async function authorisedRows(
  tx: Transaction,
  turnStore: Pick<TurnStore, "listPendingInbound" | "consumeSettlementWake">,
  locked: LockedConversation,
  wake: Wake,
): Promise<ReadonlyArray<PendingInbound>> {
  const pending = await windowAuthority(tx, turnStore, locked);
  return match(wake)
    .returnType<Promise<ReadonlyArray<PendingInbound>>>()
    .with({ origin: "settlement" }, async ({ turnId }) => {
      const consumed = await turnStore.consumeSettlementWake(tx, locked, turnId);
      return match(consumed)
        .returnType<ReadonlyArray<PendingInbound>>()
        .with({ kind: "transitioned" }, ({ turn }) => {
          const authority = new Set([...turn.deferredIds, ...ownRowsInAuthority(turn)]);
          return pending.filter((row) => authority.has(row.id));
        })
        .with({ kind: "stale" }, { kind: "not_found" }, () => [])
        .exhaustive();
    })
    .with({ origin: "window" }, { origin: "cooldown_lapse" }, async () => pending)
    .exhaustive();
}

/**
 * A settled turn's own rows that its settlement wake admits: an `abandoned`
 * or `released` turn's, which arms no cooldown and told the user nothing.
 * Every other exit leaves its own rows to the lapse wake or the next arrival,
 * or answered them.
 */
function ownRowsInAuthority(turn: Turn): ReadonlyArray<string> {
  return match(turn)
    .returnType<ReadonlyArray<string>>()
    .with(
      { status: "failed", failureKind: P.union("abandoned", "released") },
      ({ inboundIds }) => inboundIds,
    )
    .with(
      { status: "failed" },
      { status: "completed" },
      { status: "interrupted" },
      { status: "open" },
      { status: "paused" },
      () => [],
    )
    .exhaustive();
}

/**
 * Whether the wake owes its sender a notice, the in-cooldown notice at
 * admission or the pause notice at routing: a window wake whose trigger is a
 * `user` row. Settlement and lapse wakes, and a window wake with no trigger,
 * owe none.
 */
export async function owesUserNotice(
  tx: Transaction,
  turnStore: Pick<TurnStore, "getInboundBatching">,
  wake: Wake,
): Promise<boolean> {
  return match(wake)
    .returnType<Promise<boolean>>()
    .with({ origin: "window" }, async ({ triggerInboundId }) => {
      if (triggerInboundId === null) return false;
      const trigger = await turnStore.getInboundBatching(tx, triggerInboundId);
      return trigger?.source === "user";
    })
    .with({ origin: "settlement" }, { origin: "cooldown_lapse" }, async () => false)
    .exhaustive();
}
