/**
 * One chat turn on Temporal (design/turn-workflow.md → The workflow), the
 * `handle-message` function's job on the conversation's turn lane: admit the
 * wake's rows, prepare the turn, run its iterations and their tool calls,
 * end on the reply, the degraded reply or the cap, persist and deliver it.
 * Every activity rebuilds what it needs from rows, so history holds ids,
 * kinds, counts and positions only.
 *
 * `prepareTurn` and `llmIteration` run `pausable` (design/turn-workflow.md →
 * Shape, Pauses): a pausing kind out of attempts pauses the turn at the next
 * generation, sleeps on the pause timer and resumes it, then runs the
 * activity again at the new generation's leases. At or past the deadline, or
 * with `MAX_PAUSES` pauses taken, it fails the turn with its kind instead.
 *
 * Any other failure out of attempts runs the exit (design/turn-workflow.md →
 * Failure exit and cooldown ordering): `finishStream(failed)`, whose own
 * failure is logged; Fail inside `CancellationScope.nonCancellable`, retried
 * without limit; the failure notice per the kind table; the `entered`
 * telemetry when Fail armed the cooldown; and a `failed` result, so the lane
 * reports nothing. The workflow's own cancellation, a paused turn's
 * included, is an abandon with kind `cancelled`, its exit non-cancellable and
 * its notice included, and is rethrown.
 *
 * The phase is readable through `turnStateQuery`. A run continues as new at
 * an iteration boundary or a resume once the server suggests it or the
 * history passes `TURN_HISTORY_LIMIT` events, carrying the turn's position;
 * never while paused.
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
  sleep,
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
  NOTIFY_PAUSED_OPTIONS,
  TELEMETRY_EMIT_OPTIONS,
  TOOL_CALL_OPTIONS,
  TURN_ACTIVITY_OPTIONS,
  TURN_LOCAL_ACTIVITY_OPTIONS,
} from "./handle-message/activity-options.js";
import type { IterationCall } from "./handle-message/llm-iteration.js";
import {
  conversationDegradedEventId,
  type RouteWakeActivities,
  type TurnActivities,
  type TurnFailKind,
  type TurnPauseReason,
  type TurnWakeOrigin,
  turnFailedWriteKey,
} from "./handle-message/turn-activities.js";
import {
  decidePaused,
  type PauseTimer,
  pauseDeadline,
  pauseEntry,
  pauseResumeAt,
} from "./handle-message/turn-pause.js";
import {
  degradedEventFields,
  failKindOf,
  isPausing,
  MAX_ITERATIONS,
  MAX_PARALLEL_CALLS,
  planCallGroups,
  shouldContinueAsNew,
} from "./handle-message/turn-plan.js";
import { exitOwesNotice } from "./handle-message/turn-report-kind.js";
import type { TurnDegradeReasonValue, TurnStatusValue } from "./store/schema.js";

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
const { pauseTurn } = proxyActivities<TurnActivities>(TURN_ACTIVITY_OPTIONS.pauseTurn);
const { resumeTurn } = proxyActivities<TurnActivities>(TURN_ACTIVITY_OPTIONS.resumeTurn);
const { notifyPaused } =
  proxyActivities<Pick<RouteWakeActivities, "notifyPaused">>(NOTIFY_PAUSED_OPTIONS);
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

const { emit: emitTelemetry } = proxyActivities<FlowActivities>(TELEMETRY_EMIT_OPTIONS);

/** History events past which a run continues as new at its next iteration boundary or resume. */
const TURN_HISTORY_LIMIT = 8_000;

/** `PAUSE_CEILING`: a turn's pause clock runs 24 h from its admission. */
const PAUSE_CEILING_MS = 24 * 60 * 60 * 1_000;

/** The pause timer: one minute for the first pause, doubling per generation to one hour. */
const PAUSE_TIMER: PauseTimer = { initialMs: 60_000, maxMs: 60 * 60 * 1_000 };

/** The most pauses one turn takes: the next pausing failure fails it with its kind. */
const MAX_PAUSES = 50;

/** Where the turn is, as `turnStateQuery` returns it. */
export type TurnPhase =
  | { kind: "admitting" }
  | { kind: "preparing"; turnId: string }
  | { kind: "model"; turnId: string; iteration: number }
  | { kind: "tools"; turnId: string; iteration: number; running: number; settled: number }
  | { kind: "closing"; turnId: string; iteration: number; step: "complete" | "degrade" }
  | {
      kind: "paused";
      turnId: string;
      /** The iteration whose `llmIteration` paused; null for `prepareTurn`. */
      iteration: number | null;
      reason: TurnPauseReason;
      /** Workflow-clock ms of the pause timer's wake. */
      resumeAt: number;
      /** Workflow-clock ms past which the pause fails the turn. */
      deadline: number;
      generation: number;
    }
  | {
      kind: "finishing";
      turnId: string;
      step: "stream" | "targets" | "persist" | "deliver" | "announce";
    }
  | { kind: "failing"; turnId: string | null; failureKind: TurnFailKind }
  | { kind: "done"; outcome: TurnWorkflowResult["status"] };

export const turnStateQuery = defineQuery<TurnPhase>("turnState");

/** What a continued run carries: the turn's position, ids, counts and times only. */
export interface TurnCarry {
  turnId: string;
  /** The turn's pause generation, `turns.pauses`. */
  generation: number;
  /** Workflow-clock ms: `admittedAt` plus the pause ceiling. */
  deadline: number;
  /** The activity the continued run starts with. */
  next: TurnNext;
}

/** An activity of the turn a run starts or pauses at: `prepareTurn`, or iteration `n`'s `llmIteration`. */
type TurnNext = { step: "prepare" } | { step: "iteration"; iteration: number };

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

/**
 * What a turn's limits are in one run, which a test workflow lowers: the
 * history bound, the pause ceiling from admission, the pause timer and the
 * most pauses.
 */
export interface TurnLimits {
  historyLimit: number;
  pauseCeilingMs: number;
  pauseTimer: PauseTimer;
  maxPauses: number;
}

/** `turnWorkflow`'s limits. @public test bundle */
export const TURN_LIMITS: TurnLimits = {
  historyLimit: TURN_HISTORY_LIMIT,
  pauseCeilingMs: PAUSE_CEILING_MS,
  pauseTimer: PAUSE_TIMER,
  maxPauses: MAX_PAUSES,
};

export async function turnWorkflow(
  event: FlowEventOf<"turn/wake">,
  carried?: TurnCarry,
): Promise<TurnWorkflowResult> {
  return runTurn(event, carried ?? null, TURN_LIMITS);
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

/** The admitted turn and its pause clock's end. */
interface HeldTurn {
  turnId: string;
  /** Workflow-clock ms: `admittedAt` plus the pause ceiling. */
  deadline: number;
}

/** What an iteration leaves the loop with; a degrade names the generation its reply runs at. */
type Step =
  | { kind: "next" }
  | { kind: "end" }
  | { kind: "degrade"; reason: TurnDegradeReasonValue; generation: number }
  | { kind: "ended"; ended: Ended };

/** A `pausable` activity's end: its value at the generation it ran at, or the run's end. */
type Pausable<T> = { kind: "ran"; value: T; generation: number } | { kind: "ended"; ended: Ended };

/** How a pause ended: resumed at its generation, or the run's end. */
type PauseEnd = { kind: "resumed"; generation: number } | { kind: "ended"; ended: Ended };

/** `decide` at a safe point: a terminal turn ends the run with no write; otherwise the run goes on. */
type Decision = { kind: "go_on"; generation: number } | { kind: "terminal" };

/**
 * The turn's run, `turnWorkflow`'s body under the given limits; the test
 * bundle's workflows run it with short pauses and a lower history bound.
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
    phase: carried === null ? { kind: "admitting" } : phaseOf(carried.turnId, carried.next),
    turnId: carried?.turnId ?? null,
  };
  setHandler(turnStateQuery, () => ({ ...run.phase }));

  let ended: Ended;
  try {
    ended = await (carried === null ? admitAndPrepare(run) : runCarried(run, carried));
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
  run.phase = { kind: "done", outcome: result.status };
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

/** The phase of the activity `next` names. */
function phaseOf(turnId: string, next: TurnNext): TurnPhase {
  return match(next)
    .returnType<TurnPhase>()
    .with({ step: "prepare" }, () => ({ kind: "preparing", turnId }))
    .with({ step: "iteration" }, ({ iteration }) => ({ kind: "model", turnId, iteration }))
    .exhaustive();
}

/** `decide` at a safe point outside a pause. */
async function decide(run: Run, turnId: string): Promise<Decision> {
  const flags = await loadTurnFlags({ turnId });
  // Only this run pauses its turn, and it resumes a pause before it goes on:
  // a turn read `paused` here has activities that read it not runnable.
  return match(flags.status)
    .returnType<Decision>()
    .with("open", "paused", () => ({ kind: "go_on", generation: flags.generation }))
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
    .with({ kind: "admitted" }, ({ turnId, admittedAt }) => {
      run.turnId = turnId;
      return prepareAndIterate(run, {
        turnId,
        deadline: pauseDeadline(admittedAt, run.limits.pauseCeilingMs),
      });
    })
    .exhaustive();
}

/** A continued run: the activity its carry names, after `decide`. */
async function runCarried(run: Run, carried: TurnCarry): Promise<Ended> {
  const held: HeldTurn = { turnId: carried.turnId, deadline: carried.deadline };
  return match(carried.next)
    .returnType<Promise<Ended>>()
    .with({ step: "prepare" }, () => prepareAndIterate(run, held))
    .with({ step: "iteration" }, ({ iteration }) =>
      iterate(run, held, carried.generation, iteration),
    )
    .exhaustive();
}

/** `decide`, then `prepareTurn` under `pausable`, then the loop. */
async function prepareAndIterate(run: Run, held: HeldTurn): Promise<Ended> {
  const { turnId } = held;
  const decided = await decide(run, turnId);
  return match(decided)
    .returnType<Promise<Ended>>()
    .with({ kind: "terminal" }, async () => superseded(turnId))
    .with({ kind: "go_on" }, async ({ generation }) => {
      const ran = await pausable(run, held, generation, { step: "prepare" }, (g) =>
        prepareTurn({ turnId, generation: g }),
      );
      return match(ran)
        .returnType<Promise<Ended>>()
        .with({ kind: "ended" }, async (r) => r.ended)
        .with({ kind: "ran" }, (prepared) =>
          match(outcomeValue(prepared.value))
            .returnType<Promise<Ended>>()
            .with({ kind: "turn_failed" }, async () => superseded(turnId))
            .with({ kind: "prepared" }, () => iterate(run, held, prepared.generation, 1))
            .exhaustive(),
        )
        .exhaustive();
    })
    .exhaustive();
}

/**
 * Run `call` at `generation`; a pausing kind out of attempts pauses the turn
 * and, once resumed, runs it again at the new generation. Any other failure
 * out of attempts ends the run with the exit of its kind; a cancellation, or
 * an error that isn't an activity's failure, is rethrown.
 */
async function pausable<T>(
  run: Run,
  held: HeldTurn,
  generation: number,
  next: TurnNext,
  call: (generation: number) => Promise<T>,
): Promise<Pausable<T>> {
  run.phase = phaseOf(held.turnId, next);
  let kind: TurnFailKind;
  try {
    return { kind: "ran", value: await call(generation), generation };
  } catch (error) {
    kind = failKindOf(error);
  }
  if (!isPausing(kind)) return { kind: "ended", ended: { kind: "fail", failKind: kind } };
  const paused = await pause(run, held, { generation, next, reason: kind });
  return match(paused)
    .returnType<Promise<Pausable<T>>>()
    .with({ kind: "ended" }, async ({ ended }) => ({ kind: "ended", ended }))
    .with({ kind: "resumed" }, async (resumed) => {
      const info = workflowInfo();
      const position = {
        continueAsNewSuggested: info.continueAsNewSuggested,
        historyLength: info.historyLength,
        progressed: true,
      };
      if (shouldContinueAsNew(position, run.limits.historyLimit)) {
        return continueTurnAsNew(run, held, resumed.generation, next);
      }
      return pausable(run, held, resumed.generation, next, call);
    })
    .exhaustive();
}

/**
 * A pausing failure at `generation`: at or past the deadline, or with
 * `maxPauses` taken, the turn fails with the reason, no pause and no notice;
 * otherwise `pauseTurn` at the next generation, the first pause's notice
 * through `notifyPaused`, best-effort, then the wait.
 */
async function pause(
  run: Run,
  held: HeldTurn,
  failure: { generation: number; next: TurnNext; reason: TurnPauseReason },
): Promise<PauseEnd> {
  const { conversationId } = run;
  const { turnId, deadline } = held;
  const { generation, next, reason } = failure;
  const entry = pauseEntry({
    now: Date.now(),
    deadline,
    generation,
    maxPauses: run.limits.maxPauses,
  });
  return match(entry)
    .returnType<Promise<PauseEnd>>()
    .with({ kind: "fail" }, async ({ at }) => {
      log.info("turn: a pausing failure fails the turn", {
        conversationId,
        turnId,
        reason,
        generation,
        at,
      });
      return { kind: "ended", ended: { kind: "fail", failKind: reason } };
    })
    .with({ kind: "pause" }, async (pausing) => {
      const paused = await pauseTurn({
        conversationId,
        turnId,
        reason,
        generation: pausing.generation,
      });
      return match(paused)
        .returnType<Promise<PauseEnd>>()
        .with({ kind: "stale" }, async (stale) => ({
          kind: "ended",
          ended: staleTransition(run, turnId, "pauseTurn", stale),
        }))
        .with({ kind: "paused" }, async (at) => {
          const phase: PausedPhase = {
            kind: "paused",
            turnId,
            iteration: match(next)
              .returnType<number | null>()
              .with({ step: "prepare" }, () => null)
              .with({ step: "iteration" }, ({ iteration }) => iteration)
              .exhaustive(),
            reason,
            resumeAt: pauseResumeAt(Date.now(), at.generation, run.limits.pauseTimer, deadline),
            deadline,
            generation: at.generation,
          };
          run.phase = phase;
          log.info("turn: paused", { conversationId, turnId, reason, generation: at.generation });
          if (at.generation === 1) {
            await bestEffort(run, "notifyPaused", () =>
              notifyPaused({ conversationId, turnId, generation: at.generation }),
            );
          }
          return waitPaused(run, phase);
        })
        .exhaustive();
    })
    .exhaustive();
}

type PausedPhase = Extract<TurnPhase, { kind: "paused" }>;

/**
 * A paused turn's wake: `loadTurnFlags`, then `decidePaused`. A terminal
 * turn ends the run superseded; the deadline fails it with the reason; a due
 * timer resumes it; otherwise the run sleeps to the timer or the deadline
 * and wakes again.
 */
async function waitPaused(run: Run, paused: PausedPhase): Promise<PauseEnd> {
  const { conversationId } = run;
  const { turnId, generation, reason, resumeAt, deadline } = paused;
  const flags = await loadTurnFlags({ turnId });
  const decision = decidePaused({ status: flags.status, now: Date.now(), resumeAt, deadline });
  return match(decision)
    .returnType<Promise<PauseEnd>>()
    .with({ kind: "terminal" }, async () => {
      log.info("turn: settled by another writer while paused", {
        conversationId,
        turnId,
        status: flags.status,
        generation,
      });
      return { kind: "ended", ended: superseded(turnId) };
    })
    .with({ kind: "deadline" }, async () => {
      log.info("turn: the pause ceiling fails the turn", {
        conversationId,
        turnId,
        reason,
        generation,
      });
      return { kind: "ended", ended: { kind: "fail", failKind: reason } };
    })
    .with({ kind: "sleep" }, async ({ ms }) => {
      await sleep(ms);
      return waitPaused(run, paused);
    })
    .with({ kind: "resume" }, async () => {
      const resumed = await resumeTurn({ conversationId, turnId, generation });
      return match(resumed)
        .returnType<PauseEnd>()
        .with({ kind: "resumed" }, () => {
          log.info("turn: resumed", { conversationId, turnId, generation });
          return { kind: "resumed", generation };
        })
        .with({ kind: "stale" }, (stale) => ({
          kind: "ended",
          ended: staleTransition(run, turnId, "resumeTurn", stale),
        }))
        .exhaustive();
    })
    .exhaustive();
}

/**
 * A pause transition that read the turn otherwise than this run left it: a
 * terminal turn was settled by another writer, and the run ends superseded;
 * an open or paused one at another generation is a bug, and fails `internal`.
 */
function staleTransition(
  run: Run,
  turnId: string,
  what: "pauseTurn" | "resumeTurn",
  stale: { status: TurnStatusValue; generation: number },
): Ended {
  const { status, generation } = stale;
  return match(status)
    .returnType<Ended>()
    .with("completed", "failed", () => {
      log.info("turn: settled by another writer", {
        conversationId: run.conversationId,
        turnId,
        status,
      });
      return superseded(turnId);
    })
    .with("open", "paused", () => {
      log.error("turn: pause transition stale on a held turn", {
        conversationId: run.conversationId,
        turnId,
        what,
        status,
        generation,
      });
      return { kind: "fail", failKind: "internal" };
    })
    .exhaustive();
}

/** Continue as new with the turn's position; every handler finished first. */
async function continueTurnAsNew(
  run: Run,
  held: HeldTurn,
  generation: number,
  next: TurnNext,
): Promise<never> {
  await condition(allHandlersFinished);
  return continueAsNew<typeof turnWorkflow>(run.event, {
    turnId: held.turnId,
    generation,
    deadline: held.deadline,
    next,
  });
}

/**
 * The iteration loop from `firstIteration`, then the ending. Each boundary
 * runs `decide`, then continues as new when the history asks.
 */
async function iterate(
  run: Run,
  held: HeldTurn,
  startGeneration: number,
  firstIteration: number,
): Promise<Ended> {
  const { turnId } = held;
  let generation = startGeneration;
  for (let iteration = firstIteration; iteration <= MAX_ITERATIONS; iteration++) {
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
      progressed: iteration > firstIteration,
    };
    if (shouldContinueAsNew(boundary, run.limits.historyLimit)) {
      return continueTurnAsNew(run, held, generation, { step: "iteration", iteration });
    }
    const step = await runIteration(run, held, generation, iteration);
    const ended = await match(step)
      .returnType<Promise<Ended | null>>()
      .with({ kind: "next" }, async () => null)
      .with({ kind: "end" }, () => finish(run, turnId, null))
      .with({ kind: "degrade" }, (degrade) =>
        degradeAndFinish(run, {
          turnId,
          generation: degrade.generation,
          iteration,
          reason: degrade.reason,
        }),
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

/** One `llmIteration` under `pausable` and, for a tool round, its calls and its close. */
async function runIteration(
  run: Run,
  held: HeldTurn,
  startGeneration: number,
  iteration: number,
): Promise<Step> {
  const { turnId } = held;
  const ran = await pausable(run, held, startGeneration, { step: "iteration", iteration }, (g) =>
    llmIteration({ turnId, generation: g, iteration }),
  );
  return match(ran)
    .returnType<Promise<Step>>()
    .with({ kind: "ended" }, async ({ ended }) => ({ kind: "ended", ended }))
    .with({ kind: "ran" }, ({ value, generation }) =>
      iterationStep(run, { turnId, generation, iteration }, value),
    )
    .exhaustive();
}

/** What `llmIteration`'s verdict at `generation` leaves the loop with. */
async function iterationStep(
  run: Run,
  at: { turnId: string; generation: number; iteration: number },
  iterated: Awaited<ReturnType<TurnActivities["llmIteration"]>>,
): Promise<Step> {
  const { turnId, generation, iteration } = at;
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
    .with({ kind: "degrade" }, async ({ reason }) => ({ kind: "degrade", reason, generation }))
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
            .with({ kind: "degrade" }, ({ reason }) => ({
              kind: "degrade",
              reason,
              generation: after.generation,
            }))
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

/** The ending: close the stream, persist the reply and its deliveries, deliver and announce it, then its telemetry. */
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
        // Telemetry after the reply: out of attempts it is logged, and the reply stands.
        const events = endingEvents(run, { turnId, clearedCooldownEpoch, degraded });
        if (events.length > 0) await bestEffort(run, "emit", () => emitTelemetry(events));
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

/** Fail's `entered` telemetry, for an arming Fail. */
type Entered = FlowEventOf<"conversation/cooldown/entered">;

/**
 * Fail with `kind`, then the failure notice `exitOwesNotice` gives Fail's
 * verdict, then an armed cooldown's telemetry. Its callers run it
 * non-cancellable.
 */
async function writeExit(run: Run, kind: TurnFailKind): Promise<void> {
  const { conversationId, executionKey } = run;
  run.phase = { kind: "failing", turnId: run.turnId, failureKind: kind };
  const writeKey = turnFailedWriteKey(executionKey);
  const written = await failTurnAndArm({ conversationId, executionKey, kind, writeKey });
  if (!written.ok) {
    log.warn("turn: conversation not found at the exit", { conversationId, kind });
    return;
  }
  // The notice names the admitted turn, else the turn Fail found by the key.
  const [turnId, entered] = match(written.value)
    .returnType<[string | null, Entered | null]>()
    .with({ kind: "armed" }, (armed) => [
      run.turnId ?? armed.turnId,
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
    ])
    .with({ kind: "failed" }, (failed) => [run.turnId ?? failed.turnId, null])
    .with({ kind: "no_turn" }, () => [run.turnId, null])
    .with({ kind: "settled" }, (settled) => {
      log.info("turn: already terminal at the exit", {
        conversationId,
        turnId: settled.turnId,
        status: settled.status,
      });
      return [settled.turnId, null];
    })
    .with({ kind: "superseded" }, () => {
      log.info("turn: exit write superseded", { conversationId, kind });
      return [run.turnId, null];
    })
    .exhaustive();
  if (exitOwesNotice(written.value.kind, kind)) {
    await bestEffort(run, "notifyTurnFailure", () => notifyTurnFailure({ conversationId, turnId }));
  }
  if (entered !== null) await bestEffort(run, "emit", () => emitTelemetry([entered]));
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

/**
 * The native cancel's exit: an admitted turn fails `cancelled` and gets the
 * notice, its cleanup non-cancellable. Admission is non-cancellable and sets
 * `turnId` before any cancellable step, so a run with none admitted no turn.
 */
async function cancelExit(run: Run): Promise<void> {
  if (run.turnId === null) return;
  await CancellationScope.nonCancellable(async () => {
    run.phase = { kind: "failing", turnId: run.turnId, failureKind: "cancelled" };
    await closeFailedStream(run);
    await writeExit(run, "cancelled");
  });
}
