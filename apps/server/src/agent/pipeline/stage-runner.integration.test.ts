/// <reference path="../../../test/vitest.d.ts" />

/**
 * `pipelineStageWorkflow` and `report-stage-failure` on the dev server
 * (design/stage-workflow.md → Tests), over the functions and activities
 * `bootstrap()` registers and the file's database: a stage with tools, a gate,
 * the origin wait, a held conversation, results lost after their commit,
 * activities out of attempts, native cancels, terminations and their report,
 * the pause and its controls, continue-as-new, replies that fail the run, and
 * the reconciler's part. A test stands in for one activity through `faults`,
 * and starts a stage under the test bundle's short waits where a wait would
 * outlast it.
 *
 * The pipeline's name, its stages, its prompts and its replies are planted
 * texts: no recorded history and no log line may hold one. The model is a
 * stub, so the file has no cassette.
 */

import { randomUUID } from "node:crypto";
import { WorkflowNotFoundError } from "@temporalio/client";
import { ApplicationFailure } from "@temporalio/common";
import { asc, eq } from "drizzle-orm";
import { ok } from "neverthrow";
import { isMatching, P } from "ts-pattern";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "../../db/index.js";
import { bootstrap } from "../../index.js";
import { anthropicAttachmentLimits } from "../../llm/attachment-limits.js";
import type { LlmProvider } from "../../llm/provider.js";
import type { ChatOptions, ChatParams, ChatStreamFrame } from "../../llm/types.js";
import { type ActivityGroup, mergeActivityGroups } from "../../temporal/activity-groups.js";
import {
  buildPipelineStageDueEvent,
  buildPipelineStageResumeEvent,
  buildTurnResumeRequestedEvent,
} from "../../temporal/events.js";
import { FLOW_CAPS, flowWorkflowId } from "../../temporal/flow/dispatcher.js";
import type { OwedEvent } from "../../temporal/owed/events.js";
import {
  type FlowHarness,
  readableHistory,
  recordHistory,
  startFlowHarness,
  until,
  wait,
} from "../../temporal/test/harness.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import {
  addTestDirectClient,
  entryText,
  FeedReader,
  type TestDirectClient,
} from "../../test/direct-client.js";
import { HANDOVER_ID, handoverAfter } from "../../test/handovers.js";
import { createIsolatedUser } from "../../test/isolated-user.js";
import { channelSessions, channels, replyDeliveries } from "../../transport/store/schema.js";
import { rearmStages } from "../cutover/rearm-stages.js";
import { turnControlUpdate } from "../handle-message/turn-control.js";
import { turnIterations, turnToolResults } from "../store/schema/turns.js";
import { conversations, pendingMemories, profiles, turns } from "../store/schema.js";
import { failTurn } from "../turn/fail-turn.js";
import { createTurnReconcileActivities } from "../turn/reconcile/create-turn-reconcile-activities.js";
import { RECONCILE_GRACE_MS, temporalOwnerWorkflows } from "../turn/reconcile/owner-workflows.js";
import { resumePipelineRun } from "./resume-run.js";
import { pipelineStageFunctions } from "./stage-functions.js";
import { stageStateQuery } from "./stage-runner.workflow.js";
import { pipelineRuns } from "./store/schema.js";
import { DrizzleStageRunStore } from "./store/stage-runs.js";
import type { PipelineDefinition, Stage } from "./types.js";

/** Every line the process and its worker log, children's included. */
const { logLines } = vi.hoisted(() => ({ logLines: [] as string[] }));
vi.mock("../../logger.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../logger.js")>();
  const logger = original.createLogger({
    write: (line: string) => {
      logLines.push(line);
    },
  });
  logger.level = "info";
  return { ...original, logger };
});

const PIPELINE = "planted-pipeline-8c21";
const FIRST = "planted-first-41ab";
const SECOND = "planted-second-9d07";
const GATE = "planted-gate-77f3";
const INSTRUCTIONS = "planted-instructions-5e90";
const REPLY = "planted-reply-2b6d";
const TOOL_CONTENT = "planted-tool-input-c418";
const REFUSAL = "planted-refusal-06fe";
const APOLOGY = "planted-apology-93bd";
const CONTENT = [
  PIPELINE,
  FIRST,
  SECOND,
  GATE,
  INSTRUCTIONS,
  REPLY,
  TOOL_CONTENT,
  REFUSAL,
  APOLOGY,
];

const usage = { inputTokens: 10, outputTokens: 5 };

type StopReason = "end_turn" | "max_tokens" | "refusal";

/** The model as the running test sets it; `calls` counts what reached it. */
const model = {
  stream: replies(REPLY, "end_turn"),
  convert: async (_params: ChatParams, _options?: ChatOptions): Promise<string> => "{}",
  calls: { stream: 0, convert: 0 },
};

function replies(text: string, stopReason: StopReason) {
  return async function* (params: ChatParams): AsyncGenerator<ChatStreamFrame> {
    yield { type: "text_delta", text };
    yield { type: "done", meta: { stopReason, model: params.model, usage } };
  };
}

/** An outage as a provider's SDK throws it, `status` its response's. */
function providerError(status: number): Error {
  return Object.assign(new Error(`${status}: ${REFUSAL}`), { status });
}

const provider: LlmProvider = {
  name: "stage-runner-stub",
  async chat(params, options) {
    model.calls.convert += 1;
    return {
      content: [{ type: "text", text: await model.convert(params, options) }],
      stopReason: "end_turn",
      model: params.model,
      usage,
    };
  },
  chatStream(params) {
    model.calls.stream += 1;
    return model.stream(params);
  },
  async countTokens() {
    return 100;
  },
  attachmentLimits: anthropicAttachmentLimits,
};

/** Runs in an activity's place: `args` its arguments, `run` the activity itself. */
type Fault = (args: Record<string, unknown>, run: () => Promise<unknown>) => Promise<unknown>;

/** The running test's faults, by activity. */
const faults = new Map<string, Fault>();
/** Activities started by the running test, attempts included, in order. */
let started: string[] = [];

/** Every activity behind {@link faults}. */
function faulty(group: ActivityGroup): ActivityGroup {
  return Object.fromEntries(
    Object.entries(group).map(([name, activity]) => [
      name,
      (...args: never[]) => {
        started.push(name);
        const fault = faults.get(name);
        const [first = {}] = args;
        return fault === undefined
          ? activity(...args)
          : fault({ ...(first as object) }, () => activity(...args));
      },
    ]),
  );
}

/** The activity commits, and its first `attempts` results are lost. */
function resultLost(attempts: number): Fault {
  let lost = 0;
  return async (_args, run) => {
    const result = await run();
    if (lost++ < attempts) throw new Error(`the result was lost: ${REPLY}`);
    return result;
  };
}

const ALWAYS = Number.POSITIVE_INFINITY;

/** `failStageRun` fails every attempt, before it writes, for each failure of the run but the lane report's. */
const jobCannotFailRun: Fault = async (args, run) => {
  if (!isMatching({ failure: { detail: P.string.startsWith("report_") } }, args)) {
    throw new Error(REFUSAL);
  }
  return run();
};

/** Releases what the running test holds: the worker's shutdown waits for every activity. */
let releases: Array<() => void> = [];

/** An activity that waits to be released, telling the test it has started. */
function held(): { fault: Fault; reached: () => boolean; release: () => void } {
  let release = () => {};
  let reached = false;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  releases.push(() => release());
  return {
    fault: async (_args, run) => {
      reached = true;
      await released;
      return run();
    },
    reached: () => reached,
    release: () => release(),
  };
}

let app: Awaited<ReturnType<typeof bootstrap>>;
let flow: FlowHarness;
let userId: string;
let directChannelId: string;
let client: TestDirectClient;
let feed: FeedReader;
const stageRuns = new DrizzleStageRunStore();

beforeAll(async () => {
  app = await bootstrap({ providerOverride: provider });
  const { runInTx, agentStore, owedEventStore: owedEvents, owedRelay: relay } = app;
  // The reconciler over the real scans, its clock past the grace of every closed owner.
  const reconcile = createTurnReconcileActivities({
    runInTx,
    turnReconcileStore: agentStore,
    cutoverStore: agentStore,
    owners: temporalOwnerWorkflows(app.orchestration.temporal),
    now: () => new Date(Date.now() + RECONCILE_GRACE_MS + 60_000),
    owedEvents,
    relay,
    failTurn: (args) =>
      failTurn(
        {
          runInTx,
          turnStore: agentStore,
          conversationStore: agentStore,
          stageRuns,
          owedEvents,
          relay,
        },
        args,
      ),
  });
  // The lane's reports go through the harness's dispatcher.
  flow = await startFlowHarness(pipelineStageFunctions(), FLOW_CAPS, {
    activities: faulty({ ...mergeActivityGroups(app.temporalActivities), ...reconcile }),
  });

  userId = await createIsolatedUser(db);
  const [direct] = await db
    .select({ id: channels.id })
    .from(channels)
    .where(eq(channels.type, "direct"))
    .limit(1);
  directChannelId = expectDefined(direct, "direct channel").id;
  client = await addTestDirectClient(app, "stage-runner");
  feed = new FeedReader(expectDefined(app.directTransport, "the Direct transport"), client);
}, 60_000);

afterEach(() => {
  for (const release of releases) release();
  releases = [];
  faults.clear();
  started = [];
  model.stream = replies(REPLY, "end_turn");
  model.convert = async () => "{}";
  model.calls = { stream: 0, convert: 0 };
});

afterAll(async () => {
  await flow?.close();
  await app?.orchestration.temporal.close();
});

function agentic(id: string, output?: Stage["output"]): Stage {
  return {
    id,
    kind: "agentic",
    instructions: INSTRUCTIONS,
    tools: ["memory_retain"],
    ...(output !== undefined && { output }),
  };
}

const TEXT: Stage["output"] = { kind: "text" };
const JSON_OK: Stage["output"] = {
  kind: "json",
  schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } },
};
const TWO_STAGES = [agentic(FIRST, TEXT), agentic(SECOND, TEXT)];
const ONE_STAGE = [agentic(FIRST, TEXT)];
const GATE_FIRST: Stage[] = [
  {
    id: GATE,
    kind: "gate",
    instructions: INSTRUCTIONS,
    gate: { timeout: "1d", onTimeout: { kind: "abort" } },
  },
  agentic(SECOND, TEXT),
];

interface Seeded {
  runId: string;
  conversationId: string;
  address: string;
}

async function conversation(): Promise<{ id: string; address: string }> {
  const suffix = randomUUID();
  const profile = await app.runInTx((tx) =>
    app.agentStore
      .createProfile(tx, {
        userId,
        name: `stage-${suffix}`,
        basePrompt: "You run pipeline stages.",
        model: "stub-model",
        toolSet: ["memory_retain"],
      })
      .then(expectOk),
  );
  await db.update(profiles).set({ autoRecall: "off" }).where(eq(profiles.id, profile.id));
  const created = await app.runInTx((tx) =>
    app.agentStore.createConversation(tx, { userId, profileId: profile.id, isPrivate: true }),
  );
  const address = `stage-${suffix}`;
  await db.insert(channelSessions).values({
    channelId: directChannelId,
    platformAddress: client.sessionAddress(address),
    conversationId: created.id,
    status: "active",
    receive: "routed",
  });
  return { id: created.id, address };
}

/** A running run on its first stage, with nothing owed and no job. */
async function seedRun(stages: Stage[], originTurnId: string | null = null): Promise<Seeded> {
  const { id: conversationId, address } = await conversation();
  const compiled: PipelineDefinition = {
    name: PIPELINE,
    trigger: { kind: "command", phrase: INSTRUCTIONS },
    stages,
  };
  const run = await app.runInTx(async (tx) => {
    const definition = await app.pipelineStore.insertDefinition(tx, {
      userId,
      name: PIPELINE,
      sourceText: INSTRUCTIONS,
      compiled,
    });
    const first = expectDefined(stages[0], "the first stage");
    return app.pipelineRunStore.createRun(tx, {
      definitionId: definition.id,
      conversationId,
      stage: { id: first.id, index: 0 },
      originTurnId,
    });
  });
  return { runId: run.id, conversationId, address };
}

const cursorOf = ({ runId, conversationId }: Seeded, stageIndex = 0) => ({
  runId,
  conversationId,
  stageIndex,
  iteration: 0,
});

const jobId = (eventId: string) => flowWorkflowId("pipeline-stage-runner", eventId);
const handleOf = (workflowId: string) => flow.temporal.client.workflow.getHandle(workflowId);

/** Emit the stage's event, so its job runs in the conversation's lane; the job's id. */
async function runInLane(run: Seeded): Promise<string> {
  const event = buildPipelineStageDueEvent(cursorOf(run));
  await app.orchestration.publisher.send(event);
  return jobId(event.id);
}

/**
 * {@link runInLane} under a job id the test bundle's fault interceptor keys
 * on: its activities' retries wait 100 ms.
 */
async function runInLaneFastRetries(run: Seeded): Promise<string> {
  const event = buildPipelineStageResumeEvent({ ...cursorOf(run), resumeId: "fast-retry" });
  await app.orchestration.publisher.send(event);
  return jobId(event.id);
}

type TestWorkflow =
  "pipelineStageWorkflow" | "stageShortWaitsTestWorkflow" | "stageContinueAsNewTestWorkflow";

/** Start the stage outside the lane, where no report follows it. */
async function runAlone(run: Seeded, workflowType: TestWorkflow): Promise<string> {
  const { name, id, data } = buildPipelineStageDueEvent(cursorOf(run));
  const workflowId = jobId(id);
  await flow.temporal.client.workflow.start(workflowType, {
    taskQueue: flow.taskQueue,
    workflowId,
    args: [{ name, id, data }],
  });
  return workflowId;
}

async function statusOf(workflowId: string): Promise<string | null> {
  try {
    return (await handleOf(workflowId).describe()).status.name;
  } catch (error) {
    if (error instanceof WorkflowNotFoundError) return null;
    throw error;
  }
}

async function exists(workflowId: string): Promise<void> {
  await until(async () => (await statusOf(workflowId)) !== null, 20_000);
}

async function resultOf(workflowId: string): Promise<unknown> {
  await exists(workflowId);
  return handleOf(workflowId).result();
}

/** Wait until the job is closed `status`. */
async function closed(workflowId: string, status: string): Promise<void> {
  await until(async () => (await statusOf(workflowId)) === status, 30_000);
}

/** The report of a failed job's run, once it closes: its workflow id and result. */
async function reportOf(job: string): Promise<{ workflowId: string; result: unknown }> {
  const { runId } = await handleOf(job).describe();
  const workflowId = `report-stage-failure:failed:${job}@${runId}`;
  return { workflowId, result: await resultOf(workflowId) };
}

async function readRun({ runId }: Seeded) {
  const [row] = await db.select().from(pipelineRuns).where(eq(pipelineRuns.id, runId));
  return expectDefined(row, "the run");
}

async function turnOf({ conversationId }: Seeded) {
  const [row] = await db
    .select()
    .from(turns)
    .where(eq(turns.conversationId, conversationId))
    .orderBy(asc(turns.id));
  return expectDefined(row, "the stage's turn");
}

async function deliveriesOf(run: Seeded): Promise<string[]> {
  const rows = await db
    .select({ status: replyDeliveries.status })
    .from(replyDeliveries)
    .innerJoin(channelSessions, eq(channelSessions.id, replyDeliveries.sessionId))
    .where(eq(channelSessions.conversationId, run.conversationId));
  return rows.map((row) => row.status);
}

/** What the run's sessions were sent so far, in order. */
async function sentTo({ address }: Seeded): Promise<string[]> {
  await feed.drain();
  return feed
    .entries()
    .filter((entry) => entry.address === address)
    .map(entryText);
}

const failedNotice = (why: string) =>
  `❌ Pipeline "${PIPELINE}" failed at stage "${FIRST}": ${why}`;
const COMPLETED_NOTICE = `✅ Pipeline "${PIPELINE}" completed.`;

/** Check that the history holds none of the planted texts, then record it under `RECORD=1`. */
async function recordContentFree(name: string, workflowId: string): Promise<void> {
  const text = readableHistory(await handleOf(workflowId).fetchHistory());
  for (const content of CONTENT) expect(text).not.toContain(content);
  await recordHistory(flow, name, workflowId, null);
}

/** One reconcile run over the file's database. */
async function reconcile(): Promise<unknown> {
  const handle = await flow.temporal.client.workflow.start("turnReconcileWorkflow", {
    workflowId: `turn-reconcile-test:${randomUUID()}`,
    taskQueue: flow.taskQueue,
    args: [{ functionId: "turn-reconcile", schedule: "*/5 * * * *" }],
  });
  return handle.result();
}

/** A held chat turn on a conversation, owned by no running workflow. */
async function chatTurn(conversationId: string): Promise<string> {
  const [row] = await db
    .insert(turns)
    .values({
      conversationId,
      executionKey: `handle-message:stand-in-${randomUUID()}`,
      batchSource: "user",
      status: "open",
      inboundIds: [randomUUID()],
      deferredIds: [],
      probedCooldownEpoch: null,
      userMessageId: null,
      settlementWake: "none",
      pauses: 0,
    })
    .returning({ id: turns.id });
  return expectDefined(row, "the chat turn").id;
}

async function endChatTurn(turnId: string): Promise<void> {
  await db
    .update(turns)
    .set({ status: "failed", failureKind: "abandoned", settlementWake: "owed" })
    .where(eq(turns.id, turnId));
}

/** A tool call, then the reply. */
async function* toolThenReply(params: ChatParams): AsyncGenerator<ChatStreamFrame> {
  const last = params.messages.at(-1);
  const settled =
    last !== undefined &&
    typeof last.content !== "string" &&
    last.content.some((block) => block.type === "tool_result");
  if (settled) {
    yield* replies(REPLY, "end_turn")(params);
    return;
  }
  yield {
    type: "tool_start",
    id: "toolu_stage_1",
    name: "memory_retain",
    input: { content: TOOL_CONTENT },
  };
  yield { type: "done", meta: { stopReason: "tool_use", model: params.model, usage } };
}

describe("a stage's job", { timeout: 60_000 }, () => {
  it("runs its tools once over lost results, finishes the stage and hands on to the next", async () => {
    const run = await seedRun(TWO_STAGES);
    model.stream = toolThenReply;
    faults.set("llmIteration", resultLost(1));
    faults.set("toolCall", resultLost(1));

    const job = await runInLane(run);

    expect(await resultOf(job)).toBe("advanced");
    const turn = await turnOf(run);
    expect(turn).toMatchObject({ status: "completed", batchSource: "pipeline", executionKey: job });
    const iterations = await db
      .select()
      .from(turnIterations)
      .where(eq(turnIterations.turnId, turn.id));
    expect(iterations.map((row) => [row.iteration, row.lease])).toEqual([
      [1, 1],
      [2, 1],
    ]);
    const tools = await db
      .select()
      .from(turnToolResults)
      .where(eq(turnToolResults.turnId, turn.id));
    expect(tools).toMatchObject([{ status: "settled", lease: 1, outcome: { kind: "ok" } }]);
    const retained = await db
      .select({ content: pendingMemories.content })
      .from(pendingMemories)
      .innerJoin(conversations, eq(conversations.profileId, pendingMemories.profileId))
      .where(eq(conversations.id, run.conversationId));
    expect(retained).toEqual([{ content: TOOL_CONTENT }]);
    await recordContentFree("pipeline-stage-agentic", job);

    const next = jobId(buildPipelineStageDueEvent(cursorOf(run, 1)).id);
    expect(await resultOf(next)).toBe("completed");
    expect(await readRun(run)).toMatchObject({
      status: "completed",
      stageOutputs: {
        [FIRST]: { kind: "text", text: REPLY },
        [SECOND]: { kind: "text", text: REPLY },
      },
    });
    expect(await sentTo(run)).toEqual([REPLY, REPLY, COMPLETED_NOTICE]);
    expect(model.calls.convert).toBe(0);
    await recordContentFree("pipeline-stage-completed", next);
  });

  it("leaves the next stage to run when it is terminated after its advance", async () => {
    const run = await seedRun(TWO_STAGES);
    faults.set("finishStage", async ({ runId, stageIndex }, finish) => {
      const result = await finish();
      if (runId === run.runId && stageIndex === 0) await handleOf(job).terminate("test");
      return result;
    });
    const job = jobId(buildPipelineStageDueEvent(cursorOf(run)).id);

    await runInLane(run);

    expect(await resultOf(jobId(buildPipelineStageDueEvent(cursorOf(run, 1)).id))).toBe(
      "completed",
    );
    expect(await statusOf(job)).toBe("TERMINATED");
    expect((await reportOf(job)).result).toBe("stale");
    expect((await readRun(run)).status).toBe("completed");
    expect(await sentTo(run)).toEqual([REPLY, REPLY, COMPLETED_NOTICE]);
  });

  it("waits for the origin turn's end and its delivery, then parks a first-stage gate", async () => {
    const origin = await conversation();
    const originTurn = await chatTurn(origin.id);
    const run = await seedRun(GATE_FIRST, originTurn);

    const job = await runInLane(run);

    await exists(job);
    await until(() => started.filter((name) => name === "readOriginTurn").length >= 2, 15_000);
    expect(await handleOf(job).query(stageStateQuery)).toEqual({ kind: "origin_wait" });
    expect((await readRun(run)).status).toBe("running");
    await endChatTurn(originTurn);

    expect(await resultOf(job)).toBe("parked");
    expect(await readRun(run)).toMatchObject({
      status: "waiting_gate",
      stagePhase: "gate",
      stageCheckpoint: { waiter: 0 },
    });
    expect(await handleOf(job).query(stageStateQuery)).toEqual({
      kind: "done",
      outcome: "parked",
    });
    await exists(`pipeline-gate-waiter:${run.runId}:0:0:w0`);
    await recordContentFree("pipeline-stage-gate", job);
    await handleOf(`pipeline-gate-waiter:${run.runId}:0:0:w0`).terminate("test done");
  });

  it("goes on without an origin turn that never ends", async () => {
    const origin = await conversation();
    const originTurn = await chatTurn(origin.id);
    const run = await seedRun(ONE_STAGE, originTurn);

    const job = await runAlone(run, "stageShortWaitsTestWorkflow");

    expect(await resultOf(job)).toBe("completed");
    expect(started.filter((name) => name === "readOriginTurn")).toHaveLength(3);
    await endChatTurn(originTurn);
  });

  it("reads no origin for a run that names none", async () => {
    const run = await seedRun(ONE_STAGE);

    expect(await resultOf(await runInLane(run))).toBe("completed");
    expect(started).not.toContain("readOriginTurn");
  });

  it("waits while another turn holds the conversation, then opens its own", async () => {
    const run = await seedRun(ONE_STAGE);
    const other = await chatTurn(run.conversationId);

    const job = await runAlone(run, "stageShortWaitsTestWorkflow");
    await until(() => started.filter((name) => name === "openStageTurn").length >= 2, 15_000);
    await endChatTurn(other);

    expect(await resultOf(job)).toBe("completed");
    await recordContentFree("pipeline-stage-held", job);
  });

  it("fails the run once the conversation has stayed held past the bound", async () => {
    const run = await seedRun(ONE_STAGE);
    const other = await chatTurn(run.conversationId);

    const job = await runAlone(run, "stageShortWaitsTestWorkflow");

    expect(await resultOf(job)).toBe("failed");
    expect(await readRun(run)).toMatchObject({
      status: "failed",
      failureReason: "stage_error",
      failureDetail: "conversation_held",
    });
    expect(await sentTo(run)).toEqual([failedNotice("the stage failed (conversation_held)")]);
    await endChatTurn(other);
  });

  it("fails a run on a kind of stage no job runs", async () => {
    const run = await seedRun([{ ...agentic(FIRST), kind: "wait" }]);

    const job = await runInLane(run);

    expect(await resultOf(job)).toBe("failed");
    expect(await readRun(run)).toMatchObject({
      status: "failed",
      failureReason: "unsupported_stage",
    });
    expect(await sentTo(run)).toHaveLength(1);
  });

  it("runs a second job of a cursor the run has left as stale", async () => {
    const run = await seedRun(ONE_STAGE);
    expect(await resultOf(await runInLane(run))).toBe("completed");

    expect(await resultOf(await runInLaneFastRetries(run))).toBe("stale");
    expect(await sentTo(run)).toEqual([REPLY, COMPLETED_NOTICE]);
  });

  it("reads as done, its run moved under the turn, once it is closed", async () => {
    const run = await seedRun(TWO_STAGES);
    model.stream = async function* (params) {
      await db
        .update(pipelineRuns)
        .set({ status: "cancelled", failureReason: "cancelled_by_user" })
        .where(eq(pipelineRuns.id, run.runId));
      yield* replies(REPLY, "end_turn")(params);
    };

    const job = await runInLane(run);

    expect(await resultOf(job)).toBe("stale");
    expect(await handleOf(job).query(stageStateQuery)).toEqual({ kind: "done", outcome: "stale" });
    expect((await readRun(run)).status).toBe("cancelled");
  });
});

describe("a stage's activity out of attempts", { timeout: 60_000 }, () => {
  it("ends the turn an open committed and the run with it, with the notice", async () => {
    const run = await seedRun(ONE_STAGE);
    faults.set("openStageTurn", resultLost(ALWAYS));

    const job = await runInLaneFastRetries(run);

    expect(await resultOf(job)).toBe("failed");
    expect(await turnOf(run)).toMatchObject({ status: "failed", failureKind: "internal" });
    expect(await readRun(run)).toMatchObject({ status: "failed", failureReason: "stage_error" });
    expect(await sentTo(run)).toEqual([expect.stringContaining("the stage failed")]);
    expect(model.calls.stream).toBe(0);
    await recordContentFree("pipeline-stage-open-lost", job);
  });

  it("still finishes a stage whose persisted reply's result is lost, its deliveries the reconciler's", async () => {
    const run = await seedRun(ONE_STAGE);
    faults.set("persistTurn", resultLost(ALWAYS));

    const job = await runInLaneFastRetries(run);

    expect(await resultOf(job)).toBe("completed");
    expect(await turnOf(run)).toMatchObject({ status: "completed" });
    expect((await readRun(run)).status).toBe("completed");
    expect(await deliveriesOf(run)).toEqual(["owed"]);
    expect(await sentTo(run)).toEqual([COMPLETED_NOTICE]);
    await recordContentFree("pipeline-stage-persist-lost", job);

    await reconcile();

    expect(await deliveriesOf(run)).toEqual(["delivered"]);
    expect(await sentTo(run)).toEqual([COMPLETED_NOTICE, REPLY]);
  });

  it("goes on to the ending past a delivery that never lands, which nothing sends again", async () => {
    const run = await seedRun(ONE_STAGE);
    faults.set("deliverToSession", async () => {
      throw ApplicationFailure.nonRetryable(REFUSAL, "nothing_to_send");
    });

    expect(await resultOf(await runInLane(run))).toBe("completed");
    expect(await deliveriesOf(run)).toEqual(["failed"]);
    faults.clear();

    await reconcile();

    expect(await deliveriesOf(run)).toEqual(["failed"]);
    expect(await sentTo(run)).toEqual([COMPLETED_NOTICE]);
  });

  it("fails the run when a provider outage outlasts the conversion's attempts", async () => {
    const run = await seedRun([agentic(FIRST, JSON_OK), agentic(SECOND)]);
    model.convert = async () => {
      throw providerError(503);
    };

    const job = await runInLaneFastRetries(run);

    expect(await resultOf(job)).toBe("failed");
    expect(started.filter((name) => name === "finishStage")).toHaveLength(5);
    expect(await turnOf(run)).toMatchObject({ status: "completed" });
    expect(await readRun(run)).toMatchObject({
      status: "failed",
      failureReason: "stage_error",
      failureDetail: "finish_provider_unavailable",
    });
    expect(await sentTo(run)).toEqual([
      REPLY,
      failedNotice("the stage failed (finish_provider_unavailable)"),
    ]);
    await recordContentFree("pipeline-stage-failed", job);
  });

  it("sends the notice of a failure write whose result was lost", async () => {
    const run = await seedRun([{ ...agentic(FIRST), kind: "wait" }]);
    faults.set("failStageRun", resultLost(1));

    expect(await resultOf(await runInLane(run))).toBe("failed");
    expect(await sentTo(run)).toHaveLength(1);
  });

  it.each([
    { ending: "completed", output: TEXT },
    { ending: "failed", output: JSON_OK },
  ])("ends $ending as it would have, past a notice that never goes out", async (stage) => {
    const run = await seedRun([agentic(FIRST, stage.output)]);
    model.convert = async () => JSON.stringify({ ok: REPLY });
    faults.set("notifyStageRun", async () => {
      throw new Error(REFUSAL);
    });

    const job = await runInLaneFastRetries(run);

    expect(await resultOf(job)).toBe(stage.ending);
    expect((await readRun(run)).status).toBe(stage.ending);
    expect(started.filter((name) => name === "notifyStageRun")).toHaveLength(3);
    expect(await sentTo(run)).toEqual([REPLY]);
  });
});

describe("a native cancel", { timeout: 60_000 }, () => {
  const CANCELLED = {
    status: "failed",
    failureReason: "stage_error",
    failureDetail: "cancelled",
    currentStage: FIRST,
  };
  const NOTICE = failedNotice("the stage failed (cancelled)");

  /** The job and its report both ask for the notice, which is sent once. */
  async function cancelledOnce(run: Seeded, job: string): Promise<void> {
    await closed(job, "CANCELLED");
    expect(await readRun(run)).toMatchObject(CANCELLED);
    expect((await sentTo(run)).filter((text) => text === NOTICE)).toHaveLength(1);
    expect(await statusOf(jobId(buildPipelineStageDueEvent(cursorOf(run, 1)).id))).toBeNull();
  }

  it("during the origin wait fails the run, with nothing opened", async () => {
    const origin = await conversation();
    const originTurn = await chatTurn(origin.id);
    const run = await seedRun(TWO_STAGES, originTurn);
    const job = await runInLane(run);
    await until(() => started.includes("readOriginTurn"), 15_000);

    await handleOf(job).cancel();

    await cancelledOnce(run, job);
    expect(started).not.toContain("openStageTurn");
    await recordContentFree("pipeline-stage-cancelled-waiting", job);
    await endChatTurn(originTurn);
  });

  it("during delivery, after the reply is persisted, converts nothing and advances nothing", async () => {
    const run = await seedRun([agentic(FIRST, JSON_OK), agentic(SECOND)]);
    const delivery = held();
    faults.set("deliverToSession", delivery.fault);
    const job = await runInLane(run);
    await until(delivery.reached, 20_000);

    await handleOf(job).cancel();

    await cancelledOnce(run, job);
    delivery.release();
    expect(await turnOf(run)).toMatchObject({ status: "completed" });
    expect(started).not.toContain("finishStage");
    expect(model.calls.convert).toBe(0);
    await recordContentFree("pipeline-stage-cancelled-delivering", job);
  });

  it("during the conversion fails the run, and the late conversion writes nothing", async () => {
    const run = await seedRun([agentic(FIRST, JSON_OK), agentic(SECOND)]);
    const conversion = held();
    model.convert = async () => {
      await conversion.fault({}, async () => {});
      return '{"ok":true}';
    };
    const job = await runInLane(run);
    await until(() => model.calls.convert === 1, 20_000);

    await handleOf(job).cancel();

    await cancelledOnce(run, job);
    conversion.release();
    // The attempt outlives its workflow; its write finds the run failed.
    await wait(1_000);
    expect(await readRun(run)).toMatchObject({ ...CANCELLED, stageOutputs: {} });
    await recordContentFree("pipeline-stage-cancelled-finishing", job);
  });

  it("while the model streams fails the turn cancelled and its run, and sends no reply", async () => {
    const run = await seedRun(TWO_STAGES);
    let streaming = false;
    model.stream = async function* (params) {
      yield { type: "text_delta", text: "partial " };
      streaming = true;
      await wait(8_000);
      yield* replies(REPLY, "end_turn")(params);
    };
    const job = await runInLane(run);
    await until(() => streaming, 20_000);

    await handleOf(job).cancel();

    await closed(job, "CANCELLED");
    expect(await turnOf(run)).toMatchObject({ status: "failed", failureKind: "cancelled" });
    expect(await readRun(run)).toMatchObject({ status: "failed", failureReason: "stage_error" });
    expect(await sentTo(run)).toContainEqual(expect.stringContaining(`"${FIRST}"`));
    await recordContentFree("pipeline-stage-cancelled-streaming", job);
  });

  /** The job closed cancelled, and its lane report failed the run it could not. */
  async function cancelReported(run: Seeded, job: string): Promise<void> {
    await closed(job, "CANCELLED");
    expect((await reportOf(job)).result).toBe("failed");
    expect(await readRun(run)).toMatchObject({ ...CANCELLED, failureDetail: "report_cancelled" });
    expect(await sentTo(run)).toContain(failedNotice("the stage failed (report_cancelled)"));
  }

  it("ends the job cancelled when its own failure write runs out of attempts", async () => {
    const run = await seedRun(TWO_STAGES);
    const delivery = held();
    faults.set("deliverToSession", delivery.fault);
    faults.set("failStageRun", jobCannotFailRun);
    const job = await runInLaneFastRetries(run);
    await until(delivery.reached, 20_000);

    await handleOf(job).cancel();

    await cancelReported(run, job);
    delivery.release();
    await recordContentFree("pipeline-stage-cancelled-unwritten", job);
  });

  it("ends the job cancelled when it arrives during another failure's write, which runs out of attempts", async () => {
    const run = await seedRun([{ ...agentic(FIRST), kind: "wait" }]);
    const write = held();
    faults.set("failStageRun", (args, attempt) =>
      write.fault(args, () => jobCannotFailRun(args, attempt)),
    );
    const job = await runInLaneFastRetries(run);
    await until(write.reached, 20_000);

    await handleOf(job).cancel();
    write.release();

    await cancelReported(run, job);
    await recordContentFree("pipeline-stage-cancelled-writing", job);
  });
});

describe("report-stage-failure", { timeout: 60_000 }, () => {
  it("fails the run of a job terminated after its reply, whose delivery the reconciler sends", async () => {
    const run = await seedRun(TWO_STAGES);
    const delivery = held();
    // The attempt outlives its job and sends nothing.
    faults.set("deliverToSession", (args) =>
      delivery.fault(args, async () => {
        throw new Error(REFUSAL);
      }),
    );
    const job = await runInLane(run);
    await until(delivery.reached, 20_000);

    await handleOf(job).terminate("test");

    const report = await reportOf(job);
    expect(report.result).toBe("failed");
    expect(await readRun(run)).toMatchObject({
      status: "failed",
      failureReason: "stage_error",
      failureDetail: "report_terminated",
    });
    expect(await sentTo(run)).toEqual([failedNotice("the stage failed (report_terminated)")]);
    await recordContentFree("report-stage-failure", report.workflowId);

    delivery.release();
    faults.clear();
    await reconcile();

    expect(await deliveriesOf(run)).toEqual(["delivered"]);
    expect(await sentTo(run)).toContain(REPLY);
  });

  it("fails the turn a terminated job held, and sends the notice of a write whose result was lost", async () => {
    const run = await seedRun(TWO_STAGES);
    const preparation = held();
    faults.set("prepareStageTurn", preparation.fault);
    faults.set("failTurnAndArm", resultLost(1));
    const job = await runInLane(run);
    await until(preparation.reached, 20_000);

    await handleOf(job).terminate("test");

    const report = await reportOf(job);
    preparation.release();
    expect(report.result).toBe("failed");
    expect(await turnOf(run)).toMatchObject({ status: "failed", failureKind: "terminated" });
    expect((await readRun(run)).status).toBe("failed");
    expect(await sentTo(run)).toEqual([expect.stringContaining("the stage failed")]);
    await recordContentFree("report-stage-failure-held", report.workflowId);
  });

  it("sends the notice of its own failure write whose result was lost", async () => {
    const run = await seedRun(TWO_STAGES);
    const delivery = held();
    faults.set("deliverToSession", delivery.fault);
    faults.set("failStageRun", resultLost(1));
    const job = await runInLane(run);
    await until(delivery.reached, 20_000);

    await handleOf(job).terminate("test");

    expect((await reportOf(job)).result).toBe("failed");
    expect(await sentTo(run)).toContain(failedNotice("the stage failed (report_terminated)"));
    delivery.release();
  });

  it("cancelled while it writes, fails the run with its notice and ends cancelled", async () => {
    const run = await seedRun(TWO_STAGES);
    const delivery = held();
    const write = held();
    faults.set("deliverToSession", delivery.fault);
    faults.set("failStageRun", write.fault);
    const job = await runInLane(run);
    await until(delivery.reached, 20_000);
    const { runId } = await handleOf(job).describe();
    await handleOf(job).terminate("test");
    await until(write.reached, 20_000);
    const report = `report-stage-failure:failed:${job}@${runId}`;

    await handleOf(report).cancel();
    write.release();

    await closed(report, "CANCELLED");
    expect(await readRun(run)).toMatchObject({
      status: "failed",
      failureDetail: "report_terminated",
    });
    expect(await sentTo(run)).toContain(failedNotice("the stage failed (report_terminated)"));
    delivery.release();
    await recordContentFree("report-stage-failure-cancelled", report);
  });

  it("lost, leaves an ended stage a resume finishes without running it again", async () => {
    const run = await seedRun(ONE_STAGE);
    const delivery = held();
    faults.set("deliverToSession", delivery.fault);
    // Outside the lane, so no report follows its termination.
    const job = await runAlone(run, "pipelineStageWorkflow");
    await until(delivery.reached, 20_000);
    await handleOf(job).terminate("test");
    delivery.release();
    expect(await readRun(run)).toMatchObject({ status: "running", stagePhase: "ended" });
    const resumeId = randomUUID();

    const resumed = await resumePipelineRun(
      { runInTx: app.runInTx, runStore: app.pipelineRunStore, owedEvents: app.owedEventStore },
      { runId: run.runId, resumeId },
    );
    await app.owedRelay.wake();

    expect(resumed).toEqual({ kind: "stage_due", stageIndex: 0 });
    const next = jobId(buildPipelineStageResumeEvent({ ...cursorOf(run), resumeId }).id);
    expect(await resultOf(next)).toBe("completed");
    expect((await readRun(run)).status).toBe("completed");
    expect(model.calls.stream).toBe(1);
    await recordContentFree("pipeline-stage-resumed", next);
  });
});

describe("a stage's turn paused", { timeout: 60_000 }, () => {
  /** An outage for the first `failures` streams. */
  function outage(failures: number) {
    model.stream = async function* (params) {
      if (model.calls.stream <= failures) throw providerError(401);
      yield* replies(REPLY, "end_turn")(params);
    };
  }

  const paused = (run: Seeded) =>
    until(async () => {
      const [row] = await db
        .select({ status: turns.status })
        .from(turns)
        .where(eq(turns.conversationId, run.conversationId));
      return row?.status === "paused";
    }, 20_000);

  it("resumes on its timer and finishes the stage, the run running throughout", async () => {
    const run = await seedRun(ONE_STAGE);
    outage(1);

    const job = await runAlone(run, "stageShortWaitsTestWorkflow");

    expect(await resultOf(job)).toBe("completed");
    expect(await turnOf(run)).toMatchObject({ status: "completed", pauses: 1 });
    await recordContentFree("pipeline-stage-paused", job);
  });

  it("resumes on the conversation's /repair request", async () => {
    const run = await seedRun(ONE_STAGE);
    outage(1);
    const job = await runInLane(run);
    await paused(run);
    expect((await readRun(run)).status).toBe("running");
    const turn = await turnOf(run);
    expect(await handleOf(job).query(stageStateQuery)).toMatchObject({
      kind: "turn",
      phase: { kind: expect.stringMatching(/paus/) },
    });

    await app.orchestration.publisher.send(
      buildTurnResumeRequestedEvent({
        conversationId: run.conversationId,
        turnId: turn.id,
        generation: turn.pauses,
      }),
    );

    expect(await resultOf(job)).toBe("completed");
  });

  it("fails the run, with its notice, once its pauses run out", async () => {
    const run = await seedRun(ONE_STAGE);
    outage(ALWAYS);

    const job = await runAlone(run, "stageShortWaitsTestWorkflow");

    expect(await resultOf(job)).toBe("failed");
    expect(await turnOf(run)).toMatchObject({ status: "failed", failureKind: "auth" });
    expect(await readRun(run)).toMatchObject({ status: "failed", failureReason: "stage_error" });
    expect(await sentTo(run)).toContainEqual(expect.stringContaining(`"${FIRST}"`));
  });

  it("fails the run, with its notice, on an abandon", async () => {
    const run = await seedRun(ONE_STAGE);
    outage(ALWAYS);
    const job = await runInLane(run);
    await paused(run);

    const answer = await vi.waitFor(
      () =>
        handleOf(job).executeUpdate(turnControlUpdate, {
          args: [{ action: "abandon" }],
          updateId: randomUUID(),
        }),
      { timeout: 10_000, interval: 250 },
    );

    expect(answer).toEqual({ kind: "abandoned" });
    expect(await resultOf(job)).toBe("failed");
    expect(await turnOf(run)).toMatchObject({ status: "failed", failureKind: "operator" });
    expect((await readRun(run)).status).toBe("failed");
    expect(await sentTo(run)).toContainEqual(expect.stringContaining(`"${FIRST}"`));
    await recordContentFree("pipeline-stage-abandoned", job);
  });

  it("carries its turn over a continue-as-new and finishes the stage", async () => {
    const run = await seedRun(ONE_STAGE);
    model.stream = toolThenReply;

    const job = await runAlone(run, "stageContinueAsNewTestWorkflow");

    expect(await resultOf(job)).toBe("completed");
    expect((await handleOf(job).fetchHistory()).events?.[0]).toMatchObject({
      workflowExecutionStartedEventAttributes: {
        continuedExecutionRunId: expect.stringMatching(/./),
      },
    });
    expect(await turnOf(run)).toMatchObject({ status: "completed" });
    await recordContentFree("pipeline-stage-continued", job);
    await recordHistory(flow, "pipeline-stage-continue-as-new", job, "CONTINUED_AS_NEW");
  });
});

describe("a stage whose reply fails its run", { timeout: 60_000 }, () => {
  it("truncated: after its transcript and its delivery", async () => {
    const run = await seedRun(TWO_STAGES);
    model.stream = replies(REPLY, "max_tokens");

    const job = await runInLane(run);

    expect(await resultOf(job)).toBe("failed");
    expect(await turnOf(run)).toMatchObject({ status: "completed" });
    expect(await readRun(run)).toMatchObject({ status: "failed", failureReason: "turn_truncated" });
    const sent = await sentTo(run);
    expect(sent[0]).toContain(REPLY);
    expect(sent[1]).toBe(failedNotice("the stage's reply was cut off at the model's output limit"));
    expect(started).not.toContain("finishStage");
    await recordContentFree("pipeline-stage-truncated", job);
  });

  it.each([
    { reason: "empty_end_turn", stream: replies("", "end_turn"), history: "empty" },
    { reason: "refusal", stream: replies(REFUSAL, "refusal"), history: "refused" },
  ])("degraded by $reason: after its apology", async ({ reason, stream, history }) => {
    const run = await seedRun(TWO_STAGES);
    model.stream = stream;
    model.convert = async () => APOLOGY;

    const job = await runInLane(run);

    expect(await resultOf(job)).toBe("failed");
    expect(await turnOf(run)).toMatchObject({ status: "completed", failureKind: null });
    expect(await readRun(run)).toMatchObject({
      status: "failed",
      failureReason: "turn_degraded",
      failureDetail: reason,
    });
    expect(await deliveriesOf(run)).toEqual(["delivered"]);
    expect(await sentTo(run)).toEqual([
      APOLOGY,
      failedNotice(`the stage's agent turn could not finish (${reason})`),
    ]);
    expect(model.calls.convert).toBe(1);
    expect(started).not.toContain("finishStage");
    await recordContentFree(`pipeline-stage-degraded-${history}`, job);
  });

  it("invalid: the reply stands and the run fails artifact_invalid", async () => {
    const run = await seedRun([agentic(FIRST, JSON_OK), agentic(SECOND)]);
    model.convert = async () => JSON.stringify({ ok: REPLY });

    const job = await runInLane(run);

    expect(await resultOf(job)).toBe("failed");
    expect(model.calls.convert).toBe(2);
    expect(await readRun(run)).toMatchObject({
      status: "failed",
      failureReason: "artifact_invalid",
    });
    expect((await sentTo(run))[0]).toBe(REPLY);
    await recordContentFree("pipeline-stage-invalid", job);
  });
});

describe("a stage restarted by a handover", { timeout: 60_000 }, () => {
  /** A job lost with its turn open, and its stage restarted; the job's id, and the event the restart owes. */
  async function restarted(stages = TWO_STAGES) {
    const run = await seedRun(stages);
    const preparation = held();
    faults.set("prepareStageTurn", preparation.fault);
    // Outside the lane, so no report follows its termination.
    const lost = await runAlone(run, "pipelineStageWorkflow");
    await until(preparation.reached, 20_000);
    await handleOf(lost).terminate("test");
    preparation.release();
    faults.clear();
    started = [];

    const { runInTx, agentStore: turnStore, pipelineRunStore } = app;
    const owed: OwedEvent[] = [];
    const rearmed = await rearmStages(
      {
        runInTx,
        turnStore,
        stageRuns,
        // This run alone, whatever the file's other tests left running.
        runStore: {
          listRunningRuns: async (tx, args) =>
            (await pipelineRunStore.listRunningRuns(tx, args)).filter(({ id }) => id === run.runId),
        },
        // Held back from the relay, so the test says when the new job runs.
        owedEvents: {
          findRecorded: async () => new Map(),
          record: async (_tx, events) => {
            owed.push(...events);
            return [];
          },
        },
      },
      handoverAfter(HANDOVER_ID),
    );
    expect(rearmed).toEqual(ok(1));
    return {
      run,
      lost,
      due: expectDefined(
        owed.find(({ name }) => name === "pipeline/stage.due"),
        "the restart's event",
      ),
    };
  }

  it("ends the lost job's repeat stale, and finishes the stage from the new job's turn", async () => {
    const { run, lost, due } = await restarted();

    expect(await resultOf(await runAlone(run, "pipelineStageWorkflow"))).toBe("stale");
    await recordContentFree("pipeline-stage-spent", lost);
    const other = await chatTurn(run.conversationId);
    expect(await resultOf(await runAlone(run, "pipelineStageWorkflow"))).toBe("stale");
    await endChatTurn(other);
    expect(started).not.toContain("failStageRun");
    expect(await readRun(run)).toMatchObject({ status: "running", stagePhase: "none" });

    await app.orchestration.publisher.send(due);
    expect(await resultOf(jobId(due.id))).toBe("advanced");
    await until(async () => (await readRun(run)).status === "completed", 30_000);
    expect(model.calls.stream).toBe(2);
  });

  it("is finished once when the lost job's repeat meets the new turn's reply", async () => {
    const { run, due } = await restarted();
    const delivery = held();
    faults.set("deliverToSession", delivery.fault);
    await app.orchestration.publisher.send(due);
    await until(delivery.reached, 20_000);
    expect((await readRun(run)).stagePhase).toBe("ended");

    expect(await resultOf(await runAlone(run, "pipelineStageWorkflow"))).toBe("advanced");
    faults.clear();
    delivery.release();

    expect(await resultOf(jobId(due.id))).toBe("advanced");
    // The notice follows the commit that completes the run.
    await until(async () => (await sentTo(run)).includes(COMPLETED_NOTICE), 30_000);
    expect(await sentTo(run)).toEqual([REPLY, REPLY, COMPLETED_NOTICE]);
    expect(model.calls.stream).toBe(2);
  });

  it("completes the run once when both jobs convert the last stage's reply, each sending the notice", async () => {
    const { run, due } = await restarted([agentic(FIRST, JSON_OK)]);
    const delivery = held();
    faults.set("deliverToSession", delivery.fault);
    // Each conversion waits for its turn to answer, the lost job's with `true`.
    const answers: Array<() => void> = [];
    model.convert = () => {
      const ok = answers.length === 0;
      return new Promise((resolve) => answers.push(() => resolve(JSON.stringify({ ok }))));
    };
    await app.orchestration.publisher.send(due);
    await until(delivery.reached, 20_000);
    const lost = await runAlone(run, "pipelineStageWorkflow");
    await until(() => answers.length === 1, 20_000);
    faults.clear();
    delivery.release();
    await until(() => answers.length === 2, 20_000);
    const [first, second] = answers;

    expectDefined(first, "the lost job's conversion")();
    expect(await resultOf(lost)).toBe("completed");
    const completed = await readRun(run);
    expect(completed).toMatchObject({
      status: "completed",
      stageOutputs: { [FIRST]: { kind: "json", value: { ok: true } } },
    });
    expectDefined(second, "the new job's conversion")();

    expect(await resultOf(jobId(due.id))).toBe("completed");
    expect(await readRun(run)).toEqual(completed);
    expect(await sentTo(run)).toEqual([REPLY, COMPLETED_NOTICE, COMPLETED_NOTICE]);
  });
});

describe("the reconciler", { timeout: 60_000 }, () => {
  it("fails the run of a stage turn it abandons, with the notice, and tells a chat turn nothing", async () => {
    const run = await seedRun(TWO_STAGES);
    const preparation = held();
    faults.set("prepareStageTurn", preparation.fault);
    const job = await runAlone(run, "pipelineStageWorkflow");
    await until(preparation.reached, 20_000);
    await handleOf(job).terminate("test");
    preparation.release();
    const chat = await conversation();
    const chatTurnId = await chatTurn(chat.id);

    await reconcile();

    expect(await turnOf(run)).toMatchObject({ status: "failed", failureKind: "abandoned" });
    expect(await readRun(run)).toMatchObject({ status: "failed", failureReason: "stage_error" });
    expect(await sentTo(run)).toEqual([expect.stringContaining(`"${FIRST}"`)]);
    const [abandoned] = await db.select().from(turns).where(eq(turns.id, chatTurnId));
    expect(abandoned).toMatchObject({ status: "failed", failureKind: "abandoned" });
    expect(await sentTo({ runId: "", conversationId: chat.id, address: chat.address })).toEqual([]);
  });
});

describe("logs", () => {
  it("name runs, turns and jobs, and none of a pipeline's content", () => {
    expect(logLines.some((line) => line.includes("stage: done"))).toBe(true);
    for (const content of CONTENT) {
      expect(logLines.filter((line) => line.includes(content))).toEqual([]);
    }
  });
});
