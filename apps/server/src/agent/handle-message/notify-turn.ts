/**
 * The turn's notices to its conversation (design/turn-workflow.md →
 * Activities): the in-cooldown notice for a wake admission turned away, the
 * pause notice of a paused turn, and the failure notice of a failed turn.
 * Each decides from the rows it reads when it runs. A notice reaches every
 * active session of the conversation (`notifyConversation`); one about a turn
 * also follows the chats that asked, where a system move has taken them
 * (`notifyTurn`). Each is sent once under its `key`, the running activity's
 * own, whatever its attempts. Best-effort: the workflow goes on whether or not
 * a notice reached anyone. Log lines carry ids and kinds only.
 */

import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import type { DeliveryRouter } from "../../transport/delivery-router.js";
import { buildInCooldownReply, isInCooldown } from "../cooldown.js";
import type { AgentStore } from "../store/index.js";
import type { Turn } from "../store/turns.js";
import type {
  NotifyInCooldownArgs,
  NotifyPausedArgs,
  NotifyTurnFailureArgs,
} from "./turn-activities.js";
import { owesFailureNotice } from "./turn-report-kind.js";

export interface NotifyTurnDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "getTurn" | "lockConversationForTurn">;
  deliveryRouter: Pick<DeliveryRouter, "notifyConversation" | "notifyTurn">;
}

/** What a failed turn tells its conversation: the rows wait for the user's next message. */
const TURN_FAILURE_NOTICE =
  "I hit an error processing your last message and won't keep retrying. Please try again.";

/** What a paused turn tells its conversation (design/turn-workflow.md → Pauses). */
const TURN_PAUSED_NOTICE = "I can't reach the model right now; I'll answer when it's back.";

/**
 * The in-cooldown notice, built from the cooldown as it stands when the
 * notice runs, on the database's clock: a cooldown that has lapsed since
 * admission, one whose epoch is no longer the one admission found, or a
 * conversation since deleted, gets nothing.
 */
export async function notifyInCooldown(
  deps: NotifyTurnDeps,
  args: NotifyInCooldownArgs,
  key: string,
): Promise<void> {
  const log = logger.child({ conversationId: args.conversationId });
  const locked = await deps.runInTx((tx) =>
    deps.agentStore.lockConversationForTurn(tx, args.conversationId),
  );
  const cooldown = locked?.cooldownState ?? null;
  if (
    locked === undefined ||
    cooldown === null ||
    cooldown.lastErroredAt !== args.lastErroredAt ||
    !isInCooldown(cooldown, locked.now)
  ) {
    log.info("the cooldown admission found is no longer open; no in-cooldown notice");
    return;
  }
  await deps.deliveryRouter.notifyConversation(
    { kind: "turn", key },
    args.conversationId,
    buildInCooldownReply(cooldown, locked.now),
  );
}

/**
 * The pause notice, sent only while the turn is still `paused` at
 * `generation`: a turn since resumed, paused again, failed or gone gets none.
 * The turn workflow sends it after the first pause, and routing for a
 * `user` wake deferred to a paused turn, each at the generation it read.
 */
export async function notifyPaused(
  deps: NotifyTurnDeps,
  args: NotifyPausedArgs,
  key: string,
): Promise<void> {
  const { conversationId, turnId, generation } = args;
  const turn = await deps.runInTx((tx) => deps.agentStore.getTurn(tx, turnId));
  const paused = match(turn)
    .with({ status: "paused" }, (held) => (held.pauses === generation ? held : null))
    .with(
      undefined,
      { status: "open" },
      { status: "completed" },
      { status: "interrupted" },
      { status: "failed" },
      () => null,
    )
    .exhaustive();
  if (paused === null) {
    logger.info(
      { conversationId, turnId, generation, status: turn?.status, pauses: turn?.pauses },
      "the turn is no longer paused at this generation; no pause notice",
    );
    return;
  }
  await deps.deliveryRouter.notifyTurn(
    { kind: "turn", key },
    { conversationId, inboundIds: [...paused.inboundIds, ...paused.deferredIds] },
    TURN_PAUSED_NOTICE,
  );
}

/**
 * The failure notice (design/turn-workflow.md → `turns`, the kind table): sent
 * for a turn failed with a kind whose own rows wait for the next arrival, and
 * where no turn was admitted. A turn whose rows its settlement wake retries
 * (`abandoned`), one with none left (`rows_deleted`), a pipeline turn, which
 * answers no message, a completed one and one still open get none.
 */
export async function notifyTurnFailure(
  deps: NotifyTurnDeps,
  args: NotifyTurnFailureArgs,
  key: string,
): Promise<void> {
  const { turnId } = args;
  const log = logger.child({ conversationId: args.conversationId, turnId });
  const turn =
    turnId === null ? null : await deps.runInTx((tx) => deps.agentStore.getTurn(tx, turnId));
  if (turn === undefined) throw new Error(`notifyTurnFailure: no turn ${turnId}`);
  if (!turnOwesFailureNotice(turn)) {
    log.info({ status: turn?.status }, "the turn owes no failure notice");
    return;
  }
  await deps.deliveryRouter.notifyTurn(
    { kind: "turn", key },
    { conversationId: args.conversationId, inboundIds: turn?.inboundIds ?? [] },
    TURN_FAILURE_NOTICE,
  );
}

/** No turn owes the notice; a failed chat turn by its kind; a completed or held one none. */
function turnOwesFailureNotice(turn: Turn | null): boolean {
  return match(turn)
    .with(null, () => true)
    .with({ status: "failed" }, ({ batchSource, failureKind }) =>
      match(batchSource)
        .with("user", "scheduled", () => owesFailureNotice(failureKind))
        .with("pipeline", () => false)
        .exhaustive(),
    )
    .with(
      { status: "completed" },
      { status: "interrupted" },
      { status: "open" },
      { status: "paused" },
      () => false,
    )
    .exhaustive();
}
