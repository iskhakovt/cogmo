import { match } from "ts-pattern";
import { loggableDbError } from "../../db/pg-errors.js";
import { logger } from "../../logger.js";
import type { AgentStore } from "../store/index.js";
import { type NotifyTurnDeps, notifyPaused } from "./notify-turn.js";
import type { PauseTurnArgs, PauseTurnVerdict } from "./turn-activities.js";

export interface PauseTurnDeps extends NotifyTurnDeps {
  agentStore: NotifyTurnDeps["agentStore"] & Pick<AgentStore, "pauseTurn">;
}

/**
 * Pause (design/turn-workflow.md → States, Pauses): `open` at generation
 * g − 1 → `paused` at g, in one transaction behind the conversation write. A
 * turn found `paused` at g is this pause, committed by an earlier attempt,
 * and returns `paused`; any other turn is `stale` as found.
 *
 * After the commit, a `paused` verdict at generation 1 sends the pause notice
 * through {@link notifyPaused}, a replay's included: an attempt that
 * committed and died before sending still owes it, and one that sent and died
 * before its result was recorded sends it twice (the residual in Failure
 * modes). A later generation sends none. The notice is best-effort: its
 * failure is logged and leaves the verdict as it is.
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
  const log = logger.child({ conversationId, turnId, generation });
  log.info({ verdict: verdict.kind, reason }, "pauseTurn");
  const owesNotice = match(verdict)
    .with({ kind: "paused", generation: 1 }, () => true)
    .with({ kind: "paused" }, { kind: "stale" }, () => false)
    .exhaustive();
  if (owesNotice) {
    try {
      await notifyPaused(deps, { conversationId, turnId, generation: 1 });
    } catch (error) {
      log.warn({ err: loggableDbError(error) }, "the pause notice failed; the turn stays paused");
    }
  }
  return verdict;
}
