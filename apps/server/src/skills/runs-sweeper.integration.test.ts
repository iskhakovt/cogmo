/**
 * `skill-runs-sweeper` on the dev server: its Schedule's run calls its one activity
 * once, and a failed attempt is the next tick's to repeat.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FLOW_CAPS } from "../temporal/flow/dispatcher.js";
import {
  deleteSchedules,
  type FlowHarness,
  recordHistory,
  runCronOnce,
  startFlowHarness,
} from "../temporal/test/harness.js";
import { type SkillRunsSweeperActivities, skillRunsSweeperFunction } from "./runs-sweeper.js";

const sweepStuckSkillRuns = vi.fn<SkillRunsSweeperActivities["sweepStuckSkillRuns"]>();
const activities: SkillRunsSweeperActivities = { sweepStuckSkillRuns };

let flow: FlowHarness;

beforeAll(async () => {
  flow = await startFlowHarness([skillRunsSweeperFunction], FLOW_CAPS, {
    activities: { ...activities },
  });
});

afterAll(async () => {
  if (flow === undefined) return;
  await deleteSchedules(flow);
  await flow.close();
});

describe("skillRunsSweeperWorkflow", () => {
  it("returns its activity's result", async () => {
    const result: Awaited<ReturnType<SkillRunsSweeperActivities["sweepStuckSkillRuns"]>> = {
      hostLost: ["run-1"],
      resultLost: [],
    };
    sweepStuckSkillRuns.mockResolvedValueOnce(result);

    const run = await runCronOnce(flow, skillRunsSweeperFunction);

    expect(await run.result).toEqual(result);
    expect(sweepStuckSkillRuns).toHaveBeenCalledTimes(1);
    await recordHistory(flow, "skill-runs-sweeper", run.workflowId, null);
  });

  it("gives its activity one attempt", async () => {
    sweepStuckSkillRuns.mockRejectedValueOnce(new Error("transient"));

    const run = await runCronOnce(flow, skillRunsSweeperFunction);

    await expect(run.result).rejects.toThrow();
    expect(sweepStuckSkillRuns).toHaveBeenCalledTimes(1);
  });
});
