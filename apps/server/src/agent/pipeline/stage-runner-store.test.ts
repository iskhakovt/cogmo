/**
 * The stage runner wired to the real PGlite run store. The mock-based tests in
 * `stage-runner.test.ts` pin how the runner branches on each store outcome;
 * these pin what the run ends up as: a run that parked or moved past the
 * failed stage stays healthy, a re-run after the failure committed still tells
 * the conversation, and a park repeated late parks nothing.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import type { EventPublisher } from "../../inngest/durable.js";
import { expectOk } from "../../test/assertions.js";
import { directStep, invokeInngestFn, invokeInngestOnFailure } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { DrizzleAgentStore } from "../store/index.js";
import { createPipelineStageRunner } from "./stage-runner.js";
import {
  DrizzlePipelineRunStore,
  DrizzlePipelineStore,
  type StagePosition,
} from "./store/index.js";
import { GATHER, IMPLEMENT, PLAN_GATE, validPipelineDefinition } from "./test-fixtures.js";

type FailureCtx = {
  event: { data: { event: { data: { runId: string; stageIndex: number; iteration: number } } } };
  error: Error;
  step: { run: (id: string, fn: () => Promise<unknown>) => Promise<unknown> };
};

describe("createPipelineStageRunner against the run store", () => {
  let db: Database;
  let tx: Transactor;
  let close: () => Promise<void>;
  const runStore = new DrizzlePipelineRunStore();
  const defStore = new DrizzlePipelineStore();
  const agentStore = new DrizzleAgentStore();

  beforeAll(async () => {
    ({ db, tx, close } = await createTestDatabase());
  });
  afterEach(async () => {
    await truncateAll(db);
  });
  afterAll(async () => {
    await close();
  });

  /** A run sitting on `stage`, with the runner wired to the real store. */
  async function seeded(stage: StagePosition = GATHER) {
    const userId = (await tx((trx) => agentStore.createUser(trx))).id;
    const profile = await tx((trx) =>
      agentStore
        .createProfile(trx, { userId, name: "default", basePrompt: "p", model: "m", toolSet: [] })
        .then(expectOk),
    );
    const conversation = await tx((trx) =>
      agentStore.createConversation(trx, { userId, profileId: profile.id, isPrivate: true }),
    );
    const def = await tx((trx) =>
      defStore.insertDefinition(trx, {
        userId,
        name: "issue-to-pr",
        sourceText: "s",
        compiled: validPipelineDefinition(),
      }),
    );
    const run = await tx((trx) =>
      runStore.createRun(trx, {
        definitionId: def.id,
        conversationId: conversation.id,
        stage,
        originTurnId: null,
      }),
    );
    const notifyConversation = vi.fn().mockResolvedValue(undefined);
    const fn = createPipelineStageRunner({
      runInTx: tx,
      runStore,
      turnStore: agentStore,
      deliveryRouter: { notifyConversation },
      publisher: mock<EventPublisher>(),
      executeAgenticStage: vi.fn(),
    });
    const failStage = () =>
      invokeInngestOnFailure<FailureCtx>(fn, {
        event: {
          data: { event: { data: { runId: run.id, stageIndex: stage.index, iteration: 0 } } },
        },
        error: new TypeError("boom"),
        step: { run: (_id, body) => body() },
      });
    return { run, fn, notifyConversation, failStage };
  }

  it("onFailure leaves a run that has already advanced past the failed stage running", async () => {
    const { run, notifyConversation, failStage } = await seeded();
    await tx((trx) =>
      runStore.advanceStage(trx, {
        runId: run.id,
        from: GATHER,
        output: null,
        to: PLAN_GATE,
      }),
    );

    await failStage();

    expect(await tx((trx) => runStore.getRun(trx, run.id))).toMatchObject({
      status: "running",
      currentStage: "plan-gate",
      failureReason: null,
    });
    expect(notifyConversation).not.toHaveBeenCalled();
  });

  it.each([
    ["on its first waiter", 0],
    ["resumed onto another waiter", 1],
  ])("onFailure leaves a run its job parked, %s, parked", async (_label, resumes) => {
    const { run, notifyConversation, failStage } = await seeded(PLAN_GATE);
    await tx((trx) =>
      runStore.parkAtGate(trx, { runId: run.id, stageIndex: PLAN_GATE.index, iteration: 0 }),
    );
    for (let waiter = 0; waiter < resumes; waiter++) {
      const cursor = { runId: run.id, stageIndex: PLAN_GATE.index, iteration: 0, waiter };
      await tx((trx) => runStore.nextGateWaiter(trx, cursor));
    }

    await failStage();

    expect(await tx((trx) => runStore.getRun(trx, run.id))).toMatchObject({
      status: "waiting_gate",
      stageCheckpoint: { waiter: resumes },
      failureReason: null,
    });
    expect(notifyConversation).not.toHaveBeenCalled();
  });

  it("a park repeated once the run has moved on parks nothing", async () => {
    const { run, fn } = await seeded(PLAN_GATE);
    const loadedAtTheGate = {
      found: true,
      status: "running",
      stageIndex: PLAN_GATE.index,
      iteration: 0,
      conversationId: run.conversationId,
      stageOutputs: {},
      compiled: validPipelineDefinition(),
      originConversationId: null,
    };
    await tx((trx) =>
      runStore.advanceStage(trx, { runId: run.id, from: PLAN_GATE, output: null, to: IMPLEMENT }),
    );

    const result = await invokeInngestFn(fn, {
      event: { data: { runId: run.id, stageIndex: PLAN_GATE.index, iteration: 0 } },
      runId: "inngest-1",
      step: directStep({ "load-run": loadedAtTheGate }, null),
    });

    expect(result).toEqual({ status: "skipped", reason: "stale" });
    expect(await tx((trx) => runStore.getRun(trx, run.id))).toMatchObject({
      status: "running",
      currentStage: "implement",
    });
  });

  it("onFailure re-run after its own failure committed still tells the conversation", async () => {
    const { run, notifyConversation, failStage } = await seeded();

    await failStage();
    await failStage();

    expect(notifyConversation).toHaveBeenCalledTimes(2);
    expect(await tx((trx) => runStore.getRun(trx, run.id))).toMatchObject({
      status: "failed",
      failureReason: "stage_error",
      failureDetail: "TypeError",
    });
  });
});
