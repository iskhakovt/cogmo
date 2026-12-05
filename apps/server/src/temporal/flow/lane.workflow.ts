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
import { applicationFailureOf } from "../activity-failure.js";
import type { FlowActivities } from "./activities.js";
import { enqueueSignal, laneStateQuery } from "./messages.js";
import type { ApplicationFailureInfo, FailureReason, Job, LaneArgs, LaneState } from "./types.js";

/** Jobs one run starts before it continues as new. */
const JOBS_PER_RUN = 200;
/** Signals one run accepts before it continues as new; the server refuses past 10,000. */
const SIGNALS_PER_RUN = 2_000;
/** Queued jobs past which the lane raises an alarm. */
const BACKLOG_ALARM = 1_000;
/** The largest queue a continue-as-new carries; the server refuses a payload past 2 MB. */
const CARRY_LIMIT_BYTES = 1_500_000;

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
  | { kind: "failed"; reason: FailureReason; failure: ApplicationFailureInfo | null };

function failureOf(error: ChildWorkflowFailure): Extract<JobOutcome, { kind: "failed" }> {
  const reason = match(error.cause)
    .with(P.instanceOf(TimeoutFailure), () => "timed_out" as const)
    .with(P.instanceOf(CancelledFailure), () => "cancelled" as const)
    .with(P.instanceOf(TerminatedFailure), () => "terminated" as const)
    .otherwise(() => "failed" as const);
  return { kind: "failed", reason, failure: applicationFailureOf(error.cause) };
}

async function runJob(job: Job): Promise<JobOutcome> {
  try {
    const child = await startChild(job.workflowType, {
      workflowId: job.jobId,
      args: [job.event],
      workflowIdReusePolicy: "REJECT_DUPLICATE",
    });
    await child.result();
    return { kind: "ran" };
  } catch (error) {
    if (error instanceof WorkflowExecutionAlreadyStartedError) return { kind: "duplicate" };
    if (error instanceof ChildWorkflowFailure) return failureOf(error);
    if (isCancellation(error)) throw error;
    return { kind: "failed", reason: "lane_error", failure: null };
  }
}

async function report(job: Job, outcome: Extract<JobOutcome, { kind: "failed" }>): Promise<void> {
  const { functionId, jobId, event } = job;
  try {
    await reportFailure({
      functionId,
      jobId,
      event,
      reason: outcome.reason,
      failure: outcome.failure,
    });
  } catch (error) {
    if (isCancellation(error)) throw error;
    // Out of attempts: the domain's sweepers and reconcilers are the backstop.
    log.error("lane job failure unreported", { jobId, reason: outcome.reason, error });
  }
}

export async function laneWorkflow(args: LaneArgs): Promise<LaneState> {
  const queue: Job[] = [...args.carried];
  const running = new Set<string>();
  const counts = { ran: 0, duplicates: 0, failed: 0, signals: 0 };
  let started = 0;
  let backlogAlarmed = false;
  let skipAlarmed = false;
  let laneError: unknown = null;

  setHandler(enqueueSignal, (job) => {
    counts.signals += 1;
    if (!queue.some((queued) => queued.jobId === job.jobId)) queue.push(job);
  });
  const state = (): LaneState => ({
    ...counts,
    queued: queue.map((job) => job.jobId),
    running: [...running],
  });
  setHandler(laneStateQuery, state);

  const wantsContinueAsNew = () =>
    started >= JOBS_PER_RUN ||
    counts.signals >= SIGNALS_PER_RUN ||
    workflowInfo().continueAsNewSuggested;
  const queueFits = () => JSON.stringify(queue).length <= CARRY_LIMIT_BYTES;
  const canStart = () =>
    running.size < args.limit && queue.length > 0 && (!wantsContinueAsNew() || !queueFits());
  const alarm = (kind: "backlog" | "continue_as_new_skipped") =>
    laneAlarm({ laneId: args.laneId, kind, queued: queue.length });

  const start = (job: Job) => {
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
    while (canStart()) {
      const job = queue.shift();
      if (job !== undefined) start(job);
    }
    if (queue.length >= BACKLOG_ALARM && !backlogAlarmed) {
      backlogAlarmed = true;
      await alarm("backlog");
    }
    if (running.size === 0) {
      await condition(allHandlersFinished);
      if (queue.length === 0) return state();
      if (wantsContinueAsNew()) {
        if (queueFits()) return continueAsNew<typeof laneWorkflow>({ ...args, carried: queue });
        if (!skipAlarmed) {
          skipAlarmed = true;
          await alarm("continue_as_new_skipped");
        }
      }
      continue;
    }
    await condition(
      () =>
        laneError !== null ||
        running.size === 0 ||
        canStart() ||
        (queue.length >= BACKLOG_ALARM && !backlogAlarmed),
    );
    if (laneError !== null) throw laneError;
  }
}
