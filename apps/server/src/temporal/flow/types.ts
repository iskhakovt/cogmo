/**
 * Shapes the flow workflows and the dispatcher share. Workflow code bundles
 * this file, so it holds types only.
 */

import type { DefinedEvent } from "../../inngest/durable.js";

/** Why a lane job failed, as `flow/function.failed` reports it. */
export type FailureReason = "failed" | "timed_out" | "cancelled" | "terminated" | "lane_error";

/** The child's `ApplicationFailure` type and details, when it failed with one. */
export interface ApplicationFailureInfo {
  type: string;
  details: unknown[];
}

export interface FunctionFailedData {
  functionId: string;
  jobId: string;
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

export interface LaneArgs {
  laneId: string;
  limit: number;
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
  order: string;
}

/** What an open window carries across continue-as-new. */
export interface WindowCarry {
  pending: WindowArrival;
  openedAt: number;
  deadline: number;
  /** The newest order seen: an arrival or a cancel at or below it is dropped. */
  floor: string;
}

export interface WindowArgs {
  functionId: string;
  periodMs: number;
  /** Ceiling on one window, from its first arrival; null is none. */
  timeoutMs: number | null;
  carried: WindowCarry | null;
}

/** The window's state, as its `windowState` query returns it. */
export type WindowState =
  | { status: "open"; newestOrder: string; deadline: number }
  | { status: "firing"; firedOrder: string }
  | { status: "cancelled"; cancelOrder: string }
  | { status: "closing" };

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
