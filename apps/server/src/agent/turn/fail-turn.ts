/**
 * Fail as `internal` inside the keyed cooldown write (design/turn-batching.md
 * → States, After a failure): a reported run's turn `failed` with its rows
 * back to `pending`, and the cooldown armed, in one transaction behind the
 * conversation write. The epoch is the database's `now()`. Its cases:
 *
 * - The blob holds this write's key: the write committed before, and returns
 *   the recorded blob, advancing nothing.
 * - An open turn fails and arms; a run that failed before admission has no
 *   turn and arms.
 * - A turn already settled arms nothing and writes nothing: a failure after
 *   the reply committed, or a report under another key for a failed turn.
 *   A retry re-derives the same outcome from the terminal turn.
 * - Past the attempt's `deadline` once the conversation write is held, it
 *   writes nothing: an attempt the server timed out keeps running, and
 *   committing then could land after a later report's write.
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
  turnStore: Pick<TurnStore, "lockConversationForTurn" | "failTurn" | "findTurnByExecutionKey">;
  conversationStore: Pick<ConversationStore, "writeCooldownState">;
}

export interface FailTurnArgs {
  conversationId: string;
  /** The failed run's turn key: `inngest:<runId>`. */
  executionKey: string;
  /** The write's key: the report's `conversation/errored` id. */
  writeKey: string;
  /** The attempt's fence, in milliseconds since the epoch on this process's clock. */
  deadline: number;
}

/**
 * `armed`: the cooldown this write armed, now or when it first committed;
 * `failedTurn` says whether a turn was open for the run. `settled`: the run's
 * turn had completed or failed, so nothing was written.
 */
export type FailTurnOutcome =
  | { kind: "armed"; state: CooldownState; failedTurn: boolean }
  | { kind: "settled"; status: "completed" | "failed" };

export type FailTurnError = { kind: "conversation_not_found" } | { kind: "attempt_expired" };

export async function failTurn(
  deps: FailTurnDeps,
  args: FailTurnArgs,
): Promise<Result<FailTurnOutcome, FailTurnError>> {
  return deps.runInTx(async (tx): Promise<Result<FailTurnOutcome, FailTurnError>> => {
    const locked = await deps.turnStore.lockConversationForTurn(tx, args.conversationId);
    if (locked === undefined) return err({ kind: "conversation_not_found" });
    if (Date.now() >= args.deadline) return err({ kind: "attempt_expired" });
    const recorded = locked.cooldownState;
    if (recorded?.writeKey === args.writeKey) {
      const turn = await deps.turnStore.findTurnByExecutionKey(tx, args.executionKey);
      return ok({ kind: "armed", state: recorded, failedTurn: turn !== undefined });
    }
    const arm = async (failedTurn: boolean): Promise<FailTurnOutcome> => {
      const state: CooldownState = {
        ...nextCooldownState(recorded, locked.now),
        writeKey: args.writeKey,
      };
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
