/**
 * The chat turn's activities on Temporal (design/turn-workflow.md →
 * Activities): each one's name, argument and result, for `turnWorkflow`, the
 * `route-wake` function, the lane report and the reconciler. Arguments and
 * results hold ids, kinds, counts, positions and statuses only; content is
 * loaded by id. Activity names share one namespace per worker.
 *
 * A result `ActivityOutcome<T, E>` is a use case registered through
 * `resultActivity`: `E` holds the error kinds returned as outcomes, and every
 * other kind of the use case's error union is thrown as an `ApplicationFailure`
 * typed with it, which the workflow reads with `readActivityFailure`.
 *
 * Workflow-safe: Zod, pure helpers and types only, so the workflow bundle
 * imports it.
 */

import { z } from "zod";
import type { ActivityOutcome } from "../../temporal/activity.js";
import type { CooldownCauseClass } from "../../temporal/events.js";
import type { FailureReason } from "../../temporal/flow/types.js";
import type { StageTurnEnded } from "../pipeline/end-stage-turn.js";
import type { StageRunFailed } from "../pipeline/fail-stage-turn.js";
import type {
  TurnDegradeReasonValue,
  TurnFailureKindValue,
  TurnPauseReasonValue,
  TurnStatusValue,
} from "../store/schema.js";
import type { TurnTerminalStatus } from "../store/turns.js";
import type { AnnounceOutcome } from "./announce-reply.js";
import type { CompleteIterationVerdict } from "./complete-iteration.js";
import type { DeliverToSessionOutcome } from "./deliver-to-session.js";
import type { FailDeliveryOutcome } from "./fail-delivery.js";
import type { FinishedStream, FinishStreamEnding } from "./finish-stream.js";
import type { LlmIterationVerdict } from "./llm-iteration.js";
import type { ProviderFailureKind } from "./provider-failure.js";
import type { ReplyTargetParts, SessionStream } from "./reply-deliveries.js";
import type { ReplyTargets } from "./resolve-reply-targets.js";
import type { PreparedTurn } from "./settle-turn-inputs.js";
import type { ToolCallVerdict } from "./tool-call.js";
import type { TurnControlRejection, TurnControlSupersededBy } from "./turn-control.js";

// --- Kinds the workflow reads from failures ---

/** A provider call's failure kinds (`ProviderFailureKind`), which `prepareTurn` and `llmIteration` throw. */
const PROVIDER_FAILURE_KINDS = [
  "provider_unavailable",
  "auth",
  "billing",
  "bad_request",
] as const satisfies ReadonlyArray<ProviderFailureKind>;

/**
 * The detail of a provider failure out of attempts, for `readActivityFailure`:
 * `provider_unavailable` retried, `auth`, `billing` and `bad_request` thrown
 * non-retryable.
 */
export const TurnProviderFailureSchema = z.object({ kind: z.enum(PROVIDER_FAILURE_KINDS) });

/**
 * The kinds Fail writes (the `turns` kind table): every `turn_failure_kind`
 * but `rows_deleted`, which only admission's replay writes, and `released`,
 * which only `interruptTurn` writes, so a failure typed `released` reads as
 * `internal` in the lane report and never meets `chk_turns_released`.
 */
const TURN_FAIL_KINDS = [
  "internal",
  "abandoned",
  "bad_request",
  "auth",
  "billing",
  "provider_unavailable",
  "timed_out",
  "cancelled",
  "terminated",
  "operator",
] as const satisfies ReadonlyArray<TurnFailureKindValue>;

export type TurnFailKind = (typeof TURN_FAIL_KINDS)[number];

/**
 * A Fail kind, for the lane report reading a failure's type as one.
 */
export const TurnFailKindSchema = z.enum(TURN_FAIL_KINDS);

/** The kinds that pause a turn: a provider call of `prepareTurn` or `llmIteration` out of attempts. */
export type TurnPauseReason = TurnPauseReasonValue;

// --- Ids and keys ---

/**
 * The turn workflow's Fail write key: one per turn execution (design/turn-workflow.md → Failure exit).
 */
export function turnFailedWriteKey(executionKey: string): string {
  return `turn-failed:${executionKey}`;
}

/**
 * The lane report's Fail write key for a failed job (design/turn-workflow.md → The lane report).
 */
export function turnReportWriteKey(jobId: string): string {
  return `failed:${jobId}`;
}

/**
 * The `conversation/degraded` id of a turn's degraded reply: one per turn.
 */
export function conversationDegradedEventId(turnId: string): string {
  return `conversation-degraded-${turnId}`;
}

// --- Shared shapes ---

/**
 * What woke a turn, as `turn/wake` carries it and admission reads it: a
 * debounce `window` with its trigger inbound (null for none), a turn's
 * `settlement` naming the settled turn, or a `cooldown_lapse`.
 */
export type TurnWakeOrigin =
  | { origin: "window"; triggerInboundId: string | null }
  | { origin: "settlement"; turnId: string }
  | { origin: "cooldown_lapse" };

/** `conversation_not_found`: the conversation was deleted. An outcome where it can occur. */
export type ConversationNotFound = { kind: "conversation_not_found" };

/**
 * Fail's outcome (design/turn-workflow.md → `turns`, Failure exit).
 * `armed`: the turn failed with an arming kind and the cooldown this write
 * armed, now or when it first committed, with what `conversation/cooldown/entered`
 * carries. `failed`: the turn failed with a kind that arms nothing. Both carry
 * the failed turn's id, on a replay of a committed write too, which is what a
 * caller holding only the execution key passes to `notifyTurnFailure`.
 * `failed` carries what the Fail of a pipeline stage's turn did to its run in
 * `stageRun`, null for a chat turn's.
 * `no_turn`: no turn holds the execution key, so nothing was written.
 * `settled`: the key's turn was already terminal, so nothing was written; its
 * id is for the caller's log line. `superseded`: the write was applied and a
 * later write has since replaced it, so nothing was written and no turn is
 * read: a late attempt beside the attempt that applied it.
 */
export type FailTurnVerdict =
  | {
      kind: "armed";
      turnId: string;
      lastErroredAt: string;
      cooldownSeconds: number;
      consecutiveFailures: number;
      causeClass: CooldownCauseClass;
    }
  | { kind: "failed"; turnId: string; stageRun: StageRunFailed | null }
  | { kind: "no_turn" }
  | { kind: "settled"; turnId: string; status: TurnTerminalStatus }
  | { kind: "superseded" };

// --- route-wake ---

export interface RouteWakeArgs {
  conversationId: string;
  /** The routed `inbound/ready` id, from which the `turn/wake` id derives. */
  wakeEventId: string;
  /** The wake's origin; a window event without one reads as `window`. */
  wake: TurnWakeOrigin;
}

/**
 * How `routeWake` routed the wake (design/turn-workflow.md → Routing a wake).
 * `none`: a window wake authorising no pending row. `deferred`: a held turn
 * took its rows. `notify_paused`: a paused turn took the rows of a wake
 * triggered by a `user` row, which owes the pause notice for the turn at the
 * generation routing read. `interrupt`: the wake asked the held turn to stop,
 * now or on an earlier attempt, which owes the `turnInterrupt` signal to the
 * turn's workflow. `forwarded`: the `turn/wake` is owed.
 */
export type RouteWakeVerdict =
  | { kind: "none" }
  | { kind: "deferred"; turnId: string }
  | { kind: "notify_paused"; turnId: string; generation: number }
  | { kind: "interrupt"; turnId: string /** The turn's workflow id. */; executionKey: string }
  | { kind: "forwarded" };

/**
 * The pause notice, for a `notify_paused` route and for a turn's first pause.
 * The binding re-reads the turn and sends nothing unless it is still `paused`
 * at `generation`.
 */
export interface NotifyPausedArgs {
  conversationId: string;
  turnId: string;
  /** `turns.pauses` as routing read it, or as the first pause left it. */
  generation: number;
}

/**
 * `route-wake`'s activities (design/turn-workflow.md → Routing a wake); the
 * turn workflow also runs `notifyPaused`, on the same worker.
 */
export interface RouteWakeActivities {
  routeWake(args: RouteWakeArgs): Promise<ActivityOutcome<RouteWakeVerdict, ConversationNotFound>>;
  notifyPaused(args: NotifyPausedArgs): Promise<void>;
}

// --- turnWorkflow ---

export interface AdmitTurnArgs {
  conversationId: string;
  /** The turn workflow's id. */
  executionKey: string;
  wake: TurnWakeOrigin;
}

/**
 * Admission's outcome. `admitted`: the turn the admission opened, or the one
 * this execution key opened before, with `admittedAt`, its `turns.created_at`
 * as ISO, the pause clock's origin. `none`: no pending row to answer.
 * `deferred`: a held turn took the rows. `settled`: the key's turn is
 * terminal. `cooldown`: the cooldown is open, `lastErroredAt` its epoch;
 * `notify` is whether the wake owes the in-cooldown notice.
 */
export type AdmitTurnVerdict =
  | { kind: "admitted"; turnId: string; admittedAt: string }
  | { kind: "none" }
  | { kind: "deferred"; turnId: string }
  | { kind: "settled" }
  | { kind: "cooldown"; notify: boolean; lastErroredAt: string };

/**
 * The in-cooldown notice for the cooldown admission found open. The binding
 * re-reads the conversation's cooldown and sends nothing if it has lapsed or
 * its epoch is no longer `lastErroredAt`.
 */
export interface NotifyInCooldownArgs {
  conversationId: string;
  /** The epoch of the cooldown admission found open: `AdmitTurnVerdict.cooldown`'s. */
  lastErroredAt: string;
}

export interface NotifyTurnFailureArgs {
  conversationId: string;
  /**
   * The failed turn: `admitTurn`'s, or the `turnId` of Fail's `armed` or
   * `failed`. Null where no turn was admitted: Fail's `no_turn`, or an exit
   * before admission returned.
   */
  turnId: string | null;
}

export interface PrepareTurnArgs {
  turnId: string;
  /** The turn's pause generation the attempt runs at, `turns.pauses`. */
  generation: number;
}

/** A leased activity's argument: the binding computes the lease, `10 × generation + attempt`. */
interface Leased {
  turnId: string;
  /** The turn's pause generation, `turns.pauses`. */
  generation: number;
}

export interface LlmIterationActivityArgs extends Leased {
  /** The iteration, from 1. */
  iteration: number;
}

export interface ToolCallActivityArgs extends Leased {
  iteration: number;
  /** The call's index among the iteration's `tool_use` blocks. */
  position: number;
}

export interface CompleteIterationActivityArgs extends Leased {
  iteration: number;
}

export interface DegradedReplyActivityArgs extends Leased {
  /** The degrade `llmIteration` or `completeIteration` returned, or `iteration_cap` at the cap. */
  reason: TurnDegradeReasonValue;
}

export interface FinishStreamArgs {
  turnId: string;
  ending: FinishStreamEnding;
}

export interface ResolveReplyTargetsArgs {
  turnId: string;
}

export interface PersistTurnArgs {
  turnId: string;
  /** `resolveReplyTargets`'s targets. */
  targets: ReadonlyArray<ReplyTargetParts>;
  /** `finishStream(complete)`'s sessions. */
  streamed: ReadonlyArray<SessionStream>;
}

/**
 * Complete's outcome. `persisted`: the reply row; the cooldown epoch this
 * call cleared, null on a replay; and the reply's `reply_deliveries` rows
 * still `owed`, which the workflow delivers in order. `stage` is what the
 * Complete of a pipeline stage's turn did to its run, null for a chat turn's.
 * `turn_failed`: the turn failed first, and nothing was written.
 */
export type PersistTurnVerdict =
  | {
      kind: "persisted";
      replyMessageId: string;
      clearedCooldownEpoch: string | null;
      owedDeliveryIds: ReadonlyArray<string>;
      stage: StageTurnEnded | null;
    }
  | { kind: "turn_failed" };

export interface DeliverToSessionActivityArgs {
  deliveryId: string;
  conversationId: string;
  /** The turn whose reply the row delivers; the binding loads the reply from its rows. */
  turnId: string;
  /**
   * `finishStream(complete)`'s sessions: which covered the text and the
   * positions of the media each handle sent. Empty when the stream's report
   * is gone (the reconciler), so every session reads uncovered.
   */
  streams: ReadonlyArray<SessionStream>;
}

export interface FailDeliveryActivityArgs {
  deliveryId: string;
  conversationId: string;
  turnId: string;
}

export interface AnnounceReplyArgs {
  turnId: string;
  conversationId: string;
  replyMessageId: string;
}

export interface LoadTurnFlagsArgs {
  turnId: string;
}

/**
 * What `decide` reads: the turn's status, its pause generation and whether it
 * was asked to stop.
 */
export interface TurnFlags {
  status: TurnStatusValue;
  generation: number;
  /** `interrupt_wake_id` is set. */
  interruptRequested: boolean;
}

export interface PauseTurnArgs {
  conversationId: string;
  turnId: string;
  reason: TurnPauseReason;
  /** `turns.pauses` after this pause: 1 for the turn's first. */
  generation: number;
}

/**
 * Pause's outcome. `paused`: the turn is paused at `generation`, by this
 * call or an earlier attempt of it. `stale`: the guard didn't hold; the
 * turn's status and generation as found.
 */
export type PauseTurnVerdict =
  | { kind: "paused"; generation: number }
  | { kind: "stale"; status: TurnStatusValue; generation: number };

export interface ResumeTurnArgs {
  conversationId: string;
  turnId: string;
  /** The generation of the pause this resume ends. */
  generation: number;
}

/**
 * Resume's outcome. `resumed`: the turn is open at `generation`, by this
 * call or an earlier attempt of it. `interrupt_requested`: the turn is
 * paused at `generation` and carries an interrupt request, so it stays
 * paused for the stop. `stale`: the guard didn't hold; the turn's status and
 * generation as found.
 */
export type ResumeTurnVerdict =
  | { kind: "resumed" }
  | { kind: "interrupt_requested" }
  | { kind: "stale"; status: TurnStatusValue; generation: number };

export interface FailTurnAndArmArgs {
  conversationId: string;
  /** The turn workflow's id. */
  executionKey: string;
  kind: TurnFailKind;
  /** {@link turnFailedWriteKey} of the execution key. */
  writeKey: string;
}

export interface InterruptTurnArgs {
  conversationId: string;
  turnId: string;
  /** The run's generation; the lease uses `turns.pauses` read under the lock. */
  generation: number;
}

/**
 * The interrupt's outcome (design/turn-workflow.md → Busy policy and
 * interrupt). `interrupted`: the turn kept its transcript. `released`: it
 * had no user row and failed `released`. Either by this call or, on a
 * replay, from the committed row. `terminal`: another writer settled the
 * turn first, and nothing was written; a failed `released` turn replays
 * `released`.
 */
export type InterruptTurnVerdict =
  | { kind: "interrupted" }
  | { kind: "released" }
  | { kind: "terminal"; status: "completed" | "failed" };

/**
 * `turnWorkflow`'s activities (design/turn-workflow.md → Activities).
 * A provider failure kind out of attempts reaches the workflow as a failure
 * {@link TurnProviderFailureSchema} reads; a timeout as a `TimeoutFailure`.
 * `llmIteration`'s `stale` reaches only an attempt a larger lease superseded,
 * or one that met the stream key closing; a workflow that reads it runs
 * `decide`.
 */
export interface TurnActivities {
  admitTurn(args: AdmitTurnArgs): Promise<ActivityOutcome<AdmitTurnVerdict, ConversationNotFound>>;
  notifyInCooldown(args: NotifyInCooldownArgs): Promise<void>;
  notifyTurnFailure(args: NotifyTurnFailureArgs): Promise<void>;
  prepareTurn(args: PrepareTurnArgs): Promise<ActivityOutcome<PreparedTurn, never>>;
  llmIteration(
    args: LlmIterationActivityArgs,
  ): Promise<ActivityOutcome<LlmIterationVerdict, { kind: "stale" }>>;
  toolCall(args: ToolCallActivityArgs): Promise<ToolCallVerdict>;
  completeIteration(args: CompleteIterationActivityArgs): Promise<CompleteIterationVerdict>;
  degradedReply(args: DegradedReplyActivityArgs): Promise<void>;
  finishStream(args: FinishStreamArgs): Promise<FinishedStream>;
  resolveReplyTargets(args: ResolveReplyTargetsArgs): Promise<ReplyTargets>;
  persistTurn(args: PersistTurnArgs): Promise<PersistTurnVerdict>;
  /** A send that reaches nothing (`NothingToSend`) is thrown retryable; out of attempts, `failDelivery`. */
  deliverToSession(
    args: DeliverToSessionActivityArgs,
  ): Promise<ActivityOutcome<DeliverToSessionOutcome, never>>;
  failDelivery(args: FailDeliveryActivityArgs): Promise<FailDeliveryOutcome>;
  announceReply(args: AnnounceReplyArgs): Promise<AnnounceOutcome>;
  loadTurnFlags(args: LoadTurnFlagsArgs): Promise<TurnFlags>;
  pauseTurn(args: PauseTurnArgs): Promise<PauseTurnVerdict>;
  resumeTurn(args: ResumeTurnArgs): Promise<ResumeTurnVerdict>;
  failTurnAndArm(
    args: FailTurnAndArmArgs,
  ): Promise<ActivityOutcome<FailTurnVerdict, ConversationNotFound>>;
  interruptTurn(
    args: InterruptTurnArgs,
  ): Promise<ActivityOutcome<InterruptTurnVerdict, ConversationNotFound>>;
}

// --- report-turn-failure ---

export interface ReportTurnFailureArgs {
  /** The failed job's `turn/wake` conversation. */
  conversationId: string;
  /** The failed job's id: the turn workflow's id, so its execution key. */
  jobId: string;
  reason: FailureReason;
  /**
   * The scrubbed failure's type; null for none. The report maps it to a
   * `TurnFailKind` through `TurnFailKindSchema` and reads anything else as
   * `internal`, so the open string reaches no log line and no row.
   */
  failureType: string | null;
}

/**
 * The lane report's activity (design/turn-workflow.md → The lane report): the
 * Fail a report maps its reason to, under {@link turnReportWriteKey}.
 */
export interface TurnReportActivities {
  reportTurnFailure(
    args: ReportTurnFailureArgs,
  ): Promise<ActivityOutcome<FailTurnVerdict, ConversationNotFound>>;
}

// --- turn-reconcile ---

/** A held turn the reconciler found stranded: its owner closed past the grace, or unknown. */
export interface StrandedTurn {
  turnId: string;
  conversationId: string;
  executionKey: string;
}

/** A terminal turn still owing its settlement wake past the grace. */
export interface OwedSettlement {
  turnId: string;
  conversationId: string;
}

/** An `owed` delivery row whose owner workflow closed past the grace. */
export interface OwedDelivery {
  deliveryId: string;
  conversationId: string;
  turnId: string;
}

/** One scan's bound: the most rows a list returns, so one result stays far under the payload limit. */
export interface ReconcileScanArgs {
  limit: number;
}

/**
 * `rewoken`: the wake recorded again, `owed` moved to `redriven`. `stale`: the
 * turn no longer owes it.
 */
export type RewakeSettlementVerdict = { kind: "rewoken" } | { kind: "stale" };

/**
 * The reconciler's activities (design/turn-workflow.md → Stranded work and
 * the reconciler); its delivery re-drive runs `TurnActivities`'
 * `deliverToSession` and `failDelivery`.
 */
export interface TurnReconcileActivities {
  listStrandedTurns(args: ReconcileScanArgs): Promise<{ turns: ReadonlyArray<StrandedTurn> }>;
  /** Fail `abandoned`. */
  abandonTurn(args: StrandedTurn): Promise<ActivityOutcome<FailTurnVerdict, ConversationNotFound>>;
  listOwedSettlements(
    args: ReconcileScanArgs,
  ): Promise<{ settlements: ReadonlyArray<OwedSettlement> }>;
  rewakeSettlement(args: OwedSettlement): Promise<RewakeSettlementVerdict>;
  listOwedDeliveries(args: ReconcileScanArgs): Promise<{ deliveries: ReadonlyArray<OwedDelivery> }>;
}

// --- resume-paused-turn ---

export interface ResumePausedTurnArgs {
  /** The `turn/resume.requested` id, sent as the update id. */
  requestId: string;
  conversationId: string;
  turnId: string;
  /** The paused generation the request resumes. */
  generation: number;
}

/**
 * How the turn's workflow took a `resume_now` (design/turn-workflow.md →
 * Pauses). `resumed`: `decide` resumed the turn. `superseded`: accepted, then
 * `decide` took another exit. `rejected`: the validator refused it.
 * `not_running`: the workflow is closed or unknown.
 */
export type ResumePausedTurnVerdict =
  | { kind: "resumed" }
  | { kind: "superseded"; by: TurnControlSupersededBy }
  | { kind: "rejected"; reason: TurnControlRejection }
  | { kind: "not_running" };

/**
 * `resume-paused-turn`'s activity: `turnControl { resume_now }` sent to the
 * turn's workflow. `unreachable` is thrown retryable, for
 * `readActivityFailure` with `TurnControlUnreachableSchema` out of attempts.
 */
export interface ResumePausedTurnActivities {
  resumePausedTurn(
    args: ResumePausedTurnArgs,
  ): Promise<ActivityOutcome<ResumePausedTurnVerdict, never>>;
}

// --- turn-retention ---

/**
 * One sweep's bounds: rows per transaction, and transactions per path, so
 * one attempt stays far inside its timeout. The rest wait for the next run.
 */
export interface SweepTurnRowsArgs {
  batchSize: number;
  maxBatches: number;
}

/**
 * What a sweep deleted: the terminal turns whose child rows went, the
 * `reply_deliveries` rows it deleted on either path, and how many of those
 * were still `owed`, each a reply lost to its session. The object counts are
 * absent from a result recorded without them: the stray generated objects
 * deleted, the turns kept because a read, a listing or a delete failed or ran
 * out of time, and the turns kept because the run's time for objects was spent.
 */
export interface TurnRetentionSweep {
  turns: number;
  deliveries: number;
  lostDeliveries: number;
  objects?: number;
  objectTurnsFailed?: number;
  objectTurnsWaiting?: number;
}

/** The retention sweep's one activity (design/turn-workflow.md → Retention). */
export interface TurnRetentionActivities {
  sweepTurnRows(args: SweepTurnRowsArgs): Promise<TurnRetentionSweep>;
}
