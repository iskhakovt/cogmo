/**
 * A store read a liveness check ages between evaluations (design/liveness.md,
 * the read rules of `events:owed`): `refresh()` starts a read unless one is
 * still running, however long past its deadline, and never awaits it. A read
 * past its deadline or failed logs once per streak and keeps the last value;
 * one that completes late is still the newest.
 */

import { logger } from "../logger.js";
import { finishesWithin } from "../util/finishes-within.js";

export interface CachedReadDeps<T> {
  read: () => Promise<T>;
  /** Deadline on one read, a connection's acquisition included. */
  deadlineMs: number;
  /** Wall-clock now. */
  wall: () => Date;
  /** What the log lines say is read, e.g. `owed events`. */
  subject: string;
}

export class CachedRead<T> {
  readonly #deps: CachedReadDeps<T>;
  #value: T | null = null;
  #readAt: Date;
  #reading = false;
  #failing = false;

  constructor(deps: CachedReadDeps<T>) {
    this.#deps = deps;
    this.#readAt = deps.wall();
  }

  /** The last value read; null before the first read succeeds. */
  get value(): T | null {
    return this.#value;
  }

  /** When the last read succeeded; the construction before the first. */
  get readAt(): Date {
    return this.#readAt;
  }

  refresh(): void {
    if (this.#reading) return;
    this.#reading = true;
    const { read, deadlineMs, wall } = this.#deps;
    const pending = Promise.try(read);
    // In flight until it settles, so a hung database holds one read, not one per tick.
    void pending
      .then(
        (value) => {
          this.#value = value;
          this.#readAt = wall();
          this.#settled(null);
        },
        (err: unknown) => this.#settled(err),
      )
      .finally(() => {
        this.#reading = false;
      });
    void finishesWithin(pending, deadlineMs).then(
      (within) => {
        if (!within) this.#settled(new Error("the read passed its deadline"));
      },
      // The rejection is the read's own, settled above.
      () => undefined,
    );
  }

  /** Log the first failure of a streak, and the recovery after one. */
  #settled(failure: unknown): void {
    if (failure === null) {
      if (this.#failing) logger.info(`liveness: reading ${this.#deps.subject} recovered`);
      this.#failing = false;
      return;
    }
    if (!this.#failing) {
      logger.warn({ err: failure }, `liveness: reading ${this.#deps.subject} failed`);
    }
    this.#failing = true;
  }
}
