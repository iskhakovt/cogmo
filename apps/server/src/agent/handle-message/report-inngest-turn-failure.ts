import { match, P } from "ts-pattern";
import type { Durable } from "../../inngest/durable.js";
import { buildConversationErroredEvent } from "../../inngest/events.js";
import { logger } from "../../logger.js";
import type { DeliveryRouter } from "../../transport/delivery-router.js";
import type { TurnStore } from "../store/turns.js";
import { turnExecutionKey } from "../turn/execution-key.js";
import { failureCause } from "../turn-step-runner.js";
import {
  type MarkRejectedAttachmentsDeps,
  markRejectedAttachments,
} from "./mark-rejected-attachments.js";

export interface ReportInngestTurnFailureDeps extends MarkRejectedAttachmentsDeps {
  agentStore: MarkRejectedAttachmentsDeps["agentStore"] & Pick<TurnStore, "findTurnByExecutionKey">;
  deliveryRouter: Pick<DeliveryRouter, "notifyConversation">;
}

export interface InngestTurnFailure {
  conversationId: string;
  triggerInboundId: string | null;
  /** The failed run's id. */
  runId: string;
  /** What Inngest saw; `failureCause` reads the error it wrapped. */
  error: Error;
}

/**
 * `handle-message`'s last-chance handler: retries are exhausted (or the run
 * failed non-retriably). Three responsibilities, ordered durable-first:
 *  1. Emit `conversation/errored` — the durable signal downstream consumers
 *     (recovery, evolution reflector) depend on. Must run even if user
 *     notification fails.
 *  2. On a provider's 400 or 413 to the turn's first request, mark its
 *     attachments rejected, before the user is told to try again.
 *  3. Notify the user — best-effort courtesy, and only when the run's turn
 *     has no reply: a run that fails after its reply committed (delivery,
 *     `response/ready`) left a `completed` turn, and nothing to try again.
 *     Wrapped so a failure in `notifyConversation` (DB outage on session
 *     lookup, etc.) can't propagate up and prevent step (1) from being
 *     recorded.
 * The original turn's `delivery` handle is gone (closure scope of a different
 * run), so sessions are re-resolved via `notifyConversation`.
 *
 * Steps, in order: `emit-conversation-errored`, `mark-rejected-attachments`
 * (on such a refusal), `notify-user`.
 */
export async function reportInngestTurnFailure(
  step: Durable,
  deps: ReportInngestTurnFailureDeps,
  failure: InngestTurnFailure,
): Promise<void> {
  const { conversationId, triggerInboundId, runId, error } = failure;
  const turnLogger = logger.child({ runId, conversationId });
  // `error` is what Inngest saw — typically NonRetriableError, since
  // non-retriable provider errors are rewrapped. The original
  // class (BadRequestError, RateLimitError, etc.) is what `failureCause`
  // returns, with the provider's refusal when there was one. Surface both
  // classes so the evolution failure-reflector can bucket by upstream class
  // rather than every error coalescing to one bucket.
  const { refusal, cause } = failureCause(error);
  const causeClass = cause instanceof Error ? cause.name : null;
  // Dedup with the worker-death reconcile (subscriber on
  // `inngest/function.failed`). Both emit `conversation/errored` via
  // `buildConversationErroredEvent`, which bakes in `id: "errored-${runId}"`:
  // `recover-conversation`'s job id derives from it, so one run serves both
  // paths, and its cooldown write is keyed on it. See
  // `design/agent-resilience.md → Triggers`. The event carries no error
  // message, which can quote the conversation: it is logged in `notify-user`.
  await step.sendEvent(
    "emit-conversation-errored",
    buildConversationErroredEvent({
      conversationId,
      runId,
      triggerInboundId,
      errorClass: error.name,
      causeClass,
    }),
  );
  const executionKey = turnExecutionKey(runId);
  await markRejectedAttachments(step, deps, { conversationId, executionKey, refusal, turnLogger });
  await step.run("notify-user", async () => {
    turnLogger.warn(
      { errorClass: error.name, causeClass, errorMessage: error.message },
      "onFailure: turn failed",
    );
    try {
      const turn = await deps.runInTx((tx) =>
        deps.agentStore.findTurnByExecutionKey(tx, executionKey),
      );
      // A turn failed `internal` still gets the notice: the
      // `recover-conversation` this report triggered can run Fail before this
      // step, and a run has one `onFailure`, so it is this failure's only
      // notice. A completed turn has its reply, and a `rows_deleted` one has
      // nothing left to answer.
      const owesNotice = match(turn)
        .with(undefined, { status: "open" }, () => true)
        .with(
          {
            status: "failed",
            failureKind: P.union(
              "internal",
              "abandoned",
              "bad_request",
              "auth",
              "billing",
              "provider_unavailable",
              "timed_out",
              "cancelled",
              "terminated",
            ),
          },
          () => true,
        )
        .with(
          { status: "failed", failureKind: "rows_deleted" },
          { status: "completed" },
          () => false,
        )
        .exhaustive();
      if (!owesNotice) {
        turnLogger.warn(
          { status: turn?.status },
          "onFailure: the turn has settled; no failure notice",
        );
        return;
      }
      await deps.deliveryRouter.notifyConversation(
        conversationId,
        "I hit an error processing your last message and won't keep retrying. Please try again.",
      );
    } catch (notifyErr) {
      turnLogger.error(
        { err: notifyErr },
        "onFailure: notifyConversation failed, conversation/errored already emitted",
      );
    }
  });
}
