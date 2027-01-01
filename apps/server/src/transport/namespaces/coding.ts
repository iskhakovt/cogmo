import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { approvePlan } from "../../agent/coding/approve-plan.js";
import { cancelOwnCodingTask } from "../../agent/coding/cancel-coding-task.js";
import type { CodingStore } from "../../agent/coding/store/index.js";
import type { TaskOwnerError } from "../../agent/coding/task-owner.js";
import type { CodingTaskCancelReason } from "../../agent/coding/types.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import type { TransportError } from "../transport-error.js";
import type { TransportContext } from "./context.js";

/**
 * A coding plan's buttons. Each method resolves who tapped and passes that on
 * with the task; `agent/coding/` decides. An unknown tapper, or one who isn't
 * the task's owner, is `identity_rejected`. Returns `sandbox_disabled` when
 * the sandbox module isn't initialized (parallels `repos`).
 */
export interface CodingNamespace {
  /** Approve the task's plan (`approvePlan`). A second tap is `task_already_approved`. */
  approvePlan(
    taskId: string,
    tapperPlatformHandle: string,
  ): Promise<Result<{ taskId: string }, TransportError>>;
  /** Cancel the task with the supplied reason; `task_already_terminal` once it has ended. */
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
  const { channelId, runInTx, transportStore, codingStore } = deps;

  /** The coding use cases' deps, and who tapped. */
  async function begin(tapperPlatformHandle: string) {
    if (!codingStore) return err({ code: "sandbox_disabled" as const });
    const tapper = await runInTx((tx) =>
      transportStore.resolveUser(tx, channelId, tapperPlatformHandle),
    );
    if (!tapper) return err({ code: "identity_rejected" as const });
    return ok({ coding: { ...deps, codingStore }, userId: tapper.userId });
  }

  return {
    async approvePlan(taskId, tapperPlatformHandle) {
      const begun = await begin(tapperPlatformHandle);
      if (begun.isErr()) return err(begun.error);
      const { coding, userId } = begun.value;
      const approved = await approvePlan(coding, { taskId, userId });
      return approved
        .map(() => ({ taskId }))
        .mapErr((error) =>
          match(error)
            .returnType<TransportError>()
            .with({ kind: "already_approved" }, () => ({ code: "task_already_approved", taskId }))
            .with({ kind: "not_pending" }, ({ status }) => ({
              code: "task_not_pending_approval",
              taskId,
              status,
            }))
            .otherwise((refused) => ownerErrorOf(taskId, refused)),
        );
    },
    async cancelTask(taskId, tapperPlatformHandle, reason) {
      const begun = await begin(tapperPlatformHandle);
      if (begun.isErr()) return err(begun.error);
      const { coding, userId } = begun.value;
      const cancelled = await cancelOwnCodingTask(coding, { taskId, userId, reason });
      return cancelled
        .map(() => ({ taskId }))
        .mapErr((error) =>
          match(error)
            .returnType<TransportError>()
            .with({ kind: "already_terminal" }, ({ status }) => ({
              code: "task_already_terminal",
              taskId,
              status,
            }))
            .otherwise((refused) => ownerErrorOf(taskId, refused)),
        );
    },
  };
}

function ownerErrorOf(taskId: string, error: TaskOwnerError): TransportError {
  return match(error)
    .returnType<TransportError>()
    .with({ kind: "not_found" }, () => ({ code: "task_not_found", taskId }))
    .with({ kind: "no_owner" }, () => ({ code: "operation_not_permitted" }))
    .with({ kind: "not_owner" }, () => ({ code: "identity_rejected" }))
    .exhaustive();
}
