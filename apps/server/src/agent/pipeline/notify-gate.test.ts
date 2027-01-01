import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx } from "../../test/factories.js";
import { type GateNotice, notifyGate } from "./notify-gate.js";
import type { PipelineRunStore, PipelineRunWithDefinition } from "./store/index.js";
import { IMPLEMENT, pipelineRunRow, validPipelineDefinition } from "./test-fixtures.js";

/** The run has moved on to `implement`; the notices are about the gate before it. */
const LOADED: PipelineRunWithDefinition = {
  run: pipelineRunRow({ currentStage: IMPLEMENT.id, stageIndex: IMPLEMENT.index }),
  definition: {
    id: "def-1",
    userId: "user-1",
    name: "issue-to-pr",
    version: 1,
    sourceText: "source",
    compiled: validPipelineDefinition(),
    active: true,
    createdAt: new Date("2026-12-08T08:00:00Z"),
  },
};

function setup(loaded: PipelineRunWithDefinition | undefined) {
  const runStore = mock<Pick<PipelineRunStore, "getRunWithDefinition">>();
  runStore.getRunWithDefinition.mockResolvedValue(loaded);
  const notifyConversation = vi.fn().mockResolvedValue(undefined);
  const historyChanged = vi.fn();
  const deliveryRouter = { notifyConversation, historyChanged };
  const deps = { runInTx: fakeRunInTx, runStore, deliveryRouter };
  return { deps, notifyConversation, historyChanged };
}

describe("notifyGate", () => {
  it.each<[GateNotice, string]>([
    [
      { kind: "reminder", index: 2, total: 3 },
      '⏳ Reminder 2 of 3: pipeline "issue-to-pr" is waiting for your decision at stage "plan-gate".',
    ],
    [
      { kind: "timeout_proceeding" },
      '⏱ Checkpoint timed out — pipeline "issue-to-pr" is proceeding to "implement".',
    ],
    [{ kind: "completed", timedOut: false }, '✅ Pipeline "issue-to-pr" completed.'],
    [
      { kind: "completed", timedOut: true },
      '⏱ Checkpoint timed out — pipeline "issue-to-pr" completed.',
    ],
    [{ kind: "cancelled", timedOut: false }, '❌ Pipeline "issue-to-pr" cancelled.'],
    [
      { kind: "cancelled", timedOut: true },
      '⏱ Checkpoint timed out — pipeline "issue-to-pr" was cancelled.',
    ],
    [
      { kind: "too_late" },
      "⌛ That decision arrived after the checkpoint had already been resolved, so it was not applied.",
    ],
    [
      { kind: "run_stopped" },
      "⌛ That decision wasn't applied: the pipeline run has already stopped.",
    ],
    [
      { kind: "tap_failed" },
      "⚠️ Your decision at this checkpoint couldn't be applied. The checkpoint is still open and will resolve on its timeout.",
    ],
    [
      { kind: "timeout_failed" },
      "❌ A pipeline checkpoint's timeout couldn't be applied, so the run has stopped.",
    ],
  ])("%o reaches the run's conversation, named by the gate's stage", async (notice, text) => {
    const { deps, notifyConversation } = setup(LOADED);

    await notifyGate(deps, { runId: "run-1", gateKey: "run-1:1:0", notice }, "notice-key");

    expect(notifyConversation).toHaveBeenCalledExactlyOnceWith(
      { kind: "pipeline_gate", key: "notice-key" },
      "conv-1",
      text,
    );
  });

  it("tells an open page to read it, once it is recorded", async () => {
    const { deps, notifyConversation, historyChanged } = setup(LOADED);

    await notifyGate(
      deps,
      { runId: "run-1", gateKey: "run-1:1:0", notice: { kind: "too_late" } },
      "notice-key",
    );

    expect(historyChanged).toHaveBeenCalledExactlyOnceWith("conv-1");
    expect(historyChanged).toHaveBeenCalledAfter(notifyConversation);
  });

  it("tells no one about a run that doesn't exist", async () => {
    const { deps, notifyConversation } = setup(undefined);

    await notifyGate(
      deps,
      { runId: "run-1", gateKey: "run-1:1:0", notice: { kind: "too_late" } },
      "notice-key",
    );

    expect(notifyConversation).not.toHaveBeenCalled();
  });
});
