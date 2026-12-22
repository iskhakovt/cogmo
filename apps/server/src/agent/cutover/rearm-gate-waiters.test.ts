import { ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { assertKind } from "../../test/assertions.js";
import { HANDOVER_ID, handoverAfter, rebuildAt } from "../../test/handovers.js";
import { losingFirstRace } from "../../test/lost-race.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { captureLogLines } from "../../test/telegram/harness.js";
import { resolveGate } from "../pipeline/resolve-gate.js";
import { resumePipelineRun } from "../pipeline/resume-run.js";
import {
  DrizzlePipelineRunStore,
  DrizzlePipelineStore,
  type StagePosition,
} from "../pipeline/store/index.js";
import { GATHER, PLAN_GATE, passToShipGate, twoGateDefinition } from "../pipeline/test-fixtures.js";
import { rearmGateWaiters } from "./rearm-gate-waiters.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const runStore = new DrizzlePipelineRunStore();
const owedEvents = new DrizzleOwedEventStore();
const deps = () => ({ runInTx: tx, runStore, owedEvents });

const AFTER = handoverAfter(HANDOVER_ID);

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterEach(async () => {
  vi.restoreAllMocks();
  await truncateAll(db);
});
afterAll(async () => {
  await close();
});

/** Opens runs of one pipeline on one conversation. */
async function runOpener() {
  const { userId, conversationId } = await seedConversation(tx);
  const definition = await tx((trx) =>
    new DrizzlePipelineStore().insertDefinition(trx, {
      userId,
      name: "issue-to-pr",
      sourceText: "source",
      compiled: twoGateDefinition(),
    }),
  );
  const open = (stage: StagePosition) =>
    tx((trx) =>
      runStore.createRun(trx, {
        definitionId: definition.id,
        conversationId,
        stage,
        originTurnId: null,
      }),
    );
  /** Parked at waiter 0, as the migration leaves an earlier release's run. */
  const parked = async () => {
    const run = await open(PLAN_GATE);
    await tx((trx) =>
      runStore.parkAtGate(trx, { runId: run.id, stageIndex: PLAN_GATE.index, iteration: 0 }),
    );
    return run;
  };
  return { open, parked };
}

async function owed() {
  const rows = await tx((trx) => owedEvents.listDue(trx, { afterId: null, limit: 100 }));
  return rows.map((due) => {
    assertKind(due, "parsed");
    return due.row;
  });
}

const pendingId = (runId: string, waiter: number) =>
  `pipeline-gate-pending-${runId}:1:0:w${waiter}`;

describe("rearmGateWaiters", () => {
  it("moves each parked run to waiter 1, owing its waiter the full timeout and reminders", async () => {
    const { open, parked } = await runOpener();
    const first = await parked();
    const second = await parked();
    await open(GATHER);

    expect(await rearmGateWaiters(deps(), AFTER)).toEqual(ok(2));

    const rows = await owed();
    expect(rows.map((row) => row.eventId)).toEqual([
      pendingId(first.id, 1),
      pendingId(second.id, 1),
    ]);
    expect(rows[0]?.event.data).toEqual({
      runId: first.id,
      gateKey: `${first.id}:1:0`,
      waiter: 1,
      conversationId: first.conversationId,
      timeoutMs: 3 * 86_400_000,
      onTimeout: { kind: "remind", maxReminders: 3, finalAction: "abort" },
    });
  });

  it("moves a gate once more on each pass, owing a waiter for each", async () => {
    const run = await (await runOpener()).parked();

    expect(await rearmGateWaiters(deps(), AFTER)).toEqual(ok(1));
    expect(await rearmGateWaiters(deps(), AFTER)).toEqual(ok(1));

    expect((await owed()).map((row) => row.eventId)).toEqual([
      pendingId(run.id, 1),
      pendingId(run.id, 2),
    ]);
    expect(await tx((trx) => runStore.getRun(trx, run.id))).toMatchObject({
      stageCheckpoint: { waiter: 2 },
    });
  });

  it("leaves a run created after the cutover row alone", async () => {
    await (await runOpener()).parked();

    expect(await rearmGateWaiters(deps(), rebuildAt(new Date(0)))).toEqual(ok(0));
    expect(await owed()).toEqual([]);
  });

  it("moves a gate its resumes have left at waiter 3 to waiter 4", async () => {
    const run = await (await runOpener()).parked();
    for (const resumeId of ["r-1", "r-2", "r-3"]) {
      await resumePipelineRun(deps(), { runId: run.id, resumeId });
    }

    expect(await rearmGateWaiters(deps(), AFTER)).toEqual(ok(1));
    expect((await owed()).map((row) => row.eventId)).toEqual(
      [1, 2, 3, 4].map((waiter) => pendingId(run.id, waiter)),
    );
  });

  it("leaves a gate a resume moves between the read and its own move to that waiter, logging ids alone", async () => {
    const lines = captureLogLines();
    const run = await (await runOpener()).parked();
    const move = vi.spyOn(runStore, "nextGateWaiter");
    const runInTx = losingFirstRace(tx, {
      loses: () => move.mock.calls.length > 0,
      meanwhile: async () => {
        await resumePipelineRun(deps(), { runId: run.id, resumeId: "resume-1" });
      },
    });

    expect(await rearmGateWaiters({ ...deps(), runInTx }, AFTER)).toEqual(ok(0));
    expect((await owed()).map((row) => row.eventId)).toEqual([pendingId(run.id, 1)]);
    const text = lines.join("");
    expect(text).toContain(run.id);
    expect(text).not.toContain("plan-gate");
    expect(text).not.toContain("issue-to-pr");
  });

  it("leaves a run whose gate was settled before the re-arm alone", async () => {
    const run = await (await runOpener()).parked();
    await resolveGate(deps(), {
      runId: run.id,
      gateKey: `${run.id}:1:0`,
      decision: "cancelled",
      waiter: null,
      resolverRunId: "r-1",
    });

    expect(await rearmGateWaiters(deps(), AFTER)).toEqual(ok(0));
    expect((await owed()).map((row) => row.event.name)).toEqual(["pipeline/gate.settled"]);
  });

  it("leaves a run that passes to its next gate while the re-arm retries", async () => {
    const run = await (await runOpener()).parked();
    const move = vi.spyOn(runStore, "nextGateWaiter");
    const runInTx = losingFirstRace(tx, {
      loses: () => move.mock.calls.length > 0,
      meanwhile: () => passToShipGate(tx, runStore, run.id),
    });

    expect(await rearmGateWaiters({ ...deps(), runInTx }, AFTER)).toEqual(ok(0));
    expect(await owed()).toEqual([]);
  });
});
