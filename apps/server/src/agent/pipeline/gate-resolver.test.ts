import { describe, expect, it } from "vitest";
import type { PipelineGateDecision } from "../../inngest/events.js";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import { failedResolutionNotice, gateNotice, timeoutWaiterOf } from "./gate-resolver.js";
import type { ResolveGateOutcome } from "./resolve-gate.js";

const advanced: ResolveGateOutcome = { kind: "advanced", stageIndex: 2, iteration: 0 };
const TOO_LATE = { kind: "too_late" };
const STOPPED = { kind: "run_stopped" };

type Stale = Extract<ResolveGateOutcome, { kind: "stale" }>;
const staleAt = (overrides: Partial<Stale>): Stale => ({
  kind: "stale",
  status: "running",
  stageIndex: 2,
  iteration: 0,
  gateStageIndex: 1,
  gateIteration: 0,
  nextStageIndex: 2,
  pastGate: true,
  appliedByThis: false,
  ...overrides,
});
/** The run sits on the stage right after the approve gate. */
const staleAdvanced = staleAt({});
/** The run was cancelled at the approve gate. */
const staleCancelled = staleAt({ status: "cancelled", stageIndex: 1, pastGate: false });
/** The same positions, where the run's recorded claim is this resolution's own. */
const ownAdvanced = staleAt({ appliedByThis: true });
const ownCancelled = staleAt({
  status: "cancelled",
  stageIndex: 1,
  pastGate: false,
  appliedByThis: true,
});
const ownCompleted = staleAt({
  status: "completed",
  stageIndex: 1,
  nextStageIndex: null,
  appliedByThis: true,
});

function resolvedEvent(decision: PipelineGateDecision): FlowEventOf<"pipeline/gate.resolved"> {
  const gate = { runId: "run-1", gateKey: "run-1:1:0", conversationId: "conv-1" };
  return {
    name: "pipeline/gate.resolved",
    id: `resolved-${decision}`,
    data:
      decision === "approved" || decision === "cancelled"
        ? { ...gate, decision }
        : { ...gate, decision, waiter: 0 },
  };
}

describe("timeoutWaiterOf", () => {
  it("is a timeout's waiter, 0 included, and null for a tap", () => {
    expect(timeoutWaiterOf(resolvedEvent("timeout_abort").data)).toBe(0);
    expect(timeoutWaiterOf(resolvedEvent("approved").data)).toBeNull();
  });
});

describe("gateNotice", () => {
  it.each([
    ["approved", advanced, null],
    ["timeout_proceed", advanced, { kind: "timeout_proceeding" }],
    ["approved", { kind: "completed" }, { kind: "completed", timedOut: false }],
    ["timeout_proceed", { kind: "completed" }, { kind: "completed", timedOut: true }],
    ["cancelled", { kind: "cancelled" }, { kind: "cancelled", timedOut: false }],
    ["timeout_abort", { kind: "cancelled" }, { kind: "cancelled", timedOut: true }],
    ["timeout_abort", { kind: "not_found" }, null],
  ] as const)("%s + %o → %s", (decision, outcome, expected) => {
    expect(gateNotice(decision, outcome)).toEqual(expected);
  });

  it.each([
    // A tap whose decision didn't take is told so.
    ["approved", staleCancelled, TOO_LATE],
    ["cancelled", staleAdvanced, TOO_LATE],
    // A decision that already stands, applied by another resolution — a tap
    // racing the timeout — which sent its own notice.
    ["approved", staleAdvanced, null],
    ["timeout_proceed", staleAdvanced, null],
    ["timeout_abort", staleCancelled, null],
    ["cancelled", staleCancelled, null],
    ["timeout_abort", staleAdvanced, null],
    // A run that failed at the gate wasn't resolved: a tap is told it stopped.
    ["approved", staleAt({ status: "failed", stageIndex: 1, pastGate: false }), STOPPED],
    ["timeout_proceed", staleAt({ status: "failed", stageIndex: 1, pastGate: false }), null],
    // A tapped cancellation against a run that ended at a later stage.
    ["cancelled", staleAt({ status: "cancelled", stageIndex: 3 }), TOO_LATE],
    ["cancelled", staleAt({ status: "failed" }), STOPPED],
  ] as const)("claimed by another resolution: %s + %o → %s", (decision, outcome, expected) => {
    expect(gateNotice(decision, outcome)).toEqual(expected);
  });

  it.each([
    // Its own claim, re-run after the commit, with its effect exactly in place:
    // sends the notice the first run of the step died before sending.
    ["cancelled", ownCancelled, { kind: "cancelled", timedOut: false }],
    ["timeout_abort", ownCancelled, { kind: "cancelled", timedOut: true }],
    ["approved", ownCompleted, { kind: "completed", timedOut: false }],
    ["timeout_proceed", ownAdvanced, { kind: "timeout_proceeding" }],
    ["approved", ownAdvanced, null],
    // Once the run has moved on from that position, a notice would describe
    // something this resolution didn't do.
    ["timeout_proceed", staleAt({ status: "failed", appliedByThis: true }), null],
    ["timeout_proceed", staleAt({ stageIndex: 3, appliedByThis: true }), null],
  ] as const)("its own claim: %s + %o → %s", (decision, outcome, expected) => {
    expect(gateNotice(decision, outcome)).toEqual(expected);
  });
});

describe("failedResolutionNotice", () => {
  it.each([
    // Still parked: a tap hears its decision didn't apply; a timeout that
    // couldn't be applied has failed the run.
    ["approved", { kind: "parked" }, { kind: "tap_failed" }],
    ["timeout_proceed", { kind: "failed" }, { kind: "timeout_failed" }],
    // This resolution committed and lost its result, its notice with it. A
    // next stage that has parked meanwhile still leaves the notice true.
    ["approved", ownAdvanced, null],
    [
      "timeout_proceed",
      staleAt({ status: "waiting_gate", appliedByThis: true }),
      { kind: "timeout_proceeding" },
    ],
    ["timeout_abort", ownCancelled, { kind: "cancelled", timedOut: true }],
    // Another resolution moved the run, which is healthy.
    ["approved", staleAdvanced, null],
    ["cancelled", staleAdvanced, TOO_LATE],
    // Another waiter of the same gate has replaced the timeout's.
    ["timeout_proceed", staleAt({ status: "waiting_gate", stageIndex: 1, pastGate: false }), null],
    // A run parked on a later gate is not this gate still open.
    ["approved", staleAt({ status: "waiting_gate", stageIndex: 3 }), null],
    ["timeout_abort", { kind: "not_found" }, null],
  ] as const)("%s + %o → %s", (decision, inspection, expected) => {
    expect(failedResolutionNotice(decision, inspection)).toEqual(expected);
  });
});
