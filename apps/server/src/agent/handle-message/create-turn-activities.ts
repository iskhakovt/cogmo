/**
 * The chat turn's activities (design/turn-workflow.md → Activities): each one
 * use case with its deps bound at boot, registered through `resultActivity`
 * where the use case returns a `Result`. A leased activity computes its lease,
 * `10 × generation + attempt`, from the workflow's `generation` and the
 * attempt's number; an activity that takes a signal gets the attempt's
 * cancellation; `prepareTurn`, `llmIteration`, `toolCall` and `degradedReply`
 * heartbeat every 5 s. Arguments and results hold ids, kinds, counts,
 * positions and statuses only: each use case loads its content by id, and an
 * error leaves an activity as its kind.
 */

import { Context } from "@temporalio/activity";
import type { Result } from "neverthrow";
import { logger } from "../../logger.js";
import { resultActivity } from "../../temporal/activity.js";
import { activityKey } from "../../temporal/activity-key.js";
import type { EventPublisher } from "../../temporal/event-publisher.js";
import { heartbeating } from "../../temporal/heartbeat.js";
import { announceReply } from "./announce-reply.js";
import { type CompleteIterationDeps, completeIteration } from "./complete-iteration.js";
import { type DegradedReplyDeps, degradedReply } from "./degraded-reply.js";
import { type DeliverOwedReplyDeps, deliverOwedReply } from "./deliver-owed-reply.js";
import { type FailDeliveryDeps, failDelivery } from "./fail-delivery.js";
import { type FinishStreamDeps, finishStream } from "./finish-stream.js";
import { type InterruptTurnDeps, interruptTurn } from "./interrupt-turn.js";
import { type LlmIterationDeps, llmIteration } from "./llm-iteration.js";
import { type LoadTurnFlagsDeps, loadTurnFlags } from "./load-turn-flags.js";
import { type NotifyTurnDeps, notifyInCooldown, notifyTurnFailure } from "./notify-turn.js";
import { type PauseTurnDeps, pauseTurn } from "./pause-turn.js";
import { type PersistTurnDeps, persistTurn } from "./persist-turn.js";
import { type PrepareTurnDeps, prepareTurn } from "./prepare-turn.js";
import { type ResolveReplyTargetsDeps, resolveReplyTargets } from "./resolve-reply-targets.js";
import { type ResumeTurnDeps, resumeTurn } from "./resume-turn.js";
import { type ToolCallDeps, toolCall } from "./tool-call.js";
import type {
  AdmitTurnArgs,
  AdmitTurnVerdict,
  ConversationNotFound,
  FailTurnAndArmArgs,
  FailTurnVerdict,
  InterruptTurnArgs,
  PrepareTurnArgs,
  TurnActivities,
} from "./turn-activities.js";

/** The heartbeat interval of the turn's long activities (design/turn-workflow.md → Activities → Heartbeats). */
export const TURN_HEARTBEAT_INTERVAL = { intervalMs: 5_000 } as const;

/**
 * The most attempts a leased activity may take: a tenth would reach the next
 * generation's first lease (design/turn-workflow.md → Units).
 */
const MAX_LEASED_ATTEMPTS = 9;

/** The use cases owned outside this module, bound at boot to the contract's shapes. */
export interface TurnActivityEdges {
  /** Admission for the turn workflow (`turn/admit-wake.ts`), as `admitTurn` returns it. */
  admitTurn(args: AdmitTurnArgs): Promise<Result<AdmitTurnVerdict, ConversationNotFound>>;
  /** Fail over the kind (`turn/fail-turn.ts`), as `failTurnAndArm` returns it. */
  failTurn(args: FailTurnAndArmArgs): Promise<Result<FailTurnVerdict, ConversationNotFound>>;
  /** What `announceReply` publishes `response/ready` through. */
  publisher: EventPublisher;
}

/**
 * Every turn use case's deps. An intersection rather than an interface: the
 * use cases pick different methods of the same stores, which an interface
 * can't extend at once.
 */
export type TurnActivityDeps = PrepareTurnDeps &
  LlmIterationDeps &
  ToolCallDeps &
  CompleteIterationDeps &
  DegradedReplyDeps &
  FinishStreamDeps &
  ResolveReplyTargetsDeps &
  PersistTurnDeps &
  DeliverOwedReplyDeps &
  FailDeliveryDeps &
  LoadTurnFlagsDeps &
  NotifyTurnDeps &
  PauseTurnDeps &
  ResumeTurnDeps &
  InterruptTurnDeps &
  TurnActivityEdges;

/** The turn workflow's activities, by the names `TurnActivities` fixes. */
export function createTurnActivities(deps: TurnActivityDeps): TurnActivities {
  const admitTurn = resultActivity(deps.admitTurn, { conversation_not_found: "outcome" });
  const prepare = resultActivity(
    (args: PrepareTurnArgs) => heartbeating(() => prepareTurn(deps, args), TURN_HEARTBEAT_INTERVAL),
    {
      provider_unavailable: "retryable",
      auth: "non_retryable",
      billing: "non_retryable",
      bad_request: "non_retryable",
    },
  );
  const iterate = resultActivity(
    (args: { turnId: string; iteration: number; lease: number }) =>
      heartbeating((signal) => llmIteration(deps, { ...args, signal }), TURN_HEARTBEAT_INTERVAL),
    {
      provider_unavailable: "retryable",
      auth: "non_retryable",
      billing: "non_retryable",
      bad_request: "non_retryable",
      stale: "outcome",
    },
  );
  const deliver = resultActivity(
    (args: Parameters<TurnActivities["deliverToSession"]>[0]) => deliverOwedReply(deps, args),
    { nothing_to_send: "retryable" },
  );
  // The turn's other two exits, as `persistTurn` does after its own.
  const failAndArm = resultActivity(
    async (args: FailTurnAndArmArgs) => {
      const failed = await deps.failTurn(args);
      deps.deliveryRouter.historyChanged(args.conversationId);
      return failed;
    },
    { conversation_not_found: "outcome" },
  );
  const interrupt = resultActivity(
    async (args: InterruptTurnArgs) => {
      const stopped = await interruptTurn(deps, args);
      deps.deliveryRouter.historyChanged(args.conversationId);
      return stopped;
    },
    { conversation_not_found: "outcome" },
  );

  return {
    admitTurn,
    notifyInCooldown: (args) => notifyInCooldown(deps, args, activityKey()),
    notifyTurnFailure: (args) => notifyTurnFailure(deps, args, activityKey()),
    prepareTurn: prepare,
    llmIteration: async ({ turnId, iteration, generation }) =>
      iterate({ turnId, iteration, lease: lease(generation) }),
    toolCall: async ({ turnId, iteration, position, generation }) => {
      const held = lease(generation);
      return heartbeating(
        (signal) => toolCall(deps, { turnId, iteration, position, lease: held, signal }),
        TURN_HEARTBEAT_INTERVAL,
      );
    },
    completeIteration: async ({ turnId, iteration, generation }) =>
      completeIteration(deps, {
        turnId,
        iteration,
        lease: lease(generation),
        signal: Context.current().cancellationSignal,
      }),
    degradedReply: async ({ turnId, reason, generation }) => {
      const held = lease(generation);
      return heartbeating(
        () => degradedReply(deps, { turnId, reason, lease: held }),
        TURN_HEARTBEAT_INTERVAL,
      );
    },
    finishStream: (args) => finishStream(deps, args),
    resolveReplyTargets: (args) => resolveReplyTargets(deps, args),
    persistTurn: (args) => persistTurn(deps, args),
    deliverToSession: deliver,
    failDelivery: ({ deliveryId, conversationId, turnId }) =>
      failDelivery(deps, {
        deliveryId,
        turnLogger: logger.child({ turnId, conversationId, deliveryId }),
      }),
    announceReply: ({ turnId, conversationId, replyMessageId }) =>
      announceReply(deps, {
        conversationId,
        messageId: replyMessageId,
        turnLogger: logger.child({ turnId, conversationId }),
      }),
    loadTurnFlags: (args) => loadTurnFlags(deps, args),
    pauseTurn: (args) => pauseTurn(deps, args),
    resumeTurn: (args) => resumeTurn(deps, args),
    failTurnAndArm: failAndArm,
    interruptTurn: interrupt,
  };
}

/**
 * This attempt's lease on the turn's rows, `10 × generation + attempt`
 * (design/turn-workflow.md → Units). An attempt past the ninth would hold a
 * lease of the next generation: a bug in the activity's retry policy.
 */
function lease(generation: number): number {
  const { attempt } = Context.current().info;
  if (!Number.isSafeInteger(generation) || generation < 0) {
    throw new RangeError(`turn activity: generation ${generation} is no pause count`);
  }
  if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > MAX_LEASED_ATTEMPTS) {
    throw new RangeError(`turn activity: attempt ${attempt} takes no lease`);
  }
  return 10 * generation + attempt;
}
