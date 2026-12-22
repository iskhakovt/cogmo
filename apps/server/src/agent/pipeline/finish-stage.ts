/**
 * `finishStage` (design/stage-workflow.md → Activities): the ended stage's
 * declared output converted from its turn's reply, and the run advanced, its
 * next stage's `pipeline/stage.due` owed, completed, or failed
 * `artifact_invalid` on a reply that doesn't give it. The
 * conversion runs outside any transaction and its outcome commits in one, so
 * an attempt after that commit bills nothing and one after a lost commit bills
 * the conversion again.
 */

import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import type { Transaction, Transactor } from "../../db/index.js";
import type { LlmProvider } from "../../llm/provider.js";
import { type LlmProviderResolver, ProviderConfigError } from "../../llm/resolver.js";
import { logger } from "../../logger.js";
import { buildPipelineStageDueEvent } from "../../temporal/events.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { cancellable, writeUnlessCancelled } from "../handle-message/attempt-guards.js";
import {
  classifyProviderFailure,
  type ProviderFailure,
  type ProviderFailureKind,
} from "../handle-message/provider-failure.js";
import type { TranscriptStore } from "../store/index.js";
import type { TurnStore } from "../store/turns.js";
import type { StoredContent } from "../stored-content.js";
import { type ArtifactExtractionError, extractStageArtifact } from "./extract-artifact.js";
import { oweFreshEvent } from "./owe-event.js";
import type { StageArtifact } from "./run-types.js";
import type { FinishStageVerdict } from "./stage-activities.js";
import { stageStandingOf } from "./stage-standing.js";
import type { PipelineRunStore, StageCursor } from "./store/index.js";
import type { LockedStageRun, StageRunState, StageRunStore } from "./store/stage-runs.js";
import type { Stage } from "./types.js";

export interface FinishStageDeps {
  runInTx: Transactor;
  runStore: Pick<PipelineRunStore, "getRunWithDefinition">;
  stageRuns: Pick<StageRunStore, "readStageRun" | "lockStageRun" | "advanceRun" | "failStageRun">;
  turnStore: Pick<TurnStore, "getTurn">;
  transcriptStore: Pick<TranscriptStore, "getMessage">;
  resolveProvider: LlmProviderResolver;
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
}

type FinishArgs = StageCursor & {
  /** The attempt's cancellation, which ends its provider call. */
  signal: AbortSignal;
};

/** `due`: the stage's turn `turnId` completed and nothing has finished the stage. */
type Owed<R> =
  { kind: "due"; run: R; turnId: string } | { kind: "settled"; verdict: FinishStageVerdict };

/** What a finish works from: rows the run's turn wrote, and the pinned definition. */
interface EndedStage {
  kind: "ended";
  turnId: string;
  stage: Stage;
  /** Where the run goes, null after the last stage. */
  next: { stageId: string; stageIndex: number; iteration: number } | null;
  reply: { content: StoredContent; model: string };
}

/** What the conversion came to: `settled` when the stage was finished before a provider call. */
type Conversion =
  | { kind: "converted"; result: Result<StageArtifact | null, ArtifactExtractionError> }
  | { kind: "settled"; verdict: FinishStageVerdict }
  | { kind: "provider_failed"; failure: Omit<ProviderFailure, "firstCount"> };

export function finishStage(
  deps: FinishStageDeps,
  args: FinishArgs,
): Promise<Result<FinishStageVerdict, { kind: ProviderFailureKind }>> {
  return cancellable(args.signal, () => finish(deps, args));
}

async function finish(
  deps: FinishStageDeps,
  args: FinishArgs,
): Promise<Result<FinishStageVerdict, { kind: ProviderFailureKind }>> {
  const source = await deps.runInTx(async (tx) => {
    const read = owedAt(await deps.stageRuns.readStageRun(tx, args.runId), args);
    return read.kind === "settled" ? read : loadEndedStage(tx, deps, args, read.turnId);
  });
  if (source.kind === "settled") return ok(source.verdict);

  const conversion = await convert(deps, args, source);
  if (conversion.kind === "settled") return ok(conversion.verdict);
  if (conversion.kind === "provider_failed") {
    const { kind, status } = conversion.failure;
    logger.warn(
      { runId: args.runId, turnId: source.turnId, kind, status },
      "the stage's extraction failed",
    );
    return err({ kind });
  }

  const verdict = await writeUnlessCancelled(deps.runInTx, args.signal, async (tx) => {
    const now = owedAt(await deps.stageRuns.lockStageRun(tx, args.runId), args, source.turnId);
    if (now.kind === "settled") return now.verdict;
    return conversion.result.match<Promise<FinishStageVerdict>>(
      (artifact) => moveOn(tx, deps, now.run, artifact, source.next),
      async ({ detail }) => {
        await deps.stageRuns.failStageRun(tx, now.run, { reason: "artifact_invalid", detail });
        return { kind: "invalid" };
      },
    );
  });
  if (verdict.kind === "advanced") void deps.relay.wake();
  return ok(verdict);
}

/** The run at `next`, whose event the same transaction owes, or `completed` after the last stage. */
async function moveOn(
  tx: Transaction,
  deps: FinishStageDeps,
  run: LockedStageRun,
  artifact: StageArtifact | null,
  next: EndedStage["next"],
): Promise<FinishStageVerdict> {
  await deps.stageRuns.advanceRun(tx, run, artifact, next);
  if (next === null) return { kind: "completed" };
  const { runId, conversationId } = run;
  const { stageIndex, iteration } = next;
  await oweFreshEvent(
    deps.owedEvents,
    tx,
    buildPipelineStageDueEvent({ runId, conversationId, stageIndex, iteration }),
  );
  return { kind: "advanced" };
}

/**
 * What the run is owed at the cursor, by its cell of the ownership table. A
 * run at another cursor reads `advanced`: it leaves an ended stage only by the
 * stage's finish. `turnId`, once read, is the turn the finish is of.
 */
function owedAt<R extends StageRunState>(
  state: R | undefined,
  cursor: StageCursor,
  turnId?: string,
): Owed<R> {
  const settled = (verdict: FinishStageVerdict): Owed<R> => ({ kind: "settled", verdict });
  return match(stageStandingOf(state, cursor))
    .returnType<Owed<R>>()
    .with(
      { at: "ended", turnId: P.when((id) => turnId === undefined || id === turnId) },
      ({ run, turnId }) => ({ kind: "due", run, turnId }),
    )
    .with({ at: "elsewhere" }, () => settled({ kind: "advanced" }))
    .with({ at: "over" }, ({ status, run: { phase, failureReason } }) =>
      settled(finishedVerdict({ status, phase, failureReason })),
    )
    .with({ at: P.union("none", "turn", "ended", "gate") }, ({ run }) =>
      settled({ kind: "stale", status: run.status }),
    )
    .with({ at: "unknown" }, ({ status }) => settled({ kind: "stale", status }))
    .exhaustive();
}

/** The verdict of a terminal run: its own earlier commit read back, or `stale`. */
function finishedVerdict(
  run: Pick<StageRunState, "phase" | "failureReason"> & {
    status: "completed" | "failed" | "cancelled";
  },
): FinishStageVerdict {
  return match(run)
    .returnType<FinishStageVerdict>()
    .with({ status: "completed", phase: "ended" }, () => ({ kind: "completed" }))
    .with({ status: "failed", phase: "ended", failureReason: "artifact_invalid" }, () => ({
      kind: "invalid",
    }))
    .with({ status: P.union("completed", "failed", "cancelled") }, ({ status }) => ({
      kind: "stale",
      status,
    }))
    .exhaustive();
}

/** The stage, its successor and the turn's reply, from rows no retention deletes. */
async function loadEndedStage(
  tx: Transaction,
  deps: FinishStageDeps,
  args: StageCursor,
  turnId: string,
): Promise<EndedStage> {
  const loaded = await deps.runStore.getRunWithDefinition(tx, args.runId);
  const stages = loaded?.definition.compiled.stages;
  const stage = stages?.[args.stageIndex];
  const turn = await deps.turnStore.getTurn(tx, turnId);
  const reply =
    turn?.status === "completed"
      ? await deps.transcriptStore.getMessage(tx, turn.replyMessageId)
      : undefined;
  // The run ended on this turn's Complete, and its rows go only with it.
  if (stage === undefined || reply === undefined) {
    throw new Error(`run ${args.runId}: its ended stage has no reply`);
  }
  const stageIndex = args.stageIndex + 1;
  const next = stages?.[stageIndex];
  return {
    kind: "ended",
    turnId,
    stage,
    next: next === undefined ? null : { stageId: next.id, stageIndex, iteration: args.iteration },
    reply,
  };
}

/** The declared output. Each provider call is made only while the stage is still owed its finish. */
async function convert(
  deps: FinishStageDeps,
  args: FinishArgs,
  { stage, turnId, reply }: EndedStage,
): Promise<Conversion> {
  let stopped: Exclude<Conversion, { kind: "converted" }> | null = null;
  const stop = new Error("the stage's extraction stopped");
  const chat: LlmProvider["chat"] = async (params) => {
    const now = await deps.runInTx(async (tx) =>
      owedAt(await deps.stageRuns.readStageRun(tx, args.runId), args, turnId),
    );
    if (now.kind === "settled") {
      stopped = now;
      throw stop;
    }
    const { provider } = await deps.resolveProvider(reply.model).catch((error: unknown) => {
      // Any other resolution error, a database read's, is no provider's.
      if (!(error instanceof ProviderConfigError)) throw error;
      stopped = { kind: "provider_failed", failure: classifyProviderFailure(error) };
      throw stop;
    });
    args.signal.throwIfAborted();
    try {
      return await provider.chat(params, { signal: args.signal });
    } catch (error) {
      args.signal.throwIfAborted();
      stopped = { kind: "provider_failed", failure: classifyProviderFailure(error) };
      throw stop;
    }
  };
  try {
    const result = await extractStageArtifact({
      output: stage.output,
      finalText: replyText(reply.content),
      provider: { chat },
      model: reply.model,
      stageId: stage.id,
    });
    return { kind: "converted", result };
  } catch (error) {
    if (error === stop && stopped !== null) return stopped;
    throw error;
  }
}

function replyText(content: StoredContent): string {
  if (typeof content === "string") return content;
  return content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
}
