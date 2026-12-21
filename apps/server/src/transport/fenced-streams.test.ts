import { describe, expect, it } from "vitest";
import { type ClosedSessionStream, isStreamCovered } from "./fenced-streams.js";

function stream(overrides?: Partial<ClosedSessionStream>): ClosedSessionStream {
  return {
    sessionId: "s1",
    openedAtIteration: 1,
    replaced: false,
    carried: true,
    closedCleanly: true,
    mediaSent: [],
    iterations: [
      { iteration: 1, lease: 11, complete: true, tookBack: false },
      { iteration: 2, lease: 21, complete: true, tookBack: false },
    ],
    ...overrides,
  };
}

const SEALED = [
  { iteration: 1, lease: 11 },
  { iteration: 2, lease: 21 },
];

describe("isStreamCovered", () => {
  it("covers a session opened by iteration 1 that holds every sealed iteration and closed cleanly", () => {
    expect(isStreamCovered(stream(), SEALED)).toBe(true);
  });

  it.each([
    ["opened by a later iteration", { openedAtIteration: 2 }],
    ["opened by an append", { openedAtIteration: null }],
    ["holding a replacing handle", { replaced: true }],
    ["closed with an error", { closedCleanly: false }],
    [
      "absent from iteration 2",
      { iterations: [{ iteration: 1, lease: 11, complete: true, tookBack: false }] },
    ],
    [
      "showing iteration 2 under a superseded lease",
      {
        iterations: [
          { iteration: 1, lease: 11, complete: true, tookBack: false },
          { iteration: 2, lease: 20, complete: true, tookBack: false },
        ],
      },
    ],
    [
      "missing a push of iteration 2",
      {
        iterations: [
          { iteration: 1, lease: 11, complete: true, tookBack: false },
          { iteration: 2, lease: 21, complete: false, tookBack: false },
        ],
      },
    ],
    [
      "sent a take-back for iteration 1",
      {
        iterations: [
          { iteration: 1, lease: 11, complete: true, tookBack: true },
          { iteration: 2, lease: 21, complete: true, tookBack: false },
        ],
      },
    ],
  ])("leaves a session %s to final delivery", (_case, overrides: Partial<ClosedSessionStream>) => {
    expect(isStreamCovered(stream(overrides), SEALED)).toBe(false);
  });
});
