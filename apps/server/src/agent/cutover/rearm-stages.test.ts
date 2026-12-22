import { ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { J, stageRunHarness } from "../../test/stage-runs.js";
import { captureLogLines } from "../../test/telegram/harness.js";
import type { StagePosition } from "../pipeline/store/index.js";
import {
  GATHER,
  IMPLEMENT,
  PLAN_GATE,
  validPipelineDefinition,
} from "../pipeline/test-fixtures.js";
import { rearmStages } from "./rearm-stages.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let h: ReturnType<typeof stageRunHarness>;

/** A cutover row written after every run here, by a release that wrote nothing first. */
const AFTER = { stop: null, cutoverAt: new Date("2999-01-01T00:00:00Z") };

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  h = stageRunHarness(db, tx);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await truncateAll(db);
});
afterAll(() => close());

describe("rearmStages", () => {
  it("owes every running run a job for its cursor, and none to a parked one", async () => {
    const conv = await seedConversation(tx);
    const startAt = (stage: StagePosition) =>
      h.startRun(conv, stage, validPipelineDefinition(), null);
    const first = await startAt(GATHER);
    const later = await startAt(IMPLEMENT);
    const { cursor } = await startAt(PLAN_GATE);
    await tx((trx) => h.deps.runStore.parkAtGate(trx, cursor));

    expect(await rearmStages(h.deps, AFTER)).toEqual(ok(2));

    expect(await h.owed()).toEqual(
      [first, later].map((run) => ({
        name: "pipeline/stage.due",
        id: `pipeline-stage-due-${run.cursor.runId}-${run.cursor.stageIndex}-0`,
        data: { ...run.cursor, conversationId: run.conversationId },
      })),
    );
  });

  it.each(["parked", "failed in none", "completed", "cancelled"] as const)(
    "owes a run that is %s nothing",
    async (state) => {
      await h.seedState(state);
      const before = await h.owed();

      expect(await rearmStages(h.deps, AFTER)).toEqual(ok(0));
      expect(await h.owed()).toEqual(before);
    },
  );

  it("owes one job per run when it runs twice", async () => {
    await h.seedRun();

    await rearmStages(h.deps, AFTER);
    const once = await h.owed();
    await rearmStages(h.deps, AFTER);

    expect(once).toHaveLength(1);
    expect(await h.owed()).toEqual(once);
  });

  it("leaves a run created after the cutover row alone", async () => {
    await h.seedRun();

    expect(await rearmStages(h.deps, { stop: null, cutoverAt: new Date(0) })).toEqual(ok(0));
    expect(await h.owed()).toEqual([]);
  });

  it("moves no run: a turn of an earlier job stays that job's", async () => {
    const run = await h.seedRun();
    await h.openTurnOf(run, J);
    const before = await h.rows();

    await rearmStages(h.deps, AFTER);

    expect(await h.rows()).toEqual(before);
  });

  it("reports a refused event by its run's ids and counts it out", async () => {
    const lines = captureLogLines();
    const run = await h.seedRun();
    const eventId = `stage-due-${run.cursor.runId}`;
    const owedEvents = mock<OwedEventStore>();
    owedEvents.record.mockResolvedValue([{ kind: "refused", eventId, reason: "invalid_event" }]);

    expect(await rearmStages({ ...h.deps, owedEvents }, AFTER)).toEqual(ok(0));

    const text = lines.join("");
    expect(text).toContain(eventId);
    expect(text).not.toContain("issue-to-pr");
    expect(text).not.toContain("gather-context");
  });
});
