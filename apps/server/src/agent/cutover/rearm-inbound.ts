import { err, ok, type Result } from "neverthrow";
import type { Transactor } from "../../db/index.js";
import { buildInboundArrivedEvent } from "../../temporal/events.js";
import type { DispatchError, Dispatcher } from "../../temporal/flow/dispatcher.js";
import type { AgentStore } from "../store/index.js";
import { type Handover, rearmsAfter } from "./handover.js";

/** How far before the stop a re-armed inbound may be (design/orchestration-temporal.md → Cutover). */
const INBOUND_REARM_WINDOW_MS = 60 * 60 * 1000;

export interface RearmInboundDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "listNewestWaitingInbound">;
  /** The dispatcher on the Temporal client: the re-arm reaches Temporal alone. */
  dispatcher: Pick<Dispatcher, "emit">;
}

/**
 * The debounce window's and the turn's re-arm: `inbound/arrived` for the
 * newest waiting row of each conversation, received within the handover's
 * reach, whose window before the stop is `INBOUND_REARM_WINDOW_MS`, and before
 * the handover, every bound exclusive, as
 * `inbound-arrived-<inboundMessageId>`, the id its edge announces it with. A
 * repeat restarts an open window, so a re-arm run twice before the worker
 * starts fires once; a repeat after the window fired is a run of its own, one
 * extra wake (design/transport/debounce.md → Failure modes). Resolves to the
 * number of rows re-armed.
 */
export async function rearmInbound(
  deps: RearmInboundDeps,
  handover: Handover,
): Promise<Result<number, DispatchError>> {
  const after = rearmsAfter(handover, INBOUND_REARM_WINDOW_MS);
  if (after === null) return ok(0);
  const rows = await deps.runInTx((tx) =>
    deps.agentStore.listNewestWaitingInbound(tx, { after, before: handover.createdAt }),
  );
  for (const row of rows) {
    const emitted = await deps.dispatcher.emit([buildInboundArrivedEvent(row)]);
    if (emitted.isErr()) return err(emitted.error);
  }
  return ok(rows.length);
}
