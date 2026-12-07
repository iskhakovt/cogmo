/**
 * `skill-cron-ticker` on the dev server: its Schedule's run advances the due
 * rows, and an emit that fails is retried until it delivers, without
 * advancing again.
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
  type SkillCronTickerActivities,
  type SkillFirePayload,
  skillCronTickerFunction,
} from "./cron-ticker.js";

const FIRE: SkillFirePayload = {
  skillId: "019d0000-0000-7000-8000-00000000000a",
  skillName: "morning-brief",
  gitSha: "0123456789abcdef0123456789abcdef01234567",
  scheduledFor: "2026-06-01T08:00:00.000Z",
};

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
  it("delivers an advanced row's fire when the emit fails once, advancing once", async () => {
    advance.mockResolvedValueOnce([FIRE]);
    flow.inngestFaults.remaining = 1;

    const run = await runCronOnce(flow, skillCronTickerFunction);

    expect(await run.result).toEqual({ picked: 1 });
    expect(advance).toHaveBeenCalledTimes(1);
    expect(flow.inngestFaults.remaining).toBe(0);
    expect(flow.inngestSent).toEqual([
      { name: "skills/cron.fire", id: `${FIRE.skillId}:${FIRE.scheduledFor}`, data: FIRE },
    ]);
    await recordHistory(flow, "skill-cron-ticker", run.workflowId, null);
  });

  it("retries a failed advance, which rolled back, before the run fails", async () => {
    advance.mockRejectedValueOnce(new Error("db blip")).mockResolvedValueOnce([]);

    const run = await runCronOnce(flow, skillCronTickerFunction);

    expect(await run.result).toEqual({ picked: 0 });
    expect(advance).toHaveBeenCalledTimes(2);
  });
});
