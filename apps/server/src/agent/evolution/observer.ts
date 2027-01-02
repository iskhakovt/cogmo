/**
 * Observer — post-conversation extraction, the sequencing of one fire
 * (design/observation.md → Steps). Sequence per fire:
 *
 *   1. extract corrections from each turn no fire has observed, one step
 *      per turn → steering rules (with optional consolidation when active
 *      rule count crosses threshold); see design/observation.md → Corrections by Turn
 *   2. extract facts from each turn no fire has observed, one step per
 *      turn → stored on the turn's row, then Hindsight (with full network +
 *      compartment + trust tags); see design/observation.md → Memories by Turn
 *   3. drain pending memories for the user → classify each → Hindsight,
 *      withholding a row a `memory`-category rule forbids
 *
 * Steps 1 and 2 follow the steering rules the conversation's profile sees:
 * correction extraction lists the user's instruction rules beside the
 * learned ones, and memory extraction the `memory`-category rules.
 *
 * Observer is the sole writer to Hindsight. The live `memory_retain`
 * tool stages into `pending_memories`; step 3 catches those rows up
 * during the same idle pass.
 *
 * A fire takes a bounded number of turns per phase and, with turns left, asks
 * for a follow-up fire (design/observation.md → Follow-ups).
 *
 * Each step is an `ObserverCalls` call: an activity of `observerWorkflow` on
 * `conversation/idle` or `observer/backlog`, or a direct call under `/reflect`.
 * Calls take and return ids, counts and verdicts, never message text or memory
 * content.
 * The phases are independent: a step that fails after its retries costs its
 * own phase, which reports an empty result (a turn phase: the turns it
 * finished before the failure), and the rest of the fire still runs and
 * records its audit row, which names the failed phases. Pure: the workflow
 * runs it, so it imports types, Remeda, ts-pattern and pure modules only.
 */

import * as R from "remeda";
import { match } from "ts-pattern";
import type { ActivityOutcome } from "../../temporal/activity.js";
import type { EmittedEvent } from "../../temporal/flow/activities.js";
import type { OpenTurn } from "../store/index.js";
import type { ConsolidationResult } from "./consolidate-rules.js";
import type {
  ClassifiedPending,
  DrainPendingResult,
  ObserverFire,
  PendingClassification,
  PendingIdBatch,
} from "./drain-pending-memories.js";
import type {
  EvolutionTrigger,
  FireTurns,
  FollowUpKind,
  ObserverPhase,
  TurnCounts,
} from "./event-schema.js";
import type { ExtractionResult, ExtractionScope } from "./extract-corrections.js";
import type { MemoryExtractionResult } from "./extract-memories.js";
import { addExtractionResults, NO_CORRECTIONS } from "./extraction-result.js";
import type { TurnPlan } from "./observation/discover-turns.js";
import {
  decideFollowUp,
  type FollowUpRun,
  followUpEvent,
  type PhaseStanding,
} from "./observation/follow-up.js";
import type { ObserverLog, Settled, StepFailure } from "./observation/settled.js";
import type { MemoryTurnOutcome, TurnOutcome, TurnSettled } from "./observation/turn-outcome.js";
import {
  type TurnAttempt,
  type WalkablePlan,
  type WalkedPhase,
  walkTurns,
} from "./observation/walk-turns.js";

/** Max pending rows drained per fire; the rest wait for the user's next fire. */
const PENDING_DRAIN_BATCH_SIZE = 100;

/**
 * Turns one fire observes per phase, oldest first; its follow-up takes the
 * next. `/reflect` takes fewer, since the user waits on its reply.
 */
const TURNS_PER_PHASE: Readonly<Record<EvolutionTrigger, number>> = {
  idle: 10,
  manual: 3,
  follow_up: 10,
};

/** The fire's conversation as its steps need it, or why there is no fire. */
export type LoadedFire =
  | { kind: "skipped"; reason: "conversation_not_found" | "profile_not_found" | "private_profile" }
  | {
      kind: "fire";
      fire: ObserverFire;
      /** The profile's extraction model, else its chat model; checked to resolve. */
      model: string;
      /** The conversation's active channels, which scope a new correction. */
      activeChannelTypes: ReadonlyArray<string>;
    };

/** A memories plan, with how many held turns its discovery released. */
export interface MemoryTurnPlan extends TurnPlan {
  released: number;
}

/** What a fire recorded: the payload of its audit row, before the stats the row adds. */
export interface ObserverOutcome {
  corrections: ExtractionResult;
  consolidation: ConsolidationResult | null;
  memories: MemoryExtractionResult;
  drained: DrainPendingResult;
  failedPhases: ObserverPhase[];
  turns: FireTurns;
  followUp: FollowUpKind;
}

/**
 * A call that can fail with an `ObserverStepError`: its value, the error
 * having been thrown typed by its kind (`resultActivity`).
 */
type Converted<T> = ActivityOutcome<T, never>;

/** No Observer error kind is an `outcome`, so a converted call's error side is empty. */
function settledValue<T>(outcome: Converted<T>): T {
  return outcome.ok ? outcome.value : outcome.error;
}

/**
 * The steps of a fire. Each takes and returns serializable ids, counts and
 * verdicts, and is idempotent on the rows it reads, so a retry after its
 * commit changes nothing twice (design/observation.md → Steps).
 */
export interface ObserverCalls {
  /** The conversation, its profile and the model, or why there is no fire. A model that doesn't resolve fails the fire. */
  loadObserverFire(args: { conversationId: string }): Promise<Converted<LoadedFire>>;
  discoverCorrectionTurns(args: { conversationId: string; limit: number }): Promise<TurnPlan>;
  observeCorrectionTurn(args: {
    conversationId: string;
    turn: OpenTurn;
    scope: ExtractionScope;
    activeChannelTypes: ReadonlyArray<string>;
    model: string;
  }): Promise<Converted<TurnOutcome>>;
  recordObservationAttempt(args: TurnAttempt): Promise<TurnSettled>;
  /** Merges nothing for a call an earlier release scheduled, which names no user. */
  consolidateCorrectionRules(args: {
    profileId: string;
    userId?: string;
    model: string;
  }): Promise<Converted<ConsolidationResult>>;
  discoverMemoryTurns(args: { fire: ObserverFire; limit: number }): Promise<MemoryTurnPlan>;
  observeMemoryTurn(args: {
    turn: OpenTurn;
    fire: ObserverFire;
    model: string;
    runId: string;
  }): Promise<Converted<MemoryTurnOutcome>>;
  loadPendingMemoryBatch(args: { fire: ObserverFire; limit: number }): Promise<PendingIdBatch>;
  classifyPendingMemoryBatch(args: {
    fire: ObserverFire;
    model: string;
    ids: ReadonlyArray<string>;
  }): Promise<Converted<PendingClassification>>;
  /** The ids retained: neither a row deleted since, nor one whose custom compartment was. */
  retainPendingMemoryBatch(args: {
    userId: string;
    rows: ReadonlyArray<ClassifiedPending>;
  }): Promise<string[]>;
  deletePendingMemoryBatch(args: { ids: ReadonlyArray<string> }): Promise<void>;
  /**
   * The audit row, one per `runId`: a retry after its commit returns it. A
   * call an earlier release scheduled carries no `runId`, and its retry may
   * insert a second.
   */
  recordObserverEvent(args: {
    runId?: string;
    conversationId: string;
    userId: string;
    profileId: string;
    triggeredBy: EvolutionTrigger;
    outcome: ObserverOutcome;
    durationMs: number;
  }): Promise<{ id: string }>;
}

/** How a fire reaches its steps. */
export interface ObserverSteps {
  /** The calls; one whose failure ends the fire is called directly. */
  calls: ObserverCalls;
  /** A call whose failure after its retries costs only its phase, as a value. */
  settle<T>(
    step: keyof ObserverCalls,
    call: (calls: ObserverCalls) => Promise<T>,
  ): Promise<Settled<T>>;
}

/**
 * Steps over `calls`. `failureOf` reads a call's throw as the failure it
 * ended with after its retries, or rethrows one that is no such failure.
 */
export function observerSteps(
  calls: ObserverCalls,
  failureOf: (step: keyof ObserverCalls, error: unknown) => StepFailure,
): ObserverSteps {
  return {
    calls,
    async settle(step, call) {
      try {
        return { ok: true, value: await call(calls) };
      } catch (error) {
        return { ok: false, failure: failureOf(step, error) };
      }
    },
  };
}

/**
 * Which fire this is: its conversation, what triggered it, how many follow-ups
 * came before it, and the run that extracts. `runId` is the workflow's id, or a
 * fresh uuid per `/reflect`; it is recorded on each stored extraction and keys
 * the audit row, where the workflow adds its execution's id, and the follow-up.
 */
export interface ObserverRun extends FollowUpRun {
  triggeredBy: EvolutionTrigger;
}

export type ObserverResult =
  | {
      status: "skipped";
      /** `nothing_new`: no turn to observe, no held turn released, no staged row, no phase failed. */
      reason: "conversation_not_found" | "profile_not_found" | "private_profile" | "nothing_new";
    }
  | ({ status: "processed"; conversationId: string; eventId: string } & ObserverOutcome);

/** A phase's result, and whether that result is the fallback for a failure. */
interface SettledPhase<T> {
  phase: ObserverPhase;
  result: T;
  failed: boolean;
}

/** A turn phase's result, how many turns it planned, and where it leaves the rest. */
interface TurnPhase<T> extends SettledPhase<T> {
  planned: number;
  counts: TurnCounts;
  standing: PhaseStanding;
}

/** What a walk leaves behind, for the audit row and the follow-up. */
function leftBy(
  walked: WalkedPhase<WalkablePlan, unknown>,
): Pick<TurnPhase<unknown>, "failed" | "planned" | "counts" | "standing"> {
  const { plan, remaining, progressed, stalled, failed, modelCalls } = walked;
  return {
    failed,
    planned: plan?.turns.length ?? 0,
    counts: { remaining: plan === null ? null : remaining, modelCalls },
    standing: {
      remaining,
      progressed,
      stalled,
      failed,
      budgetResumesInSeconds: plan?.budgetResumesInSeconds ?? null,
    },
  };
}

/** A drain that retained and withheld nothing. */
function nothingDrained(
  left: Pick<DrainPendingResult, "deferredToFirstParty" | "unclassified">,
): DrainPendingResult {
  return { drained: 0, byNetwork: {}, withheld: 0, ...left };
}

/** A phase whose step failed after its retries: logged, and reported as `fallback`. */
function failedPhase<T>(
  log: ObserverLog,
  conversationId: string,
  phase: ObserverPhase,
  fallback: T,
  failure: StepFailure,
): SettledPhase<T> {
  log.warn("observer: phase failed after retries — continuing without it", {
    conversationId,
    phase,
    failure,
  });
  return { phase, result: fallback, failed: true };
}

/**
 * The corrections phase: discover and plan the turns, then walk them, one
 * step each (design/observation.md → Corrections by Turn). Discovery is the phase's
 * cursor: a turn's row, written with its rule changes, keeps every later fire
 * from reading it again.
 */
async function observeCorrections(
  steps: ObserverSteps,
  log: ObserverLog,
  args: {
    conversationId: string;
    limit: number;
    scope: ExtractionScope;
    activeChannelTypes: ReadonlyArray<string>;
    model: string;
  },
): Promise<TurnPhase<ExtractionResult>> {
  const { conversationId, limit, scope, activeChannelTypes, model } = args;
  const walked = await walkTurns<TurnPlan, TurnOutcome>({
    conversationId,
    phase: "corrections",
    log,
    discover: () =>
      steps.settle("discoverCorrectionTurns", (c) =>
        c.discoverCorrectionTurns({ conversationId, limit }),
      ),
    observe: (turn) =>
      steps.settle("observeCorrectionTurn", (c) =>
        c
          .observeCorrectionTurn({ conversationId, turn, scope, activeChannelTypes, model })
          .then(settledValue),
      ),
    recordAttempt: (attempt) =>
      steps.settle("recordObservationAttempt", (c) => c.recordObservationAttempt(attempt)),
  });
  const applied = walked.outcomes.filter((o) => o.kind === "applied");
  const counts = R.countBy(walked.outcomes, (o) => o.kind);
  log.info("observer: corrections turns observed", {
    conversationId,
    applied: applied.length,
    skippedNotUserSpeech: walked.plan?.notUserSpeech ?? 0,
    skippedEmpty: counts.skipped ?? 0,
    retried: counts.retryLater ?? 0,
    failed: counts.failed ?? 0,
    taken: counts.taken ?? 0,
    droppedNoEvidence: R.sumBy(applied, (o) => o.droppedNoEvidence),
    remaining: walked.remaining,
  });
  return {
    phase: "corrections",
    ...leftBy(walked),
    result: applied.reduce((sum, o) => addExtractionResults(sum, o.result), NO_CORRECTIONS),
  };
}

/**
 * The memories phase: release the held turns nothing binds any more, discover
 * and plan, then walk the turns, one step each (design/observation.md →
 * Memories by Turn). A turn's facts are stored on its row before they are retained, so a
 * re-run after the extraction committed re-sends them and calls no model.
 */
async function observeMemories(
  steps: ObserverSteps,
  log: ObserverLog,
  args: {
    limit: number;
    fire: ObserverFire;
    model: string;
    runId: string;
  },
): Promise<TurnPhase<MemoryExtractionResult>> {
  const { limit, fire, model, runId } = args;
  const { conversationId } = fire;
  const walked = await walkTurns<MemoryTurnPlan, MemoryTurnOutcome>({
    conversationId,
    phase: "memories",
    log,
    discover: () =>
      steps.settle("discoverMemoryTurns", (c) => c.discoverMemoryTurns({ fire, limit })),
    observe: (turn) =>
      steps.settle("observeMemoryTurn", (c) =>
        c.observeMemoryTurn({ turn, fire, model, runId }).then(settledValue),
      ),
    recordAttempt: (attempt) =>
      steps.settle("recordObservationAttempt", (c) => c.recordObservationAttempt(attempt)),
  });
  const applied = walked.outcomes.filter((o) => o.kind === "applied");
  const counts = R.countBy(walked.outcomes, (o) => o.kind);
  const byNetwork = R.pipe(
    applied.flatMap((o) => Object.entries(o.byNetwork)),
    R.groupBy(([network]) => network),
    R.mapValues((entries) => R.sumBy(entries, ([, n]) => n)),
  );
  const result: MemoryExtractionResult = {
    extracted: R.sum(Object.values(byNetwork)),
    byNetwork,
    skippedForUnseenRules: counts.held ?? 0,
  };
  log.info("observer: memories turns observed", {
    conversationId,
    applied: applied.length,
    extracted: result.extracted,
    held: counts.held ?? 0,
    released: walked.plan?.released ?? 0,
    skippedEmpty: counts.skipped ?? 0,
    retried: counts.retryLater ?? 0,
    failed: counts.failed ?? 0,
    taken: counts.taken ?? 0,
    droppedNoEvidence: R.sumBy(applied, (o) => o.droppedNoEvidence),
    remaining: walked.remaining,
  });
  return {
    phase: "memories",
    // A released row lands in the same plan.
    ...leftBy(walked),
    result,
  };
}

/**
 * The drain: every staged memory write (`pendingMemorySource`), through the
 * classifier prompt, one step each to load the batch's ids, classify, retain
 * and delete. A step that fails for good ends the drain
 * there, and every row it has not deleted stays pending for the next fire;
 * each row is retained under its id as the document id, so re-draining a row
 * whose delete failed replaces its document. `staged` is the batch's size.
 */
async function drainPending(
  steps: ObserverSteps,
  log: ObserverLog,
  args: { fire: ObserverFire; model: string },
): Promise<{ phase: SettledPhase<DrainPendingResult>; staged: number }> {
  const { fire, model } = args;
  const fail = (failure: StepFailure) =>
    failedPhase(
      log,
      fire.conversationId,
      "drain",
      nothingDrained({ deferredToFirstParty: 0, unclassified: 0 }),
      failure,
    );
  const done = (result: DrainPendingResult): SettledPhase<DrainPendingResult> => ({
    phase: "drain",
    result,
    failed: false,
  });

  const loaded = await steps.settle("loadPendingMemoryBatch", (c) =>
    c.loadPendingMemoryBatch({ fire, limit: PENDING_DRAIN_BATCH_SIZE }),
  );
  if (!loaded.ok) return { phase: fail(loaded.failure), staged: 0 };
  const { ids } = loaded.value;
  const staged = ids.length;
  if (staged === 0) {
    return {
      phase: done(
        nothingDrained({
          deferredToFirstParty: loaded.value.deferredToFirstParty,
          unclassified: 0,
        }),
      ),
      staged,
    };
  }

  const classified = await steps.settle("classifyPendingMemoryBatch", (c) =>
    c.classifyPendingMemoryBatch({ fire, model, ids }).then(settledValue),
  );
  if (!classified.ok) return { phase: fail(classified.failure), staged };
  const { classified: rows, withheld, unclassified = 0 } = classified.value;
  const deferredToFirstParty =
    loaded.value.deferredToFirstParty + classified.value.deferredToFirstParty;
  if (rows.length === 0 && withheld.length === 0) {
    return { phase: done(nothingDrained({ deferredToFirstParty, unclassified })), staged };
  }

  // Each row is tagged with the origin recorded when it was staged, so a batch
  // that mixes rows staged by different profiles keeps each one's speaker
  // isolation whichever conversation's fire drains it. A batch that is all
  // withheld has nothing to retain. The delete and the counts take the rows
  // the retain read, and the withheld ones: a classified row it left out is
  // neither deleted nor counted.
  let retainedIds: ReadonlySet<string> = new Set();
  if (rows.length > 0) {
    const retained = await steps.settle("retainPendingMemoryBatch", (c) =>
      c.retainPendingMemoryBatch({ userId: fire.userId, rows }),
    );
    if (!retained.ok) return { phase: fail(retained.failure), staged };
    retainedIds = new Set(retained.value);
  }
  const drained = rows.filter((r) => retainedIds.has(r.id));
  const deleted = await steps.settle("deletePendingMemoryBatch", (c) =>
    c.deletePendingMemoryBatch({ ids: [...drained.map((r) => r.id), ...withheld] }),
  );
  if (!deleted.ok) return { phase: fail(deleted.failure), staged };
  return {
    phase: done({
      drained: drained.length,
      byNetwork: R.countBy(drained, (r) => r.tags.network),
      withheld: withheld.length,
      deferredToFirstParty,
      unclassified,
    }),
    staged,
  };
}

/** The turns left, as a log line says it. */
const FOLLOW_UP_LOG: Readonly<Record<Exclude<FollowUpKind, "none">, string>> = {
  immediate: "observer: turns left — a follow-up reads on",
  delayed: "observer: a phase stopped early — a follow-up reads on after a delay",
  daily_budget: "observer: daily budget spent — a follow-up reads on once it frees",
  chain_budget:
    "observer: chain budget spent — the turns left wait for the next idle fire or a catch-up",
};

function logFollowUp(
  log: ObserverLog,
  kind: FollowUpKind,
  attrs: Record<string, unknown> & { chain: number; delaySeconds: number | null },
): void {
  match(kind)
    .with("none", () => undefined)
    .with("immediate", "delayed", (k) => log.info(FOLLOW_UP_LOG[k], attrs))
    .with("daily_budget", "chain_budget", (k) => log.warn(FOLLOW_UP_LOG[k], attrs))
    .exhaustive();
}

/**
 * One Observer fire. `run.triggeredBy` is `"idle"` on the autonomous path,
 * `"follow_up"` for the fires that read on after it and `"manual"` for
 * `/reflect`, so the `evolution_events` row records the source. `send` emits
 * the follow-up a fire asks for, as its last act.
 */
export async function runObserver(
  run: ObserverRun,
  steps: ObserverSteps,
  send: (event: EmittedEvent) => Promise<void>,
  log: ObserverLog,
): Promise<ObserverResult> {
  const { conversationId, triggeredBy } = run;
  const startedAt = Date.now();

  const loaded = settledValue(await steps.calls.loadObserverFire({ conversationId }));
  if (loaded.kind === "skipped") {
    match(loaded.reason)
      .with("conversation_not_found", () =>
        log.warn("observer: conversation not found", { conversationId }),
      )
      .with("profile_not_found", () => log.warn("observer: profile not found", { conversationId }))
      .with("private_profile", () =>
        log.debug("observer: a private profile's conversation isn't observed", { conversationId }),
      )
      .exhaustive();
    return { status: "skipped", reason: loaded.reason };
  }
  const { fire, model, activeChannelTypes } = loaded;
  const limit = TURNS_PER_PHASE[triggeredBy];

  // Phase 1: corrections, one turn per step, from the turns no fire has
  // observed for corrections.
  const corrections = await observeCorrections(steps, log, {
    conversationId,
    limit,
    scope: fire,
    activeChannelTypes,
    model,
  });

  let consolidation: SettledPhase<ConsolidationResult | null> | null = null;
  if (corrections.result.consolidationNeeded) {
    const consolidated = await steps.settle("consolidateCorrectionRules", (c) =>
      c
        .consolidateCorrectionRules({ profileId: fire.profileId, userId: fire.userId, model })
        .then(settledValue),
    );
    consolidation = consolidated.ok
      ? { phase: "consolidation", result: consolidated.value, failed: false }
      : failedPhase(log, conversationId, "consolidation", null, consolidated.failure);
  }

  // Phase 2: memories, one turn per step, from the turns no fire has
  // observed for memories.
  const memories = await observeMemories(steps, log, {
    limit,
    fire,
    model,
    runId: run.runId,
  });

  // Phase 3: the drain.
  const drain = await drainPending(steps, log, { fire, model });

  // Consolidation that never ran is not a phase that failed.
  const failedPhases = [corrections, consolidation, memories, drain.phase].flatMap((p) =>
    p?.failed === true ? [p.phase] : [],
  );
  const followUp = decideFollowUp(run, [corrections.standing, memories.standing]);
  if (
    corrections.planned === 0 &&
    memories.planned === 0 &&
    drain.staged === 0 &&
    failedPhases.length === 0 &&
    followUp.kind === "none"
  ) {
    log.debug("observer: nothing new to observe", { conversationId });
    return { status: "skipped", reason: "nothing_new" };
  }
  const outcome: ObserverOutcome = {
    corrections: corrections.result,
    consolidation: consolidation?.result ?? null,
    memories: memories.result,
    drained: drain.phase.result,
    failedPhases,
    turns: { corrections: corrections.counts, memories: memories.counts },
    followUp: followUp.kind,
  };

  // The audit row before the follow-up, which counts its calls against the
  // daily budget. Status is implied: only a `processed` fire earns a row.
  const { id: eventId } = await steps.calls.recordObserverEvent({
    runId: run.runId,
    conversationId,
    userId: fire.userId,
    profileId: fire.profileId,
    triggeredBy,
    outcome,
    durationMs: Date.now() - startedAt,
  });

  logFollowUp(log, followUp.kind, {
    conversationId,
    correctionsRemaining: outcome.turns.corrections.remaining,
    memoriesRemaining: outcome.turns.memories.remaining,
    chain: run.chain,
    delaySeconds: "delaySeconds" in followUp ? followUp.delaySeconds : null,
  });
  const event = followUpEvent(run, followUp);
  if (event !== null) await send(event);

  return { status: "processed", conversationId, eventId, ...outcome };
}
