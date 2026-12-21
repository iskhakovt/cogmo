import type { Logger } from "pino";
import * as R from "remeda";
import { match } from "ts-pattern";
import { z } from "zod";
import type { Transactor } from "../../db/index.js";
import type { Durable } from "../../inngest/durable.js";
import {
  buildConversationCooldownClearedEvent,
  conversationDegraded,
} from "../../inngest/events.js";
import { agentIterations } from "../../metrics.js";
import type { DeliveryRouter, ReplyRouting, ReplyTarget } from "../../transport/delivery-router.js";
import type { NewReplyDelivery } from "../../transport/store/index.js";
import { calculateElapsedCooldown } from "../cooldown.js";
import { extractGeneratedDocuments, extractGeneratedImages } from "../extract-images.js";
import { reportInTurnViolation } from "../in-turn-violation.js";
import type { AgentLoopResult } from "../loop.js";
import { toStoredMessage } from "../stored-content.js";
import { type HeadView, rowHeads } from "../transcript-head.js";
import { type CompleteTurnDeps, completeTurn } from "../turn/complete-turn.js";
import { mediaSentTo, type StreamOutcome } from "./run-turn-loop.js";

export interface PersistTurnDeps {
  runInTx: Transactor;
  agentStore: CompleteTurnDeps["turnStore"] & CompleteTurnDeps["transcriptStore"];
  transportStore: CompleteTurnDeps["deliveryStore"];
  deliveryRouter: Pick<DeliveryRouter, "resolveReplyTargets">;
  owedEvents: CompleteTurnDeps["owedEvents"];
  relay: CompleteTurnDeps["relay"];
}

export interface PersistTurnArgs {
  conversationId: string;
  runId: string;
  triggerInboundId: string | null;
  snapshot: { profileId: string; model: string };
  /** The turn the reply completes. */
  turnId: string;
  /** The batch's greatest inbound: the cursor the turn's rows are written with. */
  maxInboundId: string;
  result: AgentLoopResult;
  /** The view the turn's requests sent, which its assistant rows' transcript heads record. */
  view: HeadView;
  /** The turn's routing, which resolves the reply's targets. */
  routing: ReplyRouting;
  /** What the turn's stream reached and covered (`close-stream`). */
  stream: StreamOutcome;
  /** The frozen decision that adds a `voice` row per voice-capable target. */
  voiceMode: boolean;
  turnLogger: Logger;
}

/**
 * What `persist-new-messages` settled. `persisted` names the turn's reply row;
 * `clearedCooldownEpoch` is the cooldown epoch the write cleared, if any.
 * `turn_failed`: the turn failed while its run lived, so nothing was written.
 */
export type PersistOutcome =
  | { kind: "persisted"; messageId: string; clearedCooldownEpoch: string | null }
  | { kind: "turn_failed" };

const PersistOutcomeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("persisted"),
    messageId: z.string(),
    clearedCooldownEpoch: z.string().nullable(),
  }),
  z.object({ kind: z.literal("turn_failed") }),
]);

/**
 * Persist the turn's new messages — tool turns and the final assistant — by
 * Complete ({@link completeTurn}): the rows, the turn `completed` with its
 * inbounds `answered`, a `reply_deliveries` row per target and part
 * ({@link planReplyDeliveries}), the probed cooldown cleared where it is still
 * the epoch the turn probed, and the settlement wake owed for rows deferred
 * to the turn, in one transaction. The targets are read first, outside it.
 * A re-run after the commit finds the turn `completed` and returns its
 * reply, writing nothing. Each assistant row
 * carries its transcript head ({@link rowHeads}). A loop whose in-turn head
 * check failed counts `cogmo.prompt.prefix_violations{site: "iteration"}`
 * once, when it writes.
 *
 * Then it emits what the turn settles: a cleared cooldown, and a degraded
 * turn either way (the apology streamed whether or not it persists).
 *
 * Steps, in order: `persist-new-messages`, `emit-cooldown-cleared` (when the
 * write cleared a cooldown), `emit-conversation-degraded` (when the loop
 * degraded).
 */
export async function persistTurn(
  step: Durable,
  deps: PersistTurnDeps,
  args: PersistTurnArgs,
): Promise<PersistOutcome> {
  const { conversationId, snapshot, result, maxInboundId } = args;

  const memo = await step.run("persist-new-messages", async (): Promise<PersistOutcome> => {
    if (result.newMessages.length === 0) {
      throw new Error("persistTurn: the loop returned no messages");
    }
    const targets = await deps.deliveryRouter.resolveReplyTargets(args.routing);
    const completed = await completeTurn(
      {
        runInTx: deps.runInTx,
        turnStore: deps.agentStore,
        transcriptStore: deps.agentStore,
        deliveryStore: deps.transportStore,
        owedEvents: deps.owedEvents,
        relay: deps.relay,
      },
      {
        conversationId,
        turnId: args.turnId,
        deliveries: {
          ownerWorkflowId: args.runId,
          rows: planReplyDeliveries(targets, args),
        },
        reply: () => {
          // Hashed inside the write, so a re-run after the commit hashes nothing.
          const heads = rowHeads(result.requests, result.newMessages, args.view);
          return {
            messages: R.zip(result.newMessages, heads).map(([message, transcriptHead]) => ({
              ...toStoredMessage(message),
              ...(transcriptHead !== null && { transcriptHead }),
            })),
            profileId: snapshot.profileId,
            model: snapshot.model,
            lastInboundMessageId: maxInboundId,
            lastMessageInputTokens: result.usage.inputTokens,
            lastMessageOutputTokens: result.usage.outputTokens,
          };
        },
      },
    );
    // Recorded inside the step, because the bare body re-executes once per
    // remaining boundary, and only for an attempt that ran the loop's result
    // to a verdict: a re-run after the commit reads `already_completed` and
    // records nothing, so no turn is counted twice. The in-turn violation is
    // counted where the turn's rows and heads were written.
    return completed.match(
      (outcome) =>
        match(outcome)
          .returnType<PersistOutcome>()
          .with({ kind: "completed" }, ({ replyMessageId, clearedCooldownEpoch }) => {
            agentIterations.record(result.iterations, { model: result.model });
            reportInTurnViolation(result.requests, "iteration", args.turnLogger);
            return { kind: "persisted", messageId: replyMessageId, clearedCooldownEpoch };
          })
          .with({ kind: "already_completed" }, ({ replyMessageId }) => ({
            kind: "persisted",
            messageId: replyMessageId,
            // The attempt that wrote cleared it; its emit is lost with its result.
            clearedCooldownEpoch: null,
          }))
          .exhaustive(),
      (): PersistOutcome => {
        agentIterations.record(result.iterations, { model: result.model });
        return { kind: "turn_failed" };
      },
    );
  });
  const outcome = PersistOutcomeSchema.parse(memo);

  const clearedCooldownEpoch = match(outcome)
    .with({ kind: "persisted" }, ({ clearedCooldownEpoch: epoch }) => epoch)
    .with({ kind: "turn_failed" }, () => null)
    .exhaustive();
  await emitTurnEvents(step, args, clearedCooldownEpoch);
  return outcome;
}

/**
 * A row per target and part. `text`: `owed` while the session lacks any of it:
 * the text when the stream didn't cover the session, or a generated medium its
 * stream handle didn't report sent, which a covered session is owed only when
 * its adapter has a batch `deliver`; else `streamed` for a covered session, or
 * `skipped` (`no_text`) when the reply has neither. `voice`, for a voice-capable target
 * when the turn is in voice mode: `owed`, or `skipped` (`no_text`) when the
 * reply has no text.
 */
function planReplyDeliveries(
  targets: ReadonlyArray<ReplyTarget>,
  { result, stream, voiceMode }: PersistTurnArgs,
): ReadonlyArray<NewReplyDelivery> {
  const hasText = result.text.length > 0;
  const media = [
    ...extractGeneratedImages(result.newMessages),
    ...extractGeneratedDocuments(result.newMessages),
  ].map(({ path }) => path);
  return targets.flatMap(({ sessionId, voice, batch }): NewReplyDelivery[] => {
    const sent = mediaSentTo(stream.mediaSent, sessionId);
    const covered = stream.coveredSessionIds.includes(sessionId);
    // After a covered stream, media reach the session only through a batch `deliver`.
    const owesMedia = (batch || !covered) && media.some((path) => !sent.includes(path));
    const text: NewReplyDelivery =
      owesMedia || (hasText && !covered)
        ? { sessionId, part: "text", status: "owed" }
        : covered
          ? { sessionId, part: "text", status: "streamed" }
          : { sessionId, part: "text", status: "skipped", reason: "no_text" };
    if (!voiceMode || !voice) return [text];
    const spoken: NewReplyDelivery = hasText
      ? { sessionId, part: "voice", status: "owed" }
      : { sessionId, part: "voice", status: "skipped", reason: "no_text" };
    return [text, spoken];
  });
}

async function emitTurnEvents(
  step: Durable,
  args: PersistTurnArgs,
  clearedCooldownEpoch: string | null,
): Promise<void> {
  const { conversationId, result } = args;

  // Half-open success: the cooldown was cleared inside the persist tx.
  // Emit `conversation/cooldown/cleared` as a separate durable step after
  // persist commits, so the event can't fire on a rolled-back tx. The
  // cleared epoch is its `lastErroredAt`, for the elapsed calculation. The
  // bus-dedup `id` keyed on that epoch protects against `sendEvent`'s
  // at-least-once delivery. See design/agent-resilience.md → Telemetry.
  if (clearedCooldownEpoch !== null) {
    await step.sendEvent(
      "emit-cooldown-cleared",
      buildConversationCooldownClearedEvent(
        {
          conversationId,
          clearedBy: "success",
          elapsedCooldownSeconds: calculateElapsedCooldown(clearedCooldownEpoch),
        },
        `cooldown-cleared-${conversationId}-${clearedCooldownEpoch}`,
      ),
    );
  }

  // Emit the degrade signal as a separate durable step after persist, the
  // step shape `conversation/errored` has in `onFailure`: once per step, with
  // at-least-once delivery. Unlike that event this one has no id, so a retry
  // after the send and before the step is recorded delivers a duplicate. A
  // turn that failed before its write emits it too: the apology already
  // streamed to the user.
  // See design/agent-resilience.md → Telemetry.
  if (result.degraded) {
    const degradedSubtype = result.degraded.subtype;
    await step.sendEvent(
      "emit-conversation-degraded",
      conversationDegraded.create({
        conversationId,
        runId: args.runId,
        triggerInboundId: args.triggerInboundId,
        subtype: degradedSubtype,
        reason: result.degraded.reason,
      }),
    );
  }
}
