import {
  ActivityFailure,
  ApplicationFailure,
  CancelledFailure,
  ChildWorkflowFailure,
  RetryState,
  TimeoutFailure,
  TimeoutType,
} from "@temporalio/common";
import { match } from "ts-pattern";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { activityCauseOf, readActivityFailure } from "./activity-failure.js";

const DetailsSchema = z.object({ kind: z.literal("bad_request"), field: z.string() });

function activityFailure(cause: Error): ActivityFailure {
  return new ActivityFailure("failed", "lookup", "1", RetryState.NON_RETRYABLE_FAILURE, "w", cause);
}

describe("readActivityFailure", () => {
  it("reads a typed failure as the parsed error, which a caller matches exhaustively", () => {
    const cause = ApplicationFailure.create({
      type: "bad_request",
      nonRetryable: true,
      details: [{ kind: "bad_request", field: "x" }],
    });
    const read = readActivityFailure(activityFailure(cause), DetailsSchema);
    const field = match(read)
      .with({ kind: "bad_request" }, (error) => error.field)
      .with({ kind: "internal" }, () => null)
      .exhaustive();
    expect([read, field]).toEqual([{ kind: "bad_request", field: "x" }, "x"]);
  });

  it("reads an untyped failure as internal", () => {
    const cause = ApplicationFailure.create({ type: "TypeError", message: "bug" });
    expect(readActivityFailure(activityFailure(cause), DetailsSchema)).toEqual({
      kind: "internal",
    });
  });

  it("rethrows a cancellation and anything that isn't an activity failure", () => {
    const cancelled = activityFailure(new CancelledFailure("cancelled"));
    expect(() => readActivityFailure(cancelled, DetailsSchema)).toThrow(cancelled);
    expect(() => readActivityFailure(new CancelledFailure("own"), DetailsSchema)).toThrow(
      CancelledFailure,
    );
    const other = new Error("other");
    expect(() => readActivityFailure(other, DetailsSchema)).toThrow(other);
    const child = new ChildWorkflowFailure(
      "ns",
      { workflowId: "child", runId: "1" },
      "child",
      RetryState.NON_RETRYABLE_FAILURE,
    );
    expect(() => readActivityFailure(child, DetailsSchema)).toThrow(child);
  });

  it("reads a local activity's own failure out of attempts as an activity failure", () => {
    const typed = ApplicationFailure.create({
      type: "bad_request",
      nonRetryable: true,
      details: [{ kind: "bad_request", field: "y" }],
    });
    expect(readActivityFailure(typed, DetailsSchema)).toEqual({ kind: "bad_request", field: "y" });
    const bug = ApplicationFailure.create({ type: "TypeError", message: "bug" });
    expect(readActivityFailure(bug, DetailsSchema)).toEqual({ kind: "internal" });
    const timeout = new TimeoutFailure("timed out", undefined, TimeoutType.START_TO_CLOSE);
    expect(readActivityFailure(timeout, DetailsSchema)).toEqual({ kind: "internal" });
  });
});

describe("activityCauseOf", () => {
  it("is an ActivityFailure's cause, and a local activity's failure itself", () => {
    const timeout = new TimeoutFailure("timed out", undefined, TimeoutType.START_TO_CLOSE);
    expect(activityCauseOf(activityFailure(timeout))).toBe(timeout);
    expect(activityCauseOf(timeout)).toBe(timeout);
  });
});
