/**
 * `skill-venvs-reaper` on the dev server: its Schedule's run calls its one activity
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
import {
  type SkillDepsReaperActivities,
  skillVenvsReaperFunction,
} from "./deps-reaper-function.js";

const reapUnreachableSkillDeps = vi.fn<SkillDepsReaperActivities["reapUnreachableSkillDeps"]>();
const activities: SkillDepsReaperActivities = { reapUnreachableSkillDeps };

let flow: FlowHarness;

beforeAll(async () => {
  flow = await startFlowHarness([skillVenvsReaperFunction], FLOW_CAPS, {
    activities: { ...activities },
  });
});

afterAll(async () => {
  if (flow === undefined) return;
  await deleteSchedules(flow);
  await flow.close();
});

describe("skillVenvsReaperWorkflow", () => {
  it("returns its activity's result", async () => {
    const result: Awaited<ReturnType<SkillDepsReaperActivities["reapUnreachableSkillDeps"]>> = {
      venvs: { skipped: true },
      wasmWheels: { reapedDirs: ["dir-a"] },
    };
    reapUnreachableSkillDeps.mockResolvedValueOnce(result);

    const run = await runCronOnce(flow, skillVenvsReaperFunction);

    expect(await run.result).toEqual(result);
    expect(reapUnreachableSkillDeps).toHaveBeenCalledTimes(1);
    await recordHistory(flow, "skill-venvs-reaper", run.workflowId, null);
  });

  it("gives its activity one attempt", async () => {
    reapUnreachableSkillDeps.mockRejectedValueOnce(new Error("transient"));

    const run = await runCronOnce(flow, skillVenvsReaperFunction);

    await expect(run.result).rejects.toThrow();
    expect(reapUnreachableSkillDeps).toHaveBeenCalledTimes(1);
  });
});
