/**
 * Fail with kind `abandoned` on a turn's execution key: the reconciler's for a
 * stranded turn (design/turn-workflow.md → Stranded work and the reconciler),
 * and a handover's for a held chat turn (design/temporal-rebuild.md).
 * `abandoned` arms no cooldown, and its settlement wake admits the turn's own
 * and deferred rows. Fail is the guarded transition, so a turn is settled
 * once, whichever caller or lane report commits first: one already abandoned
 * reads `failed` again, and any other terminal turn `settled`.
 */

import type { Result } from "neverthrow";
import type {
  ConversationNotFound,
  FailTurnAndArmArgs,
  FailTurnVerdict,
  StrandedTurn,
} from "../../handle-message/turn-activities.js";

export interface AbandonTurnDeps {
  /** Fail over the kind (`turn/fail-turn.ts`). */
  failTurn(args: FailTurnAndArmArgs): Promise<Result<FailTurnVerdict, ConversationNotFound>>;
}

/** The abandon's Fail write key: one per turn execution. */
function abandonedWriteKey(executionKey: string): string {
  return `abandoned:${executionKey}`;
}

export function abandonTurn(
  deps: AbandonTurnDeps,
  args: StrandedTurn,
): Promise<Result<FailTurnVerdict, ConversationNotFound>> {
  return deps.failTurn({
    conversationId: args.conversationId,
    executionKey: args.executionKey,
    kind: "abandoned",
    writeKey: abandonedWriteKey(args.executionKey),
  });
}
