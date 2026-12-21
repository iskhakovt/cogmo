/**
 * One chat turn on Temporal (design/turn-workflow.md → The workflow), the
 * `handle-message` function's job on the conversation's turn lane: admit the
 * wake's rows, prepare the turn, run its iterations and their tool calls,
 * end on the reply, the degraded reply or the cap, persist and deliver it.
 * Every activity rebuilds what it needs from rows, so history holds ids,
 * kinds, counts and positions only.
 *
 * A failure out of attempts, a terminal provider kind among them, runs the
 * exit (design/turn-workflow.md → Failure exit and cooldown ordering):
 * `finishStream(failed)`, whose own failure is logged; Fail inside
 * `CancellationScope.nonCancellable`, retried without limit; the `entered`
 * emit when it armed the cooldown; the failure notice per the kind table; and
 * a `failed` result, so the lane reports nothing. A pausing kind fails the
 * turn with its kind. The workflow's own cancellation is an abandon with kind
 * `cancelled`, its exit non-cancellable, and is rethrown.
 *
 * The phase is readable through `turnStateQuery`. A run continues as new at
 * an iteration boundary once the server suggests it or the history passes
 * `TURN_HISTORY_LIMIT` events, carrying the turn's position.
 */

import {
  allHandlersFinished,
  CancellationScope,
  CancelledFailure,
  condition,
  continueAsNew,
  defineQuery,
  isCancellation,
  log,
  proxyActivities,
  proxyLocalActivities,
  setHandler,
  workflowInfo,
} from "@temporalio/workflow";
import * as R from "remeda";
import { match } from "ts-pattern";
import type { ActivityOutcome } from "../temporal/activity.js";
import { rethrowUnlessActivityFailure } from "../temporal/activity-failure.js";
import type { FlowActivities } from "../temporal/flow/activities.js";
import type { FlowEventOf } from "../temporal/flow/types.js";
import {
  calculateElapsedCooldown,
  cooldownClearedEventId,
  cooldownEnteredEventId,
} from "./cooldown.js";
import {
  TOOL_CALL_OPTIONS,
  TURN_ACTIVITY_OPTIONS,
  TURN_LOCAL_ACTIVITY_OPTIONS,
} from "./handle-message/activity-options.js";
import type { IterationCall } from "./handle-message/llm-iteration.js";
import {
  conversationDegradedEventId,
  type TurnActivities,
  type TurnFailKind,
  type TurnWakeOrigin,
  turnFailedWriteKey,
} from "./handle-message/turn-activities.js";
import {
  degradedEventFields,
  failKindOf,
  MAX_ITERATIONS,
  MAX_PARALLEL_CALLS,
  planCallGroups,
  shouldContinueAsNew,
} from "./handle-message/turn-plan.js";
import { owesFailureNotice } from "./handle-message/turn-report-kind.js";
import type { TurnDegradeReasonValue } from "./store/schema.js";

const { admitTurn } = proxyActivities<TurnActivities>(TURN_ACTIVITY_OPTIONS.admitTurn);
const { notifyInCooldown } = proxyActivities<TurnActivities>(
  TURN_ACTIVITY_OPTIONS.notifyInCooldown,
);
const { notifyTurnFailure } = proxyActivities<TurnActivities>(
  TURN_ACTIVITY_OPTIONS.notifyTurnFailure,
);
const { prepareTurn } = proxyActivities<TurnActivities>(TURN_ACTIVITY_OPTIONS.prepareTurn);
const { llmIteration } = proxyActivities<TurnActivities>(TURN_ACTIVITY_OPTIONS.llmIteration);
const { completeIteration } = proxyActivities<TurnActivities>(
  TURN_ACTIVITY_OPTIONS.completeIteration,
);
const { degradedReply } = proxyActivities<TurnActivities>(TURN_ACTIVITY_OPTIONS.degradedReply);
const { finishStream } = proxyActivities<TurnActivities>(TURN_ACTIVITY_OPTIONS.finishStream);
const { persistTurn } = proxyActivities<TurnActivities>(TURN_ACTIVITY_OPTIONS.persistTurn);
const { deliverToSession } = proxyActivities<TurnActivities>(
  TURN_ACTIVITY_OPTIONS.deliverToSession,
);
const { failDelivery } = proxyActivities<TurnActivities>(TURN_ACTIVITY_OPTIONS.failDelivery);
const { announceReply } = proxyActivities<TurnActivities>(TURN_ACTIVITY_OPTIONS.announceReply);
const { failTurnAndArm } = proxyActivities<TurnActivities>(TURN_ACTIVITY_OPTIONS.failTurnAndArm);
const { resolveReplyTargets } = proxyLocalActivities<TurnActivities>(
  TURN_LOCAL_ACTIVITY_OPTIONS.resolveReplyTargets,
);
const { loadTurnFlags } = proxyLocalActivities<TurnActivities>(
  TURN_LOCAL_ACTIVITY_OPTIONS.loadTurnFlags,
);

/** `toolCall` through the proxy of the call's retry class. */
const toolCallBy = R.mapValues(
  TOOL_CALL_OPTIONS,
  (options) => proxyActivities<TurnActivities>(options).toolCall,
);

const { emit } = proxyActivities<FlowActivities>({
  startToCloseTimeout: "30s",
  retry: { initialInterval: "1s", maximumInterval: "30s", maximumAttempts: Infinity },
});

/** A turn's wall-clock bound from its admission (design/turn-workflow.md → Pauses). */
const PAUSE_CEILING_MS = 24 * 60 * 60 * 1000;

/** History events past which a run continues as new at its next iteration boundary. */
const TURN_HISTORY_LIMIT = 8_000;

/** Where the turn is, as `turnStateQuery` returns it. */
export type TurnPhase =
  | { kind: "admitting" }
  | { kind: "preparing"; turnId: string }
  | { kind: "model"; turnId: string; iteration: number }
  | { kind: "tools"; turnId: string; iteration: number; running: number; settled: number }
  | { kind: "closing"; turnId: string; iteration: number; step: "complete" | "degrade" }
  | {
      kind: "finishing";
      turnId: string;
      step: "stream" | "targets" | "persist" | "deliver" | "announce";
    }
  | { kind: "failing"; turnId: string | null; failureKind: TurnFailKind }
  | { kind: "done"; outcome: "skipped" | "completed" | "failed" };

export const turnStateQuery = defineQuery<TurnPhase>("turnState");

/** What a continued run carries: the turn's position, ids and counts only. */
export interface TurnCarry {
  turnId: string;
  nextIteration: number;
  /** The pause ceiling, epoch milliseconds, fixed at admission. */
  deadline: number;
  generation: number;
  prepared: { voice: boolean };
}

/**
 * How the run ended. `skipped`: admission opened no turn. `completed`: the
 * reply persisted. `superseded`: another writer settled the turn first, so
 * this run wrote no exit. `failed`: this run's exit failed the turn with `kind`.
 */
export type TurnWorkflowResult =
  | {
      status: "skipped";
      reason: "none" | "deferred" | "settled" | "cooldown" | "conversation_not_found";
    }
  | { status: "completed"; turnId: string; replyMessageId: string }
  | { status: "superseded"; turnId: string }
  | { status: "failed"; kind: TurnFailKind };

/** The body's end: a result, or the exit to run with a kind. */
type Ended =
  { kind: "result"; result: TurnWorkflowResult } | { kind: "fail"; failKind: TurnFailKind };

/** What a turn's limits are in one run: the history bound, which a test workflow lowers. */
export interface TurnLimits {
  historyLimit: number;
}

export async function turnWorkflow(
  event: FlowEventOf<"turn/wake">,
  carried?: TurnCarry,
): Promise<TurnWorkflowResult> {
  return runTurn(event, carried ?? null, { historyLimit: TURN_HISTORY_LIMIT });
}

/** One run's identity and mutable position, shared by the steps below. */
interface Run {
  event: FlowEventOf<"turn/wake">;
  conversationId: string;
  /** The turn workflow's id: the turn's `execution_key`. */
  executionKey: string;
  limits: TurnLimits;
  phase: TurnPhase;
  /** The admitted turn, once admission returned it. */
  turnId: string | null;
}

/** What an iteration leaves the loop with. */
type Step =
  | { kind: "next" }
  | { kind: "end" }
  | { kind: "degrade"; reason: TurnDegradeReasonValue }
  | { kind: "ended"; ended: Ended };

/** `decide` at a safe point: a terminal turn ends the run with no write; otherwise the run goes on. */
type Decision = { kind: "go_on"; generation: number } | { kind: "terminal" };

/**
 * The turn's run, `turnWorkflow`'s body under the given limits; the test
 * bundle's continue-as-new workflow runs it with a lower history bound.
 */
export async function runTurn(
  event: FlowEventOf<"turn/wake">,
  carried: TurnCarry | null,
  limits: TurnLimits,
): Promise<TurnWorkflowResult> {
  const run: Run = {
    event,
    conversationId: event.data.conversationId,
    executionKey: workflowInfo().workflowId,
    limits,
    phase:
      carried === null
        ? { kind: "admitting" }
        : { kind: "model", turnId: carried.turnId, iteration: carried.nextIteration },
    turnId: carried?.turnId ?? null,
  };
  setHandler(turnStateQuery, () => ({ ...run.phase }));

  let ended: Ended;
  try {
    ended = await (carried === null ? admitAndPrepare(run) : iterate(run, carried));
  } catch (error) {
    if (isCancellation(error)) {
      await cancelExit(run);
      run.phase = { kind: "done", outcome: "failed" };
      throw error;
    }
    ended = { kind: "fail", failKind: failKindOf(error) };
  }
  const result = await match(ended)
    .returnType<Promise<TurnWorkflowResult>>()
    .with({ kind: "result" }, async (r) => r.result)
    .with({ kind: "fail" }, ({ failKind }) => exit(run, failKind))
    .exhaustive();
  run.phase = {
    kind: "done",
    outcome: match(result.status)
      .returnType<"skipped" | "completed" | "failed">()
      .with("skipped", () => "skipped")
      .with("completed", () => "completed")
      .with("superseded", "failed", () => "failed")
      .exhaustive(),
  };
  // A result returned after a cancel request would swallow it.
  if (CancellationScope.current().consideredCancelled) {
    throw new CancelledFailure("turn cancelled");
  }
  return result;
}

/** A wrapped use case whose error union is empty: its value. */
function outcomeValue<T>(outcome: ActivityOutcome<T, never>): T {
  return outcome.ok ? outcome.value : outcome.error;
}

function wakeOf(data: FlowEventOf<"turn/wake">["data"]): TurnWakeOrigin {
  return match(data)
    .returnType<TurnWakeOrigin>()
    .with({ origin: "window" }, ({ triggerInboundId }) => ({ origin: "window", triggerInboundId }))
    .with({ origin: "settlement" }, ({ turnId }) => ({ origin: "settlement", turnId }))
    .with({ origin: "cooldown_lapse" }, () => ({ origin: "cooldown_lapse" }))
    .exhaustive();
}

function done(result: TurnWorkflowResult): Ended {
  return { kind: "result", result };
}

function superseded(turnId: string): Ended {
  return done({ status: "superseded", turnId });
}

/** A best-effort activity: running out of attempts is logged. */
async function bestEffort(run: Run, what: string, call: () => Promise<unknown>): Promise<void> {
  try {
    await call();
  } catch (error) {
    rethrowUnlessActivityFailure(error);
    log.warn("turn: best-effort activity out of attempts", {
      what,
      conversationId: run.conversationId,
      turnId: run.turnId,
    });
  }
}

async function decide(run: Run, turnId: string): Promise<Decision> {
  const flags = await loadTurnFlags({ turnId });
  return match(flags.status)
    .returnType<Decision>()
    .with("open", () => ({ kind: "go_on", generation: flags.generation }))
    .with("completed", "failed", (status) => {
      log.info("turn: settled by another writer", {
        conversationId: run.conversationId,
        turnId,
        status,
      });
      return { kind: "terminal" };
    })
    .exhaustive();
}

/** Admission, non-cancellable so a cancel acts on the turn it admitted or none; then preparation and the loop. */
async function admitAndPrepare(run: Run): Promise<Ended> {
  const { conversationId, executionKey } = run;
  const admitted = await CancellationScope.nonCancellable(() =>
    admitTurn({ conversationId, executionKey, wake: wakeOf(run.event.data) }),
  );
  if (!admitted.ok) {
    log.warn("turn: conversation not found at admission", { conversationId });
    return done({ status: "skipped", reason: "conversation_not_found" });
  }
  return match(admitted.value)
    .returnType<Promise<Ended>>()
    .with({ kind: "none" }, { kind: "deferred" }, { kind: "settled" }, async ({ kind }) =>
      done({ status: "skipped", reason: kind }),
    )
    .with({ kind: "cooldown" }, async ({ notify, lastErroredAt }) => {
      if (notify) {
        await bestEffort(run, "notifyInCooldown", () =>
          notifyInCooldown({ conversationId, lastErroredAt }),
        );
      }
      return done({ status: "skipped", reason: "cooldown" });
    })
    .with({ kind: "admitted" }, async ({ turnId, createdAt }) => {
      run.turnId = turnId;
      const decided = await decide(run, turnId);
      return match(decided)
        .returnType<Promise<Ended>>()
        .with({ kind: "terminal" }, async () => superseded(turnId))
        .with({ kind: "go_on" }, async ({ generation }) => {
          run.phase = { kind: "preparing", turnId };
          const prepared = outcomeValue(await prepareTurn({ turnId }));
          return match(prepared)
            .returnType<Promise<Ended>>()
            .with({ kind: "turn_failed" }, async () => superseded(turnId))
            .with({ kind: "prepared" }, ({ voice }) =>
              iterate(run, {
                turnId,
                nextIteration: 1,
                deadline: Date.parse(createdAt) + PAUSE_CEILING_MS,
                generation,
                prepared: { voice },
              }),
            )
            .exhaustive();
        })
        .exhaustive();
    })
    .exhaustive();
}

/**
 * The iteration loop from `start.nextIteration`, then the ending. Each
 * boundary runs `decide`, then continues as new when the history asks.
 */
async function iterate(run: Run, start: TurnCarry): Promise<Ended> {
  const { turnId } = start;
  let generation = start.generation;
  for (let iteration = start.nextIteration; iteration <= MAX_ITERATIONS; iteration++) {
    const open = match(await decide(run, turnId))
      .returnType<number | null>()
      .with({ kind: "terminal" }, () => null)
      .with({ kind: "go_on" }, (decided) => decided.generation)
      .exhaustive();
    if (open === null) return superseded(turnId);
    generation = open;
    const info = workflowInfo();
    const boundary = {
      continueAsNewSuggested: info.continueAsNewSuggested,
      historyLength: info.historyLength,
      iteration,
      firstIteration: start.nextIteration,
    };
    if (shouldContinueAsNew(boundary, run.limits.historyLimit)) {
      await condition(allHandlersFinished);
      return continueAsNew<typeof turnWorkflow>(run.event, {
        ...start,
        nextIteration: iteration,
        generation,
      });
    }
    const step = await runIteration(run, turnId, generation, iteration);
    const ended = await match(step)
      .returnType<Promise<Ended | null>>()
      .with({ kind: "next" }, async () => null)
      .with({ kind: "end" }, () => finish(run, turnId, null))
      .with({ kind: "degrade" }, ({ reason }) =>
        degradeAndFinish(run, { turnId, generation, iteration, reason }),
      )
      .with({ kind: "ended" }, async (s) => s.ended)
      .exhaustive();
    if (ended !== null) return ended;
  }
  return degradeAndFinish(run, {
    turnId,
    generation,
    iteration: MAX_ITERATIONS + 1,
    reason: "iteration_cap",
  });
}

/** One `llmIteration` and, for a tool round, its calls and its close. */
async function runIteration(
  run: Run,
  turnId: string,
  generation: number,
  iteration: number,
): Promise<Step> {
  run.phase = { kind: "model", turnId, iteration };
  const iterated = await llmIteration({ turnId, generation, iteration });
  if (!iterated.ok) {
    // `stale`: a larger lease, or a closing stream key, holds the iteration.
    // Neither an iteration nor a provider failure: `decide` reads the turn.
    const decided = await decide(run, turnId);
    return match(decided)
      .returnType<Step>()
      .with({ kind: "terminal" }, () => ({ kind: "ended", ended: superseded(turnId) }))
      .with({ kind: "go_on" }, () => {
        log.error("turn: iteration stale on an open turn", {
          conversationId: run.conversationId,
          turnId,
          iteration,
        });
        return { kind: "ended", ended: { kind: "fail", failKind: "internal" } };
      })
      .exhaustive();
  }
  return match(iterated.value)
    .returnType<Promise<Step>>()
    .with({ kind: "continue" }, async () => ({ kind: "next" }))
    .with({ kind: "final" }, { kind: "truncated" }, async () => ({ kind: "end" }))
    .with({ kind: "degrade" }, async ({ reason }) => ({ kind: "degrade", reason }))
    .with({ kind: "turn_failed" }, async () => ({ kind: "ended", ended: superseded(turnId) }))
    .with({ kind: "tools" }, async ({ calls }) => {
      await runCalls(run, { turnId, generation, iteration }, calls);
      const decided = await decide(run, turnId);
      return match(decided)
        .returnType<Promise<Step>>()
        .with({ kind: "terminal" }, async () => ({ kind: "ended", ended: superseded(turnId) }))
        .with({ kind: "go_on" }, async (after) => {
          run.phase = { kind: "closing", turnId, iteration, step: "complete" };
          const completed = await completeIteration({
            turnId,
            generation: after.generation,
            iteration,
          });
          return match(completed)
            .returnType<Step>()
            .with({ kind: "continue" }, () => ({ kind: "next" }))
            .with({ kind: "degrade" }, ({ reason }) => ({ kind: "degrade", reason }))
            .with({ kind: "turn_failed" }, () => ({ kind: "ended", ended: superseded(turnId) }))
            .exhaustive();
        })
        .exhaustive();
    })
    .exhaustive();
}

/**
 * Every call of an iteration, group by group: consecutive parallel-safe
 * calls at once, each through the proxy of its retry class. A position whose
 * activity runs out of attempts is left to `completeIteration`, which reads
 * it from the rows.
 */
async function runCalls(
  run: Run,
  at: { turnId: string; generation: number; iteration: number },
  calls: ReadonlyArray<IterationCall>,
): Promise<void> {
  let settled = 0;
  for (const group of planCallGroups(calls, MAX_PARALLEL_CALLS)) {
    run.phase = { kind: "tools", ...at, running: group.length, settled };
    const results = await Promise.allSettled(
      group.map((call) => toolCallBy[call.retry]({ ...at, position: call.position })),
    );
    for (const [index, result] of results.entries()) {
      match(result)
        .with({ status: "fulfilled" }, () => undefined)
        .with({ status: "rejected" }, ({ reason }) => {
          rethrowUnlessActivityFailure(reason);
          log.warn("turn: tool call out of attempts", {
            conversationId: run.conversationId,
            turnId: at.turnId,
            iteration: at.iteration,
            position: group[index]?.position,
          });
        })
        .exhaustive();
    }
    settled += group.length;
  }
}

async function degradeAndFinish(
  run: Run,
  degrade: {
    turnId: string;
    generation: number;
    iteration: number;
    reason: TurnDegradeReasonValue;
  },
): Promise<Ended> {
  const { turnId, generation, iteration, reason } = degrade;
  run.phase = { kind: "closing", turnId, iteration, step: "degrade" };
  await degradedReply({ turnId, generation, reason });
  return finish(run, turnId, reason);
}

/** The ending: close the stream, persist the reply and its deliveries, then emit, deliver and announce. */
async function finish(
  run: Run,
  turnId: string,
  degraded: TurnDegradeReasonValue | null,
): Promise<Ended> {
  run.phase = { kind: "finishing", turnId, step: "stream" };
  const { sessions } = await finishStream({ turnId, ending: "complete" });
  run.phase = { kind: "finishing", turnId, step: "targets" };
  const { targets } = await resolveReplyTargets({ turnId });
  run.phase = { kind: "finishing", turnId, step: "persist" };
  const persisted = await persistTurn({ turnId, targets, streamed: sessions });
  return match(persisted)
    .returnType<Promise<Ended>>()
    .with({ kind: "turn_failed" }, async () => superseded(turnId))
    .with(
      { kind: "persisted" },
      async ({ replyMessageId, clearedCooldownEpoch, owedDeliveryIds }) => {
        const events = endingEvents(run, { turnId, clearedCooldownEpoch, degraded });
        // Telemetry after the commit: an event refused is logged, the reply stands.
        if (events.length > 0) await bestEffort(run, "emit", () => emit(events));
        run.phase = { kind: "finishing", turnId, step: "deliver" };
        for (const deliveryId of owedDeliveryIds) {
          const delivery = { deliveryId, conversationId: run.conversationId, turnId };
          try {
            await deliverToSession({ ...delivery, streams: sessions });
          } catch (error) {
            rethrowUnlessActivityFailure(error);
            await bestEffort(run, "failDelivery", () => failDelivery(delivery));
          }
        }
        run.phase = { kind: "finishing", turnId, step: "announce" };
        await bestEffort(run, "announceReply", async () => {
          const announced = await announceReply({
            turnId,
            conversationId: run.conversationId,
            replyMessageId,
          });
          match(announced)
            .with({ kind: "announced" }, () => undefined)
            .with({ kind: "unannounced" }, () =>
              log.warn("turn: reply unannounced", { conversationId: run.conversationId, turnId }),
            )
            .exhaustive();
        });
        return done({ status: "completed", turnId, replyMessageId });
      },
    )
    .exhaustive();
}

/** `conversation/cooldown/cleared` when the persist cleared an epoch, `conversation/degraded` for a degraded reply. */
function endingEvents(
  run: Run,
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
              triggerInboundId: run.event.data.triggerInboundId,
              ...degradedEventFields(degraded),
            },
          },
        ]),
  ];
}

/** `finishStream(failed)` for the admitted turn; running out of attempts is logged and the exit goes on. */
async function closeFailedStream(run: Run): Promise<void> {
  const { turnId } = run;
  if (turnId === null) return;
  try {
    await finishStream({ turnId, ending: "failed" });
  } catch (error) {
    rethrowUnlessActivityFailure(error);
    log.warn("turn: failed stream close out of attempts; the exit goes on", {
      conversationId: run.conversationId,
      turnId,
    });
  }
}

/** Whom the exit's failure notice names, or that it sends none. */
type Notice = { kind: "owed"; turnId: string | null } | { kind: "none" };

/** Fail with `kind`, then what an armed cooldown and the kind owe. Its callers run it non-cancellable. */
async function writeExit(run: Run, kind: TurnFailKind): Promise<void> {
  const { conversationId, executionKey } = run;
  run.phase = { kind: "failing", turnId: run.turnId, failureKind: kind };
  const writeKey = turnFailedWriteKey(executionKey);
  const written = await failTurnAndArm({ conversationId, executionKey, kind, writeKey });
  if (!written.ok) {
    log.warn("turn: conversation not found at the exit", { conversationId, kind });
    return;
  }
  const notice = await match(written.value)
    .returnType<Promise<Notice>>()
    .with({ kind: "armed" }, async (armed) => {
      await emit([
        {
          name: "conversation/cooldown/entered",
          id: cooldownEnteredEventId(writeKey),
          data: {
            conversationId,
            runId: executionKey,
            lastErroredAt: armed.lastErroredAt,
            cooldownSeconds: armed.cooldownSeconds,
            consecutiveFailures: armed.consecutiveFailures,
            causeClass: armed.causeClass,
          },
        },
      ]);
      return { kind: "owed", turnId: run.turnId ?? armed.turnId };
    })
    .with({ kind: "failed" }, async (failed) => ({
      kind: "owed",
      turnId: run.turnId ?? failed.turnId,
    }))
    // The admitted turn, if admission returned one; none when it never did.
    .with({ kind: "no_turn" }, async () => ({ kind: "owed", turnId: run.turnId }))
    .with({ kind: "settled" }, async (settled) => {
      log.info("turn: already terminal at the exit", {
        conversationId,
        turnId: settled.turnId,
        status: settled.status,
      });
      return { kind: "none" };
    })
    .with({ kind: "superseded" }, async () => {
      log.info("turn: exit write superseded", { conversationId, kind });
      return { kind: "none" };
    })
    .exhaustive();
  await match(notice)
    .with({ kind: "none" }, async () => undefined)
    .with({ kind: "owed" }, async ({ turnId }) => {
      if (!owesFailureNotice(kind)) return;
      await bestEffort(run, "notifyTurnFailure", () =>
        notifyTurnFailure({ conversationId, turnId }),
      );
    })
    .exhaustive();
}

/**
 * The exit after a failure out of attempts. A cancellation of the workflow
 * during its stream close follows the native-cancel rule: the turn fails
 * `cancelled` and the cancellation is rethrown.
 */
async function exit(run: Run, kind: TurnFailKind): Promise<TurnWorkflowResult> {
  run.phase = { kind: "failing", turnId: run.turnId, failureKind: kind };
  try {
    await closeFailedStream(run);
  } catch (error) {
    if (!isCancellation(error)) throw error;
    await CancellationScope.nonCancellable(() => writeExit(run, "cancelled"));
    throw error;
  }
  await CancellationScope.nonCancellable(() => writeExit(run, kind));
  return { status: "failed", kind };
}

/** The native cancel's exit: an admitted turn fails `cancelled`, its cleanup non-cancellable. */
async function cancelExit(run: Run): Promise<void> {
  if (run.turnId === null) return;
  await CancellationScope.nonCancellable(async () => {
    run.phase = { kind: "failing", turnId: run.turnId, failureKind: "cancelled" };
    await closeFailedStream(run);
    await writeExit(run, "cancelled");
  });
}
