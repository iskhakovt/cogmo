import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { mockDeliveryRouter } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { STAGE_STATES, type StageState, stageRunHarness } from "../../test/stage-runs.js";
import { notifyStageRun } from "./notify-stage-run.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let h: ReturnType<typeof stageRunHarness>;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  h = stageRunHarness(db, tx);
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

const FAILED = '❌ Pipeline "issue-to-pr" failed at stage "gather-context": ';

/** The failure notice of each failed state; every other state has none. */
const FAILURES: Partial<Record<StageState, unknown>> = {
  "failed in none": `${FAILED}the stage is not in the pinned definition`,
  "failed with its turn": expect.stringContaining(`${FAILED}the stage failed`),
  "failed on a degraded turn": `${FAILED}the stage's agent turn could not finish (refusal)`,
  "failed on a truncated turn": `${FAILED}the stage's reply was cut off at the model's output limit`,
  "failed on its artifact": expect.stringContaining(
    `${FAILED}the stage's result did not match its declared output`,
  ),
};

const noticeOf = (runId: string) => ({ kind: "pipeline_run", key: `pipeline-run:${runId}` });

describe("notifyStageRun", () => {
  it("tells the run's conversation that it completed", async () => {
    const run = await h.seedState("completed");
    const notifyConversation = vi.fn().mockResolvedValue(undefined);
    await notifyStageRun(
      { ...h.deps, deliveryRouter: mockDeliveryRouter({ notifyConversation }) },
      { runId: run.cursor.runId, notice: "completed" },
    );
    expect(notifyConversation.mock.calls).toEqual([
      [noticeOf(run.cursor.runId), run.conversationId, '✅ Pipeline "issue-to-pr" completed.'],
    ]);
  });

  it.each(STAGE_STATES)("tells of the failure of a run %s, if it has one", async (state) => {
    const run = await h.seedState(state);
    const notifyConversation = vi.fn().mockResolvedValue(undefined);
    await notifyStageRun(
      { ...h.deps, deliveryRouter: mockDeliveryRouter({ notifyConversation }) },
      { runId: run.cursor.runId, notice: "failed" },
    );
    const text = FAILURES[state];
    expect(notifyConversation.mock.calls).toEqual(
      text === undefined ? [] : [[noticeOf(run.cursor.runId), run.conversationId, text]],
    );
  });
});
