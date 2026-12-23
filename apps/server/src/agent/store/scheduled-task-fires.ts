import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gte,
  inArray,
  lt,
  lte,
  min,
  ne,
  sql,
} from "drizzle-orm";
import { match } from "ts-pattern";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import { type ScheduledTaskFireSkipReasonValue, scheduledTaskFires } from "./schema.js";

export { MAX_MISSED_SLOTS } from "./schema.js";

export type ScheduledTaskFireSkipReason = ScheduledTaskFireSkipReasonValue;

interface FireFields {
  id: string;
  taskId: string;
  /** The slot, a UTC instant. */
  scheduledFor: Date;
  missedSlots: number;
  /** Null: no cutoff. */
  expiresAt: Date | null;
  createdAt: Date;
}

/** One slot of one scheduled task, by state (design/scheduling.md → Fires). */
export type ScheduledTaskFire =
  | (FireFields & { status: "owed" })
  | (FireFields & { status: "dispatched"; resolvedAt: Date })
  | (FireFields & { status: "skipped"; skipReason: ScheduledTaskFireSkipReason; resolvedAt: Date });

/** The tick's fire of one slot, before it is written. */
export interface NewFire {
  taskId: string;
  scheduledFor: Date;
  missedSlots: number;
  /** Null: no cutoff. */
  expiresAt: Date | null;
  /** `owed`, or born past its deadline: `skipped: expired`, resolved at the tick's `now`. */
  initial: { status: "owed" } | { status: "expired"; resolvedAt: Date };
}

/** The keyed insert's arm and the row it wrote or found. */
export interface InsertedFire {
  kind: "inserted" | "recovered";
  fire: ScheduledTaskFire;
}

/** A conditional write on an `owed` fire: `stale` when the fire is no longer `owed`. */
export type FireTransition = { kind: "transitioned" } | { kind: "stale" };

/** What `cogmo schedules fires list` shows. */
export interface FiresView {
  /** Oldest first. */
  owed: ReadonlyArray<Extract<ScheduledTaskFire, { status: "owed" }>>;
  /** Skipped at or after the `skippedSince` asked for, newest first. */
  skipped: ReadonlyArray<Extract<ScheduledTaskFire, { status: "skipped" }>>;
}

/** The `scheduled_task_fires` rows: the tick writes them, one admission resolves each. */
export interface ScheduledTaskFireStore {
  /**
   * The tick's keyed insert on `(taskId, scheduledFor)`, as `owed`, or as
   * `skipped: expired` for a slot already past its deadline: `inserted` on
   * the insert arm, which alone owes an `owed` fire's event, and `recovered`
   * with the committed row on a conflict.
   */
  insertOrRecoverFire(tx: Transaction, params: NewFire): Promise<InsertedFire>;

  /** The fire of one slot. */
  findFire(
    tx: Transaction,
    taskId: string,
    scheduledFor: Date,
  ): Promise<ScheduledTaskFire | undefined>;

  /** A fire by its id, as `cogmo schedules fires list` prints it. */
  getFire(tx: Transaction, id: string): Promise<ScheduledTaskFire | undefined>;

  /** `owed` → `dispatched`. */
  claimFire(tx: Transaction, id: string, resolvedAt: Date): Promise<FireTransition>;

  /** `owed` → `skipped`, with its reason. */
  skipFire(
    tx: Transaction,
    id: string,
    params: { reason: ScheduledTaskFireSkipReason; resolvedAt: Date },
  ): Promise<FireTransition>;

  /**
   * The sweep's expiry: up to `limit` `owed` fires whose `expires_at <= now`,
   * locked `FOR UPDATE SKIP LOCKED`, skipped `expired`. Returns how many.
   */
  expireOwedFires(tx: Transaction, params: { now: Date; limit: number }): Promise<number>;

  /** Delete up to `limit` fires resolved before `resolvedBefore`. Returns how many. */
  pruneResolvedFires(
    tx: Transaction,
    params: { resolvedBefore: Date; limit: number },
  ): Promise<number>;

  /** When the oldest `owed` fire was written; null when none is owed. */
  oldestOwedFireAt(tx: Transaction): Promise<Date | null>;

  /** Every `owed` fire, and the fires skipped at or after `skippedSince`. */
  inspectFires(tx: Transaction, params: { skippedSince: Date }): Promise<FiresView>;
}

type FireRow = typeof scheduledTaskFires.$inferSelect;

function rowToFire(row: FireRow): ScheduledTaskFire {
  const fields: FireFields = {
    id: row.id,
    taskId: row.taskId,
    scheduledFor: row.scheduledFor,
    missedSlots: row.missedSlots,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
  };
  return match(row.status)
    .with("owed", (): ScheduledTaskFire => ({ ...fields, status: "owed" }))
    .with("dispatched", (): ScheduledTaskFire => {
      // chk_scheduled_task_fires_resolved sets it on every resolved fire.
      if (row.resolvedAt === null) throw new Error(`fire ${row.id}: dispatched, not resolved`);
      return { ...fields, status: "dispatched", resolvedAt: row.resolvedAt };
    })
    .with("skipped", (): ScheduledTaskFire => {
      // The two CHECKs set both on every skipped fire.
      if (row.resolvedAt === null || row.skipReason === null) {
        throw new Error(`fire ${row.id}: skipped with no reason or resolution`);
      }
      return {
        ...fields,
        status: "skipped",
        skipReason: row.skipReason,
        resolvedAt: row.resolvedAt,
      };
    })
    .exhaustive();
}

export class DrizzleScheduledTaskFireStore implements ScheduledTaskFireStore {
  async insertOrRecoverFire(tx: Transaction, params: NewFire): Promise<InsertedFire> {
    const { initial, ...fields } = params;
    const state = match(initial)
      .with({ status: "owed" }, () => ({ status: "owed" as const }))
      .with({ status: "expired" }, ({ resolvedAt }) => ({
        status: "skipped" as const,
        skipReason: "expired" as const,
        resolvedAt,
      }))
      .exhaustive();
    // Keyed insert: see `.agents/rules/store-pattern.md` → Keyed inserts.
    const rows = await tx
      .insert(scheduledTaskFires)
      .values({ ...fields, ...state })
      .onConflictDoUpdate({
        target: [scheduledTaskFires.taskId, scheduledTaskFires.scheduledFor],
        set: { taskId: sql`excluded.task_id` },
      })
      .returning({ ...getTableColumns(scheduledTaskFires), inserted: sql<boolean>`(xmax = 0)` });
    const { inserted, ...row } = single(rows);
    return { kind: inserted ? "inserted" : "recovered", fire: rowToFire(row) };
  }

  async findFire(
    tx: Transaction,
    taskId: string,
    scheduledFor: Date,
  ): Promise<ScheduledTaskFire | undefined> {
    const [row] = await tx
      .select()
      .from(scheduledTaskFires)
      .where(
        and(
          eq(scheduledTaskFires.taskId, taskId),
          eq(scheduledTaskFires.scheduledFor, scheduledFor),
        ),
      );
    return row === undefined ? undefined : rowToFire(row);
  }

  async getFire(tx: Transaction, id: string): Promise<ScheduledTaskFire | undefined> {
    const [row] = await tx.select().from(scheduledTaskFires).where(eq(scheduledTaskFires.id, id));
    return row === undefined ? undefined : rowToFire(row);
  }

  async claimFire(tx: Transaction, id: string, resolvedAt: Date): Promise<FireTransition> {
    const updated = await tx
      .update(scheduledTaskFires)
      .set({ status: "dispatched", resolvedAt })
      .where(and(eq(scheduledTaskFires.id, id), eq(scheduledTaskFires.status, "owed")))
      .returning({ id: scheduledTaskFires.id });
    return updated.length === 0 ? { kind: "stale" } : { kind: "transitioned" };
  }

  async skipFire(
    tx: Transaction,
    id: string,
    params: { reason: ScheduledTaskFireSkipReason; resolvedAt: Date },
  ): Promise<FireTransition> {
    const updated = await tx
      .update(scheduledTaskFires)
      .set({ status: "skipped", skipReason: params.reason, resolvedAt: params.resolvedAt })
      .where(and(eq(scheduledTaskFires.id, id), eq(scheduledTaskFires.status, "owed")))
      .returning({ id: scheduledTaskFires.id });
    return updated.length === 0 ? { kind: "stale" } : { kind: "transitioned" };
  }

  async expireOwedFires(tx: Transaction, params: { now: Date; limit: number }): Promise<number> {
    const locked = await tx
      .select({ id: scheduledTaskFires.id })
      .from(scheduledTaskFires)
      .where(
        and(eq(scheduledTaskFires.status, "owed"), lte(scheduledTaskFires.expiresAt, params.now)),
      )
      .orderBy(asc(scheduledTaskFires.createdAt))
      .limit(params.limit)
      .for("update", { skipLocked: true });
    if (locked.length === 0) return 0;
    const updated = await tx
      .update(scheduledTaskFires)
      .set({ status: "skipped", skipReason: "expired", resolvedAt: params.now })
      .where(
        and(
          inArray(
            scheduledTaskFires.id,
            locked.map(({ id }) => id),
          ),
          eq(scheduledTaskFires.status, "owed"),
        ),
      )
      .returning({ id: scheduledTaskFires.id });
    return updated.length;
  }

  async pruneResolvedFires(
    tx: Transaction,
    params: { resolvedBefore: Date; limit: number },
  ): Promise<number> {
    const due = await tx
      .select({ id: scheduledTaskFires.id })
      .from(scheduledTaskFires)
      .where(
        and(
          ne(scheduledTaskFires.status, "owed"),
          lt(scheduledTaskFires.resolvedAt, params.resolvedBefore),
        ),
      )
      .orderBy(asc(scheduledTaskFires.resolvedAt))
      .limit(params.limit);
    if (due.length === 0) return 0;
    const deleted = await tx
      .delete(scheduledTaskFires)
      .where(
        inArray(
          scheduledTaskFires.id,
          due.map(({ id }) => id),
        ),
      )
      .returning({ id: scheduledTaskFires.id });
    return deleted.length;
  }

  async oldestOwedFireAt(tx: Transaction): Promise<Date | null> {
    const [row] = await tx
      .select({ oldest: min(scheduledTaskFires.createdAt) })
      .from(scheduledTaskFires)
      .where(eq(scheduledTaskFires.status, "owed"));
    return row?.oldest ?? null;
  }

  async inspectFires(tx: Transaction, params: { skippedSince: Date }): Promise<FiresView> {
    const owed = await tx
      .select()
      .from(scheduledTaskFires)
      .where(eq(scheduledTaskFires.status, "owed"))
      .orderBy(asc(scheduledTaskFires.createdAt));
    const skipped = await tx
      .select()
      .from(scheduledTaskFires)
      .where(
        and(
          eq(scheduledTaskFires.status, "skipped"),
          gte(scheduledTaskFires.resolvedAt, params.skippedSince),
        ),
      )
      .orderBy(desc(scheduledTaskFires.resolvedAt));
    return {
      owed: owed.map(rowToFire).filter((fire) => fire.status === "owed"),
      skipped: skipped.map(rowToFire).filter((fire) => fire.status === "skipped"),
    };
  }
}
