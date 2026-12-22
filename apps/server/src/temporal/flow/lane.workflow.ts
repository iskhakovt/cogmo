/**
 * One concurrency key's queue (design/orchestration-temporal.md → Lane). It
 * runs each job as a child workflow, at most `limit` at once, in arrival
 * order, and completes once nothing is queued or running.
 */

import { WorkflowExecutionAlreadyStartedError } from "@temporalio/common";
import {
  allHandlersFinished,
  CancelledFailure,
  ChildWorkflowFailure,
  condition,
  continueAsNew,
  isCancellation,
  log,
  proxyActivities,
  setHandler,
  startChild,
  TerminatedFailure,
  TimeoutFailure,
  workflowInfo,
} from "@temporalio/workflow";
import { match, P } from "ts-pattern";
import { loggableError } from "../../util/loggable-error.js";
import { applicationFailureOf } from "../activity-failure.js";
import type { FlowActivities } from "./activities.js";
import { enqueueSignal, laneStateQuery } from "./messages.js";
import type {
  ApplicationFailureInfo,
  FailureReason,
  Job,
  LaneAlarm,
  LaneArgs,
  LaneState,
} from "./types.js";

const { reportFailure } = proxyActivities<FlowActivities>({
  startToCloseTimeout: "30s",
  retry: { initialInterval: "1s", maximumInterval: "30s", maximumAttempts: 10 },
});
const { laneAlarm } = proxyActivities<FlowActivities>({
  startToCloseTimeout: "10s",
  retry: { maximumAttempts: 3 },
});

type JobOutcome =
  | { kind: "ran" }
  | { kind: "duplicate" }
  | {
      kind: "failed";
      reason: FailureReason;
      failure: ApplicationFailureInfo | null;
      /** The child's first execution's run id; absent when it never started. */
      childRunId: string | null;
    };

function failureOf(
  error: ChildWorkflowFailure,
  childRunId: string | null,
): Extract<JobOutcome, { kind: "failed" }> {
  const reason = match(error.cause)
    .with(P.instanceOf(TimeoutFailure), () => "timed_out" as const)
    .with(P.instanceOf(CancelledFailure), () => "cancelled" as const)
    .with(P.instanceOf(TerminatedFailure), () => "terminated" as const)
    .otherwise(() => "failed" as const);
  return { kind: "failed", reason, failure: applicationFailureOf(error.cause), childRunId };
}

async function runJob(job: Job): Promise<JobOutcome> {
  let childRunId: string | null = null;
  try {
    const child = await startChild(job.workflowType, {
      workflowId: job.jobId,
      args: [job.event],
      workflowIdReusePolicy: "REJECT_DUPLICATE",
    });
    childRunId = child.firstExecutionRunId;
    await child.result();
    return { kind: "ran" };
  } catch (error) {
    if (error instanceof WorkflowExecutionAlreadyStartedError) return { kind: "duplicate" };
    if (error instanceof ChildWorkflowFailure) return failureOf(error, childRunId);
    if (isCancellation(error)) throw error;
    return { kind: "failed", reason: "lane_error", failure: null, childRunId };
  }
}

async function report(job: Job, outcome: Extract<JobOutcome, { kind: "failed" }>): Promise<void> {
  const { functionId, jobId, event } = job;
  try {
    await reportFailure({
      functionId,
      jobId,
      ...(outcome.childRunId !== null && { childRunId: outcome.childRunId }),
      event,
      reason: outcome.reason,
      failure: outcome.failure,
    });
  } catch (error) {
    if (isCancellation(error)) throw error;
    // Out of attempts: the domain's sweepers and reconcilers are the backstop.
    log.error("lane job failure unreported", {
      jobId,
      reason: outcome.reason,
      err: loggableError(error),
    });
  }
}

export async function laneWorkflow(args: LaneArgs): Promise<LaneState> {
  const { caps } = args;
  const queue: Job[] = [...args.carried];
  const running = new Set<string>();
  const counts = { ran: 0, duplicates: 0, failed: 0, signals: 0 };
  let started = 0;
  let backlogAlarmed = false;
  let skipAlarmed = false;
  let laneError: unknown = null;

  setHandler(enqueueSignal, (job) => {
    counts.signals += 1;
    // A redelivery of a queued or running job is the same job.
    if (running.has(job.jobId) || queue.some((queued) => queued.jobId === job.jobId)) return;
    queue.push(job);
  });
  const state = (): LaneState => ({
    ...counts,
    queued: queue.map((job) => job.jobId),
    running: [...running],
  });
  setHandler(laneStateQuery, state);

  const wantsContinueAsNew = () =>
    started >= caps.jobsPerRun ||
    counts.signals >= caps.signalsPerRun ||
    workflowInfo().continueAsNewSuggested;
  const carry = (): LaneArgs => ({ ...args, carried: queue });
  const queueFits = () =>
    new TextEncoder().encode(JSON.stringify(carry())).byteLength <= caps.carryLimitBytes;
  const canStart = () =>
    running.size < args.limit && queue.length > 0 && (!wantsContinueAsNew() || !queueFits());
  async function alarm(kind: LaneAlarm["kind"], queued: number): Promise<void> {
    try {
      await laneAlarm({ laneId: args.laneId, kind, queued });
    } catch (error) {
      if (isCancellation(error)) throw error;
      log.error("lane alarm failed", { laneId: args.laneId, kind, err: loggableError(error) });
    }
  }

  const start = (job: Job) => {
    // The slot is freed only by the start that took it.
    if (running.has(job.jobId)) return;
    running.add(job.jobId);
    started += 1;
    runJob(job)
      .then((outcome) =>
        match(outcome)
          .with({ kind: "ran" }, () => {
            counts.ran += 1;
          })
          .with({ kind: "duplicate" }, () => {
            counts.duplicates += 1;
          })
          .with({ kind: "failed" }, (failed) => {
            counts.failed += 1;
            return report(job, failed);
          })
          .exhaustive(),
      )
      .catch((error: unknown) => {
        laneError = error;
      })
      .finally(() => running.delete(job.jobId));
  };

  for (;;) {
    let skippedWith: number | null = null;
    while (canStart()) {
      // Starting past the continue-as-new point means the queue is too large to carry.
      if (!skipAlarmed && wantsContinueAsNew()) {
        skipAlarmed = true;
        skippedWith = queue.length;
      }
      const job = queue.shift();
      if (job !== undefined) start(job);
    }
    if (skippedWith !== null) await alarm("continue_as_new_skipped", skippedWith);
    if (queue.length >= caps.backlogAlarm && !backlogAlarmed) {
      backlogAlarmed = true;
      await alarm("backlog", queue.length);
    }
    if (running.size === 0) {
      await condition(allHandlersFinished);
      if (queue.length === 0) return state();
      if (wantsContinueAsNew() && queueFits()) {
        return continueAsNew<typeof laneWorkflow>(carry());
      }
      continue;
    }
    await condition(
      () =>
        laneError !== null ||
        running.size === 0 ||
        canStart() ||
        (queue.length >= caps.backlogAlarm && !backlogAlarmed),
    );
    if (laneError !== null) throw laneError;
  }
}
