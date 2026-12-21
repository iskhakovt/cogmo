/**
 * `recover-conversation` (design/turn-batching.md → After a failure): one job
 * per `conversation/errored`, one at a time per conversation, its job id the
 * event's `errored-<runId>`, so `onFailure` and the worker-death reconcile
 * reporting one run start one job. Its activity runs Fail inside the keyed
 * cooldown write (`turn/fail-turn.ts`), keyed on that event id; the workflow
 * (`recover-conversation.workflow.ts`) emits what an armed cooldown owes.
 */

import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transactor } from "../db/index.js";
import type { CooldownCauseClass } from "../inngest/events.js";
import { logger } from "../logger.js";
import { type ActivityOutcome, resultActivity } from "../temporal/activity.js";
import { defineFunction } from "../temporal/flow/define.js";
import { deriveCauseClass, nextCooldownState } from "./cooldown.js";
import type { ConversationStore } from "./store/index.js";
import type { CooldownState } from "./store/schema.js";
import type { TurnStore } from "./store/turns.js";
import { turnExecutionKey } from "./turn/execution-key.js";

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
  ): Promise<ActivityOutcome<CooldownWrite, FailTurnError>>;
}

export interface RecoverConversationDeps {
  runInTx: Transactor;
  agentStore: Pick<ConversationStore, "writeCooldownState"> &
    Pick<TurnStore, "lockConversationForTurn" | "failTurn" | "findTurnByExecutionKey">;
}

export function createRecoverConversationActivities(
  deps: RecoverConversationDeps,
): RecoverConversationActivities {
  const { runInTx, agentStore } = deps;
  return {
    writeConversationCooldown: resultActivity(
      async ({ conversationId, runId, writeKey, errorClass }: WriteConversationCooldownArgs) => {
        const outcome = await writeErroredRunCooldown(
          { runInTx, turnStore: agentStore, conversationStore: agentStore },
          { conversationId, executionKey: turnExecutionKey(runId), writeKey },
        );
        return outcome.map((value) =>
          match(value)
            .returnType<CooldownWrite>()
            .with({ kind: "settled" }, { kind: "superseded" }, (done) => done)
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
      { conversation_not_found: "outcome" },
    ),
  };
}

/**
 * `armed`: the cooldown this write armed, now or when it first committed;
 * `failedTurn` says whether a turn was open for the run. `settled`: the run's
 * turn had completed or failed, so nothing was written. `superseded`: the
 * write was applied and a later write has since replaced it, so nothing was
 * written.
 */
type FailTurnOutcome =
  | { kind: "armed"; state: CooldownState; failedTurn: boolean }
  | { kind: "settled"; status: "completed" | "failed" }
  | { kind: "superseded" };

type FailTurnError = { kind: "conversation_not_found" };

/** How many superseded write keys a cooldown blob keeps. */
const PRIOR_WRITE_KEYS_CAP = 3;

/**
 * Fail as `internal` inside the keyed cooldown write (design/turn-batching.md
 * → States, After a failure): a reported run's turn `failed` with its rows
 * back to `pending`, and the cooldown armed, in one transaction behind the
 * conversation write. The epoch is the database's `now()`. Its cases:
 *
 * - The blob holds this write's key: the write committed before, and returns
 *   the recorded blob, advancing nothing.
 * - The blob lists this write's key among the writes it absorbed since: a
 *   late attempt of a write already applied, which writes nothing.
 * - An open turn fails and arms; a run that failed before admission has no
 *   turn and arms.
 * - A turn already settled arms nothing and writes nothing: a failure after
 *   the reply committed, or a report under another key for a failed turn.
 *   A retry re-derives the same outcome from the terminal turn.
 */
async function writeErroredRunCooldown(
  deps: {
    runInTx: Transactor;
    turnStore: Pick<TurnStore, "lockConversationForTurn" | "failTurn" | "findTurnByExecutionKey">;
    conversationStore: Pick<ConversationStore, "writeCooldownState">;
  },
  args: { conversationId: string; executionKey: string; writeKey: string },
): Promise<Result<FailTurnOutcome, FailTurnError>> {
  return deps.runInTx(async (tx): Promise<Result<FailTurnOutcome, FailTurnError>> => {
    const locked = await deps.turnStore.lockConversationForTurn(tx, args.conversationId);
    if (locked === undefined) return err({ kind: "conversation_not_found" });
    const recorded = locked.cooldownState;
    if (recorded?.writeKey === args.writeKey) {
      const turn = await deps.turnStore.findTurnByExecutionKey(tx, args.executionKey);
      return ok({ kind: "armed", state: recorded, failedTurn: turn !== undefined });
    }
    if (recorded?.priorWriteKeys?.includes(args.writeKey)) return ok({ kind: "superseded" });
    const arm = async (failedTurn: boolean): Promise<FailTurnOutcome> => {
      const priorWriteKeys = [
        ...(recorded?.writeKey === undefined ? [] : [recorded.writeKey]),
        ...(recorded?.priorWriteKeys ?? []),
      ].slice(0, PRIOR_WRITE_KEYS_CAP);
      const state: CooldownState = {
        ...nextCooldownState(recorded, locked.now),
        writeKey: args.writeKey,
        ...(priorWriteKeys.length > 0 && { priorWriteKeys }),
      };
      await deps.conversationStore.writeCooldownState(tx, args.conversationId, state);
      return { kind: "armed", state, failedTurn };
    };
    const failed = await deps.turnStore.failTurn(tx, locked, args.executionKey, "internal");
    return ok(
      await match(failed)
        .returnType<Promise<FailTurnOutcome>>()
        .with({ kind: "transitioned" }, () => arm(true))
        .with({ kind: "not_found" }, () => arm(false))
        .with({ kind: "stale" }, async ({ turn }) =>
          match(turn)
            .returnType<FailTurnOutcome>()
            .with({ status: "completed" }, { status: "failed" }, ({ status }) => ({
              kind: "settled",
              status,
            }))
            // `stale` reads a turn the guard `status = 'open'` refused.
            .with({ status: "open" }, () => {
              throw new Error(`fail: turn ${turn.id} read stale while open`);
            })
            .exhaustive(),
        )
        .exhaustive(),
    );
  });
}
