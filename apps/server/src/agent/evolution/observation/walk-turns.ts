/**
 * One phase's walk through its planned turns (design/observation.md → Slice 1a
 * → One fire, Slice 2a → One fire): discovery and the plan in one step, then
 * one step per turn, oldest first, stopping at the first outcome that isn't a
 * clean move, so a later turn is never applied ahead of an earlier one that
 * can still succeed. A step that failed after its retries, discovery's or a
 * turn's, stops the phase and marks it failed; the turns before it keep their
 * outcomes, and the fire's later phases still run. Pure: the Observer's
 * workflow runs it.
 */

import * as R from "remeda";
import { match } from "ts-pattern";
import type { OpenStatus, OpenTurn, TurnFailure } from "../../store/index.js";
import type { ObservationPhaseValue } from "../../store/schema.js";
import type { ObserverLog, Settled, StepFailure, StepFailureKind } from "./settled.js";
import type { MemoryTurnOutcome, TurnOutcome, TurnSettled } from "./turn-outcome.js";

type OutcomeKind = TurnOutcome["kind"] | MemoryTurnOutcome["kind"];

/** A plan a phase walks: its turns, and how many wait beyond them. */
export interface WalkablePlan {
  turns: ReadonlyArray<OpenTurn>;
  remaining: number;
  /** Seconds until the user's daily budget admits calls again, when it stopped the phase. */
  budgetResumesInSeconds?: number;
}

/** What counting a failed turn's attempt takes: the status and count its plan read. */
export interface TurnAttempt {
  observationId: string;
  from: OpenStatus;
  seen: number;
  failure: TurnFailure;
}

export interface WalkedPhase<P, O> {
  /** The plan, or null when discovery failed after its retries. */
  plan: P | null;
  outcomes: ReadonlyArray<O | TurnSettled>;
  /** Whether a step failed after its retries. */
  failed: boolean;
  /** Turns still `pending` or `extracted` after the walk. */
  remaining: number;
  /** Whether a turn left the plan for good, so that the next fire plans others. */
  progressed: boolean;
  /** Whether the walk stopped at a turn to try again later: a counted failure, or another run's. */
  stalled: boolean;
  /** Turns that may have cost a model call. A step's own retries and repairs are not counted. */
  modelCalls: number;
}

export async function walkTurns<P extends WalkablePlan, O extends { kind: OutcomeKind }>(args: {
  conversationId: string;
  phase: ObservationPhaseValue;
  log: ObserverLog;
  discover: () => Promise<Settled<P>>;
  observe: (turn: OpenTurn) => Promise<Settled<O>>;
  recordAttempt: (attempt: TurnAttempt) => Promise<Settled<TurnSettled>>;
}): Promise<WalkedPhase<P, O>> {
  const { conversationId, phase, log } = args;
  const outcomes: Array<O | TurnSettled> = [];
  const exhausted = (failure: StepFailure) => {
    log.warn("observer: phase failed after retries — continuing without the rest of it", {
      conversationId,
      phase,
      failure,
    });
  };
  const discovered = await args.discover();
  if (!discovered.ok) {
    exhausted(discovered.failure);
    return {
      plan: null,
      outcomes,
      failed: true,
      remaining: 0,
      progressed: false,
      stalled: false,
      modelCalls: 0,
    };
  }
  const plan = discovered.value;
  let failed = false;
  let modelCalls = 0;
  for (const turn of plan.turns) {
    const observed = await args.observe(turn);
    if (!observed.ok) {
      const { failure } = observed;
      if (turn.status === "pending") modelCalls++;
      exhausted(failure);
      failed = true;
      // Guarded on the plan's status and count, so a re-run counts once and a
      // row another run moved since counts nothing.
      if (countsAgainstTurn(failure.kind)) {
        const recorded = await args.recordAttempt({
          observationId: turn.observationId,
          from: turn.status,
          seen: turn.attempts,
          failure: { kind: "exhausted", message: `${failure.step}: ${failure.kind}` },
        });
        if (recorded.ok) outcomes.push(recorded.value);
        else exhausted(recorded.failure);
      }
      break;
    }
    outcomes.push(observed.value);
    if (turn.status === "pending" && callsModel(observed.value)) modelCalls++;
    if (!continuesPhase(observed.value.kind)) break;
  }
  const finished = R.sumBy(outcomes, (o) => (finishesTurn(o.kind) ? 1 : 0));
  return {
    plan,
    outcomes,
    failed,
    remaining: plan.remaining + plan.turns.length - finished,
    progressed: finished > 0,
    stalled: outcomes.some((o) => !finishesTurn(o.kind)),
    modelCalls,
  };
}

/**
 * Whether a turn planned as `pending` may have cost a model call. `done`
 * counts: an attempt that applied the turn and lost its result reads so.
 */
function callsModel(outcome: { kind: OutcomeKind; extracted?: true }): boolean {
  return match(outcome.kind)
    .with("applied", "done", "taken", "retryLater", "failed", () => true)
    .with("held", () => outcome.extracted === true)
    .with("skipped", () => false)
    .exhaustive();
}

/**
 * Whether a turn step's failure counts against the turn, so a turn that keeps
 * failing is given up after `MAX_TURN_ATTEMPTS` fires. A provider, Hindsight,
 * a model that doesn't resolve or a lost worker isn't the turn's: the turn
 * stays as it is for a later fire. A step that ran past its timeout on every
 * attempt counts, or a turn that always does would hold the walk for good.
 */
function countsAgainstTurn(kind: StepFailureKind): boolean {
  return match(kind)
    .with("extraction_unavailable", "retain_unavailable", "config", "worker_lost", () => false)
    .with("internal", "timed_out", () => true)
    .exhaustive();
}

/** Whether the walk goes on to the next turn after this one's outcome. */
function continuesPhase(kind: OutcomeKind): boolean {
  return match(kind)
    .with("applied", "held", "skipped", "done", () => true)
    .with("taken", "retryLater", "failed", () => false)
    .exhaustive();
}

/** Whether the turn left the plan for good: everything but a retry or another run's move. */
function finishesTurn(kind: OutcomeKind): boolean {
  return match(kind)
    .with("applied", "held", "skipped", "done", "failed", () => true)
    .with("taken", "retryLater", () => false)
    .exhaustive();
}
