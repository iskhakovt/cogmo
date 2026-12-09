import {
  ActivityFailure,
  ApplicationFailure,
  CancelledFailure,
  RetryState,
} from "@temporalio/common";
import { match } from "ts-pattern";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { readActivityFailure } from "./activity-failure.js";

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
    const other = new Error("other");
    expect(() => readActivityFailure(other, DetailsSchema)).toThrow(other);
  });
});
