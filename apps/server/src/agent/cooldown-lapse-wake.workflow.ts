/**
 * One run of `cooldown-lapse-wake` (`cooldown-lapse-wake.ts`): sleep out the
 * epoch's cooldown on a server timer, then check it on the database's clock,
 * at most `maxChecks` times. A lapsed or cleared cooldown emits the
 * conversation's `inbound/ready` with `origin: cooldown_lapse`; a newer epoch
 * ends the run with no emit; a last check that still reads `wait` fails it as
 * `cooldown_lapse_unconfirmed`, which the lane reports. The check budget and
 * the shortest recheck wait come in the trigger, so a run keeps the values it
 * started with. Its phase and check count are readable through
 * `cooldownLapseStateQuery`.
 */

import { ApplicationFailure } from "@temporalio/common";
import { defineQuery, proxyActivities, setHandler, sleep } from "@temporalio/workflow";
import { match } from "ts-pattern";
import type { FlowActivities } from "../temporal/flow/activities.js";
import type { FlowEventOf } from "../temporal/flow/types.js";
import type { CooldownLapse } from "./conversation/check-cooldown-lapse.js";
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

/**
 * Where the run is: on a timer (the cooldown, or a wait between checks),
 * reading the cooldown, or emitting the wake. `checks` counts the checks
 * started.
 */
export type CooldownLapsePhase =
  | { phase: "sleeping"; checks: number }
  | { phase: "checking"; checks: number }
  | { phase: "waking"; checks: number };

export const cooldownLapseStateQuery = defineQuery<CooldownLapsePhase>("cooldownLapseState");

export type CooldownLapseWakeResult =
  | { kind: "woken"; checks: number }
  | { kind: "superseded"; checks: number };

export async function cooldownLapseWakeWorkflow(
  event: FlowEventOf<"conversation/cooldown/lapse-armed">,
): Promise<CooldownLapseWakeResult> {
  const { conversationId, epoch, cooldownSeconds, maxChecks, minRecheckMs } = event.data;
  let state: CooldownLapsePhase = { phase: "sleeping", checks: 0 };
  setHandler(cooldownLapseStateQuery, () =>
    match(state)
      .returnType<CooldownLapsePhase>()
      .with({ phase: "sleeping" }, { phase: "checking" }, { phase: "waking" }, (s) => ({ ...s }))
      .exhaustive(),
  );

  /** The run's result once it ends, or null after a wait for the next check. */
  const act = (lapse: CooldownLapse, checks: number) =>
    match(lapse)
      .returnType<Promise<CooldownLapseWakeResult | null>>()
      .with({ kind: "lapsed" }, async () => {
        state = { phase: "waking", checks };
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
        if (checks >= maxChecks) {
          throw ApplicationFailure.create({
            type: "cooldown_lapse_unconfirmed",
            message: "cooldown_lapse_unconfirmed",
            nonRetryable: true,
            details: [{ conversationId, epoch, checks }],
          });
        }
        state = { phase: "sleeping", checks };
        await sleep(Math.max(remainingMs, minRecheckMs));
        return null;
      })
      .exhaustive();

  await sleep(cooldownSeconds * 1000);
  for (let checks = 1; ; checks++) {
    state = { phase: "checking", checks };
    const ended = await act(await checkCooldownLapse({ conversationId, epoch }), checks);
    if (ended !== null) return ended;
  }
}
