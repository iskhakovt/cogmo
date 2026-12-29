/**
 * The `memory:recall` entry (design/liveness.md → Recall): whether memory
 * recall works, from the recalls turns make and from a probe that runs only
 * while that is in doubt. While it is down, turns skip auto-recall.
 */

import { match, P } from "ts-pattern";
import type { MemoryProvider } from "../memory/provider.js";
import { loggableError } from "../util/loggable-error.js";
import { ageSeconds, type CheckReading, type LivenessCheck } from "./check.js";

export interface RecallCheckBounds {
  /** Time between the starts of two probes. */
  probeEveryMs: number;
  /** Deadline on one probe. */
  probeDeadlineMs: number;
  /** Failed probes in a row at which recall is down. */
  downAfterProbes: number;
  /** Failures in a row that a probe contradicted at which the entry warns. */
  unexplainedAfter: number;
}

export const RECALL_CHECK_BOUNDS: RecallCheckBounds = {
  probeEveryMs: 60_000,
  probeDeadlineMs: 30_000,
  downAfterProbes: 3,
  unexplainedAfter: 3,
};

export interface RecallCheckDeps {
  /** One recall, unretried; rejects when recall doesn't work or `signal` aborts. */
  probe: (signal: AbortSignal) => Promise<void>;
  /** Monotonic ms, the clock `evaluate` is given. */
  monotonic: () => number;
  bounds: RecallCheckBounds;
}

type RecallState =
  | { readonly kind: "working" }
  | {
      readonly kind: "checking";
      readonly since: number;
      readonly failedProbes: number;
      /** The number of the first turn's failure no probe has settled; null when only probes failed. */
      readonly recallFailure: number | null;
    }
  | { readonly kind: "down"; readonly since: number; readonly error: string };

/** The entry, and what turns ask and tell it. */
export interface RecallCheck extends LivenessCheck {
  /** False while recall is down. */
  available(): boolean;
  /** `memory`, whose recalls are the entry's evidence. */
  observe(memory: MemoryProvider): MemoryProvider;
}

/** An error's class, status and code. Its text can quote the query. */
function describe(err: unknown): string {
  const { name, status, code } = loggableError(err);
  return [
    `error=${name}`,
    ...(status === undefined ? [] : [`status=${status}`]),
    ...(code === undefined ? [] : [`code=${code}`]),
  ].join(" ");
}

class RecallCheckImpl implements RecallCheck {
  readonly check = "memory:recall";
  readonly componentId = "hindsight";
  readonly #deps: RecallCheckDeps;
  #state: RecallState;
  /** Failures in a row that a probe contradicted, with no working recall between them. */
  #unexplained = 0;
  #lastError: string | null = null;
  #probing = false;
  #probedAt: number | null = null;
  /**
   * Failures so far, of turns' recalls and probes. A recall or a probe notes
   * it at its start: one that works says nothing of a failure numbered later,
   * since it may have got past the fault before the fault began.
   */
  #failures = 0;

  constructor(deps: RecallCheckDeps) {
    this.#deps = deps;
    this.#state = {
      kind: "checking",
      since: deps.monotonic(),
      failedProbes: 0,
      recallFailure: null,
    };
  }

  available(): boolean {
    return match(this.#state)
      .with({ kind: P.union("working", "checking") }, () => true)
      .with({ kind: "down" }, () => false)
      .exhaustive();
  }

  observe(memory: MemoryProvider): MemoryProvider {
    return {
      name: memory.name,
      retain: (...args) => memory.retain(...args),
      retainBatch: (...args) => memory.retainBatch(...args),
      reflect: (...args) => memory.reflect(...args),
      recall: async (bankId, query, options) => {
        const failuresBefore = this.#failures;
        try {
          const result = await memory.recall(bankId, query, options);
          this.#recallWorked(failuresBefore);
          return result;
        } catch (err) {
          // A recall its caller gave up on says nothing about Hindsight.
          if (options?.signal?.aborted !== true) this.#recallFailed(err);
          throw err;
        }
      },
    };
  }

  evaluate(now: number): CheckReading {
    this.#probeIfDue(now);
    return match(this.#state)
      .returnType<CheckReading>()
      .with({ kind: "down" }, ({ since, error }) => ({
        status: "warn",
        reason: "failed",
        output: "failed: memory recall keeps failing, so turns go on without memories",
        observedValue: ageSeconds(since, now),
        detail: error,
      }))
      .with({ kind: P.union("working", "checking") }, () => this.#unexplainedReading())
      .exhaustive();
  }

  #unexplainedReading(): CheckReading {
    if (this.#unexplained >= this.#deps.bounds.unexplainedAfter) {
      return {
        status: "warn",
        reason: "flapping",
        output: "flapping: turns' memory recalls keep failing while a test recall works",
        observedValue: null,
        detail: this.#lastError,
      };
    }
    return { status: "pass", observedValue: null };
  }

  #recallWorked(failuresBefore: number): void {
    this.#unexplained = 0;
    if (this.#failures === failuresBefore) this.#state = { kind: "working" };
  }

  #recallFailed(err: unknown): void {
    this.#lastError = describe(err);
    this.#failures += 1;
    const failure = this.#failures;
    this.#state = match(this.#state)
      .returnType<RecallState>()
      .with({ kind: "working" }, () => ({
        kind: "checking",
        since: this.#deps.monotonic(),
        failedProbes: 0,
        recallFailure: failure,
      }))
      .with({ kind: "checking" }, (state) => ({
        ...state,
        recallFailure: state.recallFailure ?? failure,
      }))
      .with({ kind: "down" }, (state) => state)
      .exhaustive();
  }

  /** Start a probe while recall is in doubt, one at a time. Never awaited: `evaluate` reads memory only. */
  #probeIfDue(now: number): void {
    const { probe, bounds } = this.#deps;
    if (this.#state.kind === "working" || this.#probing) return;
    if (this.#probedAt !== null && now - this.#probedAt < bounds.probeEveryMs) return;
    this.#probing = true;
    this.#probedAt = now;
    const failuresBefore = this.#failures;
    void Promise.try(probe, AbortSignal.timeout(bounds.probeDeadlineMs))
      .then(
        () => this.#probePassed(now, failuresBefore),
        (err: unknown) => this.#probeFailed(err),
      )
      .finally(() => {
        this.#probing = false;
      });
  }

  #probePassed(startedAt: number, failuresBefore: number): void {
    // One probe runs at a time, so any failure since this one started is a turn's.
    const settled: RecallState =
      this.#failures === failuresBefore
        ? { kind: "working" }
        : {
            kind: "checking",
            since: startedAt,
            failedProbes: 0,
            recallFailure: failuresBefore + 1,
          };
    this.#state = match(this.#state)
      .returnType<RecallState>()
      .with({ kind: "checking" }, (state) => {
        if (state.recallFailure !== null && state.recallFailure > failuresBefore) {
          return { ...state, failedProbes: 0 };
        }
        if (state.recallFailure !== null) this.#unexplained += 1;
        return settled;
      })
      .with({ kind: "down" }, () => {
        this.#unexplained = 0;
        return settled;
      })
      .with({ kind: "working" }, (state) => state)
      .exhaustive();
  }

  #probeFailed(err: unknown): void {
    const error = describe(err);
    this.#failures += 1;
    this.#state = match(this.#state)
      .returnType<RecallState>()
      .with({ kind: "checking" }, (state) => {
        const failedProbes = state.failedProbes + 1;
        return failedProbes >= this.#deps.bounds.downAfterProbes
          ? { kind: "down", since: state.since, error }
          : { ...state, failedProbes };
      })
      // A turn's recall worked while the probe ran: the next probe decides.
      .with({ kind: "working" }, () => ({
        kind: "checking",
        since: this.#deps.monotonic(),
        failedProbes: 1,
        recallFailure: null,
      }))
      .with({ kind: "down" }, ({ since }) => ({ kind: "down", since, error }))
      .exhaustive();
  }
}

/** The `memory:recall` entry. */
export function recallCheck(deps: RecallCheckDeps): RecallCheck {
  return new RecallCheckImpl(deps);
}
