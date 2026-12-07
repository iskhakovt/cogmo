import type { Logger } from "pino";
import type { EventPublisher } from "../../inngest/durable.js";
import { responseReady } from "../../inngest/events.js";
import { replyAnnounceFailures } from "../../metrics.js";
import { isPublishRefused } from "../../temporal/publisher.js";
import { withRetry } from "../../util/with-retry.js";

export type AnnounceOutcome = { kind: "announced" } | { kind: "unannounced" };

/**
 * Four attempts, backing off 250 ms doubling to 2 s with jitter, no retry
 * started past 10 s. The turn's lane holds the conversation's next turn
 * meanwhile, a wait on the order of a slow tool call.
 */
const ANNOUNCE_RETRY = {
  retries: 3,
  minTimeoutMs: 250,
  maxTimeoutMs: 2_000,
  maxRetryTimeMs: 10_000,
};

/**
 * Publish `response/ready` for a persisted, delivered reply, as
 * `response-ready-<messageId>`: Inngest's copy first, then the dispatcher's.
 * The id makes a resend land once on both engines. A transport failure is
 * retried within `ANNOUNCE_RETRY`; once that is spent it costs this reply's
 * idle window only, logged and counted, and the next reply arms a new one. A
 * contract refusal is a bug and throws, failing the turn.
 *
 * Runs inside the `send-response` step.
 */
export async function announceReply(
  deps: { publisher: EventPublisher },
  args: { conversationId: string; messageId: string; turnLogger: Logger },
): Promise<AnnounceOutcome> {
  const { conversationId, messageId, turnLogger } = args;
  try {
    await withRetry(
      () =>
        deps.publisher.send({
          ...responseReady.create({ conversationId, messageId }),
          id: `response-ready-${messageId}`,
        }),
      {
        ...ANNOUNCE_RETRY,
        context: "response/ready",
        shouldRetry: (err) => !isPublishRefused(err),
      },
    );
    return { kind: "announced" };
  } catch (err) {
    if (isPublishRefused(err)) throw err;
    turnLogger.error(
      { err, conversationId, messageId },
      "response/ready not published; this reply arms no idle timer",
    );
    replyAnnounceFailures.add(1);
    return { kind: "unannounced" };
  }
}
