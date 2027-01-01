import { err, ok, type Result } from "neverthrow";
import type { Transaction } from "../../db/index.js";
import type { AgentStore } from "../store/index.js";
import type { CodingStore } from "./store/index.js";

export interface TaskOwnerStores {
  codingStore: Pick<CodingStore, "getTask">;
  agentStore: Pick<AgentStore, "getConversation">;
}

export type TaskOwnerError =
  | { kind: "not_found" }
  /** An automated task, which came from no conversation. */
  | { kind: "no_owner" }
  | { kind: "not_owner" };

/**
 * That `userId` owns the task: the conversation it was delegated from is
 * theirs. Run it in the transaction that writes the decision.
 */
export async function checkTaskOwner(
  tx: Transaction,
  { codingStore, agentStore }: TaskOwnerStores,
  { taskId, userId }: { taskId: string; userId: string },
): Promise<Result<void, TaskOwnerError>> {
  const task = await codingStore.getTask(tx, taskId);
  if (!task) return err({ kind: "not_found" });
  if (!task.conversationId) return err({ kind: "no_owner" });
  const conversation = await agentStore.getConversation(tx, task.conversationId);
  return conversation?.userId === userId ? ok(undefined) : err({ kind: "not_owner" });
}
