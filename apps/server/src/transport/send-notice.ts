/**
 * The one way a text Cogmo itself puts into a chat is sent
 * (design/transport/notices.md). Its row is committed as `sending` before the
 * send, and only the attempt that inserted it sends, so it is sent once at most.
 */

import { match } from "ts-pattern";
import type {
  AgentStore,
  NoticeIdentity,
  NoticeOutcome,
  NoticeReason,
  NoticeRow,
  NoticeStatus,
  SendingNotice,
  SkippedReason,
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

/** What to record, and how to send it once that is committed; `again` decides in a new transaction. */
export type Placement =
  | { kind: "skip"; reason: SkippedReason }
  | { kind: "send"; notice: SendingNotice; send: (row: NoticeRow) => Promise<NoticeOutcome> }
  | { kind: "again" };

/**
 * Place the notice and send it, or answer how it stands if it was placed
 * before. `place` runs in the transaction that records it, and again on `again`.
 */
export async function sendNotice(
  deps: SendNoticeDeps,
  identity: NoticeIdentity,
  place: (tx: Transaction) => Promise<Placement>,
): Promise<NoticeVerdict> {
  type Placed =
    | { kind: "found" | "skipped"; row: NoticeRow }
    | { kind: "placed"; row: NoticeRow; send: () => Promise<NoticeOutcome> }
    | { kind: "again" };
  const placed = await deps.runInTx(async (tx): Promise<Placed> => {
    // In the snapshot the insert is made in: a notice committed since raises `40001`.
    const existing = await deps.agentStore.findNotice(tx, identity.key);
    if (existing !== undefined) return { kind: "found", row: existing };
    return match(await place(tx))
      .returnType<Promise<Placed> | Placed>()
      .with({ kind: "again" }, (again) => again)
      .with({ kind: "skip" }, async ({ reason }) => ({
        kind: "skipped",
        row: await deps.agentStore.insertNotice(tx, identity, { status: "skipped", reason }),
      }))
      .with({ kind: "send" }, async ({ notice, send }) => {
        const row = await deps.agentStore.insertNotice(tx, identity, notice);
        return { kind: "placed", row, send: () => send(row) };
      })
      .exhaustive();
  });
  return match(placed)
    .returnType<Promise<NoticeVerdict> | NoticeVerdict>()
    .with({ kind: "again" }, () => sendNotice(deps, identity, place))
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
  return sendNotice(deps, identity, async () => ({ kind: "skip", reason: "not_placed" }));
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
  // An outcome another attempt recorded first stands.
  const row = await deps.runInTx((tx) => deps.agentStore.settleNotice(tx, id, outcome));
  if (row.status === "failed") {
    logger.warn({ notice: row.key, reason: row.reason }, "a notice may not have arrived");
  }
  return verdictOf(row);
}

function verdictOf({ status, reason }: NoticeRow): NoticeVerdict {
  return { status, reason };
}
