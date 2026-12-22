import * as R from "remeda";
import {
  EGRESS_LIMITS_KEYS,
  type EgressLimitsKey,
  type TunnelLimits,
} from "../skills/egress/pin-tunnel.js";

/** The same limits for every kind of connection. */
export function everyLimits(limits: TunnelLimits): Record<EgressLimitsKey, TunnelLimits> {
  return R.mapToObj(EGRESS_LIMITS_KEYS, (key) => [key, limits]);
}
