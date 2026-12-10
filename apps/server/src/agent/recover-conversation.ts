/**
 * Auto-repair cooldown writer. Listens for `conversation/errored` and runs
 * Fail as `internal` for the failed run's turn (design/turn-batching.md →
 * States): the turn `failed` with its rows back to `pending`, and the next
 * `cooldown_state` blob, so admission claims nothing until the cooldown
 * elapses. A run whose turn already settled — its reply committed before the
 * failure — arms nothing.
 *
 * Triggered by `handle-message.onFailure` after Inngest retries exhaust
 * (or immediately on a `NonRetriableError`). Bus-level dedup on
 * `id: "errored-${runId}"` ensures one run per `runId` even when both
 * `onFailure` and the worker-death reconcile path emit for the same
 * failed turn (see design/agent-resilience.md → Triggers).
 *
 * Read-modify-write behind the conversation write: reads the prior blob (if
 * any), feeds it to `nextCooldownState` (60s base → 2× → 1h cap), writes the
 * result. The write serializes it with admissions and Completes, and the
 * transactor's retry covers the `40001` that follows.
 *
 * `retries: 0` — one shot per failure event. If this function itself
 * fails mid-run, Inngest's standard alerting catches it; we don't want
 * a recovery cascade.
 */

import { match } from "ts-pattern";
import type { Transactor } from "../db/index.js";
import { inngest } from "../inngest/client.js";
import { type EventPublisher, fromStepTools } from "../inngest/durable.js";
import {
  buildConversationCooldownEnteredEvent,
  conversationErrored,
  deriveCauseClass,
} from "../inngest/events.js";
import { logger } from "../logger.js";
import type { ConversationStore } from "./store/index.js";
import type { TurnStore } from "./store/turns.js";
import { turnExecutionKey } from "./turn/execution-key.js";
import { failTurn } from "./turn/fail-turn.js";

export interface RecoverConversationDeps {
  runInTx: Transactor;
  agentStore: Pick<ConversationStore, "writeCooldownState"> &
    Pick<TurnStore, "lockConversationForTurn" | "failTurn">;
  publisher: EventPublisher;
}

export function createRecoverConversation(deps: RecoverConversationDeps) {
  const { runInTx, agentStore, publisher } = deps;

  return inngest.createFunction(
    {
      id: "recover-conversation",
      triggers: [conversationErrored],
      retries: 0,
      concurrency: { limit: 1, key: "event.data.conversationId" },
    },
    async ({ event, step }) => {
      // Two distinct `causeClass` concepts live in this function:
      //   - `event.data.causeClass` (renamed `providerCauseClass` here)
      //     is the upstream provider error class — "BadRequestError",
      //     "RateLimitError", etc. Forwarded into the warn log so the
      //     evolution failure-reflector can bucket by upstream class.
      //   - The new `conversation/cooldown/entered.causeClass` is the
      //     design's failure taxonomy — "A" | "B" | "invariant" | "bug"
      //     — computed via `deriveCauseClass(errorClass)`.
      // Two different namings on purpose, but the destructure rename
      // avoids the shadow confusion at the emit site below.
      const {
        conversationId,
        runId,
        errorClass,
        causeClass: providerCauseClass,
        errorMessage,
      } = event.data;

      const failed = await step.run("write-cooldown", async () => {
        // Captured outside the transaction so a 40001 retry inside the
        // transactor reuses the same anchor for `lastErroredAt`.
        const now = new Date();
        const outcome = await failTurn(
          { runInTx, turnStore: agentStore, conversationStore: agentStore },
          { conversationId, executionKey: turnExecutionKey(runId), now },
        );
        // A step returns JSON: the Result as a tagged object.
        return outcome.match(
          (value) => ({ ok: true as const, value }),
          (error) => ({ ok: false as const, error }),
        );
      });

      return match(failed)
        .with({ ok: false, error: { kind: "conversation_not_found" } }, () => {
          logger.warn(
            { conversationId, errorClass, errorMessage },
            "recover-conversation: conversation not found",
          );
          return { status: "skipped", reason: "conversation_not_found" } as const;
        })
        .with({ ok: true, value: { kind: "settled" } }, ({ value }) => {
          // The turn completed (its reply committed before the failure) or a
          // report already failed it: no cooldown, nothing to announce.
          logger.warn(
            { conversationId, runId, errorClass, turnStatus: value.status },
            "recover-conversation: the run's turn already settled; cooldown not armed",
          );
          return { status: "skipped", reason: "turn_settled" } as const;
        })
        .with({ ok: true, value: { kind: "armed" } }, async ({ value: { state } }) => {
          // Telemetry — emit AFTER the write step succeeds so the event
          // can't fire on a rolled-back tx. Separate step so the explicit
          // bus-dedup `id` (`cooldown-entered-${runId}`) is the only thing
          // protecting against double-emit on outer-retry of this function;
          // `retries: 0` makes that protection load-bearing only when a
          // second emitter for the same failed run lands (none today, but
          // the helper bakes the id in so future ones can't drift).
          // See design/agent-resilience.md → Telemetry.
          await fromStepTools(step, publisher).sendEvent(
            "emit-cooldown-entered",
            buildConversationCooldownEnteredEvent({
              conversationId,
              runId,
              lastErroredAt: state.lastErroredAt,
              cooldownSeconds: state.cooldownSeconds,
              consecutiveFailures: state.consecutiveFailures,
              causeClass: deriveCauseClass(errorClass),
            }),
          );

          logger.warn(
            {
              conversationId,
              errorClass,
              causeClass: providerCauseClass,
              errorMessage,
              cooldownSeconds: state.cooldownSeconds,
              consecutiveFailures: state.consecutiveFailures,
            },
            "recover-conversation: cooldown armed",
          );
          return {
            status: "cooldown_armed",
            cooldownSeconds: state.cooldownSeconds,
            consecutiveFailures: state.consecutiveFailures,
          } as const;
        })
        .exhaustive();
    },
  );
}
