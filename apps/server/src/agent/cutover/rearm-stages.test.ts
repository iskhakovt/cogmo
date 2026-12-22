import { eq } from "drizzle-orm";
import { ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { owedEvents } from "../../temporal/store/schema.js";
import { seedConversation } from "../../test/agent-store-fixtures.js";
import { expectDefined } from "../../test/assertions.js";
import { HANDOVER_ID, handoverAfter, rebuildAt } from "../../test/handovers.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { J, O, type SeededRun, stageRunHarness } from "../../test/stage-runs.js";
import { captureLogLines } from "../../test/telegram/harness.js";
import { inboundMessages } from "../../transport/store/schema.js";
import type { StagePosition } from "../pipeline/store/index.js";
import { pipelineRuns } from "../pipeline/store/schema.js";
import {
  GATHER,
  IMPLEMENT,
  PLAN_GATE,
  validPipelineDefinition,
} from "../pipeline/test-fixtures.js";
import { turns as turnRows } from "../store/schema.js";
import { rearmStages } from "./rearm-stages.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let h: ReturnType<typeof stageRunHarness>;

const AFTER = handoverAfter(HANDOVER_ID);
const dueId = ({ cursor }: SeededRun, handoverId: string) =>
  `pipeline-stage-due-${cursor.runId}-${cursor.stageIndex}-0:handover-${handoverId}`;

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
        id: dueId(run, HANDOVER_ID),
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

    expect(await rearmStages(h.deps, rebuildAt(new Date(0)))).toEqual(ok(0));
    expect(await h.owed()).toEqual([]);
  });

  it("owes a run another job under the next handover", async () => {
    const run = await h.seedRun();
    await rearmStages(h.deps, AFTER);
    await rearmStages(h.deps, handoverAfter("next"));

    expect((await h.owed()).map(({ id }) => id)).toEqual([
      dueId(run, HANDOVER_ID),
      dueId(run, "next"),
    ]);
  });

  it("owes an ended stage its finish, leaving its turn and reply", async () => {
    const run = await h.ended();
    const before = await h.rows();

    expect(await rearmStages(h.deps, AFTER)).toEqual(ok(1));

    expect((await h.owed()).map(({ id }) => id)).toEqual([dueId(run, HANDOVER_ID)]);
    expect(await h.rows()).toEqual(before);
  });

  describe("on a stage whose turn is held", () => {
    /** J's turn, a chat row deferred to it. */
    async function deferredTo(status: "open" | "paused") {
      const run = await h.seedRun();
      const turnId = await h.openTurnOf(run, J);
      const { conversationId } = run;
      const [row] = await db
        .insert(inboundMessages)
        .values({
          source: "scheduled",
          batchStatus: "pending",
          idempotencyKey: "scheduled:1",
          conversationId,
          content: "waiting",
          platformTs: new Date(),
        })
        .returning({ id: inboundMessages.id });
      const deferredId = expectDefined(row, "inbound row").id;
      const { turnStore } = h.deps;
      await tx(async (trx) => {
        const locked = expectDefined(
          await turnStore.lockConversationForTurn(trx, conversationId),
          "lock",
        );
        await turnStore.deferToTurn(trx, locked, turnId, [deferredId]);
        if (status === "paused") {
          await turnStore.pauseTurn(trx, locked, turnId, {
            generation: 1,
            reason: "provider_unavailable",
          });
        }
      });
      return { run, turnId, deferredId };
    }

    it.each(["open", "paused"] as const)(
      "restarts it from an %s turn, the run and its outputs kept",
      async (status) => {
        const { run, turnId, deferredId } = await deferredTo(status);
        await db
          .update(pipelineRuns)
          .set({ stageOutputs: { earlier: { kind: "text", text: "kept" } } })
          .where(eq(pipelineRuns.id, run.cursor.runId));

        expect(await rearmStages(h.deps, AFTER)).toEqual(ok(1));

        const { runs, turns } = await h.rows();
        expect(turns).toEqual([
          expect.objectContaining({
            id: turnId,
            status: "failed",
            failureKind: "abandoned",
            pauseReason: null,
            settlementWake: "owed",
            deferredIds: [deferredId],
          }),
        ]);
        expect(runs).toEqual([
          expect.objectContaining({
            status: "running",
            stageIndex: run.cursor.stageIndex,
            stagePhase: "none",
            stageCheckpoint: null,
            stageOutputs: { earlier: { kind: "text", text: "kept" } },
            failureReason: null,
          }),
        ]);
        expect((await h.owed()).map(({ id }) => id)).toEqual([
          `turn-settled-${turnId}`,
          dueId(run, HANDOVER_ID),
        ]);
      },
    );

    it("writes nothing on a second pass", async () => {
      await deferredTo("open");
      await rearmStages(h.deps, AFTER);
      const before = { ...(await h.rows()), owed: await h.owed() };

      expect(await rearmStages(h.deps, AFTER)).toEqual(ok(1));
      expect({ ...(await h.rows()), owed: await h.owed() }).toEqual(before);
    });

    it("restarts the next handover's held turn the same way", async () => {
      const { run } = await h.restarted(J);
      const second = await h.openTurnOf(run, O);

      expect(await rearmStages(h.deps, handoverAfter("next"))).toEqual(ok(1));

      const { turns } = await h.rows();
      expect(turns.map(({ status, failureKind }) => ({ status, failureKind }))).toEqual([
        { status: "failed", failureKind: "abandoned" },
        { status: "failed", failureKind: "abandoned" },
      ]);
      expect((await h.owed()).map(({ id }) => id)).toContain(dueId(run, "next"));
      expect((await h.owed()).map(({ id }) => id)).toContain(`turn-settled-${second}`);
    });

    it("commits the turn, the run and both events together", async () => {
      await deferredTo("open");
      const before = await h.rows();
      const owedEventStore = mock<OwedEventStore>();
      owedEventStore.record.mockRejectedValue(new Error("connection terminated"));

      await expect(rearmStages({ ...h.deps, owedEvents: owedEventStore }, AFTER)).rejects.toThrow(
        "connection terminated",
      );
      expect(await h.rows()).toEqual(before);
    });

    it("leaves a run whose turn holds nothing, and names both in an error", async () => {
      const lines = captureLogLines();
      const { run, turnId } = await deferredTo("open");
      await db
        .update(turnRows)
        .set({ status: "failed", failureKind: "internal", settlementWake: "owed" })
        .where(eq(turnRows.id, turnId));
      const before = await h.rows();

      expect(await rearmStages(h.deps, AFTER)).toEqual(ok(0));

      expect(await h.rows()).toEqual(before);
      expect(await h.owed()).toEqual([]);
      expect(lines.join("")).toContain(run.cursor.runId);
    });
  });

  it("reports a refused event by its run's ids and counts it out", async () => {
    const run = await h.seedRun();
    await rearmStages(h.deps, AFTER);
    await db
      .update(owedEvents)
      .set({ status: "refused", refusalReason: "invalid_event", refusalIssues: "i" });
    const lines = captureLogLines();

    expect(await rearmStages(h.deps, AFTER)).toEqual(ok(0));

    const text = lines.join("");
    expect(text).toContain(dueId(run, HANDOVER_ID));
    expect(text).not.toContain("issue-to-pr");
    expect(text).not.toContain("gather-context");
  });
});
