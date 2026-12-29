import { randomUUID } from "node:crypto";
import { Context } from "@temporalio/activity";
import { ApplicationFailure } from "@temporalio/common";
import { eq } from "drizzle-orm";
import { err, ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { z } from "zod";
import type { Database, Transactor } from "../../db/index.js";
import type { ChatStreamFrame, ContentFrame, StopReason } from "../../llm/types.js";
import type { EventPublisher } from "../../temporal/event-publisher.js";
import { seedSession } from "../../test/agent-store-fixtures.js";
import { assertKind, expectDefined } from "../../test/assertions.js";
import {
  doneFrame,
  mockDeliveryRouter,
  mockProvider,
  scriptedStream,
} from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import {
  admitScheduledTurn,
  offerEveryTool,
  turnPreparation,
} from "../../test/turn-preparation.js";
import { DrizzleAgentStore } from "../store/index.js";
import { turns } from "../store/schema.js";
import { defineTool, ToolRegistry } from "../tools.js";
import { createTurnActivities, type TurnActivityDeps } from "./create-turn-activities.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleAgentStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

afterAll(async () => {
  await close();
});

/** Content planted in what the deps return: the user's message, the model's output, a tool's result, a provider's error. */
const MARKER = "SENTINEL-private-7f3a";

const USAGE = { inputTokens: 10, outputTokens: 5 };

const heartbeat = vi.fn<() => void>();

/** Run what follows as attempt `n` of an activity, cancelled through `controller`. */
function asAttempt(n: number, controller: AbortController): void {
  const context = mock<Context>({ info: { attempt: n }, heartbeat });
  // Defined after the mock is built, so the signal stays the real one: the
  // mock would wrap a default in a proxy, which `AbortSignal.any` refuses.
  Object.defineProperty(context, "cancellationSignal", { value: controller.signal });
  vi.spyOn(Context, "current").mockReturnValue(context);
}

type Step = { frames: ContentFrame[]; stopReason: StopReason } | { error: Error };

function says(text: string): Step {
  return { frames: [{ type: "text_delta", text }], stopReason: "end_turn" };
}

/** A call to the `lookup` tool with content in its input. */
const LOOKUP_ROUND: Step = {
  frames: [{ type: "tool_start", id: "toolu_0", name: "lookup", input: { q: MARKER } }],
  stopReason: "tool_use",
};

/** The `lookup` tool, whose result holds content. */
function lookupTools(): ToolRegistry {
  const tools = new ToolRegistry();
  tools.register(
    defineTool({
      retry: "safe",
      requires: "any_turn",
      name: "lookup",
      description: "Looks a thing up.",
      schema: z.object({ q: z.string() }),
      handler: async ({ q }) => ok(`found ${q} ${MARKER}`),
    }),
  );
  return tools;
}

/**
 * An admitted turn over an inbound row holding content, whose provider
 * streams `script` in order, with the activities bound over its deps.
 */
async function boundTurn(...script: Step[]) {
  const prep = await turnPreparation(tx, { tools: lookupTools() });
  await offerEveryTool(db, prep);
  const sessionId = await seedSession(tx, prep.conversationId);
  const turnId = await admitScheduledTurn(db, tx, prep.conversationId, `question ${MARKER}`);
  let cursor = 0;
  const chatStream = vi.fn((): AsyncGenerator<ChatStreamFrame> => {
    const step = expectDefined(script[cursor++], "script step");
    if ("error" in step) {
      // biome-ignore lint/correctness/useYield: a stream that fails before its first frame
      return (async function* (): AsyncGenerator<ChatStreamFrame> {
        throw step.error;
      })();
    }
    return scriptedStream(step.frames, doneFrame(step.stopReason, USAGE));
  });
  const countTokens = vi.fn().mockResolvedValue(100);
  const provider = mockProvider({ chatStream, countTokens });
  const deliveryRouter = mockDeliveryRouter({
    resolveReplyTargets: vi.fn().mockResolvedValue([{ sessionId, voice: false, batch: true }]),
  });
  const publisher = mock<EventPublisher>();
  const deps: TurnActivityDeps = {
    ...prep.deps,
    resolveProvider: async () => ({
      provider,
      limits: { contextWindow: null, maxOutputTokens: null },
    }),
    deliveryRouter,
    publisher,
    owedEvents: mock<TurnActivityDeps["owedEvents"]>(),
    stageRuns: mock<TurnActivityDeps["stageRuns"]>(),
    relay: mock<TurnActivityDeps["relay"]>(),
    admitTurn: vi.fn(),
    failTurn: vi.fn(),
  };
  return {
    activities: createTurnActivities(deps),
    deps,
    conversationId: prep.conversationId,
    sessionId,
    turnId,
    countTokens,
    publisher,
    sent: vi.mocked(deliveryRouter.sendToSession),
  };
}

async function iterationLease(turnId: string, iteration: number) {
  return expectDefined(await tx((trx) => store.getTurnIteration(trx, turnId, iteration)), "row")
    .lease;
}

async function toolLease(turnId: string) {
  const [first] = await tx((trx) => store.listTurnIterations(trx, turnId));
  return expectDefined(first?.toolResults[0], "tool row").lease;
}

/** What a thrown failure carries into history: its type, retryability, message and details. */
async function failureOf(run: Promise<unknown>): Promise<ApplicationFailure> {
  const thrown = await run.then(
    () => {
      throw new Error("the activity returned");
    },
    (error: unknown) => error,
  );
  if (!(thrown instanceof ApplicationFailure)) throw thrown;
  return thrown;
}

describe("createTurnActivities", () => {
  it("runs a turn's activities over its rows under each attempt's lease, answering in ids and kinds", async () => {
    const turn = await boundTurn(LOOKUP_ROUND, says(`the answer ${MARKER}`));
    const { activities: a, turnId, conversationId, sessionId } = turn;
    const results: unknown[] = [];
    const record = <T>(result: T): T => {
      results.push(result);
      return result;
    };

    asAttempt(1, new AbortController());
    expect(record(await a.prepareTurn({ turnId, generation: 0 }))).toEqual({
      ok: true,
      value: { kind: "prepared", voice: false },
    });

    asAttempt(2, new AbortController());
    expect(record(await a.llmIteration({ turnId, iteration: 1, generation: 0 }))).toEqual({
      ok: true,
      value: {
        kind: "tools",
        calls: [{ position: 0, parallelSafe: false, retry: "safe" }],
      },
    });
    expect(await iterationLease(turnId, 1)).toBe(2);

    asAttempt(1, new AbortController());
    expect(record(await a.toolCall({ turnId, iteration: 1, position: 0, generation: 0 }))).toEqual({
      kind: "ok",
    });
    expect(await toolLease(turnId)).toBe(1);

    asAttempt(3, new AbortController());
    expect(record(await a.completeIteration({ turnId, iteration: 1, generation: 0 }))).toEqual({
      kind: "continue",
    });

    // A later generation's first attempt holds a lease above every lease of the one before.
    asAttempt(1, new AbortController());
    expect(record(await a.llmIteration({ turnId, iteration: 2, generation: 1 }))).toEqual({
      ok: true,
      value: { kind: "final" },
    });
    expect(await iterationLease(turnId, 2)).toBe(11);

    const finished = record(await a.finishStream({ turnId, ending: "complete" }));
    const { targets } = record(await a.resolveReplyTargets({ turnId }));
    expect(targets).toEqual([{ sessionId, parts: ["text"], batch: true }]);

    const persisted = record(await a.persistTurn({ turnId, targets, streamed: finished.sessions }));
    assertKind(persisted, "persisted");
    expect(persisted.owedDeliveryIds).toHaveLength(1);
    // A replay of the committed Complete still owes the rows its attempt wrote.
    expect(record(await a.persistTurn({ turnId, targets, streamed: [] }))).toEqual(persisted);

    const [deliveryId] = persisted.owedDeliveryIds;
    expect(
      record(
        await a.deliverToSession({
          deliveryId: expectDefined(deliveryId, "delivery"),
          conversationId,
          turnId,
          streams: [],
        }),
      ),
    ).toEqual({ ok: true, value: { kind: "delivered" } });
    // The reply reached the session, loaded by id from the turn's rows.
    expect(expectDefined(turn.sent.mock.calls[0], "send")[1]).toMatchObject({
      kind: "text",
      content: `the answer ${MARKER}`,
    });

    expect(
      record(
        await a.announceReply({ turnId, conversationId, replyMessageId: persisted.replyMessageId }),
      ),
    ).toEqual({ kind: "announced" });
    expect(turn.publisher.send).toHaveBeenCalledOnce();
    expect(record(await a.loadTurnFlags({ turnId }))).toEqual({
      status: "completed",
      generation: 0,
      interruptRequested: false,
    });

    expect(JSON.stringify(results)).not.toContain(MARKER);
  });

  it("pauses and resumes a turn by its ids, answering in kinds and generations", async () => {
    const { activities: a, turnId, conversationId, deps } = await boundTurn();

    expect(
      await a.pauseTurn({ conversationId, turnId, reason: "provider_unavailable", generation: 1 }),
    ).toEqual({ kind: "paused", generation: 1 });
    expect(deps.deliveryRouter.notifyConversation).not.toHaveBeenCalled();
    expect(await a.loadTurnFlags({ turnId })).toEqual({
      status: "paused",
      generation: 1,
      interruptRequested: false,
    });
    expect(await a.resumeTurn({ conversationId, turnId, generation: 1 })).toEqual({
      kind: "resumed",
    });
    expect(await a.resumeTurn({ conversationId, turnId, generation: 2 })).toEqual({
      kind: "stale",
      status: "open",
      generation: 1,
    });
    expect(await a.loadTurnFlags({ turnId })).toEqual({
      status: "open",
      generation: 1,
      interruptRequested: false,
    });
  });

  it("heartbeats every 5 s through a long attempt", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const turn = await boundTurn(says("unused"));
    asAttempt(1, new AbortController());
    expect(await turn.activities.prepareTurn({ turnId: turn.turnId, generation: 0 })).toMatchObject(
      { ok: true },
    );
    heartbeat.mockClear();
    const slow = mockProvider({
      chatStream: vi.fn(async function* (): AsyncGenerator<ChatStreamFrame> {
        started.resolve();
        await release.promise;
        yield* scriptedStream([{ type: "text_delta", text: "done" }], doneFrame("end_turn", USAGE));
      }),
    });
    const activities = createTurnActivities({
      ...turn.deps,
      resolveProvider: async () => ({
        provider: slow,
        limits: { contextWindow: null, maxOutputTokens: null },
      }),
    });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

    const running = activities.llmIteration({ turnId: turn.turnId, iteration: 1, generation: 0 });
    await started.promise;
    expect(heartbeat).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(heartbeat).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(heartbeat).toHaveBeenCalledTimes(2);
    release.resolve();

    expect(await running).toEqual({ ok: true, value: { kind: "final" } });
  });

  it.each([
    { status: 503, kind: "provider_unavailable", nonRetryable: false },
    { status: 401, kind: "auth", nonRetryable: true },
    { status: 402, kind: "billing", nonRetryable: true },
    { status: 400, kind: "bad_request", nonRetryable: true },
  ])(
    "throws llmIteration's HTTP $status as $kind, carrying none of the provider's text",
    async ({ status, kind, nonRetryable }) => {
      const turn = await boundTurn({ error: Object.assign(new Error(MARKER), { status }) });
      asAttempt(1, new AbortController());
      await turn.activities.prepareTurn({ turnId: turn.turnId, generation: 0 });

      const failure = await failureOf(
        turn.activities.llmIteration({ turnId: turn.turnId, iteration: 1, generation: 0 }),
      );

      expect(failure).toMatchObject({ type: kind, nonRetryable, details: [{ kind }] });
      expect(JSON.stringify([failure.message, failure.details])).not.toContain(MARKER);
    },
  );

  it.each([
    { status: 503, kind: "provider_unavailable", nonRetryable: false },
    { status: 401, kind: "auth", nonRetryable: true },
  ])(
    "throws prepareTurn's HTTP $status as $kind, carrying none of the provider's text",
    async ({ status, kind, nonRetryable }) => {
      const turn = await boundTurn();
      turn.countTokens.mockRejectedValue(Object.assign(new Error(MARKER), { status }));
      asAttempt(1, new AbortController());

      const failure = await failureOf(
        turn.activities.prepareTurn({ turnId: turn.turnId, generation: 0 }),
      );

      expect(failure).toMatchObject({ type: kind, nonRetryable, details: [{ kind }] });
      expect(JSON.stringify([failure.message, failure.details])).not.toContain(MARKER);
    },
  );

  it("returns llmIteration's stale as an outcome for an attempt a larger lease superseded", async () => {
    const turn = await boundTurn(says("unused"));
    asAttempt(1, new AbortController());
    await turn.activities.prepareTurn({ turnId: turn.turnId, generation: 0 });
    await tx((trx) => store.claimIteration(trx, { turnId: turn.turnId, iteration: 1, lease: 15 }));

    expect(
      await turn.activities.llmIteration({ turnId: turn.turnId, iteration: 1, generation: 0 }),
    ).toEqual({ ok: false, error: { kind: "stale" } });
  });

  it("hands each attempt's cancellation to the use case, which throws only its reason", async () => {
    const turn = await boundTurn();
    const controller = new AbortController();
    const reason = new Error("cancelled");
    controller.abort(reason);
    asAttempt(1, controller);
    const { activities: a, turnId } = turn;

    await expect(a.llmIteration({ turnId, iteration: 1, generation: 0 })).rejects.toBe(reason);
    await expect(a.toolCall({ turnId, iteration: 1, position: 0, generation: 0 })).rejects.toBe(
      reason,
    );
    await expect(a.completeIteration({ turnId, iteration: 1, generation: 0 })).rejects.toBe(reason);
  });

  it("refuses an attempt past the ninth, which would take the next generation's lease", async () => {
    const turn = await boundTurn(says("unused"));
    asAttempt(1, new AbortController());
    await turn.activities.prepareTurn({ turnId: turn.turnId, generation: 0 });
    asAttempt(10, new AbortController());

    await expect(
      turn.activities.llmIteration({ turnId: turn.turnId, iteration: 1, generation: 0 }),
    ).rejects.toThrow(RangeError);
    expect(await tx((trx) => store.getTurnIteration(trx, turn.turnId, 1))).toBeUndefined();
  });

  it("returns admission's and Fail's missing conversation as an outcome, and their verdicts as values", async () => {
    const turn = await boundTurn();
    const { conversationId } = turn;
    const EPOCH = "2026-05-19T12:00:00.000Z";
    vi.mocked(turn.deps.admitTurn)
      .mockResolvedValueOnce(err({ kind: "conversation_not_found" }))
      .mockResolvedValueOnce(ok({ kind: "cooldown", notify: true, lastErroredAt: EPOCH }));
    vi.mocked(turn.deps.failTurn)
      .mockResolvedValueOnce(err({ kind: "conversation_not_found" }))
      .mockResolvedValueOnce(ok({ kind: "failed", turnId: turn.turnId, stageRun: null }));
    const wake = { origin: "window", triggerInboundId: null } as const;
    const fail = {
      conversationId,
      executionKey: "handle-message:k",
      kind: "internal",
      writeKey: "turn-failed:handle-message:k",
    } as const;

    expect(await turn.activities.admitTurn({ conversationId, executionKey: "k", wake })).toEqual({
      ok: false,
      error: { kind: "conversation_not_found" },
    });
    expect(await turn.activities.admitTurn({ conversationId, executionKey: "k", wake })).toEqual({
      ok: true,
      value: { kind: "cooldown", notify: true, lastErroredAt: EPOCH },
    });
    expect(await turn.activities.failTurnAndArm(fail)).toEqual({
      ok: false,
      error: { kind: "conversation_not_found" },
    });
    expect(await turn.activities.failTurnAndArm(fail)).toEqual({
      ok: true,
      value: { kind: "failed", turnId: turn.turnId, stageRun: null },
    });
    expect(turn.deps.failTurn).toHaveBeenCalledWith(fail);
    expect(turn.deps.deliveryRouter.historyChanged).toHaveBeenLastCalledWith(conversationId);
  });

  it("returns interruptTurn's missing conversation as an outcome, and its verdict as a value", async () => {
    const turn = await boundTurn();
    // Past the store: the request needs a `user` turn, which the fixture doesn't admit.
    await db
      .update(turns)
      .set({ batchSource: "user", interruptWakeId: "inbound-ready-interrupt" })
      .where(eq(turns.id, turn.turnId));
    vi.mocked(turn.deps.owedEvents.record).mockResolvedValue([]);
    const args = { conversationId: turn.conversationId, turnId: turn.turnId, generation: 0 };

    expect(await turn.activities.interruptTurn({ ...args, conversationId: randomUUID() })).toEqual({
      ok: false,
      error: { kind: "conversation_not_found" },
    });
    expect(await turn.activities.interruptTurn(args)).toEqual({
      ok: true,
      value: { kind: "released" },
    });
    expect(turn.deps.deliveryRouter.historyChanged).toHaveBeenLastCalledWith(turn.conversationId);
  });
});
