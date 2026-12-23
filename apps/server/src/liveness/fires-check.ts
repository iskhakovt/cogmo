/**
 * The `fires:unresolved` entry (design/scheduling.md → Unresolved fires): a
 * scheduled-task fire nothing claims stays `owed`, and nothing re-drives it,
 * so its age is the signal. Reads the oldest `owed` fire under `CachedRead`'s
 * rules and warns `stale` when it has waited past the threshold, or when no
 * read has succeeded for longer than the read threshold.
 */

import { CachedRead } from "./cached-read.js";
import type { CheckReading, LivenessCheck } from "./check.js";

export interface FiresCheckBounds {
  /** Age of the oldest `owed` fire past which the entry warns `stale`. */
  unresolvedAfterMs: number;
  /** How long without a successful read before the entry warns `stale`. */
  unreadAfterMs: number;
  /** Deadline on one read, a connection's acquisition included. */
  readDeadlineMs: number;
}

export const FIRES_CHECK_BOUNDS: FiresCheckBounds = {
  unresolvedAfterMs: 15 * 60_000,
  unreadAfterMs: 5 * 60_000,
  readDeadlineMs: 10_000,
};

export interface FiresCheckDeps {
  /** When the oldest `owed` fire was written; null when none is owed. */
  oldestOwedFireAt: () => Promise<Date | null>;
  /** Wall-clock now: rows carry the database's timestamps. */
  wall: () => Date;
  bounds: FiresCheckBounds;
}

/** Whole seconds the oldest `owed` fire has waited, 0 when none is owed. */
function ageSeconds(oldest: Date | null, wall: Date): number {
  if (oldest === null) return 0;
  return Math.max(0, Math.floor((wall.getTime() - oldest.getTime()) / 1000));
}

/** `CachedRead.value`'s null before the first read, apart from a read that found none owed. */
interface Oldest {
  at: Date | null;
}

class FiresCheck implements LivenessCheck {
  readonly check = "fires:unresolved";
  readonly componentId = "scheduled-task-fires";
  readonly #deps: FiresCheckDeps;
  readonly #oldest: CachedRead<Oldest>;

  constructor(deps: FiresCheckDeps) {
    this.#deps = deps;
    this.#oldest = new CachedRead({
      read: async () => ({ at: await deps.oldestOwedFireAt() }),
      deadlineMs: deps.bounds.readDeadlineMs,
      wall: deps.wall,
      subject: "scheduled-task fires",
    });
  }

  evaluate(_now: number): CheckReading {
    this.#oldest.refresh();
    const wall = this.#deps.wall();
    const { bounds } = this.#deps;
    const unreadMs = wall.getTime() - this.#oldest.readAt.getTime();
    if (unreadMs > bounds.unreadAfterMs) {
      return {
        status: "warn",
        reason: "stale",
        output: "stale: scheduled-task fires could not be read for too long",
        observedValue: Math.floor(unreadMs / 1000),
        detail: null,
      };
    }
    const oldest = this.#oldest.value;
    if (oldest === null) return { status: "pass", observedValue: null };
    const age = ageSeconds(oldest.at, wall);
    if (age * 1000 > bounds.unresolvedAfterMs) {
      return {
        status: "warn",
        reason: "stale",
        output: "stale: a scheduled-task fire has waited too long for its admission",
        observedValue: age,
        detail: null,
      };
    }
    return { status: "pass", observedValue: age };
  }
}

/** The `fires:unresolved` entry. */
export function firesCheck(deps: FiresCheckDeps): LivenessCheck {
  return new FiresCheck(deps);
}
