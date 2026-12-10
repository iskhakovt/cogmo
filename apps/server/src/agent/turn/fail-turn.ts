/**
 * Fail as `internal` (design/turn-batching.md → States): a reported run's
 * turn `failed` with its rows back to `pending`, and the cooldown armed, in
 * one transaction behind the conversation write. The failure-mode table's
 * three cases: an open turn fails and arms; a run that failed before
 * admission has no turn and arms; a turn already settled arms nothing, so a
 * failure after the reply committed, a second report, or a re-run after the
 * commit leaves the cooldown as it is.
 */

import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { nextCooldownState } from "../cooldown.js";
import type { ConversationStore } from "../store/index.js";
import type { CooldownState } from "../store/schema.js";
import type { TurnStore } from "../store/turns.js";

export interface FailTurnDeps {
  runInTx: Transactor;
  turnStore: Pick<TurnStore, "lockConversationForTurn" | "failTurn">;
  conversationStore: Pick<ConversationStore, "writeCooldownState">;
}

export interface FailTurnArgs {
  conversationId: string;
  /** The failed run's turn key: `inngest:<runId>`. */
  executionKey: string;
  /** The failure's time, which stamps the cooldown's epoch. */
  now: Date;
}

/**
 * `armed`: the cooldown this failure armed; `failedTurn` says whether a turn
 * was open for the run. `settled`: the run's turn had completed or failed,
 * so nothing was written.
 */
export type FailTurnOutcome =
  | { kind: "armed"; state: CooldownState; failedTurn: boolean }
  | { kind: "settled"; status: "completed" | "failed" };

export type FailTurnError = { kind: "conversation_not_found" };

export async function failTurn(
  deps: FailTurnDeps,
  args: FailTurnArgs,
): Promise<Result<FailTurnOutcome, FailTurnError>> {
  return deps.runInTx(async (tx): Promise<Result<FailTurnOutcome, FailTurnError>> => {
    const locked = await deps.turnStore.lockConversationForTurn(tx, args.conversationId);
    if (locked === undefined) return err({ kind: "conversation_not_found" });
    const arm = async (failedTurn: boolean): Promise<FailTurnOutcome> => {
      const state = nextCooldownState(locked.cooldownState, args.now);
      await deps.conversationStore.writeCooldownState(tx, args.conversationId, state);
      return { kind: "armed", state, failedTurn };
    };
    const failed = await deps.turnStore.failTurn(tx, locked, args.executionKey, "internal");
    return ok(
      await match(failed)
        .returnType<Promise<FailTurnOutcome>>()
        .with({ kind: "transitioned" }, () => arm(true))
        .with({ kind: "not_found" }, () => arm(false))
        .with({ kind: "stale" }, async ({ turn }) =>
          match(turn)
            .returnType<FailTurnOutcome>()
            .with({ status: "completed" }, { status: "failed" }, ({ status }) => ({
              kind: "settled",
              status,
            }))
            // `stale` reads a turn the guard `status = 'open'` refused.
            .with({ status: "open" }, () => {
              throw new Error(`fail: turn ${turn.id} read stale while open`);
            })
            .exhaustive(),
        )
        .exhaustive(),
    );
  });
}
