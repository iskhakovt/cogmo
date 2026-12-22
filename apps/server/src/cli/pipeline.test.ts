import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  DrizzlePipelineRunStore,
  DrizzlePipelineStore,
  type StagePosition,
} from "../agent/pipeline/store/index.js";
import { GATHER, PLAN_GATE, validPipelineDefinition } from "../agent/pipeline/test-fixtures.js";
import type { Database, Transactor } from "../db/index.js";
import { DrizzleOwedEventStore } from "../temporal/store/index.js";
import { seedConversation } from "../test/agent-store-fixtures.js";
import { captureIo } from "../test/factories.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { pipelineCli } from "./pipeline.js";
import { runCli } from "./run.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const runStore = new DrizzlePipelineRunStore();
const owedEventStore = new DrizzleOwedEventStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterEach(async () => {
  await truncateAll(db);
});
afterAll(async () => {
  await close();
});

async function runAt(stage: StagePosition, parked: boolean): Promise<string> {
  const { userId, conversationId } = await seedConversation(tx);
  const definition = await tx((trx) =>
    new DrizzlePipelineStore().insertDefinition(trx, {
      userId,
      name: "issue-to-pr",
      sourceText: "source",
      compiled: validPipelineDefinition(),
    }),
  );
  const run = await tx((trx) =>
    runStore.createRun(trx, {
      definitionId: definition.id,
      conversationId,
      stage,
      originTurnId: null,
    }),
  );
  if (parked) {
    await tx((trx) =>
      runStore.parkAtGate(trx, { runId: run.id, stageIndex: stage.index, iteration: 0 }),
    );
  }
  return run.id;
}

async function cli(...argv: string[]) {
  const { io, out, err } = captureIo();
  const code = await runCli(
    pipelineCli(io, async () => ({ runInTx: tx, pipelineRunStore: runStore, owedEventStore })),
    argv,
    io,
  );
  const owed = await tx((trx) => owedEventStore.listDue(trx, { afterId: null, limit: 10 }));
  return {
    code,
    out: out.join("\n"),
    err: err.join("\n"),
    owed: owed.map((due) => (due.kind === "parsed" ? due.row.eventId : due.id)),
  };
}

describe("cogmo pipeline resume", () => {
  it("owes the parked checkpoint's next waiter and says a running server starts it", async () => {
    const runId = await runAt(PLAN_GATE, true);

    const { code, out, owed } = await cli("resume", runId);

    expect(code).toBe(0);
    expect(out).toContain(`Resumed run ${runId} at its checkpoint (waiter 1)`);
    expect(owed).toEqual([`pipeline-gate-pending-${runId}:1:0:w1`]);
  });

  it("refuses a run that isn't parked at a checkpoint as not_resumable", async () => {
    const runId = await runAt(GATHER, false);

    const { code, err, owed } = await cli("resume", runId);

    expect(code).toBe(1);
    expect(err).toContain(`not_resumable: run ${runId} is running`);
    expect(owed).toEqual([]);
  });

  it("refuses an unknown run and an id that is no uuid", async () => {
    const unknown = "019d0000-0000-7000-8000-0000000000c1";
    const missing = await cli("resume", unknown);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain(`No pipeline run ${unknown}.`);
    expect((await cli("resume", "run-1")).code).toBe(2);
  });
});
