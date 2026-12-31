/** The rows of the daily clean-up of ended tasks' clones (`coding_leftovers`). */

import { and, asc, eq, inArray, isNull, lte, notExists, or, sql } from "drizzle-orm";
import { match, P } from "ts-pattern";
import type { Transaction } from "../../../db/index.js";
import type { LeftoverFailure, LeftoverKeptReason } from "../types.js";
import { TERMINAL_STATUSES } from "./index.js";
import { codingLeftovers, codingRepos, codingTasks } from "./schema.js";

type Reported = { status: "removed" } | { status: "kept"; reason: LeftoverKeptReason };

export type LeftoverVerdict =
  | Reported
  /** There was no clone to check. */
  | { status: "gone" };

/** A row the owner has not been told of, with what names it to them. */
export type LeftoverNews = {
  taskId: string;
  repoName: string;
  worktreePath: string;
} & (Reported | { status: "failing"; since: Date; reason: LeftoverFailure });

export interface CodingLeftoverStore {
  /** A `waiting` row for each ended task with a host clone that has none. Returns how many. */
  openForEndedTasks(tx: Transaction, now: Date): Promise<number>;
  /** The waiting tasks seen ended by `endedBy`, the longest unchecked first. */
  listWaiting(
    tx: Transaction,
    args: { endedBy: Date; limit: number },
  ): Promise<ReadonlyArray<string>>;
  /**
   * Marks a check of a waiting row as started and, until it says otherwise,
   * as failing, `interrupted`. False when the row isn't waiting.
   */
  startCheck(tx: Transaction, taskId: string, now: Date): Promise<boolean>;
  /** Why the check came to no verdict. False when the row isn't waiting. */
  recordFailure(tx: Transaction, taskId: string, reason: LeftoverFailure): Promise<boolean>;
  /** The check found the clone not due yet: the row waits on, and isn't failing. False as above. */
  keepWaiting(tx: Transaction, taskId: string): Promise<boolean>;
  /**
   * `waiting` → its verdict, which the owner is then owed unless it is `gone`.
   * False when it wasn't waiting.
   */
  settle(tx: Transaction, taskId: string, verdict: LeftoverVerdict): Promise<boolean>;
  /** What the owner is owed: settled rows, and waiting ones failing since `failingBy` or before. */
  listUntold(
    tx: Transaction,
    args: { failingBy: Date; limit: number },
  ): Promise<ReadonlyArray<LeftoverNews>>;
  /** Marks exactly the news told: a row that has moved since stays owed. */
  markTold(tx: Transaction, news: ReadonlyArray<LeftoverNews>, now: Date): Promise<void>;
}

export class DrizzleCodingLeftoverStore implements CodingLeftoverStore {
  async openForEndedTasks(tx: Transaction, now: Date): Promise<number> {
    const tasks = await tx
      .select({ id: codingTasks.id })
      .from(codingTasks)
      .where(
        and(
          inArray(codingTasks.status, [...TERMINAL_STATUSES]),
          // A git-remote assignment, on a row of an earlier release, has no clone here.
          eq(sql`${codingTasks.worktreeAssignment}->>'type'`, "host-path"),
          notExists(
            tx
              .select({ one: sql`1` })
              .from(codingLeftovers)
              .where(eq(codingLeftovers.taskId, codingTasks.id)),
          ),
        ),
      );
    if (tasks.length === 0) return 0;
    const opened = await tx
      .insert(codingLeftovers)
      .values(tasks.map(({ id }) => ({ taskId: id, status: "waiting" as const, endedSeenAt: now })))
      .onConflictDoNothing()
      .returning({ id: codingLeftovers.id });
    return opened.length;
  }

  async listWaiting(
    tx: Transaction,
    args: { endedBy: Date; limit: number },
  ): Promise<ReadonlyArray<string>> {
    const rows = await tx
      .select({ taskId: codingLeftovers.taskId })
      .from(codingLeftovers)
      .where(
        and(eq(codingLeftovers.status, "waiting"), lte(codingLeftovers.endedSeenAt, args.endedBy)),
      )
      .orderBy(sql`${codingLeftovers.checkedAt} ASC NULLS FIRST`, asc(codingLeftovers.id))
      .limit(args.limit);
    return rows.map(({ taskId }) => taskId);
  }

  async startCheck(tx: Transaction, taskId: string, now: Date): Promise<boolean> {
    const rows = await tx
      .update(codingLeftovers)
      .set({
        checkedAt: now,
        failingSince: sql`COALESCE(${codingLeftovers.failingSince}, ${now.toISOString()}::timestamptz)`,
        failingReason: "interrupted",
      })
      .where(waitingRow(taskId))
      .returning({ id: codingLeftovers.id });
    return rows.length > 0;
  }

  async recordFailure(tx: Transaction, taskId: string, reason: LeftoverFailure): Promise<boolean> {
    const rows = await tx
      .update(codingLeftovers)
      .set({ failingReason: reason })
      .where(waitingRow(taskId))
      .returning({ id: codingLeftovers.id });
    return rows.length > 0;
  }

  async keepWaiting(tx: Transaction, taskId: string): Promise<boolean> {
    const rows = await tx
      .update(codingLeftovers)
      .set({ failingSince: null, failingReason: null, toldAt: null })
      .where(waitingRow(taskId))
      .returning({ id: codingLeftovers.id });
    return rows.length > 0;
  }

  async settle(tx: Transaction, taskId: string, verdict: LeftoverVerdict): Promise<boolean> {
    const rows = await tx
      .update(codingLeftovers)
      .set({
        status: verdict.status,
        keptReason: verdict.status === "kept" ? verdict.reason : null,
        failingSince: null,
        failingReason: null,
        toldAt: null,
      })
      .where(waitingRow(taskId))
      .returning({ id: codingLeftovers.id });
    return rows.length > 0;
  }

  async listUntold(
    tx: Transaction,
    args: { failingBy: Date; limit: number },
  ): Promise<ReadonlyArray<LeftoverNews>> {
    const rows = await tx
      .select({
        taskId: codingLeftovers.taskId,
        status: codingLeftovers.status,
        reason: codingLeftovers.keptReason,
        failingSince: codingLeftovers.failingSince,
        failingReason: codingLeftovers.failingReason,
        repoName: codingRepos.name,
        assignment: codingTasks.worktreeAssignment,
      })
      .from(codingLeftovers)
      .innerJoin(codingTasks, eq(codingTasks.id, codingLeftovers.taskId))
      .innerJoin(codingRepos, eq(codingRepos.id, codingTasks.repoId))
      .where(
        and(
          isNull(codingLeftovers.toldAt),
          or(
            inArray(codingLeftovers.status, ["removed", "kept"]),
            lte(codingLeftovers.failingSince, args.failingBy),
          ),
        ),
      )
      .orderBy(asc(codingLeftovers.id))
      .limit(args.limit);
    return rows.flatMap(
      ({
        taskId,
        repoName,
        assignment,
        status,
        reason,
        failingSince,
        failingReason,
      }): LeftoverNews[] => {
        if (assignment?.type !== "host-path") return [];
        const named = { taskId, repoName, worktreePath: assignment.worktreePath };
        return (
          match({ status, reason, failingSince, failingReason })
            .returnType<LeftoverNews[]>()
            .with({ status: "kept", reason: P.nonNullable }, (row) => [
              { ...named, status: "kept", reason: row.reason },
            ])
            .with({ status: "removed" }, () => [{ ...named, status: "removed" }])
            .with(
              { status: "waiting", failingSince: P.nonNullable, failingReason: P.nonNullable },
              (row) => [
                { ...named, status: "failing", since: row.failingSince, reason: row.failingReason },
              ],
            )
            // The CHECKs and the query leave out all of these.
            .with(
              { status: "gone" },
              { status: "kept", reason: null },
              { status: "waiting", failingSince: null },
              { status: "waiting", failingReason: null },
              () => [],
            )
            .exhaustive()
        );
      },
    );
  }

  async markTold(tx: Transaction, news: ReadonlyArray<LeftoverNews>, now: Date): Promise<void> {
    for (const { taskId, status } of news) {
      await tx
        .update(codingLeftovers)
        .set({ toldAt: now })
        .where(
          and(
            eq(codingLeftovers.taskId, taskId),
            eq(codingLeftovers.status, status === "failing" ? "waiting" : status),
          ),
        );
    }
  }
}

function waitingRow(taskId: string) {
  return and(eq(codingLeftovers.taskId, taskId), eq(codingLeftovers.status, "waiting"));
}
