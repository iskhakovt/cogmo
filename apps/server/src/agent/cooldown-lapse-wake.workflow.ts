/**
 * One run of `cooldown-lapse-wake` (`cooldown-lapse-wake.ts`): sleep out the
 * epoch's cooldown on a server timer, then check it on the database's clock,
 * at most `LAPSE_CHECKS` times. A lapsed or cleared cooldown emits the
 * conversation's `inbound/ready` with `origin: cooldown_lapse`; a newer epoch
 * ends the run with no emit; a last check that still reads `wait` fails it as
 * `cooldown_lapse_unconfirmed`, which the lane reports. The loop's state is
 * the check count.
 */

import { ApplicationFailure } from "@temporalio/common";
import { proxyActivities, sleep } from "@temporalio/workflow";
import { match } from "ts-pattern";
import type { FlowActivities } from "../temporal/flow/activities.js";
import type { FlowEventOf } from "../temporal/flow/types.js";
import { cooldownLapseWakeEventId } from "./cooldown.js";
import type { CooldownLapseWakeActivities } from "./cooldown-lapse-wake.js";

const { checkCooldownLapse } = proxyActivities<CooldownLapseWakeActivities>({
  // One read.
  startToCloseTimeout: "30s",
  retry: { maximumAttempts: 5 },
});

const { emit } = proxyActivities<FlowActivities>({
  startToCloseTimeout: "30s",
  retry: { initialInterval: "1s", maximumInterval: "30s", maximumAttempts: Infinity },
});

/** Checks before the run gives up on an epoch that reads open. */
const LAPSE_CHECKS = 5;

/** The shortest wait between two checks. */
const MIN_RECHECK_MS = 1_000;

export type CooldownLapseWakeResult =
  | { kind: "woken"; checks: number }
  | { kind: "superseded"; checks: number };

export async function cooldownLapseWakeWorkflow(
  event: FlowEventOf<"conversation/cooldown/lapse-armed">,
): Promise<CooldownLapseWakeResult> {
  const { conversationId, epoch, cooldownSeconds } = event.data;
  await sleep(cooldownSeconds * 1000);
  for (let checks = 1; ; checks++) {
    const lapse = await checkCooldownLapse({ conversationId, epoch });
    // The run's result once it ends, or null after a wait for the next check.
    const ended = await match(lapse)
      .returnType<Promise<CooldownLapseWakeResult | null>>()
      .with({ kind: "lapsed" }, async () => {
        await emit([
          {
            name: "inbound/ready",
            id: cooldownLapseWakeEventId(conversationId, epoch),
            data: { conversationId, triggerInboundId: null, origin: "cooldown_lapse" },
          },
        ]);
        return { kind: "woken", checks };
      })
      .with({ kind: "superseded" }, async () => ({ kind: "superseded", checks }))
      .with({ kind: "wait" }, async ({ remainingMs }) => {
        if (checks >= LAPSE_CHECKS) {
          throw ApplicationFailure.create({
            type: "cooldown_lapse_unconfirmed",
            message: "cooldown_lapse_unconfirmed",
            nonRetryable: true,
            details: [{ conversationId, epoch, checks }],
          });
        }
        await sleep(Math.max(remainingMs, MIN_RECHECK_MS));
        return null;
      })
      .exhaustive();
    if (ended !== null) return ended;
  }
}
