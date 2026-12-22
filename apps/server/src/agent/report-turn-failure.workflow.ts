/**
 * `report-turn-failure`'s run (design/turn-workflow.md → The lane report):
 * one per report of a `handle-message` job that failed outside its exit, or
 * was cancelled. The Fail its reason maps to, then the failure notice when
 * `reportOwesNotice` gives Fail's verdict one. A cancelled job's notice is its
 * cancel exit's; a `no_turn` notice names no turn, the rows staying `pending`
 * for the next arrival. `superseded` is a late attempt of a write a later report's
 * Fail replaced: if this write's first commit lost its result and the later
 * write committed before the retry, the turn this write failed is never
 * notified, a residual. Out of attempts, the notice is logged and dropped.
 */

import { log, proxyActivities } from "@temporalio/workflow";
import { match, P } from "ts-pattern";
import { rethrowUnlessActivityFailure } from "../temporal/activity-failure.js";
import type { FlowEventOf } from "../temporal/flow/types.js";
import {
  REPORT_TURN_FAILURE_OPTIONS,
  TURN_ACTIVITY_OPTIONS,
} from "./handle-message/activity-options.js";
import type {
  ConversationNotFound,
  FailTurnVerdict,
  TurnActivities,
  TurnReportActivities,
} from "./handle-message/turn-activities.js";
import { reportFailKind, reportOwesNotice } from "./handle-message/turn-report-kind.js";

const { reportTurnFailure } = proxyActivities<TurnReportActivities>(REPORT_TURN_FAILURE_OPTIONS);

const { notifyTurnFailure } = proxyActivities<TurnActivities>(
  TURN_ACTIVITY_OPTIONS.notifyTurnFailure,
);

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
  const turnId = match(verdict)
    .returnType<string | null>()
    .with({ kind: "armed" }, { kind: "failed" }, { kind: "settled" }, (written) => written.turnId)
    .with({ kind: "no_turn" }, { kind: "superseded" }, () => null)
    .exhaustive();
  if (reportOwesNotice(verdict.kind, reason, reportFailKind(reason, failureType))) {
    await bestEffort("notifyTurnFailure", { ...ids, turnId }, () =>
      notifyTurnFailure({ conversationId, turnId }),
    );
  }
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
