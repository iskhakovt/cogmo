import type { Durable } from "../../inngest/durable.js";
import {
  type LoadTurnHistoryDeps,
  loadTurnHistory,
  type TurnHistory,
  TurnRowMissingError,
} from "../conversation/load-turn-history.js";
import type { TurnStore } from "../store/turns.js";
import { asNonRetriable } from "../turn-step-runner.js";

export interface TurnTranscript {
  /** The compacted view with stored turn contexts. */
  history: TurnHistory;
  /** The turn's own user row, `turns.user_message_id`. */
  turn: { id: string; createdAt: string };
}

/**
 * The compacted view with stored turn contexts, plus the turn's own row, the
 * one `turns.user_message_id` names (see `loadTurnHistory`). In a step so a `/compact`
 * landing mid-run can't shift the history between invocations.
 *
 * Step: `load-turn-transcript`.
 */
export async function loadTurnTranscript(
  step: Durable,
  deps: LoadTurnHistoryDeps & { agentStore: Pick<TurnStore, "getTurn"> },
  args: { conversationId: string; turnId: string },
): Promise<TurnTranscript> {
  const history = await step.run("load-turn-transcript", async () => {
    const turn = await deps.runInTx((tx) => deps.agentStore.getTurn(tx, args.turnId));
    // `create-user-message` set it before this step.
    const turnUserMessageId = turn?.userMessageId ?? null;
    if (turnUserMessageId === null) {
      throw asNonRetriable(new Error(`turn ${args.turnId} has no user row`));
    }
    try {
      return await loadTurnHistory(deps, {
        conversationId: args.conversationId,
        turnRow: { kind: "message", id: turnUserMessageId },
      });
    } catch (err) {
      if (err instanceof TurnRowMissingError) throw asNonRetriable(err);
      throw err;
    }
  });
  const turn = history.turn;
  if (turn === null) throw new Error("load-turn-transcript returned no turn row");
  return { history, turn };
}
