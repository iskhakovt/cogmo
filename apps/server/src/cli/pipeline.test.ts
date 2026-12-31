import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  DrizzlePipelineRunStore,
  DrizzlePipelineStore,
  type StagePosition,
} from "../agent/pipeline/store/index.js";
import {
  GATHER,
  PLAN_GATE,
  passToShipGate,
  twoGateDefinition,
} from "../agent/pipeline/test-fixtures.js";
import type { Database, Transactor } from "../db/index.js";
import { DrizzleOwedEventStore } from "../temporal/store/index.js";
import { seedConversation } from "../test/agent-store-fixtures.js";
import { captureIo } from "../test/factories.js";
import { losingFirstRace } from "../test/lost-race.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { stageRunHarness } from "../test/stage-runs.js";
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
  vi.restoreAllMocks();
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
      compiled: twoGateDefinition(),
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

/** Whose pipelines the commands act on. */
const owner = { id: "" };

const cli = (...argv: string[]) => cliOver(tx, ...argv);

async function cliOver(runInTx: Transactor, ...argv: string[]) {
  const { io, out, err } = captureIo();
  const code = await runCli(
    pipelineCli(io, async () => ({
      runInTx,
      user: owner,
      pipelineStore: new DrizzlePipelineStore(),
      pipelineRunStore: runStore,
      owedEventStore,
    })),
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

describe("cogmo pipeline activate", () => {
  const store = new DrizzlePipelineStore();
  const define = async () => {
    owner.id ||= (await seedConversation(tx)).userId;
    return tx((trx) =>
      store.insertDefinition(trx, {
        userId: owner.id,
        name: "issue-to-pr",
        sourceText: "source",
        compiled: twoGateDefinition(),
      }),
    );
  };
  const activeVersion = async () =>
    (await tx((trx) => store.getActiveDefinition(trx, owner.id, "issue-to-pr")))?.version;
  const codeIn = (out: string) => /--code ([0-9a-f]+)$/.exec(out)?.[1] ?? "";

  afterEach(() => {
    owner.id = "";
  });

  it("prints the preview, and activates with the code under it", async () => {
    await define();
    const shown = await cli("activate", "issue-to-pr");
    expect(shown.code).toBe(0);
    expect(shown.out).toContain("Pipeline: ");
    expect(await activeVersion()).toBeUndefined();

    const { code, out } = await cli("activate", "issue-to-pr", "--code", codeIn(shown.out));
    expect(code).toBe(0);
    expect(out).toContain("version 1 is active");
    expect(await activeVersion()).toBe(1);
  });

  it("refuses the code of a preview that is out of date", async () => {
    await define();
    const shown = await cli("activate", "issue-to-pr");
    await define();

    const { code, err } = await cli(
      ...["activate", "issue-to-pr", "--revision", "1", "--code", codeIn(shown.out)],
    );
    expect(code).toBe(1);
    expect(err).toContain("nothing was activated");
    expect(await activeVersion()).toBeUndefined();
  });

  it("exits 1 for a pipeline that isn't there", async () => {
    await define();
    const { code, err } = await cli("activate", "ghost");
    expect(code).toBe(1);
    expect(err).toContain('"ghost"');
  });
});

describe("cogmo pipeline resume", () => {
  it("owes the parked checkpoint's next waiter and says a running server starts it", async () => {
    const runId = await runAt(PLAN_GATE, true);

    const { code, out, owed } = await cli("resume", runId);

    expect(code).toBe(0);
    expect(out).toContain(`Resumed run ${runId} at its checkpoint (waiter 1)`);
    expect(owed).toEqual([`pipeline-gate-pending-${runId}:1:0:w1`]);
  });

  it("owes a running run's stage a job of its own per invocation", async () => {
    const runId = await runAt(GATHER, false);

    const { code, out } = await cli("resume", runId);
    expect(code).toBe(0);
    expect(out).toContain(`Resumed run ${runId} at stage 0`);

    const { owed } = await cli("resume", runId);
    expect(owed).toHaveLength(2);
    expect(new Set(owed).size).toBe(2);
    for (const id of owed) expect(id).toContain(`${runId}-0-0:resume-`);
  });

  it("names the turn's own commands for a run whose stage's turn is held", async () => {
    const {
      cursor: { runId },
      conversationId,
    } = await stageRunHarness(db, tx).seedState("turn of J");

    const { code, err, owed } = await cli("resume", runId);

    expect(code).toBe(1);
    expect(err).toContain("turn_held");
    expect(err).toContain(`cogmo turn resume ${conversationId}`);
    expect(err).toContain(`cogmo turn abandon ${conversationId}`);
    expect(owed).toEqual([]);
  });

  it("refuses a run that is over as not_resumable", async () => {
    const { cursor } = await stageRunHarness(db, tx).seedState("failed in none");
    const { runId } = cursor;

    const { code, err, owed } = await cli("resume", runId);

    expect(code).toBe(1);
    expect(err).toContain(`not_resumable: run ${runId} is failed`);
    expect(owed).toEqual([]);
  });

  it("leaves a run that passes to its next gate while the resume retries", async () => {
    const runId = await runAt(PLAN_GATE, true);
    const move = vi.spyOn(runStore, "nextGateWaiter");
    const runInTx = losingFirstRace(tx, {
      loses: () => move.mock.calls.length > 0,
      meanwhile: () => passToShipGate(tx, runStore, runId),
    });

    const { code, err, owed } = await cliOver(runInTx, "resume", runId);

    expect(owed).toEqual([]);
    expect((await tx((trx) => runStore.getRun(trx, runId)))?.stageCheckpoint).toMatchObject({
      stageIndex: 2,
      waiter: 0,
    });
    expect(code).toBe(1);
    expect(err).toContain(`Run ${runId} moved to another checkpoint`);
  });

  it("refuses an unknown run and an id that is no uuid", async () => {
    const unknown = "019d0000-0000-7000-8000-0000000000c1";
    const missing = await cli("resume", unknown);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain(`No pipeline run ${unknown}.`);
    expect((await cli("resume", "run-1")).code).toBe(2);
  });
});
