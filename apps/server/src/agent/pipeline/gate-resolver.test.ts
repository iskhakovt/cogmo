import { describe, expect, it } from "vitest";
import { buildPipelineStageDueEvent, type PipelineGateDecision } from "../../inngest/events.js";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import {
  failedResolutionFollowUps,
  gateFollowUps,
  gateNotice,
  timeoutWaiterOf,
} from "./gate-resolver.js";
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

const names = (followUps: { events: ReadonlyArray<{ name: string }> }) =>
  followUps.events.map((event) => event.name);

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

describe("gateFollowUps", () => {
  it("sends the next stage, and stays quiet on a tapped approval", () => {
    const followUps = gateFollowUps(resolvedEvent("approved"), advanced);

    expect(followUps.events).toEqual([
      {
        name: "pipeline/stage.due",
        id: "pipeline-stage-due-run-1-2-0",
        data: { runId: "run-1", conversationId: "conv-1", stageIndex: 2, iteration: 0 },
      },
    ]);
    expect(followUps.notice).toBeNull();
  });

  it("keys the next stage on the run cursor, as the stage runner's own emits are", () => {
    const [due] = gateFollowUps(resolvedEvent("approved"), advanced).events;
    const runnerEvent = buildPipelineStageDueEvent({
      runId: "run-1",
      conversationId: "conv-1",
      stageIndex: 2,
      iteration: 0,
    });

    expect(due).toEqual({ name: runnerEvent.name, id: runnerEvent.id, data: runnerEvent.data });
  });

  it("notifies the conversation when a timeout cancels the run, without sending a stage", () => {
    const followUps = gateFollowUps(resolvedEvent("timeout_abort"), { kind: "cancelled" });

    expect(names(followUps)).toEqual([]);
    expect(followUps.notice).toEqual({ kind: "cancelled", timedOut: true });
  });

  it("tells a tap that lost the race it was not applied", () => {
    const followUps = gateFollowUps(resolvedEvent("approved"), staleCancelled);

    expect(names(followUps)).toEqual([]);
    expect(followUps.notice).toEqual(TOO_LATE);
  });

  it("stays silent when a timeout lost to a tap with the same effect", () => {
    // The tap advanced the run (silently, as taps do); the queued timeout must
    // not then announce that the checkpoint timed out.
    expect(gateFollowUps(resolvedEvent("timeout_proceed"), staleAdvanced).notice).toBeNull();
  });

  it("re-sends the next stage when this resolution's own claim already stands", () => {
    const followUps = gateFollowUps(resolvedEvent("approved"), ownAdvanced);

    expect(followUps.events.map((event) => event.id)).toContain("pipeline-stage-due-run-1-2-0");
    expect(followUps.notice).toBeNull();
  });

  it("leaves the next stage to the resolution that claimed the gate", () => {
    expect(names(gateFollowUps(resolvedEvent("approved"), staleAdvanced))).toEqual([]);
  });

  it("doesn't re-send a next stage that has already parked", () => {
    const parked = staleAt({ status: "waiting_gate", appliedByThis: true });
    expect(names(gateFollowUps(resolvedEvent("approved"), parked))).toEqual([]);
  });

  it("sends the lost notice when its own cancellation had already been applied", () => {
    expect(gateFollowUps(resolvedEvent("timeout_abort"), ownCancelled).notice).toEqual({
      kind: "cancelled",
      timedOut: true,
    });
  });

  it("doesn't re-send a stage the run has already moved beyond", () => {
    const beyond = staleAt({ stageIndex: 3, appliedByThis: true });
    expect(names(gateFollowUps(resolvedEvent("timeout_proceed"), beyond))).toEqual([]);
  });

  it("neither sends nor notifies for a run that does not exist", () => {
    expect(gateFollowUps(resolvedEvent("timeout_abort"), { kind: "not_found" })).toEqual({
      events: [],
      notice: null,
    });
  });
});

describe("failedResolutionFollowUps", () => {
  it("tells the user a tapped decision didn't apply while the gate is still parked", () => {
    const followUps = failedResolutionFollowUps(resolvedEvent("approved"), { kind: "parked" });

    expect(followUps.events).toEqual([]);
    expect(followUps.notice).toEqual({ kind: "tap_failed" });
  });

  it("says the run has stopped when a timeout couldn't be applied and failed it", () => {
    const followUps = failedResolutionFollowUps(resolvedEvent("timeout_proceed"), {
      kind: "failed",
    });

    expect(followUps.events).toEqual([]);
    expect(followUps.notice).toEqual({ kind: "timeout_failed" });
  });

  it("finishes a resolution that committed before a later step failed", () => {
    // The flip and advance committed under this resolution's claim; a
    // follow-up then failed. Re-sending is safe: the next stage is keyed on
    // the run cursor.
    const followUps = failedResolutionFollowUps(resolvedEvent("approved"), ownAdvanced);

    expect(followUps.events.map((event) => event.id)).toEqual(["pipeline-stage-due-run-1-2-0"]);
    expect(followUps.notice).toBeNull();
  });

  it("doesn't re-send a next stage that has already parked, but still delivers the lost notice", () => {
    const followUps = failedResolutionFollowUps(
      resolvedEvent("timeout_proceed"),
      staleAt({ status: "waiting_gate", appliedByThis: true }),
    );

    expect(names(followUps)).toEqual([]);
    expect(followUps.notice).toEqual({ kind: "timeout_proceeding" });
  });

  it("delivers the notice of a committed cancellation whose follow-up failed", () => {
    const followUps = failedResolutionFollowUps(resolvedEvent("timeout_abort"), ownCancelled);

    expect(followUps.notice).toEqual({ kind: "cancelled", timedOut: true });
  });

  it("leaves a run another resolution moved alone", () => {
    // The timeout advanced the run; the tap queued behind it failed. Its
    // failure says nothing about the run, which is healthy.
    const followUps = failedResolutionFollowUps(resolvedEvent("approved"), staleAdvanced);

    expect(names(followUps)).not.toContain("pipeline/stage.due");
    expect(followUps.notice).toBeNull();
  });

  it("tells a tap that another resolution's opposite decision stands", () => {
    const followUps = failedResolutionFollowUps(resolvedEvent("cancelled"), staleAdvanced);

    expect(followUps.notice).toEqual(TOO_LATE);
  });

  it("says nothing for a timeout another waiter of the same gate has replaced", () => {
    const followUps = failedResolutionFollowUps(
      resolvedEvent("timeout_proceed"),
      staleAt({ status: "waiting_gate", stageIndex: 1, pastGate: false }),
    );

    expect(followUps).toEqual({ events: [], notice: null });
  });

  it("doesn't treat a run parked on a later gate as this gate still open", () => {
    const followUps = failedResolutionFollowUps(
      resolvedEvent("approved"),
      staleAt({ status: "waiting_gate", stageIndex: 3 }),
    );

    expect(followUps.notice).toBeNull();
  });

  it("does nothing for a run that no longer exists", () => {
    expect(
      failedResolutionFollowUps(resolvedEvent("timeout_abort"), { kind: "not_found" }),
    ).toEqual({ events: [], notice: null });
  });
});
