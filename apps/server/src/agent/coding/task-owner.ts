import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transaction } from "../../db/index.js";
import { findPageConversation } from "../conversation/find-page-conversation.js";
import type { AnsweredFrom } from "../question.js";
import type { AgentStore } from "../store/index.js";
import type { CodingStore } from "./store/index.js";

export interface TaskOwnerStores {
  codingStore: Pick<CodingStore, "getTask">;
  agentStore: Pick<AgentStore, "getConversation">;
  answeredFrom: AnsweredFrom;
}

export type TaskOwnerError =
  | { kind: "not_found" }
  /** An automated task, which came from no conversation. */
  | { kind: "no_owner" }
  | { kind: "not_owner" };

/**
 * That `userId` owns the task: the conversation it was delegated from is
 * theirs, and one whose page they may answer from, if that is where they do.
 * Run it in the transaction that writes the decision.
 */
export async function checkTaskOwner(
  tx: Transaction,
  { codingStore, agentStore, answeredFrom }: TaskOwnerStores,
  { taskId, userId }: { taskId: string; userId: string },
): Promise<Result<void, TaskOwnerError>> {
  const task = await codingStore.getTask(tx, taskId);
  if (!task) return err({ kind: "not_found" });
  const { conversationId } = task;
  if (!conversationId) return err({ kind: "no_owner" });
  const theirs = await match(answeredFrom)
    .with("chat", async () => {
      const conversation = await agentStore.getConversation(tx, conversationId);
      return conversation?.userId === userId;
    })
    .with("page", async () =>
      (await findPageConversation({ agentStore }, tx, { conversationId, userId })).isOk(),
    )
    .exhaustive();
  return theirs ? ok(undefined) : err({ kind: "not_owner" });
}
