import { debounceWaitMs } from "../metrics.js";
import { defineFunction, type RegisteredFunction } from "../temporal/flow/define.js";
import { uuidv7Millis } from "../util/uuid.js";
import { type NewestTriggerDeps, newestTrigger } from "./debounce/newest-trigger.js";

export interface DebounceConfig {
  /** The quiet period after the newest inbound; 0 for none. */
  idleTimeoutMs: number;
  /** The ceiling on one window, from its first inbound; 0 for none. */
  maxWaitMs: number;
}

/** A window needs a positive period; with neither set, it fires right after the arrival. */
const NO_DEBOUNCE_PERIOD_MS = 1;

/**
 * The window's period and ceiling. With both set, a ceiling below the period
 * fires every window at the ceiling, so the period is cut to it; with only
 * the ceiling set, the window fires that long after its first inbound.
 */
function windowTiming(config: DebounceConfig): { periodMs: number; timeoutMs: number | null } {
  const { idleTimeoutMs, maxWaitMs } = config;
  const timeoutMs = maxWaitMs > 0 ? maxWaitMs : null;
  if (idleTimeoutMs > 0) {
    return {
      periodMs: timeoutMs === null ? idleTimeoutMs : Math.min(idleTimeoutMs, timeoutMs),
      timeoutMs,
    };
  }
  return { periodMs: timeoutMs ?? NO_DEBOUNCE_PERIOD_MS, timeoutMs };
}

/**
 * The debounce router (design/transport/debounce.md): a window per
 * conversation over `inbound/arrived`, ordered by the inbound's id. A burst's
 * window fires `debounceRouterWorkflow` once with its newest arrival, which
 * emits the turn's `inbound/ready`.
 */
export function debounceRouterFunction(config: DebounceConfig): RegisteredFunction {
  return defineFunction({
    id: "debounce-router",
    trigger: "inbound/arrived",
    workflowType: "debounceRouterWorkflow",
    debounce: {
      key: (data) => data.conversationId,
      order: (data) => data.inboundMessageId,
      ...windowTiming(config),
    },
  });
}

export interface DebounceRouterActivities {
  /** The wake's trigger inbound; records the burst's wait on the way. */
  newestInboundTrigger(args: { conversationId: string; inboundMessageId: string }): Promise<string>;
}

export function createDebounceRouterActivities(deps: NewestTriggerDeps): DebounceRouterActivities {
  return {
    async newestInboundTrigger(args) {
      const trigger = await newestTrigger(deps, args);
      // The age of the window's newest arrival when its run fires: a retried
      // activity samples again.
      const arrivedAt = uuidv7Millis(args.inboundMessageId);
      if (arrivedAt !== null) {
        debounceWaitMs.record(Math.max(0, Date.now() - arrivedAt), { kind: "window" });
      }
      return trigger;
    },
  };
}
