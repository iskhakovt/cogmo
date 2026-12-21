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
import { match } from "ts-pattern";
import type { EventPublisher } from "../../inngest/durable.js";
import { logger } from "../../logger.js";
import { resultActivity } from "../../temporal/activity.js";
import { heartbeating } from "../../temporal/heartbeat.js";
import type { TransportStore } from "../../transport/store/index.js";
import { announceReply } from "./announce-reply.js";
import { type CompleteIterationDeps, completeIteration } from "./complete-iteration.js";
import { type DegradedReplyDeps, degradedReply } from "./degraded-reply.js";
import { type DeliverOwedReplyDeps, deliverOwedReply } from "./deliver-owed-reply.js";
import { type FailDeliveryDeps, failDelivery } from "./fail-delivery.js";
import { type FinishStreamDeps, finishStream } from "./finish-stream.js";
import { type LlmIterationDeps, llmIteration } from "./llm-iteration.js";
import { type LoadTurnFlagsDeps, loadTurnFlags } from "./load-turn-flags.js";
import { type NotifyTurnDeps, notifyInCooldown, notifyTurnFailure } from "./notify-turn.js";
import { type PersistTurnRowsDeps, persistTurnRows } from "./persist-turn-rows.js";
import { type PrepareTurnDeps, prepareTurn } from "./prepare-turn.js";
import { type ResolveReplyTargetsDeps, resolveReplyTargets } from "./resolve-reply-targets.js";
import { type ToolCallDeps, toolCall } from "./tool-call.js";
import type {
  AdmitTurnArgs,
  AdmitTurnVerdict,
  ConversationNotFound,
  FailTurnAndArmArgs,
  FailTurnVerdict,
  PersistTurnArgs,
  PersistTurnVerdict,
  PrepareTurnArgs,
  TurnActivities,
} from "./turn-activities.js";

/** The heartbeat interval of the turn's long activities (design/turn-workflow.md → Activities → Heartbeats). */
const TURN_HEARTBEAT_INTERVAL = { intervalMs: 5_000 } as const;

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
  transportStore: Pick<TransportStore, "listOwedReplyDeliveries">;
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
  PersistTurnRowsDeps &
  DeliverOwedReplyDeps &
  FailDeliveryDeps &
  LoadTurnFlagsDeps &
  NotifyTurnDeps &
  TurnActivityEdges;

/**
 * The turn workflow's activities, by the names `TurnActivities` fixes.
 *
 * @public wired by boot (turn step 5b)
 */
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
  const failAndArm = resultActivity(deps.failTurn, { conversation_not_found: "outcome" });

  return {
    admitTurn,
    notifyInCooldown: (args) => notifyInCooldown(deps, args),
    notifyTurnFailure: (args) => notifyTurnFailure(deps, args),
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
    failTurnAndArm: failAndArm,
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

/**
 * Complete, then the reply's delivery rows still `owed`, in the order the
 * workflow delivers them: on a replay of a committed Complete too, so a retry
 * after a lost result still delivers what the first attempt owed.
 */
async function persistTurn(
  deps: TurnActivityDeps,
  args: PersistTurnArgs,
): Promise<PersistTurnVerdict> {
  const persisted = await persistTurnRows(deps, args);
  return match(persisted)
    .returnType<Promise<PersistTurnVerdict>>()
    .with({ kind: "persisted" }, async ({ replyMessageId, clearedCooldownEpoch }) => {
      const owed = await deps.runInTx((tx) =>
        deps.transportStore.listOwedReplyDeliveries(tx, replyMessageId),
      );
      return {
        kind: "persisted",
        replyMessageId,
        clearedCooldownEpoch,
        owedDeliveryIds: owed.map(({ id }) => id),
      };
    })
    .with({ kind: "turn_failed" }, async () => ({ kind: "turn_failed" }))
    .exhaustive();
}
