import { AsyncLocalStorage } from "node:async_hooks";
import type { TunnelTicket } from "./pin-tunnel.js";

/** One request passing through the proxy. */
export interface EgressExchange {
  /** Its way out, once the policy forwards it; null while it has none. */
  ticket: TunnelTicket | null;
}

/**
 * The exchange a request's handling belongs to. mockttp picks a request's
 * upstream proxy from its host alone, so the ticket reaches that choice here.
 */
export const currentExchange = new AsyncLocalStorage<EgressExchange>();
