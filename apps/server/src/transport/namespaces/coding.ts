import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { cancelCodingTask } from "../../agent/coding/cancel-coding-task.js";
import { planGateEmission } from "../../agent/coding/plan-gate.js";
import type { CodingStore } from "../../agent/coding/store/index.js";
import type { CodingTaskCancelReason } from "../../agent/coding/types.js";
import { logger } from "../../logger.js";
import { buildCodingTaskPlanApprovedEvent } from "../../temporal/events.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import { type OwedEventStore, refusedOf } from "../../temporal/store/index.js";
import type { TransportError } from "../transport-error.js";
import type { TransportContext } from "./context.js";

const log = logger.child({ component: "transport.coding" });

/**
 * Plan-approval surface behind the approve / cancel inline keyboard.
 * Each method takes the platform handle of the user who tapped — the
 * implementation resolves it to a userId and rejects with
 * `identity_rejected` if it doesn't match the conversation owner.
 *
 * Returns `sandbox_disabled` when the sandbox module isn't initialized
 * (parallels `repos`).
 */
export interface CodingNamespace {
  /**
   * Stamp `plan_approved_at` with `coding/task/plan-approved` owed in the
   * same transaction. A second tap returns `task_already_approved` and makes
   * no second state change, but records the event again with the stored
   * stamp: it collapses on `plan-approved-<taskId>` in the lane or at the
   * server, and past retention the execute claim, conditional on
   * `awaiting_approval`, drops it. See `planGateEmission`.
   */
  approvePlan(
    taskId: string,
    tapperPlatformHandle: string,
  ): Promise<Result<{ taskId: string }, TransportError>>;
  /** Set status=`cancelled` with the supplied reason. Idempotent on terminal tasks. */
  cancelTask(
    taskId: string,
    tapperPlatformHandle: string,
    reason: CodingTaskCancelReason,
  ): Promise<Result<{ taskId: string }, TransportError>>;
}

export function createCoding(
  deps: TransportContext & {
    codingStore: CodingStore | undefined;
    owedEvents: Pick<OwedEventStore, "record">;
    relay: Pick<OwedEventRelay, "wake">;
  },
): CodingNamespace {
  const { channelId, runInTx, transportStore, agentStore, codingStore, owedEvents, relay } = deps;
  return {
    async approvePlan(taskId, tapperPlatformHandle) {
      if (!codingStore) return err({ code: "sandbox_disabled" as const });
      const identityCheck = await checkTaskOwnership(taskId, tapperPlatformHandle);
      if (identityCheck.isErr()) return err(identityCheck.error);
      const approvedAt = new Date();
      const { result, refused } = await runInTx(async (tx) => {
        const approval = await codingStore.approvePlanIfPending(tx, taskId, approvedAt);
        // `already_approved` owes the event too: `planGateEmission` holds
        // that rule for both callers.
        const emission = planGateEmission(approval, approvedAt);
        if (emission === null) return { result: approval, refused: [] };
        const recorded = await owedEvents.record(tx, [
          buildCodingTaskPlanApprovedEvent({ taskId, approvedAt: emission.approvedAt }),
        ]);
        return { result: approval, refused: refusedOf(recorded) };
      });
      if (refused.length > 0) log.error({ taskId, refused }, "plan-approved refused");
      // After the commit, so the relay finds the owed trigger.
      void relay.wake();
      return (
        match(result)
          .returnType<Result<{ taskId: string }, TransportError>>()
          .with({ kind: "approved" }, () => ok({ taskId }))
          // The toast reads "already approved" whether the event above was
          // the first record or a repeat.
          .with({ kind: "already_approved" }, () => err({ code: "task_already_approved", taskId }))
          .with({ kind: "not_pending" }, ({ status }) =>
            err({ code: "task_not_pending_approval", taskId, status }),
          )
          .with({ kind: "not_found" }, () => err({ code: "task_not_found", taskId }))
          .exhaustive()
      );
    },
    async cancelTask(taskId, tapperPlatformHandle, reason) {
      if (!codingStore) return err({ code: "sandbox_disabled" as const });
      const identityCheck = await checkTaskOwnership(taskId, tapperPlatformHandle);
      if (identityCheck.isErr()) return err(identityCheck.error);
      const cancelled = await cancelCodingTask({ runInTx, codingStore }, { taskId, reason });
      return cancelled
        .map(() => ({ taskId }))
        .mapErr((e) =>
          match(e)
            .returnType<TransportError>()
            .with({ kind: "already_terminal" }, ({ status }) => ({
              code: "task_already_terminal",
              taskId,
              status,
            }))
            .with({ kind: "not_found" }, () => ({ code: "task_not_found", taskId }))
            .exhaustive(),
        );
    },
  };

  /**
   * Strict identity check for task callbacks: the user who tapped the
   * keyboard must own the conversation that triggered the task. Resolves
   * the platform handle to a Cogmo userId via `transportStore.resolveUser`
   * and compares against `coding_tasks.conversation_id →
   * conversations.user_id`.
   *
   * Caveat: in single-user wildcard mode, `resolveUser` returns the same
   * userId for any platform handle — the check degenerates to "is this
   * channel known to Cogmo?". That's fine for personal deployments.
   * Multi-user channels with explicit identities (`auto_created=false`,
   * non-null `platform_handle`) get the strict comparison.
   */
  async function checkTaskOwnership(
    taskId: string,
    tapperPlatformHandle: string,
  ): Promise<Result<void, TransportError>> {
    if (!codingStore) return err({ code: "sandbox_disabled" as const });
    const task = await runInTx((tx) => codingStore.getTask(tx, taskId));
    if (!task) return err({ code: "task_not_found" as const, taskId });
    const taskConversationId = task.conversationId;
    if (!taskConversationId) {
      // Automated triggers (evolution, signal_pipeline) have no
      // conversation owner — there's no Telegram callback path for them
      // either, so this branch is defensive.
      return err({ code: "operation_not_permitted" as const });
    }
    return runInTx(async (tx) => {
      const conv = await agentStore.getConversation(tx, taskConversationId);
      if (!conv) return err({ code: "conversation_not_found" as const });
      const tapper = await transportStore.resolveUser(tx, channelId, tapperPlatformHandle);
      if (!tapper || tapper.userId !== conv.userId) {
        return err({ code: "identity_rejected" as const });
      }
      return ok(undefined);
    });
  }
}
