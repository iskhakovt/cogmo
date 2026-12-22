import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../logger.js";
import {
  type StalledWorkflows,
  type StalledWorkflowsCheckBounds,
  stalledWorkflowsCheck,
} from "./stalled-workflows-check.js";

const NOW = new Date("2026-12-22T09:00:00.000Z");
const BOUNDS: StalledWorkflowsCheckBounds = { unreadAfterMs: 5 * 60_000, readDeadlineMs: 10_000 };
const NONE: StalledWorkflows = { kind: "reported", count: 0, sample: [] };
const ONE: StalledWorkflows = {
  kind: "reported",
  count: 1,
  sample: [{ workflowId: "lane:chat:0194a000", workflowType: "laneWorkflow" }],
};
const STALE = {
  status: "warn",
  reason: "stale",
  output: "stale: stalled workflows could not be read for too long",
  observedValue: 301,
  detail: null,
};

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("stalledWorkflowsCheck", () => {
  const clock = { now: NOW };

  afterEach(() => {
    clock.now = NOW;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function start(result: () => Promise<StalledWorkflows>) {
    const read = vi.fn(result);
    const check = stalledWorkflowsCheck({ read, wall: () => clock.now, bounds: BOUNDS });
    return { check, read };
  }

  async function readingOver(value: StalledWorkflows) {
    const { check } = start(async () => value);
    check.evaluate(0);
    await settle();
    return check.evaluate(0);
  }

  it("is the temporal entry, passing before its first read", () => {
    const { check } = start(async () => ONE);
    expect([check.check, check.componentId]).toEqual(["workflows:stalled", "temporal"]);
    expect(check.evaluate(0)).toEqual({ status: "pass", observedValue: null });
  });

  it("passes when no workflow is stalled", async () => {
    expect(await readingOver(NONE)).toEqual({ status: "pass", observedValue: null });
  });

  it("warns wedged without names when the stalled workflows could not be listed", async () => {
    expect(await readingOver({ kind: "reported", count: 2, sample: null })).toMatchObject({
      status: "warn",
      reason: "wedged",
      detail: "count=2 sample=unread",
    });
  });

  it("warns wedged on the first read that finds one, naming the sample in the detail only", async () => {
    expect(
      await readingOver({
        kind: "reported",
        count: 7,
        sample: [
          { workflowId: "lane:chat:0194a000", workflowType: "laneWorkflow" },
          { workflowId: "debounce:idle:0194a001", workflowType: "windowWorkflow" },
        ],
      }),
    ).toEqual({
      status: "warn",
      reason: "wedged",
      output: "wedged: a workflow's tasks keep failing",
      observedValue: null,
      detail: "count=7 laneWorkflow=lane:chat:0194a000 windowWorkflow=debounce:idle:0194a001",
    });
  });

  it("warns unsupported when the server doesn't report failing workflow tasks", async () => {
    expect(await readingOver({ kind: "unsupported" })).toEqual({
      status: "warn",
      reason: "unsupported",
      output: "unsupported: the Temporal server does not report failing workflow tasks",
      observedValue: null,
      detail: null,
    });
  });

  it("passes again once a read finds none", async () => {
    const { check, read } = start(async () => ONE);
    check.evaluate(0);
    await settle();
    read.mockResolvedValue(NONE);
    expect(check.evaluate(0)).toMatchObject({ status: "warn", reason: "wedged" });
    await settle();
    expect(check.evaluate(0)).toEqual({ status: "pass", observedValue: null });
  });

  it("keeps the last verdict while reads fail, then warns stale past 5 minutes", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const { check, read } = start(async () => ONE);
    check.evaluate(0);
    await settle();
    read.mockRejectedValue(new Error("unavailable"));
    clock.now = new Date(NOW.getTime() + BOUNDS.unreadAfterMs);
    expect(check.evaluate(0)).toMatchObject({ status: "warn", reason: "wedged" });
    await settle();
    clock.now = new Date(NOW.getTime() + BOUNDS.unreadAfterMs + 1_000);
    expect(check.evaluate(0)).toEqual(STALE);
  });

  it("warns stale when no read has ever succeeded, a hung one included", async () => {
    const { check, read } = start(() => new Promise(() => {}));
    check.evaluate(0);
    clock.now = new Date(NOW.getTime() + BOUNDS.unreadAfterMs + 1_000);
    expect(check.evaluate(0)).toEqual(STALE);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("logs a read past its deadline", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const { check } = start(() => new Promise(() => {}));
    check.evaluate(0);
    await vi.advanceTimersByTimeAsync(BOUNDS.readDeadlineMs);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      "liveness: reading stalled workflows failed",
    );
  });
});
