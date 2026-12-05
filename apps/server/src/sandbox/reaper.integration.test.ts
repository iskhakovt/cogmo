/**
 * `sandbox-reaper` on the dev server: its Schedule's run calls its one activity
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
import { type SandboxReaperActivities, sandboxReaperFunction } from "./reaper.js";

const reapSandbox = vi.fn<SandboxReaperActivities["reapSandbox"]>();
const activities: SandboxReaperActivities = { reapSandbox };

let flow: FlowHarness;

beforeAll(async () => {
  flow = await startFlowHarness([sandboxReaperFunction], FLOW_CAPS, {
    activities: { ...activities },
  });
});

afterAll(async () => {
  if (flow === undefined) return;
  await deleteSchedules(flow);
  await flow.close();
});

describe("sandboxReaperWorkflow", () => {
  it("returns its activity's result", async () => {
    const result: Awaited<ReturnType<SandboxReaperActivities["reapSandbox"]>> = {
      kind: "reaped",
      ttlReaped: 1,
      orphansReaped: 0,
      staleMarked: 0,
      networksReaped: 0,
      volumesReaped: 0,
    };
    reapSandbox.mockResolvedValueOnce(result);

    const run = await runCronOnce(flow, sandboxReaperFunction);

    expect(await run.result).toEqual(result);
    expect(reapSandbox).toHaveBeenCalledTimes(1);
    await recordHistory(flow, "sandbox-reaper", run.workflowId, null);
  });

  it("gives its activity one attempt", async () => {
    reapSandbox.mockRejectedValueOnce(new Error("transient"));

    const run = await runCronOnce(flow, sandboxReaperFunction);

    await expect(run.result).rejects.toThrow();
    expect(reapSandbox).toHaveBeenCalledTimes(1);
  });
});
