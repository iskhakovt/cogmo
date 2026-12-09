import { match } from "ts-pattern";
import type { Durable } from "../../inngest/durable.js";
import { type InboundReadyOrigin, inboundReady } from "../../inngest/events.js";
import { debounceWaitMs } from "../../metrics.js";
import { durableSleepMs } from "./durable-sleep.js";
import { type NewestTriggerDeps, newestTrigger } from "./newest-trigger.js";

export interface FireDebounceTimerArgs {
  /** Which timer this is, as the wait histogram labels it. */
  kind: "idle" | "maxwait";
  conversationId: string;
  inboundMessageId: string;
  /** The configured wait, before quantisation. */
  timeoutMs: number;
}

/**
 * An idle or maxwait timer's run: sleep out the wait, then emit
 * `inbound/ready`. Cancellation is the function's (`cancelOn`), so reaching
 * the emit means no cancel arrived. An idle timer closes the conversation's
 * window, so it fires with the conversation's newest inbound
 * ({@link newestTrigger}); a maxwait timer fires with the inbound that started
 * it, which admission skips as `stale` once that inbound is not pending.
 *
 * Sleep and histogram sample share one millisecond value, and it is a whole
 * number of seconds, so "how long did debounce hold this turn" reads the same
 * on the wire as in the metric. A configured duration finer than one second
 * is quantised by {@link durableSleepMs} first — the metric reports the
 * honoured wait, not the requested one.
 */
export async function fireDebounceTimer(
  step: Pick<Durable, "run" | "sendEvent" | "sleep">,
  deps: NewestTriggerDeps,
  args: FireDebounceTimerArgs,
): Promise<void> {
  const { conversationId, inboundMessageId } = args;
  const ms = durableSleepMs(args.timeoutMs);
  await step.sleep("wait", `${ms}ms`);
  const triggerInboundId = await match(args.kind)
    .with("idle", () => newestTrigger(step, deps, { conversationId, inboundMessageId }))
    .with("maxwait", async () => inboundMessageId)
    .exhaustive();
  await step.sendEvent(
    "fire",
    inboundReady.create({
      conversationId,
      triggerInboundId,
      origin: match(args.kind)
        .returnType<InboundReadyOrigin>()
        .with("idle", () => "window")
        .with("maxwait", () => "maxwait")
        .exhaustive(),
    }),
  );
  await step.run("record-wait", async () => {
    debounceWaitMs.record(ms, { kind: args.kind });
  });
}
