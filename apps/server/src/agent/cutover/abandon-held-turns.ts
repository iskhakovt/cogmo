import { ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { DispatchError } from "../../temporal/flow/dispatcher.js";
import type { AgentStore } from "../store/index.js";
import { type AbandonTurnDeps, abandonTurn } from "../turn/reconcile/abandon-turn.js";
import type { Handover } from "./handover.js";

export interface AbandonHeldTurnsDeps extends AbandonTurnDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "listHeldChatTurns">;
}

/**
 * The held chat turns' re-arm: each one, whose workflow went with its engine,
 * abandoned as the reconciler abandons a stranded turn. Its rows go back to
 * waiting and its owed settlement wake admits them; it arms no cooldown. A
 * stage's held turn is {@link rearmStages}'s. Resolves to the number abandoned.
 */
export async function abandonHeldTurns(
  deps: AbandonHeldTurnsDeps,
  handover: Handover,
): Promise<Result<number, DispatchError>> {
  const held = await deps.runInTx((tx) =>
    deps.agentStore.listHeldChatTurns(tx, { createdBefore: handover.createdAt }),
  );
  let abandoned = 0;
  for (const { turnId, conversationId, executionKey } of held) {
    const failed = await abandonTurn(deps, { turnId, conversationId, executionKey });
    abandoned += failed.match(
      (verdict) =>
        match(verdict)
          .with({ kind: "failed" }, () => 1)
          // Settled since the list was read.
          .with({ kind: P.union("settled", "superseded", "no_turn", "armed") }, () => 0)
          .exhaustive(),
      // The conversation went, and its turns with it.
      () => 0,
    );
  }
  return ok(abandoned);
}
