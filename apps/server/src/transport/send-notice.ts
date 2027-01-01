/**
 * The one way a text Cogmo itself puts into a chat is sent
 * (design/transport/notices.md). Its row is committed as `sending` before the
 * send, and only the attempt that inserted it sends, so it is sent once at most.
 */

import { match } from "ts-pattern";
import type {
  AgentStore,
  NewNotice,
  NoticeIdentity,
  NoticeOutcome,
  NoticeReason,
  NoticeRow,
  NoticeStatus,
} from "../agent/store/index.js";
import type { Transaction, Transactor } from "../db/index.js";
import { logger } from "../logger.js";

export interface SendNoticeDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "findNotice" | "insertNotice" | "settleNotice">;
}

/** How a notice stands: enums alone, for a workflow's history. */
export interface NoticeVerdict {
  status: NoticeStatus;
  reason: NoticeReason | null;
}

/** What to record, and how to send it once that is committed. */
export type Placement =
  | { notice: Extract<NewNotice, { status: "skipped" }> }
  | {
      notice: Extract<NewNotice, { status: "sending" }>;
      send: (row: NoticeRow) => Promise<NoticeOutcome>;
    };

/**
 * Place the notice and send it, or answer how it stands if it was placed
 * before. `place` runs in the transaction that records it, and again on `again`.
 */
export async function sendNotice(
  deps: SendNoticeDeps,
  identity: NoticeIdentity,
  place: (tx: Transaction) => Promise<Placement | "again">,
): Promise<NoticeVerdict> {
  type Placed =
    | { kind: "found" | "skipped"; row: NoticeRow }
    | { kind: "placed"; row: NoticeRow; send: () => Promise<NoticeOutcome> };
  let placed: Placed | "again";
  do {
    placed = await deps.runInTx(async (tx): Promise<Placed | "again"> => {
      // In the snapshot the insert is made in: a notice committed since raises `40001`.
      const existing = await deps.agentStore.findNotice(tx, identity.key);
      if (existing !== undefined) return { kind: "found", row: existing };
      const placement = await place(tx);
      if (placement === "again") return placement;
      const row = await deps.agentStore.insertNotice(tx, identity, placement.notice);
      return "send" in placement
        ? { kind: "placed", row, send: () => placement.send(row) }
        : { kind: "skipped", row };
    });
  } while (placed === "again");
  return match(placed)
    .with({ kind: "found" }, ({ row }) => settleFound(deps, row))
    .with({ kind: "skipped" }, ({ row }) => {
      const level = row.reason === "not_placed" ? "error" : "warn";
      logger[level]({ notice: row.key, reason: row.reason }, "a notice was not sent");
      return verdictOf(row);
    })
    .with({ kind: "placed" }, async ({ row, send }) => settle(deps, row, await send()))
    .exhaustive();
}

/** How a notice placed before stands, or undefined where there is none yet. */
export async function findNotice(
  deps: SendNoticeDeps,
  { key }: NoticeIdentity,
): Promise<NoticeVerdict | undefined> {
  const row = await deps.runInTx((tx) => deps.agentStore.findNotice(tx, key));
  return row && settleFound(deps, row);
}

/**
 * Record how a notice that will not be tried again ended: one never placed as
 * `not_placed`, one whose send was under way as `outcome_lost`.
 */
export function giveUpNotice(
  deps: SendNoticeDeps,
  identity: NoticeIdentity,
): Promise<NoticeVerdict> {
  return sendNotice(deps, identity, async () => ({
    notice: { status: "skipped", reason: "not_placed" },
  }));
}

/** A notice another attempt placed: one still `sending` lost its outcome, and is not sent again. */
async function settleFound(deps: SendNoticeDeps, row: NoticeRow): Promise<NoticeVerdict> {
  if (row.status !== "sending") return verdictOf(row);
  return settle(deps, row, { status: "failed", reason: "outcome_lost" });
}

async function settle(
  deps: SendNoticeDeps,
  { id }: NoticeRow,
  outcome: NoticeOutcome,
): Promise<NoticeVerdict> {
  // `stale` is an outcome another attempt recorded first, which stands.
  const { row } = await deps.runInTx((tx) => deps.agentStore.settleNotice(tx, id, outcome));
  if (row.status === "failed") {
    logger.warn({ notice: row.key, reason: row.reason }, "a notice may not have arrived");
  }
  return verdictOf(row);
}

function verdictOf({ status, reason }: NoticeRow): NoticeVerdict {
  return { status, reason };
}
