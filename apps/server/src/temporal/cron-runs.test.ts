import { ScheduleNotFoundError } from "@temporalio/client";
import { describe, expect, it, vi } from "vitest";
import { type CronRunsConnection, readCronRuns, scheduledFunctions } from "./cron-runs.js";
import { createRegistry, defineFunction } from "./flow/define.js";

const CREATED = new Date("2026-12-01T00:00:00.000Z");
const COMPLETED = new Date("2026-12-22T09:00:01.000Z");
const FUNCTIONS = [
  { functionId: "ticker", trigger: null, workflowType: "tickWorkflow", schedule: "* * * * *" },
  {
    functionId: "refresh",
    trigger: "model-catalog/refresh.requested" as const,
    workflowType: "refreshWorkflow",
    schedule: "17 */6 * * *",
  },
];

function connection(options: {
  describe: (scheduleId: string) => Promise<unknown>;
  completed: Record<string, Date | null>;
}) {
  const list = vi.fn(async function* ({ query }: { query: string }) {
    const closeTime = options.completed[query];
    if (closeTime !== undefined) yield { workflowId: "run", closeTime: closeTime ?? undefined };
  });
  const withDeadline = vi.fn((_deadline: number, fn: () => Promise<unknown>) => fn());
  const temporal = {
    connection: { withDeadline },
    client: {
      schedule: { getHandle: (id: string) => ({ describe: () => options.describe(id) }) },
      workflow: { list },
    },
    // The SDK's handle and execution types carry far more than the read uses.
  } as unknown as CronRunsConnection;
  return { temporal, withDeadline };
}

describe("scheduledFunctions", () => {
  it("keeps the functions whose cron is declared and not paused", () => {
    const cron = (id: string, paused: boolean) =>
      defineFunction({ id, workflowType: "w", cron: { schedule: "* * * * *", paused } });
    const triggered = defineFunction({
      id: "triggered",
      workflowType: "w",
      trigger: "model-catalog/refresh.requested",
    });
    const registry = createRegistry([cron("on", false), cron("off", true), triggered]);
    expect(scheduledFunctions(registry)).toEqual([
      { functionId: "on", trigger: null, workflowType: "w", schedule: "* * * * *" },
    ]);
  });
});

describe("readCronRuns", () => {
  it("reads each Schedule and the newest completed run, a triggered cron's by its tick jobs", async () => {
    const { temporal, withDeadline } = connection({
      describe: async (id) => ({
        state: { paused: id === "cron:refresh" },
        info: { createdAt: CREATED },
      }),
      completed: {
        'TemporalScheduledById = "cron:ticker" AND WorkflowType = "tickWorkflow" AND ExecutionStatus = "Completed"':
          COMPLETED,
        'WorkflowId STARTS_WITH "refresh:#cron:" AND WorkflowType = "refreshWorkflow" AND ExecutionStatus = "Completed"':
          COMPLETED,
      },
    });
    const before = Date.now();
    expect(await readCronRuns(temporal, FUNCTIONS, 10_000)).toEqual(
      new Map([
        [
          "ticker",
          { schedule: { kind: "active", createdAt: CREATED }, lastCompletedAt: COMPLETED },
        ],
        [
          "refresh",
          { schedule: { kind: "paused", createdAt: CREATED }, lastCompletedAt: COMPLETED },
        ],
      ]),
    );
    expect(withDeadline).toHaveBeenCalledTimes(1);
    expect(withDeadline.mock.calls[0]?.[0]).toBeGreaterThanOrEqual(before + 10_000);
  });

  it("reports a Schedule that doesn't exist, and a cron with no completed run", async () => {
    const { temporal } = connection({
      describe: (id) => Promise.reject(new ScheduleNotFoundError("not found", id)),
      completed: {},
    });
    expect((await readCronRuns(temporal, FUNCTIONS, 10_000)).get("ticker")).toEqual({
      schedule: { kind: "missing" },
      lastCompletedAt: null,
    });
  });

  it("rejects when a request fails", async () => {
    const { temporal } = connection({
      describe: () => Promise.reject(new Error("unavailable")),
      completed: {},
    });
    await expect(readCronRuns(temporal, FUNCTIONS, 10_000)).rejects.toThrow("unavailable");
  });

  it("rejects a completed run listed without its close time", async () => {
    const { temporal } = connection({
      describe: async () => ({ state: { paused: false }, info: { createdAt: CREATED } }),
      completed: {
        'TemporalScheduledById = "cron:ticker" AND WorkflowType = "tickWorkflow" AND ExecutionStatus = "Completed"':
          null,
      },
    });
    await expect(readCronRuns(temporal, FUNCTIONS, 10_000)).rejects.toThrow("with no time");
  });
});
