/**
 * `skills-mirror-reconcile` on the dev server: its Schedule's run calls its one activity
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
  type SkillsMirrorReconcileActivities,
  skillsMirrorReconcileFunction,
} from "./mirror-reconcile.js";

const reconcileSkillsMirror = vi.fn<SkillsMirrorReconcileActivities["reconcileSkillsMirror"]>();
const activities: SkillsMirrorReconcileActivities = { reconcileSkillsMirror };

let flow: FlowHarness;

beforeAll(async () => {
  flow = await startFlowHarness([skillsMirrorReconcileFunction], FLOW_CAPS, {
    activities: { ...activities },
  });
});

afterAll(async () => {
  if (flow === undefined) return;
  await deleteSchedules(flow);
  await flow.close();
});

describe("skillsMirrorReconcileWorkflow", () => {
  it("returns its activity's result", async () => {
    const result: Awaited<ReturnType<SkillsMirrorReconcileActivities["reconcileSkillsMirror"]>> = {
      kind: "pushed",
      push: "landed",
    };
    reconcileSkillsMirror.mockResolvedValueOnce(result);

    const run = await runCronOnce(flow, skillsMirrorReconcileFunction);

    expect(await run.result).toEqual(result);
    expect(reconcileSkillsMirror).toHaveBeenCalledTimes(1);
    await recordHistory(flow, "skills-mirror-reconcile", run.workflowId, null);
  });

  it("gives its activity one attempt", async () => {
    reconcileSkillsMirror.mockRejectedValueOnce(new Error("transient"));

    const run = await runCronOnce(flow, skillsMirrorReconcileFunction);

    await expect(run.result).rejects.toThrow();
    expect(reconcileSkillsMirror).toHaveBeenCalledTimes(1);
  });
});
