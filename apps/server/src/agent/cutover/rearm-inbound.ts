import { err, ok, type Result } from "neverthrow";
import type { Transactor } from "../../db/index.js";
import { buildInboundArrivedEvent } from "../../temporal/events.js";
import type { DispatchError, Dispatcher } from "../../temporal/flow/dispatcher.js";
import type { AgentStore } from "../store/index.js";
import type { CutoverBounds } from "./run-cutover.js";

/** How far before the stop a re-armed inbound may be (design/orchestration-temporal.md → Cutover). */
const INBOUND_REARM_WINDOW_MS = 60 * 60 * 1000;

/** How far before the cutover row a re-armed inbound may be. */
const CUTOVER_REARM_CAP_MS = 24 * 60 * 60 * 1000;

export interface RearmInboundDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "listNewestWaitingInbound">;
  /** The dispatcher on the Temporal client: the re-arm reaches Temporal alone. */
  dispatcher: Pick<Dispatcher, "emit">;
}

/**
 * The debounce window's and the turn's re-arm: `inbound/arrived` for the
 * newest waiting row of each conversation, received within
 * `INBOUND_REARM_WINDOW_MS` before the stop and `CUTOVER_REARM_CAP_MS` before
 * the cutover row, among rows before the row, every bound exclusive, as
 * `inbound-arrived-<inboundMessageId>`, the id its edge announces it with. A
 * repeat restarts an open window, so a re-arm run twice before the worker
 * starts fires once; a repeat after the window fired is a run of its own, one
 * extra wake (design/transport/debounce.md → Failure modes). Resolves to the
 * number of rows re-armed.
 */
export async function rearmInbound(
  deps: RearmInboundDeps,
  bounds: CutoverBounds,
): Promise<Result<number, DispatchError>> {
  if (bounds.stop === null) return ok(0);
  const after = new Date(
    Math.max(
      bounds.stop.getTime() - INBOUND_REARM_WINDOW_MS,
      bounds.cutoverAt.getTime() - CUTOVER_REARM_CAP_MS,
    ),
  );
  const rows = await deps.runInTx((tx) =>
    deps.agentStore.listNewestWaitingInbound(tx, { after, before: bounds.cutoverAt }),
  );
  for (const row of rows) {
    const emitted = await deps.dispatcher.emit([buildInboundArrivedEvent(row)]);
    if (emitted.isErr()) return err(emitted.error);
  }
  return ok(rows.length);
}
