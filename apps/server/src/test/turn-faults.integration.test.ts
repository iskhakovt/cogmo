/// <reference path="../../test/vitest.d.ts" />

/**
 * The chat turn on the full stack, `bootstrap()`'s functions and activities
 * on the file's Temporal workers, through faults a unit can't show
 * (design/turn-workflow.md → Tests):
 *
 * - a worker shut down mid-stream and mid-tool: the attempt ends
 *   `worker_shutdown`, its retry runs on a second worker at a larger lease,
 *   and the turn replies once;
 * - an attempt that goes silent mid-stream, as a dead worker's does: the
 *   server times it out, its retry takes the iteration at a larger lease, and
 *   the late attempt ends `timed_out`;
 * - a second user message mid-stream under the `interrupt` busy policy: the
 *   stream's attempt is cancelled and keeps its fragment before
 *   `interruptTurn` stops the turn, and the next turn answers the message;
 * - a `turnInterrupt` signal with no request, then an abandon, mid-stream:
 *   the signal cancels nothing, and the abandon's cancel keeps no fragment;
 * - no content in any workflow's history across those turns, a tool's input,
 *   a provider's refusal and the interrupt.
 *
 * The model is a stub that answers by the marker in the turn's first user
 * message, so the file has no cassette.
 */

import { randomUUID } from "node:crypto";
import { historyToJSON } from "@temporalio/common/proto-utils";
import { and, asc, eq, sql } from "drizzle-orm";
import { connect } from "inngest/connect";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it, type MockInstance, vi } from "vitest";
import { z } from "zod";
import { STREAM_STOPPED_COPY } from "../agent/handle-message/finish-stream.js";
import { turnControlUpdate } from "../agent/handle-message/turn-control.js";
import { turnInterruptSignal } from "../agent/handle-message/turn-interrupt.js";
import { turnIterations, turns, turnToolResults } from "../agent/store/schema/turns.js";
import { coreMemoryBlocks, messages, profiles } from "../agent/store/schema.js";
import { db } from "../db/index.js";
import { env } from "../env.js";
import { bootstrap } from "../index.js";
import { buildInboundArrivedEvent } from "../inngest/events.js";
import { anthropicAttachmentLimits } from "../llm/attachment-limits.js";
import type { LlmProvider } from "../llm/provider.js";
import type { ChatOptions, ChatParams, ChatStreamFrame, LlmResponse } from "../llm/types.js";
import {
  channelSessions,
  channels,
  inboundMessages,
  replyDeliveries,
} from "../transport/store/schema.js";
import type { Adapter } from "../transport/types.js";
import { asBatchAdapter, expectDefined, expectOk } from "./assertions.js";
import {
  addTestDirectClient,
  entryText,
  FeedReader,
  type TestDirectClient,
} from "./direct-client.js";
import { type FileWorker, startFileWorker } from "./file-worker.js";
import { createIsolatedUser } from "./isolated-user.js";
import { fileTemporal } from "./worker-temporal.js";

// `env` is built when `env.js` is first imported: the policy goes in before.
vi.hoisted(() => {
  process.env.TURN_BUSY_POLICY = "interrupt";
});

/** Each scenario's user message carries its marker; every marker is content no history may hold. */
const STREAM_PROMPT = "stream-marker-3b9f: tell me about lighthouses";
const TOOL_PROMPT = "tool-marker-51d2: remember my project";
const STALL_PROMPT = "stall-marker-e07a: tell me about tides";
const REFUSED_PROMPT = "refused-marker-9c44: this request is refused";
const STREAM_REPLY = "reply-stream-0d1c: lighthouses guide ships.";
const TOOL_REPLY = "reply-tool-7a63: saved.";
const STALL_REPLY = "reply-stall-4e85: tides follow the moon.";
const PARTIAL_TEXT = "partial-text-a2f0 ";
const TOOL_CONTENT = "tool-input-6f17: building a boat";
const REFUSAL_TEXT = "refusal-text-b830";
const INTERRUPT_PROMPT = "interrupt-marker-58ad: tell me about rivers";
const NEXT_PROMPT = "next-marker-c3e1: and about lakes";
const INTERRUPT_PARTIAL = "partial-interrupt-91b7 ";
const INTERRUPT_REPLY = "reply-interrupt-2f64: lakes are still.";
const ABANDON_PROMPT = "abandon-marker-7d20: tell me about deserts";
const ABANDON_PARTIAL = "partial-abandon-e5c9 ";
const CONTENT = [
  STREAM_PROMPT,
  TOOL_PROMPT,
  STALL_PROMPT,
  REFUSED_PROMPT,
  STREAM_REPLY,
  TOOL_REPLY,
  STALL_REPLY,
  PARTIAL_TEXT.trim(),
  TOOL_CONTENT,
  REFUSAL_TEXT,
  INTERRUPT_PROMPT,
  NEXT_PROMPT,
  INTERRUPT_PARTIAL.trim(),
  INTERRUPT_REPLY,
  STREAM_STOPPED_COPY,
  ABANDON_PROMPT,
  ABANDON_PARTIAL.trim(),
];

/** Longer than `TURN_HEARTBEAT_TIMEOUT` (15 s), so the server times the silent attempt out. */
const SILENCE_MS = 22_000;

const usage = { inputTokens: 10, outputTokens: 5 };

/** The text of the turn's first user message, its turn context included. */
function firstUserText(params: ChatParams): string {
  const first = params.messages.find((m) => m.role === "user");
  if (first === undefined) return "";
  return typeof first.content === "string"
    ? first.content
    : first.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
}

/** Whether the request's last message carries a tool's result. */
function afterTool(params: ChatParams): boolean {
  const last = params.messages.at(-1);
  return (
    last !== undefined &&
    typeof last.content !== "string" &&
    last.content.some((block) => block.type === "tool_result")
  );
}

/** Resolves when `signal` aborts, rejecting with its reason. */
function aborted(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_, reject) => {
    if (signal === undefined) return;
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

/** Model streams started, per scenario prompt, in order. */
const streamsStarted: string[] = [];

/** Set once the interrupted stream's consumer has taken its partial text. */
let interruptPartialTaken = false;
/** Set once the abandoned stream's consumer has taken its partial text. */
let abandonPartialTaken = false;

/** Released by the mid-tool scenario once its worker is shutting down. */
let coreMemoryLock: { release: () => void; held: Promise<void> } | null = null;

/** Holds `core_memory_blocks` in an open transaction until released, so a write to it waits. */
async function lockCoreMemory(): Promise<void> {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let locked = () => {};
  const isLocked = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const held = db.transaction(async (tx) => {
    await tx.execute(sql`LOCK TABLE core_memory_blocks IN ACCESS EXCLUSIVE MODE`);
    locked();
    await released;
  });
  coreMemoryLock = { release, held };
  await isLocked;
}

async function* script(
  params: ChatParams,
  options: ChatOptions | undefined,
): AsyncGenerator<ChatStreamFrame> {
  const text = firstUserText(params);
  const prompt =
    [
      STREAM_PROMPT,
      TOOL_PROMPT,
      STALL_PROMPT,
      REFUSED_PROMPT,
      INTERRUPT_PROMPT,
      ABANDON_PROMPT,
    ].find((p) => text.includes(p)) ?? text;
  const done = (stopReason: "end_turn" | "tool_use"): ChatStreamFrame => ({
    type: "done",
    meta: { stopReason, model: params.model, usage },
  });
  if (afterTool(params)) {
    yield { type: "text_delta", text: TOOL_REPLY };
    yield done("end_turn");
    return;
  }
  const attempt = streamsStarted.filter((p) => p === prompt).length + 1;
  streamsStarted.push(prompt);
  if (prompt === REFUSED_PROMPT) {
    throw Object.assign(new Error(`invalid request: ${REFUSAL_TEXT}`), { status: 400 });
  }
  if (prompt === TOOL_PROMPT) {
    if (attempt === 1) await lockCoreMemory();
    yield {
      type: "tool_start",
      id: "toolu_turn_faults_1",
      name: "core_memory_update",
      input: { key: "projects", content: TOOL_CONTENT },
    };
    yield done("tool_use");
    return;
  }
  if (prompt === ABANDON_PROMPT) {
    yield { type: "text_delta", text: ABANDON_PARTIAL };
    abandonPartialTaken = true;
    await aborted(options?.signal);
  }
  if (prompt === INTERRUPT_PROMPT) {
    // The first turn's stream ends only on its cancellation; the next turn,
    // whose transcript starts with the same message, answers.
    if (attempt === 1) {
      yield { type: "text_delta", text: INTERRUPT_PARTIAL };
      interruptPartialTaken = true;
      await aborted(options?.signal);
    }
    yield { type: "text_delta", text: INTERRUPT_REPLY };
    yield done("end_turn");
    return;
  }
  if (prompt === STREAM_PROMPT || prompt === STALL_PROMPT) {
    if (attempt === 1) {
      yield { type: "text_delta", text: PARTIAL_TEXT };
      if (prompt === STALL_PROMPT) {
        // The whole process stops, as a dead worker's would: no heartbeat leaves it.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SILENCE_MS);
      }
      // Ends only on the attempt's cancellation.
      await aborted(options?.signal);
    }
    yield { type: "text_delta", text: prompt === STREAM_PROMPT ? STREAM_REPLY : STALL_REPLY };
    yield done("end_turn");
    return;
  }
  yield { type: "text_delta", text: "ok" };
  yield done("end_turn");
}

const stubProvider: LlmProvider = {
  name: "turn-faults-stub",
  async chat(params): Promise<LlmResponse> {
    return {
      content: [{ type: "text", text: "ok" }],
      stopReason: "end_turn",
      model: params.model,
      usage,
    };
  },
  chatStream: script,
  async countTokens() {
    return 100;
  },
  attachmentLimits: anthropicAttachmentLimits,
};

/** One attempt line of the worker's activity interceptor, the fields these tests read. */
const AttemptLineSchema = z.object({
  msg: z.enum(["activity attempt started", "activity attempt ended"]),
  activityType: z.string(),
  attempt: z.number(),
  turnId: z.string().optional(),
  lease: z.number().optional(),
  settled: z.string().optional(),
  cancellation: z.string().optional(),
});
type AttemptLine = z.infer<typeof AttemptLineSchema>;

const attemptLines: AttemptLine[] = [];
const workerLogger = pino(
  { level: "info" },
  {
    write(line: string) {
      const parsed = AttemptLineSchema.safeParse(JSON.parse(line));
      if (parsed.success) attemptLines.push(parsed.data);
    },
  },
);

function linesOf(turnId: string, activityType: string, msg: "started" | "ended"): AttemptLine[] {
  return attemptLines.filter(
    (l) =>
      l.turnId === turnId && l.activityType === activityType && l.msg === `activity attempt ${msg}`,
  );
}

let app: Awaited<ReturnType<typeof bootstrap>>;
let connection: Awaited<ReturnType<typeof connect>>;
/** The worker polling the file's task queue; a scenario that stops it starts the next. */
let worker: FileWorker | undefined;
let userId: string;
let profileId: string;
let directChannelId: string;
/** The Direct client whose addresses the turns are on, and its reply feed. */
let client: TestDirectClient;
let feed: FeedReader;
/** Every call the delivery router makes to the Direct adapter's `deliver`. */
let directDeliver: MockInstance<Adapter["deliver"]>;

beforeAll(async () => {
  expect(env.TURN_BUSY_POLICY).toBe("interrupt");
  app = await bootstrap({ providerOverride: stubProvider });
  connection = await connect({ apps: [{ client: app.inngest, functions: app.functions }] });
  worker = await startFileWorker(app, { logger: workerLogger });

  userId = await createIsolatedUser(db);
  const profile = await app.runInTx((tx) =>
    app.agentStore
      .createProfile(tx, {
        userId,
        name: `turn-faults-${randomUUID().slice(0, 8)}`,
        basePrompt: "You answer briefly.",
        model: "stub-model",
        toolSet: ["core_memory_update"],
      })
      .then(expectOk),
  );
  profileId = profile.id;
  // Recall would reach Hindsight on every turn; the faults don't need it.
  await db.update(profiles).set({ autoRecall: "off" }).where(eq(profiles.id, profileId));
  directChannelId = expectDefined(
    (
      await db
        .select({ id: channels.id })
        .from(channels)
        .where(eq(channels.type, "direct"))
        .limit(1)
    )[0],
    "direct channel",
  ).id;
  client = await addTestDirectClient(app, "turn-faults");
  feed = new FeedReader(expectDefined(app.directTransport, "the Direct transport"), client);
  // The feed holds one entry per message however often it is delivered, so
  // the adapter's calls are what show a delivery ran once.
  directDeliver = vi.spyOn(
    asBatchAdapter(
      expectDefined(
        app.adapters.find((a) => a.channelId === directChannelId),
        "the Direct adapter",
      ).adapter,
    ),
    "deliver",
  );
}, 60_000);

afterAll(async () => {
  coreMemoryLock?.release();
  if (connection) await connection.close();
  await worker?.stop();
  await app?.orchestration.temporal.close();
});

/** A conversation on a client's address, with the session its turn replies to. */
interface StartedTurn {
  conversationId: string;
  /** The client's own address. */
  address: string;
  sessionId: string;
}

/**
 * A conversation on the client's `address`, and the turn its one inbound
 * `prompt` starts.
 */
async function startTurn(prompt: string): Promise<StartedTurn> {
  const conversation = await app.runInTx((tx) =>
    app.agentStore.createConversation(tx, { userId, profileId, isPrivate: true }),
  );
  const address = `turn-faults-${conversation.id}`;
  const [session] = await db
    .insert(channelSessions)
    .values({
      channelId: directChannelId,
      platformAddress: client.sessionAddress(address),
      conversationId: conversation.id,
      status: "active",
      receive: "routed",
    })
    .returning({ id: channelSessions.id });
  const sessionId = expectDefined(session, "session").id;
  const started = { conversationId: conversation.id, address, sessionId };
  await arrive(started, prompt);
  return started;
}

/** A user message `prompt` arriving on the turn's session, as the Direct ingress commits it. */
async function arrive(started: StartedTurn, prompt: string): Promise<void> {
  const [inbound] = await db
    .insert(inboundMessages)
    .values({
      channelSessionId: started.sessionId,
      conversationId: started.conversationId,
      content: prompt,
      platformTs: new Date(),
      source: "user",
      batchStatus: "pending",
    })
    .returning({ id: inboundMessages.id });
  await app.orchestration.publisher.send(
    buildInboundArrivedEvent({
      conversationId: started.conversationId,
      inboundMessageId: expectDefined(inbound, "inbound").id,
    }),
  );
}

async function turnOf(conversationId: string) {
  return vi.waitFor(
    async () =>
      expectDefined(
        (await db.select().from(turns).where(eq(turns.conversationId, conversationId)))[0],
        "the conversation's turn",
      ),
    { timeout: 20_000, interval: 100 },
  );
}

function waitForStream(prompt: string, count: number): Promise<void> {
  return vi.waitFor(
    () => {
      if (streamsStarted.filter((p) => p === prompt).length < count)
        throw new Error(`stream ${count} of ${JSON.stringify(prompt)} has not started yet`);
    },
    { timeout: 30_000, interval: 100 },
  );
}

/**
 * Waits until no further delivery can come, then checks the reply reached the
 * client once: one feed entry, and one call to the adapter for it. Settled
 * delivery rows mean no new send, since an attempt sends only for an `owed`
 * row. Finished `deliverToSession` attempts mean none is in flight with a row
 * it already read `owed`.
 */
async function deliveredOnce(started: StartedTurn, text: string): Promise<void> {
  const { address, sessionId } = started;
  const turn = await turnOf(started.conversationId);
  await vi.waitFor(
    async () => {
      const rows = await db
        .select({ status: replyDeliveries.status })
        .from(replyDeliveries)
        .where(eq(replyDeliveries.sessionId, sessionId));
      if (rows.length === 0 || rows.some((r) => r.status === "owed"))
        throw new Error(`a delivery to ${address} is still owed`);
      const begun = linesOf(turn.id, "deliverToSession", "started").length;
      if (begun === 0 || linesOf(turn.id, "deliverToSession", "ended").length !== begun)
        throw new Error(`a delivery attempt to ${address} is still running`);
    },
    { timeout: 60_000, interval: 250 },
  );
  await feed.drain();
  const delivered = feed.entries().filter((e) => e.address === address);
  expect(delivered).toHaveLength(1);
  expect(entryText(expectDefined(delivered[0], "the delivery"))).toContain(text);
  const calls = directDeliver.mock.calls.filter(([to]) => to === client.sessionAddress(address));
  expect(calls).toHaveLength(1);
}

/** The stored assistant rows' text, in order. */
async function assistantText(conversationId: string): Promise<string[]> {
  const rows = await db
    .select()
    .from(messages)
    .where(and(eq(messages.conversationId, conversationId), eq(messages.role, "assistant")))
    .orderBy(asc(messages.id));
  return rows.flatMap((row) =>
    typeof row.content === "string"
      ? [row.content]
      : row.content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
  );
}

/**
 * Shuts the polling worker down and starts another on the queue once it has
 * stopped: one process holds one worker per queue, and the server keeps the
 * retry until the new worker polls. `whileStopping` runs during the shutdown.
 */
async function replaceWorker(whileStopping: () => Promise<void>): Promise<void> {
  const stopping = expectDefined(worker, "the running worker").stop();
  worker = undefined;
  await whileStopping();
  await stopping;
  worker = await startFileWorker(app, { logger: workerLogger });
}

/** A history as text, every payload's bytes decoded, so content in any payload shows. */
function readable(history: Parameters<typeof historyToJSON>[0]): string {
  const decoded: unknown = JSON.parse(historyToJSON(history), (key, value: unknown) =>
    key === "data" && typeof value === "string"
      ? Buffer.from(value, "base64").toString("utf8")
      : value,
  );
  return JSON.stringify(decoded);
}

const conversationsSeen: string[] = [];

describe("the chat turn through worker faults", { timeout: 120_000 }, () => {
  it("retries a stream whose worker shut down on another worker, at a larger lease", async () => {
    const started = await startTurn(STREAM_PROMPT);
    const { conversationId } = started;
    conversationsSeen.push(conversationId);
    await waitForStream(STREAM_PROMPT, 1);
    const turn = await turnOf(conversationId);

    await replaceWorker(async () => {});
    await deliveredOnce(started, STREAM_REPLY);

    const [first] = linesOf(turn.id, "llmIteration", "ended");
    expect(first).toMatchObject({ attempt: 1, settled: "failed", cancellation: "worker_shutdown" });
    const retry = expectDefined(
      linesOf(turn.id, "llmIteration", "started").find((l) => l.attempt === 2),
      "the retry's start line",
    );
    expect(retry.lease).toBeGreaterThan(expectDefined(first?.lease, "the first lease"));
    const [iteration] = await db
      .select()
      .from(turnIterations)
      .where(eq(turnIterations.turnId, turn.id));
    expect(iteration).toMatchObject({ iteration: 1, status: "completed", lease: retry.lease });
    expect(await assistantText(conversationId)).toEqual([STREAM_REPLY]);
    expect((await turnOf(conversationId)).status).toBe("completed");
  });

  it("retries a tool call whose worker shut down mid-handler, and settles it once", async () => {
    const started = await startTurn(TOOL_PROMPT);
    const { conversationId } = started;
    conversationsSeen.push(conversationId);
    const turn = await turnOf(conversationId);
    await vi.waitFor(
      async () => {
        const [row] = await db
          .select()
          .from(turnToolResults)
          .where(eq(turnToolResults.turnId, turn.id));
        if (row?.status !== "started") throw new Error("the tool call has not started yet");
      },
      { timeout: 30_000, interval: 100 },
    );

    await replaceWorker(async () => {
      // Past the shutdown's grace time, so the handler's attempt has seen its cancellation.
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      const lock = expectDefined(coreMemoryLock, "the core memory lock");
      lock.release();
      await lock.held;
    });
    await deliveredOnce(started, TOOL_REPLY);

    const [first] = linesOf(turn.id, "toolCall", "ended");
    expect(first).toMatchObject({ attempt: 1, settled: "failed", cancellation: "worker_shutdown" });
    const retry = expectDefined(
      linesOf(turn.id, "toolCall", "started").find((l) => l.attempt === 2),
      "the retry's start line",
    );
    expect(retry.lease).toBeGreaterThan(expectDefined(first?.lease, "the first lease"));
    const rows = await db.select().from(turnToolResults).where(eq(turnToolResults.turnId, turn.id));
    expect(rows).toEqual([
      expect.objectContaining({ position: 0, status: "settled", lease: retry.lease }),
    ]);
    const blocks = await db
      .select({ content: coreMemoryBlocks.content })
      .from(coreMemoryBlocks)
      .where(eq(coreMemoryBlocks.key, "projects"));
    expect(blocks.map((b) => b.content)).toContain(TOOL_CONTENT);
    expect(await assistantText(conversationId)).toEqual([TOOL_REPLY]);
    expect((await turnOf(conversationId)).status).toBe("completed");
  });

  it("times out a silent attempt, and its retry takes the iteration at a larger lease", async () => {
    const started = await startTurn(STALL_PROMPT);
    const { conversationId } = started;
    conversationsSeen.push(conversationId);
    // The stalled attempt freezes this process for `SILENCE_MS`, so a wait
    // that spans the freeze needs a budget well past it.
    const turn = await vi.waitFor(
      async () =>
        expectDefined(
          (await db.select().from(turns).where(eq(turns.conversationId, conversationId)))[0],
          "the conversation's turn",
        ),
      { timeout: 60_000, interval: 100 },
    );

    // The late attempt ends first, so no attempt of the turn is still running
    // when its delivery is counted.
    await vi.waitFor(
      () => {
        if (!linesOf(turn.id, "llmIteration", "ended").some((l) => l.attempt === 1))
          throw new Error("the late attempt has not ended yet");
      },
      { timeout: 60_000, interval: 250 },
    );
    await deliveredOnce(started, STALL_REPLY);
    const late = expectDefined(
      linesOf(turn.id, "llmIteration", "ended").find((l) => l.attempt === 1),
      "the late attempt's end line",
    );
    expect(late).toMatchObject({ settled: "failed", cancellation: "timed_out" });
    const retry = expectDefined(
      linesOf(turn.id, "llmIteration", "started").find((l) => l.attempt === 2),
      "the retry's start line",
    );
    expect(retry.lease).toBeGreaterThan(expectDefined(late.lease, "the late lease"));
    const [iteration] = await db
      .select()
      .from(turnIterations)
      .where(eq(turnIterations.turnId, turn.id));
    expect(iteration).toMatchObject({ iteration: 1, status: "completed", lease: retry.lease });
    expect(await assistantText(conversationId)).toEqual([STALL_REPLY]);
  });

  it("stops a turn a second message interrupts mid-stream, keeping its fragment, and answers the message", async () => {
    const started = await startTurn(INTERRUPT_PROMPT);
    const { conversationId, address } = started;
    conversationsSeen.push(conversationId);
    await vi.waitFor(
      () => {
        if (!interruptPartialTaken) throw new Error("the partial text has not been streamed yet");
      },
      { timeout: 30_000, interval: 100 },
    );
    const first = await turnOf(conversationId);
    await arrive(started, NEXT_PROMPT);

    const [stopped, next] = await vi.waitFor(
      async () => {
        const rows = await db
          .select()
          .from(turns)
          .where(eq(turns.conversationId, conversationId))
          .orderBy(asc(turns.id));
        if (rows[0]?.status !== "interrupted" || rows[1]?.status !== "completed")
          throw new Error("the interrupted turn and the next one have not settled yet");
        return [rows[0], rows[1]];
      },
      { timeout: 60_000, interval: 250 },
    );
    expect(stopped.id).toBe(first.id);
    expect(stopped.interruptWakeId).not.toBeNull();

    // The acknowledged cancel keeps the fragment, with the request's head,
    // before the stop: the attempt ends before interruptTurn starts.
    const [iteration] = await db
      .select()
      .from(turnIterations)
      .where(eq(turnIterations.turnId, stopped.id));
    expect(iteration).toMatchObject({
      iteration: 1,
      status: "interrupted",
      outcome: { kind: "partial", emitted: { text: INTERRUPT_PARTIAL } },
    });
    expect(iteration?.outcome).toHaveProperty("head");
    const ended = attemptLines.findIndex(
      (l) =>
        l.turnId === stopped.id &&
        l.activityType === "llmIteration" &&
        l.msg === "activity attempt ended",
    );
    const stopStarted = attemptLines.findIndex(
      (l) =>
        l.turnId === stopped.id &&
        l.activityType === "interruptTurn" &&
        l.msg === "activity attempt started",
    );
    expect(attemptLines[ended]).toMatchObject({ attempt: 1, cancellation: "cancelled" });
    expect(stopStarted).toBeGreaterThan(ended);

    // One assistant row for the stopped turn: the fragment, then the closing
    // copy tagged for the harness, its reply and carrying its head.
    const [reply] = await db
      .select()
      .from(messages)
      .where(eq(messages.id, expectDefined(stopped.replyMessageId, "the stop's reply row")));
    expect(reply?.content).toEqual([
      { type: "text", text: INTERRUPT_PARTIAL },
      { type: "text", text: STREAM_STOPPED_COPY, harness: "interrupt_notice" },
    ]);
    expect(reply?.transcriptHead).not.toBeNull();
    expect(await assistantText(conversationId)).toEqual([
      INTERRUPT_PARTIAL,
      STREAM_STOPPED_COPY,
      INTERRUPT_REPLY,
    ]);
    const inbound = await db
      .select({ status: inboundMessages.batchStatus })
      .from(inboundMessages)
      .where(eq(inboundMessages.conversationId, conversationId));
    expect(inbound.map((r) => r.status)).toEqual(["answered", "answered"]);
    expect(next.status).toBe("completed");
    await feed.waitFor((e) => e.address === address && entryText(e).includes(INTERRUPT_REPLY), {
      timeoutMs: 30_000,
      from: 0,
      label: `with the next turn's reply at ${address}`,
    });

    // The stopped turn's history: ids, kinds and counts, none of the content.
    const history = readable(
      await app.orchestration.temporal.client.workflow
        .getHandle(stopped.executionKey)
        .fetchHistory(),
    );
    expect(history).toContain(stopped.id);
    expect(history).toContain("turnInterrupt");
    for (const text of [
      INTERRUPT_PROMPT,
      NEXT_PROMPT,
      INTERRUPT_PARTIAL.trim(),
      STREAM_STOPPED_COPY,
      INTERRUPT_REPLY,
    ])
      expect(history).not.toContain(text);
  });

  it("cancels nothing on a signal with no request, and keeps no fragment for an abandon's cancel", async () => {
    const { conversationId } = await startTurn(ABANDON_PROMPT);
    conversationsSeen.push(conversationId);
    await vi.waitFor(
      () => {
        if (!abandonPartialTaken) throw new Error("the partial text has not been streamed yet");
      },
      { timeout: 30_000, interval: 100 },
    );
    const turn = await turnOf(conversationId);
    const handle = app.orchestration.temporal.client.workflow.getHandle(turn.executionKey);
    const events = async () => (await handle.fetchHistory()).events ?? [];
    const reads = (await events()).filter((e) => e.markerRecordedEventAttributes).length;
    await handle.signal(turnInterruptSignal);
    // The workflow task that took the watcher's read has completed: a cancel
    // it decided on would be in history beside the read's marker.
    await vi.waitFor(
      async () => {
        if ((await events()).filter((e) => e.markerRecordedEventAttributes).length <= reads)
          throw new Error("the signal's read has not been recorded yet");
      },
      { timeout: 30_000, interval: 100 },
    );
    expect((await events()).filter((e) => e.activityTaskCancelRequestedEventAttributes)).toEqual(
      [],
    );
    expect(linesOf(turn.id, "llmIteration", "ended")).toEqual([]);
    const [open] = await db.select().from(turnIterations).where(eq(turnIterations.turnId, turn.id));
    expect(open).toMatchObject({ iteration: 1, status: "open", outcome: null });

    expect(
      await handle.executeUpdate(turnControlUpdate, {
        args: [{ action: "abandon" }],
        updateId: randomUUID(),
      }),
    ).toEqual({ kind: "abandoned" });
    const failed = await turnOf(conversationId);
    expect(failed).toMatchObject({ status: "failed", failureKind: "operator" });
    expect(linesOf(turn.id, "llmIteration", "ended")).toEqual([
      expect.objectContaining({ attempt: 1, cancellation: "cancelled" }),
    ]);
    const [closed] = await db
      .select()
      .from(turnIterations)
      .where(eq(turnIterations.turnId, turn.id));
    expect(closed).toMatchObject({ iteration: 1, status: "failed", outcome: null });
    expect(await assistantText(conversationId)).toEqual([]);
  });

  it("fails a refused turn, and no workflow's history holds the turns' content", async () => {
    const { conversationId, address } = await startTurn(REFUSED_PROMPT);
    conversationsSeen.push(conversationId);
    await vi.waitFor(
      async () => {
        const turn = await turnOf(conversationId);
        if (turn.status !== "failed") throw new Error("the refused turn has not failed yet");
        expect(turn.failureKind).toBe("bad_request");
      },
      { timeout: 30_000, interval: 250 },
    );
    await feed.waitFor((e) => e.address === address && e.kind === "notice", {
      timeoutMs: 30_000,
      from: 0,
      label: `with the failure notice at ${address}`,
    });

    const histories: string[] = [];
    const workflows = app.orchestration.temporal.client.workflow;
    for await (const run of workflows.list({
      query: `TaskQueue = "${fileTemporal().taskQueue}"`,
    })) {
      histories.push(readable(await workflows.getHandle(run.workflowId, run.runId).fetchHistory()));
    }
    const all = histories.join("\n");
    for (const id of conversationsSeen) expect(all).toContain(id);
    for (const text of CONTENT) expect(all).not.toContain(text);
  });
});
