import { match } from "ts-pattern";
import type { Transaction } from "../../db/index.js";
import type { Cutover, CutoverStore } from "../store/index.js";

/** How far before its handover a re-arm of recent traffic reads. */
export type HandoverReach =
  /** A step's own window before the stop, and at most a day before the handover. `null`: nothing was written before it. */
  | { kind: "before_stop"; stop: Date | null }
  /** A day before the handover, whatever was written since the loss. */
  | { kind: "last_day" };

/**
 * The handover a boot re-arms under: one `orchestration_cutovers` row, whose
 * steps re-arm the rows created before it (design/temporal-rebuild.md → The
 * steps).
 */
export interface Handover {
  /** The row's id, which the stage events it owes carry. */
  id: string;
  createdAt: Date;
  reach: HandoverReach;
}

/** The handover `cutover` records, its reach the kind's. */
export async function readHandover(
  tx: Transaction,
  store: Pick<CutoverStore, "findCutoverStop">,
  { id, kind, createdAt }: Cutover,
): Promise<Handover> {
  const reach = await match(kind)
    .returnType<Promise<HandoverReach>>()
    .with("inngest_to_temporal", async () => ({
      kind: "before_stop",
      stop: await store.findCutoverStop(tx, createdAt),
    }))
    .with("temporal_rebuild", async () => ({ kind: "last_day" }))
    .exhaustive();
  return { id, createdAt, reach };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** A day before the handover, exclusive. */
export function dayBefore({ createdAt }: Pick<Handover, "createdAt">): Date {
  return new Date(createdAt.getTime() - DAY_MS);
}

/**
 * What a step over recent traffic reads after, exclusive, its window before
 * the stop being `windowMs`; `null` when it has nothing to read.
 */
export function rearmsAfter(handover: Handover, windowMs: number): Date | null {
  const day = dayBefore(handover);
  return match(handover.reach)
    .returnType<Date | null>()
    .with({ kind: "last_day" }, () => day)
    .with({ kind: "before_stop" }, ({ stop }) =>
      stop === null ? null : new Date(Math.max(stop.getTime() - windowMs, day.getTime())),
    )
    .exhaustive();
}
