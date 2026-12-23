import type { Transactor } from "../../db/index.js";
import type { AgentStore } from "../store/index.js";
import type { LoadTurnFlagsArgs, TurnFlags } from "./turn-activities.js";

export interface LoadTurnFlagsDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "getTurn">;
}

/**
 * What `decide` reads at a safe point (design/turn-workflow.md → Decide): the
 * turn's status, its pause generation, `turns.pauses`, and whether a request
 * to stop it is recorded. A read that writes nothing. The workflow holds the
 * turn it admitted, so a missing turn is a bug.
 */
export async function loadTurnFlags(
  deps: LoadTurnFlagsDeps,
  args: LoadTurnFlagsArgs,
): Promise<TurnFlags> {
  const turn = await deps.runInTx((tx) => deps.agentStore.getTurn(tx, args.turnId));
  if (turn === undefined) throw new Error(`loadTurnFlags: no turn ${args.turnId}`);
  return {
    status: turn.status,
    generation: turn.pauses,
    interruptRequested: turn.interruptWakeId !== null,
  };
}
