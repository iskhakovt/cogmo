import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import type { Transaction, Transactor } from "../../db/index.js";
import type { TransportStore } from "../../transport/store/index.js";
import type { ConversationNotFound } from "../handle-message/turn-activities.js";
import type { LockedConversation, TurnStore } from "../store/turns.js";
import { type OpenStageTurnVerdict, type StageJobArgs, stageOwner } from "./stage-activities.js";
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
    "lockConversationForTurn" | "getTurn" | "findHeldTurn" | "insertOrRecoverPipelineTurn"
  >;
  transportStore: Pick<TransportStore, "insertKeyedPipelineInbound">;
}

/**
 * `openStageTurn`: the stage's prompt, its turn and the run's `turn` phase in
 * one transaction behind the conversation write. It opens a run nothing is
 * opened on and replays its own open; a later phase is never its to take.
 */
export async function openStageTurn(
  deps: OpenStageTurnDeps,
  args: StageJobArgs,
): Promise<Result<OpenStageTurnVerdict, ConversationNotFound>> {
  const own = stageOwner(args.job);
  return deps.runInTx(async (tx) => {
    // Unlocked: the conversation's lock comes before the run's, and names the
    // run's conversation. A run moved since raises 40001 where it is locked.
    const found = await deps.stageRuns.readStageRun(tx, args.runId);
    if (found === undefined) return ok({ kind: "stale", status: null });
    const locked = await deps.turnStore.lockConversationForTurn(tx, found.conversationId);
    if (locked === undefined) return err({ kind: "conversation_not_found" });
    return ok(
      await match(stageStandingOf(found, args))
        .returnType<Promise<OpenStageTurnVerdict>>()
        .with({ at: "none" }, ({ run }) => open(tx, deps, locked, run, args))
        .with({ at: "turn", owner: P.when((owner) => owner === own) }, async ({ turnId }) => {
          const turn = await deps.turnStore.getTurn(tx, turnId);
          if (turn === undefined) throw new Error(`run ${args.runId}: names no turn ${turnId}`);
          return { kind: "opened", turnId, openedAt: turn.createdAt.toISOString() };
        })
        .with({ at: "turn" }, async ({ turnId }) => ({ kind: "held", turnId }))
        .with({ at: P.union("ending", "gate", "over", "elsewhere") }, async ({ run }) => ({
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
  args: StageJobArgs,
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
    executionKey: args.job.workflowId,
    promptInboundId: prompt.id,
  });
  // A cursor leaves `none` with its turn's insert and never returns to it.
  if (!inserted) throw new Error(`turn ${turn.id}: opened before, and run ${runId} names no turn`);
  const run = await deps.stageRuns.lockStageRun(tx, runId);
  if (run === undefined) throw new Error(`run ${runId}: gone since this transaction read it`);
  await deps.stageRuns.openStageTurn(tx, run, { owner: stageOwner(args.job), turnId: turn.id });
  return { kind: "opened", turnId: turn.id, openedAt: turn.createdAt.toISOString() };
}
