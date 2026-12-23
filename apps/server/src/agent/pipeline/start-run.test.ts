import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import { OwedEventSchema } from "../../temporal/owed/events.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import type { TransportStore } from "../../transport/store/index.js";
import type { AgentStore } from "../store/index.js";
import { type StartPipelineRunDeps, startPipelineRun } from "./start-run.js";
import type {
  PipelineDefinitionRow,
  PipelineRunRow,
  PipelineRunStore,
  PipelineStore,
} from "./store/index.js";
import { GATHER, pipelineRunRow, validPipelineDefinition } from "./test-fixtures.js";
import type { PipelineDefinition } from "./types.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

const ARGS = {
  userId: "user-1",
  profileId: "profile-1",
  name: "issue-to-pr",
  idempotencyKey: "k1",
  originTurnId: "turn-1",
};

/** The fixture minus its loop — a definition slice 2 can run. */
function linearDefinition(): PipelineDefinition {
  const def = validPipelineDefinition();
  return { ...def, stages: def.stages.map(({ loop: _loop, ...stage }) => stage) };
}

function definitionRow(compiled: PipelineDefinition = linearDefinition()): PipelineDefinitionRow {
  return {
    id: "def-1",
    userId: "user-1",
    name: "issue-to-pr",
    version: 2,
    sourceText: "source",
    compiled,
    active: true,
    createdAt: new Date("2026-09-12T00:00:00Z"),
  };
}

const runRow = (overrides: Partial<PipelineRunRow> = {}): PipelineRunRow =>
  pipelineRunRow({ conversationId: "conv-new", idempotencyKey: "k1", ...overrides });

function makeDeps() {
  const pipelineStore = mock<PipelineStore>();
  const runStore = mock<PipelineRunStore>();
  const agentStore = mock<AgentStore>();
  const transportStore = mock<TransportStore>();
  const record = vi.fn<OwedEventStore["record"]>().mockImplementation(async (_tx, events) =>
    events.map(({ id, name, data }) => ({
      kind: "owed" as const,
      row: { id: `row-${id}`, eventId: id, event: OwedEventSchema.parse({ name, data }) },
    })),
  );
  const wake = vi.fn(async () => undefined);

  pipelineStore.getActiveDefinition.mockResolvedValue(definitionRow());
  runStore.getRunByIdempotencyKey.mockResolvedValue(undefined);
  runStore.getRunWithDefinition.mockResolvedValue(undefined);
  runStore.insertOrRecoverRun.mockResolvedValue({ kind: "new", row: runRow() });
  agentStore.createConversation.mockResolvedValue({ id: "conv-new" });
  transportStore.findReachableChannelsForUserProfile.mockResolvedValue([
    { channelId: "tg", channelType: "telegram", platformAddress: "42", receive: "routed" },
  ]);
  transportStore.swapSession.mockResolvedValue({
    session: {
      id: "session-new",
      channelId: "tg",
      platformAddress: "42",
      conversationId: "conv-new",
      status: "active",
      receive: "routed",
    },
    closedIds: [],
  });

  const deps: StartPipelineRunDeps = {
    runInTx: fakeRunInTx,
    pipelineStore,
    runStore,
    agentStore,
    transportStore,
    owedEvents: { record },
    relay: { wake },
    gateChannelTypes: new Set(["telegram"]),
  };
  return { deps, pipelineStore, runStore, agentStore, transportStore, record, wake };
}

describe("startPipelineRun", () => {
  it("opens the run on a fresh conversation, routes sessions to it, and owes stage one in its transaction", async () => {
    const { deps, runStore, agentStore, transportStore, record, wake } = makeDeps();

    const result = await startPipelineRun(deps, ARGS);

    expect(result._unsafeUnwrap()).toEqual({
      runId: "run-1",
      conversationId: "conv-new",
      name: "issue-to-pr",
      version: 2,
      firstStage: "gather-context",
      recovered: false,
    });
    expect(agentStore.createConversation).toHaveBeenCalledWith(expect.anything(), {
      userId: "user-1",
      profileId: "profile-1",
      isPrivate: true,
    });
    expect(transportStore.swapSession).toHaveBeenCalledWith(expect.anything(), "tg", "42", {
      conversationId: "conv-new",
      receive: "routed",
    });
    expect(runStore.insertOrRecoverRun).toHaveBeenCalledWith(expect.anything(), {
      definitionId: "def-1",
      conversationId: "conv-new",
      stage: GATHER,
      originTurnId: "turn-1",
      idempotencyKey: "k1",
    });
    expect(record).toHaveBeenCalledExactlyOnceWith(FAKE_TX, [
      expect.objectContaining({
        name: "pipeline/stage.due",
        data: {
          runId: "run-1",
          conversationId: "conv-new",
          stageIndex: 0,
          iteration: 0,
        },
        id: "pipeline-stage-due-run-1-0-0",
      }),
    ]);
    expect(wake).toHaveBeenCalledOnce();
  });

  it("opens an unkeyed run for a call with no key, looking up none", async () => {
    const { deps, runStore, record } = makeDeps();
    runStore.createRun.mockResolvedValue(runRow());
    const { idempotencyKey: _key, ...unkeyed } = ARGS;

    const result = await startPipelineRun(deps, unkeyed);

    expect(result._unsafeUnwrap()).toMatchObject({ runId: "run-1", recovered: false });
    expect(runStore.getRunByIdempotencyKey).not.toHaveBeenCalled();
    expect(runStore.insertOrRecoverRun).not.toHaveBeenCalled();
    expect(runStore.createRun).toHaveBeenCalledWith(expect.anything(), {
      definitionId: "def-1",
      conversationId: "conv-new",
      stage: GATHER,
      originTurnId: "turn-1",
    });
    expect(record).toHaveBeenCalledOnce();
  });

  it("recovers a retried call without creating a second conversation, its stage owed by the first commit", async () => {
    const { deps, runStore, agentStore, transportStore, record } = makeDeps();
    const existing = runRow({
      conversationId: "conv-original",
      currentStage: "plan-gate",
      stageIndex: 1,
    });
    runStore.getRunByIdempotencyKey.mockResolvedValue(existing);
    runStore.getRunWithDefinition.mockResolvedValue({ run: existing, definition: definitionRow() });

    const result = await startPipelineRun(deps, ARGS);

    expect(result._unsafeUnwrap()).toMatchObject({
      runId: "run-1",
      conversationId: "conv-original",
      firstStage: "gather-context",
      recovered: true,
    });
    expect(agentStore.createConversation).not.toHaveBeenCalled();
    expect(transportStore.swapSession).not.toHaveBeenCalled();
    expect(runStore.insertOrRecoverRun).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it("recovers against the run's pinned definition even after the active version changed", async () => {
    const { deps, pipelineStore, runStore } = makeDeps();
    // The pinned v1 starts at "gather-context"; the pipeline has since been
    // deactivated, so the active-version lookup finds nothing.
    pipelineStore.getActiveDefinition.mockResolvedValue(undefined);
    const pinned = runRow({ conversationId: "conv-original" });
    runStore.getRunByIdempotencyKey.mockResolvedValue(pinned);
    runStore.getRunWithDefinition.mockResolvedValue({ run: pinned, definition: definitionRow() });

    const result = await startPipelineRun(deps, ARGS);

    expect(result._unsafeUnwrap()).toMatchObject({
      runId: "run-1",
      conversationId: "conv-original",
      firstStage: "gather-context",
      recovered: true,
    });
  });

  it("refuses a gated pipeline when no reachable channel can show a checkpoint", async () => {
    const { deps, transportStore, agentStore, record } = makeDeps();
    transportStore.findReachableChannelsForUserProfile.mockResolvedValue([
      { channelId: "web-1", channelType: "web", platformAddress: "tab-1", receive: "all" },
    ]);

    const result = await startPipelineRun(deps, ARGS);

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "no_gate_channel" });
    expect(agentStore.createConversation).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it("refuses a pipeline with no active version", async () => {
    const { deps, pipelineStore, record } = makeDeps();
    pipelineStore.getActiveDefinition.mockResolvedValue(undefined);

    const result = await startPipelineRun(deps, ARGS);

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "not_active", name: "issue-to-pr" });
    expect(record).not.toHaveBeenCalled();
  });

  it("refuses a definition using features the engine can't run yet, before touching sessions", async () => {
    const { deps, pipelineStore, agentStore, record } = makeDeps();
    pipelineStore.getActiveDefinition.mockResolvedValue(definitionRow(validPipelineDefinition()));

    const result = await startPipelineRun(deps, ARGS);

    expect(result._unsafeUnwrapErr()).toEqual({
      kind: "unsupported_features",
      name: "issue-to-pr",
      features: ['loop on stage "implement"'],
    });
    expect(agentStore.createConversation).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it("refuses when the user has no channel the run could reach them on", async () => {
    const { deps, transportStore, agentStore, record } = makeDeps();
    transportStore.findReachableChannelsForUserProfile.mockResolvedValue([]);

    const result = await startPipelineRun(deps, ARGS);

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "no_reachable_channel" });
    expect(agentStore.createConversation).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it("owes nothing for a run another attempt opened between its lookup and its insert", async () => {
    const { deps, runStore, record } = makeDeps();
    runStore.insertOrRecoverRun.mockResolvedValue({ kind: "recovered", row: runRow() });

    expect((await startPipelineRun(deps, ARGS))._unsafeUnwrap()).toMatchObject({ recovered: true });
    expect(record).not.toHaveBeenCalled();
  });
});
