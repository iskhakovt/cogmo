/**
 * The lane report of a `handle-message` job that failed outside its exit
 * (design/turn-workflow.md → The lane report): the Fail its reason maps to,
 * on the turn the job's execution key holds, under the report's write key.
 * The workflow that failed before its own Fail, a bug in workflow code, or
 * one terminated or cancelled, reaches here; every Fail is the guarded
 * transition, so this and the reconciler settle a turn once.
 */

import type { Result } from "neverthrow";
import { match } from "ts-pattern";
import { logger } from "../../logger.js";
import { resultActivity } from "../../temporal/activity.js";
import {
  type ConversationNotFound,
  type FailTurnAndArmArgs,
  type FailTurnVerdict,
  type ReportTurnFailureArgs,
  type TurnReportActivities,
  turnReportWriteKey,
} from "./turn-activities.js";
import { reportFailKind } from "./turn-report-kind.js";

export interface ReportTurnFailureDeps {
  /** Fail over a kind: one transaction behind the conversation write. */
  failTurnAndArm(args: FailTurnAndArmArgs): Promise<Result<FailTurnVerdict, ConversationNotFound>>;
}

/**
 * Fail the reported job's turn with the kind its reason maps to
 * (`reportFailKind`), its execution key the job id and its write key
 * `failed:<jobId>`, and log the verdict by ids and kinds. The workflow emits
 * and notifies on the verdict.
 */
export async function reportTurnFailure(
  deps: ReportTurnFailureDeps,
  args: ReportTurnFailureArgs,
): Promise<Result<FailTurnVerdict, ConversationNotFound>> {
  const { conversationId, jobId, reason } = args;
  const kind = reportFailKind(reason, args.failureType);
  const failed = await deps.failTurnAndArm({
    conversationId,
    executionKey: jobId,
    kind,
    writeKey: turnReportWriteKey(jobId),
  });
  const ids = { conversationId, jobId, reason, kind };
  failed.match(
    (verdict) =>
      match(verdict)
        .with({ kind: "armed" }, { kind: "failed" }, ({ kind: verdictKind, turnId }) =>
          logger.warn({ ...ids, turnId, verdict: verdictKind }, "turn report: failed the turn"),
        )
        .with({ kind: "no_turn" }, () =>
          logger.warn({ ...ids, verdict: "no_turn" }, "turn report: no turn holds the job's key"),
        )
        .with({ kind: "settled" }, ({ turnId, status }) =>
          logger.info(
            { ...ids, turnId, status, verdict: "settled" },
            "turn report: the turn had settled; nothing written",
          ),
        )
        .with({ kind: "superseded" }, () =>
          logger.info(
            { ...ids, verdict: "superseded" },
            "turn report: a later write replaced this one; nothing written",
          ),
        )
        .exhaustive(),
    () =>
      logger.warn({ ...ids, verdict: "conversation_not_found" }, "turn report: no conversation"),
  );
  return failed;
}

/**
 * The lane report's activity, its deps bound at boot.
 *
 * @public bound by `boot/agent.ts` (turn step 5, W7b).
 */
export function createTurnReportActivities(deps: ReportTurnFailureDeps): TurnReportActivities {
  return {
    reportTurnFailure: resultActivity(
      (args: ReportTurnFailureArgs) => reportTurnFailure(deps, args),
      {
        conversation_not_found: "outcome",
      },
    ),
  };
}
