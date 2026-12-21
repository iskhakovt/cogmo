import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { AgentStore } from "../store/index.js";
import type { PauseTurnArgs, PauseTurnVerdict } from "./turn-activities.js";

export interface PauseTurnDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "lockConversationForTurn" | "pauseTurn">;
}

/**
 * Pause (design/turn-workflow.md → States, Pauses): `open` at generation
 * g − 1 → `paused` at g, in one transaction behind the conversation write. A
 * turn found `paused` at g is this pause, committed by an earlier attempt,
 * and returns `paused`; any other turn is `stale` as found. The pause notice
 * is the workflow's own best-effort `notifyPaused`, after this returns.
 *
 * The workflow holds the turn it admitted, and a held turn keeps its
 * conversation, so a missing conversation or turn is a bug.
 */
export async function pauseTurn(
  deps: PauseTurnDeps,
  args: PauseTurnArgs,
): Promise<PauseTurnVerdict> {
  const { conversationId, turnId, reason, generation } = args;
  const verdict = await deps.runInTx(async (tx): Promise<PauseTurnVerdict> => {
    const locked = await deps.agentStore.lockConversationForTurn(tx, conversationId);
    if (locked === undefined) throw new Error(`pauseTurn: no conversation ${conversationId}`);
    const paused = await deps.agentStore.pauseTurn(tx, locked, turnId, { reason, generation });
    return match(paused)
      .returnType<PauseTurnVerdict>()
      .with({ kind: "paused" }, ({ turn }) => ({ kind: "paused", generation: turn.pauses }))
      .with({ kind: "stale" }, ({ turn }) => ({
        kind: "stale",
        status: turn.status,
        generation: turn.pauses,
      }))
      .with({ kind: "not_found" }, () => {
        throw new Error(`pauseTurn: no turn ${turnId}`);
      })
      .exhaustive();
  });
  logger.info({ conversationId, turnId, generation, verdict: verdict.kind, reason }, "pauseTurn");
  return verdict;
}
