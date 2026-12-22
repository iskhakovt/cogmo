/**
 * One chat turn on Temporal (design/turn-workflow.md → The workflow), the
 * `handle-message` function's job on the conversation's turn lane: admit the
 * wake's rows, then run the turn's body (`handle-message/turn-body.ts`) with
 * the chat turn's preparation, ending and exit. Every activity rebuilds what
 * it needs from rows, so history holds ids, kinds, counts and positions only.
 *
 * After a reply it announces it; after Fail it sends the failure notice per
 * the kind table. Both are best-effort.
 */

import { CancellationScope, continueAsNew, log, proxyActivities } from "@temporalio/workflow";
import { match } from "ts-pattern";
import type { ActivityOutcome } from "../temporal/activity.js";
import type { FlowEventOf } from "../temporal/flow/types.js";
import { TURN_ACTIVITY_OPTIONS } from "./handle-message/activity-options.js";
import type {
  TurnActivities,
  TurnFailKind,
  TurnWakeOrigin,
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
import { exitOwesNotice } from "./handle-message/turn-report-kind.js";

const { admitTurn } = proxyActivities<TurnActivities>(TURN_ACTIVITY_OPTIONS.admitTurn);
const { notifyInCooldown } = proxyActivities<TurnActivities>(
  TURN_ACTIVITY_OPTIONS.notifyInCooldown,
);
const { notifyTurnFailure } = proxyActivities<TurnActivities>(
  TURN_ACTIVITY_OPTIONS.notifyTurnFailure,
);
const { prepareTurn } = proxyActivities<TurnActivities>(TURN_ACTIVITY_OPTIONS.prepareTurn);
const { announceReply } = proxyActivities<TurnActivities>(TURN_ACTIVITY_OPTIONS.announceReply);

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
      afterReply: announce,
      afterFail: notify,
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

/** Announce the reply: out of attempts it is logged, and the reply stands. */
async function announce(
  run: TurnRun,
  reply: { turnId: string; persisted: PersistedTurn },
): Promise<void> {
  const { conversationId } = run;
  const { turnId, persisted } = reply;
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
}

/** The failure notice `exitOwesNotice` gives Fail's verdict. */
async function notify(
  run: TurnRun,
  exit: { kind: TurnFailKind; written: ExitWritten },
): Promise<void> {
  const { conversationId } = run;
  const { kind, written } = exit;
  if (written.kind === "conversation_not_found") return;
  // The notice names the admitted turn, else the turn Fail found by the key.
  const turnId = match(written)
    .returnType<string | null>()
    .with({ kind: "armed" }, { kind: "failed" }, (failed) => run.turnId ?? failed.turnId)
    .with({ kind: "no_turn" }, { kind: "superseded" }, () => run.turnId)
    .with({ kind: "settled" }, (settled) => settled.turnId)
    .exhaustive();
  if (exitOwesNotice(written.kind, kind)) {
    await bestEffort(run, "notifyTurnFailure", () => notifyTurnFailure({ conversationId, turnId }));
  }
}
