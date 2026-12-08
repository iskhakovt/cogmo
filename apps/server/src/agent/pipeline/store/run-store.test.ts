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
import { validPipelineDefinition } from "../test-fixtures.js";
import { DrizzlePipelineRunStore, DrizzlePipelineStore } from "./index.js";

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

/** Seed a definition and conversation, then open a run on `currentStage`. */
async function seedRun(currentStage = "gather-context") {
  const seeded = await seedDefinitionAndConversation();
  const run = await tx((trx) =>
    runStore.createRun(trx, {
      definitionId: seeded.definitionId,
      conversationId: seeded.conversationId,
      currentStage,
    }),
  );
  return { ...seeded, run };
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
        fromStage: "gather-context",
        output: textArtifact,
        toStage: "plan-gate",
      }),
    );
    const fetched = await tx((trx) => runStore.getRun(trx, run.id));
    expect(fetched?.stageOutputs).toEqual({ "gather-context": textArtifact });
    expect(fetched?.currentStage).toBe("plan-gate");
  });

  describe("parkAtGate", () => {
    it("flips running → waiting_gate", async () => {
      const { run } = await seedRun();
      const result = await tx((trx) => runStore.parkAtGate(trx, run.id));
      expect(result).toEqual({ kind: "transitioned" });
      expect((await tx((trx) => runStore.getRun(trx, run.id)))?.status).toBe("waiting_gate");
    });

    it("is stale, with the cursor, for a run already parked", async () => {
      const { run } = await seedRun();
      await tx((trx) => runStore.parkAtGate(trx, run.id));
      const result = await tx((trx) => runStore.parkAtGate(trx, run.id));
      expect(result).toEqual({
        kind: "stale",
        status: "waiting_gate",
        currentStage: "gather-context",
        iteration: 0,
      });
    });

    it("reports not_found for an unknown run", async () => {
      const result = await tx((trx) => runStore.parkAtGate(trx, randomUUID()));
      expect(result).toEqual({ kind: "not_found" });
    });

    it("refuses a terminal run", async () => {
      const { run } = await seedRun();
      await tx((trx) => runStore.cancelRunIfActive(trx, run.id, USER_CANCELLED));
      const result = await tx((trx) => runStore.parkAtGate(trx, run.id));
      expect(result).toMatchObject({ kind: "stale", status: "cancelled", iteration: 0 });
      expect((await tx((trx) => runStore.getRun(trx, run.id)))?.status).toBe("cancelled");
    });
  });

  describe("listRunsAt", () => {
    it("lists the runs in a status created before the bound, oldest first, with their definitions", async () => {
      const older = await seedRun("plan-gate");
      const newer = await seedRun("plan-gate");
      const running = await seedRun();
      const late = await seedRun("plan-gate");
      for (const { run } of [older, newer, late]) {
        await tx((trx) => runStore.parkAtGate(trx, run.id));
      }
      const createdAt = (id: string, at: string) =>
        db.execute(sql`UPDATE pipeline_runs SET created_at = ${at}::timestamptz WHERE id = ${id}`);
      await createdAt(older.run.id, "2026-12-08T10:00:00Z");
      await createdAt(newer.run.id, "2026-12-08T11:00:00Z");
      await createdAt(running.run.id, "2026-12-08T10:30:00Z");
      // At the bound: excluded.
      await createdAt(late.run.id, "2026-12-08T12:00:00Z");

      const listed = await tx((trx) =>
        runStore.listRunsAt(trx, {
          status: "waiting_gate",
          createdBefore: new Date("2026-12-08T12:00:00Z"),
        }),
      );

      expect(listed.map(({ run }) => run.id)).toEqual([older.run.id, newer.run.id]);
      expect(listed[0]?.definition.id).toBe(older.definitionId);
      expect(listed[0]?.definition.compiled.stages.map((s) => s.id)).toContain("plan-gate");
    });
  });

  describe("failRunAt", () => {
    const cursor = (runId: string) => ({ runId, stageId: "gather-context", iteration: 0 });

    it("fails a run still on the stage, parked or running, and leaves the cursor", async () => {
      const { run, conversationId } = await seedRun();
      await tx((trx) => runStore.parkAtGate(trx, run.id));
      const result = await tx((trx) => runStore.failRunAt(trx, cursor(run.id), STAGE_THREW));
      expect(result).toEqual({ kind: "failed", conversationId });
      expect(await tx((trx) => runStore.getRun(trx, run.id))).toMatchObject({
        status: "failed",
        currentStage: "gather-context",
        failureReason: "stage_error",
        failureDetail: "TypeError",
      });
    });

    it("reports its own earlier commit as already_failed", async () => {
      const { run, conversationId } = await seedRun();
      await tx((trx) => runStore.failRunAt(trx, cursor(run.id), STAGE_THREW));
      const again = await tx((trx) =>
        runStore.failRunAt(trx, cursor(run.id), { reason: "stage_error", detail: "RangeError" }),
      );
      expect(again).toEqual({ kind: "already_failed", conversationId });
      expect((await tx((trx) => runStore.getRun(trx, run.id)))?.failureDetail).toBe("TypeError");
    });

    it("is stale once the run has moved past the stage", async () => {
      const { run } = await seedRun();
      await tx((trx) =>
        runStore.advanceStage(trx, {
          runId: run.id,
          fromStage: "gather-context",
          output: null,
          toStage: "plan-gate",
        }),
      );
      const result = await tx((trx) => runStore.failRunAt(trx, cursor(run.id), STAGE_THREW));
      expect(result).toEqual({
        kind: "stale",
        status: "running",
        currentStage: "plan-gate",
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

  describe("claimGate", () => {
    const claim = { gateKey: "k:plan-gate:0", resolverRunId: "inngest-run-1" };

    it("flips waiting_gate → running and records which resolution claimed the gate", async () => {
      const { run } = await seedRun();
      expect(run.gateResolution).toBeNull();
      await tx((trx) => runStore.parkAtGate(trx, run.id));

      const result = await tx((trx) => runStore.claimGate(trx, run.id, claim));

      expect(result).toEqual({ kind: "transitioned" });
      const after = await tx((trx) => runStore.getRun(trx, run.id));
      expect(after?.status).toBe("running");
      expect(after?.gateResolution).toEqual(claim);
    });

    it("is stale for a run that isn't parked, and leaves the recorded claim alone", async () => {
      const { run } = await seedRun();
      await tx((trx) => runStore.parkAtGate(trx, run.id));
      await tx((trx) => runStore.claimGate(trx, run.id, claim));

      const second = await tx((trx) =>
        runStore.claimGate(trx, run.id, { ...claim, resolverRunId: "inngest-run-2" }),
      );

      expect(second).toEqual({
        kind: "stale",
        status: "running",
        currentStage: "gather-context",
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
          fromStage: "gather-context",
          output: textArtifact,
          toStage: "plan-gate",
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
          fromStage: "gather-context",
          output: textArtifact,
          toStage: "plan-gate",
        }),
      );
      const second: StageArtifact = { kind: "json", value: { approved: true } };
      await tx((trx) =>
        runStore.advanceStage(trx, {
          runId: run.id,
          fromStage: "plan-gate",
          output: second,
          toStage: "implement",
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
          fromStage: "gather-context",
          output: null,
          toStage: "plan-gate",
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
          fromStage: "gather-context",
          output: textArtifact,
          toStage: "plan-gate",
        }),
      );
      const replay = await tx((trx) =>
        runStore.advanceStage(trx, {
          runId: run.id,
          fromStage: "gather-context",
          output: textArtifact,
          toStage: "plan-gate",
        }),
      );
      expect(replay).toEqual({
        kind: "stale",
        status: "running",
        currentStage: "plan-gate",
        iteration: 0,
      });
    });

    it("reports not_found for an unknown run", async () => {
      const result = await tx((trx) =>
        runStore.advanceStage(trx, {
          runId: randomUUID(),
          fromStage: "gather-context",
          output: null,
          toStage: "plan-gate",
        }),
      );
      expect(result).toEqual({ kind: "not_found" });
    });

    it("refuses to move a run parked on the stage — a resolution claims the gate first", async () => {
      const { run } = await seedRun("plan-gate");
      await tx((trx) => runStore.parkAtGate(trx, run.id));
      const result = await tx((trx) =>
        runStore.advanceStage(trx, {
          runId: run.id,
          fromStage: "plan-gate",
          output: null,
          toStage: "implement",
        }),
      );
      expect(result).toEqual({
        kind: "stale",
        status: "waiting_gate",
        currentStage: "plan-gate",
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
          fromStage: "gather-context",
          output: textArtifact,
          toStage: "plan-gate",
        }),
      );
      expect(result).toMatchObject({ kind: "stale", currentStage: "gather-context", iteration: 0 });
      const after = await tx((trx) => runStore.getRun(trx, run.id));
      expect(after?.status).toBe("cancelled");
      expect(after?.stageOutputs).toEqual({});
    });
  });

  describe("completeRun", () => {
    it("records the final output and marks the run completed, cursor unchanged", async () => {
      const { run } = await seedRun("implement");
      const final: StageArtifact = { kind: "text", text: "done" };
      const result = await tx((trx) =>
        runStore.completeRun(trx, { runId: run.id, fromStage: "implement", output: final }),
      );
      expect(result).toEqual({ kind: "advanced" });
      const after = await tx((trx) => runStore.getRun(trx, run.id));
      expect(after?.status).toBe("completed");
      expect(after?.currentStage).toBe("implement");
      expect(after?.stageOutputs).toEqual({ implement: final });
    });

    it("is stale when the run already moved off the stage", async () => {
      const { run } = await seedRun("implement");
      const result = await tx((trx) =>
        runStore.completeRun(trx, { runId: run.id, fromStage: "gather-context", output: null }),
      );
      expect(result).toEqual({
        kind: "stale",
        status: "running",
        currentStage: "implement",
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
    const { run } = await seedRun("plan-gate");
    const claim = JSON.stringify({
      gateKey: pipelineGateKey(run.id, "plan-gate", 0),
      resolverRunId: "r-1",
    });
    const error = await rejected(
      db.execute(
        sql`UPDATE pipeline_runs SET status = 'waiting_gate', gate_resolution = ${claim}::jsonb WHERE id = ${run.id}`,
      ),
    );
    expectPgError(error, "23514", "chk_pipeline_runs_parked_gate_unclaimed");
  });

  it("refuses to park a run again on the gate whose claim the store wrote", async () => {
    const { run } = await seedRun("plan-gate");
    await tx((trx) => runStore.parkAtGate(trx, run.id));
    await tx((trx) =>
      runStore.claimGate(trx, run.id, {
        gateKey: pipelineGateKey(run.id, "plan-gate", 0),
        resolverRunId: "r-1",
      }),
    );
    const error = await rejected(
      db.execute(sql`UPDATE pipeline_runs SET status = 'waiting_gate' WHERE id = ${run.id}`),
    );
    expectPgError(error, "23514", "chk_pipeline_runs_parked_gate_unclaimed");
  });
});

describe("DrizzlePipelineRunStore — recovery and joins", () => {
  it("insertOrRecoverRun returns the existing run for a repeated key", async () => {
    const { conversationId, definitionId } = await seedDefinitionAndConversation();
    const params = { definitionId, conversationId, currentStage: "gather-context" };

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
        currentStage: "gather-context",
        idempotencyKey: "k-lookup",
      }),
    );
    expect((await tx((trx) => runStore.getRunByIdempotencyKey(trx, "k-lookup")))?.id).toBe(row.id);
    expect(await tx((trx) => runStore.getRunByIdempotencyKey(trx, "nope"))).toBeUndefined();
  });

  it("unkeyed runs never collide on the unique", async () => {
    const { conversationId, definitionId } = await seedDefinitionAndConversation();
    const params = { definitionId, conversationId, currentStage: "gather-context" };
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
      currentStage: "gather-context",
      idempotencyKey: "k-adv",
    };
    const first = await tx((trx) => runStore.insertOrRecoverRun(trx, params));
    await tx((trx) =>
      runStore.advanceStage(trx, {
        runId: first.row.id,
        fromStage: "gather-context",
        output: { kind: "text", text: "scope" },
        toStage: "plan-gate",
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
      runStore.createRun(trx, { definitionId, conversationId, currentStage: "gather-context" }),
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
