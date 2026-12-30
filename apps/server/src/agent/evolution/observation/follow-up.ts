/**
 * Whether a fire that ends with turns left asks for another, when, and as
 * which event (design/observation.md → Follow-ups). Pure: the Observer's
 * workflow runs it.
 */

import * as R from "remeda";
import { match } from "ts-pattern";
import type { EmittedEvent } from "../../../temporal/flow/activities.js";
import type { FollowUpKind } from "../event-schema.js";

/** Follow-ups one idle fire, `/reflect` or catch-up starts at most: about 200 turns per phase. */
export const MAX_FOLLOW_UP_CHAIN = 20;

/** How long a follow-up waits after a failure, for whatever failed to recover. */
const FOLLOW_UP_DELAY_SECONDS = 30 * 60;

/** The span over which conversations waiting for one daily budget start again. */
const BUDGET_SPREAD_SECONDS = 30 * 60;

/** Where a turn phase stands at the end of a fire. */
export interface PhaseStanding {
  remaining: number;
  progressed: boolean;
  stalled: boolean;
  failed: boolean;
  /** Seconds until the daily budget admits calls again, or null when it didn't stop the phase. */
  budgetResumesInSeconds: number | null;
}

/** The follow-up a fire asks for. Under `none` and `chain_budget` nothing is sent. */
export type FollowUp =
  | { kind: Extract<FollowUpKind, "none" | "chain_budget" | "immediate"> }
  | { kind: Extract<FollowUpKind, "delayed" | "daily_budget">; delaySeconds: number };

/** The run asking, and how many follow-ups its chain has had. */
export interface FollowUpRun {
  conversationId: string;
  runId: string;
  chain: number;
}

/**
 * The daily budget's wait comes first, since any sooner fire would find it
 * spent, then the wait after a failure, then the turns beyond the cap. A phase
 * that moved no turn starts nothing by itself: the next fire would plan the
 * same ones.
 */
export function decideFollowUp(run: FollowUpRun, phases: ReadonlyArray<PhaseStanding>): FollowUp {
  const wanted = wantedFollowUp(run, phases);
  return wanted.kind !== "none" && run.chain >= MAX_FOLLOW_UP_CHAIN
    ? { kind: "chain_budget" }
    : wanted;
}

function wantedFollowUp(run: FollowUpRun, phases: ReadonlyArray<PhaseStanding>): FollowUp {
  const resumes = phases
    .filter((p) => p.remaining > 0)
    .map((p) => p.budgetResumesInSeconds)
    .filter(R.isNonNull);
  if (resumes.length > 0) {
    return {
      kind: "daily_budget",
      delaySeconds: Math.max(...resumes) + budgetSpread(run.conversationId),
    };
  }
  if (phases.some((p) => p.failed || p.stalled)) {
    return { kind: "delayed", delaySeconds: FOLLOW_UP_DELAY_SECONDS };
  }
  return phases.some((p) => p.remaining > 0 && p.progressed)
    ? { kind: "immediate" }
    : { kind: "none" };
}

/** The follow-up of a fire that failed as a whole, which knows nothing of its phases. */
export function followUpAfterFailure(run: FollowUpRun): FollowUp {
  return run.chain >= MAX_FOLLOW_UP_CHAIN
    ? { kind: "chain_budget" }
    : { kind: "delayed", delaySeconds: FOLLOW_UP_DELAY_SECONDS };
}

/**
 * The follow-up as its event, or null when nothing is sent. One run sends one
 * at most: the id derives from the run's, so a repeated send starts nothing.
 */
export function followUpEvent(run: FollowUpRun, followUp: FollowUp): EmittedEvent | null {
  const { conversationId, runId } = run;
  const chain = run.chain + 1;
  return match(followUp)
    .returnType<EmittedEvent | null>()
    .with({ kind: "none" }, { kind: "chain_budget" }, () => null)
    .with({ kind: "immediate" }, () => backlogEvent({ conversationId, chain, runId }))
    .with({ kind: "delayed" }, { kind: "daily_budget" }, ({ delaySeconds }) =>
      delayedBacklogEvent({ conversationId, chain, runId, delaySeconds }),
    )
    .exhaustive();
}

/** `observer/backlog`, under the id of the run that asked for it. */
export function backlogEvent(args: {
  conversationId: string;
  chain: number;
  runId: string;
}): EmittedEvent {
  return {
    name: "observer/backlog",
    id: `observer-follow-up:${args.runId}`,
    data: { conversationId: args.conversationId, chain: args.chain },
  };
}

/** The event whose function sleeps `delaySeconds` and then sends {@link backlogEvent}. */
export function delayedBacklogEvent(args: {
  conversationId: string;
  chain: number;
  runId: string;
  delaySeconds: number;
}): EmittedEvent {
  return {
    name: "observer/backlog-delayed",
    id: `observer-follow-up-delay:${args.runId}`,
    data: args,
  };
}

/**
 * A conversation's place in the spread, from its id: conversations the budget
 * stopped would otherwise all start in the second it frees, each reading the
 * same count.
 */
function budgetSpread(conversationId: string): number {
  const digits = Number.parseInt(conversationId.replaceAll("-", "").slice(-6), 16);
  return Number.isNaN(digits) ? 0 : digits % BUDGET_SPREAD_SECONDS;
}
