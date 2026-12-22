import { match } from "ts-pattern";
import type { Transaction } from "../../db/index.js";
import { buildTurnSettledEvent } from "../../temporal/events.js";
import type { OwedEvent } from "../../temporal/owed/events.js";
import type { TurnFailureKindValue } from "../store/schema.js";
import type { TurnIterationStore } from "../store/turn-iterations.js";
import type { LockedConversation, Turn, TurnStore } from "../store/turns.js";

export interface FailHeldTurnDeps {
  turnStore: Pick<TurnStore, "failTurn"> & Pick<TurnIterationStore, "closeFailedTurnRows">;
}

/**
 * Fail's writes on a turn read held under its conversation's lock, whatever
 * the caller does to the cooldown or the run: the turn `failed` with `kind`, a
 * chat turn's rows back to `pending`, and its open iterations and tool calls
 * closed. Returns the settlement wake those writes owe, for the caller to
 * record in the same transaction.
 */
export async function failHeldTurn(
  tx: Transaction,
  { turnStore }: FailHeldTurnDeps,
  locked: LockedConversation,
  held: Pick<Turn, "id" | "executionKey">,
  kind: TurnFailureKindValue,
): Promise<ReadonlyArray<OwedEvent>> {
  const failed = match(await turnStore.failTurn(tx, locked, held.executionKey, kind))
    .returnType<Turn>()
    .with({ kind: "transitioned" }, ({ turn }) => turn)
    // The conversation write holds the held turn as it is for the transaction.
    .with({ kind: "stale" }, { kind: "not_found" }, (missed) => {
      throw new Error(`fail: turn ${held.id} read ${missed.kind} under its lock`);
    })
    .exhaustive();
  match(await turnStore.closeFailedTurnRows(tx, held.id))
    .with({ kind: "closed" }, () => undefined)
    // The turn this transaction failed is `failed` and exists.
    .with({ kind: "turn_stale" }, { kind: "not_found" }, (missed) => {
      throw new Error(`fail: closing turn ${held.id}'s rows read ${missed.kind}`);
    })
    .exhaustive();
  return match(failed.settlementWake)
    .returnType<ReadonlyArray<OwedEvent>>()
    .with("owed", () => [
      buildTurnSettledEvent({ conversationId: locked.conversationId, turnId: failed.id }),
    ])
    .with("none", "consumed", "redriven", () => [])
    .exhaustive();
}
