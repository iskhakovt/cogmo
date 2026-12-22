import {
  ActivityFailure,
  ApplicationFailure,
  CancelledFailure,
  RetryState,
  TimeoutFailure,
  TimeoutType,
} from "@temporalio/common";
import { describe, expect, it } from "vitest";
import { DEFAULT_MAX_ITERATIONS } from "../loop.js";
import type { IterationCall } from "./llm-iteration.js";
import {
  degradedEventFields,
  failKindOf,
  isPausing,
  MAX_ITERATIONS,
  planCallGroups,
  shouldContinueAsNew,
} from "./turn-plan.js";

function call(position: number, parallelSafe: boolean): IterationCall {
  return { position, parallelSafe, retry: "safe" };
}

const positions = (groups: ReadonlyArray<ReadonlyArray<IterationCall>>) =>
  groups.map((group) => group.map((c) => c.position));

describe("planCallGroups", () => {
  it("runs consecutive parallel-safe calls as one group and any other call alone, in order", () => {
    const calls = [call(0, true), call(1, true), call(2, true), call(3, false), call(4, true)];
    expect(positions(planCallGroups(calls, 50))).toEqual([[0, 1, 2], [3], [4]]);
  });

  it("splits a run of parallel-safe calls into groups of at most the limit", () => {
    const calls = Array.from({ length: 7 }, (_, i) => call(i, true));
    expect(positions(planCallGroups(calls, 3))).toEqual([[0, 1, 2], [3, 4, 5], [6]]);
  });

  it("keeps two serial calls apart and returns no group for no calls", () => {
    expect(positions(planCallGroups([call(0, false), call(1, false)], 50))).toEqual([[0], [1]]);
    expect(planCallGroups([], 50)).toEqual([]);
  });

  it("carries each call's retry class through", () => {
    const once: IterationCall = {
      position: 0,
      parallelSafe: true,
      retry: "once",
    };
    expect(planCallGroups([once], 50)).toEqual([[once]]);
  });
});

describe("shouldContinueAsNew", () => {
  const at = { continueAsNewSuggested: false, historyLength: 10, progressed: true };

  it("continues past the limit or on the server's suggestion", () => {
    expect(shouldContinueAsNew(at, 100)).toBe(false);
    expect(shouldContinueAsNew({ ...at, historyLength: 101 }, 100)).toBe(true);
    expect(shouldContinueAsNew({ ...at, continueAsNewSuggested: true }, 100)).toBe(true);
  });

  it("never continues before the run has made progress, so a continued run makes progress", () => {
    expect(
      shouldContinueAsNew(
        { continueAsNewSuggested: true, historyLength: 1_000, progressed: false },
        100,
      ),
    ).toBe(false);
  });
});

function activityFailure(cause: Error): ActivityFailure {
  return new ActivityFailure(
    "failed",
    "llmIteration",
    "1",
    RetryState.MAXIMUM_ATTEMPTS_REACHED,
    "w",
    cause,
  );
}

describe("failKindOf", () => {
  it("reads a timeout as timed_out", () => {
    const timeout = new TimeoutFailure("timed out", undefined, TimeoutType.HEARTBEAT);
    expect(failKindOf(activityFailure(timeout))).toBe("timed_out");
  });

  it("reads a provider failure as its kind and anything else as internal", () => {
    for (const kind of ["provider_unavailable", "auth", "billing", "bad_request"] as const) {
      const cause = ApplicationFailure.create({ type: kind, message: kind, details: [{ kind }] });
      expect(failKindOf(activityFailure(cause))).toBe(kind);
    }
    const bug = ApplicationFailure.create({ type: "TypeError", message: "bug" });
    expect(failKindOf(activityFailure(bug))).toBe("internal");
  });

  it("reads a local activity's own failure out of attempts: a timeout timed_out, else internal", () => {
    const timeout = new TimeoutFailure("timed out", undefined, TimeoutType.START_TO_CLOSE);
    expect(failKindOf(timeout)).toBe("timed_out");
    const bug = ApplicationFailure.create({ type: "Error", message: "flags", nonRetryable: true });
    expect(failKindOf(bug)).toBe("internal");
  });

  it("rethrows a cancellation and an error that isn't an activity's failure", () => {
    const cancelled = activityFailure(new CancelledFailure("cancelled"));
    expect(() => failKindOf(cancelled)).toThrow(cancelled);
    const other = new Error("workflow bug");
    expect(() => failKindOf(other)).toThrow(other);
  });
});

describe("isPausing", () => {
  it("pauses on auth, billing, provider_unavailable and timed_out", () => {
    for (const kind of ["auth", "billing", "provider_unavailable", "timed_out"] as const) {
      expect(isPausing(kind)).toBe(true);
    }
  });

  it("fails on every other kind", () => {
    for (const kind of [
      "internal",
      "abandoned",
      "bad_request",
      "cancelled",
      "terminated",
      "operator",
    ] as const) {
      expect(isPausing(kind)).toBe(false);
    }
  });

  it("pauses a timeout or a pausing provider kind out of attempts, and fails a bad request or a bug", () => {
    const timeout = new TimeoutFailure("timed out", undefined, TimeoutType.START_TO_CLOSE);
    expect(isPausing(failKindOf(activityFailure(timeout)))).toBe(true);
    const unavailable = ApplicationFailure.create({
      type: "provider_unavailable",
      message: "provider_unavailable",
      details: [{ kind: "provider_unavailable" }],
    });
    expect(isPausing(failKindOf(activityFailure(unavailable)))).toBe(true);
    const badRequest = ApplicationFailure.create({
      type: "bad_request",
      message: "bad_request",
      details: [{ kind: "bad_request" }],
    });
    expect(isPausing(failKindOf(activityFailure(badRequest)))).toBe(false);
    const bug = ApplicationFailure.create({ type: "TypeError", message: "bug" });
    expect(isPausing(failKindOf(activityFailure(bug)))).toBe(false);
  });
});

describe("degradedEventFields", () => {
  it("carries the closed reason, with no subtype at the cap", () => {
    expect(degradedEventFields("iteration_cap")).toEqual({
      subtype: null,
      reason: "iteration_cap",
    });
    expect(degradedEventFields("stuck_loop")).toEqual({
      subtype: "stuck_loop",
      reason: "stuck_loop",
    });
  });
});

describe("MAX_ITERATIONS", () => {
  it("is the loop's iteration cap, which degradedReply's cap row expects", () => {
    expect(MAX_ITERATIONS).toBe(DEFAULT_MAX_ITERATIONS);
  });
});
