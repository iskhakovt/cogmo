/**
 * `recover-conversation` (design/turn-batching.md → After a failure): one job
 * per `conversation/errored`, one at a time per conversation, its job id the
 * event's `errored-<runId>`, so `onFailure` and the worker-death reconcile
 * reporting one run start one job. Its activity runs Fail inside the keyed
 * cooldown write (`turn/fail-turn.ts`), keyed on that event id; the workflow
 * (`recover-conversation.workflow.ts`) emits what an armed cooldown owes.
 */

import { match } from "ts-pattern";
import type { Transactor } from "../db/index.js";
import { type CooldownCauseClass, deriveCauseClass } from "../inngest/events.js";
import { logger } from "../logger.js";
import { type ActivityOutcome, resultActivity } from "../temporal/activity.js";
import { defineFunction } from "../temporal/flow/define.js";
import type { ConversationStore } from "./store/index.js";
import type { TurnStore } from "./store/turns.js";
import { turnExecutionKey } from "./turn/execution-key.js";
import { type FailTurnError, type FailTurnOutcome, failTurn } from "./turn/fail-turn.js";

export const recoverConversationFunction = defineFunction({
  id: "recover-conversation",
  trigger: "conversation/errored",
  workflowType: "recoverConversationWorkflow",
  concurrency: { key: (data) => data.conversationId, limit: 1 },
});

export interface WriteConversationCooldownArgs {
  conversationId: string;
  /** The failed `handle-message` run. */
  runId: string;
  /** The `conversation/errored` id, which keys the write. */
  writeKey: string;
  /** The failure's class as the report saw it. */
  errorClass: string;
}

/** The keyed write's outcome; an armed one carries the failure taxonomy's class for telemetry. */
export type CooldownWrite =
  | Exclude<FailTurnOutcome, { kind: "armed" }>
  | (Extract<FailTurnOutcome, { kind: "armed" }> & { causeClass: CooldownCauseClass });

export interface RecoverConversationActivities {
  writeConversationCooldown(
    args: WriteConversationCooldownArgs,
  ): Promise<
    ActivityOutcome<CooldownWrite, Extract<FailTurnError, { kind: "conversation_not_found" }>>
  >;
}

export interface RecoverConversationDeps {
  runInTx: Transactor;
  /** The current attempt's fence for the write (`temporal/attempt-deadline.ts`). */
  attemptDeadline: () => number;
  agentStore: Pick<ConversationStore, "writeCooldownState"> &
    Pick<TurnStore, "lockConversationForTurn" | "failTurn" | "findTurnByExecutionKey">;
}

export function createRecoverConversationActivities(
  deps: RecoverConversationDeps,
): RecoverConversationActivities {
  const { runInTx, agentStore, attemptDeadline } = deps;
  return {
    writeConversationCooldown: resultActivity(
      async ({ conversationId, runId, writeKey, errorClass }: WriteConversationCooldownArgs) => {
        const outcome = await failTurn(
          { runInTx, turnStore: agentStore, conversationStore: agentStore },
          {
            conversationId,
            executionKey: turnExecutionKey(runId),
            writeKey,
            deadline: attemptDeadline(),
          },
        );
        return outcome.map((value) =>
          match(value)
            .returnType<CooldownWrite>()
            .with({ kind: "settled" }, (settled) => settled)
            .with({ kind: "armed" }, (armed) => {
              logger.warn(
                {
                  conversationId,
                  runId,
                  errorClass,
                  cooldownSeconds: armed.state.cooldownSeconds,
                  consecutiveFailures: armed.state.consecutiveFailures,
                },
                "recover-conversation: cooldown armed",
              );
              return { ...armed, causeClass: deriveCauseClass(errorClass) };
            })
            .exhaustive(),
        );
      },
      { conversation_not_found: "outcome", attempt_expired: "retryable" },
    ),
  };
}
