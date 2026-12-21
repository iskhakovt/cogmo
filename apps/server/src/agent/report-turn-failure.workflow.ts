/**
 * `report-turn-failure`'s run (design/turn-workflow.md → The lane report):
 * one per report of a `handle-message` job that failed outside its exit, or
 * was cancelled. The Fail its reason maps to, then the failure notice when
 * `reportOwesNotice` gives Fail's verdict one, then for `armed` the
 * `conversation/cooldown/entered` emit. A cancelled job's notice is its cancel
 * exit's; a `no_turn` notice names no turn, the rows staying `pending` for the
 * next arrival. `superseded` is a late attempt of a write a later report's
 * Fail replaced: if this write's first commit lost its result and the later
 * write committed before the retry, the turn this write failed is never
 * notified, a residual. Out of attempts, the notice and the telemetry are
 * logged and dropped.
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
import { reportFailKind, reportOwesNotice } from "./handle-message/turn-report-kind.js";

const { reportTurnFailure } = proxyActivities<TurnReportActivities>(REPORT_TURN_FAILURE_OPTIONS);

const { notifyTurnFailure } = proxyActivities<TurnActivities>(
  TURN_ACTIVITY_OPTIONS.notifyTurnFailure,
);

const { emit: emitTelemetry } = proxyActivities<FlowActivities>(TELEMETRY_EMIT_OPTIONS);

/** Fail's `entered` telemetry, for an arming Fail. */
type Entered = FlowEventOf<"conversation/cooldown/entered">;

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
  const [turnId, entered] = match(verdict)
    .returnType<[string | null, Entered | null]>()
    .with({ kind: "armed" }, (armed) => [
      armed.turnId,
      {
        name: "conversation/cooldown/entered",
        id: cooldownEnteredEventId(turnReportWriteKey(jobId)),
        data: {
          conversationId,
          runId: jobId,
          lastErroredAt: armed.lastErroredAt,
          cooldownSeconds: armed.cooldownSeconds,
          consecutiveFailures: armed.consecutiveFailures,
          causeClass: armed.causeClass,
        },
      },
    ])
    .with({ kind: "failed" }, { kind: "settled" }, (written) => [written.turnId, null])
    .with({ kind: "no_turn" }, { kind: "superseded" }, () => [null, null])
    .exhaustive();
  if (reportOwesNotice(verdict.kind, reason, reportFailKind(reason, failureType))) {
    await bestEffort("notifyTurnFailure", { ...ids, turnId }, () =>
      notifyTurnFailure({ conversationId, turnId }),
    );
  }
  if (entered !== null) {
    await bestEffort("emit", { ...ids, turnId }, () => emitTelemetry([entered]));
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
