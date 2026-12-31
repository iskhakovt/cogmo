import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  gt,
  isNull,
  lte,
  ne,
  notLike,
  or,
  sql,
} from "drizzle-orm";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import { type MemoryOrigin, originFrom, recordedOrigin } from "../memory-tags.js";
import { type Lateness, scheduledTasks } from "./schema.js";

export {
  type Lateness,
  LatenessSchema,
  MAX_GRACE_SECONDS,
  MIN_GRACE_SECONDS,
} from "./schema.js";

/**
 * Starts the idempotency key of a message a tick has the agent send about an
 * unreadable schedule (`src/agent/scheduling/unreadable-schedule.ts`).
 */
export const UNREADABLE_SCHEDULE_KEY_PREFIX = "unreadable-schedule:";

/** Mirrors the `schedule_kind` PG enum. */
export type ScheduleKind = "recurring" | "one_off";

/** Mirrors the `schedule_source` PG enum. */
export type ScheduleSource = "agent" | "wizard" | "manual";

/**
 * A user/agent-defined scheduled task. `cron` is null for one-off rows
 * (the row fires once at `nextRunAt` and then flips `enabled = false`),
 * non-null for recurring rows (the ticker advances `nextRunAt` on every
 * fire). `timezone` anchors the cron expression so DST transitions don't
 * drift; `nextRunAt` itself is stored in UTC. See design/scheduling.md.
 */
export interface ScheduledTask {
  id: string;
  userId: string;
  profileId: string;
  /** Whose words the prompt holds. */
  origin: MemoryOrigin;
  kind: ScheduleKind;
  cron: string | null;
  timezone: string;
  prompt: string;
  nextRunAt: Date;
  lastRunAt: Date | null;
  /** The highest slot an admission dispatched; null until the first. */
  lastDispatchedFor: Date | null;
  enabled: boolean;
  lateness: Lateness;
  source: ScheduleSource;
  createdAt: Date;
}

/** `enableScheduledTask`'s outcome: a one-off that has fired is never enabled again. */
export type EnableScheduledTaskOutcome =
  { kind: "enabled" } | { kind: "already_fired" } | { kind: "not_found" };

/** The `scheduled_tasks` rows: prompts the ticker fires as a profile, once or on a cron. */
export interface ScheduledTaskStore {
  /**
   * Insert a scheduled task. Caller is responsible for cron / timezone
   * validation (done at the tool layer via `croner` + `Intl.DateTimeFormat`)
   * and for computing `nextRunAt` from the cron expression in the user's tz. The
   * DB CHECK pins the `kind ↔ cron` invariant: passing `cron: null` for a
   * `recurring` row (or non-null for `one_off`) raises a 23514 the caller
   * must translate. See design/scheduling.md.
   */
  createScheduledTask(
    tx: Transaction,
    params: {
      userId: string;
      profileId: string;
      origin: MemoryOrigin;
      kind: ScheduleKind;
      cron: string | null;
      timezone: string;
      prompt: string;
      nextRunAt: Date;
      enabled: boolean;
      lateness: Lateness;
      source: ScheduleSource;
    },
  ): Promise<ScheduledTask>;

  /**
   * Idempotent schedule creation. A second call carrying the same key returns
   * `kind: "recovered"` and the original row rather than scheduling a second
   * fire — the one duplicate on the durable-tool list that repeats forever.
   * Separate from {@link ScheduledTaskStore.createScheduledTask} because this one can
   * decline to insert. Mirrors `CodingStore.insertOrRecoverTask`.
   */
  createOrRecoverScheduledTask(
    tx: Transaction,
    params: {
      userId: string;
      profileId: string;
      origin: MemoryOrigin;
      kind: ScheduleKind;
      cron: string | null;
      timezone: string;
      prompt: string;
      nextRunAt: Date;
      enabled: boolean;
      lateness: Lateness;
      source: ScheduleSource;
      idempotencyKey: string;
    },
  ): Promise<{ kind: "new" | "recovered"; row: ScheduledTask }>;

  /** Load a single scheduled task by id. Returns undefined when not found. */
  getScheduledTask(tx: Transaction, id: string): Promise<ScheduledTask | undefined>;

  /**
   * Load a scheduled task by its idempotency key. Lets a caller recognise a
   * retry before spending a cap check on it — the row a retry is recovering
   * counts toward that cap.
   */
  getScheduledTaskByIdempotencyKey(
    tx: Transaction,
    key: string,
  ): Promise<ScheduledTask | undefined>;

  /**
   * List scheduled tasks for a user, newest-first. Used by `/schedules`
   * and `list_tasks`. `includeDisabled` defaults to `true` — `/schedules`
   * wants to show disabled rows; `list_tasks` callers that only want
   * "what's currently going to fire" pass `false`.
   */
  listScheduledTasks(
    tx: Transaction,
    userId: string,
    opts?: { includeDisabled?: boolean },
  ): Promise<ReadonlyArray<ScheduledTask>>;

  /**
   * Count scheduled tasks for a user. Faster than `listScheduledTasks`
   * when the caller only needs the total (e.g. the per-user cap check
   * in `SchedulingService.create`). Counts BOTH enabled and disabled
   * rows so a graveyard of disabled tasks can't bypass the cap by
   * toggling, but not the messages about unreadable schedules, which the
   * user didn't create.
   */
  countScheduledTasks(tx: Transaction, userId: string): Promise<number>;

  /**
   * Lock and return up to `limit` rows whose `next_run_at <= now` and that
   * are enabled, in `next_run_at` order; a one-off that has fired
   * (`last_run_at` set), or a task whose `next_run_at` is not after its
   * `last_run_at` (disabled at its final slot), is never due. Uses `FOR
   * UPDATE SKIP LOCKED` so a concurrent transaction (a tick that starts while
   * a timed-out tick's transaction is still open) doesn't double-pick the same
   * row. Caller MUST advance every returned row in the same transaction via
   * `advanceScheduledTask` before commit, otherwise the row will re-fire on
   * the next tick.
   *
   * It runs inside the ticker's activity, so it needs no determinism. `now` is
   * the timestamp the caller reads once and passes in, so the SQL predicate is
   * explicit.
   */
  lockDueScheduledTasks(
    tx: Transaction,
    params: { now: Date; limit: number },
  ): Promise<ReadonlyArray<ScheduledTask>>;

  /**
   * Advance a row after the ticker has picked it: stamp `last_run_at` to
   * the timestamp that was just fired, set `next_run_at` to the next
   * occurrence (or leave unchanged for one-offs — the row's `enabled` flips
   * to false instead). Caller computes `nextRunAt` from `croner` for
   * recurring rows and passes `disable: true` for one-offs so the same
   * row isn't picked again on the next tick.
   */
  advanceScheduledTask(
    tx: Transaction,
    id: string,
    params: { lastRunAt: Date; nextRunAt: Date; disable?: boolean },
  ): Promise<void>;

  /**
   * Lock a task `FOR UPDATE`: the first statement of a fire's admission, so
   * every admission of one task decides after the last commits.
   */
  lockScheduledTask(tx: Transaction, id: string): Promise<ScheduledTask | undefined>;

  /** Record the highest slot dispatched; the admission holds the row's lock. */
  setLastDispatchedFor(tx: Transaction, id: string, slot: Date): Promise<void>;

  /** Set `enabled = false`. No-ops if the row doesn't exist. */
  disableScheduledTask(tx: Transaction, id: string): Promise<void>;

  /**
   * Set `enabled = true` in one conditional write, refused as
   * `already_fired` for a one-off whose `last_run_at` is set: a second run is
   * a new task.
   */
  enableScheduledTask(tx: Transaction, id: string): Promise<EnableScheduledTaskOutcome>;

  /** Delete a scheduled task by id. No-ops if the row doesn't exist. */
  deleteScheduledTask(tx: Transaction, id: string): Promise<void>;
}

/** Not a one-off that has fired: the due pick's and the enable's guard. */
function notFiredOneOff() {
  return or(ne(scheduledTasks.kind, "one_off"), isNull(scheduledTasks.lastRunAt));
}

/**
 * Whether a task's cursor is a slot it already fired: a task disabled at its
 * final slot keeps the cursor there. {@link cursorNotFired} is its negation,
 * the due pick's guard, so a row enabled past the enable's refusal fires nothing.
 */
export function cursorFired(task: Pick<ScheduledTask, "lastRunAt" | "nextRunAt">): boolean {
  return task.lastRunAt !== null && task.nextRunAt.getTime() <= task.lastRunAt.getTime();
}

/** {@link cursorFired}'s negation, in SQL. */
function cursorNotFired() {
  return or(
    isNull(scheduledTasks.lastRunAt),
    gt(scheduledTasks.nextRunAt, scheduledTasks.lastRunAt),
  );
}

/** Column values shared by both scheduled-task insert paths. */
function scheduleValues(params: {
  userId: string;
  profileId: string;
  origin: MemoryOrigin;
  kind: ScheduleKind;
  cron: string | null;
  timezone: string;
  prompt: string;
  nextRunAt: Date;
  enabled: boolean;
  lateness: Lateness;
  source: ScheduleSource;
}) {
  return {
    userId: params.userId,
    profileId: params.profileId,
    origin: recordedOrigin(params.origin),
    kind: params.kind,
    cron: params.cron,
    timezone: params.timezone,
    prompt: params.prompt,
    nextRunAt: params.nextRunAt,
    enabled: params.enabled,
    lateness: params.lateness,
    source: params.source,
  };
}

function rowToScheduledTask(row: typeof scheduledTasks.$inferSelect): ScheduledTask {
  return {
    id: row.id,
    userId: row.userId,
    profileId: row.profileId,
    origin: originFrom(row.origin),
    kind: row.kind,
    cron: row.cron,
    timezone: row.timezone,
    prompt: row.prompt,
    nextRunAt: row.nextRunAt,
    lastRunAt: row.lastRunAt,
    lastDispatchedFor: row.lastDispatchedFor,
    enabled: row.enabled,
    lateness: row.lateness,
    source: row.source,
    createdAt: row.createdAt,
  };
}

export class DrizzleScheduledTaskStore implements ScheduledTaskStore {
  async createScheduledTask(
    tx: Transaction,
    params: {
      userId: string;
      profileId: string;
      origin: MemoryOrigin;
      kind: ScheduleKind;
      cron: string | null;
      timezone: string;
      prompt: string;
      nextRunAt: Date;
      enabled: boolean;
      lateness: Lateness;
      source: ScheduleSource;
    },
  ): Promise<ScheduledTask> {
    return rowToScheduledTask(
      single(await tx.insert(scheduledTasks).values(scheduleValues(params)).returning()),
    );
  }

  async createOrRecoverScheduledTask(
    tx: Transaction,
    params: {
      userId: string;
      profileId: string;
      origin: MemoryOrigin;
      kind: ScheduleKind;
      cron: string | null;
      timezone: string;
      prompt: string;
      nextRunAt: Date;
      enabled: boolean;
      lateness: Lateness;
      source: ScheduleSource;
      idempotencyKey: string;
    },
  ): Promise<{ kind: "new" | "recovered"; row: ScheduledTask }> {
    const key = params.idempotencyKey;
    // Keyed insert: see `.agents/rules/store-pattern.md` → Keyed inserts.
    //
    // `xmax = 0` distinguishes the outcomes, so the caller can recover a retry
    // inside the same transaction as its cap check rather than pre-reading in
    // one of its own.
    const rows = await tx
      .insert(scheduledTasks)
      .values({ ...scheduleValues(params), idempotencyKey: key })
      .onConflictDoUpdate({
        target: scheduledTasks.idempotencyKey,
        set: { idempotencyKey: key },
      })
      .returning({ ...getTableColumns(scheduledTasks), inserted: sql<boolean>`(xmax = 0)` });
    const { inserted, ...row } = single(rows);
    return { kind: inserted ? "new" : "recovered", row: rowToScheduledTask(row) };
  }

  async getScheduledTaskByIdempotencyKey(
    tx: Transaction,
    key: string,
  ): Promise<ScheduledTask | undefined> {
    const rows = await tx
      .select()
      .from(scheduledTasks)
      .where(eq(scheduledTasks.idempotencyKey, key))
      .limit(1);
    const row = rows[0];
    return row ? rowToScheduledTask(row) : undefined;
  }

  async getScheduledTask(tx: Transaction, id: string): Promise<ScheduledTask | undefined> {
    const rows = await tx.select().from(scheduledTasks).where(eq(scheduledTasks.id, id)).limit(1);
    const row = rows[0];
    return row ? rowToScheduledTask(row) : undefined;
  }

  async listScheduledTasks(
    tx: Transaction,
    userId: string,
    opts?: { includeDisabled?: boolean },
  ): Promise<ReadonlyArray<ScheduledTask>> {
    const includeDisabled = opts?.includeDisabled ?? true;
    const where = includeDisabled
      ? eq(scheduledTasks.userId, userId)
      : and(eq(scheduledTasks.userId, userId), eq(scheduledTasks.enabled, true));
    const rows = await tx
      .select()
      .from(scheduledTasks)
      .where(where)
      .orderBy(desc(scheduledTasks.createdAt));
    return rows.map(rowToScheduledTask);
  }

  async countScheduledTasks(tx: Transaction, userId: string): Promise<number> {
    const rows = await tx
      .select({ value: count() })
      .from(scheduledTasks)
      .where(
        and(
          eq(scheduledTasks.userId, userId),
          or(
            isNull(scheduledTasks.idempotencyKey),
            notLike(scheduledTasks.idempotencyKey, `${UNREADABLE_SCHEDULE_KEY_PREFIX}%`),
          ),
        ),
      );
    return rows[0]?.value ?? 0;
  }

  async lockDueScheduledTasks(
    tx: Transaction,
    params: { now: Date; limit: number },
  ): Promise<ReadonlyArray<ScheduledTask>> {
    const rows = await tx
      .select()
      .from(scheduledTasks)
      .where(
        and(
          eq(scheduledTasks.enabled, true),
          lte(scheduledTasks.nextRunAt, params.now),
          notFiredOneOff(),
          cursorNotFired(),
        ),
      )
      .orderBy(asc(scheduledTasks.nextRunAt))
      .limit(params.limit)
      .for("update", { skipLocked: true });
    return rows.map(rowToScheduledTask);
  }

  async advanceScheduledTask(
    tx: Transaction,
    id: string,
    params: { lastRunAt: Date; nextRunAt: Date; disable?: boolean },
  ): Promise<void> {
    const updates: {
      lastRunAt: Date;
      nextRunAt: Date;
      enabled?: boolean;
    } = {
      lastRunAt: params.lastRunAt,
      nextRunAt: params.nextRunAt,
    };
    if (params.disable) {
      updates.enabled = false;
    }
    await tx.update(scheduledTasks).set(updates).where(eq(scheduledTasks.id, id));
  }

  async lockScheduledTask(tx: Transaction, id: string): Promise<ScheduledTask | undefined> {
    const [row] = await tx
      .select()
      .from(scheduledTasks)
      .where(eq(scheduledTasks.id, id))
      .for("update");
    return row === undefined ? undefined : rowToScheduledTask(row);
  }

  async setLastDispatchedFor(tx: Transaction, id: string, slot: Date): Promise<void> {
    await tx
      .update(scheduledTasks)
      .set({ lastDispatchedFor: slot })
      .where(eq(scheduledTasks.id, id));
  }

  async disableScheduledTask(tx: Transaction, id: string): Promise<void> {
    await tx.update(scheduledTasks).set({ enabled: false }).where(eq(scheduledTasks.id, id));
  }

  async enableScheduledTask(tx: Transaction, id: string): Promise<EnableScheduledTaskOutcome> {
    const updated = await tx
      .update(scheduledTasks)
      .set({ enabled: true })
      .where(and(eq(scheduledTasks.id, id), notFiredOneOff()))
      .returning({ id: scheduledTasks.id });
    if (updated.length > 0) return { kind: "enabled" };
    const [row] = await tx
      .select({ id: scheduledTasks.id })
      .from(scheduledTasks)
      .where(eq(scheduledTasks.id, id));
    return row === undefined ? { kind: "not_found" } : { kind: "already_fired" };
  }

  async deleteScheduledTask(tx: Transaction, id: string): Promise<void> {
    await tx.delete(scheduledTasks).where(eq(scheduledTasks.id, id));
  }
}
