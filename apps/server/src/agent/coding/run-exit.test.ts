import { describe, expect, it } from "vitest";
import { CodingRunFailureSchema, CodingRunReportSchema } from "./run-exit.js";

describe("CodingRunFailureSchema", () => {
  it("accepts a coding run's failure with its phase", () => {
    expect(
      CodingRunFailureSchema.safeParse({
        type: "coding_run_failed",
        details: [{ kind: "coding_run_failed", phase: "exiting" }],
      }).success,
    ).toBe(true);
  });

  it.each([
    ["another type", { type: "Error", details: [] }],
    [
      "an unknown phase",
      { type: "coding_run_failed", details: [{ kind: "coding_run_failed", phase: "x" }] },
    ],
    [
      "extra details",
      {
        type: "coding_run_failed",
        details: [{ kind: "coding_run_failed", phase: "planning" }, {}],
      },
    ],
  ])("refuses %s", (_label, failure) => {
    expect(CodingRunFailureSchema.safeParse(failure).success).toBe(false);
  });
});

describe("CodingRunReportSchema", () => {
  const report = {
    functionId: "coding-task-start",
    jobId: "coding-task-start:task-start-t",
    reason: "terminated",
    failure: null,
    event: { name: "coding/task/start", id: "task-start-t", data: { taskId: "t" } },
  };

  it("reads a coding run's report whatever its failure", () => {
    expect(
      CodingRunReportSchema.parse({ ...report, failure: { type: "Error", details: [] } }),
    ).toMatchObject({
      functionId: "coding-task-start",
      event: { data: { taskId: "t" } },
    });
  });

  it("refuses another function's report", () => {
    expect(CodingRunReportSchema.safeParse({ ...report, functionId: "observer" }).success).toBe(
      false,
    );
  });
});
