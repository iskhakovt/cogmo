import { describe, expect, expectTypeOf, it } from "vitest";
import type { TurnPhase } from "../handle-message.workflow.js";
import {
  parseTurnControlArgs,
  rejectTurnControl,
  type TurnControlPhase,
  TurnControlRequestSchema,
  type TurnControlState,
} from "./turn-control.js";

const RUNNING_PHASES = ["preparing", "model", "tools", "closing"] as const;
const CLOSED_PHASES = ["admitting", "finishing", "failing", "done"] as const;

function state(
  phase: TurnControlPhase,
  overrides: Partial<TurnControlState> = {},
): TurnControlState {
  return {
    phase,
    pending: { resumeNow: false, abandon: false },
    pausing: null,
    accepting: true,
    ...overrides,
  };
}

const paused = (generation: number): TurnControlPhase => ({ kind: "paused", generation });
const resume = (generation: number) => ({ action: "resume_now", generation }) as const;
const abandon = { action: "abandon" } as const;

describe("rejectTurnControl", () => {
  it("reads every phase of the workflow", () => {
    expectTypeOf<TurnPhase>().toExtend<TurnControlPhase>();
    expectTypeOf<TurnControlPhase["kind"]>().toEqualTypeOf<TurnPhase["kind"]>();
  });

  it("accepts a resume of the paused generation", () => {
    expect(rejectTurnControl(state(paused(2)), resume(2))).toBeNull();
  });

  it.each([...RUNNING_PHASES, ...CLOSED_PHASES])("refuses a resume in %s as not_paused", (kind) => {
    expect(rejectTurnControl(state({ kind }), resume(1))).toBe("not_paused");
  });

  it("refuses a resume of the generation the turn is pausing at as phase, another as not_paused", () => {
    expect(rejectTurnControl(state({ kind: "model" }, { pausing: 2 }), resume(2))).toBe("phase");
    expect(rejectTurnControl(state({ kind: "preparing" }, { pausing: 1 }), resume(1))).toBe(
      "phase",
    );
    expect(rejectTurnControl(state({ kind: "model" }, { pausing: 2 }), resume(1))).toBe(
      "not_paused",
    );
  });

  it("accepts an abandon while the turn is pausing", () => {
    expect(rejectTurnControl(state({ kind: "model" }, { pausing: 1 }), abandon)).toBeNull();
  });

  it("refuses a resume of another generation as stale_generation, an earlier or a later one", () => {
    expect(rejectTurnControl(state(paused(2)), resume(1))).toBe("stale_generation");
    expect(rejectTurnControl(state(paused(2)), resume(3))).toBe("stale_generation");
  });

  it("refuses a resume while another is pending, and takes one beside a pending abandon", () => {
    expect(
      rejectTurnControl(
        state(paused(1), { pending: { resumeNow: true, abandon: false } }),
        resume(1),
      ),
    ).toBe("pending");
    expect(
      rejectTurnControl(
        state(paused(1), { pending: { resumeNow: false, abandon: true } }),
        resume(1),
      ),
    ).toBeNull();
  });

  it.each([...RUNNING_PHASES, "paused"] as const)("accepts an abandon in %s", (kind) => {
    const phase: TurnControlPhase = kind === "paused" ? paused(1) : { kind };
    expect(rejectTurnControl(state(phase), abandon)).toBeNull();
  });

  it.each(CLOSED_PHASES)("refuses an abandon in %s as phase", (kind) => {
    expect(rejectTurnControl(state({ kind }), abandon)).toBe("phase");
  });

  it("refuses an abandon while another is pending, and takes one beside a pending resume", () => {
    expect(
      rejectTurnControl(
        state({ kind: "model" }, { pending: { resumeNow: false, abandon: true } }),
        abandon,
      ),
    ).toBe("pending");
    expect(
      rejectTurnControl(
        state(paused(1), { pending: { resumeNow: true, abandon: false } }),
        abandon,
      ),
    ).toBeNull();
  });

  it("refuses either action as phase once the run stops accepting, a valid one included", () => {
    expect(rejectTurnControl(state(paused(1), { accepting: false }), resume(1))).toBe("phase");
    expect(rejectTurnControl(state({ kind: "model" }, { accepting: false }), abandon)).toBe(
      "phase",
    );
  });
});

describe("TurnControlRequestSchema", () => {
  it("parses each action, and refuses a generation before the first pause or a field of another action", () => {
    expect(TurnControlRequestSchema.parse(resume(1))).toEqual(resume(1));
    expect(TurnControlRequestSchema.parse(abandon)).toEqual(abandon);
    for (const bad of [
      { action: "resume_now", generation: 0 },
      { action: "resume_now" },
      { action: "abandon", generation: 1 },
      { action: "interrupt" },
    ]) {
      expect(TurnControlRequestSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("parseTurnControlArgs", () => {
  it("returns the one request of a valid argument list", () => {
    expect(parseTurnControlArgs([resume(2)])).toEqual(resume(2));
    expect(parseTurnControlArgs([abandon])).toEqual(abandon);
  });

  it.each<[string, ReadonlyArray<unknown>]>([
    ["an extra field", [{ action: "abandon", label: "text" }]],
    ["a second argument", [abandon, "text"]],
    ["no argument", []],
    ["an unknown action", [{ action: "interrupt" }]],
    ["a non-object", ["abandon"]],
  ])("refuses %s", (_label, args) => {
    expect(parseTurnControlArgs(args)).toBeNull();
  });
});
