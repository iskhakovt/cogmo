import { eq } from "drizzle-orm";
import { ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { z } from "zod";
import type { Database, Transactor } from "../../db/index.js";
import type { ToolUseBlock } from "../../llm/types.js";
import { logger } from "../../logger.js";
import { expectDefined } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import {
  makePipelineTurn,
  moveToClass,
  offerEveryTool,
  preparedTurn,
  type TurnPreparation,
  turnPreparation,
} from "../../test/turn-preparation.js";
import { builtInTools } from "../built-ins.js";
import type { ToolProvider } from "../live-tool-catalog.js";
import { memoryRetain } from "../memory-tools.js";
import type { PipelineStore } from "../pipeline/store/index.js";
import { type TurnPipelinesDeps, turnPipelines } from "../pipeline/turn-pipelines.js";
import { scheduleTask } from "../scheduling/tools.js";
import { DrizzleAgentStore } from "../store/index.js";
import { profiles, scheduledTasks, turns } from "../store/schema.js";
import {
  defineTool,
  reject,
  type ToolCallContext,
  type ToolOutcome,
  ToolRegistry,
  type ToolRequires,
  type ToolSpec,
} from "../tools.js";
import type { TurnSource } from "../turn-authority.js";
import { type ToolCallDeps, toolCall } from "./tool-call.js";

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

type Handler = (input: { q: string }, ctx: ToolCallContext | undefined) => Promise<ToolOutcome>;

/** A turn whose iteration 1 awaits one call to `write`, which runs `handler`. */
async function awaitingCall(handler: Handler) {
  const run = vi.fn(handler);
  const write = defineTool({
    retry: "safe",
    requires: "any_turn",
    name: "write",
    description: "writes",
    schema: z.object({ q: z.string() }),
    handler: async (input, _service, ctx) => run(input, ctx),
  });
  return { ...(await awaitingCallTo(write, { q: "a" })), run };
}

/** A turn of `source` awaiting one call to `write`, which only a user turn may make. */
async function awaitingRestrictedCall(source: TurnSource) {
  const run = vi.fn(async () => ok("done"));
  const tool = defineTool({
    retry: "safe",
    requires: "user_turn",
    name: "write",
    description: "writes",
    schema: z.object({ q: z.string() }),
    handler: run,
  });
  const awaiting = await awaitingCallTo(tool, { q: "a" });
  const { turnId } = awaiting;
  await setSource(turnId, source);
  return { ...awaiting, tool, run };
}

async function setSource(turnId: string, source: TurnSource): Promise<void> {
  if (source === "pipeline") await makePipelineTurn(db, turnId);
  else await db.update(turns).set({ batchSource: source }).where(eq(turns.id, turnId));
}

/** `deps` whose live catalog offers exactly `tools`. */
function offering(deps: ToolCallDeps, ...tools: ToolSpec[]): ToolCallDeps {
  const registry = new ToolRegistry();
  for (const tool of tools) registry.register(tool);
  return { ...deps, toolProviders: [builtInTools(registry)] };
}

/**
 * A turn whose iteration 1 awaits one call to `tool` with `input`: an object,
 * or the JSON text a provider that double-encodes its arguments sends.
 */
async function awaitingCallTo(
  tool: ToolSpec,
  input: Record<string, unknown> | string,
  others: ReadonlyArray<ToolSpec> = [],
) {
  const registry = new ToolRegistry();
  for (const spec of [tool, ...others]) registry.register(spec);
  const prep = await turnPreparation(tx, { tools: registry });
  await offerEveryTool(db, prep);
  const { turnId } = await preparedTurn(db, tx, prep, "question");
  await awaitCalls(turnId, 1, [{ type: "tool_use", id: "toolu_1", name: tool.name, input }]);
  return { prep, turnId, deps: prep.deps satisfies ToolCallDeps };
}

/** `turnId`'s `iteration`, awaiting `calls`. */
async function awaitCalls(turnId: string, iteration: number, calls: ToolUseBlock[]) {
  await tx(async (trx) => {
    await store.claimIteration(trx, { turnId, iteration, lease: 11 });
    await store.recordIterationOutcome(trx, {
      turnId,
      iteration,
      lease: 11,
      verdict: {
        status: "awaiting_tools",
        intercepted: [],
        outcome: {
          kind: "drained",
          content: calls,
          stopReason: "tool_use",
          model: "mock-model",
          usage: { inputTokens: 10, outputTokens: 5 },
          repaired: null,
          emitted: { text: "", toolUseIds: calls.map(({ id }) => id) },
          head: { length: 1, digest: "0".repeat(64) },
          verdict: { kind: "ok" },
          syntheticMessages: [],
        },
      },
    });
  });
}

function call(deps: ToolCallDeps, turnId: string, lease: number) {
  return cancellable(deps, turnId, lease, new AbortController());
}

function cancellable(
  deps: ToolCallDeps,
  turnId: string,
  lease: number,
  controller: AbortController,
) {
  return toolCall(deps, { turnId, iteration: 1, position: 0, lease, signal: controller.signal });
}

async function row(turnId: string) {
  const [stored] = await tx((trx) => store.listTurnIterations(trx, turnId));
  return expectDefined(stored?.toolResults[0], "tool row");
}

/** `deps` with `between` run after the call's claim and before its fence, as the live catalog builds. */
function between(deps: ToolCallDeps, act: () => Promise<void>): ToolCallDeps {
  const acting: ToolProvider = {
    source: "mcp",
    resolveTools: async () => {
      await act();
      return [];
    },
  };
  return { ...deps, toolProviders: [...deps.toolProviders, acting] };
}

async function failTurn(prep: TurnPreparation, turnId: string) {
  await tx(async (trx) => {
    const turn = expectDefined(await store.getTurn(trx, turnId), "turn");
    const locked = expectDefined(
      await store.lockConversationForTurn(trx, prep.conversationId),
      "lock",
    );
    await store.failTurn(trx, locked, turn.executionKey, "internal");
    await store.closeFailedTurnRows(trx, turnId);
  });
}

/** `deps` with the pipelines feature giving its service. */
function withPipelines(
  deps: ToolCallDeps & Pick<TurnPipelinesDeps, "resolveProvider">,
): ToolCallDeps {
  const pipelineDeps = mock<TurnPipelinesDeps>({
    runInTx: deps.runInTx,
    resolveProvider: deps.resolveProvider,
    pipelineStore: mock<PipelineStore>(),
  });
  return {
    ...deps,
    featureServices: (turn) => {
      const pipelines = turnPipelines(pipelineDeps, turn);
      return pipelines === undefined ? {} : { pipelines };
    },
  };
}

/** A `write` tool recording whether its `Service` has a `pipelines` namespace. */
function pipelinesProbe() {
  const offered: boolean[] = [];
  const tool = defineTool({
    retry: "safe",
    requires: "any_turn",
    name: "write",
    description: "writes",
    schema: z.object({ q: z.string() }),
    handler: async (_input, service) => {
      offered.push(service.pipelines !== undefined);
      return ok("done");
    },
  });
  return { tool, offered };
}

describe("toolCall", () => {
  it.each([
    { source: "scheduled", offers: true },
    { source: "pipeline", offers: false },
  ])("gives a $source turn's tools a pipelines namespace: $offers", async ({ source, offers }) => {
    const { tool, offered } = pipelinesProbe();
    const { turnId, deps } = await awaitingCallTo(tool, { q: "a" });
    if (source === "pipeline") await makePipelineTurn(db, turnId);

    expect(await call(withPipelines(deps), turnId, 11)).toEqual({
      kind: "ok",
    });

    expect(offered).toEqual([offers]);
  });

  it("runs the handler with the call's key, signal, turn, conversation and attempt, and settles it under its lease", async () => {
    const { turnId, run, deps } = await awaitingCall(async () => ok("done"));
    const controller = new AbortController();

    expect(await cancellable(deps, turnId, 11, controller)).toEqual({ kind: "ok" });

    const turn = expectDefined(await tx((trx) => store.getTurn(trx, turnId)), "turn");
    const ctx = expectDefined(run.mock.calls[0]?.[1], "context");
    expect(ctx.idempotencyKey).toMatch(new RegExp(`^${turn.inboundIds[0]}:i1:p0:[0-9a-f]{16}$`));
    expect(ctx).toMatchObject({
      signal: controller.signal,
      turnId,
      conversationId: turn.conversationId,
      attempt: { iteration: 1, position: 0, lease: 11 },
    });
    expect(await row(turnId)).toMatchObject({
      status: "settled",
      lease: 11,
      outcome: { kind: "ok", content: "done" },
    });
  });

  it("keys identical calls by their iteration and position", async () => {
    const keys: Array<string | undefined> = [];
    const write = defineTool({
      retry: "safe",
      requires: "any_turn",
      name: "write",
      description: "writes",
      schema: z.object({ q: z.string() }),
      handler: async (_input, _service, ctx) => {
        keys.push(ctx?.idempotencyKey);
        return ok("done");
      },
    });
    const { turnId, deps } = await awaitingCallTo(write, { q: "first" });
    const same = (id: string): ToolUseBlock => ({
      type: "tool_use",
      id,
      name: "write",
      input: { q: "a" },
    });
    const runAt = (iteration: number, position: number) =>
      toolCall(deps, {
        turnId,
        iteration,
        position,
        lease: 11,
        signal: new AbortController().signal,
      });
    const complete = (iteration: number) =>
      tx((trx) =>
        store.completeIteration(trx, {
          turnId,
          iteration,
          lease: 11,
          close: { status: "completed" },
          notStartedContent: "not started",
        }),
      );
    await complete(1);
    await awaitCalls(turnId, 2, [same("toolu_2"), same("toolu_3")]);
    await runAt(2, 0);
    await runAt(2, 1);
    await complete(2);
    await awaitCalls(turnId, 3, [same("toolu_4")]);
    await runAt(3, 0);

    const slots = keys.map((key) => key?.split(":").slice(-3));
    const digest = slots[0]?.[2];
    expect(slots).toEqual([
      ["i2", "p0", digest],
      ["i2", "p1", digest],
      ["i3", "p0", digest],
    ]);
  });

  it("returns how a settled call settled on a retry, running nothing", async () => {
    const { turnId, run, deps } = await awaitingCall(async () => reject("not allowed"));
    expect(await call(deps, turnId, 11)).toEqual({ kind: "rejected" });

    expect(await call(deps, turnId, 12)).toEqual({ kind: "rejected" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(await row(turnId)).toMatchObject({ lease: 11, outcome: { message: "not allowed" } });
  });

  it.each([
    { source: "scheduled", where: "a scheduled turn" },
    { source: "pipeline", where: "a pipeline stage" },
  ] as const)("refuses a user_turn tool in a $source turn without running it", async (turn) => {
    const { turnId, run, deps } = await awaitingRestrictedCall(turn.source);
    const child = logger.child<string>({});
    const info = vi.spyOn(child, "info");
    const bind = vi.spyOn(logger, "child").mockReturnValue(child);

    expect(await call(deps, turnId, 11)).toEqual({ kind: "rejected" });

    expect(run).not.toHaveBeenCalled();
    expect(await row(turnId)).toMatchObject({
      status: "settled",
      lease: 11,
      outcome: {
        kind: "rejected",
        reason: "needs_user_turn",
        message: expect.stringContaining(
          `write isn't available in ${turn.where}, so it did not run`,
        ),
      },
    });
    const refused = [
      { event: "agent.tool_refused", reason: "needs_user_turn", source: turn.source },
      "tool call refused",
    ];
    expect(info.mock.calls).toEqual([refused]);
    expect(bind).toHaveBeenCalledWith(expect.objectContaining({ turnId, position: 0 }));
    expect(JSON.stringify([info.mock.calls, bind.mock.calls])).not.toContain("write");

    expect(await call(deps, turnId, 12)).toEqual({ kind: "rejected" });
    expect(run).not.toHaveBeenCalled();
    expect(await row(turnId)).toMatchObject({ lease: 11 });
    expect(info).toHaveBeenCalledTimes(1);
  });

  it.each([
    { source: "user", inserted: 1 },
    { source: "scheduled", inserted: 0 },
    { source: "pipeline", inserted: 0 },
  ] as const)("lets schedule_task insert $inserted tasks in a $source turn", async (turn) => {
    const { turnId, deps } = await awaitingCallTo(scheduleTask, {
      prompt: "do it again",
      schedule: { kind: "recurring", cron: "0 9 * * *" },
    });
    await setSource(turnId, turn.source);

    await call(deps, turnId, 11);

    expect(await db.select().from(scheduledTasks)).toHaveLength(turn.inserted);
  });

  it("compiles a pipeline against the live tools a stage may call", async () => {
    const tool = (name: string, requires: ToolRequires) =>
      defineTool({
        retry: "safe",
        requires,
        name,
        description: name,
        schema: z.object({ q: z.string() }),
        handler: async (_input, service) => {
          await service.pipelines?.define({ sourceText: "gather, then write it up" });
          return ok("done");
        },
      });
    const { prep, turnId, deps } = await awaitingCallTo(tool("write", "any_turn"), { q: "a" }, [
      tool("restricted", "user_turn"),
      tool("unloaded", "any_turn"),
    ]);
    const live = offering(deps, tool("write", "any_turn"), tool("restricted", "user_turn"));
    prep.chat.mockRejectedValue(new Error("stop here"));

    await call(withPipelines({ ...live, resolveProvider: deps.resolveProvider }), turnId, 11);

    expect(JSON.stringify(prep.chat.mock.calls)).toContain("Cogmo's own: write.");
  });

  it("runs a user_turn tool in a user turn", async () => {
    const { turnId, run, deps } = await awaitingRestrictedCall("user");

    expect(await call(deps, turnId, 11)).toEqual({ kind: "ok" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(await row(turnId)).toMatchObject({ outcome: { kind: "ok", content: "done" } });
  });

  it("refuses a tool the live declaration restricts, though it was frozen as any turn's", async () => {
    const { prep, turnId, run, deps } = await awaitingCall(async () => ok("done"));
    const frozen = expectDefined(prep.tools.get("write"), "write");

    expect(await call(offering(deps, { ...frozen, requires: "user_turn" }), turnId, 11)).toEqual({
      kind: "rejected",
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("applies the live declaration to a tool frozen under another", async () => {
    const { turnId, run, tool, deps } = await awaitingRestrictedCall("scheduled");

    expect(await call(offering(deps, { ...tool, requires: "any_turn" }), turnId, 11)).toEqual({
      kind: "ok",
    });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("answers that a tool no live spec backs could not be loaded, whoever may call it", async () => {
    const { turnId, deps } = await awaitingRestrictedCall("scheduled");

    expect(await call(offering(deps), turnId, 11)).toEqual({ kind: "rejected" });
    const settled = await row(turnId);
    expect(settled).toHaveProperty("outcome", {
      kind: "rejected",
      message: "the write tool could not be loaded, so it did not run",
    });
  });

  it.each([
    { left: false, marked: true, verdict: "ok" },
    { left: true, marked: false, verdict: "ok" },
    { left: true, marked: true, verdict: "rejected" },
  ])(
    "runs no tool of a private profile once the conversation has left it: left $left, private $marked",
    async ({ left, marked, verdict }) => {
      const { turnId, run, deps } = await awaitingCall(async () => ok("done"));
      const turn = expectDefined(await tx((trx) => store.getTurn(trx, turnId)), "turn");
      await db.update(profiles).set({ toolSet: ["write"], private: marked });
      if (left) {
        const conversation = expectDefined(
          await tx((trx) => store.getConversation(trx, turn.conversationId)),
          "conversation",
        );
        const other = await tx((trx) =>
          store.createProfile(trx, {
            userId: conversation.userId,
            name: "elsewhere",
            basePrompt: "p",
            model: "m",
            toolSet: ["*"],
          }),
        );
        await tx((trx) =>
          store.setConversationProfile(trx, turn.conversationId, other._unsafeUnwrap().id),
        );
      }

      expect(await call(deps, turnId, 11)).toEqual({ kind: verdict });
      expect(run).toHaveBeenCalledTimes(verdict === "ok" ? 1 : 0);
    },
  );

  it("settles nothing for a refusal once its call was cancelled", async () => {
    const controller = new AbortController();
    const { turnId, deps } = await awaitingRestrictedCall("scheduled");
    const cancelled = between(deps, async () => controller.abort(new Error("cancelled")));

    await expect(cancellable(cancelled, turnId, 11, controller)).rejects.toThrow("cancelled");
    expect(await row(turnId)).toMatchObject({ status: "started" });
  });

  it("settles a handler's throw as an error result, logging only its class", async () => {
    const { turnId, deps } = await awaitingCall(async () => {
      throw new TypeError("SENTINEL private text");
    });
    const child = logger.child<string>({});
    const error = vi.spyOn(child, "error");
    vi.spyOn(logger, "child").mockReturnValue(child);

    expect(await call(deps, turnId, 11)).toEqual({ kind: "error" });
    expect(await row(turnId)).toMatchObject({
      outcome: { kind: "error", message: "SENTINEL private text" },
    });
    expect(error).toHaveBeenCalledWith({ errorClass: "TypeError" }, "tool handler threw");
    expect(JSON.stringify(error.mock.calls)).not.toContain("SENTINEL");
  });

  it("settles nothing for a cancelled call, and its retry runs it again with the same key", async () => {
    const controller = new AbortController();
    const { turnId, run, deps } = await awaitingCall(async (_input, ctx) => {
      if (run.mock.calls.length === 1) {
        controller.abort(new Error("cancelled"));
        throw expectDefined(ctx, "context").signal.reason;
      }
      return ok("done");
    });

    await expect(cancellable(deps, turnId, 11, controller)).rejects.toThrow("cancelled");
    expect(await row(turnId)).toMatchObject({ status: "started", lease: 11 });

    expect(await call(deps, turnId, 12)).toEqual({ kind: "ok" });
    const keys = run.mock.calls.map(([, ctx]) => ctx?.idempotencyKey);
    expect(keys[1]).toBe(keys[0]);
    expect(await row(turnId)).toMatchObject({ status: "settled", lease: 12 });
  });

  it("runs nothing once a larger lease takes the call between its claim and its handler", async () => {
    const { turnId, run, deps } = await awaitingCall(async () => ok("done"));
    const takenOver = between(deps, async () => {
      await tx((trx) => store.startToolCall(trx, { turnId, iteration: 1, position: 0, lease: 12 }));
    });

    expect(await call(takenOver, turnId, 11)).toEqual({ kind: "stale" });
    expect(run).not.toHaveBeenCalled();
    expect(await row(turnId)).toMatchObject({ status: "started", lease: 12 });
  });

  it("runs nothing once the turn fails between the call's claim and its handler", async () => {
    const { prep, turnId, run, deps } = await awaitingCall(async () => ok("done"));
    const failed = between(deps, () => failTurn(prep, turnId));

    expect(await call(failed, turnId, 11)).toEqual({ kind: "stale" });
    expect(run).not.toHaveBeenCalled();
  });

  it("settles nothing for a handler that returns after its call was cancelled", async () => {
    const controller = new AbortController();
    const { turnId, deps } = await awaitingCall(async () => {
      controller.abort(new Error("cancelled"));
      return ok("ran anyway");
    });

    await expect(cancellable(deps, turnId, 11, controller)).rejects.toThrow("cancelled");
    expect(await row(turnId)).toMatchObject({ status: "started", lease: 11 });
  });

  it("throws the cancellation, not the handler's own error, once cancelled", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const { turnId, deps } = await awaitingCall(async () => {
      controller.abort(reason);
      throw new Error("SENTINEL private text");
    });

    await expect(cancellable(deps, turnId, 11, controller)).rejects.toBe(reason);
    expect(await row(turnId)).toMatchObject({ status: "started", lease: 11 });
  });

  it("settles nothing once cancelled while the settle waits for a transaction", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const gate = { armed: false };
    const { turnId, deps } = await awaitingCall(async () => {
      gate.armed = true;
      return ok("done");
    });
    const waiting: ToolCallDeps = {
      ...deps,
      runInTx: async (cb) => {
        if (gate.armed) controller.abort(reason);
        return tx(cb);
      },
    };

    await expect(cancellable(waiting, turnId, 11, controller)).rejects.toBe(reason);
    expect(await row(turnId)).toMatchObject({ status: "started", lease: 11 });
  });

  it("settles nothing once cancelled before the settle's transaction re-runs on 40001", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const { turnId, deps } = await awaitingCall(async () => ok("done"));
    vi.spyOn(store, "settleToolCall").mockImplementationOnce(async () => {
      controller.abort(reason);
      throw Object.assign(new Error("could not serialize access"), { code: "40001" });
    });

    await expect(cancellable({ ...deps, agentStore: store }, turnId, 11, controller)).rejects.toBe(
      reason,
    );
    expect(await row(turnId)).toMatchObject({ status: "started", lease: 11 });
  });

  it("writes nothing from a late attempt whose call a larger lease settled", async () => {
    const holder: { retry: { deps: ToolCallDeps; turnId: string } | null } = { retry: null };
    const { turnId, deps } = await awaitingCall(async () => {
      const { retry } = holder;
      if (retry !== null) {
        holder.retry = null;
        expect(await call(retry.deps, retry.turnId, 12)).toEqual({ kind: "ok" });
        return ok("late");
      }
      return ok("the retry's");
    });
    holder.retry = { deps, turnId };

    expect(await call(deps, turnId, 11)).toEqual({ kind: "ok" });
    expect(await row(turnId)).toMatchObject({ lease: 12, outcome: { content: "the retry's" } });
  });

  it("returns stale for a turn that failed during the handler, settling nothing", async () => {
    const holder: { prep?: TurnPreparation; turnId?: string } = {};
    const { prep, turnId, deps } = await awaitingCall(async () => {
      await failTurn(expectDefined(holder.prep, "prep"), expectDefined(holder.turnId, "turn"));
      return ok("late");
    });
    Object.assign(holder, { prep, turnId });

    expect(await call(deps, turnId, 11)).toEqual({ kind: "stale" });
    expect(await row(turnId)).toMatchObject({ status: "settled", outcome: { kind: "unknown" } });
  });

  it("returns stale for a closed iteration without claiming or running the call", async () => {
    const { turnId, run, deps } = await awaitingCall(async () => ok("done"));
    await tx((trx) =>
      store.completeIteration(trx, {
        turnId,
        iteration: 1,
        lease: 11,
        close: { status: "completed" },
        notStartedContent: "not started",
      }),
    );

    expect(await call(deps, turnId, 12)).toEqual({ kind: "stale" });
    expect(run).not.toHaveBeenCalled();
    expect(await row(turnId)).toMatchObject({ status: "synthetic", lease: 11 });
  });

  it("throws the cancellation, not what a dependency threw after it", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const { turnId, run, deps } = await awaitingCall(async () => ok("done"));
    const failing = between(deps, async () => {
      controller.abort(reason);
      throw new Error("SENTINEL private text");
    });

    await expect(cancellable(failing, turnId, 11, controller)).rejects.toBe(reason);
    expect(run).not.toHaveBeenCalled();
  });

  it("settles nothing once cancelled while the settle's callback awaits the store", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const { turnId, deps } = await awaitingCall(async () => ok("done"));
    const settle = store.settleToolCall.bind(store);
    vi.spyOn(store, "settleToolCall").mockImplementationOnce(async (...args) => {
      controller.abort(reason);
      return settle(...args);
    });

    await expect(cancellable({ ...deps, agentStore: store }, turnId, 11, controller)).rejects.toBe(
      reason,
    );
    expect(await row(turnId)).toMatchObject({ status: "started", lease: 11 });
  });

  it("stores a NUL in a handler's content as U+FFFD", async () => {
    const { turnId, deps } = await awaitingCall(async () => ok("a\u0000b"));

    expect(await call(deps, turnId, 11)).toEqual({ kind: "ok" });
    expect(await row(turnId)).toMatchObject({ outcome: { kind: "ok", content: "a\uFFFDb" } });
  });

  it("stores a NUL in a handler's rejection as U+FFFD", async () => {
    const { turnId, deps } = await awaitingCall(async () => reject("no\u0000pe"));

    expect(await call(deps, turnId, 11)).toEqual({ kind: "rejected" });
    expect(await row(turnId)).toMatchObject({
      outcome: { kind: "rejected", message: "no\uFFFDpe" },
    });
  });

  it("stores a NUL in a handler's thrown message as U+FFFD", async () => {
    const { turnId, deps } = await awaitingCall(async () => {
      throw new Error("bad\u0000input");
    });

    expect(await call(deps, turnId, 11)).toEqual({ kind: "error" });
    expect(await row(turnId)).toMatchObject({
      outcome: { kind: "error", message: "bad\uFFFDinput" },
    });
  });
  it("refuses a call whose double-encoded arguments yield a NUL in a key, running nothing", async () => {
    const run = vi.fn(async () => ok("done"));
    const write = defineTool({
      retry: "safe",
      requires: "any_turn",
      name: "write",
      description: "writes",
      schema: z.record(z.string(), z.string()),
      handler: async () => run(),
    });
    const { turnId, deps } = await awaitingCallTo(write, '{"a\\u0000b":"c"}');

    expect(await call(deps, turnId, 11)).toEqual({ kind: "rejected" });
    expect(run).not.toHaveBeenCalled();
    expect(await row(turnId)).toMatchObject({ status: "settled", outcome: { kind: "rejected" } });
  });

  it("hands a tool that takes its input as stored the stored input, parsing nothing", async () => {
    const handler = vi.fn<ToolSpec["handler"]>(async () => ok("done"));
    const stored = '{"q":"a\\u0000b"}';
    const { turnId, deps } = await awaitingCallTo(
      {
        retry: "safe",
        requires: "any_turn",
        name: "raw",
        description: "takes its input as stored",
        inputSchema: { type: "object", properties: { q: { type: "string" } } },
        handler,
      },
      stored,
    );

    expect(await call(deps, turnId, 11)).toEqual({ kind: "ok" });
    expect(handler.mock.calls[0]?.[0]).toBe(stored);
  });

  describe("an in_settle call", () => {
    /** A `memory_retain` call; `during` runs inside its first handler run, after the retain. */
    async function awaitingRetain(during: () => Promise<void>) {
      const runs = { count: 0 };
      const retain: ToolSpec = {
        ...memoryRetain,
        handler: async (input, service, ctx) => {
          const outcome = await memoryRetain.handler(input, service, ctx);
          runs.count += 1;
          if (runs.count === 1) await during();
          return outcome;
        },
      };
      return awaitingCallTo(retain, { content: "the user likes tea" });
    }

    async function pendingRows(userId: string) {
      return tx((trx) => store.getPendingMemories(trx, userId, 100));
    }

    /** The Observer's drain: reads the pending rows and deletes them. */
    async function drain(userId: string) {
      const rows = await pendingRows(userId);
      await tx((trx) =>
        store.deletePendingMemories(
          trx,
          rows.map((r) => r.id),
        ),
      );
      return rows.length;
    }

    async function userOf(prep: TurnPreparation) {
      const conversation = await tx((trx) => store.getConversation(trx, prep.conversationId));
      return expectDefined(conversation, "conversation").userId;
    }

    it("stages one row when retried after a drain between its attempts", async () => {
      const { prep, turnId, deps } = await awaitingRetain(async () => {});
      const userId = await userOf(prep);
      vi.spyOn(store, "settleToolCall").mockRejectedValueOnce(new Error("connection lost"));

      await expect(call({ ...deps, agentStore: store }, turnId, 11)).rejects.toThrow(
        "connection lost",
      );
      const drained = await drain(userId);
      expect(await call({ ...deps, agentStore: store }, turnId, 12)).toEqual({ kind: "ok" });

      expect(drained + (await pendingRows(userId)).length).toBe(1);
      expect(await row(turnId)).toMatchObject({ status: "settled", lease: 12 });
    });

    it("stages no origin once the profile took another class than the turn began under", async () => {
      const { prep, turnId, deps } = await awaitingRetain(async () => {});
      await moveToClass(tx, prep, "sealed");

      expect(await call(deps, turnId, 11)).toEqual({ kind: "ok" });

      expect(await pendingRows(await userOf(prep))).toEqual([
        expect.objectContaining({ content: "the user likes tea", origin: { kind: "unknown" } }),
      ]);
    });

    it("stages nothing from a late attempt whose call a larger lease settled", async () => {
      const holder: { retry: { deps: ToolCallDeps; turnId: string } | null } = { retry: null };
      const { prep, turnId, deps } = await awaitingRetain(async () => {
        const { retry } = holder;
        if (retry === null) return;
        expect(await call(retry.deps, retry.turnId, 12)).toEqual({ kind: "ok" });
      });
      holder.retry = { deps, turnId };

      expect(await call(deps, turnId, 11)).toEqual({ kind: "ok" });

      const staged = await pendingRows(await userOf(prep));
      expect(staged.map((r) => r.content)).toEqual(["the user likes tea"]);
      expect(await row(turnId)).toMatchObject({ status: "settled", lease: 12 });
    });

    it("stages its row in the settle transaction, after the guarded update", async () => {
      const { prep, turnId, deps } = await awaitingRetain(async () => {});
      const userId = await userOf(prep);
      const settle = store.settleToolCall.bind(store);
      const atSettle: number[] = [];
      vi.spyOn(store, "settleToolCall").mockImplementationOnce(async (trx, args) => {
        atSettle.push((await store.getPendingMemories(trx, userId, 100)).length);
        return settle(trx, args);
      });

      expect(await call({ ...deps, agentStore: store }, turnId, 11)).toEqual({ kind: "ok" });

      expect(atSettle).toEqual([0]);
      expect((await pendingRows(userId)).length).toBe(1);
    });

    /** A `memory_retain` call whose handler stages the retain, then ends as `end` does. */
    function stagingThen(end: () => Promise<ToolOutcome>): ToolSpec {
      return {
        ...memoryRetain,
        handler: async (input, service, ctx) => {
          await memoryRetain.handler(input, service, ctx);
          return end();
        },
      };
    }

    it("stages nothing when its handler throws after staging", async () => {
      const throwing = stagingThen(async () => {
        throw new Error("after the stage");
      });
      const { prep, turnId, deps } = await awaitingCallTo(throwing, { content: "tea" });

      expect(await call(deps, turnId, 11)).toEqual({ kind: "error" });

      expect(await pendingRows(await userOf(prep))).toEqual([]);
      expect(await row(turnId)).toMatchObject({ status: "settled", outcome: { kind: "error" } });
    });

    it("stages nothing when its handler rejects after staging", async () => {
      const rejecting = stagingThen(async () => reject("not now"));
      const { prep, turnId, deps } = await awaitingCallTo(rejecting, { content: "tea" });

      expect(await call(deps, turnId, 11)).toEqual({ kind: "rejected" });

      expect(await pendingRows(await userOf(prep))).toEqual([]);
      expect(await row(turnId)).toMatchObject({ status: "settled", outcome: { kind: "rejected" } });
    });

    /** Arguments sent as JSON text whose escaped NUL a parse of the text makes a real one. */
    const DOUBLE_ENCODED = JSON.stringify({ content: "tea\u0000time", context: "at\u0000home" });

    it("stages one cleaned row for double-encoded arguments whose parse yields a NUL", async () => {
      const { prep, turnId, deps } = await awaitingCallTo(memoryRetain, DOUBLE_ENCODED);

      expect(await call(deps, turnId, 11)).toEqual({ kind: "ok" });

      const staged = await pendingRows(await userOf(prep));
      expect(staged.map((r) => [r.content, r.context])).toEqual([
        ["tea\uFFFDtime", "at\uFFFDhome"],
      ]);
      expect(await row(turnId)).toMatchObject({ status: "settled", outcome: { kind: "ok" } });
    });

    it("hands a resumed attempt the same cleaned input, under the same key", async () => {
      const seen: Array<{ input: unknown; key: string | undefined }> = [];
      const retain: ToolSpec = {
        ...memoryRetain,
        handler: async (input, service, ctx) => {
          seen.push({ input, key: ctx?.idempotencyKey });
          return memoryRetain.handler(input, service, ctx);
        },
      };
      const { prep, turnId, deps } = await awaitingCallTo(retain, DOUBLE_ENCODED);
      vi.spyOn(store, "settleToolCall").mockRejectedValueOnce(new Error("connection lost"));

      await expect(call({ ...deps, agentStore: store }, turnId, 11)).rejects.toThrow(
        "connection lost",
      );
      expect(await call({ ...deps, agentStore: store }, turnId, 12)).toEqual({ kind: "ok" });

      expect(seen).toHaveLength(2);
      expect(seen[1]).toEqual(seen[0]);
      expect(JSON.stringify(seen)).not.toContain("\\u0000");
      const staged = await pendingRows(await userOf(prep));
      expect(staged.map((r) => r.content)).toEqual(["tea\uFFFDtime"]);
      expect(await row(turnId)).toMatchObject({ status: "settled", lease: 12 });
    });

    it("commits one row when the settle transaction re-runs on 40001 after the staged insert", async () => {
      const { prep, turnId, deps } = await awaitingRetain(async () => {});
      const userId = await userOf(prep);
      const stage = store.stagePendingMemory.bind(store);
      const staged = vi.spyOn(store, "stagePendingMemory").mockImplementationOnce(async (...a) => {
        await stage(...a);
        throw Object.assign(new Error("could not serialize access"), { code: "40001" });
      });

      expect(await call({ ...deps, agentStore: store }, turnId, 11)).toEqual({ kind: "ok" });

      expect(staged).toHaveBeenCalledTimes(2);
      expect((await pendingRows(userId)).map((r) => r.content)).toEqual(["the user likes tea"]);
      expect(await row(turnId)).toMatchObject({ status: "settled", lease: 11 });
    });
  });
});
