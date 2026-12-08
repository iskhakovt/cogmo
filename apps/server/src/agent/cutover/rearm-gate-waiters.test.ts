import { err, ok } from "neverthrow";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import type { Dispatcher } from "../../temporal/flow/dispatcher.js";
import { expectOk } from "../../test/assertions.js";
import { fakeRunInTx } from "../../test/factories.js";
import { createTestDatabase } from "../../test/pglite.js";
import {
  DrizzlePipelineRunStore,
  DrizzlePipelineStore,
  type PipelineRunStore,
  type PipelineRunWithDefinition,
} from "../pipeline/store/index.js";
import { validPipelineDefinition } from "../pipeline/test-fixtures.js";
import type { Stage } from "../pipeline/types.js";
import { DrizzleAgentStore } from "../store/index.js";
import { rearmGateWaiters } from "./rearm-gate-waiters.js";

const cutoverAt = new Date("2026-12-08T12:00:00Z");
const bounds = { stop: new Date("2026-12-08T11:30:00Z"), cutoverAt };

const remindGate: Stage = {
  id: "approve",
  kind: "gate",
  instructions: "Approve the plan?",
  gate: { timeout: "2h", onTimeout: { kind: "remind", maxReminders: 3, finalAction: "abort" } },
};

function parked(
  runId: string,
  stages: Stage[],
  currentStage = "approve",
): PipelineRunWithDefinition {
  return {
    run: {
      id: runId,
      definitionId: "def-1",
      conversationId: `conv-${runId}`,
      status: "waiting_gate",
      currentStage,
      iteration: 0,
      stageOutputs: {},
      failureReason: null,
      failureDetail: null,
      gateResolution: null,
      idempotencyKey: null,
      createdAt: new Date("2026-12-08T09:00:00Z"),
    },
    definition: {
      id: "def-1",
      userId: "user-1",
      name: "issue-to-pr",
      version: 1,
      sourceText: "source",
      compiled: { name: "issue-to-pr", trigger: { kind: "command", phrase: "go" }, stages },
      active: true,
      createdAt: new Date("2026-12-08T08:00:00Z"),
    },
  };
}

function setup(runs: PipelineRunWithDefinition[]) {
  const runStore = mock<Pick<PipelineRunStore, "listRunsAt">>();
  runStore.listRunsAt.mockResolvedValue(runs);
  const dispatcher = mock<Pick<Dispatcher, "startRun">>();
  dispatcher.startRun.mockResolvedValue(ok(undefined));
  return { deps: { runInTx: fakeRunInTx, runStore, dispatcher }, runStore, dispatcher };
}

describe("rearmGateWaiters", () => {
  it("reads the runs parked at a gate before the cutover row", async () => {
    const { deps, runStore } = setup([]);

    expect(await rearmGateWaiters(deps, bounds)).toEqual(ok(0));
    expect(runStore.listRunsAt).toHaveBeenCalledWith(expect.anything(), {
      status: "waiting_gate",
      createdBefore: cutoverAt,
    });
  });

  it("re-arms even when nothing was written before the row", async () => {
    // A parked gate's bound is the row, not the stop: it may have waited for days.
    const { deps, dispatcher } = setup([parked("run-1", [remindGate])]);

    expect(await rearmGateWaiters(deps, { stop: null, cutoverAt })).toEqual(ok(1));
    expect(dispatcher.startRun).toHaveBeenCalledTimes(1);
  });

  it("starts each gate's waiter directly, with the full timeout and reminders and the stage runner's event id", async () => {
    const proceed: Stage = {
      id: "sign-off",
      kind: "gate",
      instructions: "Happy?",
      gate: { timeout: "1d", onTimeout: { kind: "proceed" } },
    };
    const { deps, dispatcher } = setup([
      parked("run-1", [remindGate]),
      parked("run-2", [remindGate, proceed], "sign-off"),
    ]);

    expect(await rearmGateWaiters(deps, bounds)).toEqual(ok(2));
    expect(dispatcher.startRun.mock.calls).toEqual([
      [
        "pipeline-gate-waiter",
        expect.objectContaining({
          name: "pipeline/gate.pending",
          id: "pipeline-gate-pending-run-1:approve:0",
          data: {
            runId: "run-1",
            gateKey: "run-1:approve:0",
            conversationId: "conv-run-1",
            pipelineName: "issue-to-pr",
            stageId: "approve",
            prompt: "Approve the plan?",
            timeoutMs: 2 * 60 * 60 * 1000,
            onTimeout: { kind: "remind", maxReminders: 3, finalAction: "abort" },
          },
        }),
      ],
      [
        "pipeline-gate-waiter",
        expect.objectContaining({
          id: "pipeline-gate-pending-run-2:sign-off:0",
          data: expect.objectContaining({ timeoutMs: 86_400_000, onTimeout: { kind: "proceed" } }),
        }),
      ],
    ]);
  });

  it("starts the same waiters on a second run over the same rows", async () => {
    const { deps, dispatcher } = setup([parked("run-1", [remindGate])]);

    await rearmGateWaiters(deps, bounds);
    await rearmGateWaiters(deps, bounds);

    const [first, second] = dispatcher.startRun.mock.calls;
    expect(first).toEqual(second);
  });

  it("skips a run whose current stage is no gate of its definition", async () => {
    const agentic: Stage = { id: "build", kind: "agentic", instructions: "Build." };
    const { deps, dispatcher } = setup([
      parked("run-1", [agentic], "build"),
      parked("run-2", [remindGate], "gone"),
      parked("run-3", [remindGate]),
    ]);

    expect(await rearmGateWaiters(deps, bounds)).toEqual(ok(1));
    expect(dispatcher.startRun).toHaveBeenCalledExactlyOnceWith(
      "pipeline-gate-waiter",
      expect.objectContaining({ id: "pipeline-gate-pending-run-3:approve:0" }),
    );
  });

  it("stops at the first refused start and returns the dispatcher's error", async () => {
    const { deps, dispatcher } = setup([
      parked("run-1", [remindGate]),
      parked("run-2", [remindGate]),
    ]);
    const refusal = {
      kind: "invalid_event" as const,
      event: "pipeline/gate.pending",
      issues: "bad",
    };
    dispatcher.startRun.mockResolvedValueOnce(err(refusal));

    expect(await rearmGateWaiters(deps, bounds)).toEqual(err(refusal));
    expect(dispatcher.startRun).toHaveBeenCalledTimes(1);
  });

  describe("over the store", () => {
    let tx: Transactor;
    let close: () => Promise<void>;

    beforeAll(async () => {
      ({ tx, close } = await createTestDatabase());
    });

    afterAll(async () => {
      await close();
    });

    it("re-arms the gate of each run parked before the row, with the same ids on a rerun", async () => {
      const agentStore = new DrizzleAgentStore();
      const runStore = new DrizzlePipelineRunStore();
      const userId = (await tx((trx) => agentStore.createUser(trx))).id;
      const profile = await tx((trx) =>
        agentStore
          .createProfile(trx, {
            userId,
            name: "default",
            basePrompt: "p",
            model: "test-model",
            toolSet: [],
          })
          .then(expectOk),
      );
      const conversation = await tx((trx) =>
        agentStore.createConversation(trx, { userId, profileId: profile.id, isPrivate: true }),
      );
      const definition = await tx((trx) =>
        new DrizzlePipelineStore().insertDefinition(trx, {
          userId,
          name: "issue-to-pr",
          sourceText: "source",
          compiled: validPipelineDefinition(),
        }),
      );
      const openRun = (currentStage: string) =>
        tx((trx) =>
          runStore.createRun(trx, {
            definitionId: definition.id,
            conversationId: conversation.id,
            currentStage,
          }),
        );
      const parkedRun = await openRun("plan-gate");
      const runningRun = await openRun("gather-context");
      await tx((trx) => runStore.parkAtGate(trx, parkedRun.id));
      const dispatcher = mock<Pick<Dispatcher, "startRun">>();
      dispatcher.startRun.mockResolvedValue(ok(undefined));
      const deps = { runInTx: tx, runStore, dispatcher };
      const after = { stop: null, cutoverAt: new Date(Date.now() + 60_000) };

      await rearmGateWaiters(deps, after);
      await rearmGateWaiters(deps, after);
      // A row created after the cutover row is the major's own, never re-armed.
      expect(await rearmGateWaiters(deps, { stop: null, cutoverAt: new Date(0) })).toEqual(ok(0));

      const ids = dispatcher.startRun.mock.calls.map(([, event]) => event.id);
      const once = `pipeline-gate-pending-${parkedRun.id}:plan-gate:0`;
      expect(ids).toEqual([once, once]);
      expect(ids.join()).not.toContain(runningRun.id);
    });
  });
});
