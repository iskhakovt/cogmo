/**
 * `report-turn-failure`'s run (design/turn-workflow.md → The lane report):
 * one per report of a `handle-message` job that failed outside its exit. The
 * Fail its reason maps to, then what Fail's verdict owes: `armed` emits
 * `conversation/cooldown/entered` and sends the failure notice for Fail's
 * turn; `failed` sends the notice when its kind owes one; `no_turn` sends it
 * for no turn, the rows staying `pending` for the next arrival; `settled`
 * and `superseded` owe nothing. `superseded` is a late attempt of a write a
 * later report's Fail replaced: if this write's first commit lost its result
 * and the later write committed before the retry, the turn this write failed
 * is never notified, a residual. Out of attempts, the notice is logged and
 * dropped, as a courtesy.
 */

import { isCancellation, log, proxyActivities } from "@temporalio/workflow";
import { match } from "ts-pattern";
import type { FlowActivities } from "../temporal/flow/activities.js";
import type { FlowEventOf } from "../temporal/flow/types.js";
import { cooldownEnteredEventId } from "./cooldown.js";
import {
  REPORT_TURN_FAILURE_OPTIONS,
  TURN_ACTIVITY_OPTIONS,
} from "./handle-message/activity-options.js";
import {
  type ConversationNotFound,
  type FailTurnVerdict,
  type TurnActivities,
  type TurnReportActivities,
  turnReportWriteKey,
} from "./handle-message/turn-activities.js";
import { owesFailureNotice, reportFailKind } from "./handle-message/turn-report-kind.js";

const { reportTurnFailure } = proxyActivities<TurnReportActivities>(REPORT_TURN_FAILURE_OPTIONS);

const { notifyTurnFailure } = proxyActivities<TurnActivities>(
  TURN_ACTIVITY_OPTIONS.notifyTurnFailure,
);

const { emit } = proxyActivities<FlowActivities>({
  startToCloseTimeout: "30s",
  retry: { initialInterval: "1s", maximumInterval: "30s", maximumAttempts: Infinity },
});

/** Fail's verdict; `conversation_not_found`; or `not_a_turn` for a report whose job no `turn/wake` started. */
type ReportTurnFailureResult = FailTurnVerdict | ConversationNotFound | { kind: "not_a_turn" };

export async function reportTurnFailureWorkflow(
  event: FlowEventOf<"flow/function.failed">,
): Promise<ReportTurnFailureResult> {
  const { functionId, jobId, reason, failure } = event.data;
  // `where` admits only `handle-message`'s reports, whose trigger is `turn/wake`.
  const conversationId = match(event.data.event)
    .with({ name: "turn/wake" }, ({ data }) => data.conversationId)
    .otherwise(() => null);
  if (conversationId === null) {
    log.error("turn report: the job's event is not a turn wake", { functionId, jobId });
    return { kind: "not_a_turn" };
  }
  const failureType = failure?.type ?? null;
  const reported = await reportTurnFailure({ conversationId, jobId, reason, failureType });
  if (!reported.ok) return reported.error;
  const verdict = reported.value;
  const notify = (turnId: string | null) => notice(conversationId, jobId, turnId);
  await match(verdict)
    .with({ kind: "armed" }, async (armed) => {
      const { turnId, lastErroredAt, cooldownSeconds, consecutiveFailures, causeClass } = armed;
      await emit([
        {
          name: "conversation/cooldown/entered",
          id: cooldownEnteredEventId(turnReportWriteKey(jobId)),
          data: {
            conversationId,
            runId: jobId,
            lastErroredAt,
            cooldownSeconds,
            consecutiveFailures,
            causeClass,
          },
        },
      ]);
      await notify(turnId);
    })
    .with({ kind: "failed" }, async ({ turnId }) => {
      if (owesFailureNotice(reportFailKind(reason, failureType))) await notify(turnId);
    })
    .with({ kind: "no_turn" }, () => notify(null))
    .with({ kind: "settled" }, { kind: "superseded" }, async () => {})
    .exhaustive();
  return verdict;
}

/** The failure notice, best-effort: out of attempts it is logged by ids and dropped. */
async function notice(conversationId: string, jobId: string, turnId: string | null): Promise<void> {
  try {
    await notifyTurnFailure({ conversationId, turnId });
  } catch (error) {
    if (isCancellation(error)) throw error;
    log.error("turn report: failure notice unsent", { conversationId, jobId, turnId });
  }
}
