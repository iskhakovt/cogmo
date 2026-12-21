/**
 * The reconciler's abandon (design/turn-workflow.md → Stranded work and the
 * reconciler): Fail with kind `abandoned` on a stranded turn's execution key.
 * `abandoned` arms no cooldown, and its settlement wake admits the turn's own
 * and deferred rows. Fail is the guarded transition, so a lane report and the
 * reconciler settle a turn once, whichever commits first: a turn already
 * terminal reads `settled`.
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
