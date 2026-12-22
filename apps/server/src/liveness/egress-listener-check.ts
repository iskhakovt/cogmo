/**
 * The `skills:egress` entry (design/liveness.md → Skills egress listener): a
 * proxy that is down fails every request of every skill, and the listener
 * retries by itself, so a wait or a failure that lasts is the signal.
 */

import { match } from "ts-pattern";
import type { EgressListenerState } from "../skills/egress/listener.js";
import { ageSeconds, type CheckReading, type LivenessCheck } from "./check.js";

export interface EgressListenerCheckBounds {
  /** How long without a listener before the entry warns `stale`. */
  downAfterMs: number;
}

/** A deploy's old process holds the proxy until it exits. */
export const EGRESS_LISTENER_CHECK_BOUNDS: EgressListenerCheckBounds = {
  downAfterMs: 2 * 60_000,
};

type Failure = Extract<EgressListenerState, { kind: "failed" }>["failure"];

const FAILED: Readonly<Record<Failure, string>> = {
  ca_unavailable: "failed: the skills egress proxy could not read its CA",
  start_failed: "failed: the skills egress proxy could not start",
  probe_failed: "failed: the skills egress proxy stopped answering",
};

class EgressListenerCheck implements LivenessCheck {
  readonly check = "skills:egress";
  readonly componentId = "egress-listener";
  readonly #state: () => EgressListenerState;
  readonly #bounds: EgressListenerCheckBounds;
  #downSince: number | null = null;
  /** Held through the retries, so one outage is told once. */
  #failure: Failure | null = null;

  constructor(state: () => EgressListenerState, bounds: EgressListenerCheckBounds) {
    this.#state = state;
    this.#bounds = bounds;
  }

  evaluate(now: number): CheckReading {
    return match(this.#state())
      .returnType<CheckReading>()
      .with({ kind: "listening" }, { kind: "stopped" }, () => {
        this.#downSince = null;
        this.#failure = null;
        return { status: "pass", observedValue: 0 };
      })
      .with({ kind: "failed" }, ({ failure }) => {
        this.#failure = failure;
        return this.#down(now);
      })
      .with({ kind: "waiting" }, { kind: "starting" }, () => this.#down(now))
      .exhaustive();
  }

  #down(now: number): CheckReading {
    this.#downSince ??= now;
    const observedValue = ageSeconds(this.#downSince, now);
    if (this.#failure !== null) {
      const output = FAILED[this.#failure];
      return { status: "warn", reason: "failed", output, observedValue, detail: null };
    }
    if (now - this.#downSince < this.#bounds.downAfterMs) return { status: "pass", observedValue };
    return {
      status: "warn",
      reason: "stale",
      output: "stale: this process has waited too long to run the skills egress proxy",
      observedValue,
      detail: null,
    };
  }
}

/** The `skills:egress` entry, over the listener's state in this process. */
export function egressListenerCheck(
  state: () => EgressListenerState,
  bounds: EgressListenerCheckBounds,
): LivenessCheck {
  return new EgressListenerCheck(state, bounds);
}
