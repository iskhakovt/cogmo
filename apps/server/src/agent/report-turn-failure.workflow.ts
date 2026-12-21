/**
 * `report-turn-failure`'s run (design/turn-workflow.md → The lane report):
 * one per report of a `handle-message` job that failed outside its exit, or
 * was cancelled. The Fail its reason maps to, then what Fail's verdict owes:
 * `armed` sends the failure notice for Fail's turn, then emits
 * `conversation/cooldown/entered`; `failed` sends the notice when its kind
 * owes one; `no_turn` sends it for no turn, the rows staying `pending` for
 * the next arrival, unless an operator cancelled or terminated the run;
 * `settled` and `superseded` owe nothing. `superseded` is a late attempt of a
 * write a later report's Fail replaced: if this write's first commit lost its
 * result and the later write committed before the retry, the turn this write
 * failed is never notified, a residual. Out of attempts, the notice and the
 * telemetry are logged and dropped.
 */

import { log, proxyActivities } from "@temporalio/workflow";
import { match, P } from "ts-pattern";
import { rethrowUnlessActivityFailure } from "../temporal/activity-failure.js";
import type { FlowActivities } from "../temporal/flow/activities.js";
import type { FlowEventOf } from "../temporal/flow/types.js";
import { cooldownEnteredEventId } from "./cooldown.js";
import {
  REPORT_TURN_FAILURE_OPTIONS,
  TELEMETRY_EMIT_OPTIONS,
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

const { emit: emitTelemetry } = proxyActivities<FlowActivities>(TELEMETRY_EMIT_OPTIONS);

/** Fail's verdict; `conversation_not_found`; or `not_a_turn` for a report whose job no `turn/wake` started. */
type ReportTurnFailureResult = FailTurnVerdict | ConversationNotFound | { kind: "not_a_turn" };

export async function reportTurnFailureWorkflow(
  event: FlowEventOf<"flow/function.failed">,
): Promise<ReportTurnFailureResult> {
  const { functionId, jobId, reason, failure } = event.data;
  // `where` admits only `handle-message`'s reports, whose trigger is `turn/wake`.
  const conversationId = match(event.data.event)
    .with({ name: "turn/wake" }, ({ data }) => data.conversationId)
    .with({ name: P.not("turn/wake") }, () => null)
    .exhaustive();
  if (conversationId === null) {
    log.error("turn report: the job's event is not a turn wake", { functionId, jobId });
    return { kind: "not_a_turn" };
  }
  const failureType = failure?.type ?? null;
  const reported = await reportTurnFailure({ conversationId, jobId, reason, failureType });
  if (!reported.ok) return reported.error;
  const verdict = reported.value;
  const ids = { conversationId, jobId };
  const notify = (turnId: string | null) =>
    bestEffort("notifyTurnFailure", { ...ids, turnId }, () =>
      notifyTurnFailure({ conversationId, turnId }),
    );
  await match(verdict)
    .with({ kind: "armed" }, async (armed) => {
      const { turnId, lastErroredAt, cooldownSeconds, consecutiveFailures, causeClass } = armed;
      await notify(turnId);
      await bestEffort("emit", { ...ids, turnId }, () =>
        emitTelemetry([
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
        ]),
      );
    })
    .with({ kind: "failed" }, async ({ turnId }) => {
      if (owesFailureNotice(reportFailKind(reason, failureType))) await notify(turnId);
    })
    // A run an operator cancelled or terminated before it opened a turn failed nothing.
    .with({ kind: "no_turn" }, async () => {
      const operator = match(reason)
        .with("cancelled", "terminated", () => true)
        .with("failed", "timed_out", "lane_error", () => false)
        .exhaustive();
      if (!operator) await notify(null);
    })
    .with({ kind: "settled" }, { kind: "superseded" }, async () => {})
    .exhaustive();
  return verdict;
}

/** A best-effort activity: out of attempts it is logged by ids and dropped. */
async function bestEffort(
  what: string,
  ids: { conversationId: string; jobId: string; turnId: string | null },
  call: () => Promise<unknown>,
): Promise<void> {
  try {
    await call();
  } catch (error) {
    rethrowUnlessActivityFailure(error);
    log.error("turn report: best-effort activity out of attempts", { what, ...ids });
  }
}
