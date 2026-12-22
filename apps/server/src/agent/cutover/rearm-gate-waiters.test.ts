import { ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { assertKind } from "../../test/assertions.js";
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

/** A cutover row written after every run here, by a release that wrote nothing first. */
const AFTER = { stop: null, cutoverAt: new Date("2999-01-01T00:00:00Z") };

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

  it("starts one waiter when it runs twice", async () => {
    const run = await (await runOpener()).parked();

    expect(await rearmGateWaiters(deps(), AFTER)).toEqual(ok(1));
    expect(await rearmGateWaiters(deps(), AFTER)).toEqual(ok(0));

    expect((await owed()).map((row) => row.eventId)).toEqual([pendingId(run.id, 1)]);
    expect(await tx((trx) => runStore.getRun(trx, run.id))).toMatchObject({
      stageCheckpoint: { waiter: 1 },
    });
  });

  it("leaves a run created after the cutover row alone", async () => {
    await (await runOpener()).parked();

    expect(await rearmGateWaiters(deps(), { stop: null, cutoverAt: new Date(0) })).toEqual(ok(0));
    expect(await owed()).toEqual([]);
  });

  it("leaves a run a resume has already moved to that waiter", async () => {
    const run = await (await runOpener()).parked();
    await resumePipelineRun(deps(), { runId: run.id, resumeId: "resume-1" });

    expect(await rearmGateWaiters(deps(), AFTER)).toEqual(ok(0));
    expect((await owed()).map((row) => row.eventId)).toEqual([pendingId(run.id, 1)]);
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

  it("logs ids and counts, never a pipeline's or a stage's name", async () => {
    const lines = captureLogLines();
    const run = await (await runOpener()).parked();

    await rearmGateWaiters(deps(), AFTER);
    await rearmGateWaiters(deps(), AFTER);

    const text = lines.join("");
    expect(text).toContain(run.id);
    expect(text).not.toContain("plan-gate");
    expect(text).not.toContain("issue-to-pr");
  });
});
