import type { Logger } from "pino";
import type { EventPublisher } from "../../inngest/durable.js";
import { responseReady } from "../../inngest/events.js";
import { replyAnnounceFailures } from "../../metrics.js";
import { isPublishRefused } from "../../temporal/publisher.js";
import { loggableError } from "../../util/loggable-error.js";
import { withRetry } from "../../util/with-retry.js";

export type AnnounceOutcome = { kind: "announced" } | { kind: "unannounced" };

/**
 * Four attempts, backing off 250 ms doubling to 2 s with jitter, no retry
 * started past 10 s. The budget bounds the retries, not an attempt: a send
 * lasts as long as its engine's client lets it. The turn's lane holds the
 * conversation's next turn meanwhile.
 */
const ANNOUNCE_RETRY = {
  retries: 3,
  minTimeoutMs: 250,
  maxTimeoutMs: 2_000,
  maxRetryTimeMs: 10_000,
};

/** A failed attempt's log fields: `withRetry` logs an error's message by default. */
function loggedFields(error: Error): Record<string, unknown> {
  return { ...loggableError(error) };
}

/** The id of a reply's `response/ready`, the same on every send and every re-arm. */
export function responseReadyId(messageId: string): string {
  return `response-ready-${messageId}`;
}

/**
 * Publish `response/ready` for a persisted, delivered reply, as
 * `response-ready-<messageId>`: Inngest's copy first, then the dispatcher's.
 * The id makes a resend land once on both engines. A transport failure is
 * retried within `ANNOUNCE_RETRY`; once that is spent the announcement is
 * unconfirmed, logged and counted as `unreachable`: at worst this reply arms no
 * idle timer, and the next reply arms a new one. A contract refusal is a bug in
 * the emitter that no retry clears: it is logged and counted as `refused`, for
 * the operator. The reply is delivered either way, so the turn completes.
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
          id: responseReadyId(messageId),
        }),
      {
        ...ANNOUNCE_RETRY,
        context: "response/ready",
        describeError: loggedFields,
        shouldRetry: (err) => !isPublishRefused(err),
      },
    );
    return { kind: "announced" };
  } catch (err) {
    if (isPublishRefused(err)) {
      turnLogger.error(
        { err: loggableError(err), conversationId, messageId },
        "response/ready refused by the publisher; this reply arms no idle timer",
      );
      replyAnnounceFailures.add(1, { reason: "refused" });
    } else {
      turnLogger.error(
        { err: loggableError(err), conversationId, messageId },
        "response/ready unconfirmed; this reply may arm no idle timer",
      );
      replyAnnounceFailures.add(1, { reason: "unreachable" });
    }
    return { kind: "unannounced" };
  }
}
