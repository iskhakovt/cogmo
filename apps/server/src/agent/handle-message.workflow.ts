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
 * The `turnControl` update (design/turn-workflow.md → Controls) records an
 * accepted `resume_now` or `abandon`; the run acts on it at its next
 * decision and answers it. Its validator parses the whole argument list and
 * checks the update id, so history records only a request and an id inside
 * the contract. Each step that can be
 * abandoned runs in a scope of its own, which a pending abandon cancels; an
 * abandon pending when the step ends fails the turn `operator`, whatever the
 * step returned.
 *
 * The `turnInterrupt` signal (design/turn-workflow.md → Busy policy and
 * interrupt) carries nothing and only counts: Postgres decides, through
 * `loadTurnFlags`. Every `decide` takes a recorded interrupt after a terminal
 * turn and a pending abandon; a running `llmIteration` is cancelled once a
 * watcher confirms the request, then run once more at its generation, which
 * returns the verdict its attempt stored or `interrupted`. A `resumeTurn`
 * that finds the request takes it too. The stop answers the pending controls
 * `superseded { by: "interrupt" }`, closes the stream `stopped`, best-effort,
 * and runs `interruptTurn` non-cancellable, retried without limit.
 *
 * The phase is readable through `turnStateQuery`, the controls through
 * `turnControlsQuery`. A run continues as new at an iteration boundary or a
 * resume once the server suggests it or the history passes
 * `TURN_HISTORY_LIMIT` events, carrying the turn's position; never while
 * paused or with a control pending. Before it continues as new or returns,
 * it answers every pending control, stops accepting controls and waits for
 * their handlers to finish.
 */

import {
  ActivityFailure,
  ApplicationFailure,
  allHandlersFinished,
  CancellationScope,
  CancelledFailure,
  condition,
  continueAsNew,
  currentUpdateInfo,
  defineQuery,
  isCancellation,
  log,
  proxyActivities,
  proxyLocalActivities,
  setHandler,
  workflowInfo,
} from "@temporalio/workflow";
import * as R from "remeda";
import { isMatching, match } from "ts-pattern";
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
  type FailTurnVerdict,
  type RouteWakeActivities,
  type TurnActivities,
  type TurnFailKind,
  type TurnPauseReason,
  type TurnWakeOrigin,
  turnFailedWriteKey,
} from "./handle-message/turn-activities.js";
import {
  isTurnControlUpdateId,
  parseTurnControlArgs,
  rejectTurnControl,
  TURN_CONTROL_INVALID,
  type TurnControlAnswer,
  type TurnControlState,
  type TurnControlSupersededBy,
  turnControlUpdate,
} from "./handle-message/turn-control.js";
import {
  abandonAnswer,
  decideAtSafePoint,
  supersededByEnd,
} from "./handle-message/turn-controls.js";
import { turnInterruptSignal } from "./handle-message/turn-interrupt.js";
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
const { interruptTurn } = proxyActivities<TurnActivities>(TURN_ACTIVITY_OPTIONS.interruptTurn);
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
  | { kind: "interrupting"; turnId: string }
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

/** What `turnControlsQuery` returns: the pending actions, and whether the run takes more. */
export type TurnControlsView = Pick<TurnControlState, "pending" | "accepting">;

export const turnControlsQuery = defineQuery<TurnControlsView>("turnControls");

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
 * reply persisted. `interrupted`: `interruptTurn` stopped the turn, which
 * kept its transcript (`interrupted`) or had no user row and failed
 * `released`. `superseded`: another writer settled the turn first, so this
 * run wrote no exit. `failed`: this run's exit failed the turn with `kind`.
 */
export type TurnWorkflowResult =
  | {
      status: "skipped";
      reason: "none" | "deferred" | "settled" | "cooldown" | "conversation_not_found";
    }
  | { status: "completed"; turnId: string; replyMessageId: string }
  | { status: "interrupted"; turnId: string; stop: "interrupted" | "released" }
  | { status: "superseded"; turnId: string }
  | { status: "failed"; kind: TurnFailKind };

/**
 * The body's end: a result, the exit to run with a kind, an abandon's exit,
 * or the interrupt's exit at the generation `decide` read.
 */
type Ended =
  | { kind: "result"; result: TurnWorkflowResult }
  | { kind: "fail"; failKind: TurnFailKind }
  | { kind: "abandoned" }
  | { kind: "interrupt"; turnId: string; generation: number };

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
  controls: Controls;
  /** The generation `pauseTurn` is pausing the turn at while it runs, else null. */
  pausing: number | null;
  /**
   * `turnInterrupt` signals received, and the count when the run last read
   * `loadTurnFlags`, set before each read: `signalled > seen` is a signal
   * no read has answered.
   */
  interrupts: { signalled: number; seen: number };
}

/** An accepted control, answered once: its handler returns what `answer` resolves. */
interface PendingControl {
  answered: Promise<TurnControlAnswer>;
  answer: (answer: TurnControlAnswer) => void;
}

/** The run's controls: each action's pending request, and whether the validator takes more. */
interface Controls {
  resumeNow: PendingControl | null;
  abandon: PendingControl | null;
  /** False once the run has answered its requests before a continue-as-new or its return. */
  accepting: boolean;
}

/** What `rejectTurnControl` decides from. */
function controlState(run: Run): TurnControlState {
  return {
    phase: run.phase,
    pending: {
      resumeNow: run.controls.resumeNow !== null,
      abandon: run.controls.abandon !== null,
    },
    pausing: run.pausing,
    accepting: run.controls.accepting,
  };
}

function hasPending(controls: Controls): boolean {
  return controls.resumeNow !== null || controls.abandon !== null;
}

/** Answer the pending request of `action`, if any. */
function answer(run: Run, action: "resumeNow" | "abandon", answered: TurnControlAnswer): void {
  const pending = run.controls[action];
  if (pending === null) return;
  run.controls[action] = null;
  pending.answer(answered);
  log.info("turn: control answered", {
    conversationId: run.conversationId,
    turnId: run.turnId,
    action,
    answer: answered.kind,
  });
}

/** Answer every pending request `superseded { by }`. */
function supersedePending(run: Run, by: TurnControlSupersededBy): void {
  answer(run, "resumeNow", { kind: "superseded", by });
  answer(run, "abandon", { kind: "superseded", by });
}

/**
 * The `turnControl` handler. The validator refuses an argument list, or an
 * update id, outside the contract with `TURN_CONTROL_INVALID`, echoing none
 * of it: history records an accepted update's id, and the SDK puts it on the
 * handler's log lines. A request inside the contract is refused with
 * `rejectTurnControl`'s reason as the failure's type; a rejected update
 * leaves nothing in history. The handler records the request and returns its
 * answer once the run gives it.
 */
function handleControls(run: Run): void {
  setHandler(
    turnControlUpdate,
    async (request) => {
      const { promise, resolve } = Promise.withResolvers<TurnControlAnswer>();
      const pending: PendingControl = { answered: promise, answer: resolve };
      match(request)
        .with({ action: "resume_now" }, () => {
          run.controls.resumeNow = pending;
        })
        .with({ action: "abandon" }, () => {
          run.controls.abandon = pending;
        })
        .exhaustive();
      log.info("turn: control accepted", {
        conversationId: run.conversationId,
        turnId: run.turnId,
        action: request.action,
      });
      return pending.answered;
    },
    {
      validator: (...args: ReadonlyArray<unknown>) => {
        const request = parseTurnControlArgs(args);
        const updateId = currentUpdateInfo()?.id;
        const rejection =
          request === null || updateId === undefined || !isTurnControlUpdateId(updateId)
            ? TURN_CONTROL_INVALID
            : rejectTurnControl(controlState(run), request);
        if (rejection !== null) {
          throw ApplicationFailure.create({
            type: rejection,
            message: rejection,
            nonRetryable: true,
          });
        }
      },
    },
  );
}

/**
 * Stop accepting controls, answering what is still pending `superseded { by }`,
 * and wait for every handler to return: before a return or a continue-as-new.
 */
async function closeControls(run: Run, by: TurnControlSupersededBy): Promise<void> {
  run.controls.accepting = false;
  supersedePending(run, by);
  await CancellationScope.nonCancellable(() => condition(allHandlersFinished));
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

/**
 * `decide` at a safe point: a terminal turn ends the run with no write, a
 * pending abandon fails it `operator`, a recorded interrupt stops it;
 * otherwise the run goes on.
 */
type Decision = { kind: "go_on"; generation: number } | { kind: "ended"; ended: Ended };

/** A step run under `stoppable`: its value, or the abandon that ended it. */
type Abandonable<T> = { kind: "ran"; value: T } | { kind: "abandoned" };

/** An interruptible step run under `stoppable`: also the confirmed interrupt that cancelled it. */
type Stoppable<T> = Abandonable<T> | { kind: "interrupted" };

/** The abandon's end: Fail with `operator`, then the abandon's answer. */
const ABANDONED: Ended = { kind: "abandoned" };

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
    controls: { resumeNow: null, abandon: null, accepting: true },
    pausing: null,
    interrupts: { signalled: 0, seen: 0 },
  };
  setHandler(turnInterruptSignal, () => {
    run.interrupts.signalled++;
  });
  setHandler(turnStateQuery, () => ({ ...run.phase }));
  setHandler(turnControlsQuery, () => {
    const { pending, accepting } = controlState(run);
    return { pending, accepting };
  });
  handleControls(run);

  let ended: Ended;
  try {
    ended = await (carried === null ? admitAndPrepare(run) : runCarried(run, carried));
  } catch (error) {
    if (isCancellation(error)) {
      await cancelExit(run);
      run.phase = { kind: "done", outcome: "failed" };
      await closeControls(run, "failed");
      throw error;
    }
    ended = { kind: "fail", failKind: failKindOf(error) };
  }
  const result = await match(ended)
    .returnType<Promise<TurnWorkflowResult>>()
    .with({ kind: "result" }, async (r) => r.result)
    .with({ kind: "fail" }, async ({ failKind }) => (await exit(run, failKind)).result)
    .with({ kind: "abandoned" }, async () => {
      const exited = await exit(run, "operator");
      answer(run, "abandon", abandonAnswer(exited.written));
      return exited.result;
    })
    .with({ kind: "interrupt" }, (stop) => interruptExit(run, stop))
    .exhaustive();
  run.phase = { kind: "done", outcome: result.status };
  await closeControls(run, supersededByEnd(result.status));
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

/** The iteration `next` names; null for `prepareTurn`. */
function iterationOf(next: TurnNext): number | null {
  return match(next)
    .returnType<number | null>()
    .with({ step: "prepare" }, () => null)
    .with({ step: "iteration" }, ({ iteration }) => iteration)
    .exhaustive();
}

/** A step that ends the run. */
function endedStep(ended: Ended): Step {
  return { kind: "ended", ended };
}

/** `decide` at a safe point outside a pause. */
async function decide(run: Run, turnId: string): Promise<Decision> {
  run.interrupts.seen = run.interrupts.signalled;
  const flags = await loadTurnFlags({ turnId });
  // Only this run pauses its turn, and it resumes a pause before it goes on:
  // a turn read `paused` here has activities that read it not runnable.
  const decision = decideAtSafePoint({
    status: flags.status,
    abandonPending: run.controls.abandon !== null,
    interruptRequested: flags.interruptRequested,
  });
  return match(decision)
    .returnType<Decision>()
    .with({ kind: "go_on" }, () => ({ kind: "go_on", generation: flags.generation }))
    .with({ kind: "abandon" }, () => ({ kind: "ended", ended: ABANDONED }))
    .with({ kind: "interrupt" }, () => ({
      kind: "ended",
      ended: takeInterrupt(run, turnId, flags.generation),
    }))
    .with({ kind: "terminal" }, () => {
      log.info("turn: settled by another writer", {
        conversationId: run.conversationId,
        turnId,
        status: flags.status,
      });
      return { kind: "ended", ended: superseded(turnId) };
    })
    .exhaustive();
}

/**
 * A decision that takes the interrupt: the phase turns `interrupting`, whose
 * validator takes no control, and the pending controls are answered
 * `superseded { by: "interrupt" }`, all before the run's next await.
 */
function takeInterrupt(run: Run, turnId: string, generation: number): Ended {
  log.info("turn: interrupt taken", { conversationId: run.conversationId, turnId, generation });
  run.phase = { kind: "interrupting", turnId };
  supersedePending(run, "interrupt");
  return { kind: "interrupt", turnId, generation };
}

/**
 * `decide` after an iteration whose `llmIteration` ran no step of the loop:
 * it read the request or a larger lease. A terminal turn, an abandon or the
 * interrupt ends the run; a held turn with none of them is a bug, since
 * nothing clears a request, and fails it `internal`.
 */
async function decideAfterStop(
  run: Run,
  at: { turnId: string; iteration: number },
  verdict: "stale" | "interrupted",
): Promise<Ended> {
  const decided = await decide(run, at.turnId);
  return match(decided)
    .returnType<Ended>()
    .with({ kind: "ended" }, ({ ended }) => ended)
    .with({ kind: "go_on" }, () => {
      log.error(`turn: iteration ${verdict} on an open turn`, {
        conversationId: run.conversationId,
        turnId: at.turnId,
        iteration: at.iteration,
      });
      return { kind: "fail", failKind: "internal" };
    })
    .exhaustive();
}

/**
 * Run one step in a scope of its own, which a pending abandon cancels and,
 * for an `interruptible` step, a confirmed interrupt; the watchers' scope
 * ends with the step. An abandon pending when the step ends, by a
 * cancellation or a failure of the step or with its value, ends it
 * `abandoned`. A cancellation after a confirmed interrupt ends it
 * `interrupted`; a value it returns anyway is its value. The workflow's own
 * cancellation, and an error that is neither a cancellation nor an
 * activity's failure, are rethrown.
 */
async function stoppable<T>(
  run: Run,
  call: () => Promise<T>,
  interruptible: null,
): Promise<Abandonable<T>>;
async function stoppable<T>(
  run: Run,
  call: () => Promise<T>,
  interruptible: { turnId: string } | null,
): Promise<Stoppable<T>>;
async function stoppable<T>(
  run: Run,
  call: () => Promise<T>,
  interruptible: { turnId: string } | null,
): Promise<Stoppable<T>> {
  const step = new CancellationScope();
  const watch = new CancellationScope();
  let confirmed = false;
  const watching = watch
    .run(async () => {
      const abandoned = condition(() => run.controls.abandon !== null);
      await (interruptible === null
        ? abandoned
        : Promise.race([
            abandoned,
            confirmInterrupt(run, interruptible.turnId).then(() => {
              confirmed = true;
            }),
          ]));
      step.cancel();
    })
    .then(undefined, (error: unknown) => {
      if (!isCancellation(error)) throw error;
    });
  try {
    const value = await step.run(call);
    return run.controls.abandon === null ? { kind: "ran", value } : { kind: "abandoned" };
  } catch (error) {
    const stepEnded = isCancellation(error) || error instanceof ActivityFailure;
    if (stepEnded && !nativelyCancelled()) {
      if (run.controls.abandon !== null) return { kind: "abandoned" };
      if (confirmed && isCancellation(error)) return { kind: "interrupted" };
    }
    throw error;
  } finally {
    watch.cancel();
    await watching;
  }
}

/**
 * Resolves once a read after a `turnInterrupt` signal finds the request
 * recorded. Each read answers every signal counted before it, so a stray or
 * duplicate signal costs one read; a read out of attempts is logged, and the
 * next signal reads again.
 */
async function confirmInterrupt(run: Run, turnId: string): Promise<void> {
  await condition(() => run.interrupts.signalled > run.interrupts.seen);
  run.interrupts.seen = run.interrupts.signalled;
  try {
    const flags = await loadTurnFlags({ turnId });
    if (flags.interruptRequested) return;
  } catch (error) {
    rethrowUnlessActivityFailure(error);
    log.warn("turn: interrupt read out of attempts", {
      conversationId: run.conversationId,
      turnId,
    });
  }
  return confirmInterrupt(run, turnId);
}

/** Whether the workflow itself is cancelled, as against a step's scope. */
function nativelyCancelled(): boolean {
  return CancellationScope.current().consideredCancelled;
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
    .with({ kind: "ended" }, async ({ ended }) => ended)
    .with({ kind: "go_on" }, async ({ generation }) => {
      const ran = await pausable(
        run,
        held,
        { generation, next: { step: "prepare" }, interruptible: null },
        (g) => prepareTurn({ turnId, generation: g }),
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
 * Run `call` at `generation` under `stoppable`, `interruptible` for an
 * iteration's `llmIteration`; a pausing kind out of attempts pauses the turn
 * and, once resumed, runs it again at the new generation. Any other failure
 * out of attempts ends the run with the exit of its kind; a cancellation, or
 * an error that isn't an activity's failure, is rethrown.
 *
 * A confirmed interrupt's cancellation runs `call` once more at the same
 * generation, not interruptible, and its value is the call's: `llmIteration`
 * returns a verdict its attempt stored before the cancel landed, and
 * `interrupted` for a row it left `open` or `interrupted`, each before any
 * provider call, since the turn carries the request.
 */
async function pausable<T>(
  run: Run,
  held: HeldTurn,
  at: { generation: number; next: TurnNext; interruptible: { turnId: string } | null },
  call: (generation: number) => Promise<T>,
): Promise<Pausable<T>> {
  const { generation, next, interruptible } = at;
  run.phase = phaseOf(held.turnId, next);
  const ran = await stoppable(run, () => call(generation), interruptible).catch(
    (error: unknown) => ({ kind: "failed", failKind: failKindOf(error) }) as const,
  );
  return match(ran)
    .returnType<Promise<Pausable<T>>>()
    .with({ kind: "ran" }, async ({ value }) => ({ kind: "ran", value, generation }))
    .with({ kind: "abandoned" }, async () => ({ kind: "ended", ended: ABANDONED }))
    .with({ kind: "interrupted" }, () => {
      log.info("turn: interrupted step read again", {
        conversationId: run.conversationId,
        turnId: held.turnId,
        iteration: iterationOf(next),
        generation,
      });
      return pausable(run, held, { generation, next, interruptible: null }, call);
    })
    .with({ kind: "failed" }, async ({ failKind }) => {
      if (!isPausing(failKind)) return { kind: "ended", ended: { kind: "fail", failKind } };
      return pauseAndRetry(run, held, { ...at, reason: failKind }, call);
    })
    .exhaustive();
}

/** A pausing failure of `pausable`'s call: the pause, then the call again once resumed. */
async function pauseAndRetry<T>(
  run: Run,
  held: HeldTurn,
  failure: {
    generation: number;
    next: TurnNext;
    interruptible: { turnId: string } | null;
    reason: TurnPauseReason;
  },
  call: (generation: number) => Promise<T>,
): Promise<Pausable<T>> {
  const { next, interruptible } = failure;
  const paused = await pause(run, held, failure);
  return match(paused)
    .returnType<Promise<Pausable<T>>>()
    .with({ kind: "ended" }, async ({ ended }) => ({ kind: "ended", ended }))
    .with({ kind: "resumed" }, async (resumed) => {
      // An abandon accepted while `resumeTurn` ran: the turn is open again.
      if (run.controls.abandon !== null) return { kind: "ended", ended: ABANDONED };
      const info = workflowInfo();
      const position = {
        continueAsNewSuggested: info.continueAsNewSuggested,
        historyLength: info.historyLength,
        progressed: true,
      };
      if (shouldContinueAsNew(position, run.limits.historyLimit)) {
        return continueTurnAsNew(run, held, resumed.generation, next);
      }
      return pausable(run, held, { generation: resumed.generation, next, interruptible }, call);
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
      run.pausing = pausing.generation;
      const paused = await pauseTurn({
        conversationId,
        turnId,
        reason,
        generation: pausing.generation,
      }).finally(() => {
        run.pausing = null;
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
            iteration: iterationOf(next),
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
 * A paused turn's wake: `loadTurnFlags`, then {@link actPaused} on what it
 * read.
 */
async function waitPaused(run: Run, paused: PausedPhase): Promise<PauseEnd> {
  run.interrupts.seen = run.interrupts.signalled;
  const flags = await loadTurnFlags({ turnId: paused.turnId });
  return actPaused(run, paused, flags);
}

/**
 * `decidePaused` on the turn as read, then its decision. A terminal turn
 * ends the run superseded; the deadline fails it with the reason,
 * superseding the pending controls; an abandon fails it `operator`,
 * superseding a pending `resume_now`; a recorded interrupt stops it,
 * superseding a pending `resume_now`; a pending `resume_now` or a due timer
 * resumes it, answering the `resume_now` `resumed`, unless `resumeTurn`
 * finds a request recorded since the read, when the decision is taken again
 * with the request, so a deadline or an abandon accepted meanwhile still
 * comes first; otherwise the run sleeps to the timer or the deadline, or
 * until a control or a `turnInterrupt` signal no read has answered arrives,
 * and wakes again.
 */
async function actPaused(
  run: Run,
  paused: PausedPhase,
  flags: { status: TurnStatusValue; interruptRequested: boolean; generation: number },
): Promise<PauseEnd> {
  const { conversationId } = run;
  const { turnId, generation, reason, resumeAt, deadline } = paused;
  const decision = decidePaused({
    status: flags.status,
    now: Date.now(),
    resumeAt,
    deadline,
    pending: controlState(run).pending,
    interruptRequested: flags.interruptRequested,
  });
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
      supersedePending(run, "deadline");
      return { kind: "ended", ended: { kind: "fail", failKind: reason } };
    })
    .with({ kind: "abandon" }, async () => {
      log.info("turn: abandoned while paused", { conversationId, turnId, generation });
      answer(run, "resumeNow", { kind: "superseded", by: "abandon" });
      return { kind: "ended", ended: ABANDONED };
    })
    .with({ kind: "interrupt" }, async () => ({
      kind: "ended",
      ended: takeInterrupt(run, turnId, flags.generation),
    }))
    .with({ kind: "sleep" }, async ({ ms }) => {
      await condition(
        () => hasPending(run.controls) || run.interrupts.signalled > run.interrupts.seen,
        ms,
      );
      return waitPaused(run, paused);
    })
    .with({ kind: "resume" }, async ({ by }) => {
      const resumed = await resumeTurn({ conversationId, turnId, generation });
      return (
        match(resumed)
          .returnType<Promise<PauseEnd>>()
          .with({ kind: "resumed" }, async () => {
            log.info("turn: resumed", { conversationId, turnId, generation, by });
            answer(run, "resumeNow", { kind: "resumed" });
            return { kind: "resumed", generation };
          })
          // A request committed after this wake's read: the turn stays paused at this generation.
          // With the request, the decision takes no resume and no sleep.
          .with({ kind: "interrupt_requested" }, () =>
            actPaused(run, paused, { status: "paused", interruptRequested: true, generation }),
          )
          .with({ kind: "stale" }, async (stale) => ({
            kind: "ended",
            ended: staleTransition(run, turnId, "resumeTurn", stale),
          }))
          .exhaustive()
      );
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
    .with("completed", "interrupted", "failed", () => {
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

/**
 * Continue as new with the turn's position. Its callers reach it with no
 * control pending, straight after `decide` or after a resume answered its
 * `resume_now`, with no await between; the run stops accepting controls and
 * every handler finishes first.
 */
async function continueTurnAsNew(
  run: Run,
  held: HeldTurn,
  generation: number,
  next: TurnNext,
): Promise<never> {
  run.controls.accepting = false;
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
    const stopped = match(await decide(run, turnId))
      .returnType<Ended | null>()
      .with({ kind: "ended" }, ({ ended }) => ended)
      .with({ kind: "go_on" }, (decided) => {
        generation = decided.generation;
        return null;
      })
      .exhaustive();
    if (stopped !== null) return stopped;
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
  const ran = await pausable(
    run,
    held,
    {
      generation: startGeneration,
      next: { step: "iteration", iteration },
      interruptible: { turnId },
    },
    (g) => llmIteration({ turnId, generation: g, iteration }),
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
  // `stale`: a larger lease, or a closing stream key, holds the iteration.
  // Neither an iteration nor a provider failure: `decide` reads the turn.
  if (!iterated.ok) return endedStep(await decideAfterStop(run, { turnId, iteration }, "stale"));
  return match(iterated.value)
    .returnType<Promise<Step>>()
    .with({ kind: "interrupted" }, async () =>
      endedStep(await decideAfterStop(run, { turnId, iteration }, "interrupted")),
    )
    .with({ kind: "continue" }, async () => ({ kind: "next" }))
    .with({ kind: "final" }, { kind: "truncated" }, async () => ({ kind: "end" }))
    .with({ kind: "degrade" }, async ({ reason }) => ({ kind: "degrade", reason, generation }))
    .with({ kind: "turn_failed" }, async () => ({ kind: "ended", ended: superseded(turnId) }))
    .with({ kind: "tools" }, async ({ calls }) => {
      const ran = await runCalls(run, { turnId, generation, iteration }, calls);
      return match(ran)
        .returnType<Promise<Step>>()
        .with({ kind: "ended" }, async ({ ended }) => endedStep(ended))
        .with({ kind: "ran" }, () => closeIteration(run, { turnId, iteration }))
        .exhaustive();
    })
    .exhaustive();
}

/** After a tool round: `decide`, then `completeIteration` under `stoppable`. */
async function closeIteration(run: Run, at: { turnId: string; iteration: number }): Promise<Step> {
  const { turnId, iteration } = at;
  const decided = await decide(run, turnId);
  return match(decided)
    .returnType<Promise<Step>>()
    .with({ kind: "ended" }, async ({ ended }) => ({ kind: "ended", ended }))
    .with({ kind: "go_on" }, async ({ generation }) => {
      run.phase = { kind: "closing", turnId, iteration, step: "complete" };
      const closed = await stoppable(
        run,
        () => completeIteration({ turnId, generation, iteration }),
        null,
      );
      return match(closed)
        .returnType<Step>()
        .with({ kind: "abandoned" }, () => ({ kind: "ended", ended: ABANDONED }))
        .with({ kind: "ran", value: { kind: "continue" } }, () => ({ kind: "next" }))
        .with({ kind: "ran", value: { kind: "degrade" } }, ({ value }) => ({
          kind: "degrade",
          reason: value.reason,
          generation,
        }))
        .with({ kind: "ran", value: { kind: "turn_failed" } }, () => ({
          kind: "ended",
          ended: superseded(turnId),
        }))
        .exhaustive();
    })
    .exhaustive();
}

/**
 * Every call of an iteration, group by group: `decide` before each group,
 * whose end leaves the rest of the calls to the exit; then consecutive
 * parallel-safe calls at once, each through the proxy of its retry class,
 * each group under `stoppable`. A position whose activity runs out of
 * attempts is left to `completeIteration`, which reads it from the rows; a
 * cancellation of a call is rethrown, so an abandon ends the group
 * `abandoned`.
 */
async function runCalls(
  run: Run,
  at: { turnId: string; generation: number; iteration: number },
  calls: ReadonlyArray<IterationCall>,
): Promise<{ kind: "ran" } | { kind: "ended"; ended: Ended }> {
  let settled = 0;
  for (const group of planCallGroups(calls, MAX_PARALLEL_CALLS)) {
    const decided = await decide(run, at.turnId);
    if (isMatching({ kind: "ended" }, decided)) return decided;
    run.phase = { kind: "tools", ...at, running: group.length, settled };
    const ran = await stoppable(
      run,
      async () => {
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
        return null;
      },
      null,
    );
    if (isMatching({ kind: "abandoned" }, ran)) return { kind: "ended", ended: ABANDONED };
    settled += group.length;
  }
  return { kind: "ran" };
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
  const replied = await stoppable(run, () => degradedReply({ turnId, generation, reason }), null);
  return match(replied)
    .returnType<Promise<Ended>>()
    .with({ kind: "abandoned" }, async () => ABANDONED)
    .with({ kind: "ran" }, () => finish(run, turnId, reason))
    .exhaustive();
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

/**
 * `finishStream(failed)` or `finishStream(stopped)` for the admitted turn;
 * running out of attempts is logged and the exit goes on.
 */
async function closeStream(run: Run, ending: "failed" | "stopped"): Promise<void> {
  const { turnId } = run;
  if (turnId === null) return;
  try {
    await finishStream({ turnId, ending });
  } catch (error) {
    rethrowUnlessActivityFailure(error);
    log.warn("turn: stream close out of attempts; the exit goes on", {
      conversationId: run.conversationId,
      turnId,
      ending,
    });
  }
}

/**
 * A cancellation of the workflow during an exit's stream close, by the
 * native-cancel rule: the pending controls are superseded, the turn fails
 * `cancelled` and the cancellation is rethrown. Any other error is rethrown.
 */
async function cancelDuringClose(run: Run, error: unknown): Promise<never> {
  if (!isCancellation(error)) throw error;
  supersedePending(run, "failed");
  await CancellationScope.nonCancellable(() => writeExit(run, "cancelled"));
  run.phase = { kind: "done", outcome: "failed" };
  await closeControls(run, "failed");
  throw error;
}

/** Fail's verdict at the exit. */
type ExitWritten = FailTurnVerdict | { kind: "conversation_not_found" };

/** Fail's `entered` telemetry, for an arming Fail. */
type Entered = FlowEventOf<"conversation/cooldown/entered">;

/**
 * Fail with `kind`, then the failure notice `exitOwesNotice` gives Fail's
 * verdict, then an armed cooldown's telemetry; Fail's verdict. Its callers
 * run it non-cancellable.
 */
async function writeExit(run: Run, kind: TurnFailKind): Promise<ExitWritten> {
  const { conversationId, executionKey } = run;
  run.phase = { kind: "failing", turnId: run.turnId, failureKind: kind };
  const writeKey = turnFailedWriteKey(executionKey);
  const written = await failTurnAndArm({ conversationId, executionKey, kind, writeKey });
  if (!written.ok) {
    log.warn("turn: conversation not found at the exit", { conversationId, kind });
    return written.error;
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
  return written.value;
}

/**
 * The exit after a failure out of attempts or an abandon, with Fail's
 * verdict. A cancellation of the workflow during its stream close follows
 * the native-cancel rule (`cancelDuringClose`).
 */
async function exit(
  run: Run,
  kind: TurnFailKind,
): Promise<{ result: TurnWorkflowResult; written: ExitWritten }> {
  run.phase = { kind: "failing", turnId: run.turnId, failureKind: kind };
  try {
    await closeStream(run, "failed");
  } catch (error) {
    return cancelDuringClose(run, error);
  }
  const written = await CancellationScope.nonCancellable(() => writeExit(run, kind));
  return { result: { status: "failed", kind }, written };
}

/**
 * The interrupt's exit, in `interrupting`: `finishStream(stopped)`, then
 * `interruptTurn`, non-cancellable and retried without limit. `interrupted`
 * and `released` end the run `interrupted`; `terminal`, another writer's
 * settle, and a conversation gone end it `superseded`. A cancellation of the
 * workflow during the stream close follows the native-cancel rule
 * (`cancelDuringClose`), though a request is recorded; once `interruptTurn`
 * has started, its verdict stands and `runTurn` rethrows the cancellation
 * after it.
 */
async function interruptExit(
  run: Run,
  stop: { turnId: string; generation: number },
): Promise<TurnWorkflowResult> {
  const { conversationId } = run;
  const { turnId, generation } = stop;
  try {
    await closeStream(run, "stopped");
  } catch (error) {
    return cancelDuringClose(run, error);
  }
  const stopped = await CancellationScope.nonCancellable(() =>
    interruptTurn({ conversationId, turnId, generation }),
  );
  if (!stopped.ok) {
    log.warn("turn: conversation not found at the interrupt", { conversationId, turnId });
    return { status: "superseded", turnId };
  }
  return match(stopped.value)
    .returnType<TurnWorkflowResult>()
    .with({ kind: "interrupted" }, { kind: "released" }, ({ kind }) => {
      log.info("turn: interrupted", { conversationId, turnId, generation, stop: kind });
      return { status: "interrupted", turnId, stop: kind };
    })
    .with({ kind: "terminal" }, ({ status }) => {
      log.info("turn: settled by another writer at the interrupt", {
        conversationId,
        turnId,
        status,
      });
      return { status: "superseded", turnId };
    })
    .exhaustive();
}

/**
 * The native cancel's exit: the pending controls are answered `superseded {
 * by: "failed" }`, then an admitted turn fails `cancelled` and gets the
 * notice, its cleanup non-cancellable. Admission is non-cancellable and sets
 * `turnId` before any cancellable step, so a run with none admitted no turn.
 */
async function cancelExit(run: Run): Promise<void> {
  supersedePending(run, "failed");
  if (run.turnId === null) return;
  await CancellationScope.nonCancellable(async () => {
    run.phase = { kind: "failing", turnId: run.turnId, failureKind: "cancelled" };
    await closeStream(run, "failed");
    await writeExit(run, "cancelled");
  });
}
