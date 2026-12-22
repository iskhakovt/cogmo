/**
 * Pipeline runs over PGlite in every state a stage's use cases can find them
 * in, reached through the use cases themselves: the ownership tests ask each
 * use case about each state (design/stage-workflow.md → Run ownership).
 */

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { match } from "ts-pattern";
import { vi } from "vitest";
import { advanceRun } from "../agent/pipeline/advance-run.js";
import { extractStageArtifact } from "../agent/pipeline/extract-stage-artifact.js";
import { failStageRun } from "../agent/pipeline/fail-stage-run.js";
import { openStageTurn } from "../agent/pipeline/open-stage-turn.js";
import type { StageTurnEnding } from "../agent/pipeline/run-types.js";
import type { StageJob } from "../agent/pipeline/stage-activities.js";
import {
  DrizzlePipelineRunStore,
  DrizzlePipelineStore,
  type StageCursor,
  type StagePosition,
} from "../agent/pipeline/store/index.js";
import { pipelineRuns } from "../agent/pipeline/store/schema.js";
import { DrizzleStageRunStore } from "../agent/pipeline/store/stage-runs.js";
import {
  GATHER,
  IMPLEMENT,
  PLAN_GATE,
  validPipelineDefinition,
} from "../agent/pipeline/test-fixtures.js";
import type { PipelineDefinition } from "../agent/pipeline/types.js";
import { DrizzleAgentStore } from "../agent/store/index.js";
import type { TurnDegradeReasonValue, TurnFailureKindValue } from "../agent/store/schema.js";
import { turns } from "../agent/store/schema.js";
import { completeTurn } from "../agent/turn/complete-turn.js";
import { failTurn } from "../agent/turn/fail-turn.js";
import { recordTurnUserMessage } from "../agent/turn/record-turn-user-message.js";
import type { Database, Transactor } from "../db/index.js";
import type { LlmProvider } from "../llm/provider.js";
import { constantResolver } from "../llm/resolver.js";
import { DrizzleOwedEventStore } from "../temporal/store/index.js";
import { DrizzleTransportStore } from "../transport/store/index.js";
import { seedConversation, TEST_MODEL } from "./agent-store-fixtures.js";
import { assertKind, expectDefined } from "./assertions.js";
import { mockProvider } from "./factories.js";

/** An execution of a stage's workflow; a second `execution` reuses its workflow id. */
export function stageJob(name: string, execution = 1): StageJob {
  return {
    workflowId: `pipeline-stage-runner:${name}`,
    firstExecutionRunId: `${name}-execution-${execution}`,
  };
}

/** The job a test asks for, and the one whose phases it must not write. */
export const J = stageJob("asking");
export const O = stageJob("other");

/** The states of a run at a cursor, the asking job {@link J}'s and {@link O}'s. */
export const STAGE_STATES = [
  "none",
  "turn of J",
  "turn of O",
  "ended of J",
  "ended of O",
  "truncated of J",
  "extracted of J",
  "extracted of O",
  "parked",
  "failed in none",
  "failed with J's turn",
  "failed on J's artifact",
  "failed on O's artifact",
  "completed by J",
  "completed by O",
  "cancelled",
  "at another cursor",
  "queued",
  "no row",
] as const;

export type StageState = (typeof STAGE_STATES)[number];

export interface SeededRun {
  cursor: StageCursor;
  conversationId: string;
  stamp: { profileId: string; model: string };
}

const REPLY = "the stage's reply";
/** An ending whose last iteration {@link stageRunHarness}'s `runLoop` writes: every one but the cap's. */
type LoopEnding =
  | Exclude<StageTurnEnding, { kind: "degraded" }>
  | { kind: "degraded"; reason: Exclude<TurnDegradeReasonValue, "iteration_cap"> };

const REPLIED: LoopEnding = { kind: "replied" };

/** {@link validPipelineDefinition}, its first stage declaring a JSON output with a required `ok`. */
export function jsonOutputDefinition(): PipelineDefinition {
  const definition = validPipelineDefinition();
  definition.stages[GATHER.index] = {
    ...expectDefined(definition.stages[GATHER.index], "first stage"),
    output: {
      kind: "json",
      schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } },
    },
  };
  return definition;
}

export function stageRunHarness(db: Database, tx: Transactor) {
  const agentStore = new DrizzleAgentStore();
  const transportStore = new DrizzleTransportStore();
  const owedEvents = new DrizzleOwedEventStore();
  const chat = vi.fn<LlmProvider["chat"]>();
  const deps = {
    runInTx: tx,
    runStore: new DrizzlePipelineRunStore(),
    stageRuns: new DrizzleStageRunStore(),
    turnStore: agentStore,
    conversationStore: agentStore,
    transcriptStore: agentStore,
    deliveryStore: transportStore,
    transportStore,
    owedEvents,
    relay: { wake: async () => undefined },
    resolveProvider: constantResolver(mockProvider({ chat })),
  };

  /** A run at `stage` on a seeded conversation. */
  async function startRun(
    conv: Pick<SeededRun, "conversationId" | "stamp"> & { userId: string },
    stage: StagePosition,
    definition: PipelineDefinition,
    originTurnId: string | null,
  ): Promise<SeededRun> {
    const { id: definitionId } = await tx((trx) =>
      new DrizzlePipelineStore().insertDefinition(trx, {
        userId: conv.userId,
        name: definition.name,
        sourceText: "s",
        compiled: definition,
      }),
    );
    const run = await tx((trx) =>
      deps.runStore.createRun(trx, {
        definitionId,
        conversationId: conv.conversationId,
        stage,
        originTurnId,
      }),
    );
    return {
      cursor: { runId: run.id, stageIndex: stage.index, iteration: 0 },
      conversationId: conv.conversationId,
      stamp: conv.stamp,
    };
  }

  const seedRun = async (
    stage: StagePosition = GATHER,
    definition: PipelineDefinition = validPipelineDefinition(),
  ) => startRun(await seedConversation(tx), stage, definition, null);

  const open = (run: SeededRun, job: StageJob) =>
    openStageTurn(deps, { ...run.cursor, job }).then((opened) => opened._unsafeUnwrap());

  async function openTurnOf(run: SeededRun, job: StageJob): Promise<string> {
    const opened = await open(run, job);
    assertKind(opened, "opened");
    return opened.turnId;
  }

  /** Write the user row and the last iteration the turn's loop would have left. */
  async function runLoop(run: SeededRun, turnId: string, ending: LoopEnding): Promise<void> {
    const turn = expectDefined(await tx((trx) => agentStore.getTurn(trx, turnId)), "turn");
    await recordTurnUserMessage(
      { runInTx: tx, turnStore: agentStore, transcriptStore: agentStore },
      {
        conversationId: run.conversationId,
        turnId,
        generation: turn.pauses,
        row: {
          ...run.stamp,
          content: "the prompt",
          lastInboundMessageId: expectDefined(turn.inboundIds[0], "prompt row"),
        },
      },
    );
    const at = { turnId, iteration: 1, lease: 1 };
    const emitted = { text: REPLY, toolUseIds: [] };
    await tx(async (trx) => {
      await agentStore.claimIteration(trx, at);
      await agentStore.recordIterationOutcome(trx, {
        ...at,
        verdict:
          ending.kind === "degraded"
            ? {
                status: "degraded",
                reason: ending.reason,
                outcome: { kind: "partial", emitted },
              }
            : {
                status: "completed",
                outcome: {
                  kind: "drained",
                  content: [{ type: "text", text: REPLY }],
                  stopReason: ending.kind === "truncated" ? "max_tokens" : "end_turn",
                  model: TEST_MODEL,
                  usage: { inputTokens: 1, outputTokens: 1 },
                  repaired: null,
                  emitted,
                  head: { length: 1, digest: "0".repeat(64) },
                  verdict: { kind: ending.kind === "truncated" ? "truncated" : "ok" },
                  syntheticMessages: [],
                },
              },
      });
    });
  }

  /** `persistTurn`'s Complete, over the reply `text`. */
  const complete = (run: SeededRun, turnId: string, text = REPLY) =>
    completeTurn(deps, {
      conversationId: run.conversationId,
      turnId,
      reply: () => ({
        ...run.stamp,
        lastInboundMessageId: randomUUID(),
        lastMessageOutputTokens: 1,
        messages: [{ role: "assistant" as const, content: text }],
      }),
      deliveries: { ownerWorkflowId: "stage", rows: [] },
    }).then((completed) => completed._unsafeUnwrap());

  /** The turn's Fail, as its exit, the lane report and the reconciler write it. */
  const fail = (
    run: SeededRun,
    job: StageJob,
    kind: Exclude<TurnFailureKindValue, "rows_deleted" | "released"> = "internal",
  ) =>
    failTurn(deps, {
      conversationId: run.conversationId,
      executionKey: job.workflowId,
      kind,
      writeKey: `turn-failed:${job.workflowId}`,
    }).then((failed) => failed._unsafeUnwrap());

  async function end(run: SeededRun, job: StageJob, ending = REPLIED, text = REPLY) {
    const turnId = await openTurnOf(run, job);
    await runLoop(run, turnId, ending);
    await complete(run, turnId, text);
    return turnId;
  }

  const extract = (run: SeededRun, job: StageJob, signal = new AbortController().signal) =>
    extractStageArtifact(deps, { ...run.cursor, job, signal });

  const advance = (run: SeededRun, job: StageJob) => advanceRun(deps, { ...run.cursor, job });

  /** `reply` as the provider's answer to the next extraction call. */
  function converts(reply: string): void {
    chat.mockResolvedValueOnce({
      content: [{ type: "text", text: reply }],
      stopReason: "end_turn",
      model: TEST_MODEL,
      usage: { inputTokens: 1, outputTokens: 1 },
    });
  }

  async function failOnArtifact(job: StageJob): Promise<SeededRun> {
    const run = await seedRun(GATHER, jsonOutputDefinition());
    await end(run, job);
    converts("not json");
    converts("not json");
    await extract(run, job);
    return run;
  }

  async function extracted(stage: StagePosition, job: StageJob): Promise<SeededRun> {
    const run = await seedRun(stage);
    await end(run, job);
    await extract(run, job);
    return run;
  }

  async function completedBy(job: StageJob): Promise<SeededRun> {
    const run = await extracted(IMPLEMENT, job);
    await advance(run, job);
    return run;
  }

  async function withStatus(status: "queued" | "cancelled"): Promise<SeededRun> {
    const run = await seedRun();
    await db
      .update(pipelineRuns)
      .set({ status, ...(status === "cancelled" && { failureReason: "cancelled_by_user" }) })
      .where(eq(pipelineRuns.id, run.cursor.runId));
    return run;
  }

  /** A run in `state`, and the cursor and conversation a stage asks with. */
  function seedState(state: StageState): Promise<SeededRun> {
    return match(state)
      .returnType<Promise<SeededRun>>()
      .with("none", () => seedRun())
      .with("turn of J", "turn of O", async (held) => {
        const run = await seedRun();
        await openTurnOf(run, held === "turn of J" ? J : O);
        return run;
      })
      .with("ended of J", "ended of O", async (ended) => {
        const run = await seedRun();
        await end(run, ended === "ended of J" ? J : O);
        return run;
      })
      .with("truncated of J", async () => {
        const run = await seedRun();
        await end(run, J, { kind: "truncated" });
        return run;
      })
      .with("extracted of J", () => extracted(GATHER, J))
      .with("extracted of O", () => extracted(GATHER, O))
      .with("parked", async () => {
        const run = await seedRun(PLAN_GATE);
        await tx((trx) => deps.runStore.parkAtGate(trx, run.cursor));
        return run;
      })
      .with("failed in none", async () => {
        const run = await seedRun();
        await failStageRun(deps, {
          ...run.cursor,
          job: null,
          replacing: null,
          failure: { reason: "unknown_stage", detail: null },
        });
        return run;
      })
      .with("failed with J's turn", async () => {
        const run = await seedRun();
        await openTurnOf(run, J);
        await fail(run, J);
        return run;
      })
      .with("failed on J's artifact", () => failOnArtifact(J))
      .with("failed on O's artifact", () => failOnArtifact(O))
      .with("completed by J", () => completedBy(J))
      .with("completed by O", () => completedBy(O))
      .with("cancelled", () => withStatus("cancelled"))
      .with("queued", () => withStatus("queued"))
      .with("at another cursor", async () => {
        const run = await extracted(GATHER, J);
        await advance(run, J);
        return run;
      })
      .with("no row", async () => {
        const run = await seedRun();
        await db.delete(pipelineRuns).where(eq(pipelineRuns.id, run.cursor.runId));
        return run;
      })
      .exhaustive();
  }

  /** Every run and turn row, for a test that a refusal wrote nothing. */
  const rows = async () => ({
    runs: await db.select().from(pipelineRuns).orderBy(pipelineRuns.id),
    turns: await db.select().from(turns).orderBy(turns.id),
  });

  const readRun = async (run: SeededRun) =>
    expectDefined(
      (await db.select().from(pipelineRuns).where(eq(pipelineRuns.id, run.cursor.runId)))[0],
      "run",
    );

  return {
    deps,
    chat,
    startRun,
    seedRun,
    seedState,
    open,
    openTurnOf,
    runLoop,
    complete,
    end,
    fail,
    extract,
    advance,
    converts,
    rows,
    readRun,
  };
}
