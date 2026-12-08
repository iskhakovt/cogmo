import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { buildPipelineStageDueEvent, type PipelineGateDecision } from "../../inngest/events.js";
import type { FlowEventOf } from "../../temporal/flow/types.js";
import { fakeRunInTx } from "../../test/factories.js";
import { failedResolutionFollowUps, gateFollowUps, gateNotice } from "./gate-resolver.js";
import { inspectFailedResolution, type ResolveGateOutcome } from "./resolve-gate.js";
import type { PipelineRunRow, PipelineRunStore, PipelineRunWithDefinition } from "./store/index.js";

const base = { conversationId: "conv-1", pipelineName: "issue-to-pr" };
const TOO_LATE = "arrived after the checkpoint had already been resolved";
const advanced: ResolveGateOutcome = {
  kind: "advanced",
  ...base,
  nextStage: "build",
  iteration: 0,
};

type Stale = Extract<ResolveGateOutcome, { kind: "stale" }>;
const staleAt = (overrides: Partial<Stale>): Stale => ({
  kind: "stale",
  ...base,
  status: "running",
  currentStage: "build",
  iteration: 0,
  gateStage: "approve",
  gateIteration: 0,
  nextStage: "build",
  pastGate: true,
  appliedByThis: false,
  ...overrides,
});
/** The run sits on the stage right after the approve gate. */
const staleAdvanced = staleAt({});
/** The run was cancelled at the approve gate. */
const staleCancelled = staleAt({ status: "cancelled", currentStage: "approve", pastGate: false });
/** The same positions, where the run's recorded claim is this resolution's own. */
const ownAdvanced = staleAt({ appliedByThis: true });
const ownCancelled = staleAt({
  status: "cancelled",
  currentStage: "approve",
  pastGate: false,
  appliedByThis: true,
});
const ownCompleted = staleAt({
  status: "completed",
  currentStage: "approve",
  nextStage: null,
  appliedByThis: true,
});

function resolvedEvent(decision: PipelineGateDecision): FlowEventOf<"pipeline/gate.resolved"> {
  return {
    name: "pipeline/gate.resolved",
    id: `resolved-${decision}`,
    data: { runId: "run-1", gateKey: "run-1:approve:0", conversationId: "conv-1", decision },
  };
}

function runAt(
  status: PipelineRunRow["status"],
  currentStage: string,
  gateResolution: PipelineRunRow["gateResolution"],
): PipelineRunRow {
  return {
    id: "run-1",
    definitionId: "def-1",
    conversationId: "conv-1",
    status,
    currentStage,
    iteration: 0,
    stageOutputs: {},
    failureReason: null,
    failureDetail: null,
    gateResolution,
    idempotencyKey: "k1",
    createdAt: new Date("2026-09-12T00:00:00Z"),
  };
}

/** The run at a position, joined to a gate → build → gate definition. */
function loadedAt(
  status: PipelineRunRow["status"],
  currentStage: string,
  gateResolution: PipelineRunRow["gateResolution"],
): PipelineRunWithDefinition {
  return {
    run: runAt(status, currentStage, gateResolution),
    definition: {
      id: "def-1",
      userId: "user-1",
      name: "issue-to-pr",
      version: 1,
      sourceText: "source",
      compiled: {
        name: "issue-to-pr",
        trigger: { kind: "command", phrase: "issue to pr" },
        stages: [
          {
            id: "approve",
            kind: "gate",
            instructions: "Approve?",
            gate: { timeout: "1d", onTimeout: { kind: "abort" } },
          },
          { id: "build", kind: "agentic", instructions: "Build." },
          {
            id: "sign-off",
            kind: "gate",
            instructions: "Happy?",
            gate: { timeout: "1d", onTimeout: { kind: "proceed" } },
          },
        ],
      },
      active: true,
      createdAt: new Date("2026-09-12T00:00:00Z"),
    },
  };
}

/** The resolving workflow whose resolution failed. */
const FAILED_RUN = "pipeline-gate-resolver:failed";
/** The gate claim that failed resolution would have recorded. */
const OWN_CLAIM = { gateKey: "run-1:approve:0", resolverRunId: FAILED_RUN };

/**
 * The follow-ups of a resolution that failed for good, from the inspection
 * the resolver's activity makes of `loaded`, as the workflow composes them.
 */
async function afterFailure(
  decision: PipelineGateDecision,
  loaded: PipelineRunWithDefinition | undefined,
) {
  const runStore = mock<PipelineRunStore>();
  runStore.getRunWithDefinition.mockResolvedValue(loaded);
  runStore.failRun.mockResolvedValue({ kind: "failed", conversationId: "conv-1" });
  const tap = decision === "approved" || decision === "cancelled";
  const inspection = await inspectFailedResolution(
    { runInTx: fakeRunInTx, runStore },
    {
      runId: "run-1",
      gateKey: "run-1:approve:0",
      resolverRunId: FAILED_RUN,
      failParkedRunWith: tap ? null : { reason: "gate_resolution_error", detail: "TypeError" },
    },
  );
  return { followUps: failedResolutionFollowUps(resolvedEvent(decision), inspection), runStore };
}

const names = (followUps: { events: ReadonlyArray<{ name: string }> }) =>
  followUps.events.map((event) => event.name);

describe("gateNotice", () => {
  it.each([
    ["approved", advanced, null],
    ["timeout_proceed", advanced, 'pipeline "issue-to-pr" is proceeding to "build"'],
    ["approved", { kind: "completed", ...base }, '✅ Pipeline "issue-to-pr" completed.'],
    ["timeout_proceed", { kind: "completed", ...base }, "timed out — pipeline"],
    ["cancelled", { kind: "cancelled", ...base }, '❌ Pipeline "issue-to-pr" cancelled.'],
    ["timeout_abort", { kind: "cancelled", ...base }, "was cancelled"],
    ["timeout_abort", { kind: "not_found" }, null],
  ] as const)("%s + %o → %s", (decision, outcome, expected) => {
    const notice = gateNotice(decision, outcome);
    if (expected === null) expect(notice).toBeNull();
    else expect(notice).toContain(expected);
  });

  it.each([
    // A tap whose decision didn't take is told so.
    ["approved", staleCancelled, TOO_LATE],
    ["cancelled", staleAdvanced, "was not applied"],
    // A decision that already stands, applied by another resolution — a tap
    // racing the timeout — which sent its own notice.
    ["approved", staleAdvanced, null],
    ["timeout_proceed", staleAdvanced, null],
    ["timeout_abort", staleCancelled, null],
    ["cancelled", staleCancelled, null],
    ["timeout_abort", staleAdvanced, null],
    // A run that failed at the gate wasn't resolved: a tap is told it stopped.
    [
      "approved",
      staleAt({ status: "failed", currentStage: "approve", pastGate: false }),
      "the pipeline run has already stopped",
    ],
    [
      "timeout_proceed",
      staleAt({ status: "failed", currentStage: "approve", pastGate: false }),
      null,
    ],
    // A tapped cancellation against a run that ended at a later stage.
    ["cancelled", staleAt({ status: "cancelled", currentStage: "sign-off" }), TOO_LATE],
    ["cancelled", staleAt({ status: "failed" }), "the pipeline run has already stopped"],
  ] as const)("claimed by another resolution: %s + %o → %s", (decision, outcome, expected) => {
    const notice = gateNotice(decision, outcome);
    if (expected === null) expect(notice).toBeNull();
    else expect(notice).toContain(expected);
  });

  it.each([
    // Its own claim, re-run after the commit, with its effect exactly in place:
    // sends the notice the first run of the step died before sending.
    ["cancelled", ownCancelled, '❌ Pipeline "issue-to-pr" cancelled.'],
    ["timeout_abort", ownCancelled, "was cancelled"],
    ["approved", ownCompleted, '✅ Pipeline "issue-to-pr" completed.'],
    ["timeout_proceed", ownAdvanced, 'is proceeding to "build"'],
    ["approved", ownAdvanced, null],
    // Once the run has moved on from that position, a notice would describe
    // something this resolution didn't do.
    ["timeout_proceed", staleAt({ status: "failed", appliedByThis: true }), null],
    ["timeout_proceed", staleAt({ currentStage: "sign-off", appliedByThis: true }), null],
  ] as const)("its own claim: %s + %o → %s", (decision, outcome, expected) => {
    const notice = gateNotice(decision, outcome);
    if (expected === null) expect(notice).toBeNull();
    else expect(notice).toContain(expected);
  });
});

describe("gateFollowUps", () => {
  it("settles the gate, then sends the next stage, and stays quiet on a tapped approval", () => {
    const followUps = gateFollowUps(resolvedEvent("approved"), advanced);

    expect(followUps.events).toEqual([
      {
        name: "pipeline/gate.settled",
        id: "resolved-approved:pipeline-gate-resolver:emit-gate-settled",
        data: { runId: "run-1", gateKey: "run-1:approve:0" },
      },
      {
        name: "pipeline/stage.due",
        id: "pipeline-stage-due-run-1-build-0",
        data: { runId: "run-1", conversationId: "conv-1", stageId: "build", iteration: 0 },
      },
    ]);
    expect(followUps.notice).toBeNull();
  });

  it("keys the next stage on the run cursor, as the stage runner's own emits are", () => {
    const [, due] = gateFollowUps(resolvedEvent("approved"), advanced).events;
    const runnerEvent = buildPipelineStageDueEvent({
      runId: "run-1",
      conversationId: "conv-1",
      stageId: "build",
      iteration: 0,
    });

    expect(due).toEqual({ name: runnerEvent.name, id: runnerEvent.id, data: runnerEvent.data });
  });

  it("notifies the conversation when a timeout cancels the run, without sending a stage", () => {
    const followUps = gateFollowUps(resolvedEvent("timeout_abort"), { kind: "cancelled", ...base });

    expect(names(followUps)).toEqual(["pipeline/gate.settled"]);
    expect(followUps.notice).toBe('⏱ Checkpoint timed out — pipeline "issue-to-pr" was cancelled.');
  });

  it("tells a tap that lost the race it was not applied", () => {
    const followUps = gateFollowUps(resolvedEvent("approved"), staleCancelled);

    expect(names(followUps)).toEqual(["pipeline/gate.settled"]);
    expect(followUps.notice).toContain(TOO_LATE);
  });

  it("stays silent when a timeout lost to a tap with the same effect", () => {
    // The tap advanced the run (silently, as taps do); the queued timeout must
    // not then announce that the checkpoint timed out.
    expect(gateFollowUps(resolvedEvent("timeout_proceed"), staleAdvanced).notice).toBeNull();
  });

  it("re-sends the next stage when this resolution's own claim already stands", () => {
    const followUps = gateFollowUps(resolvedEvent("approved"), ownAdvanced);

    expect(followUps.events.map((event) => event.id)).toContain("pipeline-stage-due-run-1-build-0");
    expect(followUps.notice).toBeNull();
  });

  it("leaves the next stage to the resolution that claimed the gate", () => {
    expect(names(gateFollowUps(resolvedEvent("approved"), staleAdvanced))).toEqual([
      "pipeline/gate.settled",
    ]);
  });

  it("doesn't re-send a next stage that has already parked", () => {
    const parked = staleAt({ status: "waiting_gate", appliedByThis: true });
    expect(names(gateFollowUps(resolvedEvent("approved"), parked))).toEqual([
      "pipeline/gate.settled",
    ]);
  });

  it("sends the lost notice when its own cancellation had already been applied", () => {
    expect(gateFollowUps(resolvedEvent("timeout_abort"), ownCancelled).notice).toBe(
      '⏱ Checkpoint timed out — pipeline "issue-to-pr" was cancelled.',
    );
  });

  it("doesn't re-send a stage the run has already moved beyond", () => {
    const beyond = staleAt({ currentStage: "sign-off", appliedByThis: true });
    expect(names(gateFollowUps(resolvedEvent("timeout_proceed"), beyond))).toEqual([
      "pipeline/gate.settled",
    ]);
  });

  it("neither settles nor notifies for a run that does not exist", () => {
    expect(gateFollowUps(resolvedEvent("timeout_abort"), { kind: "not_found" })).toEqual({
      events: [],
      notice: null,
    });
  });
});

describe("failedResolutionFollowUps", () => {
  it("tells the user a tapped decision didn't apply while the gate is still parked", async () => {
    const { followUps, runStore } = await afterFailure(
      "approved",
      loadedAt("waiting_gate", "approve", null),
    );

    expect(runStore.failRun).not.toHaveBeenCalled();
    expect(followUps.events).toEqual([]);
    expect(followUps.notice).toContain("will resolve on its timeout");
  });

  it("fails the run when a timeout can't be applied, since no waiter remains", async () => {
    const { followUps, runStore } = await afterFailure(
      "timeout_proceed",
      loadedAt("waiting_gate", "approve", null),
    );

    expect(runStore.failRun).toHaveBeenCalledWith(expect.anything(), "run-1", {
      reason: "gate_resolution_error",
      detail: "TypeError",
    });
    expect(followUps.events).toEqual([]);
    expect(followUps.notice).toContain("the run has stopped");
  });

  it("finishes a resolution that committed before a later step failed, without failing the run", async () => {
    // The flip and advance committed under this resolution's claim; a
    // follow-up then failed. Re-sending is safe: the waiter cancel is
    // idempotent and the next stage is keyed on the run cursor.
    const { followUps, runStore } = await afterFailure(
      "approved",
      loadedAt("running", "build", OWN_CLAIM),
    );

    expect(runStore.failRun).not.toHaveBeenCalled();
    expect(followUps.events.map((event) => event.id)).toEqual([
      "resolved-approved:pipeline-gate-resolver:emit-gate-settled",
      "pipeline-stage-due-run-1-build-0",
    ]);
    expect(followUps.notice).toBeNull();
  });

  it("doesn't re-send a next stage that has already parked, but still delivers the lost notice", async () => {
    const { followUps } = await afterFailure(
      "timeout_proceed",
      loadedAt("waiting_gate", "build", OWN_CLAIM),
    );

    expect(names(followUps)).toEqual(["pipeline/gate.settled"]);
    expect(followUps.notice).toBe(
      '⏱ Checkpoint timed out — pipeline "issue-to-pr" is proceeding to "build".',
    );
  });

  it("delivers the notice of a committed cancellation whose follow-up failed", async () => {
    const { followUps, runStore } = await afterFailure(
      "timeout_abort",
      loadedAt("cancelled", "approve", OWN_CLAIM),
    );

    expect(runStore.failRun).not.toHaveBeenCalled();
    expect(followUps.notice).toBe('⏱ Checkpoint timed out — pipeline "issue-to-pr" was cancelled.');
  });

  it("leaves a run another resolution moved alone", async () => {
    // The timeout advanced the run; the tap queued behind it failed. Its
    // failure says nothing about the run, which is healthy.
    const { followUps, runStore } = await afterFailure(
      "approved",
      loadedAt("running", "build", {
        gateKey: "run-1:approve:0",
        resolverRunId: "pipeline-gate-resolver:timeout",
      }),
    );

    expect(runStore.failRun).not.toHaveBeenCalled();
    expect(names(followUps)).not.toContain("pipeline/stage.due");
    expect(followUps.notice).toBeNull();
  });

  it("tells a tap that another resolution's opposite decision stands", async () => {
    const { followUps } = await afterFailure(
      "cancelled",
      loadedAt("running", "build", {
        gateKey: "run-1:approve:0",
        resolverRunId: "pipeline-gate-resolver:timeout",
      }),
    );

    expect(followUps.notice).toContain(TOO_LATE);
  });

  it("doesn't treat a run parked on a later gate as this gate still open", async () => {
    const { followUps, runStore } = await afterFailure(
      "approved",
      loadedAt("waiting_gate", "sign-off", { gateKey: "run-1:approve:0", resolverRunId: "other" }),
    );

    expect(runStore.failRun).not.toHaveBeenCalled();
    expect(followUps.notice).toBeNull();
  });

  it("does nothing for a run that no longer exists", async () => {
    const { followUps, runStore } = await afterFailure("timeout_abort", undefined);

    expect(runStore.failRun).not.toHaveBeenCalled();
    expect(followUps).toEqual({ events: [], notice: null });
  });
});
