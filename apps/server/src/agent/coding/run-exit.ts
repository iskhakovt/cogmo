/**
 * What a coding run's workflow and its activities exchange about the run's
 * end (design/coding-delegation.md → Orchestration on Temporal): the exit an
 * owned write reports, the failure a recording activity throws, the cause the
 * workflow's catch records, and the failure a run reports to the lane.
 * Workflow-safe: Zod and types only, so the workflow bundle imports it.
 */

import { z } from "zod";
import type { CodingTaskStatus } from "./store/index.js";
import { CodingTaskFailureReasonSchema } from "./types.js";

const CODING_TASK_STATUSES = [
  "queued",
  "planning",
  "awaiting_approval",
  "executing",
  "pending_verify",
  "verifying",
  "pending_fix",
  "pushed",
  "pr_open",
  "failed",
  "cancelled",
] as const satisfies ReadonlyArray<CodingTaskStatus>;

/**
 * How an owned write ended the run. `recorded`: the task is `failed` under
 * the run's token, with `reason`. `left`: the run no longer owns the task;
 * `ended` when it is terminal under another writer (a Cancel), `moved` when
 * a successor or a parked status holds it.
 */
export const RunExitSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("recorded"), reason: CodingTaskFailureReasonSchema }),
  z.object({
    kind: z.literal("left"),
    via: z.enum(["ended", "moved"]),
    status: z.enum(CODING_TASK_STATUSES),
  }),
]);
export type RunExit = z.infer<typeof RunExitSchema>;

/** `resultActivity`'s dispositions for a forward activity: both exits are outcomes. */
export const RUN_EXIT_DISPOSITIONS = { recorded: "outcome", left: "outcome" } as const;

/** The failure type `recordingActivity` throws once it has recorded a throw at source. */
export const RECORDED_AT_SOURCE = "recorded_at_source";

/** The detail of a `recorded_at_source` failure. */
export const RecordedAtSourceSchema = z.object({
  kind: z.literal(RECORDED_AT_SOURCE),
  exit: RunExitSchema,
});

/**
 * Why the workflow's catch records the run's failure. `lost`: an activity
 * timed out, or a worker shutdown failed it. `failed`: an activity threw
 * untyped, `type` being the class the scrub interceptor recorded.
 * `cancelled`: the workflow's own cancellation.
 */
export type RunFailureCause =
  | { kind: "lost"; activity: string }
  | { kind: "failed"; activity: string; type: string }
  | { kind: "cancelled" };

/** The plan workflow's phases, readable through `codingRunStateQuery`. */
export const PLAN_PHASES = [
  "claiming",
  "checking_credentials",
  "allocating",
  "pulling_image",
  "creating_sandbox",
  "planning",
  "parking",
  "notifying",
  "exiting",
] as const;

/** The execute workflow's phases, readable through `codingRunStateQuery`. */
export const EXECUTE_PHASES = [
  "claiming",
  "checking",
  "resuming",
  "checking_credentials",
  "pulling_image",
  "creating_sandbox",
  "executing",
  "handing_off",
  "notifying",
  "exiting",
] as const;

/** The verify workflow's phases, readable through `codingRunStateQuery`. */
export const VERIFY_PHASES = [
  "claiming",
  "reading_timeout",
  "checking_credentials",
  "pulling_image",
  "creating_sandbox",
  "staging",
  "awaiting_install",
  "verifying",
  "publishing",
  "pushing",
  "releasing",
  "presubmit",
  "handing_back",
  "failing_presubmit",
  "marking_pushed",
  "opening_pr",
  "recording_pr",
  "exiting",
] as const;

type RunPhase =
  (typeof PLAN_PHASES)[number] | (typeof EXECUTE_PHASES)[number] | (typeof VERIFY_PHASES)[number];

/** Every coding run's phases, as the lane's report carries them. */
const RUN_PHASES = [
  "claiming",
  "checking",
  "resuming",
  "checking_credentials",
  "allocating",
  "pulling_image",
  "creating_sandbox",
  "planning",
  "executing",
  "parking",
  "handing_off",
  "notifying",
  "reading_timeout",
  "staging",
  "awaiting_install",
  "verifying",
  "publishing",
  "pushing",
  "releasing",
  "presubmit",
  "handing_back",
  "failing_presubmit",
  "marking_pushed",
  "opening_pr",
  "recording_pr",
  "exiting",
] as const satisfies ReadonlyArray<RunPhase>;

/** Compiles only while `RUN_PHASES` names every workflow's phases. */
const RUN_PHASES_COMPLETE: Exclude<RunPhase, (typeof RUN_PHASES)[number]> extends never
  ? true
  : never = true;
void RUN_PHASES_COMPLETE;

/** The type of the failure a coding run's workflow reports to the lane. */
export const CODING_RUN_FAILED = "coding_run_failed";

/** What the lane's report of a coding run carries as its failure: its type and the run's phase. */
export const CodingRunFailureSchema = z.object({
  type: z.literal(CODING_RUN_FAILED),
  details: z.tuple([z.object({ kind: z.literal(CODING_RUN_FAILED), phase: z.enum(RUN_PHASES) })]),
});

/** The coding orchestrators whose lane reports `coding-task-run-failed` reconciles. */
export const CODING_RUN_FUNCTIONS = [
  "coding-task-start",
  "coding-task-execute",
  "coding-task-execute-fix",
  "coding-task-verify",
] as const;
export type CodingRunFunction = (typeof CODING_RUN_FUNCTIONS)[number];

/**
 * The lane's report of a coding run, as `coding-task-run-failed` reads it:
 * the trigger's ids, and the failure, parsed apart so a failure the schema
 * refuses still leaves the report.
 */
export const CodingRunReportSchema = z.object({
  functionId: z.enum(CODING_RUN_FUNCTIONS),
  jobId: z.string(),
  childRunId: z.string().optional(),
  reason: z.string(),
  failure: z.unknown(),
  event: z.object({
    data: z.object({
      taskId: z.string(),
      fixPass: z.number().int().nonnegative().optional(),
      approvedAt: z.string().optional(),
    }),
  }),
});

/** What a coding run's workflow returns when it ends through its designed channel. */
export type CodingRunResult =
  | "awaiting_approval"
  | "pending_verify"
  | "pending_fix"
  | "pr_open"
  | "failed"
  | "ended"
  | "skipped";
