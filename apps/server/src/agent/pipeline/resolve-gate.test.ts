import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { pipelineGateKey } from "../../temporal/events.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { assertKind, expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { DrizzleAgentStore } from "../store/index.js";
import { inspectFailedResolution, resolveGate } from "./resolve-gate.js";
import type { PipelineRunFailure } from "./run-failure.js";
import { DrizzlePipelineRunStore, DrizzlePipelineStore } from "./store/index.js";
import type { PipelineDefinition } from "./types.js";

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

const DEFINITION: PipelineDefinition = {
  name: "plan-then-build",
  trigger: { kind: "command", phrase: "plan then build" },
  stages: [
    { id: "draft", kind: "agentic", instructions: "Draft a plan.", output: { kind: "text" } },
    {
      id: "approve",
      kind: "gate",
      instructions: "Approve the plan?",
      gate: { timeout: "1d", onTimeout: { kind: "abort" } },
    },
    { id: "build", kind: "agentic", instructions: "Build it." },
    {
      id: "sign-off",
      kind: "gate",
      instructions: "Happy with it?",
      gate: { timeout: "1d", onTimeout: { kind: "proceed" } },
    },
  ],
};

/** The gates of {@link DEFINITION}, by position. */
const GATE_INDEX = { approve: 1, "sign-off": 3 } as const;

/** A run parked at `waiting_gate` on `stage`, at waiter 0. */
async function parkedRun(stage: "approve" | "sign-off") {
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
  const def = await tx((trx) =>
    defStore.insertDefinition(trx, {
      userId,
      name: DEFINITION.name,
      sourceText: "source",
      compiled: DEFINITION,
    }),
  );
  const run = await tx((trx) =>
    runStore.createRun(trx, {
      definitionId: def.id,
      conversationId: conversation.id,
      stage: { id: stage, index: GATE_INDEX[stage] },
      originTurnId: null,
    }),
  );
  await tx((trx) =>
    runStore.parkAtGate(trx, { runId: run.id, stageIndex: GATE_INDEX[stage], iteration: 0 }),
  );
  return {
    runId: run.id,
    conversationId: conversation.id,
    gateKey: pipelineGateKey(run.id, GATE_INDEX[stage], 0),
  };
}

const owedEvents = new DrizzleOwedEventStore();
const deps = () => ({ runInTx: tx, runStore, owedEvents });

/** Every owed event, oldest first. */
async function owed(): Promise<Array<{ eventId: string; data: unknown }>> {
  const rows = await tx((trx) => owedEvents.listDue(trx, { afterId: null, limit: 100 }));
  return rows.map((due) => {
    assertKind(due, "parsed");
    return { eventId: due.row.eventId, data: due.row.event.data };
  });
}

/** Move a parked run to its next waiter, as a resume does. */
const resume = (runId: string) =>
  tx((trx) => runStore.nextGateWaiter(trx, { runId, stageIndex: 1, iteration: 0, waiter: 0 }));

describe("resolveGate", () => {
  it("approval advances a mid-pipeline gate to the next stage, whose event it owes", async () => {
    const { runId, conversationId, gateKey } = await parkedRun("approve");

    const outcome = await resolveGate(deps(), {
      runId,
      gateKey,
      decision: "approved",
      waiter: null,
      resolverRunId: "r-1",
    });

    expect(outcome).toEqual({ kind: "advanced", stageIndex: 2, iteration: 0 });
    expect(await tx((trx) => runStore.getRun(trx, runId))).toMatchObject({
      status: "running",
      currentStage: "build",
      stageIndex: 2,
      stagePhase: "none",
      stageCheckpoint: null,
    });
    expect(await owed()).toEqual([
      { eventId: `pipeline-gate-settled-${gateKey}:w0`, data: { gateKey, waiter: 0 } },
      {
        eventId: `pipeline-stage-due-${runId}-2-0`,
        data: { runId, conversationId, stageIndex: 2, iteration: 0 },
      },
    ]);
  });

  it("a proceeding timeout on the final gate completes the run", async () => {
    const { runId, gateKey } = await parkedRun("sign-off");

    const outcome = await resolveGate(deps(), {
      runId,
      gateKey,
      decision: "timeout_proceed",
      waiter: 0,
      resolverRunId: "r-1",
    });

    expect(outcome).toEqual({ kind: "completed" });
    expect(await tx((trx) => runStore.getRun(trx, runId))).toMatchObject({
      status: "completed",
      currentStage: "sign-off",
      stagePhase: "none",
      stageCheckpoint: null,
    });
    expect((await owed()).map((e) => e.eventId)).toEqual([`pipeline-gate-settled-${gateKey}:w0`]);
  });

  it.each([
    ["cancelled", "cancelled_by_user"],
    ["timeout_abort", "gate_timeout"],
  ] as const)("%s cancels the run with its reason", async (decision, reason) => {
    const { runId, gateKey } = await parkedRun("approve");

    const outcome = await resolveGate(deps(), {
      runId,
      gateKey,
      decision,
      waiter: decision === "cancelled" ? null : 0,
      resolverRunId: "r-1",
    });

    expect(outcome).toEqual({ kind: "cancelled" });
    expect(await tx((trx) => runStore.getRun(trx, runId))).toMatchObject({
      status: "cancelled",
      failureReason: reason,
      failureDetail: null,
      stagePhase: "none",
      stageCheckpoint: null,
    });
    expect((await owed()).map((e) => e.eventId)).toEqual([`pipeline-gate-settled-${gateKey}:w0`]);
  });

  it("the second of two racing resolutions is stale and changes nothing", async () => {
    const { runId, gateKey } = await parkedRun("approve");

    const first = await resolveGate(deps(), {
      runId,
      gateKey,
      decision: "approved",
      waiter: null,
      resolverRunId: "r-1",
    });
    const second = await resolveGate(deps(), {
      runId,
      gateKey,
      decision: "timeout_abort",
      waiter: 0,
      resolverRunId: "r-2",
    });

    expect(first.kind).toBe("advanced");
    // The loser reports where the run actually is, so the caller can tell a
    // same-effect resolution from one that lost.
    expect(second).toEqual({
      kind: "stale",
      status: "running",
      stageIndex: 2,
      iteration: 0,
      gateStageIndex: 1,
      gateIteration: 0,
      nextStageIndex: 2,
      pastGate: true,
      appliedByThis: false,
    });
    // The late abort must not cancel the run the approval already advanced.
    expect(await tx((trx) => runStore.getRun(trx, runId))).toMatchObject({
      status: "running",
      currentStage: "build",
    });
  });

  it("a resolution naming a different gate than the run is parked on is stale", async () => {
    const { runId } = await parkedRun("sign-off");

    const outcome = await resolveGate(deps(), {
      runId,
      gateKey: pipelineGateKey(runId, 1, 0),
      decision: "cancelled",
      waiter: null,
      resolverRunId: "r-1",
    });

    expect(outcome).toMatchObject({
      kind: "stale",
      status: "waiting_gate",
      stageIndex: 3,
      gateStageIndex: 1,
      pastGate: true,
      appliedByThis: false,
    });
    expect((await tx((trx) => runStore.getRun(trx, runId)))?.status).toBe("waiting_gate");
  });

  describe("with the gate resumed onto waiter 1", () => {
    async function resumed() {
      const parked = await parkedRun("approve");
      await resume(parked.runId);
      return parked;
    }
    const timeout = (gate: { runId: string; gateKey: string }, waiter: number) =>
      resolveGate(deps(), {
        ...gate,
        decision: "timeout_proceed",
        waiter,
        resolverRunId: `r-w${waiter}`,
      });

    it("waiter 0's late timeout is stale, and leaves the run parked", async () => {
      const gate = await resumed();

      expect(await timeout(gate, 0)).toMatchObject({
        kind: "stale",
        status: "waiting_gate",
        stageIndex: 1,
        pastGate: false,
        appliedByThis: false,
      });
      expect((await tx((trx) => runStore.getRun(trx, gate.runId)))?.status).toBe("waiting_gate");
      expect(await owed()).toEqual([]);
    });

    it("waiter 1's timeout applies, and settles waiter 1", async () => {
      const gate = await resumed();

      expect(await timeout(gate, 1)).toMatchObject({ kind: "advanced" });
      expect((await owed()).map((e) => e.eventId)).toEqual([
        `pipeline-gate-settled-${gate.gateKey}:w1`,
        `pipeline-stage-due-${gate.runId}-2-0`,
      ]);
    });

    it("a tap applies, and settles the waiter it found", async () => {
      const gate = await resumed();

      expect(
        await resolveGate(deps(), {
          ...gate,
          decision: "cancelled",
          waiter: null,
          resolverRunId: "r-tap",
        }),
      ).toEqual({ kind: "cancelled" });
      expect((await owed()).map((e) => e.eventId)).toEqual([
        `pipeline-gate-settled-${gate.gateKey}:w1`,
      ]);
    });
  });

  it("owes nothing when the resolution doesn't commit", async () => {
    const { runId, gateKey } = await parkedRun("approve");
    const failing = Object.assign(new DrizzlePipelineRunStore(), {
      advanceStage: async () => {
        throw new TypeError("connection terminated");
      },
    });

    await expect(
      resolveGate(
        { ...deps(), runStore: failing },
        { runId, gateKey, decision: "approved", waiter: null, resolverRunId: "r-1" },
      ),
    ).rejects.toThrow("connection terminated");
    expect((await tx((trx) => runStore.getRun(trx, runId)))?.status).toBe("waiting_gate");
    expect(await owed()).toEqual([]);
  });

  it("a run that is not parked is stale", async () => {
    const { runId, gateKey } = await parkedRun("approve");
    // No store path moves a parked run back to `running` on the same gate.
    await db.execute(
      sql`UPDATE pipeline_runs SET status = 'running', stage_phase = 'none', stage_checkpoint = NULL WHERE id = ${runId}`,
    );

    expect(
      await resolveGate(deps(), {
        runId,
        gateKey,
        decision: "approved",
        waiter: null,
        resolverRunId: "r-1",
      }),
    ).toMatchObject({
      kind: "stale",
      status: "running",
      stageIndex: 1,
      pastGate: false,
    });
  });

  it("a cancelled run reports it has not moved past the gate", async () => {
    const { runId, gateKey } = await parkedRun("approve");
    await resolveGate(deps(), {
      runId,
      gateKey,
      decision: "cancelled",
      waiter: null,
      resolverRunId: "r-1",
    });

    expect(
      await resolveGate(deps(), {
        runId,
        gateKey,
        decision: "approved",
        waiter: null,
        resolverRunId: "r-1",
      }),
    ).toMatchObject({
      kind: "stale",
      status: "cancelled",
      stageIndex: 1,
      pastGate: false,
    });
  });

  it("a completed run on its final gate reports it has moved past it", async () => {
    const { runId, gateKey } = await parkedRun("sign-off");
    await resolveGate(deps(), {
      runId,
      gateKey,
      decision: "approved",
      waiter: null,
      resolverRunId: "r-1",
    });

    expect(
      await resolveGate(deps(), {
        runId,
        gateKey,
        decision: "timeout_proceed",
        waiter: 0,
        resolverRunId: "r-1",
      }),
    ).toMatchObject({ kind: "stale", status: "completed", nextStageIndex: null, pastGate: true });
  });

  it("a run that failed on a later stage still counts as past the gate", async () => {
    const { runId, gateKey } = await parkedRun("approve");
    await resolveGate(deps(), {
      runId,
      gateKey,
      decision: "approved",
      waiter: null,
      resolverRunId: "r-1",
    });
    await tx((trx) => runStore.failRun(trx, runId, { reason: "stage_error", detail: "Error" }));

    expect(
      await resolveGate(deps(), {
        runId,
        gateKey,
        decision: "approved",
        waiter: null,
        resolverRunId: "r-1",
      }),
    ).toMatchObject({
      kind: "stale",
      status: "failed",
      stageIndex: 2,
      pastGate: true,
    });
  });

  it("records the claim on the run in the same transaction as the flip", async () => {
    const { runId, gateKey } = await parkedRun("approve");

    await resolveGate(deps(), {
      runId,
      gateKey,
      decision: "approved",
      waiter: null,
      resolverRunId: "r-1",
    });

    expect((await tx((trx) => runStore.getRun(trx, runId)))?.gateResolution).toEqual({
      gateKey,
      resolverRunId: "r-1",
    });
  });

  it.each([
    ["approve", "approved", "running"],
    ["sign-off", "approved", "completed"],
    ["approve", "cancelled", "cancelled"],
  ] as const)(
    "a resolution re-run after its own commit at %s (%s) knows it was the one applied",
    async (stage, decision, status) => {
      const { runId, gateKey } = await parkedRun(stage);
      await resolveGate(deps(), { runId, gateKey, decision, waiter: null, resolverRunId: "r-1" });

      // Same function run, so the same resolver run id: the step re-ran.
      const again = await resolveGate(deps(), {
        runId,
        gateKey,
        decision,
        waiter: null,
        resolverRunId: "r-1",
      });

      expect(again).toMatchObject({ kind: "stale", status, appliedByThis: true });
    },
  );

  it("a resolution for an earlier gate isn't credited with a later gate's claim", async () => {
    const { runId, gateKey } = await parkedRun("approve");
    await resolveGate(deps(), {
      runId,
      gateKey,
      decision: "approved",
      waiter: null,
      resolverRunId: "r-1",
    });
    await tx((trx) =>
      runStore.advanceStage(trx, {
        runId,
        from: { id: "build", index: 2 },
        output: null,
        to: { id: "sign-off", index: 3 },
      }),
    );
    await tx((trx) => runStore.parkAtGate(trx, { runId, stageIndex: 3, iteration: 0 }));
    await resolveGate(deps(), {
      runId,
      gateKey: pipelineGateKey(runId, 3, 0),
      decision: "approved",
      waiter: null,
      resolverRunId: "r-1",
    });

    expect(
      await resolveGate(deps(), {
        runId,
        gateKey,
        decision: "approved",
        waiter: null,
        resolverRunId: "r-1",
      }),
    ).toMatchObject({ kind: "stale", status: "completed", appliedByThis: false });
  });

  it("an unknown run is not_found", async () => {
    const runId = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
    expect(
      await resolveGate(deps(), {
        runId,
        gateKey: pipelineGateKey(runId, 1, 0),
        decision: "approved",
        waiter: null,
        resolverRunId: "r-1",
      }),
    ).toEqual({ kind: "not_found" });
  });
});

describe("inspectFailedResolution", () => {
  const REASON: PipelineRunFailure = { reason: "gate_resolution_error", detail: "TypeError" };
  const TIMEOUT = { waiter: 0, failureType: "TypeError" };
  const BUILD_FAILED: PipelineRunFailure = { reason: "stage_error", detail: "Error" };

  it("reports a run still parked on the gate, without claiming or failing it", async () => {
    const { runId, gateKey } = await parkedRun("approve");

    expect(
      await inspectFailedResolution(deps(), {
        runId,
        gateKey,
        resolverRunId: "r-1",
        timeout: null,
      }),
    ).toEqual({ kind: "parked" });
    expect(await tx((trx) => runStore.getRun(trx, runId))).toMatchObject({
      status: "waiting_gate",
      gateResolution: null,
    });
  });

  it("fails a run still parked on the gate when asked, in the same transaction as the check", async () => {
    const { runId, gateKey } = await parkedRun("approve");

    expect(
      await inspectFailedResolution(deps(), {
        runId,
        gateKey,
        resolverRunId: "r-1",
        timeout: TIMEOUT,
      }),
    ).toEqual({ kind: "failed" });
    expect(await tx((trx) => runStore.getRun(trx, runId))).toMatchObject({
      status: "failed",
      failureReason: "gate_resolution_error",
      failureDetail: "TypeError",
    });
  });

  it("reports a run it already failed as failed when the check re-runs after its commit", async () => {
    // The failure commits inside a step; if the step's result is lost, the
    // re-run finds the run failed with this reason and must still say so,
    // or the "run stopped" notice is never sent.
    const { runId, gateKey } = await parkedRun("approve");
    const args = { runId, gateKey, resolverRunId: "r-1", timeout: TIMEOUT };
    await inspectFailedResolution(deps(), args);

    expect(await inspectFailedResolution(deps(), args)).toEqual({ kind: "failed" });
  });

  describe("with the gate resumed onto waiter 1", () => {
    it("leaves the run to waiter 1 when waiter 0's timeout failed", async () => {
      const { runId, gateKey } = await parkedRun("approve");
      await resume(runId);

      expect(
        await inspectFailedResolution(deps(), {
          runId,
          gateKey,
          resolverRunId: "r-1",
          timeout: TIMEOUT,
        }),
      ).toMatchObject({ kind: "stale", status: "waiting_gate", stageIndex: 1, pastGate: false });
      expect(await tx((trx) => runStore.getRun(trx, runId))).toMatchObject({
        status: "waiting_gate",
        stageCheckpoint: { waiter: 1 },
      });
    });

    it("doesn't claim the failure waiter 1's check committed", async () => {
      const { runId, gateKey } = await parkedRun("approve");
      await resume(runId);
      const args = { runId, gateKey, resolverRunId: "r-1" };
      const own = { waiter: 1, failureType: null };

      expect(await inspectFailedResolution(deps(), { ...args, timeout: own })).toEqual({
        kind: "failed",
      });
      expect(await inspectFailedResolution(deps(), { ...args, timeout: own })).toEqual({
        kind: "failed",
      });
      expect(await inspectFailedResolution(deps(), { ...args, timeout: TIMEOUT })).toMatchObject({
        kind: "stale",
        status: "failed",
      });
    });

    it("reads a failed tap's gate as parked", async () => {
      const { runId, gateKey } = await parkedRun("approve");
      await resume(runId);

      expect(
        await inspectFailedResolution(deps(), {
          runId,
          gateKey,
          resolverRunId: "r-1",
          timeout: null,
        }),
      ).toEqual({ kind: "parked" });
    });
  });

  it("recognises its own failure by its reason, not its detail", async () => {
    // Recognition is by reason, cursor and waiter; the detail's wording plays no part.
    const { runId, gateKey } = await parkedRun("approve");
    await tx((trx) =>
      runStore.failRun(trx, runId, { reason: "gate_resolution_error", detail: "RangeError" }),
    );

    expect(
      await inspectFailedResolution(deps(), {
        runId,
        gateKey,
        resolverRunId: "r-1",
        timeout: TIMEOUT,
      }),
    ).toEqual({ kind: "failed" });
  });

  it("doesn't claim a failure another gate's check committed", async () => {
    const { runId } = await parkedRun("sign-off");
    await tx((trx) => runStore.failRun(trx, runId, REASON));

    expect(
      await inspectFailedResolution(deps(), {
        runId,
        gateKey: pipelineGateKey(runId, 1, 0),
        resolverRunId: "r-1",
        timeout: TIMEOUT,
      }),
    ).toMatchObject({ kind: "stale", status: "failed", stageIndex: 3 });
  });

  it("doesn't claim a run failed for another reason", async () => {
    const { runId, gateKey } = await parkedRun("approve");
    await tx((trx) => runStore.failRun(trx, runId, BUILD_FAILED));

    expect(
      await inspectFailedResolution(deps(), {
        runId,
        gateKey,
        resolverRunId: "r-1",
        timeout: TIMEOUT,
      }),
    ).toMatchObject({ kind: "stale", status: "failed" });
  });

  it("leaves a run that moved on alone even when asked to fail a parked one", async () => {
    const { runId, gateKey } = await parkedRun("approve");
    await resolveGate(deps(), {
      runId,
      gateKey,
      decision: "approved",
      waiter: null,
      resolverRunId: "r-tap",
    });

    expect(
      await inspectFailedResolution(deps(), {
        runId,
        gateKey,
        resolverRunId: "r-timeout",
        timeout: TIMEOUT,
      }),
    ).toMatchObject({
      kind: "stale",
      status: "running",
      stageIndex: 2,
      appliedByThis: false,
    });
    expect((await tx((trx) => runStore.getRun(trx, runId)))?.status).toBe("running");
  });

  it("reports where a resolved run is and that the claim is this resolver's", async () => {
    const { runId, gateKey } = await parkedRun("approve");
    await resolveGate(deps(), {
      runId,
      gateKey,
      decision: "approved",
      waiter: null,
      resolverRunId: "r-1",
    });

    expect(
      await inspectFailedResolution(deps(), {
        runId,
        gateKey,
        resolverRunId: "r-1",
        timeout: null,
      }),
    ).toMatchObject({
      kind: "stale",
      status: "running",
      stageIndex: 2,
      pastGate: true,
      appliedByThis: true,
    });
  });

  it("reports a run parked on a different gate as stale, and doesn't fail it", async () => {
    const { runId } = await parkedRun("sign-off");

    expect(
      await inspectFailedResolution(deps(), {
        runId,
        gateKey: pipelineGateKey(runId, 1, 0),
        resolverRunId: "r-1",
        timeout: TIMEOUT,
      }),
    ).toMatchObject({ kind: "stale", status: "waiting_gate", stageIndex: 3 });
    expect((await tx((trx) => runStore.getRun(trx, runId)))?.status).toBe("waiting_gate");
  });

  it("reports an unknown run as not_found", async () => {
    const runId = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
    expect(
      await inspectFailedResolution(deps(), {
        runId,
        gateKey: pipelineGateKey(runId, 1, 0),
        resolverRunId: "r-1",
        timeout: TIMEOUT,
      }),
    ).toEqual({ kind: "not_found" });
  });
});
