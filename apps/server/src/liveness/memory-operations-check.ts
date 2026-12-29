/**
 * The `memory:operations` entry (design/liveness.md → Stuck operations): a
 * Hindsight consolidation left in `processing` holds its bank's later ones
 * while retain and recall go on working. Reads the operations workers hold
 * under `CachedRead`'s rules and warns `wedged` once one hasn't moved for the
 * threshold, or `stale` when no read has succeeded for too long.
 */

import type { ProcessingOperation } from "../memory/hindsight.js";
import { CachedRead } from "./cached-read.js";
import type { CheckReading, LivenessCheck } from "./check.js";

export interface MemoryOperationsCheckBounds {
  /** How long an operation goes without moving before the entry warns `wedged`. */
  stuckAfterMs: number;
  /** How long without a successful read before the entry warns `stale`. */
  unreadAfterMs: number;
  /** Deadline on one read. */
  readDeadlineMs: number;
}

export const MEMORY_OPERATIONS_CHECK_BOUNDS: MemoryOperationsCheckBounds = {
  stuckAfterMs: 60 * 60_000,
  unreadAfterMs: 5 * 60_000,
  readDeadlineMs: 10_000,
};

/** How many stuck operations the verdict line names. */
const NAMED = 3;

export interface MemoryOperationsCheckDeps {
  /** The operations workers hold; rejects once `signal` aborts. */
  read: (signal: AbortSignal) => Promise<ReadonlyArray<ProcessingOperation>>;
  /** Wall-clock now: operations carry Hindsight's timestamps. */
  wall: () => Date;
  bounds: MemoryOperationsCheckBounds;
}

const seconds = (ms: number) => Math.max(0, Math.floor(ms / 1000));

/** The verdict over the last read, `readAt` when it succeeded (the check's start before the first). */
function operationsReading(
  operations: ReadonlyArray<ProcessingOperation> | null,
  readAt: Date,
  wall: Date,
  bounds: MemoryOperationsCheckBounds,
): CheckReading {
  const unreadMs = wall.getTime() - readAt.getTime();
  if (unreadMs > bounds.unreadAfterMs) {
    return {
      status: "warn",
      reason: "stale",
      output: "stale: Hindsight's operations could not be read for too long",
      observedValue: seconds(unreadMs),
      detail: null,
    };
  }
  const stillMs = (op: ProcessingOperation) => wall.getTime() - op.movedAt.getTime();
  const stuck = (operations ?? [])
    .filter((op) => stillMs(op) >= bounds.stuckAfterMs)
    .toSorted((a, b) => a.movedAt.getTime() - b.movedAt.getTime());
  const [oldest] = stuck;
  if (oldest === undefined) return { status: "pass", observedValue: null };
  return {
    status: "warn",
    reason: "wedged",
    output: "wedged: a Hindsight operation stopped moving; run `hindsight-admin worker-status`",
    observedValue: seconds(stillMs(oldest)),
    detail: [
      `count=${stuck.length}`,
      ...stuck.slice(0, NAMED).map((op) => `${op.type}=${op.id}`),
    ].join(" "),
  };
}

class MemoryOperationsCheck implements LivenessCheck {
  readonly check = "memory:operations";
  readonly componentId = "hindsight";
  readonly #deps: MemoryOperationsCheckDeps;
  readonly #last: CachedRead<ReadonlyArray<ProcessingOperation>>;

  constructor(deps: MemoryOperationsCheckDeps) {
    this.#deps = deps;
    this.#last = new CachedRead({
      read: () => deps.read(AbortSignal.timeout(deps.bounds.readDeadlineMs)),
      deadlineMs: deps.bounds.readDeadlineMs,
      wall: deps.wall,
      subject: "Hindsight operations",
    });
  }

  evaluate(_now: number): CheckReading {
    this.#last.refresh();
    return operationsReading(
      this.#last.value,
      this.#last.readAt,
      this.#deps.wall(),
      this.#deps.bounds,
    );
  }
}

/** The `memory:operations` entry. */
export function memoryOperationsCheck(deps: MemoryOperationsCheckDeps): LivenessCheck {
  return new MemoryOperationsCheck(deps);
}
