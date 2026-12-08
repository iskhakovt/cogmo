/**
 * `scheduled-task-ticker` on the dev server: its Schedule's run advances the
 * due rows in one attempt, and the advance owes their fires.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FLOW_CAPS } from "../../temporal/flow/dispatcher.js";
import {
  deleteSchedules,
  type FlowHarness,
  recordHistory,
  runCronOnce,
  startFlowHarness,
} from "../../temporal/test/harness.js";
import { type SchedulingTickerActivities, scheduledTaskTickerFunction } from "./ticker.js";

const advance = vi.fn<SchedulingTickerActivities["advanceDueScheduledTasks"]>();
const activities: SchedulingTickerActivities = { advanceDueScheduledTasks: advance };

let flow: FlowHarness;

beforeAll(async () => {
  flow = await startFlowHarness([scheduledTaskTickerFunction], FLOW_CAPS, {
    activities: { ...activities },
  });
});

afterAll(async () => {
  if (flow === undefined) return;
  await deleteSchedules(flow);
  await flow.close();
});

describe("scheduledTaskTickerWorkflow", () => {
  it("advances once and sends nothing itself: the advance owes the fires", async () => {
    advance.mockResolvedValueOnce({ picked: 2 });

    const run = await runCronOnce(flow, scheduledTaskTickerFunction);

    expect(await run.result).toEqual({ picked: 2 });
    expect(advance).toHaveBeenCalledTimes(1);
    expect(flow.inngestSent).toEqual([]);
    await recordHistory(flow, "scheduled-task-ticker", run.workflowId, null);
  });

  it("returns nothing picked when no row is due", async () => {
    advance.mockResolvedValueOnce({ picked: 0 });

    const run = await runCronOnce(flow, scheduledTaskTickerFunction);

    expect(await run.result).toEqual({ picked: 0 });
  });

  it("gives a failed advance one attempt: the next tick re-locks its rows", async () => {
    advance.mockRejectedValue(new Error("db blip"));

    const run = await runCronOnce(flow, scheduledTaskTickerFunction);

    await expect(run.result).rejects.toThrow();
    expect(advance).toHaveBeenCalledTimes(1);
    advance.mockReset();
  });
});
