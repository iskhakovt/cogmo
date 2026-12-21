/**
 * Shapes the flow workflows and the dispatcher share. Workflow code bundles
 * this file, so it holds types and constants only.
 */

import type { DefinedEvent } from "../../inngest/durable.js";

/** Why a lane job failed, as `flow/function.failed` reports it. */
export const FAILURE_REASONS = [
  "failed",
  "timed_out",
  "cancelled",
  "terminated",
  "lane_error",
] as const;

export type FailureReason = (typeof FAILURE_REASONS)[number];

/** The child's `ApplicationFailure` type and details, when it failed with one. */
export interface ApplicationFailureInfo {
  type: string;
  details: unknown[];
}

export interface FunctionFailedData {
  functionId: string;
  jobId: string;
  /** The child's first execution's run id; absent when the child never started. */
  childRunId?: string;
  event: FlowEvent;
  reason: FailureReason;
  failure: ApplicationFailureInfo | null;
}

/** One tick of a `cron` function that also has a trigger, enqueued on its lane. */
export interface CronTickData {
  functionId: string;
  /** The Schedule's nominal time, RFC 3339. */
  scheduledTime: string;
}

type FlowOwnedEvent =
  | { name: "flow/function.failed"; data: FunctionFailedData }
  | { name: "flow/cron.tick"; data: CronTickData };

/** An event as the flow layer carries it: always with an id, from which every workflow id derives. */
export type FlowEvent = (DefinedEvent | FlowOwnedEvent) & { id: string };

export type EventName = FlowEvent["name"];

export type FlowEventOf<N extends EventName> = Extract<FlowEvent, { name: N }>;

/** One run of a function, queued on a lane. `jobId` is the child workflow's id. */
export interface Job {
  functionId: string;
  workflowType: string;
  jobId: string;
  event: FlowEvent;
}

/** What a lane branches on besides its limit; the dispatcher sets them and continue-as-new carries them. */
export interface LaneCaps {
  /** Jobs one run starts before it continues as new. */
  jobsPerRun: number;
  /** Signals one run accepts before it continues as new; the server refuses past 10,000. */
  signalsPerRun: number;
  /** Queued jobs past which the lane raises an alarm. */
  backlogAlarm: number;
  /** The largest queue, in UTF-8 bytes of its JSON, a continue-as-new carries; the server refuses a payload past 2 MB. */
  carryLimitBytes: number;
}

export interface WindowCaps {
  /** Signals one run accepts before it continues as new. */
  signalsPerRun: number;
}

export interface FlowCaps {
  lane: LaneCaps;
  window: WindowCaps;
}

export interface LaneArgs {
  laneId: string;
  limit: number;
  caps: LaneCaps;
  /** Jobs still queued when the previous run continued as new. */
  carried: Job[];
}

/** The lane's state, as its `laneState` query returns it. */
export interface LaneState {
  queued: string[];
  running: string[];
  ran: number;
  duplicates: number;
  failed: number;
  signals: number;
}

export interface WindowArrival {
  event: FlowEvent;
  /** The event's order; for an orderless window its id, never compared. */
  order: string;
}

/** What an open window carries across continue-as-new. */
export interface WindowCarry {
  pending: WindowArrival;
  openedAt: number;
  deadline: number;
  /** The newest order seen: an arrival or a cancel at or below it is dropped. */
  floor: string;
  /** An orderless window's fires so far, which name its runs. */
  fires?: number;
}

export interface WindowArgs {
  functionId: string;
  periodMs: number;
  /** Ceiling on one window, from its first arrival; null is none. */
  timeoutMs: number | null;
  caps: WindowCaps;
  carried: WindowCarry | null;
  /** The function declares no order: no floor, and the window names its runs. */
  orderless?: true;
}

/** The window's state, as its `windowState` query returns it; `fires` for an orderless window. */
export type WindowState = (
  | { status: "open"; newestOrder: string; deadline: number }
  | { status: "firing"; firedOrder: string }
  | { status: "cancelled"; cancelOrder: string }
  | { status: "closing" }
) & { fires?: number };

/** The args every Schedule action carries: what the reconcile compares, and what the run reads. */
export interface CronArgs {
  functionId: string;
  schedule: string;
}

export interface LaneAlarm {
  laneId: string;
  kind: "backlog" | "continue_as_new_skipped";
  queued: number;
}
