import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import type { Transaction, Transactor } from "../../db/index.js";
import type { TransportStore } from "../../transport/store/index.js";
import type { ConversationNotFound } from "../handle-message/turn-activities.js";
import type { LockedConversation, TurnStore } from "../store/turns.js";
import { isSpentJob } from "./spent-job.js";
import type { OpenStageTurnArgs, OpenStageTurnVerdict } from "./stage-activities.js";
import { buildStagePrompt, stageInboundKey } from "./stage-prompt.js";
import { stageStandingOf } from "./stage-standing.js";
import type { PipelineRunStore } from "./store/index.js";
import type { StageRunState, StageRunStore } from "./store/stage-runs.js";

export interface OpenStageTurnDeps {
  runInTx: Transactor;
  runStore: Pick<PipelineRunStore, "getRunWithDefinition">;
  stageRuns: Pick<StageRunStore, "readStageRun" | "lockStageRun" | "openStageTurn">;
  turnStore: Pick<
    TurnStore,
    | "lockConversationForTurn"
    | "findTurnByExecutionKey"
    | "getTurn"
    | "findHeldTurn"
    | "insertOrRecoverPipelineTurn"
  >;
  transportStore: Pick<TransportStore, "insertKeyedPipelineInbound">;
}

/**
 * `openStageTurn`: the stage's prompt, its turn and the run's `turn` phase in
 * one transaction behind the conversation write. It opens a run nothing is
 * opened on, and answers a held turn its workflow id owns as opened; a later
 * phase is never its to take. A spent job is told so ahead of the phase and of
 * any held turn: it can open nothing.
 */
export async function openStageTurn(
  deps: OpenStageTurnDeps,
  args: OpenStageTurnArgs,
): Promise<Result<OpenStageTurnVerdict, ConversationNotFound>> {
  return deps.runInTx(async (tx) => {
    // Unlocked: the conversation's lock comes before the run's, and names the
    // run's conversation. A run moved since raises 40001 where it is locked.
    const found = await deps.stageRuns.readStageRun(tx, args.runId);
    if (found === undefined) return ok({ kind: "stale", status: null });
    const locked = await deps.turnStore.lockConversationForTurn(tx, found.conversationId);
    if (locked === undefined) return err({ kind: "conversation_not_found" });
    if (await isSpentJob(tx, deps.turnStore, found, args.workflowId)) return ok({ kind: "spent" });
    return ok(
      await match(stageStandingOf(found, args))
        .returnType<Promise<OpenStageTurnVerdict>>()
        .with({ at: "none" }, ({ run }) => open(tx, deps, locked, run, args))
        .with({ at: "turn" }, async ({ turnId }) => {
          const turn = await deps.turnStore.getTurn(tx, turnId);
          if (turn === undefined) throw new Error(`run ${args.runId}: names no turn ${turnId}`);
          return turn.executionKey === args.workflowId
            ? { kind: "opened", turnId, openedAt: turn.createdAt.toISOString() }
            : { kind: "held", turnId };
        })
        .with({ at: P.union("ended", "gate", "over", "elsewhere") }, async ({ run }) => ({
          kind: "stale",
          status: run.status,
        }))
        .with({ at: "unknown" }, async ({ status }) => ({ kind: "stale", status }))
        .exhaustive(),
    );
  });
}

async function open(
  tx: Transaction,
  deps: OpenStageTurnDeps,
  locked: LockedConversation,
  { runId, conversationId, status }: StageRunState,
  args: OpenStageTurnArgs,
): Promise<OpenStageTurnVerdict> {
  const loaded = await deps.runStore.getRunWithDefinition(tx, runId);
  const definition = loaded?.definition.compiled;
  const stage = definition?.stages[args.stageIndex];
  // `loadStageRun` answers every other stage before a job opens one.
  if (loaded === undefined || definition === undefined || stage?.kind !== "agentic") {
    return { kind: "stale", status };
  }
  const held = await deps.turnStore.findHeldTurn(tx, conversationId);
  if (held !== undefined) return { kind: "held", turnId: held.id };

  const prompt = await deps.transportStore.insertKeyedPipelineInbound(tx, {
    conversationId,
    content: buildStagePrompt({ definition, stage, stageOutputs: loaded.run.stageOutputs }),
    platformTs: locked.now,
    idempotencyKey: stageInboundKey(runId, stage.id, args.iteration),
  });
  const { turn, inserted } = await deps.turnStore.insertOrRecoverPipelineTurn(tx, locked, {
    executionKey: args.workflowId,
    promptInboundId: prompt.id,
  });
  // A cursor leaves `none` with its turn's insert, and a restart returns it
  // there with that turn terminal, whose job is spent.
  if (!inserted) throw new Error(`turn ${turn.id}: opened before, and run ${runId} names no turn`);
  const run = await deps.stageRuns.lockStageRun(tx, runId);
  if (run === undefined) throw new Error(`run ${runId}: gone since this transaction read it`);
  await deps.stageRuns.openStageTurn(tx, run, turn.id);
  return { kind: "opened", turnId: turn.id, openedAt: turn.createdAt.toISOString() };
}
