import type { Logger } from "pino";
import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { Durable } from "../../inngest/durable.js";
import type { DeliveryRouter } from "../../transport/delivery-router.js";
import { buildInCooldownReply } from "../cooldown.js";
import type { AgentStore, VoiceMode } from "../store/index.js";
import type { CooldownState } from "../store/schema.js";
import { type AdmittedTurn, type AdmitWakeDeps, admitWake, type Wake } from "../turn/admit-wake.js";
import type { InboundRow } from "./inbound-batch.js";

export interface AdmitTurnDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "getConversation" | "getLastAssistantMessage" | "getProfile"> &
    AdmitWakeDeps["turnStore"];
  deliveryRouter: Pick<DeliveryRouter, "notifyConversation">;
}

export interface AdmitTurnArgs {
  conversationId: string;
  /** The turn's durable id: `inngest:<runId>`. */
  executionKey: string;
  wake: Wake;
  turnLogger: Logger;
}

/**
 * Why a turn ends without a reply. Admission's outcomes skip before any work
 * (design/turn-batching.md → Admission); `turn_failed` is a turn that failed
 * while its run lived, which stops at its next status read.
 */
export type TurnSkipReason = "none" | "deferred" | "cooldown" | "turn_failed";

/** The conversation row as `load-conversation` returns it. */
export interface AdmittedConversation {
  id: string;
  userId: string;
  profileId: string;
  isPrivate: boolean;
  cooldownState: CooldownState | null;
  voiceMode: VoiceMode | null;
}

/** The profile and models the turn stamps on every row it writes. */
export interface TurnSnapshot {
  profileId: string;
  model: string;
  summarizationModel: string;
}

/** Whether this delivery of `inbound/ready` runs a turn, and what admission loaded for it. */
export type Admission =
  | { kind: "skipped"; reason: TurnSkipReason }
  | {
      kind: "admitted";
      conv: AdmittedConversation;
      /** The previous reply's row and inbound cursor; none before the first reply. */
      lastAssistant: { id: string; lastInboundMessageId: string } | null;
      snapshot: TurnSnapshot;
      /** The turn the admission opened, or the one this execution opened before. */
      turn: AdmittedTurn;
      /** The turn's rows, in id order; never empty. */
      inboundMessages: ReadonlyArray<InboundRow>;
    };

/**
 * Admission: load the conversation, the previous reply, the turn snapshot,
 * then decide in one transaction behind the conversation write whether this
 * wake opens a turn and which rows it takes ({@link admitWake}). A wake that
 * meets an open cooldown claims nothing; one a `user` row triggered gets the
 * hand-built in-cooldown reply.
 *
 * Steps, in order: `load-conversation`, `last-assistant`, `load-turn-snapshot`,
 * `load-inbound` (the admission), `in-cooldown-reply` (only for a cooldown
 * that owes the notice).
 */
export async function admitTurn(
  step: Durable,
  deps: AdmitTurnDeps,
  args: AdmitTurnArgs,
): Promise<Admission> {
  const { agentStore } = deps;
  const { conversationId, turnLogger } = args;

  const conv = await step.run("load-conversation", async () => {
    const found = await deps.runInTx((tx) => agentStore.getConversation(tx, conversationId));
    return found ?? null;
  });
  if (!conv) throw new Error(`Conversation not found: ${conversationId}`);

  const { profileId } = conv;

  // Read for the turn's other readers (the prompt, the idle cursor); the
  // admission reads nothing memoized here.
  const lastAssistant = await step.run("last-assistant", async () => {
    const found = await deps.runInTx((tx) =>
      agentStore.getLastAssistantMessage(tx, conversationId),
    );
    return found ?? null;
  });

  // Turn snapshot — read profile + model once at turn-start and stamp them on
  // every message row this turn produces (user batch + intermediate + final
  // assistant). Mid-turn /profile switch updates conversations.profile_id but
  // the running turn keeps its snapshot; next turn picks up the new value.
  // `summarizationModel` is captured the same way: profile override falls
  // back to the chat model so a Haiku profile doesn't pay the Sonnet rate
  // for prefix summarization.
  // See design/transport/overview.md → Profile and Model Stamping.
  const snapshot = await step.run("load-turn-snapshot", async () => {
    const p = await deps.runInTx((tx) => agentStore.getProfile(tx, profileId));
    if (!p) throw new Error(`Profile not found: ${profileId}`);
    return {
      profileId,
      model: p.model,
      summarizationModel: p.summarizationModel ?? p.model,
    };
  });

  const admission = await step.run("load-inbound", async () => {
    const decided = await admitWake(
      { runInTx: deps.runInTx, turnStore: agentStore },
      { conversationId, executionKey: args.executionKey, wake: args.wake },
    );
    if (decided.isErr()) {
      // `load-conversation` found it; only a deletion since removes it.
      throw new Error(`Conversation not found: ${conversationId}`);
    }
    return decided.value;
  });

  // A run's admission is a memoized step, so its replay never finds the turn
  // terminal: `settled` answers nothing, as `none` does.
  return match(admission)
    .returnType<Promise<Admission>>()
    .with({ kind: "admitted" }, async ({ turn }) => ({
      kind: "admitted",
      conv,
      lastAssistant,
      snapshot,
      turn,
      inboundMessages: turn.rows,
    }))
    .with({ kind: "none" }, { kind: "settled" }, async () => skipped("none"))
    .with({ kind: "deferred" }, async () => skipped("deferred"))
    .with({ kind: "cooldown" }, async ({ cooldownState, now, notify }) => {
      // The rows stay `pending`: the next wake after the lapse admits them
      // all. The notice is one per window wake a `user` row triggered, as
      // design/agent-resilience.md → In-cooldown reply has it; best-effort.
      if (notify) {
        await step.run("in-cooldown-reply", async () => {
          try {
            await deps.deliveryRouter.notifyConversation(
              conversationId,
              buildInCooldownReply(cooldownState, new Date(now)),
            );
          } catch (notifyErr) {
            // Swallowing keeps a transient session-lookup or transport blip
            // from exhausting the retry budget and tripping `onFailure`,
            // which would arm the cooldown again for a delivery hiccup.
            turnLogger.error(
              { err: notifyErr },
              "in-cooldown-reply: notifyConversation failed; conversation stays in cooldown",
            );
          }
        });
      }
      return skipped("cooldown");
    })
    .exhaustive();
}

function skipped(reason: TurnSkipReason): Admission {
  return { kind: "skipped", reason };
}
