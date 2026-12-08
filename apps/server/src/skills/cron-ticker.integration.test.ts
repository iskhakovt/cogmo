/**
 * `skill-cron-ticker` on the dev server: its Schedule's run advances the due
 * rows, whose fires the advance owes, and retries an advance that rolled back.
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
import { type SkillCronTickerActivities, skillCronTickerFunction } from "./cron-ticker.js";

const advance = vi.fn<SkillCronTickerActivities["advanceDueSkillSchedules"]>();
const activities: SkillCronTickerActivities = { advanceDueSkillSchedules: advance };

let flow: FlowHarness;

beforeAll(async () => {
  flow = await startFlowHarness([skillCronTickerFunction], FLOW_CAPS, {
    activities: { ...activities },
  });
});

afterAll(async () => {
  if (flow === undefined) return;
  await deleteSchedules(flow);
  await flow.close();
});

describe("skillCronTickerWorkflow", () => {
  it("advances once and sends nothing itself: the advance owes the fires", async () => {
    advance.mockResolvedValueOnce({ picked: 1 });

    const run = await runCronOnce(flow, skillCronTickerFunction);

    expect(await run.result).toEqual({ picked: 1 });
    expect(advance).toHaveBeenCalledTimes(1);
    expect(flow.inngestSent).toEqual([]);
    await recordHistory(flow, "skill-cron-ticker", run.workflowId, null);
  });

  it("retries a failed advance, which rolled back, before the run fails", async () => {
    advance.mockRejectedValueOnce(new Error("db blip")).mockResolvedValueOnce({ picked: 0 });

    const run = await runCronOnce(flow, skillCronTickerFunction);

    expect(await run.result).toEqual({ picked: 0 });
    expect(advance).toHaveBeenCalledTimes(2);
  });
});
