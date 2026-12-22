/**
 * `extractStageArtifact` (design/stage-workflow.md → Activities): the stage's
 * declared output from its completed turn's reply, stored in the checkpoint
 * before the advance reads it. The conversion is billed, so each provider call
 * is made only while the run still stands `ended` under the job, and an
 * outcome an earlier attempt or another job committed is read back.
 */

import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import type { Transaction, Transactor } from "../../db/index.js";
import type { LlmProvider } from "../../llm/provider.js";
import { type LlmProviderResolver, ProviderConfigError } from "../../llm/resolver.js";
import { logger } from "../../logger.js";
import { cancellable, writeUnlessCancelled } from "../handle-message/attempt-guards.js";
import {
  classifyProviderFailure,
  type ProviderFailure,
  type ProviderFailureKind,
} from "../handle-message/provider-failure.js";
import type { TranscriptStore } from "../store/index.js";
import type { TurnStore } from "../store/turns.js";
import type { StoredContent } from "../stored-content.js";
import {
  type ArtifactExtractionError,
  extractStageArtifact as convertReply,
} from "./extract-artifact.js";
import type { StageArtifact } from "./run-types.js";
import {
  type ExtractStageArtifactVerdict,
  type StageJobArgs,
  stageOwner,
} from "./stage-activities.js";
import { stageStandingOf } from "./stage-standing.js";
import type { PipelineRunStore } from "./store/index.js";
import type { StageRunState, StageRunStore } from "./store/stage-runs.js";
import type { Stage } from "./types.js";

export interface ExtractStageArtifactDeps {
  runInTx: Transactor;
  runStore: Pick<PipelineRunStore, "getRunWithDefinition">;
  stageRuns: Pick<
    StageRunStore,
    "readStageRun" | "lockStageRun" | "getStageCheckpoint" | "storeArtifact" | "failStageRun"
  >;
  turnStore: Pick<TurnStore, "getTurn">;
  transcriptStore: Pick<TranscriptStore, "getMessage">;
  resolveProvider: LlmProviderResolver;
}

type ExtractArgs = StageJobArgs & {
  /** The attempt's cancellation, which ends its provider call. */
  signal: AbortSignal;
};

/** `due`: the job's own ended stage, with nothing extracted. */
type Extraction<R> =
  | { kind: "due"; run: R; turnId: string }
  | { kind: "settled"; verdict: ExtractStageArtifactVerdict };

/** What the conversion came to: `moved` when the run left the job before a provider call. */
type Conversion =
  | { kind: "converted"; result: Result<StageArtifact | null, ArtifactExtractionError> }
  | { kind: "moved" }
  | { kind: "provider_failed"; failure: Omit<ProviderFailure, "step"> };

export function extractStageArtifact(
  deps: ExtractStageArtifactDeps,
  args: ExtractArgs,
): Promise<Result<ExtractStageArtifactVerdict, { kind: ProviderFailureKind }>> {
  return cancellable(args.signal, () => extract(deps, args));
}

async function extract(
  deps: ExtractStageArtifactDeps,
  args: ExtractArgs,
): Promise<Result<ExtractStageArtifactVerdict, { kind: ProviderFailureKind }>> {
  const source = await deps.runInTx(async (tx) => {
    const read = await readExtraction(
      tx,
      deps,
      args,
      await deps.stageRuns.readStageRun(tx, args.runId),
    );
    return read.kind === "settled" ? read : loadReply(tx, deps, args, read.turnId);
  });
  if (source.kind === "settled") return ok(source.verdict);
  const { stage, reply, turnId } = source;

  const conversion = await convert(deps, args, stage, reply);
  if (conversion.kind === "provider_failed") {
    const { kind, status } = conversion.failure;
    logger.warn({ runId: args.runId, turnId, kind, status }, "the stage's extraction failed");
    return err({ kind });
  }

  const verdict = await writeUnlessCancelled(deps.runInTx, args.signal, async (tx) => {
    const now = await readExtraction(
      tx,
      deps,
      args,
      await deps.stageRuns.lockStageRun(tx, args.runId),
    );
    if (now.kind === "settled") return now.verdict;
    if (conversion.kind === "moved") {
      // An ending never returns to an owner that lost it.
      throw new Error(`run ${args.runId}: its ending came back to the job`);
    }
    return conversion.result.match<Promise<ExtractStageArtifactVerdict>>(
      async (artifact) => {
        await deps.stageRuns.storeArtifact(tx, now.run, artifact);
        return { kind: "extracted" };
      },
      async ({ detail }) => {
        await deps.stageRuns.failStageRun(tx, now.run, { reason: "artifact_invalid", detail });
        return { kind: "invalid" };
      },
    );
  });
  return ok(verdict);
}

/** What the run holds of the job's extraction, by its cell of the ownership table. */
async function readExtraction<R extends StageRunState>(
  tx: Transaction,
  deps: Pick<ExtractStageArtifactDeps, "stageRuns">,
  args: StageJobArgs,
  state: R | undefined,
): Promise<Extraction<R>> {
  const own = stageOwner(args.job);
  const isOwn = (owner: string | null): boolean => owner === own;
  const settled = (verdict: ExtractStageArtifactVerdict): Extraction<R> => ({
    kind: "settled",
    verdict,
  });
  return match(stageStandingOf(state, args))
    .returnType<Promise<Extraction<R>>>()
    .with({ at: "ending", phase: "extracted", owner: P.when(isOwn) }, async () =>
      settled({ kind: "extracted" }),
    )
    .with({ at: "ending", phase: "ended", owner: P.when(isOwn) }, async ({ run, turnId }) => {
      const checkpoint = await deps.stageRuns.getStageCheckpoint(tx, args.runId);
      return checkpoint?.kind === "ended" && checkpoint.ending.kind === "replied"
        ? { kind: "due", run, turnId }
        : settled({ kind: "stale", status: run.status });
    })
    .with({ at: "over", status: "failed" }, async ({ run }) =>
      settled(
        run.failureReason === "artifact_invalid" && run.phase === "ended" && isOwn(run.owner)
          ? { kind: "invalid" }
          : { kind: "stale", status: run.status },
      ),
    )
    .with({ at: P.union("none", "turn", "ending", "gate", "over", "elsewhere") }, async ({ run }) =>
      settled({ kind: "stale", status: run.status }),
    )
    .with({ at: "unknown" }, async ({ status }) => settled({ kind: "stale", status }))
    .exhaustive();
}

/** The stage and the turn's reply, from rows no retention deletes. */
async function loadReply(
  tx: Transaction,
  deps: ExtractStageArtifactDeps,
  args: StageJobArgs,
  turnId: string,
): Promise<{
  kind: "reply";
  turnId: string;
  stage: Stage;
  reply: { content: StoredContent; model: string };
}> {
  const loaded = await deps.runStore.getRunWithDefinition(tx, args.runId);
  const stage = loaded?.definition.compiled.stages[args.stageIndex];
  const turn = await deps.turnStore.getTurn(tx, turnId);
  const reply =
    turn?.status === "completed"
      ? await deps.transcriptStore.getMessage(tx, turn.replyMessageId)
      : undefined;
  // The run ended on this turn's Complete, and its rows go only with it.
  if (stage === undefined || reply === undefined) {
    throw new Error(`run ${args.runId}: its ended stage has no reply`);
  }
  return { kind: "reply", turnId, stage, reply };
}

async function convert(
  deps: ExtractStageArtifactDeps,
  args: ExtractArgs,
  stage: Stage,
  reply: { content: StoredContent; model: string },
): Promise<Conversion> {
  let stopped: Exclude<Conversion, { kind: "converted" }> | null = null;
  const stop = new Error("the stage's extraction stopped");
  const chat: LlmProvider["chat"] = async (params) => {
    const read = await deps.runInTx(async (tx) =>
      readExtraction(tx, deps, args, await deps.stageRuns.readStageRun(tx, args.runId)),
    );
    if (read.kind === "settled") {
      stopped = { kind: "moved" };
      throw stop;
    }
    const { provider } = await deps.resolveProvider(reply.model).catch((error: unknown) => {
      // Any other resolution error, a database read's, is no provider's.
      if (!(error instanceof ProviderConfigError)) throw error;
      stopped = { kind: "provider_failed", failure: classifyProviderFailure(error) };
      throw stop;
    });
    try {
      return await provider.chat(params, { signal: args.signal });
    } catch (error) {
      args.signal.throwIfAborted();
      stopped = { kind: "provider_failed", failure: classifyProviderFailure(error) };
      throw stop;
    }
  };
  try {
    const result = await convertReply({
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
