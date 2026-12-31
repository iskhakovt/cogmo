import { eq, sql } from "drizzle-orm";
import { err, ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import { ProviderProtocolError } from "../../llm/errors.js";
import { FallbackLlmProvider, RefusalError } from "../../llm/fallback.js";
import { ProviderConfigError } from "../../llm/resolver.js";
import type {
  ChatOptions,
  ChatParams,
  ChatStreamFrame,
  ContentFrame,
  StopReason,
} from "../../llm/types.js";
import { logger } from "../../logger.js";
import { promptServerMismatches } from "../../metrics.js";
import { assertKind, assertStatus, expectDefined, expectOk } from "../../test/assertions.js";
import {
  doneFrame,
  mockDeliveryRouter,
  mockProvider,
  mockStreamHandle,
  mockStreamingAdapter,
  scriptedStream,
} from "../../test/factories.js";
import { captureLogLines } from "../../test/log-lines.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { runTurnLoop } from "../../test/run-turn-loop.js";
import {
  makePipelineTurn,
  offerEveryTool,
  preparedTurn,
  seedRows,
  type TurnPreparation,
  turnPreparation,
} from "../../test/turn-preparation.js";
import { createFencedStreams, isStreamCovered } from "../../transport/fenced-streams.js";
import { DrizzleTransportStore } from "../../transport/store/index.js";
import { replayLoopControl } from "../loop/control.js";
import type { Service } from "../service.js";
import { DrizzleAgentStore } from "../store/index.js";
import { messages, type TurnIterationOutcomeValue } from "../store/schema.js";
import { DEFAULT_INVOCATION_BUDGET, ToolRegistry } from "../tools.js";
import { PrefixViolationError } from "../transcript-head.js";
import { turnCacheIntent } from "../turn-cache-intent.js";
import { bindFrozenTools } from "../turn-tools.js";
import { type LlmIterationDeps, llmIteration } from "./llm-iteration.js";
import { firstDivergingRequest } from "./replayed-heads.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleAgentStore();
const transportStore = new DrizzleTransportStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
  vi.restoreAllMocks();
});

afterAll(async () => {
  await close();
});

const USAGE = { inputTokens: 10, outputTokens: 5 };

/** One provider stream: its frames and stop reason, or a stream that throws `error`. */
type Turn =
  | { frames: ContentFrame[]; stopReason: StopReason }
  | { error: Error }
  | ((params: ChatParams, options?: ChatOptions) => AsyncGenerator<ChatStreamFrame>);

function says(text: string): Turn {
  return { frames: [{ type: "text_delta", text }], stopReason: "end_turn" };
}

function calls(...names: string[]): Extract<Turn, { frames: ContentFrame[] }> {
  return {
    frames: names.map((name, i) => ({
      type: "tool_start",
      id: `toolu_${i}`,
      name,
      input: { q: `${i}` },
    })),
    stopReason: "tool_use",
  };
}

/** A provider streaming `turns` in order. */
function scripted(...turns: Turn[]) {
  let cursor = 0;
  const chatStream = vi.fn((params: ChatParams, options?: ChatOptions) => {
    const turn = expectDefined(turns[cursor++], "script turn");
    if (typeof turn === "function") return turn(params, options);
    if ("error" in turn) {
      // biome-ignore lint/correctness/useYield: a stream that fails before its first frame
      return (async function* (): AsyncGenerator<ChatStreamFrame> {
        throw turn.error;
      })();
    }
    return scriptedStream(turn.frames, doneFrame(turn.stopReason, USAGE));
  });
  return { provider: mockProvider({ chatStream }), chatStream };
}

/** A delivery router whose iteration and append streams record what they were sent. */
function streams() {
  const push = vi.fn().mockResolvedValue(ok(undefined));
  const seal = vi.fn().mockResolvedValue({ kind: "sealed" });
  const append = vi.fn().mockResolvedValue(ok(undefined));
  const router = mockDeliveryRouter({
    prepareIteration: vi.fn().mockResolvedValue(ok({ push, seal })),
    prepareAppend: vi.fn().mockResolvedValue(ok({ push: append })),
  });
  return { router, push, seal, append };
}

function deps(
  prep: TurnPreparation,
  provider: ReturnType<typeof scripted>["provider"],
  router: ReturnType<typeof streams>["router"],
): LlmIterationDeps {
  return {
    ...prep.deps,
    resolveProvider: async () => ({
      provider,
      limits: { contextWindow: null, maxOutputTokens: null },
    }),
    deliveryRouter: router,
  };
}

function run(d: LlmIterationDeps, turnId: string, iteration: number, lease: number) {
  return llmIteration(d, { turnId, iteration, lease, signal: new AbortController().signal });
}

/** Iteration 1 under lease 11, cancelled through `controller`. */
function cancellable(d: LlmIterationDeps, turnId: string, controller: AbortController) {
  return llmIteration(d, { turnId, iteration: 1, lease: 11, signal: controller.signal });
}

async function iterationRow(turnId: string, iteration: number) {
  return expectDefined(await tx((trx) => store.getTurnIteration(trx, turnId, iteration)), "row");
}

/** Settle every call of `iteration` with `content` and close it `completed`, as the tool round would. */
async function closeToolRound(turnId: string, iteration: number, calls: number, content: string) {
  await tx(async (trx) => {
    for (let position = 0; position < calls; position++) {
      await store.startToolCall(trx, { turnId, iteration, position, lease: 11 });
      await store.settleToolCall(trx, {
        turnId,
        iteration,
        position,
        lease: 11,
        outcome: { kind: "ok", content },
      });
    }
    await store.completeIteration(trx, {
      turnId,
      iteration,
      lease: 11,
      close: { status: "completed" },
      notStartedContent: "not started",
    });
  });
}

async function failTurn(conversationId: string, turnId: string) {
  await tx(async (trx) => {
    const turn = expectDefined(await store.getTurn(trx, turnId), "turn");
    const locked = expectDefined(await store.lockConversationForTurn(trx, conversationId), "lock");
    await store.failTurn(trx, locked, turn.executionKey, "internal");
    await store.closeFailedTurnRows(trx, turnId);
  });
}

describe("llmIteration", () => {
  it("streams under its lease, stores the outcome, then seals, and returns the reply", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const { provider } = scripted(says("the answer"));
    const s = streams();

    const result = await run(deps(prep, provider, s.router), turnId, 1, 11);

    expect(expectOk(result)).toEqual({ kind: "final" });
    expect(s.router.prepareIteration).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: prep.conversationId }),
      { iteration: 1, lease: 11 },
    );
    expect(s.push).toHaveBeenCalledWith({ type: "text_delta", text: "the answer" });
    const row = await iterationRow(turnId, 1);
    assertStatusCompleted(row);
    expect(row.outcome.emitted.text).toBe("the answer");
    expect(row.lease).toBe(11);
    expect(s.seal.mock.invocationCallOrder[0]).toBeGreaterThan(
      expectDefined(s.push.mock.invocationCallOrder[0], "push"),
    );
  });

  it("sends, from rows, the bytes the in-memory loop sends, iteration by iteration", async () => {
    const prep = await turnPreparation(tx);
    const { turnId, inputs, transcript } = await preparedTurn(db, tx, prep, "question");
    const live = scripted(calls("tool_a"), says("done"));
    await runTurnLoop({
      provider: live.provider,
      model: inputs.snapshot.model,
      transcript,
      tools: bindFrozenTools(inputs.toolTable, prep.deps.tools),
      service: mock<Service>(),
      maxTokens: inputs.limits.maxOutputTokens,
      cache: turnCacheIntent(prep.conversationId, "chat"),
      clearToolResults: inputs.limits.compaction.clearToolResults,
      turnLogger: logger,
    });
    const rows = scripted(calls("tool_a"), says("done"));
    const d = deps(prep, rows.provider, streams().router);

    expect(expectOk(await run(d, turnId, 1, 11))).toEqual({
      kind: "tools",
      calls: [{ position: 0, parallelSafe: false, retry: "safe" }],
    });
    await closeToolRound(turnId, 1, 1, "ok");
    expect(expectOk(await run(d, turnId, 2, 11))).toEqual({ kind: "final" });

    const sent = (stream: typeof live.chatStream) =>
      stream.mock.calls.map(([params]) => JSON.stringify(params));
    expect(sent(rows.chatStream)).toEqual(sent(live.chatStream));
  });

  it.each([
    { source: "scheduled", retention: "long", site: "iteration" },
    { source: "pipeline", retention: "short", site: "stage" },
  ] as const)(
    "sends a $source turn's request with $retention retention, counting mismatches under $site",
    async ({ source, retention, site }) => {
      const mismatch = { type: "thinking_dropped", reason: "prefix_binding_mismatch" };
      const prep = await turnPreparation(tx);
      const { turnId } = await preparedTurn(db, tx, prep, "question");
      if (source === "pipeline") await makePipelineTurn(db, turnId);
      const { provider, chatStream } = scripted(() =>
        scriptedStream([{ type: "text_delta", text: "hi" }], {
          type: "done",
          meta: {
            stopReason: "end_turn",
            model: "mock-model",
            usage: USAGE,
            inputTransformations: [{ ...mismatch, path: "messages[0]" }],
          },
        }),
      );
      const add = vi.spyOn(promptServerMismatches, "add");

      expectOk(await run(deps(prep, provider, streams().router), turnId, 1, 11));

      expect(chatStream.mock.calls[0]?.[0].cache).toEqual({ key: prep.conversationId, retention });
      expect(add.mock.calls).toEqual([[1, { ...mismatch, site }]]);
    },
  );

  it.each([
    {
      name: "awaiting tools, an unknown one answered",
      script: calls("tool_a", "tool_gone", "tool_a"),
      expected: { kind: "tools", calls: [{ position: 0 }, { position: 2 }] },
    },
    {
      name: "calls past the cap",
      script: calls(...Array.from({ length: 66 }, () => "tool_a")),
      expected: {
        kind: "tools",
        calls: Array.from({ length: 64 }, (_, position) => ({ position })),
      },
    },
    {
      name: "a call the output cap cut off",
      script: { ...calls("tool_a", "tool_a"), stopReason: "max_tokens" } satisfies Turn,
      expected: { kind: "tools", calls: [{ position: 0 }] },
    },
    {
      name: "whole calls before prose the output cap cut",
      script: {
        frames: [...calls("tool_a").frames, { type: "text_delta", text: "and th" }],
        stopReason: "max_tokens",
      } satisfies Turn,
      expected: { kind: "tools", calls: [{ position: 0 }] },
    },
    { name: "a final reply", script: says("hi"), expected: { kind: "final" } },
    {
      name: "a continuation",
      script: { frames: [], stopReason: "end_turn" } satisfies Turn,
      expected: { kind: "continue" },
    },
    {
      name: "a truncated reply",
      script: {
        frames: [{ type: "text_delta", text: "cut" }],
        stopReason: "max_tokens",
      } satisfies Turn,
      expected: { kind: "truncated" },
    },
    {
      name: "a degrade",
      script: { frames: [], stopReason: "refusal" } satisfies Turn,
      expected: { kind: "degrade", reason: "refusal" },
    },
    {
      name: "a degrade of a reply cut off before any text",
      script: { frames: [], stopReason: "max_tokens" } satisfies Turn,
      expected: { kind: "degrade", reason: "max_tokens" },
    },
    {
      name: "a degrade of a stream that failed",
      script: { error: new RefusalError("refused") } satisfies Turn,
      expected: { kind: "degrade", reason: "refusal" },
    },
  ])(
    "returns what the first attempt returned, $name, from the outcome it stored, with no provider call and no write",
    async ({ script, expected }) => {
      const prep = await turnPreparation(tx);
      const { turnId } = await preparedTurn(db, tx, prep, "question");
      const first = await run(
        deps(prep, scripted(script).provider, streams().router),
        turnId,
        1,
        11,
      );
      expect(expectOk(first)).toMatchObject(expected);
      const again = scripted();
      const s = streams();
      const claim = vi.spyOn(store, "claimIteration");
      const record = vi.spyOn(store, "recordIterationOutcome");

      const result = await run(
        { ...deps(prep, again.provider, s.router), agentStore: store },
        turnId,
        1,
        12,
      );

      expect(expectOk(result)).toEqual(expectOk(first));
      expect(again.chatStream).not.toHaveBeenCalled();
      expect(claim).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
      expect(s.router.prepareIteration).not.toHaveBeenCalled();
      expect(s.router.prepareAppend).not.toHaveBeenCalled();
    },
  );

  it("returns turn_failed for a failed turn before any claim or provider call", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    await failTurn(prep.conversationId, turnId);
    const { provider, chatStream } = scripted(says("hi"));

    expect(expectOk(await run(deps(prep, provider, streams().router), turnId, 1, 11))).toEqual({
      kind: "turn_failed",
    });
    expect(chatStream).not.toHaveBeenCalled();
    expect(await tx((trx) => store.getTurnIteration(trx, turnId, 1))).toBeUndefined();
  });

  it("writes nothing and calls no provider under a lease smaller than the row's", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    await tx((trx) => store.claimIteration(trx, { turnId, iteration: 1, lease: 12 }));
    const { provider, chatStream } = scripted(says("hi"));

    const result = await run(deps(prep, provider, streams().router), turnId, 1, 11);

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "stale" });
    expect(chatStream).not.toHaveBeenCalled();
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "open", lease: 12 });
  });

  it("takes an open row over from a smaller lease and stores its outcome", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    await tx((trx) => store.claimIteration(trx, { turnId, iteration: 1, lease: 11 }));

    const result = await run(
      deps(prep, scripted(says("hi")).provider, streams().router),
      turnId,
      1,
      12,
    );

    expect(expectOk(result)).toEqual({ kind: "final" });
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "completed", lease: 12 });
  });

  it("stores nothing when a larger lease claims the row during its stream", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const { provider } = scripted(async function* () {
      await tx((trx) => store.claimIteration(trx, { turnId, iteration: 1, lease: 12 }));
      yield* scriptedStream([{ type: "text_delta", text: "late" }], doneFrame("end_turn", USAGE));
    });

    const result = await run(deps(prep, provider, streams().router), turnId, 1, 11);

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "stale" });
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "open", lease: 12 });
  });

  it("sends nothing once a larger lease claims the row between its claim and its request", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const { provider, chatStream } = scripted(says("late"));
    const s = streams();
    const d: LlmIterationDeps = {
      ...deps(prep, provider, s.router),
      resolveProvider: async () => {
        await tx((trx) => store.claimIteration(trx, { turnId, iteration: 1, lease: 12 }));
        return { provider, limits: { contextWindow: null, maxOutputTokens: null } };
      },
    };

    expect((await run(d, turnId, 1, 11))._unsafeUnwrapErr()).toEqual({ kind: "stale" });
    expect(chatStream).not.toHaveBeenCalled();
    expect(s.router.prepareIteration).not.toHaveBeenCalled();
  });

  it("sends nothing once the turn resumes at a later generation between its claim and its request", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const { provider, chatStream } = scripted(says("late"));
    const s = streams();
    const d: LlmIterationDeps = {
      ...deps(prep, provider, s.router),
      resolveProvider: async () => {
        await tx(async (trx) => {
          const locked = expectDefined(
            await store.lockConversationForTurn(trx, prep.conversationId),
            "lock",
          );
          await store.pauseTurn(trx, locked, turnId, { reason: "timed_out", generation: 1 });
          await store.resumeTurn(trx, locked, turnId, 1);
        });
        return { provider, limits: { contextWindow: null, maxOutputTokens: null } };
      },
    };

    expect((await run(d, turnId, 1, 1))._unsafeUnwrapErr()).toEqual({ kind: "stale" });
    expect(chatStream).not.toHaveBeenCalled();
    expect(s.router.prepareIteration).not.toHaveBeenCalled();
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "open", lease: 1 });
  });

  it("sends nothing once the turn fails between its claim and its request", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const { provider, chatStream } = scripted(says("late"));
    const d: LlmIterationDeps = {
      ...deps(prep, provider, streams().router),
      resolveProvider: async () => {
        await failTurn(prep.conversationId, turnId);
        return { provider, limits: { contextWindow: null, maxOutputTokens: null } };
      },
    };

    expect(expectOk(await run(d, turnId, 1, 11))).toEqual({ kind: "turn_failed" });
    expect(chatStream).not.toHaveBeenCalled();
  });

  it("stores nothing for a turn that failed during its stream", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const s = streams();
    const { provider } = scripted(async function* () {
      await failTurn(prep.conversationId, turnId);
      yield* scriptedStream([{ type: "text_delta", text: "late" }], doneFrame("end_turn", USAGE));
    });

    const result = await run(deps(prep, provider, s.router), turnId, 1, 11);

    expect(expectOk(result)).toEqual({ kind: "turn_failed" });
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "failed", outcome: null });
    expect(s.seal).not.toHaveBeenCalled();
  });

  it("aborts the request on a cancellation mid-stream and writes no outcome", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const { provider, chatStream } = scripted(async function* (_params, options) {
      yield { type: "text_delta", text: "partial" };
      controller.abort(reason);
      throw expectDefined(options?.signal, "signal").reason;
    });

    await expect(
      cancellable(deps(prep, provider, streams().router), turnId, controller),
    ).rejects.toBe(reason);
    expect(chatStream.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "open", lease: 11 });
  });

  it("throws the cancellation, not the provider's own error, once cancelled", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const { provider } = scripted(async function* () {
      yield { type: "text_delta", text: "partial" };
      controller.abort(reason);
      throw Object.assign(new Error("SENTINEL private text"), { status: 503 });
    });

    await expect(
      cancellable(deps(prep, provider, streams().router), turnId, controller),
    ).rejects.toBe(reason);
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "open", lease: 11 });
  });

  it("writes nothing once cancelled during a stream that then finishes", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const { provider } = scripted(async function* () {
      yield { type: "text_delta", text: "partial" };
      controller.abort(reason);
      yield* scriptedStream([], doneFrame("end_turn", USAGE));
    });

    await expect(
      cancellable(deps(prep, provider, streams().router), turnId, controller),
    ).rejects.toBe(reason);
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "open", lease: 11 });
  });

  it("pushes no frame the provider yields after the cancellation", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const { provider } = scripted(async function* () {
      yield { type: "text_delta", text: "before" };
      controller.abort(reason);
      yield { type: "text_delta", text: "after" };
      yield* scriptedStream([], doneFrame("end_turn", USAGE));
    });
    const s = streams();

    await expect(cancellable(deps(prep, provider, s.router), turnId, controller)).rejects.toBe(
      reason,
    );
    expect(s.push.mock.calls).toEqual([[{ type: "text_delta", text: "before" }]]);
  });

  it("writes nothing once cancelled while its write waits for a transaction", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const gate = { armed: false };
    const { provider } = scripted(async function* () {
      yield* scriptedStream([{ type: "text_delta", text: "done" }], doneFrame("end_turn", USAGE));
      gate.armed = true;
    });
    const d: LlmIterationDeps = {
      ...deps(prep, provider, streams().router),
      runInTx: async (cb) => {
        if (gate.armed) controller.abort(reason);
        return tx(cb);
      },
    };

    await expect(cancellable(d, turnId, controller)).rejects.toBe(reason);
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "open", lease: 11 });
  });

  it("writes nothing once cancelled before its write's transaction re-runs on 40001", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const controller = new AbortController();
    const reason = new Error("cancelled");
    vi.spyOn(store, "recordIterationOutcome").mockImplementationOnce(async () => {
      controller.abort(reason);
      throw Object.assign(new Error("could not serialize access"), { code: "40001" });
    });
    const d = {
      ...deps(prep, scripted(says("done")).provider, streams().router),
      agentStore: store,
    };

    await expect(cancellable(d, turnId, controller)).rejects.toBe(reason);
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "open", lease: 11 });
  });

  it("sends no request once another attempt stores the outcome while the stream opens", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const later = deps(prep, scripted(says("the retry's")).provider, streams().router);
    const { provider, chatStream } = scripted(says("late"));
    const s = streams();
    vi.mocked(s.router.prepareIteration).mockImplementation(async () => {
      expectOk(await run(later, turnId, 1, 12));
      return ok({ push: s.push, seal: s.seal });
    });

    expect(expectOk(await run(deps(prep, provider, s.router), turnId, 1, 11))).toEqual({
      kind: "final",
    });
    expect(chatStream).not.toHaveBeenCalled();
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "completed", lease: 12 });
  });

  it("sends no replay once another attempt stores the outcome after the stream broke", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const later = deps(prep, scripted(says("the retry's")).provider, streams().router);
    const { chatStream } = scripted(async function* () {
      yield { type: "text_delta", text: "partial" };
      expectOk(await run(later, turnId, 1, 12));
      throw new ProviderProtocolError("tool args failed to parse", new SyntaxError("x"));
    });
    const chat = vi.fn();
    const provider = mockProvider({ chatStream, chat });

    expect(expectOk(await run(deps(prep, provider, streams().router), turnId, 1, 11))).toEqual({
      kind: "final",
    });
    expect(chat).not.toHaveBeenCalled();
  });

  it("returns stale once the stream key is closing, sending nothing", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const { provider, chatStream } = scripted(says("hi"));
    const s = streams();
    vi.mocked(s.router.prepareIteration).mockResolvedValue(err({ kind: "stream_closed" }));

    expect((await run(deps(prep, provider, s.router), turnId, 1, 11))._unsafeUnwrapErr()).toEqual({
      kind: "stale",
    });
    expect(chatStream).not.toHaveBeenCalled();
  });

  it("throws what a push threw, classifying it as no provider failure", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const s = streams();
    const broke = new Error("push broke");
    s.push.mockRejectedValue(broke);

    await expect(
      run(deps(prep, scripted(says("hi")).provider, s.router), turnId, 1, 11),
    ).rejects.toBe(broke);
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "open" });
  });

  it("plans each call with its tool's retry class, a table frozen without one as once", async () => {
    const tools = new ToolRegistry();
    for (const [name, retry] of [
      ["tool_a", "safe"],
      ["tool_b", "once"],
      ["memory_retain", "in_settle"],
    ] as const) {
      tools.register({
        retry,
        requires: "any_turn",
        name,
        description: "A test tool.",
        inputSchema: { type: "object", properties: {} },
        handler: async () => ok("ok"),
      });
    }
    const prep = await turnPreparation(tx, { tools });
    await offerEveryTool(db, prep);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const calls3 = calls("tool_a", "tool_b", "memory_retain");
    const planned = [
      { position: 0, parallelSafe: false, retry: "safe" },
      { position: 1, parallelSafe: false, retry: "once" },
      { position: 2, parallelSafe: false, retry: "in_settle" },
    ];

    expect(
      expectOk(await run(deps(prep, scripted(calls3).provider, streams().router), turnId, 1, 11)),
    ).toEqual({ kind: "tools", calls: planned });
    expect(
      expectOk(await run(deps(prep, scripted().provider, streams().router), turnId, 1, 12)),
    ).toEqual({ kind: "tools", calls: planned });

    await db.execute(
      sql`UPDATE turn_inputs SET inputs = jsonb_set(inputs, '{toolTable}', to_jsonb(regexp_replace(inputs->>'toolTable', ',"retry":"[a-z_]+"', '', 'g'))) WHERE turn_id = ${turnId}`,
    );
    expect(
      expectOk(await run(deps(prep, scripted().provider, streams().router), turnId, 1, 13)),
    ).toEqual({
      kind: "tools",
      calls: planned.map((call) => ({ ...call, retry: "once" })),
    });
  });

  it("returns continue, not the calls, for an iteration whose tool round closed", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    expectOk(
      await run(deps(prep, scripted(calls("tool_a")).provider, streams().router), turnId, 1, 11),
    );
    await closeToolRound(turnId, 1, 1, "ok");
    const again = scripted();

    expect(
      expectOk(await run(deps(prep, again.provider, streams().router), turnId, 1, 12)),
    ).toEqual({
      kind: "continue",
    });
    expect(again.chatStream).not.toHaveBeenCalled();
  });

  it.each([
    { status: 401, kind: "auth" },
    { status: 402, kind: "billing" },
    { status: 400, kind: "bad_request" },
    { status: 503, kind: "provider_unavailable" },
  ])("returns a provider's HTTP $status as $kind, the row left open", async ({ status, kind }) => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const error = Object.assign(new Error("the provider said something private"), { status });

    const result = await run(
      deps(prep, scripted({ error }).provider, streams().router),
      turnId,
      1,
      11,
    );

    expect(result._unsafeUnwrapErr()).toEqual({ kind });
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "open" });
  });

  it.each([400, 413])(
    "marks the turn's attachments rejected when its first iteration is refused with %i",
    async (status) => {
      const prep = await turnPreparation(tx);
      const photo = "inbound/photo.jpg";
      const { turnId } = await preparedTurn(db, tx, prep, [
        { type: "image", path: photo, mediaType: "image/jpeg" },
      ]);
      const error = Object.assign(new Error("the provider said something private"), { status });

      const result = await run(
        deps(prep, scripted({ error }).provider, streams().router),
        turnId,
        1,
        11,
      );

      expect(result._unsafeUnwrapErr()).toEqual({ kind: "bad_request" });
      await expect(
        tx((trx) => transportStore.listRejectedAttachmentOriginals(trx, [photo])),
      ).resolves.toEqual([photo]);
    },
  );

  it("marks nothing rejected once cancelled after the refusal", async () => {
    const prep = await turnPreparation(tx);
    const photo = "inbound/photo.jpg";
    const { turnId } = await preparedTurn(db, tx, prep, [
      { type: "image", path: photo, mediaType: "image/jpeg" },
    ]);
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const gate = { armed: false };
    // biome-ignore lint/correctness/useYield: a stream that fails before its first frame
    const { provider } = scripted(async function* () {
      gate.armed = true;
      throw Object.assign(new Error("the provider said something private"), { status: 400 });
    });
    const d: LlmIterationDeps = {
      ...deps(prep, provider, streams().router),
      runInTx: async (cb) => {
        if (gate.armed) controller.abort(reason);
        return tx(cb);
      },
    };

    await expect(cancellable(d, turnId, controller)).rejects.toBe(reason);
    await expect(
      tx((trx) => transportStore.listRejectedAttachmentOriginals(trx, [photo])),
    ).resolves.toEqual([]);
  });

  it("marks nothing rejected once a larger lease holds the iteration", async () => {
    const prep = await turnPreparation(tx);
    const photo = "inbound/photo.jpg";
    const { turnId } = await preparedTurn(db, tx, prep, [
      { type: "image", path: photo, mediaType: "image/jpeg" },
    ]);
    const { provider } = scripted(async function* () {
      await tx((trx) => store.claimIteration(trx, { turnId, iteration: 1, lease: 12 }));
      throw Object.assign(new Error("the provider said something private"), { status: 400 });
    });

    const result = await run(deps(prep, provider, streams().router), turnId, 1, 11);

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "stale" });
    await expect(
      tx((trx) => transportStore.listRejectedAttachmentOriginals(trx, [photo])),
    ).resolves.toEqual([]);
  });

  it("marks nothing rejected for a refusal after the first iteration", async () => {
    const prep = await turnPreparation(tx);
    const photo = "inbound/photo.jpg";
    const { turnId } = await preparedTurn(db, tx, prep, [
      { type: "image", path: photo, mediaType: "image/jpeg" },
    ]);
    expectOk(
      await run(deps(prep, scripted(calls("tool_a")).provider, streams().router), turnId, 1, 11),
    );
    await closeToolRound(turnId, 1, 1, "ok");
    const error = Object.assign(new Error("the provider said something private"), { status: 400 });

    const result = await run(
      deps(prep, scripted({ error }).provider, streams().router),
      turnId,
      2,
      11,
    );

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "bad_request" });
    await expect(
      tx((trx) => transportStore.listRejectedAttachmentOriginals(trx, [photo])),
    ).resolves.toEqual([]);
  });

  it("returns a provider's synchronous throw on opening its stream as its failure kind", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const refused = Object.assign(new Error("the provider said something private"), {
      status: 401,
    });
    const provider = mockProvider({
      chatStream: vi.fn(() => {
        throw refused;
      }),
    });

    const result = await run(deps(prep, provider, streams().router), turnId, 1, 11);

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "auth" });
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "open" });
  });

  it("returns a route refused for its configuration as auth", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const d: LlmIterationDeps = {
      ...deps(prep, scripted().provider, streams().router),
      resolveProvider: async () => {
        throw new ProviderConfigError("no route");
      },
    };

    expect((await run(d, turnId, 1, 11))._unsafeUnwrapErr()).toEqual({ kind: "auth" });
  });

  it("returns a failure as the rows hold it once a larger lease stored the outcome", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const later = deps(prep, scripted(says("the retry's")).provider, streams().router);
    // biome-ignore lint/correctness/useYield: a stream that fails before its first frame
    const { provider } = scripted(async function* () {
      expectOk(await run(later, turnId, 1, 12));
      throw Object.assign(new Error("overloaded"), { status: 529 });
    });

    expect(expectOk(await run(deps(prep, provider, streams().router), turnId, 1, 11))).toEqual({
      kind: "final",
    });
  });

  it("answers the calls past the cap without running them", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const names = Array.from({ length: 66 }, () => "tool_a");

    const result = expectOk(
      await run(deps(prep, scripted(calls(...names)).provider, streams().router), turnId, 1, 11),
    );

    assertKind(result, "tools");
    expect(result.calls.map((c) => c.position)).toEqual(Array.from({ length: 64 }, (_, i) => i));
    const [stored] = await tx((trx) => store.listTurnIterations(trx, turnId));
    expect(stored?.toolResults.map((r) => [r.position, r.status])).toEqual([
      [64, "synthetic"],
      [65, "synthetic"],
    ]);
  });

  it("appends the truncation notice before the seal", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const s = streams();
    const script: Turn = {
      frames: [{ type: "text_delta", text: "cut off" }],
      stopReason: "max_tokens",
    };

    expect(
      expectOk(await run(deps(prep, scripted(script).provider, s.router), turnId, 1, 11)),
    ).toEqual({
      kind: "truncated",
    });
    const [notice] = expectDefined(s.append.mock.calls[0], "notice");
    expect(notice).toMatchObject({ type: "text_delta" });
    expect(expectDefined(s.append.mock.invocationCallOrder[0], "append")).toBeLessThan(
      expectDefined(s.seal.mock.invocationCallOrder[0], "seal"),
    );
  });

  it.each<{ name: string; turn: Turn; line: Record<string, unknown> }>([
    {
      name: "the repair of an empty reply",
      turn: { frames: [], stopReason: "end_turn" },
      line: {
        event: "agent.repair",
        subtype: "empty_end_turn",
        instructions: { kind: "continuation_prompt" },
      },
    },
    {
      name: "the degrade of a refusal",
      turn: { frames: [], stopReason: "refusal" },
      line: {
        event: "agent.degrade",
        subtype: "refusal",
        reason: "model returned a policy refusal",
      },
    },
    {
      name: "a reply cut off at the output cap",
      turn: { frames: [{ type: "text_delta", text: "cut off" }], stopReason: "max_tokens" },
      line: { event: "agent.truncated", maxTokens: expect.any(Number) },
    },
  ])("logs $name", async ({ turn, line }) => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const warned = captureLogLines("warn");

    expectOk(await run(deps(prep, scripted(turn).provider, streams().router), turnId, 1, 11));

    expect(warned()).toEqual([expect.objectContaining(line)]);
  });

  it("logs one line for a batch past its tool's budget of iterations", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const rounds = Array.from({ length: DEFAULT_INVOCATION_BUDGET }, (_, i) => i + 1);
    const { provider } = scripted(...rounds.map(() => calls("tool_a")), calls("tool_a", "tool_a"));
    const d = deps(prep, provider, streams().router);
    for (const iteration of rounds) {
      expectOk(await run(d, turnId, iteration, 11));
      await closeToolRound(turnId, iteration, 1, `round ${iteration}`);
    }
    const warned = captureLogLines("warn");

    expectOk(await run(d, turnId, rounds.length + 1, 11));

    expect(warned()).toEqual([
      expect.objectContaining({
        event: "agent.repair",
        subtype: "volume_cluster",
        batchCount: rounds.length + 1,
        callCount: rounds.length + 2,
        blocksInBatch: 2,
        budget: DEFAULT_INVOCATION_BUDGET,
      }),
    ]);
  });

  it("stores a stream that failed into a degrade as a partial outcome", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const { provider } = scripted(async function* () {
      yield { type: "text_delta", text: "so far" };
      throw new RefusalError("refused");
    });

    expect(expectOk(await run(deps(prep, provider, streams().router), turnId, 1, 11))).toEqual({
      kind: "degrade",
      reason: "refusal",
    });
    expect(await iterationRow(turnId, 1)).toMatchObject({
      status: "degraded",
      degradeReason: "refusal",
      outcome: { kind: "partial", emitted: { text: "so far", toolUseIds: [] } },
    });
  });

  it("throws under the throw policy when the rows no longer hold a stored head", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const d = deps(prep, scripted(calls("tool_a"), says("done")).provider, streams().router);
    expectOk(await run(d, turnId, 1, 11));
    await closeToolRound(turnId, 1, 1, "ok");
    await db.execute(
      sql`UPDATE turn_iterations SET outcome = jsonb_set(outcome, '{head,digest}', to_jsonb(repeat('0', 64))) WHERE turn_id = ${turnId}`,
    );

    await expect(run(d, turnId, 2, 11)).rejects.toBeInstanceOf(PrefixViolationError);
    expect(await iterationRow(turnId, 2)).toMatchObject({ status: "open" });
  });

  it.each([
    { source: "scheduled", site: "iteration" },
    { source: "pipeline", site: "stage" },
  ])(
    "logs a $source turn's missing stored head under site $site and the reopen policy",
    async ({ source, site }) => {
      const prep = await turnPreparation(tx);
      const { turnId } = await preparedTurn(db, tx, prep, "question");
      if (source === "pipeline") await makePipelineTurn(db, turnId);
      const { provider } = scripted(calls("tool_a"), says("done"));
      const d: LlmIterationDeps = {
        ...deps(prep, provider, streams().router),
        prefixViolation: "reopen",
      };
      expectOk(await run(d, turnId, 1, 11));
      await closeToolRound(turnId, 1, 1, "ok");
      await db.execute(
        sql`UPDATE turn_iterations SET outcome = jsonb_set(outcome, '{head,digest}', to_jsonb(repeat('0', 64))) WHERE turn_id = ${turnId}`,
      );
      const child = logger.child<string>({});
      const warn = vi.spyOn(child, "warn");
      vi.spyOn(logger, "child").mockReturnValue(child);

      expectOk(await run(d, turnId, 2, 11));

      expect(warn).toHaveBeenCalledWith({ site, diverged: 1 }, expect.any(String));
    },
  );

  it("stores, under the reopen policy, a head that does not extend the one before it once the history changes between iterations", async () => {
    const prep = await turnPreparation(tx);
    const [historyId] = await seedRows(tx, prep, [
      { role: "user", content: "earlier" },
      { role: "assistant", content: [{ type: "text", text: "answer" }] },
    ]);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const { provider, chatStream } = scripted(calls("tool_a"), calls("tool_a"), says("done"));
    const d: LlmIterationDeps = {
      ...deps(prep, provider, streams().router),
      prefixViolation: "reopen",
    };
    expectOk(await run(d, turnId, 1, 11));
    await closeToolRound(turnId, 1, 1, "ok");
    await db
      .update(messages)
      .set({ content: "edited" })
      .where(eq(messages.id, expectDefined(historyId, "history row")));
    expectOk(await run(d, turnId, 2, 11));
    await closeToolRound(turnId, 2, 1, "ok");
    expectOk(await run(d, turnId, 3, 11));

    const rows = await tx((trx) => store.listTurnIterations(trx, turnId));
    const replay = replayLoopControl(rows, new ToolRegistry());
    expect(chatStream).toHaveBeenCalledTimes(3);
    expect(firstDivergingRequest(replay.control.sent, replay.messages)).toBe(2);
  });

  it("sends no second fallback candidate once another attempt stores the outcome", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const later = deps(prep, scripted(says("the retry's")).provider, streams().router);
    // biome-ignore lint/correctness/useYield: a candidate that fails before its first frame
    const primaryStream = vi.fn(async function* (): AsyncGenerator<ChatStreamFrame> {
      expectOk(await run(later, turnId, 1, 12));
      throw Object.assign(new Error("overloaded"), { status: 503 });
    });
    const secondaryStream = vi.fn(() => scriptedStream([], doneFrame("end_turn", USAGE)));
    const provider = new FallbackLlmProvider([
      mockProvider({ name: "primary", chatStream: primaryStream }),
      mockProvider({ name: "secondary", chatStream: secondaryStream }),
    ]);

    expect(expectOk(await run(deps(prep, provider, streams().router), turnId, 1, 11))).toEqual({
      kind: "final",
    });
    expect(primaryStream).toHaveBeenCalledOnce();
    expect(secondaryStream).not.toHaveBeenCalled();
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "completed", lease: 12 });
  });

  it("classifies a candidate's own failure through the fallback provider", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const refused = Object.assign(new Error("the provider said something private"), {
      status: 401,
    });
    const provider = new FallbackLlmProvider([
      mockProvider({ name: "primary", chatStream: scripted({ error: refused }).chatStream }),
      mockProvider({ name: "secondary" }),
    ]);

    const result = await run(deps(prep, provider, streams().router), turnId, 1, 11);

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "auth" });
  });

  it("throws the cancellation, not what a dependency threw after it", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const s = streams();
    vi.mocked(s.router.prepareIteration).mockImplementation(async () => {
      controller.abort(reason);
      throw new Error("SENTINEL private text");
    });

    await expect(
      cancellable(deps(prep, scripted(says("hi")).provider, s.router), turnId, controller),
    ).rejects.toBe(reason);
  });

  it("writes nothing once cancelled while its write's callback awaits the store", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const record = store.recordIterationOutcome.bind(store);
    vi.spyOn(store, "recordIterationOutcome").mockImplementationOnce(async (...call) => {
      controller.abort(reason);
      return record(...call);
    });
    const d = {
      ...deps(prep, scripted(says("done")).provider, streams().router),
      agentStore: store,
    };

    await expect(cancellable(d, turnId, controller)).rejects.toBe(reason);
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "open", lease: 11 });
  });

  it.each([
    { at: "the outcome's commit", notice: false },
    { at: "the notice's handle", notice: false },
    { at: "the notice's push", notice: true },
  ])("seals nothing once cancelled at $at, the outcome stored", async ({ at, notice }) => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const s = streams();
    const cancel = async () => {
      controller.abort(reason);
      return ok(undefined);
    };
    if (at === "the notice's push") s.append.mockImplementation(cancel);
    if (at === "the notice's handle")
      vi.mocked(s.router.prepareAppend).mockImplementation(async () => {
        await cancel();
        return ok({ push: s.append, takeBack: vi.fn() });
      });
    const streamed = { done: false };
    const script: Turn = async function* () {
      yield* scriptedStream(
        [{ type: "text_delta", text: "cut off" }],
        doneFrame("max_tokens", USAGE),
      );
      streamed.done = true;
    };
    const d: LlmIterationDeps = {
      ...deps(prep, scripted(script).provider, s.router),
      runInTx: async (cb) => {
        const result = await tx(cb);
        if (at === "the outcome's commit" && streamed.done) await cancel();
        return result;
      },
    };

    await expect(cancellable(d, turnId, controller)).rejects.toBe(reason);
    // An append handle takes a slot of the stream's, so a cancelled attempt opens none.
    expect(s.router.prepareAppend).toHaveBeenCalledTimes(at === "the outcome's commit" ? 0 : 1);
    expect(s.append.mock.calls.length > 0).toBe(notice);
    expect(s.seal).not.toHaveBeenCalled();
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "completed", lease: 11 });
  });

  it("seals once the notice is appended, a handle that failed to take it short of the append", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const turn = expectDefined(await tx((trx) => store.getTurn(trx, turnId)), "turn");
    // The reply's delta lands; the notice, the handle's second push, fails.
    const handle = mockStreamHandle({
      push: vi
        .fn()
        .mockResolvedValueOnce(ok(undefined))
        .mockResolvedValueOnce(err("chat not found")),
    });
    const router = createFencedStreams({
      adapters: new Map([
        [
          "ch-stream",
          { adapter: mockStreamingAdapter({ openStream: vi.fn().mockResolvedValue(handle) }) },
        ],
      ]),
      resolveSessions: vi.fn().mockResolvedValue([
        {
          id: "s1",
          channelId: "ch-stream",
          platformAddress: "addr-s1",
          conversationId: prep.conversationId,
          status: "active",
          receive: "routed",
        },
      ]),
      callDeadlineMs: 60_000,
    });
    const script: Turn = {
      frames: [{ type: "text_delta", text: "cut off" }],
      stopReason: "max_tokens",
    };
    const d: LlmIterationDeps = {
      ...deps(prep, scripted(script).provider, streams().router),
      deliveryRouter: router,
    };

    expect(expectOk(await run(d, turnId, 1, 11))).toEqual({ kind: "truncated" });

    const closed = await router.closeStream(turn.executionKey, { kind: "finish" });
    expect(closed.sealed).toEqual([{ iteration: 1, lease: 11 }]);
    expect(closed.appends).toBe(1);
    const [only] = closed.sessions;
    expect(only?.appendsTaken).toBe(0);
    expect(isStreamCovered(expectDefined(only, "session"), closed)).toBe(false);
  });

  it("sends no request once cancelled while the stream's preparation is in flight", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const s = streams();
    vi.mocked(s.router.prepareIteration).mockImplementation(async () => {
      controller.abort(reason);
      // The preparation finishes opening its handles after the cancellation.
      return ok({ push: s.push, seal: s.seal });
    });
    const { provider, chatStream } = scripted(says("hi"));

    await expect(cancellable(deps(prep, provider, s.router), turnId, controller)).rejects.toBe(
      reason,
    );
    expect(chatStream).not.toHaveBeenCalled();
    expect(s.seal).not.toHaveBeenCalled();
  });

  it("stores a NUL in text and a tool's input value as U+FFFD, the head after it matching", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const { provider, chatStream } = scripted(
      {
        frames: [
          { type: "text_delta", text: "a\u0000b" },
          { type: "tool_start", id: "toolu_0", name: "tool_a", input: { q: "x\u0000" } },
        ],
        stopReason: "tool_use",
      },
      calls("tool_a"),
      says("done"),
    );
    const s = streams();
    const d = deps(prep, provider, s.router);

    assertKind(expectOk(await run(d, turnId, 1, 11)), "tools");
    expect(s.push).toHaveBeenCalledWith({ type: "text_delta", text: "a\uFFFDb" });
    expect(await iterationRow(turnId, 1)).toMatchObject({
      outcome: {
        emitted: { text: "a\uFFFDb" },
        content: [
          { type: "text", text: "a\uFFFDb" },
          { type: "tool_use", input: { q: "x\uFFFD" } },
        ],
      },
    });
    await closeToolRound(turnId, 1, 1, "ok");
    assertKind(expectOk(await run(d, turnId, 2, 11)), "tools");
    await closeToolRound(turnId, 2, 1, "ok");

    // Iteration 2's stored head covers iteration 1's response; under `throw` a
    // rebuild that read other bytes would throw here.
    expect(expectOk(await run(d, turnId, 3, 11))).toEqual({ kind: "final" });
    expect(JSON.stringify(chatStream.mock.calls[2]?.[0].messages)).toContain("a\uFFFDb");
  });

  it("stores a NUL in a replayed response as U+FFFD", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    // biome-ignore lint/correctness/useYield: a stream that breaks before its first frame
    const { chatStream } = scripted(async function* (): AsyncGenerator<ChatStreamFrame> {
      throw new ProviderProtocolError("tool args failed to parse", new SyntaxError("x"));
    });
    const chat = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "a\u0000b" }],
      stopReason: "end_turn",
      model: "mock-model",
      usage: USAGE,
    });
    const provider = mockProvider({ chatStream, chat });

    expect(expectOk(await run(deps(prep, provider, streams().router), turnId, 1, 11))).toEqual({
      kind: "final",
    });
    expect(chat).toHaveBeenCalledOnce();
    expect(await iterationRow(turnId, 1)).toMatchObject({
      outcome: {
        content: [{ type: "text", text: "a\uFFFDb" }],
      },
    });
  });

  it.each([
    {
      where: "two tool ids that replacing would make one",
      frames: [
        { type: "tool_start", id: "x\uFFFD", name: "tool_a", input: { q: "1" } },
        { type: "tool_start", id: "x\u0000", name: "tool_a", input: { q: "2" } },
      ],
    },
    {
      where: "two input keys that replacing would make one",
      frames: [
        {
          type: "tool_start",
          id: "toolu_0",
          name: "tool_a",
          input: { "a\uFFFD": 1, "a\u0000": 2 },
        },
      ],
    },
    {
      where: "a tool name",
      frames: [{ type: "tool_start", id: "toolu_0", name: "tool\u0000a", input: {} }],
    },
    {
      where: "thinking text",
      frames: [{ type: "thinking_delta", thinking: "hm\u0000", signature: "sig" }],
    },
  ] satisfies { where: string; frames: ContentFrame[] }[])(
    "refuses a NUL in $where as a malformed stream, replayed by Class C repair",
    async ({ frames }) => {
      const prep = await turnPreparation(tx);
      const { turnId } = await preparedTurn(db, tx, prep, "question");
      const { chatStream } = scripted({ frames, stopReason: "tool_use" });
      const chat = vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "clean" }],
        stopReason: "end_turn",
        model: "mock-model",
        usage: USAGE,
      });
      const provider = mockProvider({ chatStream, chat });

      expect(expectOk(await run(deps(prep, provider, streams().router), turnId, 1, 11))).toEqual({
        kind: "final",
      });
      expect(chat).toHaveBeenCalledOnce();
      expect(await iterationRow(turnId, 1)).toMatchObject({
        status: "completed",
        outcome: { repaired: "stream_truncation", content: [{ type: "text", text: "clean" }] },
      });
    },
  );

  it("degrades a replayed response with a refused NUL as a stream truncation", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    // biome-ignore lint/correctness/useYield: a stream that breaks before its first frame
    const { chatStream } = scripted(async function* (): AsyncGenerator<ChatStreamFrame> {
      throw new ProviderProtocolError("tool args failed to parse", new SyntaxError("x"));
    });
    const chat = vi.fn().mockResolvedValue({
      content: [{ type: "tool_use", id: "toolu_\u00000", name: "tool_a", input: {} }],
      stopReason: "tool_use",
      model: "mock-model",
      usage: USAGE,
    });
    const provider = mockProvider({ chatStream, chat });

    expect(expectOk(await run(deps(prep, provider, streams().router), turnId, 1, 11))).toEqual({
      kind: "degrade",
      reason: "stream_truncation",
    });
    expect(await iterationRow(turnId, 1)).toMatchObject({
      status: "degraded",
      degradeReason: "stream_truncation",
    });
  });

  it("throws what the NUL rule threw, classifying it as no provider failure", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const broke = new Error("SENTINEL private text");
    const input = {
      get q(): string {
        throw broke;
      },
    };
    const { provider } = scripted(async function* (): AsyncGenerator<ChatStreamFrame> {
      yield { type: "tool_start", id: "toolu_0", name: "tool_a", input };
    });

    await expect(run(deps(prep, provider, streams().router), turnId, 1, 11)).rejects.toBe(broke);
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "open" });
  });
});

/** Record an interrupt request on the prepared turn as routing does, the turn made a user turn first. */
async function requestInterrupt(conversationId: string, turnId: string) {
  await db.execute(sql`UPDATE turns SET batch_source = 'user' WHERE id = ${turnId}`);
  await tx(async (trx) => {
    const locked = expectDefined(await store.lockConversationForTurn(trx, conversationId), "lock");
    assertKind(
      await store.requestInterrupt(trx, locked, turnId, `inbound-ready-${turnId}`),
      "transitioned",
    );
  });
}

/** `interruptTurn`'s writes on a requested turn: its rows closed, then the turn `interrupted`. */
async function interruptCommitted(conversationId: string, turnId: string) {
  await tx(async (trx) => {
    const locked = expectDefined(await store.lockConversationForTurn(trx, conversationId), "lock");
    const turn = expectDefined(await store.lockTurnForExit(trx, locked, turnId), "turn");
    const reply = expectDefined(turn.userMessageId, "user row");
    assertKind(
      await store.closeInterruptedTurnRows(trx, { turnId, lease: 9, notStartedContent: "no" }),
      "closed",
    );
    assertKind(await store.interruptTurn(trx, locked, turnId, reply), "transitioned");
  });
}

const HEAD = { length: expect.any(Number), digest: expect.stringMatching(/^[0-9a-f]{64}$/) };

describe("llmIteration under an interrupt", () => {
  it("stores what it streamed and the head as the fragment when cancelled under a request, then throws the cancellation", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const { provider } = scripted(async function* (_params, options) {
      yield { type: "text_delta", text: "partial" };
      yield { type: "tool_start", id: "toolu_0", name: "tool_a", input: { q: "0" } };
      await requestInterrupt(prep.conversationId, turnId);
      controller.abort(reason);
      throw expectDefined(options?.signal, "signal").reason;
    });

    await expect(
      cancellable(deps(prep, provider, streams().router), turnId, controller),
    ).rejects.toBe(reason);
    expect(await iterationRow(turnId, 1)).toMatchObject({
      status: "interrupted",
      lease: 11,
      outcome: {
        kind: "partial",
        emitted: { text: "partial", toolUseIds: ["toolu_0"] },
        head: HEAD,
      },
    });
  });

  it("throws the cancellation when the fragment write fails, logging only the error's name", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const controller = new AbortController();
    const reason = new Error("cancelled");
    vi.spyOn(store, "recordInterruptedFragment").mockRejectedValue(
      new Error("SENTINEL private text"),
    );
    const child = logger.child<string>({});
    const warn = vi.spyOn(child, "warn").mockImplementation(() => undefined);
    vi.spyOn(logger, "child").mockReturnValue(child);
    const { provider } = scripted(async function* (_params, options) {
      yield { type: "text_delta", text: "partial" };
      await requestInterrupt(prep.conversationId, turnId);
      controller.abort(reason);
      throw expectDefined(options?.signal, "signal").reason;
    });

    await expect(
      cancellable(
        { ...deps(prep, provider, streams().router), agentStore: store },
        turnId,
        controller,
      ),
    ).rejects.toBe(reason);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ errorName: "Error" }),
      "the cancelled attempt's fragment write failed",
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain("SENTINEL");
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "open", lease: 11 });
  });

  it("stores nothing when cancelled with no request recorded", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const { provider } = scripted(async function* (_params, options) {
      yield { type: "text_delta", text: "partial" };
      controller.abort(reason);
      throw expectDefined(options?.signal, "signal").reason;
    });

    await expect(
      cancellable(deps(prep, provider, streams().router), turnId, controller),
    ).rejects.toBe(reason);
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "open", lease: 11 });
  });

  it("stores no head when cancelled under a request before any fence passed", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const s = streams();
    vi.mocked(s.router.prepareIteration).mockImplementation(async () => {
      await requestInterrupt(prep.conversationId, turnId);
      controller.abort(reason);
      return ok({ push: s.push, seal: s.seal });
    });
    const { provider, chatStream } = scripted(says("hi"));

    await expect(cancellable(deps(prep, provider, s.router), turnId, controller)).rejects.toBe(
      reason,
    );
    expect(chatStream).not.toHaveBeenCalled();
    const row = await iterationRow(turnId, 1);
    assertStatus(row, "interrupted");
    expect(row.outcome).toStrictEqual({ kind: "partial", emitted: { text: "", toolUseIds: [] } });
  });

  it("stores nothing when cancelled under a request once a larger lease holds the row", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const { provider } = scripted(async function* (_params, options) {
      yield { type: "text_delta", text: "partial" };
      await tx((trx) => store.claimIteration(trx, { turnId, iteration: 1, lease: 12 }));
      await requestInterrupt(prep.conversationId, turnId);
      controller.abort(reason);
      throw expectDefined(options?.signal, "signal").reason;
    });

    await expect(
      cancellable(deps(prep, provider, streams().router), turnId, controller),
    ).rejects.toBe(reason);
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "open", lease: 12 });
  });

  it("stores nothing when cancelled under a request once the turn resumed at a later generation", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const { provider } = scripted(async function* (_params, options) {
      yield { type: "text_delta", text: "partial" };
      await tx(async (trx) => {
        const locked = expectDefined(
          await store.lockConversationForTurn(trx, prep.conversationId),
          "lock",
        );
        await store.pauseTurn(trx, locked, turnId, { reason: "timed_out", generation: 1 });
        await store.resumeTurn(trx, locked, turnId, 1);
      });
      await requestInterrupt(prep.conversationId, turnId);
      controller.abort(reason);
      throw expectDefined(options?.signal, "signal").reason;
    });

    await expect(
      llmIteration(deps(prep, provider, streams().router), {
        turnId,
        iteration: 1,
        lease: 1,
        signal: controller.signal,
      }),
    ).rejects.toBe(reason);
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "open", lease: 1 });
  });

  it("returns turn_failed for a turn already interrupted, with no claim or provider call", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    await requestInterrupt(prep.conversationId, turnId);
    await interruptCommitted(prep.conversationId, turnId);
    const { provider, chatStream } = scripted(says("hi"));

    expect(expectOk(await run(deps(prep, provider, streams().router), turnId, 1, 11))).toEqual({
      kind: "turn_failed",
    });
    expect(chatStream).not.toHaveBeenCalled();
    expect(await tx((trx) => store.getTurnIteration(trx, turnId, 1))).toBeUndefined();
  });

  it("returns interrupted for a request its read missed and its claim finds, with no row and no provider call", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const claim = store.claimIteration.bind(store);
    vi.spyOn(store, "claimIteration").mockImplementationOnce(async (trx, args) => {
      await trx.execute(
        sql`UPDATE turns SET batch_source = 'user', interrupt_wake_id = ${`inbound-ready-${turnId}`} WHERE id = ${turnId}`,
      );
      return claim(trx, args);
    });
    const { provider, chatStream } = scripted(says("hi"));

    const result = await run(
      { ...deps(prep, provider, streams().router), agentStore: store },
      turnId,
      1,
      11,
    );

    expect(expectOk(result)).toEqual({ kind: "interrupted" });
    expect(chatStream).not.toHaveBeenCalled();
    expect(await tx((trx) => store.getTurnIteration(trx, turnId, 1))).toBeUndefined();
  });

  it("returns the verdict an earlier attempt stored before the request its claim finds, with no provider call", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const reply: Extract<TurnIterationOutcomeValue, { kind: "drained" }> = {
      kind: "drained",
      content: [{ type: "text", text: "the whole answer" }],
      stopReason: "end_turn",
      model: "model-1",
      usage: USAGE,
      repaired: null,
      emitted: { text: "the whole answer", toolUseIds: [] },
      head: { length: 2, digest: "a".repeat(64) },
      verdict: { kind: "ok" },
      syntheticMessages: [],
    };
    const claim = store.claimIteration.bind(store);
    vi.spyOn(store, "claimIteration").mockImplementationOnce(async (trx, args) => {
      // After this attempt's first read: the earlier attempt's outcome commits, then the request.
      assertKind(await claim(trx, { ...args, lease: 1 }), "claimed");
      assertKind(
        await store.recordIterationOutcome(trx, {
          ...args,
          lease: 1,
          verdict: { status: "completed", outcome: reply },
        }),
        "transitioned",
      );
      await trx.execute(
        sql`UPDATE turns SET batch_source = 'user', interrupt_wake_id = ${`inbound-ready-${turnId}`} WHERE id = ${turnId}`,
      );
      return claim(trx, args);
    });
    const { provider, chatStream } = scripted(says("hi"));

    const result = await run(
      { ...deps(prep, provider, streams().router), agentStore: store },
      turnId,
      1,
      11,
    );

    expect(expectOk(result)).toEqual({ kind: "final" });
    expect(chatStream).not.toHaveBeenCalled();
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "completed", lease: 1 });
  });

  it("keeps a drained response's text as the fragment and returns interrupted when the request commits before its outcome", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const record = store.recordIterationOutcome.bind(store);
    vi.spyOn(store, "recordIterationOutcome").mockImplementationOnce(async (trx, args) => {
      await trx.execute(
        sql`UPDATE turns SET batch_source = 'user', interrupt_wake_id = ${`inbound-ready-${turnId}`} WHERE id = ${turnId}`,
      );
      return record(trx, args);
    });
    const s = streams();

    const result = await run(
      { ...deps(prep, scripted(says("hi")).provider, s.router), agentStore: store },
      turnId,
      1,
      11,
    );

    expect(expectOk(result)).toEqual({ kind: "interrupted" });
    expect(await iterationRow(turnId, 1)).toMatchObject({
      status: "interrupted",
      lease: 11,
      outcome: { kind: "partial", emitted: { text: "hi", toolUseIds: [] } },
    });
  });

  it("keeps interruptTurn's empty fragment when cancelled after the turn was interrupted", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const { provider } = scripted(async function* (_params, options) {
      yield { type: "text_delta", text: "partial" };
      await requestInterrupt(prep.conversationId, turnId);
      await interruptCommitted(prep.conversationId, turnId);
      controller.abort(reason);
      throw expectDefined(options?.signal, "signal").reason;
    });

    await expect(
      cancellable(deps(prep, provider, streams().router), turnId, controller),
    ).rejects.toBe(reason);
    const row = await iterationRow(turnId, 1);
    assertStatus(row, "interrupted");
    expect(row.outcome).toStrictEqual({ kind: "partial", emitted: { text: "", toolUseIds: [] } });
  });

  it("sends no stream replay once a fence meets the request, storing what it streamed", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const { chatStream } = scripted(async function* () {
      yield { type: "text_delta", text: "partial" };
      await requestInterrupt(prep.conversationId, turnId);
      throw new ProviderProtocolError("tool args failed to parse", new SyntaxError("x"));
    });
    const chat = vi.fn();
    const provider = mockProvider({ chatStream, chat });

    expect(expectOk(await run(deps(prep, provider, streams().router), turnId, 1, 11))).toEqual({
      kind: "interrupted",
    });
    expect(chat).not.toHaveBeenCalled();
    expect(await iterationRow(turnId, 1)).toMatchObject({
      status: "interrupted",
      lease: 11,
      outcome: { kind: "partial", emitted: { text: "partial", toolUseIds: [] }, head: HEAD },
    });
  });

  it("sends no further fallback candidate once a fence meets the request", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    // biome-ignore lint/correctness/useYield: a candidate that fails before its first frame
    const primaryStream = vi.fn(async function* (): AsyncGenerator<ChatStreamFrame> {
      await requestInterrupt(prep.conversationId, turnId);
      throw Object.assign(new Error("overloaded"), { status: 503 });
    });
    const secondaryStream = vi.fn(() => scriptedStream([], doneFrame("end_turn", USAGE)));
    const provider = new FallbackLlmProvider([
      mockProvider({ name: "primary", chatStream: primaryStream }),
      mockProvider({ name: "secondary", chatStream: secondaryStream }),
    ]);

    expect(expectOk(await run(deps(prep, provider, streams().router), turnId, 1, 11))).toEqual({
      kind: "interrupted",
    });
    expect(primaryStream).toHaveBeenCalledOnce();
    expect(secondaryStream).not.toHaveBeenCalled();
    expect(await iterationRow(turnId, 1)).toMatchObject({
      status: "interrupted",
      outcome: { kind: "partial", emitted: { text: "", toolUseIds: [] }, head: HEAD },
    });
  });

  it("returns interrupted for a request found at its first read, with no claim or provider call", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    await requestInterrupt(prep.conversationId, turnId);
    const { provider, chatStream } = scripted(says("hi"));
    const s = streams();

    expect(expectOk(await run(deps(prep, provider, s.router), turnId, 1, 11))).toEqual({
      kind: "interrupted",
    });
    expect(chatStream).not.toHaveBeenCalled();
    expect(s.router.prepareIteration).not.toHaveBeenCalled();
    expect(await tx((trx) => store.getTurnIteration(trx, turnId, 1))).toBeUndefined();
  });

  it("returns interrupted for a request found between its claim and its request, sending nothing", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const { provider, chatStream } = scripted(says("late"));
    const s = streams();
    const d: LlmIterationDeps = {
      ...deps(prep, provider, s.router),
      resolveProvider: async () => {
        await requestInterrupt(prep.conversationId, turnId);
        return { provider, limits: { contextWindow: null, maxOutputTokens: null } };
      },
    };

    expect(expectOk(await run(d, turnId, 1, 11))).toEqual({ kind: "interrupted" });
    expect(chatStream).not.toHaveBeenCalled();
    expect(s.router.prepareIteration).not.toHaveBeenCalled();
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "open", lease: 11 });
  });

  it("returns interrupted for an iteration stored interrupted, with no claim or provider call", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    await tx((trx) => store.claimIteration(trx, { turnId, iteration: 1, lease: 11 }));
    await requestInterrupt(prep.conversationId, turnId);
    await tx((trx) =>
      store.recordInterruptedFragment(trx, {
        turnId,
        iteration: 1,
        lease: 11,
        fragment: { kind: "partial", emitted: { text: "so far", toolUseIds: [] } },
      }),
    );
    const { provider, chatStream } = scripted(says("hi"));
    const claim = vi.spyOn(store, "claimIteration");

    const result = await run(
      { ...deps(prep, provider, streams().router), agentStore: store },
      turnId,
      1,
      12,
    );

    expect(expectOk(result)).toEqual({ kind: "interrupted" });
    expect(chatStream).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
  });
});

function assertStatusCompleted(
  row: Awaited<ReturnType<typeof iterationRow>>,
): asserts row is Extract<typeof row, { status: "awaiting_tools" | "completed" }> {
  if (row.status !== "completed") throw new Error(`iteration is ${row.status}`);
}
