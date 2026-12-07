/**
 * The `events:owed` entry and the `cogmo.owed_events.oldest_pending_age`
 * gauge (design/owed-events.md → Liveness): a relay that stopped shows as its
 * oldest pending row ageing, and a refused row waits for an operator.
 *
 * Each evaluation starts a backlog read unless one is in flight and never
 * awaits it: it ages the last rows read, so a slow or failed read leaves the
 * age growing instead of a stale `pass`. A failed read keeps the cache and
 * logs once per streak.
 */

import type { Meter, ObservableCallback, ObservableGauge } from "@opentelemetry/api";
import type { Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import type { OwedEventStore } from "../temporal/store/index.js";
import { finishesWithin } from "../util/finishes-within.js";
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

/** The entry's verdict over the last backlog read, or `pass` before the first. */
function owedEventsReading(
  backlog: Backlog | null,
  wall: Date,
  staleAfterMs: number,
): CheckReading {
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
  readonly #gauge: ObservableGauge;
  readonly #observe: ObservableCallback;
  #backlog: Backlog | null = null;
  #reading = false;
  #failing = false;
  #observing = true;

  constructor(deps: OwedEventsCheckDeps) {
    this.#deps = deps;
    this.#gauge = deps.meter.createObservableGauge("cogmo.owed_events.oldest_pending_age", {
      description: "Seconds the oldest pending owed event has waited, 0 when none is pending",
      unit: "s",
    });
    this.#observe = (observer) => {
      if (this.#backlog !== null) {
        observer.observe(oldestAgeSeconds(this.#backlog, this.#deps.wall()));
      }
    };
    this.#gauge.addCallback(this.#observe);
  }

  evaluate(_now: number): CheckReading {
    this.#refresh();
    return owedEventsReading(this.#backlog, this.#deps.wall(), this.#deps.bounds.staleAfterMs);
  }

  stop(): void {
    if (!this.#observing) return;
    this.#observing = false;
    this.#gauge.removeCallback(this.#observe);
  }

  #refresh(): void {
    if (this.#reading) return;
    this.#reading = true;
    const { runInTx, store, bounds } = this.#deps;
    const read = Promise.try(() => runInTx((tx) => store.backlog(tx)));
    void finishesWithin(
      read.then((backlog) => {
        this.#backlog = backlog;
      }),
      bounds.readDeadlineMs,
    )
      .then(
        (within) => this.#settled(within ? null : new Error("the read passed its deadline")),
        (err: unknown) => this.#settled(err),
      )
      .finally(() => {
        this.#reading = false;
      });
  }

  /** Log the first failure of a streak, and the recovery after one. */
  #settled(failure: unknown): void {
    if (failure === null) {
      if (this.#failing) logger.info("liveness: reading owed events recovered");
      this.#failing = false;
      return;
    }
    if (!this.#failing) {
      logger.warn({ err: failure }, "liveness: reading owed events failed");
    }
    this.#failing = true;
  }
}

/** The `events:owed` entry, observing its gauge until `stop()`. */
export function owedEventsCheck(deps: OwedEventsCheckDeps): OwedEventsCheck {
  return new OwedEventsCheckImpl(deps);
}
