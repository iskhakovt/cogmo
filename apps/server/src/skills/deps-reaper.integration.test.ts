/**
 * `skill-venvs-reaper` on the dev server: its Schedule's run reaps dependencies and
 * purges the egress log, and one's failure leaves the other's work done.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FLOW_CAPS } from "../temporal/flow/dispatcher.js";
import {
  deleteSchedules,
  type FlowHarness,
  recordHistory,
  runCronOnce,
  startFlowHarness,
  until,
} from "../temporal/test/harness.js";
import {
  type SkillDepsReaperActivities,
  skillVenvsReaperFunction,
} from "./deps-reaper-function.js";

const reapUnreachableSkillDeps = vi.fn<SkillDepsReaperActivities["reapUnreachableSkillDeps"]>();
const purgeSkillEgressLog = vi.fn<SkillDepsReaperActivities["purgeSkillEgressLog"]>();
const activities: SkillDepsReaperActivities = { reapUnreachableSkillDeps, purgeSkillEgressLog };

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
  it("returns both activities' results", async () => {
    const result: Awaited<ReturnType<SkillDepsReaperActivities["reapUnreachableSkillDeps"]>> = {
      venvs: { skipped: true },
      wasmWheels: { reapedDirs: ["dir-a"] },
    };
    reapUnreachableSkillDeps.mockResolvedValueOnce(result);
    purgeSkillEgressLog.mockResolvedValueOnce({ deleted: 7 });

    const run = await runCronOnce(flow, skillVenvsReaperFunction);

    expect(await run.result).toEqual({ deps: result, egressLog: { deleted: 7 } });
    expect(reapUnreachableSkillDeps).toHaveBeenCalledTimes(1);
    expect(purgeSkillEgressLog).toHaveBeenCalledTimes(1);
    await recordHistory(flow, "skill-venvs-reaper", run.workflowId, null);
  });

  it("gives the reap one attempt, and purges the log though it fails", async () => {
    reapUnreachableSkillDeps.mockRejectedValueOnce(new Error("transient"));
    // Retried once, so it ends after the reap has failed.
    purgeSkillEgressLog
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce({ deleted: 7 });

    const run = await runCronOnce(flow, skillVenvsReaperFunction);

    await expect(run.result).rejects.toThrow();
    expect(reapUnreachableSkillDeps).toHaveBeenCalledTimes(1);
    expect(purgeSkillEgressLog).toHaveBeenCalledTimes(2);
  });

  it("fails the run when only the purge fails", async () => {
    reapUnreachableSkillDeps.mockResolvedValueOnce({ skipped: true });
    purgeSkillEgressLog.mockRejectedValue(new Error("transient"));

    const run = await runCronOnce(flow, skillVenvsReaperFunction);

    await expect(run.result).rejects.toThrow();
    expect(purgeSkillEgressLog).toHaveBeenCalledTimes(3);
  });

  it("ends cancelled when a cancel arrives after the reap has failed", async () => {
    let endPurge = (_: { deleted: number }): void => undefined;
    reapUnreachableSkillDeps.mockRejectedValueOnce(new Error("transient"));
    purgeSkillEgressLog.mockReset().mockReturnValueOnce(
      new Promise((resolve) => {
        endPurge = resolve;
      }),
    );

    const run = await runCronOnce(flow, skillVenvsReaperFunction);
    const settled = expect(run.result).rejects.toThrow();
    const handle = flow.temporal.client.workflow.getHandle(run.workflowId);
    await until(async () => {
      const { events } = await handle.fetchHistory();
      return events?.some((event) => event.activityTaskFailedEventAttributes) ?? false;
    }, 15_000);
    await handle.cancel();
    await settled;
    endPurge({ deleted: 0 });

    expect((await handle.describe()).status.name).toBe("CANCELLED");
  });
});
