import { sql } from "drizzle-orm";
import { ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import { RefusalError } from "../../llm/fallback.js";
import { ProviderConfigError } from "../../llm/resolver.js";
import type {
  ChatOptions,
  ChatParams,
  ChatStreamFrame,
  ContentFrame,
  StopReason,
} from "../../llm/types.js";
import { logger } from "../../logger.js";
import { assertKind, expectDefined, expectFinished, expectOk } from "../../test/assertions.js";
import {
  doneFrame,
  mockDeliveryRouter,
  mockProvider,
  scriptedStream,
} from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import {
  preparedTurn,
  type TurnPreparation,
  turnPreparation,
} from "../../test/turn-preparation.js";
import { runStreamingAgentLoop } from "../loop.js";
import type { Service } from "../service.js";
import { DrizzleAgentStore } from "../store/index.js";
import { PrefixViolationError } from "../transcript-head.js";
import { turnCacheIntent } from "../turn-cache-intent.js";
import { bindFrozenTools } from "../turn-tools.js";
import { type LlmIterationDeps, llmIteration } from "./llm-iteration.js";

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

function calls(...names: string[]): Turn {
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
  router = streams().router,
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
    expectFinished(
      await runStreamingAgentLoop({
        provider: live.provider,
        model: inputs.snapshot.model,
        transcript,
        tools: bindFrozenTools(inputs.toolTable, prep.deps.tools),
        service: mock<Service>(),
        maxTokens: inputs.limits.maxOutputTokens,
        onEvent: async () => undefined,
        cache: turnCacheIntent(prep.conversationId, "chat"),
        clearToolResults: inputs.limits.compaction.clearToolResults,
        turnId,
        site: "iteration",
        prefixViolation: "throw",
        turnLogger: logger,
      }),
    );
    const rows = scripted(calls("tool_a"), says("done"));
    const d = deps(prep, rows.provider);

    expect(expectOk(await run(d, turnId, 1, 11))).toEqual({
      kind: "tools",
      calls: [{ position: 0, parallelSafe: false }],
    });
    await closeToolRound(turnId, 1, 1, "ok");
    expect(expectOk(await run(d, turnId, 2, 11))).toEqual({ kind: "final" });

    const sent = (stream: typeof live.chatStream) =>
      stream.mock.calls.map(([params]) => JSON.stringify(params));
    expect(sent(rows.chatStream)).toEqual(sent(live.chatStream));
  });

  it.each([
    { name: "awaiting tools", script: calls("tool_a"), expected: { kind: "tools" } },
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
      expected: { kind: "degrade" },
    },
  ])(
    "returns $name stored by an earlier attempt, with no provider call and no write",
    async ({ script, expected }) => {
      const prep = await turnPreparation(tx);
      const { turnId } = await preparedTurn(db, tx, prep, "question");
      await run(deps(prep, scripted(script).provider), turnId, 1, 11);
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

      expect(expectOk(result)).toMatchObject(expected);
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

    expect(expectOk(await run(deps(prep, provider), turnId, 1, 11))).toEqual({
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

    const result = await run(deps(prep, provider), turnId, 1, 11);

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "stale" });
    expect(chatStream).not.toHaveBeenCalled();
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "open", lease: 12 });
  });

  it("takes an open row over from a smaller lease and stores its outcome", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    await tx((trx) => store.claimIteration(trx, { turnId, iteration: 1, lease: 11 }));

    const result = await run(deps(prep, scripted(says("hi")).provider), turnId, 1, 12);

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

    const result = await run(deps(prep, provider), turnId, 1, 11);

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

  it("sends nothing once the turn fails between its claim and its request", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const { provider, chatStream } = scripted(says("late"));
    const d: LlmIterationDeps = {
      ...deps(prep, provider),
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

  it("rethrows a cancellation mid-stream and writes no outcome", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const controller = new AbortController();
    const { provider, chatStream } = scripted(async function* (_params, options) {
      yield { type: "text_delta", text: "partial" };
      controller.abort(new Error("cancelled"));
      throw expectDefined(options?.signal, "signal").reason;
    });

    await expect(
      llmIteration(deps(prep, provider), {
        turnId,
        iteration: 1,
        lease: 11,
        signal: controller.signal,
      }),
    ).rejects.toThrow("cancelled");
    expect(chatStream.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "open", lease: 11 });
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

    const result = await run(deps(prep, scripted({ error }).provider), turnId, 1, 11);

    expect(result._unsafeUnwrapErr()).toEqual({ kind });
    expect(await iterationRow(turnId, 1)).toMatchObject({ status: "open" });
  });

  it("returns a route refused for its configuration as auth", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const d: LlmIterationDeps = {
      ...deps(prep, scripted().provider),
      resolveProvider: async () => {
        throw new ProviderConfigError("no route");
      },
    };

    expect((await run(d, turnId, 1, 11))._unsafeUnwrapErr()).toEqual({ kind: "auth" });
  });

  it("returns a failure as the rows hold it once a larger lease stored the outcome", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const later = deps(prep, scripted(says("the retry's")).provider);
    // biome-ignore lint/correctness/useYield: a stream that fails before its first frame
    const { provider } = scripted(async function* () {
      expectOk(await run(later, turnId, 1, 12));
      throw Object.assign(new Error("overloaded"), { status: 529 });
    });

    expect(expectOk(await run(deps(prep, provider), turnId, 1, 11))).toEqual({ kind: "final" });
  });

  it("answers the calls past the cap without running them", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const names = Array.from({ length: 66 }, () => "tool_a");

    const result = expectOk(
      await run(deps(prep, scripted(calls(...names)).provider), turnId, 1, 11),
    );

    assertKind(result, "tools");
    expect(result.calls.map((c) => c.position)).toEqual(Array.from({ length: 64 }, (_, i) => i));
    const [stored] = await tx((trx) => store.listTurnIterations(trx, turnId));
    expect(stored?.toolResults.map((r) => [r.position, r.status])).toEqual([
      [64, "synthetic"],
      [65, "synthetic"],
    ]);
  });

  it("appends the truncation notice after the seal", async () => {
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
    expect(expectDefined(s.append.mock.invocationCallOrder[0], "append")).toBeGreaterThan(
      expectDefined(s.seal.mock.invocationCallOrder[0], "seal"),
    );
  });

  it("stores a stream that failed into a degrade as a partial outcome", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const { provider } = scripted(async function* () {
      yield { type: "text_delta", text: "so far" };
      throw new RefusalError("refused");
    });

    expect(expectOk(await run(deps(prep, provider), turnId, 1, 11))).toEqual({ kind: "degrade" });
    expect(await iterationRow(turnId, 1)).toMatchObject({
      status: "degraded",
      degradeReason: "refusal",
      outcome: { kind: "partial", emitted: { text: "so far", toolUseIds: [] } },
    });
  });

  it("throws under the throw policy when the rows no longer hold a stored head", async () => {
    const prep = await turnPreparation(tx);
    const { turnId } = await preparedTurn(db, tx, prep, "question");
    const d = deps(prep, scripted(calls("tool_a"), says("done")).provider);
    expectOk(await run(d, turnId, 1, 11));
    await closeToolRound(turnId, 1, 1, "ok");
    await db.execute(
      sql`UPDATE turn_iterations SET outcome = jsonb_set(outcome, '{head,digest}', to_jsonb(repeat('0', 64))) WHERE turn_id = ${turnId}`,
    );

    await expect(run(d, turnId, 2, 11)).rejects.toBeInstanceOf(PrefixViolationError);
    expect(await iterationRow(turnId, 2)).toMatchObject({ status: "open" });
  });
});

function assertStatusCompleted(
  row: Awaited<ReturnType<typeof iterationRow>>,
): asserts row is Extract<typeof row, { status: "awaiting_tools" | "completed" }> {
  if (row.status !== "completed") throw new Error(`iteration is ${row.status}`);
}
