/**
 * The owed-event relay (design/owed-events.md → Relay): one loop per
 * process that reads pending rows and hands their events to the publisher,
 * deleting each row the publisher accepts. A pass runs at start, after each
 * `wake()` and every period; one pass is in flight at a time, and a wake
 * during a pass queues one more. A pass never throws.
 *
 * A cursor kept in memory across passes makes the scan a cycle: a pass
 * starts after the last row the previous one visited, wraps to the oldest
 * row at the end, and stops where it started. A row that keeps failing is
 * retried once a cycle and blocks none behind it.
 *
 * No publish starts past the pass's deadline, bar two exceptions that keep
 * the cursor moving: a pass always makes its first publish, and a failed
 * batch always gets its first single publish.
 */

import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { DefinedEvent, EventPublisher } from "../../inngest/durable.js";
import { logger } from "../../logger.js";
import { describeError } from "../../util/describe-error.js";
import { finishesWithin } from "../../util/finishes-within.js";
import { loggableError } from "../../util/loggable-error.js";
import type { Dispatcher } from "../flow/dispatcher.js";
import { isPublishRefused } from "../publisher.js";
import type { DueRow, OwedEventStore, OwedRow, Refusal } from "../store/index.js";

/**
 * A pass's position: where it reads next, whether it has wrapped, its streak
 * of failed single publishes, its deadline, and whether it has published.
 */
interface Scan {
  afterId: string | null;
  wrapped: boolean;
  failedInARow: number;
  endsAt: number;
  published: boolean;
}

/** Whether the pass goes on after a batch or a single publish. */
type PassStep = { kind: "continue" } | { kind: "end" };

const CONTINUE: PassStep = { kind: "continue" };
const END: PassStep = { kind: "end" };

function ends(step: PassStep): boolean {
  return match(step)
    .with({ kind: "end" }, () => true)
    .with({ kind: "continue" }, () => false)
    .exhaustive();
}

function dueId(due: DueRow): string {
  return match(due)
    .with({ kind: "parsed" }, ({ row }) => row.id)
    .with({ kind: "unparseable" }, ({ id }) => id)
    .exhaustive();
}

export interface OwedEventRelay {
  /** Asks for a pass. Resolves when the next pass ends; never rejects. */
  wake(): Promise<void>;
  /**
   * Clear the timer and await the pass in flight, which publishes nothing
   * after its current publish. A second call returns at once.
   */
  stop(): Promise<void>;
}

export interface RelayBounds {
  /** How often a pass runs with no wake. */
  periodMs: number;
  /** Rows a pass reads at once. */
  batchSize: number;
  /** A pass starts no publish after this long, bar the ones that keep its cursor moving. */
  passMs: number;
  /** Deadline on each publish; a publish past it leaves its rows pending. */
  publishMs: number;
  /** Consecutive failed single publishes that end a pass: an engine is down. */
  failedPublishesPerPass: number;
}

export const OWED_RELAY_BOUNDS: RelayBounds = {
  periodMs: 30_000,
  batchSize: 100,
  passMs: 45_000,
  publishMs: 10_000,
  failedPublishesPerPass: 3,
};

export interface OwedEventRelayDeps {
  runInTx: Transactor;
  store: OwedEventStore;
  publisher: EventPublisher;
  dispatcher: Pick<Dispatcher, "concerns" | "check">;
  bounds: RelayBounds;
}

type PublishOutcome =
  | { kind: "accepted" }
  | { kind: "refused"; issues: string }
  | { kind: "failed"; error: unknown }
  | { kind: "timed_out" };

function toEvent(row: OwedRow): DefinedEvent {
  return { ...row.event, id: row.eventId };
}

/** Start the loop: a first pass now, then one every period and after each wake. */
export function startOwedEventRelay(deps: OwedEventRelayDeps): OwedEventRelay {
  return OwedEventRelayLoop.start(deps);
}

class OwedEventRelayLoop implements OwedEventRelay {
  readonly #deps: OwedEventRelayDeps;
  #timer: NodeJS.Timeout | null = null;
  #stopped = false;
  #current: Promise<void> | null = null;
  #queued: Promise<void> | null = null;
  /** The last row a pass visited; the next pass starts after it. */
  #cursor: string | null = null;

  private constructor(deps: OwedEventRelayDeps) {
    this.#deps = deps;
  }

  static start(deps: OwedEventRelayDeps): OwedEventRelayLoop {
    const loop = new OwedEventRelayLoop(deps);
    void loop.wake();
    loop.#timer = setInterval(() => void loop.wake(), deps.bounds.periodMs).unref();
    return loop;
  }

  wake(): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    if (this.#queued !== null) return this.#queued;
    if (this.#current === null) return this.#run();
    this.#queued = this.#current.then(() => {
      this.#queued = null;
      return this.#run();
    });
    return this.#queued;
  }

  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#stopped = true;
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    await this.#queued;
    await this.#current;
  }

  #run(): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    const pass = this.#pass()
      .catch((err: unknown) =>
        logger.error({ err: loggableError(err) }, "owed events: relay pass failed"),
      )
      .finally(() => {
        if (this.#current === pass) this.#current = null;
      });
    this.#current = pass;
    return pass;
  }

  async #pass(): Promise<void> {
    const { bounds } = this.#deps;
    const start = this.#cursor;
    const scan: Scan = {
      afterId: start,
      wrapped: start === null,
      failedInARow: 0,
      endsAt: Date.now() + bounds.passMs,
      published: false,
    };
    while (!this.#stopped && Date.now() < scan.endsAt) {
      const read = await this.#listDue(scan.afterId);
      if (read === null) return;
      // Past the wrap, rows after the start were visited at the pass's beginning.
      const rows =
        scan.wrapped && start !== null ? read.filter((due) => dueId(due) <= start) : read;
      const last = rows.at(-1);
      if (last !== undefined) {
        if (ends(await this.#relayBatch(rows, scan))) return;
        scan.afterId = dueId(last);
        this.#cursor = scan.afterId;
      }
      const reachedEnd = rows.length < read.length || read.length < bounds.batchSize;
      if (!reachedEnd) continue;
      this.#cursor = null;
      if (scan.wrapped) return;
      scan.wrapped = true;
      scan.afterId = null;
    }
  }

  /** Publish one batch of due rows. */
  async #relayBatch(rows: ReadonlyArray<DueRow>, scan: Scan): Promise<PassStep> {
    const sendable: OwedRow[] = [];
    for (const due of rows) {
      const accepted = await match(due)
        .with({ kind: "unparseable" }, async ({ id, eventId, issues }) => {
          await this.#refuse(id, eventId, { reason: "unparseable", issues });
          return null;
        })
        .with({ kind: "parsed" }, async ({ row }) => {
          const issues = await this.#checkIssues(row);
          if (issues === null) return row;
          await this.#refuse(row.id, row.eventId, { reason: "invalid_event", issues });
          return null;
        })
        .exhaustive();
      if (accepted !== null) sendable.push(accepted);
    }
    if (this.#stopped) return END;
    if (sendable.length === 0) return CONTINUE;
    if (scan.published && Date.now() >= scan.endsAt) return END;
    scan.published = true;

    const batch = await this.#publish(sendable.map(toEvent));
    const [only] = sendable;
    // A one-row batch was that row's single publish.
    if (sendable.length === 1 && only !== undefined) return this.#afterSingle(only, batch, scan);
    const settled = await match(batch)
      .with({ kind: "accepted" }, async () => {
        await this.#settle(sendable);
        return true;
      })
      .with({ kind: "refused" }, { kind: "failed" }, { kind: "timed_out" }, async ({ kind }) => {
        logger.warn(
          { outcome: kind, rows: sendable.length },
          "owed events: batch publish failed; publishing its rows one by one",
        );
        return false;
      })
      .exhaustive();
    if (settled) return CONTINUE;
    for (const [i, row] of sendable.entries()) {
      // The first goes whatever the deadline, so the next pass starts past it.
      if (this.#stopped || (i > 0 && Date.now() >= scan.endsAt)) return END;
      const step = await this.#afterSingle(row, await this.#publish([toEvent(row)]), scan);
      if (ends(step)) return END;
    }
    return CONTINUE;
  }

  /** Settle, refuse or count one row's publish and move the cursor past it. */
  async #afterSingle(row: OwedRow, outcome: PublishOutcome, scan: Scan): Promise<PassStep> {
    this.#cursor = row.id;
    return match(outcome)
      .with({ kind: "accepted" }, async () => {
        scan.failedInARow = 0;
        await this.#settle([row]);
        return CONTINUE;
      })
      .with({ kind: "refused" }, async ({ issues }) => {
        scan.failedInARow = 0;
        await this.#refuse(row.id, row.eventId, { reason: "invalid_event", issues });
        return CONTINUE;
      })
      .with({ kind: "failed" }, ({ error }) =>
        this.#failedSingle(row, scan, { outcome: "failed", err: loggableError(error) }),
      )
      .with({ kind: "timed_out" }, () => this.#failedSingle(row, scan, { outcome: "timed_out" }))
      .exhaustive();
  }

  /** Count a failed single publish; the streak's limit ends the pass. */
  #failedSingle(
    row: OwedRow,
    scan: Scan,
    fields: { outcome: "failed" | "timed_out"; err?: unknown },
  ): PassStep {
    scan.failedInARow += 1;
    logger.warn(
      { eventId: row.eventId, ...fields },
      "owed events: publish failed; the row stays pending",
    );
    return scan.failedInARow >= this.#deps.bounds.failedPublishesPerPass ? END : CONTINUE;
  }

  async #listDue(afterId: string | null): Promise<ReadonlyArray<DueRow> | null> {
    const { runInTx, store, bounds } = this.#deps;
    try {
      return await runInTx((tx) => store.listDue(tx, { afterId, limit: bounds.batchSize }));
    } catch (err) {
      logger.error({ err: loggableError(err) }, "owed events: reading due rows failed");
      return null;
    }
  }

  /** The dispatcher's contract error for an event it concerns, or null. */
  async #checkIssues(row: OwedRow): Promise<string | null> {
    const { dispatcher } = this.#deps;
    if (!dispatcher.concerns(row.event.name)) return null;
    const checked = await dispatcher.check([toEvent(row)]);
    return checked.match(
      () => null,
      (error) => JSON.stringify(error),
    );
  }

  async #publish(events: DefinedEvent[]): Promise<PublishOutcome> {
    const { publisher, bounds } = this.#deps;
    try {
      const within = await finishesWithin(publisher.send(events), bounds.publishMs);
      return within ? { kind: "accepted" } : { kind: "timed_out" };
    } catch (error) {
      return isPublishRefused(error)
        ? { kind: "refused", issues: describeError(error) }
        : { kind: "failed", error };
    }
  }

  async #settle(rows: ReadonlyArray<OwedRow>): Promise<void> {
    const { runInTx, store } = this.#deps;
    try {
      await runInTx((tx) =>
        store.settle(
          tx,
          rows.map(({ id }) => id),
        ),
      );
    } catch (err) {
      logger.error(
        { err: loggableError(err), rows: rows.length },
        "owed events: settling published rows failed",
      );
    }
  }

  async #refuse(id: string, eventId: string, refusal: Refusal): Promise<void> {
    const { runInTx, store } = this.#deps;
    // The issues can quote a thrown error, so only the row holds them (`cogmo events owed list`).
    logger.error(
      { eventId, reason: refusal.reason },
      "owed events: event refused; it waits for an operator",
    );
    try {
      const outcome = await runInTx((tx) => store.refuse(tx, id, refusal));
      match(outcome)
        .with({ kind: "refused" }, () => undefined)
        .with({ kind: "stale" }, () =>
          logger.info({ eventId }, "owed events: row no longer pending"),
        )
        .exhaustive();
    } catch (err) {
      logger.error({ err: loggableError(err), eventId }, "owed events: recording a refusal failed");
    }
  }
}
