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
import { skills } from "../../skills/store/schema.js";
import { type ScheduleFireSkipReasonValue, scheduledTasks, scheduleFires } from "./schema.js";

export { MAX_MISSED_SLOTS } from "./schema.js";

export type ScheduleFireSkipReason = ScheduleFireSkipReasonValue;

interface FireFields {
  id: string;
  scheduleId: string;
  /** The slot, a UTC instant. */
  scheduledFor: Date;
  missedSlots: number;
  /** Null: no cutoff. */
  expiresAt: Date | null;
  createdAt: Date;
}

/** One slot of one schedule, by state (design/scheduling.md → Fires). */
export type ScheduleFire =
  | (FireFields & { status: "owed" })
  | (FireFields & { status: "dispatched"; resolvedAt: Date })
  | (FireFields & { status: "skipped"; skipReason: ScheduleFireSkipReason; resolvedAt: Date });

/** The tick's fire of one slot, before it is written. */
export interface NewFire {
  scheduleId: string;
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
  fire: ScheduleFire;
}

/** A conditional write on an `owed` fire: `stale` when the fire is no longer `owed`. */
export type FireTransition = { kind: "transitioned" } | { kind: "stale" };

/** What a fire starts, with the version of a skill that is live now. */
export type FireTarget =
  { kind: "task"; taskId: string } | { kind: "skill"; skillId: string; gitSha: string };

/** A fire with what it starts. */
export type TargetedFire = ScheduleFire & { target: FireTarget };

/** What `cogmo schedules fires list` shows. */
export interface FiresView {
  /** Oldest first. */
  owed: ReadonlyArray<Extract<TargetedFire, { status: "owed" }>>;
  /** Skipped at or after the `skippedSince` asked for, newest first. */
  skipped: ReadonlyArray<Extract<TargetedFire, { status: "skipped" }>>;
}

/** The `schedule_fires` rows: the tick writes them, one admission resolves each. */
export interface ScheduleFireStore {
  /**
   * The tick's keyed insert on `(scheduleId, scheduledFor)`, as `owed`, or as
   * `skipped: expired` for a slot already past its deadline: `inserted` on
   * the insert arm, which alone owes an `owed` fire's event, and `recovered`
   * with the committed row on a conflict.
   */
  insertOrRecoverFire(tx: Transaction, params: NewFire): Promise<InsertedFire>;

  /** The fire of one slot. */
  findFire(
    tx: Transaction,
    scheduleId: string,
    scheduledFor: Date,
  ): Promise<ScheduleFire | undefined>;

  /** A fire by its id, as `cogmo schedules fires list` prints it. */
  getFire(tx: Transaction, id: string): Promise<TargetedFire | undefined>;

  /** `owed` → `dispatched`. */
  claimFire(tx: Transaction, id: string, resolvedAt: Date): Promise<FireTransition>;

  /** `owed` → `skipped`, with its reason. */
  skipFire(
    tx: Transaction,
    id: string,
    params: { reason: ScheduleFireSkipReason; resolvedAt: Date },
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

type FireRow = typeof scheduleFires.$inferSelect;

function rowToFire(row: FireRow): ScheduleFire {
  const fields: FireFields = {
    id: row.id,
    scheduleId: row.scheduleId,
    scheduledFor: row.scheduledFor,
    missedSlots: row.missedSlots,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
  };
  return match(row.status)
    .with("owed", (): ScheduleFire => ({ ...fields, status: "owed" }))
    .with("dispatched", (): ScheduleFire => {
      // chk_schedule_fires_resolved sets it on every resolved fire.
      if (row.resolvedAt === null) throw new Error(`fire ${row.id}: dispatched, not resolved`);
      return { ...fields, status: "dispatched", resolvedAt: row.resolvedAt };
    })
    .with("skipped", (): ScheduleFire => {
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

/** Every fire, with the task or the skill whose schedule it is of. */
export function selectTargetedFires(tx: Transaction) {
  return tx
    .select({
      fire: scheduleFires,
      taskId: scheduledTasks.id,
      skillId: skills.id,
      gitSha: skills.gitSha,
    })
    .from(scheduleFires)
    .leftJoin(scheduledTasks, eq(scheduledTasks.scheduleId, scheduleFires.scheduleId))
    .leftJoin(skills, eq(skills.scheduleId, scheduleFires.scheduleId));
}

type TargetedFireRow = Awaited<ReturnType<typeof selectTargetedFires>>[number];

export function rowToTargetedFire({ fire, ...of }: TargetedFireRow): TargetedFire {
  return { ...rowToFire(fire), target: fireTarget(fire.scheduleId, of) };
}

function fireTarget(scheduleId: string, of: Omit<TargetedFireRow, "fire">): FireTarget {
  if (of.taskId !== null) return { kind: "task", taskId: of.taskId };
  if (of.skillId !== null && of.gitSha !== null) {
    return { kind: "skill", skillId: of.skillId, gitSha: of.gitSha };
  }
  // A schedule is written with, and deleted with, the one thing that points at it.
  throw new Error(`schedule ${scheduleId}: neither a task nor a skill points at it`);
}

export class DrizzleScheduleFireStore implements ScheduleFireStore {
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
      .insert(scheduleFires)
      .values({ ...fields, ...state })
      .onConflictDoUpdate({
        target: [scheduleFires.scheduleId, scheduleFires.scheduledFor],
        set: { scheduleId: sql`excluded.schedule_id` },
      })
      .returning({ ...getTableColumns(scheduleFires), inserted: sql<boolean>`(xmax = 0)` });
    const { inserted, ...row } = single(rows);
    return { kind: inserted ? "inserted" : "recovered", fire: rowToFire(row) };
  }

  async findFire(
    tx: Transaction,
    scheduleId: string,
    scheduledFor: Date,
  ): Promise<ScheduleFire | undefined> {
    const [row] = await tx
      .select()
      .from(scheduleFires)
      .where(
        and(eq(scheduleFires.scheduleId, scheduleId), eq(scheduleFires.scheduledFor, scheduledFor)),
      );
    return row === undefined ? undefined : rowToFire(row);
  }

  async getFire(tx: Transaction, id: string): Promise<TargetedFire | undefined> {
    const [row] = await selectTargetedFires(tx).where(eq(scheduleFires.id, id));
    return row === undefined ? undefined : rowToTargetedFire(row);
  }

  async claimFire(tx: Transaction, id: string, resolvedAt: Date): Promise<FireTransition> {
    const updated = await tx
      .update(scheduleFires)
      .set({ status: "dispatched", resolvedAt })
      .where(and(eq(scheduleFires.id, id), eq(scheduleFires.status, "owed")))
      .returning({ id: scheduleFires.id });
    return updated.length === 0 ? { kind: "stale" } : { kind: "transitioned" };
  }

  async skipFire(
    tx: Transaction,
    id: string,
    params: { reason: ScheduleFireSkipReason; resolvedAt: Date },
  ): Promise<FireTransition> {
    const updated = await tx
      .update(scheduleFires)
      .set({ status: "skipped", skipReason: params.reason, resolvedAt: params.resolvedAt })
      .where(and(eq(scheduleFires.id, id), eq(scheduleFires.status, "owed")))
      .returning({ id: scheduleFires.id });
    return updated.length === 0 ? { kind: "stale" } : { kind: "transitioned" };
  }

  async expireOwedFires(tx: Transaction, params: { now: Date; limit: number }): Promise<number> {
    const locked = await tx
      .select({ id: scheduleFires.id })
      .from(scheduleFires)
      .where(and(eq(scheduleFires.status, "owed"), lte(scheduleFires.expiresAt, params.now)))
      .orderBy(asc(scheduleFires.createdAt))
      .limit(params.limit)
      .for("update", { skipLocked: true });
    if (locked.length === 0) return 0;
    const updated = await tx
      .update(scheduleFires)
      .set({ status: "skipped", skipReason: "expired", resolvedAt: params.now })
      .where(
        and(
          inArray(
            scheduleFires.id,
            locked.map(({ id }) => id),
          ),
          eq(scheduleFires.status, "owed"),
        ),
      )
      .returning({ id: scheduleFires.id });
    return updated.length;
  }

  async pruneResolvedFires(
    tx: Transaction,
    params: { resolvedBefore: Date; limit: number },
  ): Promise<number> {
    const due = await tx
      .select({ id: scheduleFires.id })
      .from(scheduleFires)
      .where(
        and(ne(scheduleFires.status, "owed"), lt(scheduleFires.resolvedAt, params.resolvedBefore)),
      )
      .orderBy(asc(scheduleFires.resolvedAt))
      .limit(params.limit);
    if (due.length === 0) return 0;
    const deleted = await tx
      .delete(scheduleFires)
      .where(
        inArray(
          scheduleFires.id,
          due.map(({ id }) => id),
        ),
      )
      .returning({ id: scheduleFires.id });
    return deleted.length;
  }

  async oldestOwedFireAt(tx: Transaction): Promise<Date | null> {
    const [row] = await tx
      .select({ oldest: min(scheduleFires.createdAt) })
      .from(scheduleFires)
      .where(eq(scheduleFires.status, "owed"));
    return row?.oldest ?? null;
  }

  async inspectFires(tx: Transaction, params: { skippedSince: Date }): Promise<FiresView> {
    const owed = await selectTargetedFires(tx)
      .where(eq(scheduleFires.status, "owed"))
      .orderBy(asc(scheduleFires.createdAt));
    const skipped = await selectTargetedFires(tx)
      .where(
        and(
          eq(scheduleFires.status, "skipped"),
          gte(scheduleFires.resolvedAt, params.skippedSince),
        ),
      )
      .orderBy(desc(scheduleFires.resolvedAt));
    return {
      owed: owed.map(rowToTargetedFire).filter((fire) => fire.status === "owed"),
      skipped: skipped.map(rowToTargetedFire).filter((fire) => fire.status === "skipped"),
    };
  }
}
