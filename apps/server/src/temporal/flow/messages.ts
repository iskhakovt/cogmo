/** Signals and queries of the flow workflows, shared by the workflows and the dispatcher. */

import { defineQuery, defineSignal } from "@temporalio/workflow";
import type { Job, LaneState, WindowArrival, WindowState } from "./types.js";

export const enqueueSignal = defineSignal<[Job]>("enqueue");
export const laneStateQuery = defineQuery<LaneState>("laneState");

/** Tells an entity workflow to read its row again; it carries nothing. */
export const wakeSignal = defineSignal<[]>("wake");

export const arriveSignal = defineSignal<[WindowArrival]>("arrive");
export const cancelSignal = defineSignal<[{ order: string }]>("cancel");
export const windowStateQuery = defineQuery<WindowState>("windowState");
