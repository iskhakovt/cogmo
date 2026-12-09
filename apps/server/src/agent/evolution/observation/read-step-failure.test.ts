import {
  ActivityFailure,
  ApplicationFailure,
  CancelledFailure,
  RetryState,
  TimeoutFailure,
  TimeoutType,
} from "@temporalio/common";
import { describe, expect, it } from "vitest";
import { readStepFailure } from "./read-step-failure.js";

function activityFailure(cause: Error): ActivityFailure {
  return new ActivityFailure(
    "failed",
    "observeMemoryTurn",
    "1",
    RetryState.MAXIMUM_ATTEMPTS_REACHED,
    "w",
    cause,
  );
}

describe("readStepFailure", () => {
  it.each([TimeoutType.START_TO_CLOSE, TimeoutType.HEARTBEAT])(
    "reads a timeout (%s) as timed_out, not the turn's failure",
    (timeoutType) => {
      const timeout = new TimeoutFailure("activity timed out", undefined, timeoutType);
      expect(readStepFailure("observeMemoryTurn", activityFailure(timeout))).toEqual({
        step: "observeMemoryTurn",
        kind: "timed_out",
      });
    },
  );

  it.each(["extraction_unavailable", "retain_unavailable", "config"] as const)(
    "reads a returned %s as its kind",
    (kind) => {
      const cause = ApplicationFailure.create({ type: kind, message: kind, details: [{ kind }] });
      expect(readStepFailure("observeCorrectionTurn", activityFailure(cause))).toEqual({
        step: "observeCorrectionTurn",
        kind,
      });
    },
  );

  it("reads anything else the step threw as internal", () => {
    const cause = ApplicationFailure.create({ message: "observeMemoryTurn failed" });
    expect(readStepFailure("observeMemoryTurn", activityFailure(cause))).toEqual({
      step: "observeMemoryTurn",
      kind: "internal",
    });
  });

  it("rethrows a cancellation and an error that is no activity's failure", () => {
    const cancelled = new CancelledFailure("cancelled");
    expect(() => readStepFailure("observeMemoryTurn", cancelled)).toThrow(cancelled);
    const bug = new TypeError("bug");
    expect(() => readStepFailure("observeMemoryTurn", bug)).toThrow(bug);
  });
});
