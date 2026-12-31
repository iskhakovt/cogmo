/// <reference path="../../test/vitest.d.ts" />

/**
 * The pipeline run engine against the Temporal dev server and real Postgres:
 * `startPipelineRun` → `pipeline-stage-runner` → a parked gate →
 * `pipeline-gate-resolver` → completion, through the functions and activities
 * `bootstrap()` registers and the owed events the relay delivers.
 *
 * What this proves over the unit tier: a stage's turn through the turn's own
 * activities, the first stage's wait for the starting chat turn, the event
 * wiring from one stage to the next, a stage and a chat turn on one lane, and
 * the gate claim against Postgres rather than PGlite.
 *
 * The model is a canned stub: stage turns reply with fixed text, so the
 * assertions are about the engine, not model output.
 */

import { randomUUID } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { stageStateQuery } from "../agent/pipeline/stage-runner.workflow.js";
import { startPipelineRun } from "../agent/pipeline/start-run.js";
import { pipelineRuns } from "../agent/pipeline/store/schema.js";
import type { PipelineDefinition, Stage } from "../agent/pipeline/types.js";
import { profiles, turns } from "../agent/store/schema.js";
import { db } from "../db/index.js";
import { bootstrap } from "../index.js";
import { anthropicAttachmentLimits } from "../llm/attachment-limits.js";
import type { LlmProvider } from "../llm/provider.js";
import type { ChatParams, LlmResponse } from "../llm/types.js";
import {
  buildPipelineGateTapEvent,
  pipelineGateKey,
  pipelineGateWaiterKey,
} from "../temporal/events.js";
import { flowWorkflowId } from "../temporal/flow/dispatcher.js";
import { channelSessions, channels, inboundMessages } from "../transport/store/schema.js";
import { hashBearerToken } from "../util/bearer-token.js";
import { expectDefined, expectOk } from "./assertions.js";
import {
  addTestDirectClient,
  entryText,
  FeedReader,
  type ReplyFeed,
  type TestDirectClient,
} from "./direct-client.js";
import { type FileWorker, startFileWorker } from "./file-worker.js";
import { createIsolatedUser } from "./isolated-user.js";
import { someoneThere } from "./someone-there.js";

const DRAFT_REPLY = "Draft: add a retry around the flaky call.";
const BUILD_REPLY = "Built: the retry is in.";
const CHAT_MARKER = "mid-stage question";
const CHAT_REPLY = "Chat: answered after the stage.";
const ACK_REPLY = "Started it; the stages follow.";
/** A chat message the model answers by calling `start_pipeline` on the named pipeline. */
const START_REQUEST = /^please start (\S+)$/m;
const DRAFT_PROMPT = /stage 1 of 3: draft\b/;

/** The text of the last user message a model call carries. */
function lastUserText(params: ChatParams): string {
  const last = params.messages.findLast((m) => m.role === "user");
  if (last === undefined) return "";
  return typeof last.content === "string"
    ? last.content
    : last.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
}

/** Whether the model is reading back the result of the call it made. */
function readsToolResult(params: ChatParams): boolean {
  const last = params.messages.at(-1);
  return (
    last !== undefined &&
    typeof last.content !== "string" &&
    last.content.some((block) => block.type === "tool_result")
  );
}

function replyFor(prompt: string): string {
  if (DRAFT_PROMPT.test(prompt)) return DRAFT_REPLY;
  if (/stage 3 of 3: build\b/.test(prompt)) return BUILD_REPLY;
  if (prompt.includes(CHAT_MARKER)) return CHAT_REPLY;
  return "ok";
}

/** Model calls in the order they start and end. */
const modelCalls: Array<{ edge: "start" | "end"; prompt: string }> = [];
/** While set, the draft stage's model call waits on it. */
let draftHold: Promise<void> | null = null;

async function respond(params: ChatParams): Promise<string> {
  const prompt = lastUserText(params);
  modelCalls.push({ edge: "start", prompt });
  if (draftHold !== null && DRAFT_PROMPT.test(prompt)) await draftHold;
  modelCalls.push({ edge: "end", prompt });
  return replyFor(prompt);
}

const usage = { inputTokens: 10, outputTokens: 5 };

const stubProvider: LlmProvider = {
  name: "pipeline-run-stub",
  async chat(params): Promise<LlmResponse> {
    return {
      content: [{ type: "text", text: await respond(params) }],
      stopReason: "end_turn",
      model: params.model,
      usage,
    };
  },
  async *chatStream(params) {
    if (readsToolResult(params)) {
      yield { type: "text_delta", text: ACK_REPLY };
      yield { type: "done", meta: { stopReason: "end_turn", model: params.model, usage } };
      return;
    }
    const requested = START_REQUEST.exec(lastUserText(params))?.[1];
    if (requested !== undefined) {
      yield {
        type: "tool_start",
        id: "toolu_start",
        name: "start_pipeline",
        input: { name: requested },
      };
      yield { type: "done", meta: { stopReason: "tool_use", model: params.model, usage } };
      return;
    }
    yield { type: "text_delta", text: await respond(params) };
    yield { type: "done", meta: { stopReason: "end_turn", model: params.model, usage } };
  },
  async countTokens() {
    return 100;
  },
  attachmentLimits: anthropicAttachmentLimits,
};

let app: Awaited<ReturnType<typeof bootstrap>>;
let temporalWorker: FileWorker | undefined;
let userId: string;
let directChannelId: string;
let telegramChannelId: string;
/** The Direct client whose addresses the runs reach, and its reply feed. */
let client: TestDirectClient;
let feed: ReplyFeed;

beforeAll(async () => {
  app = await bootstrap({ providerOverride: stubProvider });
  temporalWorker = await startFileWorker(app);

  // Private user: every row this file asserts on hangs off this user.
  userId = await createIsolatedUser(db);
  const channelIdOf = async (type: "direct" | "telegram") =>
    expectDefined(
      (
        await db.select({ id: channels.id }).from(channels).where(eq(channels.type, type)).limit(1)
      )[0],
      `${type} channel`,
    ).id;
  directChannelId = await channelIdOf("direct");
  telegramChannelId = await channelIdOf("telegram");
  client = await addTestDirectClient(app, "pipeline-run");
  feed = new FeedReader(expectDefined(app.directTransport, "the Direct transport"), client);
});

afterAll(async () => {
  await temporalWorker?.stop();
  await app?.orchestration.temporal.close();
});

type Gate = NonNullable<Stage["gate"]>;

/**
 * A user profile with a chat conversation reachable at an address of the
 * file's Direct client (whose feed the test reads) and on Telegram (a gate-capable
 * channel, which a pipeline with gates requires), plus an active
 * draft → gate → build definition.
 */
async function seedRunnable(gate: Gate) {
  const suffix = randomUUID().slice(0, 8);
  const name = `it-run-${suffix}`;
  const directAddress = `it-run-${suffix}`;

  const profile = await app.runInTx((tx) =>
    app.agentStore
      .createProfile(tx, {
        userId,
        name,
        basePrompt: "You run pipeline stages.",
        model: "stub-model",
        toolSet: ["start_pipeline"],
      })
      .then(expectOk),
  );
  // Recall would reach Hindsight on every stage prompt; the engine doesn't need it.
  await db.update(profiles).set({ autoRecall: "off" }).where(eq(profiles.id, profile.id));

  const origin = await app.runInTx((tx) =>
    app.agentStore.createConversation(tx, { userId, profileId: profile.id, isPrivate: true }),
  );
  await db.insert(channelSessions).values([
    {
      channelId: directChannelId,
      platformAddress: client.sessionAddress(directAddress),
      conversationId: origin.id,
      status: "active",
      receive: "routed",
    },
    {
      channelId: telegramChannelId,
      platformAddress: String(Math.floor(1e9 + Math.random() * 8e9)),
      conversationId: origin.id,
      status: "active",
      receive: "routed",
    },
  ]);

  const compiled: PipelineDefinition = {
    name,
    trigger: { kind: "command", phrase: "run the test pipeline" },
    stages: [
      { id: "draft", kind: "agentic", instructions: "Draft a plan.", output: { kind: "text" } },
      { id: "approve", kind: "gate", instructions: "Approve the plan?", gate },
      { id: "build", kind: "agentic", instructions: "Build it.", output: { kind: "text" } },
    ],
  };
  await app.runInTx(async (tx) => {
    const definition = await app.pipelineStore.insertDefinition(tx, {
      userId,
      name,
      sourceText: "draft, approve, build",
      compiled,
    });
    await app.pipelineStore.activateDefinition(tx, userId, definition.id);
  });

  return { name, profileId: profile.id, originConversationId: origin.id, directAddress };
}

/** The chat turn that started a run, still open. */
async function insertOriginTurn(conversationId: string): Promise<string> {
  const rows = await db
    .insert(turns)
    .values({
      conversationId,
      executionKey: `it-run-origin:${randomUUID()}`,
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
  return expectDefined(rows[0], "origin turn").id;
}

async function endOriginTurn(turnId: string): Promise<void> {
  await db
    .update(turns)
    .set({ status: "failed", failureKind: "abandoned", settlementWake: "owed" })
    .where(eq(turns.id, turnId));
}

/** Where the job of the run's stage at `stageIndex` is. */
function stageState(runId: string, stageIndex: number) {
  return app.orchestration.temporal.client.workflow
    .getHandle(
      flowWorkflowId("pipeline-stage-runner", `pipeline-stage-due-${runId}-${stageIndex}-0`),
    )
    .query(stageStateQuery);
}

function startRun(args: { name: string; profileId: string; originTurnId: string | null }) {
  return startPipelineRun(
    {
      runInTx: app.runInTx,
      pipelineStore: app.pipelineStore,
      runStore: app.pipelineRunStore,
      agentStore: app.agentStore,
      transportStore: app.transportStore,
      owedEvents: app.owedEventStore,
      relay: app.owedRelay,
      isSomeoneThere: someoneThere(() => false),
      gateChannelTypes: new Set(["telegram"]),
    },
    { userId, idempotencyKey: `it-run:${randomUUID()}`, ...args },
  );
}

async function readRun(runId: string) {
  return expectDefined(
    (await db.select().from(pipelineRuns).where(eq(pipelineRuns.id, runId)).limit(1))[0],
    `pipeline run ${runId}`,
  );
}

async function waitForRun(
  runId: string,
  ready: (run: Awaited<ReturnType<typeof readRun>>) => boolean,
  label: string,
  timeoutMs: number,
) {
  return vi.waitFor(
    async () => {
      const run = await readRun(runId);
      if (!ready(run))
        throw new Error(`run ${runId} not ${label} yet (${run.status} at ${run.currentStage})`);
      return run;
    },
    { timeout: timeoutMs, interval: 250 },
  );
}

/** The client's feed entry at `address` whose text contains `text`. */
function waitForOutbound(address: string, text: string) {
  return feed.waitFor((e) => e.address === address && entryText(e).includes(text), {
    timeoutMs: 45_000,
    from: 0,
    label: `at ${address} containing ${JSON.stringify(text)}`,
  });
}

describe("pipeline run engine", () => {
  it("runs a chat-started pipeline through an approved gate to completion", async () => {
    const seeded = await seedRunnable({ timeout: "1d", onTimeout: { kind: "abort" } });
    const originTurnId = await insertOriginTurn(seeded.originConversationId);
    const started = await startRun({
      name: seeded.name,
      profileId: seeded.profileId,
      originTurnId,
    });
    const { runId } = started._unsafeUnwrap();

    // The first stage waits for the turn that started the run to end.
    await vi.waitFor(
      async () => expect(await stageState(runId, 0)).toEqual({ kind: "origin_wait" }),
      {
        timeout: 20_000,
        interval: 100,
      },
    );
    await endOriginTurn(originTurnId);
    const parked = await waitForRun(
      runId,
      (run) => run.status === "waiting_gate",
      "parked on its gate",
      // Under the 30 s the stage waits at most: parking in time proves the
      // origin turn's end was read, not timed out.
      20_000,
    );

    expect(parked.currentStage).toBe("approve");
    expect(parked.stageOutputs).toEqual({ draft: { kind: "text", text: DRAFT_REPLY } });
    await waitForOutbound(seeded.directAddress, DRAFT_REPLY);

    const gateKey = pipelineGateKey(runId, 1, 0);
    // A tap emits through the publisher, which routes it to the resolver on Temporal.
    await app.orchestration.publisher.send(
      buildPipelineGateTapEvent({ runId, gateKey, decision: "approved" }),
    );

    const completed = await waitForRun(
      runId,
      (run) => run.status === "completed",
      "completed",
      45_000,
    );
    expect(completed.stageOutputs).toEqual({
      draft: { kind: "text", text: DRAFT_REPLY },
      build: { kind: "text", text: BUILD_REPLY },
    });
    expect(completed.gateResolution).toEqual({
      gateKey,
      resolverRunId: expect.stringMatching(/^pipeline-gate-resolver:/),
    });
    await waitForOutbound(seeded.directAddress, `✅ Pipeline "${seeded.name}" completed.`);

    // The approval cancelled the gate's waiter.
    const waiter = app.orchestration.temporal.client.workflow.getHandle(
      flowWorkflowId("pipeline-gate-waiter", pipelineGateWaiterKey(gateKey, 0)),
    );
    await vi.waitFor(
      async () => expect((await waiter.describe()).status.name).not.toBe("RUNNING"),
      { timeout: 10_000, interval: 250 },
    );

    // One persisted stage prompt per agentic stage, keyed on the run cursor.
    const prompts = await db
      .select({ key: inboundMessages.idempotencyKey })
      .from(inboundMessages)
      .where(
        and(
          eq(inboundMessages.source, "pipeline"),
          like(inboundMessages.idempotencyKey, `pipeline:${runId}:%`),
        ),
      );
    expect(prompts.map((p) => p.key).sort()).toEqual([
      `pipeline:${runId}:build:0`,
      `pipeline:${runId}:draft:0`,
    ]);
  });

  it("answers the chat that asked for a run, once, before the run's first stage does", async () => {
    const seeded = await seedRunnable({ timeout: "1d", onTimeout: { kind: "abort" } });
    const from = feed.count;

    const asked = expectOk(
      await expectDefined(app.directTransport, "the Direct transport").acceptKeyed(
        hashBearerToken(client.token),
        seeded.directAddress,
        `please start ${seeded.name}`,
        new Date(),
        randomUUID(),
      ),
    );
    expect(asked.conversationId).toBe(seeded.originConversationId);
    await waitForOutbound(seeded.directAddress, DRAFT_REPLY);

    const replies = feed
      .entries()
      .slice(from)
      .filter((entry) => entry.address === seeded.directAddress && entry.kind === "reply")
      .map(entryText);
    expect(replies).toEqual([ACK_REPLY, DRAFT_REPLY]);
  });

  it("proceeds past a gate whose timeout elapses", async () => {
    // 0.05m = 3s: the waiter's real sleep, kept short.
    const seeded = await seedRunnable({ timeout: "0.05m", onTimeout: { kind: "proceed" } });
    const { runId } = (
      await startRun({ name: seeded.name, profileId: seeded.profileId, originTurnId: null })
    )._unsafeUnwrap();

    const completed = await waitForRun(
      runId,
      (run) => run.status === "completed",
      "completed",
      45_000,
    );

    expect(completed.stageOutputs).toEqual({
      draft: { kind: "text", text: DRAFT_REPLY },
      build: { kind: "text", text: BUILD_REPLY },
    });
    expect(completed.gateResolution).toEqual({
      gateKey: pipelineGateKey(runId, 1, 0),
      resolverRunId: expect.stringMatching(/^pipeline-gate-resolver:/),
    });
    await waitForOutbound(
      seeded.directAddress,
      `⏱ Checkpoint timed out — pipeline "${seeded.name}" is proceeding to "build".`,
    );
  });

  it("answers a chat turn on the run conversation while a stage turn runs", async () => {
    let release = () => {};
    draftHold = new Promise<void>((resolve) => {
      release = resolve;
    });
    modelCalls.length = 0;
    try {
      const seeded = await seedRunnable({ timeout: "1d", onTimeout: { kind: "abort" } });
      const { runId, conversationId } = (
        await startRun({ name: seeded.name, profileId: seeded.profileId, originTurnId: null })
      )._unsafeUnwrap();

      await vi.waitFor(
        () => {
          if (!modelCalls.some((c) => c.edge === "start" && DRAFT_PROMPT.test(c.prompt)))
            throw new Error("draft stage turn has not reached the model yet");
        },
        { timeout: 20_000, interval: 100 },
      );

      // The user's session is routed onto the run conversation.
      const accepted = expectOk(
        await expectDefined(app.directTransport, "the Direct transport").acceptKeyed(
          hashBearerToken(client.token),
          seeded.directAddress,
          `${CHAT_MARKER} ${randomUUID()}`,
          new Date(),
          randomUUID(),
        ),
      );
      expect(accepted.conversationId).toBe(conversationId);
      // The message is deferred to the stage's turn, whose settlement wakes it.
      await vi.waitFor(
        async () => {
          const [held] = await db
            .select({ deferredIds: turns.deferredIds })
            .from(turns)
            .where(
              and(eq(turns.conversationId, conversationId), eq(turns.batchSource, "pipeline")),
            );
          expect(held?.deferredIds).toEqual([accepted.inboundMessageId]);
        },
        { timeout: 20_000, interval: 100 },
      );
      release();

      await waitForOutbound(seeded.directAddress, CHAT_REPLY);
      const draftEnd = modelCalls.findIndex((c) => c.edge === "end" && DRAFT_PROMPT.test(c.prompt));
      const chatStart = modelCalls.findIndex(
        (c) => c.edge === "start" && c.prompt.includes(CHAT_MARKER),
      );
      expect(draftEnd).toBeGreaterThanOrEqual(0);
      expect(chatStart).toBeGreaterThanOrEqual(0);
      expect(chatStart).toBeGreaterThan(draftEnd);

      const parked = await waitForRun(
        runId,
        (run) => run.status === "waiting_gate",
        "parked on its gate",
        20_000,
      );
      expect(parked.stageOutputs).toEqual({ draft: { kind: "text", text: DRAFT_REPLY } });
      await app.orchestration.publisher.send(
        buildPipelineGateTapEvent({
          runId,
          gateKey: pipelineGateKey(runId, 1, 0),
          decision: "cancelled",
        }),
      );
      await waitForRun(runId, (run) => run.status === "cancelled", "cancelled", 20_000);
    } finally {
      release();
      draftHold = null;
    }
  });
});
