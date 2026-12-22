/**
 * One chat turn on Temporal (design/turn-workflow.md → The workflow), the
 * `handle-message` function's job on the conversation's turn lane: admit the
 * wake's rows, then run the turn's body (`handle-message/turn-body.ts`) with
 * the chat turn's preparation, ending and exit. Every activity rebuilds what
 * it needs from rows, so history holds ids, kinds, counts and positions only.
 *
 * After a reply it announces it and emits the ending's telemetry; after Fail
 * it sends the failure notice per the kind table and, for an armed cooldown,
 * the `entered` telemetry. All four are best-effort.
 */

import { CancellationScope, continueAsNew, log, proxyActivities } from "@temporalio/workflow";
import { match } from "ts-pattern";
import type { ActivityOutcome } from "../temporal/activity.js";
import type { FlowActivities } from "../temporal/flow/activities.js";
import type { FlowEventOf } from "../temporal/flow/types.js";
import {
  calculateElapsedCooldown,
  cooldownClearedEventId,
  cooldownEnteredEventId,
} from "./cooldown.js";
import {
  TELEMETRY_EMIT_OPTIONS,
  TURN_ACTIVITY_OPTIONS,
} from "./handle-message/activity-options.js";
import {
  conversationDegradedEventId,
  type TurnActivities,
  type TurnFailKind,
  type TurnWakeOrigin,
  turnFailedWriteKey,
} from "./handle-message/turn-activities.js";
import {
  bestEffort,
  type ExitWritten,
  type PersistedTurn,
  runTurnBody,
  TURN_LIMITS,
  type TurnCarry,
  type TurnLimits,
  type TurnOpening,
  type TurnResult,
  type TurnRun,
} from "./handle-message/turn-body.js";
import { degradedEventFields } from "./handle-message/turn-plan.js";
import { exitOwesNotice } from "./handle-message/turn-report-kind.js";
import type { TurnDegradeReasonValue } from "./store/schema.js";

const { admitTurn } = proxyActivities<TurnActivities>(TURN_ACTIVITY_OPTIONS.admitTurn);
const { notifyInCooldown } = proxyActivities<TurnActivities>(
  TURN_ACTIVITY_OPTIONS.notifyInCooldown,
);
const { notifyTurnFailure } = proxyActivities<TurnActivities>(
  TURN_ACTIVITY_OPTIONS.notifyTurnFailure,
);
const { prepareTurn } = proxyActivities<TurnActivities>(TURN_ACTIVITY_OPTIONS.prepareTurn);
const { announceReply } = proxyActivities<TurnActivities>(TURN_ACTIVITY_OPTIONS.announceReply);

const { emit: emitTelemetry } = proxyActivities<FlowActivities>(TELEMETRY_EMIT_OPTIONS);

/** Why admission opened no turn. */
type SkipReason = "none" | "deferred" | "settled" | "cooldown" | "conversation_not_found";

/** How the run ended; `skipped`: admission opened no turn. */
export type TurnWorkflowResult = TurnResult<SkipReason>;

type TurnWake = FlowEventOf<"turn/wake">;

export async function turnWorkflow(
  event: TurnWake,
  carried?: TurnCarry,
): Promise<TurnWorkflowResult> {
  return runTurn(event, carried ?? null, TURN_LIMITS);
}

/**
 * The turn's run, `turnWorkflow`'s body under the given limits; the test
 * bundle's workflows run it with short pauses and a lower history bound.
 */
export async function runTurn(
  event: TurnWake,
  carried: TurnCarry | null,
  limits: TurnLimits,
): Promise<TurnWorkflowResult> {
  return runTurnBody<SkipReason>(
    {
      open: (run) => admit(run, event),
      prepare: async (at) => outcomeValue(await prepareTurn(at)).kind,
      afterReply: (run, reply) => announceAndReport(run, event, reply),
      afterFail: notifyAndReport,
      continueAsNew: (carry) => continueAsNew<typeof turnWorkflow>(event, carry),
    },
    { conversationId: event.data.conversationId, carried, limits },
  );
}

/** A wrapped use case whose error union is empty: its value. */
function outcomeValue<T>(outcome: ActivityOutcome<T, never>): T {
  return outcome.ok ? outcome.value : outcome.error;
}

function wakeOf(data: TurnWake["data"]): TurnWakeOrigin {
  return match(data)
    .returnType<TurnWakeOrigin>()
    .with({ origin: "window" }, ({ triggerInboundId }) => ({ origin: "window", triggerInboundId }))
    .with({ origin: "settlement" }, ({ turnId }) => ({ origin: "settlement", turnId }))
    .with({ origin: "cooldown_lapse" }, () => ({ origin: "cooldown_lapse" }))
    .exhaustive();
}

/** Admission, non-cancellable so a cancel acts on the turn it admitted or none. */
async function admit(run: TurnRun, event: TurnWake): Promise<TurnOpening<SkipReason>> {
  const { conversationId, executionKey } = run;
  const admitted = await CancellationScope.nonCancellable(() =>
    admitTurn({ conversationId, executionKey, wake: wakeOf(event.data) }),
  );
  if (!admitted.ok) {
    log.warn("turn: conversation not found at admission", { conversationId });
    return { kind: "skipped", reason: "conversation_not_found" };
  }
  return match(admitted.value)
    .returnType<Promise<TurnOpening<SkipReason>>>()
    .with({ kind: "none" }, { kind: "deferred" }, { kind: "settled" }, async ({ kind }) => ({
      kind: "skipped",
      reason: kind,
    }))
    .with({ kind: "cooldown" }, async ({ notify, lastErroredAt }) => {
      if (notify) {
        await bestEffort(run, "notifyInCooldown", () =>
          notifyInCooldown({ conversationId, lastErroredAt }),
        );
      }
      return { kind: "skipped", reason: "cooldown" };
    })
    .with({ kind: "admitted" }, async ({ turnId, admittedAt }) => ({
      kind: "opened",
      turnId,
      admittedAt,
    }))
    .exhaustive();
}

/** Announce the reply, then emit the ending's telemetry: out of attempts either is logged, and the reply stands. */
async function announceAndReport(
  run: TurnRun,
  event: TurnWake,
  reply: { turnId: string; persisted: PersistedTurn; degraded: TurnDegradeReasonValue | null },
): Promise<void> {
  const { conversationId } = run;
  const { turnId, persisted, degraded } = reply;
  run.phase = { kind: "finishing", turnId, step: "announce" };
  await bestEffort(run, "announceReply", async () => {
    const announced = await announceReply({
      turnId,
      conversationId,
      replyMessageId: persisted.replyMessageId,
    });
    match(announced)
      .with({ kind: "announced" }, () => undefined)
      .with({ kind: "unannounced" }, () =>
        log.warn("turn: reply unannounced", { conversationId, turnId }),
      )
      .exhaustive();
  });
  const events = endingEvents(run, event, {
    turnId,
    clearedCooldownEpoch: persisted.clearedCooldownEpoch,
    degraded,
  });
  if (events.length > 0) await bestEffort(run, "emit", () => emitTelemetry(events));
}

/** `conversation/cooldown/cleared` when the persist cleared an epoch, `conversation/degraded` for a degraded reply. */
function endingEvents(
  run: TurnRun,
  event: TurnWake,
  ending: {
    turnId: string;
    clearedCooldownEpoch: string | null;
    degraded: TurnDegradeReasonValue | null;
  },
) {
  const { conversationId } = run;
  const { turnId, clearedCooldownEpoch, degraded } = ending;
  return [
    ...(clearedCooldownEpoch === null
      ? []
      : [
          {
            name: "conversation/cooldown/cleared" as const,
            id: cooldownClearedEventId(conversationId, clearedCooldownEpoch),
            data: {
              conversationId,
              clearedBy: "success" as const,
              elapsedCooldownSeconds: calculateElapsedCooldown(clearedCooldownEpoch),
            },
          },
        ]),
    ...(degraded === null
      ? []
      : [
          {
            name: "conversation/degraded" as const,
            id: conversationDegradedEventId(turnId),
            data: {
              conversationId,
              runId: run.executionKey,
              triggerInboundId: event.data.triggerInboundId,
              ...degradedEventFields(degraded),
            },
          },
        ]),
  ];
}

/** Fail's `entered` telemetry, for an arming Fail. */
type Entered = FlowEventOf<"conversation/cooldown/entered">;

/** The failure notice `exitOwesNotice` gives Fail's verdict, then an armed cooldown's telemetry. */
async function notifyAndReport(
  run: TurnRun,
  exit: { kind: TurnFailKind; written: ExitWritten },
): Promise<void> {
  const { conversationId, executionKey } = run;
  const { kind, written } = exit;
  if (written.kind === "conversation_not_found") return;
  // The notice names the admitted turn, else the turn Fail found by the key.
  const [turnId, entered] = match(written)
    .returnType<[string | null, Entered | null]>()
    .with({ kind: "armed" }, (armed) => [
      run.turnId ?? armed.turnId,
      {
        name: "conversation/cooldown/entered",
        id: cooldownEnteredEventId(turnFailedWriteKey(executionKey)),
        data: {
          conversationId,
          runId: executionKey,
          lastErroredAt: armed.lastErroredAt,
          cooldownSeconds: armed.cooldownSeconds,
          consecutiveFailures: armed.consecutiveFailures,
          causeClass: armed.causeClass,
        },
      },
    ])
    .with({ kind: "failed" }, (failed) => [run.turnId ?? failed.turnId, null])
    .with({ kind: "no_turn" }, { kind: "superseded" }, () => [run.turnId, null])
    .with({ kind: "settled" }, (settled) => [settled.turnId, null])
    .exhaustive();
  if (exitOwesNotice(written.kind, kind)) {
    await bestEffort(run, "notifyTurnFailure", () => notifyTurnFailure({ conversationId, turnId }));
  }
  if (entered !== null) await bestEffort(run, "emit", () => emitTelemetry([entered]));
}
