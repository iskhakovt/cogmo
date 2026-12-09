import type { Durable } from "../../inngest/durable.js";
import { inboundReady } from "../../inngest/events.js";
import { debounceWaitMs } from "../../metrics.js";
import { type NewestTriggerDeps, newestTrigger } from "./newest-trigger.js";

export interface EmitNativeReadyArgs {
  conversationId: string;
  /** The last `inbound/arrived` of the burst: Inngest's native debounce hands the router only that one. */
  inboundMessageId: string;
  /** That event's `ts`, when the event carries one. */
  triggeredAt: number | undefined;
}

/**
 * The native debounce router's run: the burst has gone quiet, so emit one
 * `inbound/ready` for it, triggered by the conversation's newest inbound
 * ({@link newestTrigger}). The orchestrator loads every unbatched inbound row
 * from the DB, so that one id is all it needs.
 *
 * Native debounce exposes no internal timing, so the wait sample is a proxy:
 * time from the burst's last event to the emit.
 */
export async function emitNativeReady(
  step: Pick<Durable, "run" | "sendEvent">,
  deps: NewestTriggerDeps,
  args: EmitNativeReadyArgs,
): Promise<{ mode: "native"; triggerInboundId: string }> {
  const { conversationId, inboundMessageId, triggeredAt } = args;
  const triggerInboundId = await newestTrigger(step, deps, { conversationId, inboundMessageId });
  await step.sendEvent(
    "ready",
    inboundReady.create({ conversationId, triggerInboundId, origin: "window" }),
  );
  if (triggeredAt !== undefined) {
    await step.run("record-wait", async () => {
      debounceWaitMs.record(Math.max(0, Date.now() - triggeredAt), { kind: "native" });
    });
  }
  return { mode: "native", triggerInboundId };
}
