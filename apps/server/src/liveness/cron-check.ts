/**
 * The `crons:heartbeat` entries (design/liveness.md → Cron heartbeats), one
 * per cron function: a cron that stops firing, or whose runs stop finishing,
 * raises no error anywhere. Each entry counts from the function's last
 * completed run, or its Schedule's creation when that is later, and warns
 * `overdue` once the ticks its declared schedule promises have gone unserved,
 * `missing` or `paused` when its Schedule can't fire, or `stale` when Temporal
 * could not be read for longer than the read threshold.
 */

import { match, P } from "ts-pattern";
import { computeNextRun } from "../agent/scheduling/cron.js";
import { CachedRead } from "./cached-read.js";
import type { CheckReading, LivenessCheck, WarnReading } from "./check.js";

/** A cron the process declares: the function id and its 5-field UTC expression. */
export interface DeclaredCron {
  readonly functionId: string;
  readonly schedule: string;
}

/** One cron as Temporal holds it. */
export interface CronObservation {
  readonly schedule:
    | { readonly kind: "active" | "paused"; readonly createdAt: Date }
    /** No Schedule under the function's id. */
    | { readonly kind: "missing" };
  /** When the last run to complete did; null when the namespace retains none. */
  readonly lastCompletedAt: Date | null;
}

/** One read of every declared cron, by function id. */
export type CronObservations = ReadonlyMap<string, CronObservation>;

export interface CronCheckBounds {
  /** How long a read's result stands before the next read starts. */
  readEveryMs: number;
  /** How long without a successful read before the entries warn `stale`. */
  unreadAfterMs: number;
  /** Deadline on one read of every cron. */
  readDeadlineMs: number;
  /** How long after the check starts a Schedule may be missing or paused: boot reconciles them after it. */
  reconcileGraceMs: number;
}

export const CRON_CHECK_BOUNDS: CronCheckBounds = {
  readEveryMs: 60_000,
  unreadAfterMs: 5 * 60_000,
  readDeadlineMs: 10_000,
  reconcileGraceMs: 5 * 60_000,
};

export interface CronChecksDeps {
  crons: ReadonlyArray<DeclaredCron>;
  read: () => Promise<CronObservations>;
  wall: () => Date;
  bounds: CronCheckBounds;
}

const DAY_MS = 24 * 60 * 60_000;
const SHORT_PERIOD_GRACE_MS = 5 * 60_000;
const LONG_PERIOD_GRACE_MS = 30 * 60_000;

/**
 * When a cron counted from `reference` turns overdue: 5 minutes past the
 * second tick after it, so one lost run passes unseen, or 30 minutes past the
 * first for a period of a day or more.
 */
export function overdueAt(schedule: string, reference: Date): Date {
  const first = computeNextRun(schedule, "UTC", reference);
  const second = computeNextRun(schedule, "UTC", first);
  return second.getTime() - first.getTime() < DAY_MS
    ? new Date(second.getTime() + SHORT_PERIOD_GRACE_MS)
    : new Date(first.getTime() + LONG_PERIOD_GRACE_MS);
}

const seconds = (ms: number) => Math.max(0, Math.floor(ms / 1000));

/** The read every entry shares, started at most once per `readEveryMs`. */
class CronReads {
  readonly startedAt: Date;
  readonly #deps: CronChecksDeps;
  readonly #last: CachedRead<CronObservations>;
  #requestedAt: Date | null = null;

  constructor(deps: CronChecksDeps) {
    this.#deps = deps;
    this.startedAt = deps.wall();
    this.#last = new CachedRead({
      read: deps.read,
      deadlineMs: deps.bounds.readDeadlineMs,
      wall: deps.wall,
      subject: "cron runs",
    });
  }

  get readAt(): Date {
    return this.#last.readAt;
  }

  observation(functionId: string): CronObservation | null {
    const observations = this.#last.value;
    if (observations === null) return null;
    const observation = observations.get(functionId);
    if (observation === undefined) throw new Error(`the cron read left out ${functionId}`);
    return observation;
  }

  refresh(wall: Date): void {
    const { readEveryMs } = this.#deps.bounds;
    if (this.#requestedAt !== null) {
      const sinceMs = wall.getTime() - this.#requestedAt.getTime();
      // A clock set back reads again at once.
      if (sinceMs >= 0 && sinceMs < readEveryMs) return;
    }
    this.#requestedAt = wall;
    this.#last.refresh();
  }
}

class CronCheck implements LivenessCheck {
  readonly check = "crons:heartbeat";
  readonly componentId: string;
  readonly #cron: DeclaredCron;
  readonly #reads: CronReads;
  readonly #deps: CronChecksDeps;

  constructor(cron: DeclaredCron, reads: CronReads, deps: CronChecksDeps) {
    this.componentId = cron.functionId;
    this.#cron = cron;
    this.#reads = reads;
    this.#deps = deps;
  }

  evaluate(_now: number): CheckReading {
    const { wall: now, bounds } = this.#deps;
    const wall = now();
    this.#reads.refresh(wall);
    const unreadMs = wall.getTime() - this.#reads.readAt.getTime();
    if (unreadMs > bounds.unreadAfterMs) {
      return {
        status: "warn",
        reason: "stale",
        output: "stale: cron runs could not be read for too long",
        observedValue: seconds(unreadMs),
        detail: null,
      };
    }
    const observation = this.#reads.observation(this.#cron.functionId);
    if (observation === null) return { status: "pass", observedValue: null };
    const { schedule, lastCompletedAt } = observation;
    const age =
      lastCompletedAt === null ? null : seconds(wall.getTime() - lastCompletedAt.getTime());
    const reconciled = wall.getTime() - this.#reads.startedAt.getTime() > bounds.reconcileGraceMs;
    const unable = reconciled ? this.#unable(observation, age) : null;
    if (unable !== null) return unable;

    // A Schedule owes no tick from before it was created, whatever ran under its id then.
    const reference = match(schedule)
      .with({ kind: P.union("active", "paused") }, ({ createdAt }) =>
        lastCompletedAt !== null && lastCompletedAt > createdAt ? lastCompletedAt : createdAt,
      )
      .with({ kind: "missing" }, () => lastCompletedAt)
      .exhaustive();
    if (reference === null || wall <= overdueAt(this.#cron.schedule, reference)) {
      return { status: "pass", observedValue: age };
    }
    return {
      status: "warn",
      reason: "overdue",
      output: "overdue: the cron has not completed a run on schedule",
      observedValue: age,
      detail: this.#detail(observation),
    };
  }

  /** The warning for a Schedule that can't fire. */
  #unable(observation: CronObservation, age: number | null): WarnReading | null {
    const detail = this.#detail(observation);
    return match(observation.schedule)
      .returnType<WarnReading | null>()
      .with({ kind: "active" }, () => null)
      .with({ kind: "paused" }, () => ({
        status: "warn",
        reason: "paused",
        output: "paused: the cron's Temporal Schedule is paused",
        observedValue: age,
        detail,
      }))
      .with({ kind: "missing" }, () => ({
        status: "warn",
        reason: "missing",
        output: "missing: the cron has no Temporal Schedule",
        observedValue: age,
        detail,
      }))
      .exhaustive();
  }

  #detail({ lastCompletedAt }: CronObservation): string {
    return `schedule="${this.#cron.schedule}" last=${lastCompletedAt?.toISOString() ?? "none"}`;
  }
}

/** One `crons:heartbeat` entry per declared cron, over one shared read. */
export function cronChecks(deps: CronChecksDeps): LivenessCheck[] {
  const reads = new CronReads(deps);
  return deps.crons.map((cron) => new CronCheck(cron, reads, deps));
}
