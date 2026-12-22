import { calculateElapsedCooldown, cooldownClearedEventId } from "../../agent/cooldown.js";
import type { CooldownState } from "../../agent/store/schema.js";
import { logger } from "../../logger.js";
import type { EventPublisher } from "../../temporal/event-publisher.js";
import {
  buildConversationCooldownClearedEvent,
  type CooldownClearedBy,
} from "../../temporal/events.js";
import { loggableError } from "../../util/loggable-error.js";

/**
 * Telemetry for the three transport clear-trigger sites (`/repair`,
 * `setProfile`, `profiles.update` w/ `clearCooldownForConversation`).
 * Each site (a) loads the conversation's prior `cooldown_state` inside
 * `runInTx`, (b) writes the clear, (c) calls this helper AFTER the tx
 * commits. Skipping the emit when `priorState` is null mirrors the
 * tx's `clearCooldown !== null` gate — only emit when a clear
 * actually happened.
 *
 * The `id` is keyed on `(conversationId, lastErroredAt)`, the specific
 * cooldown being cleared, so a caller-side retry (e.g. a Telegram command
 * retried by the user) sends the same event. See design/agent-resilience.md → Telemetry.
 *
 * A failed send is logged, not thrown: the clear has committed, so the
 * caller's command succeeded.
 */
export async function emitCooldownClearedIfAny(
  publisher: EventPublisher,
  priorState: CooldownState | null,
  conversationId: string,
  clearedBy: CooldownClearedBy,
): Promise<void> {
  if (priorState === null) return;
  const event = buildConversationCooldownClearedEvent(
    {
      conversationId,
      clearedBy,
      elapsedCooldownSeconds: calculateElapsedCooldown(priorState.lastErroredAt),
    },
    cooldownClearedEventId(conversationId, priorState.lastErroredAt),
  );
  try {
    await publisher.send(event);
  } catch (error) {
    logger.warn(
      { conversationId, clearedBy, err: loggableError(error) },
      "cooldown cleared, but its telemetry event was not sent",
    );
  }
}
