import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { OwedEventStore } from "../../temporal/store/index.js";
import { fakeRunInTx } from "../../test/factories.js";
import { resumePipelineRun } from "./resume-run.js";
import type { PipelineRunRow, PipelineRunStore } from "./store/index.js";
import {
  PLAN_GATE,
  parkedAt,
  pipelineRunRow,
  SHIP_GATE,
  validPipelineDefinition,
} from "./test-fixtures.js";

const ARGS = { runId: "run-1", resumeId: "resume-1" };

/** The run as the command's own read finds it. */
function harness(run: PipelineRunRow | undefined) {
  const runStore = mock<PipelineRunStore>();
  runStore.getRun.mockResolvedValue(run);
  return { runInTx: fakeRunInTx, runStore, owedEvents: mock<OwedEventStore>() };
}

const definition = {
  id: "def-1",
  userId: "user-1",
  name: "issue-to-pr",
  version: 1,
  sourceText: "source",
  compiled: validPipelineDefinition(),
  active: true,
  createdAt: new Date("2026-12-08T09:00:00Z"),
};

describe("resumePipelineRun", () => {
  it("names the gate and waiter it read, not where the moving transaction finds the run", async () => {
    const deps = harness(pipelineRunRow(parkedAt(PLAN_GATE, 2)));
    deps.runStore.getRunWithDefinition.mockResolvedValue({
      run: pipelineRunRow(parkedAt(SHIP_GATE, 0)),
      definition,
    });
    const moved = { kind: "gate_moved" as const, stageIndex: 2, iteration: 0 };
    deps.runStore.nextGateWaiter.mockResolvedValue(moved);

    expect(await resumePipelineRun(deps, ARGS)).toEqual(moved);
    expect(deps.runStore.nextGateWaiter).toHaveBeenCalledWith(expect.anything(), {
      runId: "run-1",
      stageIndex: 1,
      iteration: 0,
      waiter: 2,
    });
    expect(deps.owedEvents.record).not.toHaveBeenCalled();
  });

  it.each(["none", "ended"] as const)(
    "owes a running run's stage a job under the request's id, in phase %s",
    async (stagePhase) => {
      const deps = harness(pipelineRunRow({ stagePhase, iteration: 2 }));
      deps.owedEvents.record.mockResolvedValue([]);

      expect(await resumePipelineRun(deps, ARGS)).toEqual({ kind: "stage_due", stageIndex: 0 });
      const events = deps.owedEvents.record.mock.calls.flatMap(([, recorded]) => recorded);
      expect(events).toMatchObject([
        {
          name: "pipeline/stage.due",
          id: "pipeline-stage-due-run-1-0-2:resume-resume-1",
          data: { runId: "run-1", stageIndex: 0, iteration: 2, conversationId: "conv-1" },
        },
      ]);
      expect(deps.runStore.nextGateWaiter).not.toHaveBeenCalled();
    },
  );

  it("leaves a run whose stage's turn is held to the turn's own controls", async () => {
    const deps = harness(pipelineRunRow({ stagePhase: "turn" }));

    expect(await resumePipelineRun(deps, ARGS)).toEqual({
      kind: "turn_held",
      conversationId: "conv-1",
    });
    expect(deps.owedEvents.record).not.toHaveBeenCalled();
  });

  it.each(["completed", "failed", "cancelled"] as const)("resumes no %s run", async (status) => {
    const deps = harness(pipelineRunRow({ status }));

    expect(await resumePipelineRun(deps, ARGS)).toEqual({ kind: "not_resumable", status });
    expect(deps.owedEvents.record).not.toHaveBeenCalled();
  });

  it("reports a run that doesn't exist", async () => {
    expect(await resumePipelineRun(harness(undefined), ARGS)).toEqual({ kind: "not_found" });
  });
});
