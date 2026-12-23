import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { AgentStore } from "../store/index.js";
import type { ResumeTurnArgs, ResumeTurnVerdict } from "./turn-activities.js";

export interface ResumeTurnDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "lockConversationForTurn" | "resumeTurn">;
}

/**
 * Resume (design/turn-workflow.md → States, Pauses): `paused` at generation
 * g → `open`, in one transaction behind the conversation write. A turn found
 * `open` at g is this resume, committed by an earlier attempt, and returns
 * `resumed`; one paused at g carrying an interrupt request stays paused and
 * returns `interrupt_requested`; any other turn is `stale` as found. The
 * workflow holds the turn it admitted, so a missing conversation or turn is a
 * bug.
 */
export async function resumeTurn(
  deps: ResumeTurnDeps,
  args: ResumeTurnArgs,
): Promise<ResumeTurnVerdict> {
  const { conversationId, turnId, generation } = args;
  const verdict = await deps.runInTx(async (tx): Promise<ResumeTurnVerdict> => {
    const locked = await deps.agentStore.lockConversationForTurn(tx, conversationId);
    if (locked === undefined) throw new Error(`resumeTurn: no conversation ${conversationId}`);
    const resumed = await deps.agentStore.resumeTurn(tx, locked, turnId, generation);
    return match(resumed)
      .returnType<ResumeTurnVerdict>()
      .with({ kind: "resumed" }, () => ({ kind: "resumed" }))
      .with({ kind: "interrupt_requested" }, () => ({ kind: "interrupt_requested" }))
      .with({ kind: "stale" }, ({ turn }) => ({
        kind: "stale",
        status: turn.status,
        generation: turn.pauses,
      }))
      .with({ kind: "not_found" }, () => {
        throw new Error(`resumeTurn: no turn ${turnId}`);
      })
      .exhaustive();
  });
  logger.info({ conversationId, turnId, generation, verdict: verdict.kind }, "resumeTurn");
  return verdict;
}
