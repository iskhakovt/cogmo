import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  type SQL,
  sql,
} from "drizzle-orm";
import * as R from "remeda";
import { match, P } from "ts-pattern";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import {
  type InboundBatchStatus,
  type InboundMessageSource,
  inboundMessages,
} from "../../transport/store/schema.js";
import type { InboundContent } from "../conversation/inbound-content.js";
import {
  type CooldownState,
  conversations,
  type TurnBatchSourceValue,
  type TurnFailureKindValue,
  type TurnPauseReasonValue,
  type TurnSettlementWakeValue,
  type TurnStatusValue,
  turns,
} from "./schema.js";

export type TurnBatchSource = TurnBatchSourceValue;

/** The class of a chat turn's batch: what a wake admits, never a pipeline stage's prompt. */
type ChatBatchSource = Exclude<TurnBatchSource, "pipeline">;
export type TurnFailureKind = TurnFailureKindValue;

interface TurnFields {
  id: string;
  executionKey: string;
  conversationId: string;
  batchSource: TurnBatchSource;
  /** The rows the turn admitted, in id order. Never empty. */
  inboundIds: ReadonlyArray<string>;
  /** Rows other wakes authorised while the turn was open. */
  deferredIds: ReadonlyArray<string>;
  settlementWake: TurnSettlementWakeValue;
  /** The `lastErroredAt` of the elapsed cooldown the turn probes; null when it probes none. */
  probedCooldownEpoch: string | null;
  /** Null until the turn's user row is written. */
  userMessageId: string | null;
  /** The pause generation: 0 before any pause. */
  pauses: number;
  /** The `inbound/ready` id that asked the turn to stop; set once, never cleared. */
  interruptWakeId: string | null;
  createdAt: Date;
}

/** One admitted turn, by state (design/turn-workflow.md → States). */
export type Turn =
  | (TurnFields & { status: "open" })
  | (TurnFields & { status: "paused"; pauseReason: TurnPauseReasonValue })
  | (TurnFields & { status: "completed"; userMessageId: string; replyMessageId: string })
  | (TurnFields & {
      status: "interrupted";
      userMessageId: string;
      replyMessageId: string;
      interruptWakeId: string;
    })
  | (TurnFields & { status: "failed"; failureKind: TurnFailureKind });

/** The statuses a turn ends in. */
export type TurnTerminalStatus = "completed" | "interrupted" | "failed";

/**
 * Which statuses are terminal, for the retention sweep and the reconciler's
 * settlement scan; a new status takes a side here.
 */
export const TERMINAL: { readonly [S in TurnStatusValue]: boolean } = {
  open: false,
  paused: false,
  completed: true,
  interrupted: true,
  failed: true,
};

/** Whether a turn in `status` holds its conversation: `open` or `paused` (`uq_turns_open`). */
function isHeld(status: TurnStatusValue): boolean {
  return match(status)
    .with("open", "paused", () => true)
    .with("completed", "interrupted", "failed", () => false)
    .exhaustive();
}

/**
 * A guarded write on a turn: `stale` with the turn as found when its guard
 * no longer holds, `not_found` when no turn has the key.
 */
export type TurnStateTransition =
  { kind: "transitioned"; turn: Turn } | { kind: "stale"; turn: Turn } | { kind: "not_found" };

/**
 * Pause: `open` at generation g − 1 → `paused` at g. `paused` with the turn
 * paused at g, by this write or by an earlier attempt of it; `stale` with the
 * turn as found otherwise; `not_found` when no turn has the id.
 */
export type PauseTurnTransition =
  { kind: "paused"; turn: Turn } | { kind: "stale"; turn: Turn } | { kind: "not_found" };

/**
 * Resume: `paused` at generation g → `open`. `resumed` with the turn open at
 * g, by this write or by an earlier attempt of it; `interrupt_requested`
 * with the turn paused at g carrying an interrupt request, written nothing;
 * `stale` with the turn as found otherwise; `not_found` when no turn has the
 * id.
 */
export type ResumeTurnTransition =
  | { kind: "resumed"; turn: Turn }
  | { kind: "interrupt_requested"; turn: Turn }
  | { kind: "stale"; turn: Turn }
  | { kind: "not_found" };

/** Pause's arguments: the reason and the generation the pause makes, 1 for the first. */
export interface TurnPause {
  reason: TurnPauseReasonValue;
  generation: number;
}

/**
 * The conversation as its write found it, and the transaction's clock. Every
 * transition that settles the conversation's batching takes it, so a
 * transaction can only Admit, Defer, Complete, Fail or Consume after it took
 * the conversation write, and only on that conversation's turns.
 */
export interface LockedConversation {
  conversationId: string;
  cooldownState: CooldownState | null;
  /** The database's `now()`: the transaction's start. */
  now: Date;
}

/** A chat inbound waiting for a turn. */
export interface PendingInbound {
  id: string;
  source: ChatBatchSource;
}

/** An admitted inbound row, as the turn reads it. */
export interface TurnInboundRow {
  id: string;
  content: InboundContent;
  source: ChatBatchSource;
}

/** What Admit writes, on the locked conversation. */
export interface NewTurn {
  executionKey: string;
  batchSource: ChatBatchSource;
  /** Pending rows of the conversation, every one of `batchSource`; never empty. */
  inboundIds: ReadonlyArray<string>;
  deferredIds: ReadonlyArray<string>;
  probedCooldownEpoch: string | null;
}

/** What a stage's open writes, on the locked conversation. */
export interface NewPipelineTurn {
  executionKey: string;
  /** The stage's prompt, an `exempt` row no turn claims. */
  promptInboundId: string;
}

/** A turn's user row and the inbound messages it was made of. */
export interface TurnRequest {
  executionKey: string;
  userMessageId: string;
  inboundIds: ReadonlyArray<string>;
  /** The turn is `open` or `paused`: its reply is still owed. */
  held: boolean;
}

/**
 * The `turns` rows and the batching of chat inbounds (design/turn-batching.md):
 * each transition writes the turn and its rows together. Admit, Defer,
 * Complete, Fail and Consume take the {@link LockedConversation} that
 * {@link TurnStore.lockConversationForTurn} returns, which serializes them per
 * conversation. A write over named inbound ids whose row count differs from
 * the rows that exist throws: the conversation write makes it impossible. A
 * row may be gone, since removing a channel deletes its inbound rows whatever
 * their status; a turn's transitions and reads work on the rows that are left.
 */
export interface TurnStore {
  /**
   * The conversation write: an UPDATE with a no-op SET of a non-key column,
   * so its lock is `FOR NO KEY UPDATE` and an inbound insert's foreign-key
   * check doesn't wait on it. Two overlapping ones conflict on the row and the
   * later fails `40001`. Undefined when the conversation doesn't exist.
   */
  lockConversationForTurn(
    tx: Transaction,
    conversationId: string,
  ): Promise<LockedConversation | undefined>;

  /**
   * Bound each statement of an exit write's transaction
   * (design/turn-workflow.md → Activities): `lock_timeout` 2 s, so an attempt
   * waiting on a lock ends and retries, and `statement_timeout` 5 s, for the
   * transaction only. Called first, before the conversation write.
   */
  boundExitWrite(tx: Transaction): Promise<void>;

  findTurnByExecutionKey(tx: Transaction, executionKey: string): Promise<Turn | undefined>;

  getTurn(tx: Transaction, turnId: string): Promise<Turn | undefined>;

  /** The conversation's held turn, `open` or `paused`, if any: at most one (`uq_turns_open`). */
  findHeldTurn(tx: Transaction, conversationId: string): Promise<Turn | undefined>;

  /** What each of the conversation's turns answers, for those that have their user row. */
  listTurnRequests(tx: Transaction, conversationId: string): Promise<ReadonlyArray<TurnRequest>>;

  /**
   * The turn whose interrupt request is the `inbound/ready` `wakeEventId`
   * (`uq_turns_interrupt_wake`).
   */
  findTurnByInterruptWake(tx: Transaction, wakeEventId: string): Promise<Turn | undefined>;

  /**
   * The turn row `FOR UPDATE`, the locked conversation's: an exit's first read
   * after the conversation write.
   */
  lockTurnForExit(
    tx: Transaction,
    locked: LockedConversation,
    turnId: string,
  ): Promise<Turn | undefined>;

  /** An inbound's batching status and source; undefined when no row has the id. */
  getInboundBatching(
    tx: Transaction,
    inboundId: string,
  ): Promise<{ batchStatus: InboundBatchStatus; source: InboundMessageSource } | undefined>;

  /** The conversation's pending chat inbounds, in id order. */
  listPendingInbound(
    tx: Transaction,
    conversationId: string,
  ): Promise<ReadonlyArray<PendingInbound>>;

  /** Whether the conversation has a waiting row: a `pending` or `claimed` chat inbound. */
  hasWaitingInbound(tx: Transaction, conversationId: string): Promise<boolean>;

  /**
   * Each conversation whose newest waiting row created before `before` was
   * created after `after`, with that row's id; both bounds exclusive. Ordered
   * by the row's id.
   */
  listNewestWaitingInbound(
    tx: Transaction,
    bounds: { after: Date; before: Date },
  ): Promise<ReadonlyArray<{ conversationId: string; inboundMessageId: string }>>;

  /** These inbound rows that exist, in id order. Throws when one is no chat row. */
  listInboundRows(
    tx: Transaction,
    ids: ReadonlyArray<string>,
  ): Promise<ReadonlyArray<TurnInboundRow>>;

  /**
   * Admit: a new `open` turn, its rows `pending` → `claimed`. Throws where a
   * row is not a pending one of `batchSource`. The conversation write
   * serializes admissions, so `uq_turns_open` and the execution key's
   * uniqueness hold before the insert (design/turn-batching.md → Schema,
   * → The conversation write); a conflict on either is an invariant violation.
   */
  admitTurn(tx: Transaction, locked: LockedConversation, turn: NewTurn): Promise<Turn>;

  /**
   * A pipeline stage's `open` turn over its prompt, at no pause and probing no
   * cooldown. Keyed on `execution_key` with a no-op SET: `inserted` is false
   * when the key's turn already existed, which is returned instead.
   */
  insertOrRecoverPipelineTurn(
    tx: Transaction,
    locked: LockedConversation,
    turn: NewPipelineTurn,
  ): Promise<{ turn: Turn; inserted: boolean }>;

  /**
   * Defer: a held turn (`open` or `paused`) keeps its status, appending the
   * ids it doesn't hold yet to `deferred_ids`.
   */
  deferToTurn(
    tx: Transaction,
    locked: LockedConversation,
    turnId: string,
    ids: ReadonlyArray<string>,
  ): Promise<TurnStateTransition>;

  /**
   * The interrupt request: `interrupt_wake_id` on a held `user` turn that
   * carries none, `WHERE status IN ('open', 'paused') AND batch_source = 'user'
   * AND interrupt_wake_id IS NULL`. The status is untouched.
   */
  requestInterrupt(
    tx: Transaction,
    locked: LockedConversation,
    turnId: string,
    wakeEventId: string,
  ): Promise<TurnStateTransition>;

  /** The turn's user row, on a turn `open` at `generation` that has none yet. */
  setTurnUserMessage(
    tx: Transaction,
    turnId: string,
    generation: number,
    userMessageId: string,
  ): Promise<TurnStateTransition>;

  /**
   * Complete: `open` → `completed` with its reply, a chat turn's rows
   * `claimed` → `answered`, and `settlement_wake` `owed` when rows were deferred to it.
   */
  completeTurn(
    tx: Transaction,
    locked: LockedConversation,
    turnId: string,
    replyMessageId: string,
  ): Promise<TurnStateTransition>;

  /**
   * Pause: `open` → `paused`, `WHERE status = 'open' AND pauses = generation - 1`,
   * writing the reason and `pauses = generation`. A turn already `paused` at
   * the generation is this pause, applied before.
   */
  pauseTurn(
    tx: Transaction,
    locked: LockedConversation,
    turnId: string,
    pause: TurnPause,
  ): Promise<PauseTurnTransition>;

  /**
   * Resume: `paused` → `open`, `WHERE status = 'paused' AND pauses = generation
   * AND interrupt_wake_id IS NULL`, clearing the reason and setting
   * `resumed_at`. A turn already `open` at the generation is this resume,
   * applied before; one paused at it with a request is `interrupt_requested`.
   */
  resumeTurn(
    tx: Transaction,
    locked: LockedConversation,
    turnId: string,
    generation: number,
  ): Promise<ResumeTurnTransition>;

  /**
   * Fail: a held turn (`open` or `paused`) → `failed`, its pause reason
   * cleared, a chat turn's rows back to `pending`, and `settlement_wake`
   * `owed` when rows were deferred to it or the kind is `abandoned` or
   * `released`.
   */
  failTurn(
    tx: Transaction,
    locked: LockedConversation,
    executionKey: string,
    failureKind: TurnFailureKind,
  ): Promise<TurnStateTransition>;

  /**
   * Interrupt after the user row: a held turn with a request and its user row
   * → `interrupted` with its closing row as the reply, its pause reason
   * cleared, its rows `claimed` → `answered`, and `settlement_wake` `owed`
   * when rows were deferred to it. It arms and clears no cooldown.
   */
  interruptTurn(
    tx: Transaction,
    locked: LockedConversation,
    turnId: string,
    replyMessageId: string,
  ): Promise<TurnStateTransition>;

  /**
   * Release, the interrupt before the user row: a held turn with a request
   * and no user row → `failed` (`released`), its pause reason cleared, its
   * rows back to `pending`, and `settlement_wake` `owed`, which admits them
   * with the newer rows. It arms no cooldown.
   */
  releaseTurn(
    tx: Transaction,
    locked: LockedConversation,
    turnId: string,
  ): Promise<TurnStateTransition>;

  /**
   * Consume: `settlement_wake` `owed` or `redriven` → `consumed`, so whichever
   * of a wake and its re-drive comes second is `stale`; the status is untouched.
   */
  consumeSettlementWake(
    tx: Transaction,
    locked: LockedConversation,
    turnId: string,
  ): Promise<TurnStateTransition>;

  /**
   * Clear the conversation's cooldown when it is still the epoch `epoch`
   * names; true when it cleared one. A newer epoch is kept.
   */
  clearCooldownEpoch(tx: Transaction, locked: LockedConversation, epoch: string): Promise<boolean>;
}

type TurnRow = typeof turns.$inferSelect;

/** The statuses that hold a conversation: {@link isHeld}, the reconciler and liveness read them. */
export const HELD: ReadonlyArray<TurnStatusValue> = ["open", "paused"];

function rowToTurn(row: TurnRow): Turn {
  const fields: TurnFields = {
    id: row.id,
    executionKey: row.executionKey,
    conversationId: row.conversationId,
    batchSource: row.batchSource,
    inboundIds: [...row.inboundIds],
    deferredIds: [...row.deferredIds],
    settlementWake: row.settlementWake,
    probedCooldownEpoch: row.probedCooldownEpoch,
    userMessageId: row.userMessageId,
    pauses: row.pauses,
    interruptWakeId: row.interruptWakeId,
    createdAt: row.createdAt,
  };
  return match(row.status)
    .with("open", (): Turn => ({ ...fields, status: "open" }))
    .with("paused", (): Turn => {
      // chk_turns_pause_reason sets it on a paused turn.
      if (row.pauseReason === null) throw new Error(`turn ${row.id}: paused with no reason`);
      return { ...fields, status: "paused", pauseReason: row.pauseReason };
    })
    .with("completed", (): Turn => {
      // chk_turns_reply and chk_turns_user_message set both on a completed turn.
      if (row.replyMessageId === null || row.userMessageId === null) {
        throw new Error(`turn ${row.id}: completed without its rows`);
      }
      return {
        ...fields,
        status: "completed",
        userMessageId: row.userMessageId,
        replyMessageId: row.replyMessageId,
      };
    })
    .with("interrupted", (): Turn => {
      // chk_turns_reply, chk_turns_user_message and chk_turns_interrupted set all three.
      if (
        row.replyMessageId === null ||
        row.userMessageId === null ||
        row.interruptWakeId === null
      ) {
        throw new Error(`turn ${row.id}: interrupted without its rows`);
      }
      return {
        ...fields,
        status: "interrupted",
        userMessageId: row.userMessageId,
        replyMessageId: row.replyMessageId,
        interruptWakeId: row.interruptWakeId,
      };
    })
    .with("failed", (): Turn => {
      // chk_turns_failure_kind sets it on a failed turn.
      if (row.failureKind === null) throw new Error(`turn ${row.id}: failed with no kind`);
      return { ...fields, status: "failed", failureKind: row.failureKind };
    })
    .exhaustive();
}

/** A chat row's source: pending and claimed rows are never a pipeline's (chk_inbound_batch_exempt). */
function chatSource(id: string, source: InboundMessageSource): ChatBatchSource {
  if (source === "pipeline") throw new Error(`inbound ${id}: a pipeline row in a chat batch`);
  return source;
}

/** A transition on a turn of another conversation than the locked one is a bug. */
function assertLockedConversation(locked: LockedConversation, turn: Turn): void {
  if (turn.conversationId !== locked.conversationId) {
    throw new Error(
      `turn ${turn.id}: conversation ${turn.conversationId}, locked ${locked.conversationId}`,
    );
  }
}

function assertRowCount(written: number, expected: number, what: string): void {
  if (written !== expected) {
    throw new Error(`${what}: wrote ${written} inbound rows of ${expected}`);
  }
}

export class DrizzleTurnStore implements TurnStore {
  async lockConversationForTurn(
    tx: Transaction,
    conversationId: string,
  ): Promise<LockedConversation | undefined> {
    const rows = await tx
      .update(conversations)
      // A no-op SET of a non-key column: the lock is FOR NO KEY UPDATE.
      .set({ isPrivate: sql`${conversations.isPrivate}` })
      .where(eq(conversations.id, conversationId))
      .returning({
        cooldownState: conversations.cooldownState,
        now: sql<Date>`now()`.mapWith(turns.createdAt),
      });
    const row = rows[0];
    if (row === undefined) return undefined;
    return { conversationId, cooldownState: row.cooldownState, now: row.now };
  }

  async boundExitWrite(tx: Transaction): Promise<void> {
    // `SET LOCAL` takes no bind parameter; `set_config(…, true)` is its function form.
    await tx.execute(
      sql`SELECT set_config('lock_timeout', '2s', true), set_config('statement_timeout', '5s', true)`,
    );
  }

  async findTurnByExecutionKey(tx: Transaction, executionKey: string): Promise<Turn | undefined> {
    const rows = await tx.select().from(turns).where(eq(turns.executionKey, executionKey));
    return rows[0] === undefined ? undefined : rowToTurn(rows[0]);
  }

  async getTurn(tx: Transaction, turnId: string): Promise<Turn | undefined> {
    const rows = await tx.select().from(turns).where(eq(turns.id, turnId));
    return rows[0] === undefined ? undefined : rowToTurn(rows[0]);
  }

  async findHeldTurn(tx: Transaction, conversationId: string): Promise<Turn | undefined> {
    const rows = await tx
      .select()
      .from(turns)
      .where(and(eq(turns.conversationId, conversationId), inArray(turns.status, [...HELD])));
    return rows[0] === undefined ? undefined : rowToTurn(rows[0]);
  }

  async listTurnRequests(
    tx: Transaction,
    conversationId: string,
  ): Promise<ReadonlyArray<TurnRequest>> {
    const rows = await tx
      .select({
        executionKey: turns.executionKey,
        userMessageId: turns.userMessageId,
        inboundIds: turns.inboundIds,
        status: turns.status,
      })
      .from(turns)
      .where(eq(turns.conversationId, conversationId));
    return rows.flatMap(({ userMessageId, status, ...row }) =>
      userMessageId === null ? [] : [{ ...row, userMessageId, held: HELD.includes(status) }],
    );
  }

  async findTurnByInterruptWake(tx: Transaction, wakeEventId: string): Promise<Turn | undefined> {
    const rows = await tx.select().from(turns).where(eq(turns.interruptWakeId, wakeEventId));
    return rows[0] === undefined ? undefined : rowToTurn(rows[0]);
  }

  async lockTurnForExit(
    tx: Transaction,
    locked: LockedConversation,
    turnId: string,
  ): Promise<Turn | undefined> {
    const rows = await tx.select().from(turns).where(eq(turns.id, turnId)).for("update");
    if (rows[0] === undefined) return undefined;
    const found = rowToTurn(rows[0]);
    assertLockedConversation(locked, found);
    return found;
  }

  async getInboundBatching(
    tx: Transaction,
    inboundId: string,
  ): Promise<{ batchStatus: InboundBatchStatus; source: InboundMessageSource } | undefined> {
    const rows = await tx
      .select({ batchStatus: inboundMessages.batchStatus, source: inboundMessages.source })
      .from(inboundMessages)
      .where(eq(inboundMessages.id, inboundId));
    return rows[0];
  }

  async listPendingInbound(
    tx: Transaction,
    conversationId: string,
  ): Promise<ReadonlyArray<PendingInbound>> {
    const rows = await tx
      .select({ id: inboundMessages.id, source: inboundMessages.source })
      .from(inboundMessages)
      .where(
        and(
          eq(inboundMessages.conversationId, conversationId),
          eq(inboundMessages.batchStatus, "pending"),
        ),
      )
      .orderBy(asc(inboundMessages.id));
    return rows.map((row) => ({ id: row.id, source: chatSource(row.id, row.source) }));
  }

  async hasWaitingInbound(tx: Transaction, conversationId: string): Promise<boolean> {
    const rows = await tx
      .select({ id: inboundMessages.id })
      .from(inboundMessages)
      .where(
        and(
          eq(inboundMessages.conversationId, conversationId),
          inArray(inboundMessages.batchStatus, ["pending", "claimed"]),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  async listNewestWaitingInbound(
    tx: Transaction,
    bounds: { after: Date; before: Date },
  ): Promise<ReadonlyArray<{ conversationId: string; inboundMessageId: string }>> {
    const { after, before } = bounds;
    // Newest by `created_at`, the bounds' clock: an id is allocated at insert
    // and `created_at` at the transaction's start, so the two can disagree.
    // `after` bounds the newest row alone, so an older row in the window never
    // stands in for a newer one out of it.
    const newest = tx
      .selectDistinctOn([inboundMessages.conversationId], {
        conversationId: inboundMessages.conversationId,
        inboundMessageId: inboundMessages.id,
        createdAt: inboundMessages.createdAt,
      })
      .from(inboundMessages)
      .where(
        and(
          inArray(inboundMessages.batchStatus, ["pending", "claimed"]),
          lt(inboundMessages.createdAt, before),
        ),
      )
      .orderBy(
        inboundMessages.conversationId,
        desc(inboundMessages.createdAt),
        desc(inboundMessages.id),
      )
      .as("newest_waiting");
    return tx
      .select({ conversationId: newest.conversationId, inboundMessageId: newest.inboundMessageId })
      .from(newest)
      .where(gt(newest.createdAt, after))
      .orderBy(asc(newest.inboundMessageId));
  }

  async listInboundRows(
    tx: Transaction,
    ids: ReadonlyArray<string>,
  ): Promise<ReadonlyArray<TurnInboundRow>> {
    if (ids.length === 0) return [];
    const rows = await tx
      .select({
        id: inboundMessages.id,
        content: inboundMessages.content,
        source: inboundMessages.source,
      })
      .from(inboundMessages)
      .where(inArray(inboundMessages.id, [...ids]))
      .orderBy(asc(inboundMessages.id));
    return rows.map((row) => ({ ...row, source: chatSource(row.id, row.source) }));
  }

  async admitTurn(tx: Transaction, locked: LockedConversation, turn: NewTurn): Promise<Turn> {
    const inboundIds = R.sortBy(R.unique(turn.inboundIds), R.identity());
    const row = single(
      await tx
        .insert(turns)
        .values({
          executionKey: turn.executionKey,
          conversationId: locked.conversationId,
          status: "open",
          batchSource: turn.batchSource,
          inboundIds,
          deferredIds: R.unique(turn.deferredIds),
          settlementWake: "none",
          probedCooldownEpoch: turn.probedCooldownEpoch,
          pauses: 0,
        })
        .returning(),
    );
    const claimed = await tx
      .update(inboundMessages)
      .set({ batchStatus: "claimed", turnId: row.id })
      .where(
        and(
          inArray(inboundMessages.id, inboundIds),
          eq(inboundMessages.conversationId, locked.conversationId),
          eq(inboundMessages.source, turn.batchSource),
          eq(inboundMessages.batchStatus, "pending"),
        ),
      )
      .returning({ id: inboundMessages.id });
    assertRowCount(claimed.length, inboundIds.length, `admit turn ${row.id}`);
    return rowToTurn(row);
  }

  async insertOrRecoverPipelineTurn(
    tx: Transaction,
    locked: LockedConversation,
    turn: NewPipelineTurn,
  ): Promise<{ turn: Turn; inserted: boolean }> {
    const { inserted, ...row } = single(
      await tx
        .insert(turns)
        .values({
          executionKey: turn.executionKey,
          conversationId: locked.conversationId,
          status: "open",
          batchSource: "pipeline",
          inboundIds: [turn.promptInboundId],
          deferredIds: [],
          settlementWake: "none",
          probedCooldownEpoch: null,
          pauses: 0,
        })
        .onConflictDoUpdate({
          target: turns.executionKey,
          set: { executionKey: turn.executionKey },
        })
        .returning({ ...getTableColumns(turns), inserted: sql<boolean>`(xmax = 0)` }),
    );
    return { turn: rowToTurn(row), inserted };
  }

  async deferToTurn(
    tx: Transaction,
    locked: LockedConversation,
    turnId: string,
    ids: ReadonlyArray<string>,
  ): Promise<TurnStateTransition> {
    const found = await this.#lockedTurn(tx, locked, turnId);
    if (found === undefined) return { kind: "not_found" };
    if (!isHeld(found.status)) return { kind: "stale", turn: found };
    const rows = await tx
      .update(turns)
      .set({ deferredIds: R.unique([...found.deferredIds, ...ids]) })
      .where(and(eq(turns.id, turnId), inArray(turns.status, [...HELD])))
      .returning();
    return this.#outcome(tx, turnId, rows);
  }

  async pauseTurn(
    tx: Transaction,
    locked: LockedConversation,
    turnId: string,
    pause: TurnPause,
  ): Promise<PauseTurnTransition> {
    const found = await this.#lockedTurn(tx, locked, turnId);
    if (found === undefined) return { kind: "not_found" };
    // A turn already paused at the generation is this pause, applied before.
    const replayed = match(found)
      .returnType<PauseTurnTransition | null>()
      .with({ status: "paused", pauses: pause.generation }, (turn) => ({ kind: "paused", turn }))
      .otherwise(() => null);
    if (replayed !== null) return replayed;
    const [row] = await tx
      .update(turns)
      .set({ status: "paused", pauseReason: pause.reason, pauses: pause.generation })
      .where(
        and(eq(turns.id, turnId), eq(turns.status, "open"), eq(turns.pauses, pause.generation - 1)),
      )
      .returning();
    return row === undefined
      ? { kind: "stale", turn: found }
      : { kind: "paused", turn: rowToTurn(row) };
  }

  async resumeTurn(
    tx: Transaction,
    locked: LockedConversation,
    turnId: string,
    generation: number,
  ): Promise<ResumeTurnTransition> {
    const found = await this.#lockedTurn(tx, locked, turnId);
    if (found === undefined) return { kind: "not_found" };
    // A turn already open at the generation is this resume, applied before; a
    // request, which routing writes behind the same conversation write, keeps
    // the turn paused for the stop.
    const decided = match(found)
      .returnType<ResumeTurnTransition | null>()
      .with({ status: "open", pauses: generation }, (turn) => ({ kind: "resumed", turn }))
      .with({ status: "paused", pauses: generation, interruptWakeId: P.string }, (turn) => ({
        kind: "interrupt_requested",
        turn,
      }))
      .otherwise(() => null);
    if (decided !== null) return decided;
    const [row] = await tx
      .update(turns)
      .set({ status: "open", pauseReason: null, resumedAt: sql`now()` })
      .where(
        and(
          eq(turns.id, turnId),
          eq(turns.status, "paused"),
          eq(turns.pauses, generation),
          isNull(turns.interruptWakeId),
        ),
      )
      .returning();
    return row === undefined
      ? { kind: "stale", turn: found }
      : { kind: "resumed", turn: rowToTurn(row) };
  }

  async requestInterrupt(
    tx: Transaction,
    locked: LockedConversation,
    turnId: string,
    wakeEventId: string,
  ): Promise<TurnStateTransition> {
    const found = await this.#lockedTurn(tx, locked, turnId);
    if (found === undefined) return { kind: "not_found" };
    const rows = await tx
      .update(turns)
      .set({ interruptWakeId: wakeEventId })
      .where(
        and(
          eq(turns.id, turnId),
          inArray(turns.status, [...HELD]),
          eq(turns.batchSource, "user"),
          isNull(turns.interruptWakeId),
        ),
      )
      .returning();
    return this.#outcome(tx, turnId, rows);
  }

  async setTurnUserMessage(
    tx: Transaction,
    turnId: string,
    generation: number,
    userMessageId: string,
  ): Promise<TurnStateTransition> {
    const rows = await tx
      .update(turns)
      .set({ userMessageId })
      .where(
        and(
          eq(turns.id, turnId),
          eq(turns.status, "open"),
          eq(turns.pauses, generation),
          isNull(turns.userMessageId),
        ),
      )
      .returning();
    return this.#outcome(tx, turnId, rows);
  }

  async completeTurn(
    tx: Transaction,
    locked: LockedConversation,
    turnId: string,
    replyMessageId: string,
  ): Promise<TurnStateTransition> {
    const found = await this.#lockedTurn(tx, locked, turnId);
    if (found === undefined) return { kind: "not_found" };
    if (found.status !== "open") return { kind: "stale", turn: found };
    const rows = await tx
      .update(turns)
      .set({
        status: "completed",
        replyMessageId,
        settlementWake: found.deferredIds.length > 0 ? "owed" : "none",
      })
      .where(and(eq(turns.id, turnId), eq(turns.status, "open")))
      .returning();
    const outcome = await this.#outcome(tx, turnId, rows);
    if (outcome.kind !== "transitioned") return outcome;
    await match(found.batchSource)
      .with("user", "scheduled", () => this.#answerRows(tx, found, "complete"))
      // Its own row is a stage prompt, `exempt` whatever the turn does.
      .with("pipeline", async () => undefined)
      .exhaustive();
    return outcome;
  }

  async interruptTurn(
    tx: Transaction,
    locked: LockedConversation,
    turnId: string,
    replyMessageId: string,
  ): Promise<TurnStateTransition> {
    const found = await this.#lockedTurn(tx, locked, turnId);
    if (found === undefined) return { kind: "not_found" };
    if (!isHeld(found.status)) return { kind: "stale", turn: found };
    const rows = await tx
      .update(turns)
      .set({
        status: "interrupted",
        replyMessageId,
        pauseReason: null,
        settlementWake: found.deferredIds.length > 0 ? "owed" : "none",
      })
      .where(
        and(
          eq(turns.id, turnId),
          inArray(turns.status, [...HELD]),
          isNotNull(turns.interruptWakeId),
          isNotNull(turns.userMessageId),
        ),
      )
      .returning();
    const outcome = await this.#outcome(tx, turnId, rows);
    if (outcome.kind !== "transitioned") return outcome;
    await this.#answerRows(tx, found, "interrupt");
    return outcome;
  }

  /** The turn's own rows that are left, `claimed` → `answered`. */
  async #answerRows(tx: Transaction, turn: Turn, by: "complete" | "interrupt"): Promise<void> {
    const left = await this.#countRows(tx, turn.inboundIds);
    const answered = await tx
      .update(inboundMessages)
      .set({ batchStatus: "answered" })
      .where(
        and(
          inArray(inboundMessages.id, [...turn.inboundIds]),
          eq(inboundMessages.turnId, turn.id),
          eq(inboundMessages.batchStatus, "claimed"),
        ),
      )
      .returning({ id: inboundMessages.id });
    assertRowCount(answered.length, left, `${by} turn ${turn.id}`);
  }

  async releaseTurn(
    tx: Transaction,
    locked: LockedConversation,
    turnId: string,
  ): Promise<TurnStateTransition> {
    const found = await this.#lockedTurn(tx, locked, turnId);
    if (found === undefined) return { kind: "not_found" };
    return this.#failHeld(
      tx,
      found,
      "released",
      and(isNotNull(turns.interruptWakeId), isNull(turns.userMessageId)),
    );
  }

  async failTurn(
    tx: Transaction,
    locked: LockedConversation,
    executionKey: string,
    failureKind: TurnFailureKind,
  ): Promise<TurnStateTransition> {
    const found = await this.findTurnByExecutionKey(tx, executionKey);
    if (found === undefined) return { kind: "not_found" };
    assertLockedConversation(locked, found);
    return this.#failHeld(tx, found, failureKind, undefined);
  }

  /**
   * Fail on a held turn, `WHERE id AND status IN ('open', 'paused')` and
   * `guard` when given: a chat turn's rows back to `pending`.
   */
  async #failHeld(
    tx: Transaction,
    found: Turn,
    failureKind: TurnFailureKind,
    guard: SQL | undefined,
  ): Promise<TurnStateTransition> {
    if (!isHeld(found.status)) return { kind: "stale", turn: found };
    // The rows deferred to the turn owe their wake whatever the kind, and an
    // abandoned or released turn's own rows owe it too
    // (chk_turns_settlement_wake). The conversation write keeps Defer from
    // changing `deferred_ids` meanwhile.
    const ownRowsOwe = match(failureKind)
      .returnType<boolean>()
      .with("abandoned", "released", () => true)
      .with(
        "internal",
        "rows_deleted",
        "bad_request",
        "auth",
        "billing",
        "provider_unavailable",
        "timed_out",
        "cancelled",
        "terminated",
        "operator",
        () => false,
      )
      .exhaustive();
    const rows = await tx
      .update(turns)
      .set({
        status: "failed",
        failureKind,
        pauseReason: null,
        settlementWake: found.deferredIds.length > 0 || ownRowsOwe ? "owed" : "none",
      })
      .where(and(eq(turns.id, found.id), inArray(turns.status, [...HELD]), guard))
      .returning();
    const row = rows[0];
    if (row === undefined) return this.#outcome(tx, found.id, rows);
    await match(row.batchSource)
      .with("user", "scheduled", () => this.#releaseRows(tx, found))
      // Its own row is a stage prompt, `exempt` whatever the turn does.
      .with("pipeline", async () => undefined)
      .exhaustive();
    return { kind: "transitioned", turn: rowToTurn(row) };
  }

  /** The turn's own rows that are left, `claimed` → `pending`. */
  async #releaseRows(tx: Transaction, turn: Turn): Promise<void> {
    const left = await this.#countRows(tx, turn.inboundIds);
    const released = await tx
      .update(inboundMessages)
      .set({ batchStatus: "pending", turnId: null })
      .where(
        and(
          inArray(inboundMessages.id, [...turn.inboundIds]),
          eq(inboundMessages.turnId, turn.id),
          eq(inboundMessages.batchStatus, "claimed"),
        ),
      )
      .returning({ id: inboundMessages.id });
    assertRowCount(released.length, left, `fail turn ${turn.id}`);
  }

  async consumeSettlementWake(
    tx: Transaction,
    locked: LockedConversation,
    turnId: string,
  ): Promise<TurnStateTransition> {
    const found = await this.#lockedTurn(tx, locked, turnId);
    if (found === undefined) return { kind: "not_found" };
    const rows = await tx
      .update(turns)
      .set({ settlementWake: "consumed" })
      .where(and(eq(turns.id, turnId), inArray(turns.settlementWake, ["owed", "redriven"])))
      .returning();
    return this.#outcome(tx, turnId, rows);
  }

  async clearCooldownEpoch(
    tx: Transaction,
    locked: LockedConversation,
    epoch: string,
  ): Promise<boolean> {
    const rows = await tx
      .update(conversations)
      .set({ cooldownState: null })
      .where(
        and(
          eq(conversations.id, locked.conversationId),
          // Drizzle has no operator for a JSON field; the epoch binds as a string.
          eq(sql<string>`${conversations.cooldownState}->>'lastErroredAt'`, epoch),
        ),
      )
      .returning({ id: conversations.id });
    return rows.length > 0;
  }

  /** How many of these inbound rows exist. */
  async #countRows(tx: Transaction, ids: ReadonlyArray<string>): Promise<number> {
    if (ids.length === 0) return 0;
    const rows = await tx
      .select({ id: inboundMessages.id })
      .from(inboundMessages)
      .where(inArray(inboundMessages.id, [...ids]));
    return rows.length;
  }

  /** The turn, which must be the locked conversation's. */
  async #lockedTurn(
    tx: Transaction,
    locked: LockedConversation,
    turnId: string,
  ): Promise<Turn | undefined> {
    const found = await this.getTurn(tx, turnId);
    if (found !== undefined) assertLockedConversation(locked, found);
    return found;
  }

  /** A guarded write's outcome: the written row, or the row as it stands. */
  async #outcome(
    tx: Transaction,
    turnId: string,
    written: ReadonlyArray<TurnRow>,
  ): Promise<TurnStateTransition> {
    const row = written[0];
    if (row !== undefined) return { kind: "transitioned", turn: rowToTurn(row) };
    const found = await this.getTurn(tx, turnId);
    return found === undefined ? { kind: "not_found" } : { kind: "stale", turn: found };
  }
}
