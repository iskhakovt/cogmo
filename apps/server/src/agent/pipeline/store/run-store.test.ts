import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../../db/index.js";
import { pipelineGateKey } from "../../../inngest/events.js";
import { expectOk, expectPgError } from "../../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../../test/pglite.js";
import { DrizzleAgentStore } from "../../store/index.js";
import type { PipelineRunCancellation, PipelineRunFailure } from "../run-failure.js";
import type { StageArtifact } from "../run-types.js";
import { GATHER, IMPLEMENT, PLAN_GATE, validPipelineDefinition } from "../test-fixtures.js";
import { DrizzlePipelineRunStore, DrizzlePipelineStore, type StagePosition } from "./index.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let runStore: DrizzlePipelineRunStore;
let defStore: DrizzlePipelineStore;
let agentStore: DrizzleAgentStore;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  runStore = new DrizzlePipelineRunStore();
  defStore = new DrizzlePipelineStore();
  agentStore = new DrizzleAgentStore();
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

/** Insert a user + profile + conversation + definition — everything a run needs. */
async function seedDefinitionAndConversation() {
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
      name: "issue-to-pr",
      sourceText: "on command, gather context, gate, implement",
      compiled: validPipelineDefinition(),
    }),
  );
  return { userId, conversationId: conversation.id, definitionId: def.id };
}

/** Seed a definition and conversation, then open a run on `stage`. */
async function seedRun(stage: StagePosition = GATHER) {
  const seeded = await seedDefinitionAndConversation();
  const run = await tx((trx) =>
    runStore.createRun(trx, {
      definitionId: seeded.definitionId,
      conversationId: seeded.conversationId,
      stage,
      originTurnId: null,
    }),
  );
  return { ...seeded, run };
}

/** The cursor `run` was opened on. */
function at(run: { id: string; stageIndex: number }) {
  return { runId: run.id, stageIndex: run.stageIndex, iteration: 0 };
}

const textArtifact: StageArtifact = { kind: "text", text: "gathered context" };
const STAGE_THREW: PipelineRunFailure = { reason: "stage_error", detail: "TypeError" };
const USER_CANCELLED: PipelineRunCancellation = { reason: "cancelled_by_user", detail: null };

describe("DrizzlePipelineRunStore", () => {
  it("createRun opens a running run at iteration 0 with no outputs", async () => {
    const { run, conversationId, definitionId } = await seedRun();
    expect(run.status).toBe("running");
    expect(run.iteration).toBe(0);
    expect(run.stageOutputs).toEqual({});
    expect(run.currentStage).toBe("gather-context");
    expect(run).toMatchObject({ stageIndex: 0, stagePhase: "none", stageCheckpoint: null });
    expect(run.originTurnId).toBeNull();
    expect(run.conversationId).toBe(conversationId);
    expect(run.definitionId).toBe(definitionId);
    expect(run.failureReason).toBeNull();
    expect(run.failureDetail).toBeNull();
  });

  it("getRun round-trips stage outputs through jsonbZod", async () => {
    const { run } = await seedRun();
    await tx((trx) =>
      runStore.advanceStage(trx, {
        runId: run.id,
        from: GATHER,
        output: textArtifact,
        to: PLAN_GATE,
      }),
    );
    const fetched = await tx((trx) => runStore.getRun(trx, run.id));
    expect(fetched?.stageOutputs).toEqual({ "gather-context": textArtifact });
    expect(fetched?.currentStage).toBe("plan-gate");
  });

  describe("parkAtGate", () => {
    it("parks a run that has moved past its cursor nowhere", async () => {
      const { run } = await seedRun(PLAN_GATE);
      await tx((trx) =>
        runStore.advanceStage(trx, { runId: run.id, from: PLAN_GATE, output: null, to: IMPLEMENT }),
      );

      expect(await tx((trx) => runStore.parkAtGate(trx, at(run)))).toEqual({
        kind: "stale",
        status: "running",
        stageIndex: 2,
        iteration: 0,
      });
      expect(await tx((trx) => runStore.getRun(trx, run.id))).toMatchObject({
        status: "running",
        stagePhase: "none",
      });
    });

    it("flips running → waiting_gate, phase gate at waiter 0", async () => {
      const { run } = await seedRun();
      const result = await tx((trx) => runStore.parkAtGate(trx, at(run)));
      expect(result).toEqual({ kind: "transitioned" });
      expect(await tx((trx) => runStore.getRun(trx, run.id))).toMatchObject({
        status: "waiting_gate",
        stagePhase: "gate",
        stageCheckpoint: { kind: "gate", stageIndex: 0, iteration: 0, waiter: 0 },
      });
    });

    it("is stale, with the cursor, for a run already parked", async () => {
      const { run } = await seedRun();
      await tx((trx) => runStore.parkAtGate(trx, at(run)));
      const result = await tx((trx) => runStore.parkAtGate(trx, at(run)));
      expect(result).toEqual({
        kind: "stale",
        status: "waiting_gate",
        stageIndex: 0,
        iteration: 0,
      });
    });

    it("reports not_found for an unknown run", async () => {
      const result = await tx((trx) =>
        runStore.parkAtGate(trx, at({ id: randomUUID(), stageIndex: 0 })),
      );
      expect(result).toEqual({ kind: "not_found" });
    });

    it("refuses a terminal run", async () => {
      const { run } = await seedRun();
      await tx((trx) => runStore.cancelRunIfActive(trx, run.id, USER_CANCELLED));
      const result = await tx((trx) => runStore.parkAtGate(trx, at(run)));
      expect(result).toMatchObject({ kind: "stale", status: "cancelled", iteration: 0 });
      expect((await tx((trx) => runStore.getRun(trx, run.id)))?.status).toBe("cancelled");
    });
  });

  describe("listRunsParkedAtGate", () => {
    it("lists the runs parked at a gate created before the bound, oldest first, with their definitions", async () => {
      const older = await seedRun(PLAN_GATE);
      const newer = await seedRun(PLAN_GATE);
      const running = await seedRun();
      const late = await seedRun(PLAN_GATE);
      for (const { run } of [older, newer, late]) {
        await tx((trx) => runStore.parkAtGate(trx, at(run)));
      }
      const createdAt = (id: string, at: string) =>
        db.execute(sql`UPDATE pipeline_runs SET created_at = ${at}::timestamptz WHERE id = ${id}`);
      await createdAt(older.run.id, "2026-12-08T10:00:00Z");
      await createdAt(newer.run.id, "2026-12-08T11:00:00Z");
      await createdAt(running.run.id, "2026-12-08T10:30:00Z");
      // At the bound: excluded.
      await createdAt(late.run.id, "2026-12-08T12:00:00Z");

      const listed = await tx((trx) =>
        runStore.listRunsParkedAtGate(trx, { createdBefore: new Date("2026-12-08T12:00:00Z") }),
      );

      expect(listed.map(({ run }) => run.id)).toEqual([older.run.id, newer.run.id]);
      expect(listed[0]?.definition.id).toBe(older.definitionId);
      expect(listed[0]?.definition.compiled.stages.map((s) => s.id)).toContain("plan-gate");
    });
  });

  describe("failRunAt", () => {
    const cursor = (runId: string) => ({ runId, stageIndex: 0, iteration: 0 });

    it("fails a run still running on the stage, and leaves the cursor", async () => {
      const { run, conversationId } = await seedRun();
      const result = await tx((trx) => runStore.failRunAt(trx, cursor(run.id), STAGE_THREW));
      expect(result).toEqual({ kind: "failed", conversationId, stageId: "gather-context" });
      expect(await tx((trx) => runStore.getRun(trx, run.id))).toMatchObject({
        status: "failed",
        currentStage: "gather-context",
        failureReason: "stage_error",
        failureDetail: "TypeError",
      });
    });

    it("leaves a run parked on the stage: the park outlives the job that committed it", async () => {
      const { run } = await seedRun(PLAN_GATE);
      await tx((trx) => runStore.parkAtGate(trx, at(run)));

      expect(await tx((trx) => runStore.failRunAt(trx, at(run), STAGE_THREW))).toEqual({
        kind: "stale",
        status: "waiting_gate",
        stageIndex: 1,
        iteration: 0,
      });
      expect((await tx((trx) => runStore.getRun(trx, run.id)))?.status).toBe("waiting_gate");
    });

    it("reports its own earlier commit as already_failed", async () => {
      const { run, conversationId } = await seedRun();
      await tx((trx) => runStore.failRunAt(trx, cursor(run.id), STAGE_THREW));
      const again = await tx((trx) =>
        runStore.failRunAt(trx, cursor(run.id), { reason: "stage_error", detail: "RangeError" }),
      );
      expect(again).toEqual({
        kind: "already_failed",
        conversationId,
        stageId: "gather-context",
      });
      expect((await tx((trx) => runStore.getRun(trx, run.id)))?.failureDetail).toBe("TypeError");
    });

    it("is stale once the run has moved past the stage", async () => {
      const { run } = await seedRun();
      await tx((trx) =>
        runStore.advanceStage(trx, {
          runId: run.id,
          from: GATHER,
          output: null,
          to: PLAN_GATE,
        }),
      );
      const result = await tx((trx) => runStore.failRunAt(trx, cursor(run.id), STAGE_THREW));
      expect(result).toEqual({
        kind: "stale",
        status: "running",
        stageIndex: 1,
        iteration: 0,
      });
      expect((await tx((trx) => runStore.getRun(trx, run.id)))?.status).toBe("running");
    });

    it("is stale for a run that ended on the stage some other way", async () => {
      const { run } = await seedRun();
      await tx((trx) => runStore.cancelRunIfActive(trx, run.id, USER_CANCELLED));
      expect(await tx((trx) => runStore.failRunAt(trx, cursor(run.id), STAGE_THREW))).toMatchObject(
        { kind: "stale", status: "cancelled" },
      );
      const { run: other } = await seedRun();
      await tx((trx) =>
        runStore.failRunAt(trx, cursor(other.id), { reason: "turn_truncated", detail: null }),
      );
      expect(
        await tx((trx) => runStore.failRunAt(trx, cursor(other.id), STAGE_THREW)),
      ).toMatchObject({ kind: "stale", status: "failed" });
    });

    it("reports not_found for an unknown run", async () => {
      expect(await tx((trx) => runStore.failRunAt(trx, cursor(randomUUID()), STAGE_THREW))).toEqual(
        { kind: "not_found" },
      );
    });
  });

  describe("nextGateWaiter", () => {
    const next = (runId: string, waiter: number, iteration = 0) =>
      tx((trx) =>
        runStore.nextGateWaiter(trx, { runId, stageIndex: PLAN_GATE.index, iteration, waiter }),
      );

    it("moves a parked run one waiter on from the one it is on", async () => {
      const { run } = await seedRun(PLAN_GATE);
      await tx((trx) => runStore.parkAtGate(trx, at(run)));

      expect(await next(run.id, 0)).toEqual({ kind: "moved", waiter: 1 });
      expect(await next(run.id, 1)).toEqual({ kind: "moved", waiter: 2 });
      expect(await tx((trx) => runStore.getRun(trx, run.id))).toMatchObject({
        status: "waiting_gate",
        stageCheckpoint: { kind: "gate", stageIndex: 1, iteration: 0, waiter: 2 },
      });
    });

    it("moves a run only from the waiter it is asked to", async () => {
      const { run } = await seedRun(PLAN_GATE);
      await tx((trx) => runStore.parkAtGate(trx, at(run)));

      expect(await next(run.id, 0)).toEqual({ kind: "moved", waiter: 1 });
      expect(await next(run.id, 0)).toEqual({ kind: "superseded", waiter: 1 });
    });

    it("leaves a run parked at another gate, whatever its waiter", async () => {
      const { run } = await seedRun(PLAN_GATE);
      await tx((trx) => runStore.parkAtGate(trx, at(run)));

      expect(await next(run.id, 0, 1)).toEqual({ kind: "gate_moved", stageIndex: 1, iteration: 0 });
      expect(await tx((trx) => runStore.getRun(trx, run.id))).toMatchObject({
        stageCheckpoint: { waiter: 0 },
      });
    });

    it("leaves a run that isn't parked, and reports one that doesn't exist", async () => {
      const { run } = await seedRun(PLAN_GATE);
      expect(await next(run.id, 0)).toEqual({ kind: "not_parked", status: "running" });
      expect(await next(randomUUID(), 0)).toEqual({ kind: "not_found" });
    });
  });

  describe("claimGate", () => {
    const claim = { gateKey: "k:plan-gate:0", resolverRunId: "inngest-run-1" };

    it("flips waiting_gate → running and records which resolution claimed the gate", async () => {
      const { run } = await seedRun();
      expect(run.gateResolution).toBeNull();
      await tx((trx) => runStore.parkAtGate(trx, at(run)));

      const result = await tx((trx) => runStore.claimGate(trx, run.id, claim));

      expect(result).toEqual({ kind: "transitioned" });
      const after = await tx((trx) => runStore.getRun(trx, run.id));
      expect(after?.status).toBe("running");
      expect(after?.gateResolution).toEqual(claim);
      expect(after).toMatchObject({ stagePhase: "none", stageCheckpoint: null });
    });

    it("is stale for a run that isn't parked, and leaves the recorded claim alone", async () => {
      const { run } = await seedRun();
      await tx((trx) => runStore.parkAtGate(trx, at(run)));
      await tx((trx) => runStore.claimGate(trx, run.id, claim));

      const second = await tx((trx) =>
        runStore.claimGate(trx, run.id, { ...claim, resolverRunId: "inngest-run-2" }),
      );

      expect(second).toEqual({
        kind: "stale",
        status: "running",
        stageIndex: 0,
        iteration: 0,
      });
      expect((await tx((trx) => runStore.getRun(trx, run.id)))?.gateResolution).toEqual(claim);
    });

    it("refuses a terminal run", async () => {
      const { run } = await seedRun();
      await tx((trx) => runStore.cancelRunIfActive(trx, run.id, USER_CANCELLED));
      expect(await tx((trx) => runStore.claimGate(trx, run.id, claim))).toMatchObject({
        kind: "stale",
        status: "cancelled",
      });
    });

    it("reports not_found for an unknown run", async () => {
      expect(await tx((trx) => runStore.claimGate(trx, randomUUID(), claim))).toEqual({
        kind: "not_found",
      });
    });
  });

  describe("advanceStage", () => {
    it("records the output and moves the cursor", async () => {
      const { run } = await seedRun();
      const result = await tx((trx) =>
        runStore.advanceStage(trx, {
          runId: run.id,
          from: GATHER,
          output: textArtifact,
          to: PLAN_GATE,
        }),
      );
      expect(result).toEqual({ kind: "advanced" });
      const after = await tx((trx) => runStore.getRun(trx, run.id));
      expect(after?.currentStage).toBe("plan-gate");
      expect(after?.status).toBe("running");
      expect(after?.stageOutputs).toEqual({ "gather-context": textArtifact });
    });

    it("merges new outputs alongside prior ones", async () => {
      const { run } = await seedRun();
      await tx((trx) =>
        runStore.advanceStage(trx, {
          runId: run.id,
          from: GATHER,
          output: textArtifact,
          to: PLAN_GATE,
        }),
      );
      const second: StageArtifact = { kind: "json", value: { approved: true } };
      await tx((trx) =>
        runStore.advanceStage(trx, {
          runId: run.id,
          from: PLAN_GATE,
          output: second,
          to: IMPLEMENT,
        }),
      );
      const after = await tx((trx) => runStore.getRun(trx, run.id));
      expect(after?.stageOutputs).toEqual({
        "gather-context": textArtifact,
        "plan-gate": second,
      });
    });

    it("writes no output key when the stage declares none", async () => {
      const { run } = await seedRun();
      const result = await tx((trx) =>
        runStore.advanceStage(trx, {
          runId: run.id,
          from: GATHER,
          output: null,
          to: PLAN_GATE,
        }),
      );
      expect(result).toEqual({ kind: "advanced" });
      expect((await tx((trx) => runStore.getRun(trx, run.id)))?.stageOutputs).toEqual({});
    });

    it("is idempotent — a retry from an already-advanced stage is stale", async () => {
      const { run } = await seedRun();
      await tx((trx) =>
        runStore.advanceStage(trx, {
          runId: run.id,
          from: GATHER,
          output: textArtifact,
          to: PLAN_GATE,
        }),
      );
      const replay = await tx((trx) =>
        runStore.advanceStage(trx, {
          runId: run.id,
          from: GATHER,
          output: textArtifact,
          to: PLAN_GATE,
        }),
      );
      expect(replay).toEqual({
        kind: "stale",
        status: "running",
        stageIndex: 1,
        iteration: 0,
      });
    });

    it("reports not_found for an unknown run", async () => {
      const result = await tx((trx) =>
        runStore.advanceStage(trx, {
          runId: randomUUID(),
          from: GATHER,
          output: null,
          to: PLAN_GATE,
        }),
      );
      expect(result).toEqual({ kind: "not_found" });
    });

    it("refuses to move a run parked on the stage — a resolution claims the gate first", async () => {
      const { run } = await seedRun(PLAN_GATE);
      await tx((trx) => runStore.parkAtGate(trx, at(run)));
      const result = await tx((trx) =>
        runStore.advanceStage(trx, {
          runId: run.id,
          from: PLAN_GATE,
          output: null,
          to: IMPLEMENT,
        }),
      );
      expect(result).toEqual({
        kind: "stale",
        status: "waiting_gate",
        stageIndex: 1,
        iteration: 0,
      });
      expect((await tx((trx) => runStore.getRun(trx, run.id)))?.currentStage).toBe("plan-gate");
    });

    it("refuses to resurrect a terminal run whose cursor still matches fromStage", async () => {
      const { run } = await seedRun();
      // fail/cancel leave current_stage untouched, so a replayed stage.due for
      // the same stage must not advance the now-terminal run.
      await tx((trx) => runStore.cancelRunIfActive(trx, run.id, USER_CANCELLED));
      const result = await tx((trx) =>
        runStore.advanceStage(trx, {
          runId: run.id,
          from: GATHER,
          output: textArtifact,
          to: PLAN_GATE,
        }),
      );
      expect(result).toMatchObject({ kind: "stale", stageIndex: 0, iteration: 0 });
      const after = await tx((trx) => runStore.getRun(trx, run.id));
      expect(after?.status).toBe("cancelled");
      expect(after?.stageOutputs).toEqual({});
    });
  });

  describe("completeRun", () => {
    it("records the final output and marks the run completed, cursor unchanged", async () => {
      const { run } = await seedRun(IMPLEMENT);
      const final: StageArtifact = { kind: "text", text: "done" };
      const result = await tx((trx) =>
        runStore.completeRun(trx, { runId: run.id, from: IMPLEMENT, output: final }),
      );
      expect(result).toEqual({ kind: "advanced" });
      const after = await tx((trx) => runStore.getRun(trx, run.id));
      expect(after?.status).toBe("completed");
      expect(after?.currentStage).toBe("implement");
      expect(after?.stageOutputs).toEqual({ implement: final });
    });

    it("is stale when the run already moved off the stage", async () => {
      const { run } = await seedRun(IMPLEMENT);
      const result = await tx((trx) =>
        runStore.completeRun(trx, { runId: run.id, from: GATHER, output: null }),
      );
      expect(result).toEqual({
        kind: "stale",
        status: "running",
        stageIndex: 2,
        iteration: 0,
      });
    });
  });

  describe("failRun / cancelRunIfActive", () => {
    it("failRun terminates a non-terminal run with the reason and conversation", async () => {
      const { run, conversationId } = await seedRun();
      const result = await tx((trx) => runStore.failRun(trx, run.id, STAGE_THREW));
      expect(result).toEqual({ kind: "failed", conversationId });
      const after = await tx((trx) => runStore.getRun(trx, run.id));
      expect(after?.status).toBe("failed");
      expect(after?.failureReason).toBe("stage_error");
      expect(after?.failureDetail).toBe("TypeError");
    });

    it("failRun is a no-op on an already-terminal run", async () => {
      const { run } = await seedRun();
      await tx((trx) => runStore.failRun(trx, run.id, { reason: "turn_truncated", detail: null }));
      const second = await tx((trx) => runStore.failRun(trx, run.id, STAGE_THREW));
      expect(second).toEqual({ kind: "already_terminal", status: "failed" });
      expect((await tx((trx) => runStore.getRun(trx, run.id)))?.failureReason).toBe(
        "turn_truncated",
      );
    });

    it("cancelRunIfActive cancels an active run and reports already_terminal otherwise", async () => {
      const { run, conversationId } = await seedRun();
      const first = await tx((trx) => runStore.cancelRunIfActive(trx, run.id, USER_CANCELLED));
      expect(first).toEqual({ kind: "cancelled", conversationId });
      expect(await tx((trx) => runStore.getRun(trx, run.id))).toMatchObject({
        status: "cancelled",
        failureReason: "cancelled_by_user",
        failureDetail: null,
      });

      const again = await tx((trx) => runStore.cancelRunIfActive(trx, run.id, USER_CANCELLED));
      expect(again).toEqual({ kind: "already_terminal", status: "cancelled" });
    });

    it("cancelRunIfActive reports not_found for an unknown run", async () => {
      const result = await tx((trx) =>
        runStore.cancelRunIfActive(trx, randomUUID(), USER_CANCELLED),
      );
      expect(result).toEqual({ kind: "not_found" });
    });
  });
});

describe("pipeline_runs CHECK constraints", () => {
  async function rejected(statement: Promise<unknown>): Promise<unknown> {
    return statement.then(
      () => null,
      (error: unknown) => error,
    );
  }

  it("refuses a reason on a run that is still moving", async () => {
    const { run } = await seedRun();
    const error = await rejected(
      db.execute(sql`UPDATE pipeline_runs SET failure_reason = 'stage_error' WHERE id = ${run.id}`),
    );
    expectPgError(error, "23514", "chk_pipeline_runs_failure_reason_by_status");
  });

  it("refuses a failed run without a reason", async () => {
    const { run } = await seedRun();
    await tx((trx) => runStore.failRun(trx, run.id, STAGE_THREW));
    const error = await rejected(
      db.execute(sql`UPDATE pipeline_runs SET failure_reason = NULL WHERE id = ${run.id}`),
    );
    expectPgError(error, "23514", "chk_pipeline_runs_failure_reason_by_status");
  });

  it("refuses a cancellation reason on a failed run", async () => {
    const { run } = await seedRun();
    await tx((trx) => runStore.failRun(trx, run.id, STAGE_THREW));
    const error = await rejected(
      db.execute(
        sql`UPDATE pipeline_runs SET failure_reason = 'cancelled_by_user' WHERE id = ${run.id}`,
      ),
    );
    expectPgError(error, "23514", "chk_pipeline_runs_failure_reason_by_status");
  });

  it("refuses a run parked on a gate it holds the claim on", async () => {
    const { run } = await seedRun(PLAN_GATE);
    await tx((trx) => runStore.parkAtGate(trx, at(run)));
    const claim = JSON.stringify({
      gateKey: pipelineGateKey(run.id, PLAN_GATE.index, 0),
      resolverRunId: "r-1",
    });
    const error = await rejected(
      db.execute(
        sql`UPDATE pipeline_runs SET gate_resolution = ${claim}::jsonb WHERE id = ${run.id}`,
      ),
    );
    expectPgError(error, "23514", "chk_pipeline_runs_parked_gate_unclaimed");
  });

  it("refuses to park a run again on the gate whose claim the store wrote", async () => {
    const { run } = await seedRun(PLAN_GATE);
    await tx((trx) => runStore.parkAtGate(trx, at(run)));
    await tx((trx) =>
      runStore.claimGate(trx, run.id, {
        gateKey: pipelineGateKey(run.id, PLAN_GATE.index, 0),
        resolverRunId: "r-1",
      }),
    );
    const error = await rejected(tx((trx) => runStore.parkAtGate(trx, at(run))));
    expectPgError(error, "23514", "chk_pipeline_runs_parked_gate_unclaimed");
  });
});

describe("chk_pipeline_runs_stage_phase", () => {
  const AT = { stageIndex: 1, iteration: 0 };
  const GATE = { kind: "gate", ...AT, waiter: 0 };
  const TURN = { kind: "turn", ...AT, owner: "job@run", turnId: "t" };
  const ENDED = { ...TURN, kind: "ended", ending: { kind: "replied" } };
  const EXTRACTED = { ...TURN, kind: "extracted", artifact: null };

  /** Write `status`, `phase` and `checkpoint` on a run at stage 1, iteration 0, bypassing the store. */
  async function write(status: string, phase: string, checkpoint: object | null): Promise<unknown> {
    const { run } = await seedRun(PLAN_GATE);
    const reason = { failed: "stage_error", cancelled: "cancelled_by_user" }[status] ?? null;
    const json = checkpoint === null ? null : JSON.stringify(checkpoint);
    return db
      .execute(
        sql`UPDATE pipeline_runs SET status = ${status}::pipeline_run_status, failure_reason = ${reason}::pipeline_run_failure_reason, stage_phase = ${phase}::stage_phase, stage_checkpoint = ${json}::jsonb WHERE id = ${run.id}`,
      )
      .then(
        () => null,
        (error: unknown) => error,
      );
  }

  it.each<[string, string, object | null]>([
    ["queued", "none", null],
    ["running", "none", null],
    ["waiting_event", "none", null],
    ["completed", "none", null],
    ["failed", "none", null],
    ["cancelled", "none", null],
    ["waiting_gate", "gate", GATE],
    ["waiting_gate", "gate", { ...GATE, waiter: 999_999_999 }],
    ["failed", "gate", GATE],
    ["cancelled", "gate", GATE],
    ...["running", "completed", "failed", "cancelled"].flatMap(
      (status): [string, string, object][] => [
        [status, "turn", TURN],
        [status, "ended", ENDED],
        [status, "extracted", EXTRACTED],
        [status, "extracted", { ...EXTRACTED, artifact: { kind: "text", text: "t" } }],
      ],
    ),
  ])("admits %s in phase %s with %o", async (status, phase, checkpoint) => {
    expect(await write(status, phase, checkpoint)).toBeNull();
  });

  const { owner: _owner, ...noOwner } = TURN;
  const { turnId: _turnId, ...noTurnId } = TURN;
  const { waiter: _waiter, ...noWaiter } = GATE;
  const { ending: _ending, ...noEnding } = ENDED;
  const { artifact: _artifact, ...noArtifact } = EXTRACTED;
  it.each<[string, string, string, object | null]>([
    ["a phase with no checkpoint", "running", "turn", null],
    ["a checkpoint in none", "running", "none", TURN],
    ["a kind that isn't the phase", "running", "ended", TURN],
    ["only a kind", "running", "turn", { kind: "turn" }],
    ["no owner", "running", "turn", noOwner],
    ["no turn id", "running", "turn", noTurnId],
    ["no waiter", "waiting_gate", "gate", noWaiter],
    ["no ending", "running", "ended", noEnding],
    ["no artifact", "running", "extracted", noArtifact],
    ["a string stage index", "waiting_gate", "gate", { ...GATE, stageIndex: "1" }],
    ["a string iteration", "waiting_gate", "gate", { ...GATE, iteration: "0" }],
    ["another stage's cursor", "waiting_gate", "gate", { ...GATE, stageIndex: 0 }],
    ["another iteration's cursor", "waiting_gate", "gate", { ...GATE, iteration: 1 }],
    ["a negative waiter", "waiting_gate", "gate", { ...GATE, waiter: -1 }],
    ["a fractional waiter", "waiting_gate", "gate", { ...GATE, waiter: 0.5 }],
    ["a string waiter", "waiting_gate", "gate", { ...GATE, waiter: "1" }],
    ["a parked run in none", "waiting_gate", "none", null],
    ["a parked run in turn", "waiting_gate", "turn", TURN],
    ["a running run in gate", "running", "gate", GATE],
    ["a completed run in gate", "completed", "gate", GATE],
    ["a queued run in turn", "queued", "turn", TURN],
  ])("refuses %s", async (_label, status, phase, checkpoint) => {
    expectPgError(await write(status, phase, checkpoint), "23514", "chk_pipeline_runs_stage_phase");
  });

  it("refuses a negative stage index", async () => {
    const { run } = await seedRun();
    const error = await db
      .execute(sql`UPDATE pipeline_runs SET stage_index = -1 WHERE id = ${run.id}`)
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    expectPgError(error, "23514", "chk_pipeline_runs_stage_index");
  });
});

describe("DrizzlePipelineRunStore — recovery and joins", () => {
  it("insertOrRecoverRun returns the existing run for a repeated key", async () => {
    const { conversationId, definitionId } = await seedDefinitionAndConversation();
    const params = { definitionId, conversationId, stage: GATHER, originTurnId: null };

    const first = await tx((trx) =>
      runStore.insertOrRecoverRun(trx, { ...params, idempotencyKey: "k1" }),
    );
    const second = await tx((trx) =>
      runStore.insertOrRecoverRun(trx, { ...params, idempotencyKey: "k1" }),
    );
    expect(first.kind).toBe("new");
    expect(second.kind).toBe("recovered");
    expect(second.row.id).toBe(first.row.id);
    expect(first.row).toMatchObject({
      status: "running",
      iteration: 0,
      stageOutputs: {},
      idempotencyKey: "k1",
    });

    const other = await tx((trx) =>
      runStore.insertOrRecoverRun(trx, { ...params, idempotencyKey: "k2" }),
    );
    expect(other.kind).toBe("new");
    expect(other.row.id).not.toBe(first.row.id);
  });

  it("getRunByIdempotencyKey finds a keyed run and nothing else", async () => {
    const { conversationId, definitionId } = await seedDefinitionAndConversation();
    const { row } = await tx((trx) =>
      runStore.insertOrRecoverRun(trx, {
        definitionId,
        conversationId,
        stage: GATHER,
        originTurnId: null,
        idempotencyKey: "k-lookup",
      }),
    );
    expect((await tx((trx) => runStore.getRunByIdempotencyKey(trx, "k-lookup")))?.id).toBe(row.id);
    expect(await tx((trx) => runStore.getRunByIdempotencyKey(trx, "nope"))).toBeUndefined();
  });

  it("unkeyed runs never collide on the unique", async () => {
    const { conversationId, definitionId } = await seedDefinitionAndConversation();
    const params = { definitionId, conversationId, stage: GATHER, originTurnId: null };
    const a = await tx((trx) => runStore.createRun(trx, params));
    const b = await tx((trx) => runStore.createRun(trx, params));
    expect(a.id).not.toBe(b.id);
    expect(a.idempotencyKey).toBeNull();
  });

  it("recovers a run that has since advanced without resetting it", async () => {
    const { conversationId, definitionId } = await seedDefinitionAndConversation();
    const params = {
      definitionId,
      conversationId,
      stage: GATHER,
      originTurnId: null,
      idempotencyKey: "k-adv",
    };
    const first = await tx((trx) => runStore.insertOrRecoverRun(trx, params));
    await tx((trx) =>
      runStore.advanceStage(trx, {
        runId: first.row.id,
        from: GATHER,
        output: { kind: "text", text: "scope" },
        to: PLAN_GATE,
      }),
    );
    const recovered = await tx((trx) => runStore.insertOrRecoverRun(trx, params));
    expect(recovered.kind).toBe("recovered");
    expect(recovered.row.currentStage).toBe("plan-gate");
    expect(recovered.row.stageOutputs).toEqual({
      "gather-context": { kind: "text", text: "scope" },
    });
  });

  it("getRunWithDefinition joins the pinned definition", async () => {
    const { userId, conversationId, definitionId } = await seedDefinitionAndConversation();
    const run = await tx((trx) =>
      runStore.createRun(trx, { definitionId, conversationId, stage: GATHER, originTurnId: null }),
    );
    const joined = await tx((trx) => runStore.getRunWithDefinition(trx, run.id));
    expect(joined?.run.id).toBe(run.id);
    expect(joined?.definition).toMatchObject({ id: definitionId, userId, name: "issue-to-pr" });
    expect(joined?.definition.compiled.stages.map((s) => s.id)).toEqual([
      "gather-context",
      "plan-gate",
      "implement",
    ]);
    expect(await tx((trx) => runStore.getRunWithDefinition(trx, randomUUID()))).toBeUndefined();
  });
});
