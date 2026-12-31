/**
 * The turn's user row (design/turn-batching.md → What reads the turn): the
 * insert, the turn's origin and `turns.user_message_id` in one transaction, so a re-run after
 * the commit finds the id set and writes nothing. One user row per execution.
 */

import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { MemoryOrigin } from "../memory-tags.js";
import type { TranscriptStore, TurnOriginStore } from "../store/index.js";
import type { TurnStore } from "../store/turns.js";

export interface RecordTurnUserMessageDeps {
  runInTx: Transactor;
  turnStore: Pick<TurnStore, "getTurn" | "setTurnUserMessage">;
  transcriptStore: Pick<TranscriptStore, "insertMessage"> &
    Pick<TurnOriginStore, "recordTurnOrigin">;
}

/** The user row, as `insertMessage` writes it on the turn's conversation. */
export type TurnUserRow = Omit<
  Parameters<TranscriptStore["insertMessage"]>[1],
  "conversationId" | "role" | "firstInboundMessageId"
>;

export interface RecordTurnUserMessageArgs {
  conversationId: string;
  turnId: string;
  /** The pause generation the writer runs at; the row is written only at it. */
  generation: number;
  row: TurnUserRow;
  /** Whose words the turn holds, by the profile its writer loaded. */
  origin: MemoryOrigin;
}

/**
 * The turn settled before its user row was written, for its writer: it
 * failed, and its rows are released, or it paused, or it resumed at a later
 * generation, whose own attempt writes the row.
 */
export type RecordTurnUserMessageError = { kind: "turn_settled" };

export async function recordTurnUserMessage(
  deps: RecordTurnUserMessageDeps,
  args: RecordTurnUserMessageArgs,
): Promise<Result<{ userMessageId: string }, RecordTurnUserMessageError>> {
  return deps.runInTx(async (tx) => {
    const turn = await deps.turnStore.getTurn(tx, args.turnId);
    if (turn === undefined) throw new Error(`user row: no turn ${args.turnId}`);
    if (turn.userMessageId !== null) return ok({ userMessageId: turn.userMessageId });
    if (turn.status !== "open" || turn.pauses !== args.generation) {
      return err({ kind: "turn_settled" });
    }
    const inserted = await deps.transcriptStore.insertMessage(tx, {
      ...args.row,
      conversationId: args.conversationId,
      role: "user",
      // A turn with a `turns` row names its batch there.
      firstInboundMessageId: null,
    });
    const set = await deps.turnStore.setTurnUserMessage(tx, turn.id, args.generation, inserted.id);
    return match(set)
      .returnType<Promise<Result<{ userMessageId: string }, RecordTurnUserMessageError>>>()
      .with({ kind: "transitioned" }, async () => {
        await deps.transcriptStore.recordTurnOrigin(tx, turn.id, args.origin);
        return ok({ userMessageId: inserted.id });
      })
      .with({ kind: "stale" }, { kind: "not_found" }, ({ kind }) => {
        // Read open at the generation with no user row in this transaction a statement ago.
        throw new Error(`user row: turn ${turn.id} read ${kind}`);
      })
      .exhaustive();
  });
}
