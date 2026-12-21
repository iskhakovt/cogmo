import { StepError } from "inngest";
import type { Logger } from "pino";
import type { Durable } from "../../inngest/durable.js";
import type { TransportStore } from "../../transport/store/index.js";
import type { VoiceBundle } from "../../voice/resolver.js";
import type { AgentLoopResult } from "../loop.js";
import { type DeliverToSessionDeps, deliverToSession } from "./deliver-to-session.js";
import { failDelivery } from "./fail-delivery.js";
import { replyMediaPaths } from "./replay-turn-ending.js";
import { type StreamOutcome, sessionStreams } from "./run-turn-loop.js";

export interface DeliverReplyDeps extends DeliverToSessionDeps {
  transportStore: DeliverToSessionDeps["transportStore"] &
    Pick<TransportStore, "listOwedReplyDeliveries">;
}

export interface DeliverReplyArgs {
  conversationId: string;
  /** The persisted reply, whose `reply_deliveries` rows the steps settle. */
  replyMessageId: string;
  result: AgentLoopResult;
  /** What the stream covered and the media each session's handle sent (`close-stream`). */
  stream: StreamOutcome;
  voiceBundle: VoiceBundle | undefined;
  turnLogger: Logger;
}

/**
 * Deliver the persisted reply through its `owed` `reply_deliveries` rows, one
 * step per row, in row order. A row whose step runs out of attempts settles
 * `failed` and the turn goes on: the transcript holds the reply.
 *
 * Steps, in order: `list-owed-deliveries`, then for the `i`-th owed row
 * `deliver-reply-<i>`, and `fail-delivery-<i>` when that step failed for good.
 */
export async function deliverReply(
  step: Durable,
  deps: DeliverReplyDeps,
  args: DeliverReplyArgs,
): Promise<void> {
  // A step, so the plan is the rows owed when it ran on every invocation,
  // not whichever are still owed when an invocation reads them.
  const owed = await step.run("list-owed-deliveries", async () => {
    const rows = await deps.runInTx((tx) =>
      deps.transportStore.listOwedReplyDeliveries(tx, args.replyMessageId),
    );
    return rows.map(({ id }) => id);
  });

  // The positions `persist-new-messages` planned the rows with.
  const streams = sessionStreams(args.stream, replyMediaPaths({ kept: args.result.newMessages }));
  for (const [index, deliveryId] of owed.entries()) {
    try {
      await step.run(`deliver-reply-${index}`, async () => {
        const delivered = await deliverToSession(deps, {
          deliveryId,
          conversationId: args.conversationId,
          reply: args.result,
          streams,
          voiceBundle: args.voiceBundle,
          turnLogger: args.turnLogger,
        });
        // Nothing reached the chat: fail the attempt, so the step retries.
        if (delivered.isErr()) throw new Error(`reply delivery: ${delivered.error.kind}`);
        return delivered.value;
      });
    } catch (error) {
      // A step out of attempts replays its `StepError` on every later
      // invocation; its row settles once, in its own step.
      if (!(error instanceof StepError)) throw error;
      await step.run(`fail-delivery-${index}`, () =>
        failDelivery(deps, { deliveryId, turnLogger: args.turnLogger }),
      );
    }
  }
}
