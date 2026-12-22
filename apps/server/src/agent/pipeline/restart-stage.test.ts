import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { J, jsonOutputDefinition, O, stageRunHarness } from "../../test/stage-runs.js";
import { turnIterations } from "../store/schema.js";
import { GATHER } from "./test-fixtures.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let h: ReturnType<typeof stageRunHarness>;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  h = stageRunHarness(db, tx);
});
afterEach(() => truncateAll(db));
afterAll(() => close());

const AT = { iteration: 1, lease: 1 };

/** A stage restarted while its turn's first model call ran, and its new job's turn open. */
async function restartedMidCall() {
  const run = await h.seedRun();
  const turnId = await h.openTurnOf(run, J);
  await tx((trx) => h.deps.turnStore.claimIteration(trx, { turnId, ...AT }));
  await h.restart();
  const next = await h.openTurnOf(run, O);
  return { run, turnId, next };
}

describe("restartStage", () => {
  it("closes the abandoned turn's open iteration", async () => {
    await restartedMidCall();
    expect(await db.select().from(turnIterations)).toMatchObject([{ status: "failed" }]);
  });

  it("leaves the abandoned turn's late Fail, Complete and iteration nothing to write", async () => {
    const { run, turnId } = await restartedMidCall();
    const all = async () => ({
      ...(await h.rows()),
      iterations: await db.select().from(turnIterations),
      owed: await h.owed(),
    });
    const before = await all();

    expect(await h.fail(run, J)).toEqual({ kind: "settled", turnId, status: "failed" });
    expect((await h.fail(run, J, "abandoned")).kind).toBe("failed");
    await expect(h.complete(run, turnId)).rejects.toMatchObject({
      data: { value: { kind: "turn_failed" } },
    });
    const outcome = await tx((trx) =>
      h.deps.turnStore.recordIterationOutcome(trx, {
        turnId,
        ...AT,
        verdict: {
          status: "degraded",
          reason: "refusal",
          outcome: { kind: "partial", emitted: { text: "late", toolUseIds: [] } },
        },
      }),
    );
    expect(outcome.kind).not.toBe("transitioned");

    expect(await all()).toEqual(before);
  });

  it("lets the first of two jobs finish the stage once, from the new turn's reply", async () => {
    const run = await h.seedRun(GATHER, jsonOutputDefinition());
    await h.openTurnOf(run, J);
    await h.restart();
    await h.end(run, O);
    h.converts('{"ok": true}');

    // T's job loads an ended stage, as the new job does.
    const first = await h.finish(run);
    const second = await h.finish(run);

    expect(first._unsafeUnwrap()).toEqual({ kind: "advanced" });
    expect(second._unsafeUnwrap()).toEqual({ kind: "advanced" });
    expect(h.chat).toHaveBeenCalledTimes(1);
    expect((await h.readRun(run)).stageIndex).toBe(GATHER.index + 1);
    const due = (await h.owed()).filter(({ id }) =>
      id?.startsWith(`pipeline-stage-due-${run.cursor.runId}-${GATHER.index + 1}`),
    );
    expect(due).toHaveLength(1);
  });
});
