import type { Result } from "neverthrow";
import type {
  ConversationNotFound,
  InterruptTurnArgs,
  InterruptTurnVerdict,
} from "./turn-activities.js";

/**
 * The interrupt's exit write (design/turn-workflow.md → Busy policy and
 * interrupt). Not built: nothing records a request yet, so no run reaches
 * it, and a call is a bug.
 */
export async function interruptTurn(
  args: InterruptTurnArgs,
): Promise<Result<InterruptTurnVerdict, ConversationNotFound>> {
  throw new Error(`interruptTurn: not built (turn ${args.turnId})`);
}
