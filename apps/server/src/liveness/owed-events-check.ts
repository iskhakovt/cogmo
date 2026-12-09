/**
 * The `events:owed` entry and the `cogmo.owed_events.oldest_pending_age`
 * gauge (design/owed-events.md → Liveness): a relay that stopped shows as its
 * oldest pending row ageing, and a refused row waits for an operator.
 *
 * Each evaluation starts a backlog read under `CachedRead`'s rules and ages
 * the last rows read. Once no read has succeeded for longer than the stale
 * threshold, the entry warns `stale` whatever the last result said.
 */

import type { Meter, ObservableCallback, ObservableGauge } from "@opentelemetry/api";
import type { Transactor } from "../db/index.js";
import type { OwedEventStore } from "../temporal/store/index.js";
import { CachedRead } from "./cached-read.js";
import type { CheckReading, LivenessCheck } from "./check.js";

type Backlog = Awaited<ReturnType<OwedEventStore["backlog"]>>;

export interface OwedEventsCheckBounds {
  /** Age of the oldest pending row past which the entry warns `stale`. */
  staleAfterMs: number;
  /** Deadline on one backlog read, a connection's acquisition included. */
  readDeadlineMs: number;
}

export const OWED_EVENTS_CHECK_BOUNDS: OwedEventsCheckBounds = {
  staleAfterMs: 5 * 60_000,
  readDeadlineMs: 10_000,
};

export interface OwedEventsCheckDeps {
  runInTx: Transactor;
  store: Pick<OwedEventStore, "backlog">;
  meter: Meter;
  /** Wall-clock now: rows carry the database's timestamps. */
  wall: () => Date;
  bounds: OwedEventsCheckBounds;
}

/** The entry, and the gauge's lifetime. */
export interface OwedEventsCheck extends LivenessCheck {
  /** Stop observing the gauge. Idempotent. */
  stop(): void;
}

/** Whole seconds the oldest pending row has waited, 0 when none is pending. */
function oldestAgeSeconds(backlog: Backlog, wall: Date): number {
  if (backlog.oldestPendingAt === null) return 0;
  return Math.max(0, Math.floor((wall.getTime() - backlog.oldestPendingAt.getTime()) / 1000));
}

/**
 * The entry's verdict over the last backlog read, `readAt` the wall time it
 * succeeded (or the check's start before the first): `pass` before the first
 * read, `stale` once reads have failed past the threshold.
 */
function owedEventsReading(
  backlog: Backlog | null,
  readAt: Date,
  wall: Date,
  staleAfterMs: number,
): CheckReading {
  const unreadMs = wall.getTime() - readAt.getTime();
  if (unreadMs > staleAfterMs) {
    return {
      status: "warn",
      reason: "stale",
      output: "stale: owed events could not be read for too long",
      observedValue: Math.floor(unreadMs / 1000),
      detail: null,
    };
  }
  if (backlog === null) return { status: "pass", observedValue: null };
  const age = oldestAgeSeconds(backlog, wall);
  if (age * 1000 > staleAfterMs) {
    return {
      status: "warn",
      reason: "stale",
      output: "stale: the oldest owed event has waited too long",
      observedValue: age,
      detail: null,
    };
  }
  if (backlog.refused > 0) {
    return {
      status: "warn",
      reason: "failed",
      output: `failed: ${backlog.refused} owed events refused`,
      observedValue: age,
      detail: null,
    };
  }
  return { status: "pass", observedValue: age };
}

class OwedEventsCheckImpl implements OwedEventsCheck {
  readonly check = "events:owed";
  readonly componentId = "owed-events";
  readonly #deps: OwedEventsCheckDeps;
  readonly #backlog: CachedRead<Backlog>;
  readonly #gauge: ObservableGauge;
  readonly #observe: ObservableCallback;
  #observing = true;

  constructor(deps: OwedEventsCheckDeps) {
    this.#deps = deps;
    this.#backlog = new CachedRead({
      read: () => deps.runInTx((tx) => deps.store.backlog(tx)),
      deadlineMs: deps.bounds.readDeadlineMs,
      wall: deps.wall,
      subject: "owed events",
    });
    this.#gauge = deps.meter.createObservableGauge("cogmo.owed_events.oldest_pending_age", {
      description: "Seconds the oldest pending owed event has waited, 0 when none is pending",
      unit: "s",
    });
    this.#observe = (observer) => {
      const backlog = this.#backlog.value;
      if (backlog !== null) observer.observe(oldestAgeSeconds(backlog, this.#deps.wall()));
    };
    this.#gauge.addCallback(this.#observe);
  }

  evaluate(_now: number): CheckReading {
    this.#backlog.refresh();
    return owedEventsReading(
      this.#backlog.value,
      this.#backlog.readAt,
      this.#deps.wall(),
      this.#deps.bounds.staleAfterMs,
    );
  }

  stop(): void {
    if (!this.#observing) return;
    this.#observing = false;
    this.#gauge.removeCallback(this.#observe);
  }
}

/** The `events:owed` entry, observing its gauge until `stop()`. */
export function owedEventsCheck(deps: OwedEventsCheckDeps): OwedEventsCheck {
  return new OwedEventsCheckImpl(deps);
}
