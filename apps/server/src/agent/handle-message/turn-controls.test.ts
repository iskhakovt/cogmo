import { describe, expect, it } from "vitest";
import type { FailTurnVerdict } from "./turn-activities.js";
import { abandonAnswer, decideAtSafePoint, supersededByEnd } from "./turn-controls.js";

describe("decideAtSafePoint", () => {
  const flags = [false, true] as const;

  it("ends a terminal turn before a pending abandon and a recorded interrupt", () => {
    for (const status of ["completed", "interrupted", "failed"] as const) {
      for (const abandonPending of flags) {
        for (const interruptRequested of flags) {
          expect(decideAtSafePoint({ status, abandonPending, interruptRequested })).toEqual({
            kind: "terminal",
          });
        }
      }
    }
  });

  it("takes a pending abandon on a held turn before a recorded interrupt", () => {
    for (const status of ["open", "paused"] as const) {
      for (const interruptRequested of flags) {
        expect(decideAtSafePoint({ status, abandonPending: true, interruptRequested })).toEqual({
          kind: "abandon",
        });
      }
    }
  });

  it("takes a recorded interrupt on a held turn with no abandon pending", () => {
    for (const status of ["open", "paused"] as const) {
      expect(
        decideAtSafePoint({ status, abandonPending: false, interruptRequested: true }),
      ).toEqual({ kind: "interrupt" });
    }
  });

  it("goes on with a held turn, no abandon pending and no interrupt recorded", () => {
    for (const status of ["open", "paused"] as const) {
      expect(
        decideAtSafePoint({ status, abandonPending: false, interruptRequested: false }),
      ).toEqual({ kind: "go_on" });
    }
  });
});

describe("abandonAnswer", () => {
  it.each<[FailTurnVerdict | { kind: "conversation_not_found" }]>([
    [
      {
        kind: "armed",
        turnId: "t",
        lastErroredAt: "2026-12-21T00:00:00.000Z",
        cooldownSeconds: 60,
        consecutiveFailures: 1,
        causeClass: "B",
      },
    ],
    [{ kind: "failed", turnId: "t", stageRun: null }],
    [{ kind: "no_turn" }],
    [{ kind: "superseded" }],
    [{ kind: "conversation_not_found" }],
  ])("answers %o abandoned", (verdict) => {
    expect(abandonAnswer(verdict)).toEqual({ kind: "abandoned" });
  });

  it.each(["completed", "failed"] as const)(
    "answers a turn another writer settled %s superseded by that status",
    (status) => {
      expect(abandonAnswer({ kind: "settled", turnId: "t", status })).toEqual({
        kind: "superseded",
        by: status,
      });
    },
  );

  it("answers a turn the interrupt settled superseded by the interrupt", () => {
    expect(abandonAnswer({ kind: "settled", turnId: "t", status: "interrupted" })).toEqual({
      kind: "superseded",
      by: "interrupt",
    });
  });
});

describe("supersededByEnd", () => {
  it("supersedes a request pending at a completion by it", () => {
    expect(supersededByEnd("completed")).toBe("completed");
  });

  it("supersedes a request pending at an interrupt's end by the interrupt", () => {
    expect(supersededByEnd("interrupted")).toBe("interrupt");
  });

  it("supersedes a request pending at any other end by a failure", () => {
    for (const outcome of ["skipped", "superseded", "failed"] as const) {
      expect(supersededByEnd(outcome)).toBe("failed");
    }
  });
});
