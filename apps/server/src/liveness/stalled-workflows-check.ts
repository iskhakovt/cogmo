/**
 * The `workflows:stalled` entry (design/liveness.md → Stalled workflows): the
 * Temporal server retries a failing workflow task indefinitely, so a workflow
 * whose code throws, or issues commands its history contradicts, stalls with
 * everything queued behind it. Reads the running workflows the server reports
 * as failing under `CachedRead`'s rules and warns `wedged` while there is one,
 * `unsupported` when the server doesn't report them, or `stale` when no read
 * has succeeded for longer than the read threshold.
 */

import { match } from "ts-pattern";
import { CachedRead } from "./cached-read.js";
import type { CheckReading, LivenessCheck } from "./check.js";

export interface StalledWorkflow {
  readonly workflowId: string;
  readonly workflowType: string;
}

/** One read of the workflows whose workflow tasks keep failing. */
export type StalledWorkflows =
  | {
      readonly kind: "reported";
      readonly count: number;
      /** A few of them, for the verdict's log line. */
      /** Null when the workflows were counted but could not be listed. */
      readonly sample: ReadonlyArray<StalledWorkflow> | null;
    }
  /** The server doesn't report failing workflow tasks, so a count would be 0 whatever stalls. */
  | { readonly kind: "unsupported" };

export interface StalledWorkflowsCheckBounds {
  /** How long without a successful read before the entry warns `stale`. */
  unreadAfterMs: number;
  /** Deadline on one read. */
  readDeadlineMs: number;
}

export const STALLED_WORKFLOWS_CHECK_BOUNDS: StalledWorkflowsCheckBounds = {
  unreadAfterMs: 5 * 60_000,
  readDeadlineMs: 10_000,
};

export interface StalledWorkflowsCheckDeps {
  read: () => Promise<StalledWorkflows>;
  /** Wall-clock now, for how long no read has succeeded. */
  wall: () => Date;
  bounds: StalledWorkflowsCheckBounds;
}

function stalledReading(last: StalledWorkflows): CheckReading {
  return match(last)
    .returnType<CheckReading>()
    .with({ kind: "unsupported" }, () => ({
      status: "warn",
      reason: "unsupported",
      output: "unsupported: the Temporal server does not report failing workflow tasks",
      observedValue: null,
      detail: null,
    }))
    .with({ kind: "reported", count: 0 }, () => ({ status: "pass", observedValue: null }))
    .with({ kind: "reported" }, ({ count, sample }) => ({
      status: "warn",
      reason: "wedged",
      output: "wedged: a workflow's tasks keep failing",
      observedValue: null,
      detail: [
        `count=${count}`,
        ...(sample?.map(({ workflowId, workflowType }) => `${workflowType}=${workflowId}`) ?? [
          "sample=unread",
        ]),
      ].join(" "),
    }))
    .exhaustive();
}

class StalledWorkflowsCheck implements LivenessCheck {
  readonly check = "workflows:stalled";
  readonly componentId = "temporal";
  readonly #deps: StalledWorkflowsCheckDeps;
  readonly #last: CachedRead<StalledWorkflows>;

  constructor(deps: StalledWorkflowsCheckDeps) {
    this.#deps = deps;
    this.#last = new CachedRead({
      read: deps.read,
      deadlineMs: deps.bounds.readDeadlineMs,
      wall: deps.wall,
      subject: "stalled workflows",
    });
  }

  evaluate(_now: number): CheckReading {
    this.#last.refresh();
    const unreadMs = this.#deps.wall().getTime() - this.#last.readAt.getTime();
    if (unreadMs > this.#deps.bounds.unreadAfterMs) {
      return {
        status: "warn",
        reason: "stale",
        output: "stale: stalled workflows could not be read for too long",
        observedValue: Math.floor(unreadMs / 1000),
        detail: null,
      };
    }
    const last = this.#last.value;
    return last === null ? { status: "pass", observedValue: null } : stalledReading(last);
  }
}

/** The `workflows:stalled` entry. */
export function stalledWorkflowsCheck(deps: StalledWorkflowsCheckDeps): LivenessCheck {
  return new StalledWorkflowsCheck(deps);
}
