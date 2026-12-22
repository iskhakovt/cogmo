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

    expect(await resumePipelineRun(deps, { runId: "run-1" })).toEqual(moved);
    expect(deps.runStore.nextGateWaiter).toHaveBeenCalledWith(expect.anything(), {
      runId: "run-1",
      stageIndex: 1,
      iteration: 0,
      waiter: 2,
    });
    expect(deps.owedEvents.record).not.toHaveBeenCalled();
  });

  it("moves nothing for a run that isn't parked or doesn't exist", async () => {
    const running = harness(pipelineRunRow());
    expect(await resumePipelineRun(running, { runId: "run-1" })).toEqual({
      kind: "not_parked",
      status: "running",
    });
    expect(running.runStore.nextGateWaiter).not.toHaveBeenCalled();
    expect(await resumePipelineRun(harness(undefined), { runId: "run-1" })).toEqual({
      kind: "not_found",
    });
  });
});
