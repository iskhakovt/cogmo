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
      /** Whether a turn's recall failed, rather than only probes. */
      readonly recallFailed: boolean;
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
   * Turns' recalls and probes that worked so far. Each attempt notes it at its
   * start, and its failure counts only if it hasn't moved: a failure is
   * evidence only when it started after the last success.
   */
  #successes = 0;

  constructor(deps: RecallCheckDeps) {
    this.#deps = deps;
    this.#state = {
      kind: "checking",
      since: deps.monotonic(),
      failedProbes: 0,
      recallFailed: false,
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
        const successesBefore = this.#successes;
        try {
          const result = await memory.recall(bankId, query, options);
          this.#recallWorked();
          return result;
        } catch (err) {
          // A recall its caller gave up on says nothing about Hindsight.
          if (options?.signal?.aborted !== true) this.#recallFailed(err, successesBefore);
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

  #recallWorked(): void {
    this.#successes += 1;
    this.#unexplained = 0;
    this.#state = { kind: "working" };
  }

  #recallFailed(err: unknown, successesBefore: number): void {
    if (this.#successes !== successesBefore) return;
    this.#lastError = describe(err);
    this.#state = match(this.#state)
      .returnType<RecallState>()
      .with({ kind: "working" }, () => ({
        kind: "checking",
        since: this.#deps.monotonic(),
        failedProbes: 0,
        recallFailed: true,
      }))
      .with({ kind: "checking" }, (state) => ({ ...state, recallFailed: true }))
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
    const successesBefore = this.#successes;
    void Promise.try(probe, AbortSignal.timeout(bounds.probeDeadlineMs))
      .then(
        () => this.#probePassed(),
        (err: unknown) => this.#probeFailed(err, successesBefore),
      )
      .finally(() => {
        this.#probing = false;
      });
  }

  #probePassed(): void {
    this.#successes += 1;
    match(this.#state)
      .with({ kind: "checking", recallFailed: true }, () => {
        this.#unexplained += 1;
      })
      .with({ kind: "down" }, () => {
        this.#unexplained = 0;
      })
      .with({ kind: P.union("checking", "working") }, () => undefined)
      .exhaustive();
    this.#state = { kind: "working" };
  }

  #probeFailed(err: unknown, successesBefore: number): void {
    if (this.#successes !== successesBefore) return;
    const error = describe(err);
    this.#state = match(this.#state)
      .returnType<RecallState>()
      .with({ kind: "checking" }, (state) => {
        const failedProbes = state.failedProbes + 1;
        return failedProbes >= this.#deps.bounds.downAfterProbes
          ? { kind: "down", since: state.since, error }
          : { ...state, failedProbes };
      })
      .with({ kind: "down" }, ({ since }) => ({ kind: "down", since, error }))
      // Only a success leads here, and it discounts this probe above.
      .with({ kind: "working" }, (state) => state)
      .exhaustive();
  }
}

/** The `memory:recall` entry. */
export function recallCheck(deps: RecallCheckDeps): RecallCheck {
  return new RecallCheckImpl(deps);
}
