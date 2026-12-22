/** Apart from `cooldown.ts`, which the workflow bundle imports. */

import { conversationCooldownLapseArmed } from "../temporal/events.js";
import { COOLDOWN_LAPSE_CAPS, cooldownLapseArmedEventId } from "./cooldown.js";

/** What arms the lapse wake of the epoch `writeKey` armed: one event per arming write. */
export function cooldownLapseArmedEvent(epoch: {
  conversationId: string;
  writeKey: string;
  cooldownSeconds: number;
}) {
  return {
    ...conversationCooldownLapseArmed.create({ ...epoch, ...COOLDOWN_LAPSE_CAPS }),
    id: cooldownLapseArmedEventId(epoch.writeKey),
  };
}
