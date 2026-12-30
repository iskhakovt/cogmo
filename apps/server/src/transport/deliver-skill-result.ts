/**
 * Send a scheduled run's result to its user (design/skills-runs.md → Scheduled
 * results). The message's row is committed as `sending` before the send, and
 * only the attempt that inserted it sends, so a run has one send at most.
 */

import { match } from "ts-pattern";
import {
  type DestinationDeps,
  holdDestination,
  landingConversation,
  readDestination,
} from "../agent/scheduling/destination.js";
import type { Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import type { LoadedRunResult } from "../skills/invoke/load-run-result.js";
import type { SkillRunner } from "../skills/runner.js";
import { skillResultMessage } from "../skills/skill-result-message.js";
import type {
  SkillRunMessageOutcome,
  SkillRunMessageReason,
  SkillRunMessageRow,
  SkillRunMessageStatus,
  SkillRunMessageStore,
} from "../skills/store/run-messages.js";
import type { ChannelActions } from "./channel-actions.js";
import { performOnSessions, type SessionAction } from "./perform-on-sessions.js";
import type { TransportStore } from "./store/index.js";
import type { ChannelAction } from "./types.js";

type PostSkillResult = Extract<ChannelAction, { kind: "post_skill_result" }>;

export interface DeliverSkillResultDeps extends DestinationDeps {
  runInTx: Transactor;
  runMessages: SkillRunMessageStore;
  transportStore: DestinationDeps["transportStore"] &
    Pick<TransportStore, "getActiveSessionsForConversation">;
  skillRunner: Pick<SkillRunner, "loadRunResult">;
  channelActions: ChannelActions;
  /** Wall clock, sampled after the destination's reads. */
  clock: () => Date;
}

/** How a run's message stands: ids and enums alone, for the workflow's history. */
export interface SkillResultVerdict {
  status: SkillRunMessageStatus;
  reason: SkillRunMessageReason | null;
}

/** What this attempt placed, or how the message already stood. */
type Placed =
  | { kind: "placed"; row: SkillRunMessageRow; conversationId: string; historyOnly: boolean }
  | { kind: "skipped"; row: SkillRunMessageRow }
  | { kind: "found"; row: SkillRunMessageRow };

export async function deliverSkillResult(
  deps: DeliverSkillResultDeps,
  { runId }: { runId: string },
): Promise<SkillResultVerdict> {
  const existing = await deps.runInTx((tx) => deps.runMessages.findByRun(tx, runId));
  if (existing !== undefined) return settleFound(deps, existing);

  const result = await deps.skillRunner.loadRunResult(runId);
  return match(await place(deps, runId, result))
    .with({ kind: "found" }, ({ row }) => settleFound(deps, row))
    .with({ kind: "skipped" }, ({ row }) => {
      logger.warn({ runId, reason: row.reason }, "a scheduled skill's result was not sent");
      return verdictOf(row);
    })
    .with({ kind: "placed" }, async ({ row, conversationId, historyOnly }) => {
      const posts = await performOnSessions(deps, {
        conversationId,
        actionFor: (platformAddress): PostSkillResult => ({
          kind: "post_skill_result",
          platformAddress,
          messageId: row.id,
          conversationId,
          text: skillResultMessage(result),
        }),
        ids: { runId },
      });
      return settle(deps, runId, outcomeOf(posts, historyOnly));
    })
    .exhaustive();
}

/**
 * Record how a delivery that will not be tried again ended: a message never
 * placed as `not_placed`, one whose send was under way as `outcome_lost`.
 */
export async function settleSkillResult(
  deps: Pick<DeliverSkillResultDeps, "runInTx" | "runMessages">,
  { runId }: { runId: string },
): Promise<SkillResultVerdict> {
  const row = await deps.runInTx(
    async (tx) =>
      (await deps.runMessages.findByRun(tx, runId)) ??
      (await deps.runMessages.insert(tx, runId, { status: "skipped", reason: "not_placed" })),
  );
  if (row.reason === "not_placed") {
    logger.error({ runId }, "a scheduled skill's result could not be delivered");
  }
  return settleFound(deps, row);
}

/** Insert the run's message into the conversation the user is in, or say why there is none. */
async function place(
  deps: DeliverSkillResultDeps,
  runId: string,
  result: LoadedRunResult,
): Promise<Placed> {
  let placed: Placed | "tab_closed";
  do {
    placed = await deps.runInTx(async (tx): Promise<Placed | "tab_closed"> => {
      // Again, in the snapshot the insert is made in: a message committed since raises `40001`.
      const existing = await deps.runMessages.findByRun(tx, runId);
      if (existing !== undefined) return { kind: "found", row: existing };
      const destination = (await readDestination(tx, deps, result))(deps.clock());
      return match(destination)
        .with({ kind: "none" }, async (): Promise<Placed> => {
          const row = await deps.runMessages.insert(tx, runId, {
            status: "skipped",
            reason: "no_reachable_channel",
          });
          return { kind: "skipped", row };
        })
        .with({ kind: "reuse" }, { kind: "rotate" }, async (landing) => {
          if ((await holdDestination(tx, deps, result, landing)) === "tab_closed") {
            return "tab_closed" as const;
          }
          const conversationId = await landingConversation(tx, deps, result, landing);
          const row = await deps.runMessages.insert(tx, runId, {
            status: "sending",
            conversationId,
            text: result.text,
          });
          const historyOnly = landing.chats.length === 0;
          return { kind: "placed" as const, row, conversationId, historyOnly };
        })
        .exhaustive();
    });
  } while (placed === "tab_closed");
  return placed;
}

/**
 * `sent` once one chat has it. With every Web UI tab closed there may be no
 * session to post to, and the conversation's history is what shows it.
 */
function outcomeOf(
  posts: ReadonlyArray<SessionAction<PostSkillResult>>,
  historyOnly: boolean,
): SkillRunMessageOutcome {
  const performed = posts.flatMap(({ result }) =>
    result.kind === "performed" ? [result.outcome] : [],
  );
  if (historyOnly || performed.includes("posted")) return { status: "sent" };
  return {
    status: "failed",
    reason: performed.length === 0 ? "no_open_chat" : "post_failed",
  };
}

/** A message an earlier attempt left: one still `sending` lost its outcome, and is not sent again. */
async function settleFound(
  deps: Pick<DeliverSkillResultDeps, "runInTx" | "runMessages">,
  row: SkillRunMessageRow,
): Promise<SkillResultVerdict> {
  if (row.status !== "sending") return verdictOf(row);
  return settle(deps, row.runId, { status: "failed", reason: "outcome_lost" });
}

async function settle(
  deps: Pick<DeliverSkillResultDeps, "runInTx" | "runMessages">,
  runId: string,
  outcome: SkillRunMessageOutcome,
): Promise<SkillResultVerdict> {
  const row = match(await deps.runInTx((tx) => deps.runMessages.settle(tx, runId, outcome)))
    // `stale` is an outcome another attempt recorded first, which stands.
    .with({ kind: "transitioned" }, { kind: "stale" }, (settled) => settled.row)
    .with({ kind: "not_found" }, () => {
      throw new Error(`skill run ${runId}: its message is gone`);
    })
    .exhaustive();
  if (row.status === "failed") {
    logger.warn({ runId, reason: row.reason }, "a scheduled skill's result may not have arrived");
  }
  return verdictOf(row);
}

function verdictOf({ status, reason }: SkillRunMessageRow): SkillResultVerdict {
  return { status, reason };
}
