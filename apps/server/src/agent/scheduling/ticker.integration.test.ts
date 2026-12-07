/**
 * `scheduled-task-ticker` on the dev server: its Schedule's run advances the
 * due rows in one attempt and emits each fire with the row's id.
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
import {
  type ScheduledFirePayload,
  type SchedulingTickerActivities,
  scheduledTaskTickerFunction,
} from "./ticker.js";

const FIRES: ScheduledFirePayload[] = [
  {
    taskId: "019d0000-0000-7000-8000-00000000000a",
    userId: "019d0000-0000-7000-8000-0000000000a1",
    profileId: "019d0000-0000-7000-8000-0000000000b1",
    scheduledFor: "2026-06-01T08:00:00.000Z",
    prompt: "a",
  },
  {
    taskId: "019d0000-0000-7000-8000-00000000000b",
    userId: "019d0000-0000-7000-8000-0000000000a1",
    profileId: "019d0000-0000-7000-8000-0000000000b1",
    scheduledFor: "2026-06-01T08:30:00.000Z",
    prompt: "b",
  },
];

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
  it("emits one fire per advanced row, keyed '<taskId>:<scheduledFor>'", async () => {
    advance.mockResolvedValueOnce(FIRES);

    const run = await runCronOnce(flow, scheduledTaskTickerFunction);

    expect(await run.result).toEqual({ picked: 2 });
    expect(advance).toHaveBeenCalledTimes(1);
    expect(flow.inngestSent.map(({ name, id }) => ({ name, id }))).toEqual([
      { name: "agent/scheduled-task.fire", id: `${FIRES[0]?.taskId}:2026-06-01T08:00:00.000Z` },
      { name: "agent/scheduled-task.fire", id: `${FIRES[1]?.taskId}:2026-06-01T08:30:00.000Z` },
    ]);
    expect(flow.inngestSent.map((event) => event.data)).toEqual(FIRES);
    await recordHistory(flow, "scheduled-task-ticker", run.workflowId, null);
  });

  it("emits nothing when no row is due", async () => {
    advance.mockResolvedValueOnce([]);
    const sent = flow.inngestSent.length;

    const run = await runCronOnce(flow, scheduledTaskTickerFunction);

    expect(await run.result).toEqual({ picked: 0 });
    expect(flow.inngestSent).toHaveLength(sent);
  });

  it("gives a failed advance one attempt: the next tick re-locks its rows", async () => {
    advance.mockRejectedValue(new Error("db blip"));

    const run = await runCronOnce(flow, scheduledTaskTickerFunction);

    await expect(run.result).rejects.toThrow();
    expect(advance).toHaveBeenCalledTimes(1);
    advance.mockReset();
  });
});
