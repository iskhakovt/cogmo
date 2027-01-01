import { describe, expect, it, vi } from "vitest";
import { type MockProxy, mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import { anthropicAttachmentLimits } from "../../llm/attachment-limits.js";
import type { LlmProvider } from "../../llm/provider.js";
import { expectDefined } from "../../test/assertions.js";
import { turnFixture } from "../../test/factories.js";
import { someoneThere } from "../../test/someone-there.js";
import type { TransportStore } from "../../transport/store/index.js";
import type { AgentStore } from "../store/index.js";
import { activationQuestion, activationRequest } from "./activation-request.js";
import { createPipelinesService, type PipelinesServiceDeps } from "./pipelines-service.js";
import type { PipelineDefinitionRow, PipelineRunStore, PipelineStore } from "./store/index.js";
import { FIXTURE_TOOLS, pipelineRunRow, validPipelineDefinition } from "./test-fixtures.js";

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../../logger.js", () => ({ logger: { child: () => log } }));

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

function providerReturning(definitions: ReadonlyArray<object>): LlmProvider {
  const chat = vi.fn();
  for (const d of definitions) {
    chat.mockResolvedValueOnce({
      content: [{ type: "text", text: JSON.stringify(d) }],
      stopReason: "end_turn",
      model: "test-model",
      usage: { inputTokens: 10, outputTokens: 5 },
    });
  }
  return {
    name: "test",
    chat,
    chatStream: vi.fn(),
    countTokens: vi.fn(),
    attachmentLimits: anthropicAttachmentLimits,
  };
}

function row(overrides: Partial<PipelineDefinitionRow> = {}): PipelineDefinitionRow {
  return {
    id: "row-1",
    userId: "user-1",
    name: "issue-to-pr",
    version: 1,
    sourceText: "source",
    compiled: validPipelineDefinition(),
    active: false,
    createdAt: new Date("2026-06-12T00:00:00Z"),
    ...overrides,
  };
}

function makeDeps(
  overrides: Partial<Omit<PipelinesServiceDeps, "store">> = {},
): PipelinesServiceDeps & { store: MockProxy<PipelineStore> } {
  const store = mock<PipelineStore>();
  store.listDefinitions.mockResolvedValue([]);
  store.countDefinitions.mockResolvedValue(0);
  store.insertDefinition.mockResolvedValue(row());
  return {
    runInTx: fakeRunInTx,
    store,
    userId: "user-1",
    resolveProvider: vi.fn().mockResolvedValue({
      provider: providerReturning([validPipelineDefinition()]),
      limits: {},
    }),
    model: "test-model",
    validation: { availableTools: FIXTURE_TOOLS, knownEventSources: [] },
    postActivation: vi.fn().mockResolvedValue("posted"),
    ...overrides,
  };
}

describe("pipelines service", () => {
  describe("define", () => {
    it("compiles, stores inactive, and returns the preview", async () => {
      const deps = makeDeps();
      const service = createPipelinesService(deps);

      const result = await service.define({ sourceText: "gather context, gate, implement" });

      const ok = expectDefined(result.isOk() ? result.value : undefined, "ok");
      expect(ok.name).toBe("issue-to-pr");
      expect(ok.version).toBe(1);
      expect(ok.preview).toContain("Pipeline: issue-to-pr");
      expect(deps.store.insertDefinition).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          userId: "user-1",
          name: "issue-to-pr",
          sourceText: "gather context, gate, implement",
        }),
      );
    });

    it("rejects over-long source text without calling the LLM", async () => {
      const deps = makeDeps();
      const service = createPipelinesService(deps);
      const result = await service.define({ sourceText: "x".repeat(8001) });
      const error = expectDefined(result.isErr() ? result.error : undefined, "err");
      expect(error.kind).toBe("source_too_long");
      expect(deps.resolveProvider).not.toHaveBeenCalled();
    });

    it("returns compile_failed with issues when validation never converges", async () => {
      const bad = validPipelineDefinition();
      const stage = expectDefined(bad.stages[0], "stage");
      stage.tools = ["made_up_tool"];
      const deps = makeDeps({
        resolveProvider: vi.fn().mockResolvedValue({
          provider: providerReturning([bad, bad, bad]),
          limits: {},
        }),
      });
      const service = createPipelinesService(deps);

      const result = await service.define({ sourceText: "gather context, gate, implement" });

      const error = expectDefined(result.isErr() ? result.error : undefined, "err");
      expect(error.kind).toBe("compile_failed");
      expect(deps.store.insertDefinition).not.toHaveBeenCalled();
    });

    it("enforces the definition cap before the billable compile call", async () => {
      const deps = makeDeps({ definitionCap: 1 });
      deps.store.countDefinitions.mockResolvedValue(1);
      const service = createPipelinesService(deps);

      const result = await service.define({ sourceText: "gather context, gate, implement" });

      const error = expectDefined(result.isErr() ? result.error : undefined, "err");
      expect(error).toEqual({ kind: "definition_cap_exceeded", limit: 1, current: 1 });
      expect(deps.store.insertDefinition).not.toHaveBeenCalled();
      // The pre-check fires before any LLM work — no provider resolution.
      expect(deps.resolveProvider).not.toHaveBeenCalled();
    });
  });

  describe("requestActivation", () => {
    it("shows the stored version's preview and activates nothing", async () => {
      const deps = makeDeps();
      const stored = row({ id: "row-2", version: 2 });
      deps.store.getDefinitionByName.mockResolvedValue(stored);
      const service = createPipelinesService(deps);

      const result = await service.requestActivation({ name: "issue-to-pr" });

      expect(result._unsafeUnwrap()).toEqual({
        name: "issue-to-pr",
        version: 2,
        status: "requested",
      });
      expect(deps.postActivation).toHaveBeenCalledExactlyOnceWith(
        activationQuestion(activationRequest(stored, { latestVersion: 2, activeVersion: null })),
      );
      expect(deps.store.activateDefinition).not.toHaveBeenCalled();
    });

    it("asks about the version named, as of the latest one", async () => {
      const deps = makeDeps();
      const [v1, v2] = [row({ id: "v1", version: 1 }), row({ id: "v2", version: 2 })];
      deps.store.getDefinitionByName.mockImplementation(async (_tx, _user, _name, version) =>
        version === 1 ? v1 : v2,
      );
      deps.store.getActiveDefinition.mockResolvedValue(v2);

      await createPipelinesService(deps).requestActivation({ name: "issue-to-pr", version: 1 });

      expect(deps.postActivation).toHaveBeenCalledExactlyOnceWith(
        activationQuestion(activationRequest(v1, { latestVersion: 2, activeVersion: 2 })),
      );
    });

    it("asks nothing about a version that is active", async () => {
      const deps = makeDeps();
      deps.store.getDefinitionByName.mockResolvedValue(row({ active: true }));
      const result = await createPipelinesService(deps).requestActivation({ name: "issue-to-pr" });
      expect(result._unsafeUnwrap().status).toBe("already_active");
      expect(deps.postActivation).not.toHaveBeenCalled();
    });

    it.each(["no_channel", "post_failed"] as const)(
      "says a preview wasn't shown: %s",
      async (reason) => {
        const deps = makeDeps({ postActivation: vi.fn().mockResolvedValue(reason) });
        deps.store.getDefinitionByName.mockResolvedValue(row());
        const result = await createPipelinesService(deps).requestActivation({
          name: "issue-to-pr",
        });
        expect(result._unsafeUnwrapErr()).toEqual({
          kind: "activation_not_shown",
          name: "issue-to-pr",
          version: 1,
          reason,
        });
      },
    );

    it("returns not_found for an unknown name", async () => {
      const deps = makeDeps();
      deps.store.getDefinitionByName.mockResolvedValue(undefined);
      const result = await createPipelinesService(deps).requestActivation({ name: "ghost" });
      expect(result._unsafeUnwrapErr()).toEqual({ kind: "not_found", name: "ghost" });
    });
  });

  describe("list", () => {
    it("summarizes per name with active + latest versions", async () => {
      const deps = makeDeps();
      deps.store.listDefinitions.mockResolvedValue([
        row({ id: "a2", version: 2, active: false }),
        row({ id: "a1", version: 1, active: true }),
        row({ id: "b1", name: "other", version: 1, active: false }),
      ]);
      const service = createPipelinesService(deps);

      const summaries = await service.list();

      expect(summaries).toEqual([
        expect.objectContaining({ name: "issue-to-pr", latestVersion: 2, activeVersion: 1 }),
        expect.objectContaining({ name: "other", latestVersion: 1, activeVersion: null }),
      ]);
    });
  });
});

describe("PipelinesService.start", () => {
  function runDeps() {
    const pipelineStore = mock<PipelineStore>();
    const runStore = mock<PipelineRunStore>();
    const agentStore = mock<AgentStore>();
    const transportStore = mock<TransportStore>();
    const linear = validPipelineDefinition();
    linear.stages = linear.stages.map(({ loop: _loop, ...stage }) => stage);
    pipelineStore.getActiveDefinition.mockResolvedValue(row({ active: true, compiled: linear }));
    runStore.getRunByIdempotencyKey.mockResolvedValue(undefined);
    agentStore.createConversation.mockResolvedValue({ id: "conv-run" });
    agentStore.getTurn.mockResolvedValue(turnFixture("open"));
    transportStore.findLeftChats.mockResolvedValue([]);
    transportStore.findReachableChannelsForUserProfile.mockResolvedValue([
      {
        channelId: "tg",
        channelType: "telegram",
        platformAddress: "42",
        receive: "routed",
        current: null,
      },
    ]);
    transportStore.moveSession.mockResolvedValue({
      session: {
        id: "session-run",
        channelId: "tg",
        platformAddress: "42",
        conversationId: "conv-run",
        status: "active",
        receive: "routed",
      },
      closedIds: [],
    });
    runStore.insertOrRecoverRun.mockResolvedValue({
      kind: "new",
      row: pipelineRunRow({
        definitionId: "row-1",
        conversationId: "conv-run",
        idempotencyKey: "k1",
      }),
    });
    const record = vi.fn().mockResolvedValue([]);
    return {
      deps: {
        runInTx: fakeRunInTx,
        pipelineStore,
        runStore,
        agentStore,
        transportStore,
        owedEvents: { record },
        relay: { wake: async () => undefined },
        isSomeoneThere: someoneThere(() => false),
        gateChannelTypes: new Set(["telegram"]),
      },
      pipelineStore,
      runStore,
      record,
    };
  }

  it("starts the active version under the service's user and profile", async () => {
    const run = runDeps();
    const service = createPipelinesService(makeDeps({ run: { deps: run.deps, profileId: "p-1" } }));

    const result = await service.start({
      name: "issue-to-pr",
      idempotencyKey: "k1",
      originTurnId: "turn-1",
    });

    expect(run.runStore.insertOrRecoverRun).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ originTurnId: "turn-1" }),
    );
    expect(result._unsafeUnwrap()).toMatchObject({
      runId: "run-1",
      conversationId: "conv-run",
      firstStage: "gather-context",
      recovered: false,
    });
    expect(run.pipelineStore.getActiveDefinition).toHaveBeenCalledWith(
      expect.anything(),
      "user-1",
      "issue-to-pr",
    );
    expect(run.record).toHaveBeenCalledTimes(1);
  });

  it("logs a started run's ids, never its pipeline's name", async () => {
    const run = runDeps();
    const service = createPipelinesService(makeDeps({ run: { deps: run.deps, profileId: "p-1" } }));

    await service.start({ name: "issue-to-pr", idempotencyKey: "k1", originTurnId: "turn-1" });

    expect(log.info).toHaveBeenCalledWith(
      { runId: "run-1", version: 1, recovered: false, userId: "user-1" },
      "pipeline run started",
    );
  });

  it("passes the start-run error through as a PipelinesError", async () => {
    const run = runDeps();
    run.pipelineStore.getActiveDefinition.mockResolvedValue(undefined);
    const service = createPipelinesService(makeDeps({ run: { deps: run.deps, profileId: "p-1" } }));

    const result = await service.start({
      name: "issue-to-pr",
      idempotencyKey: "k1",
      originTurnId: "turn-1",
    });

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "not_active", name: "issue-to-pr" });
  });

  it("returns runs_unavailable when the run engine isn't wired", async () => {
    const service = createPipelinesService(makeDeps());

    const result = await service.start({
      name: "issue-to-pr",
      idempotencyKey: "k1",
      originTurnId: "turn-1",
    });

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "runs_unavailable" });
  });
});
