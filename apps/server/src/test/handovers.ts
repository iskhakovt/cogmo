import type { Handover } from "../agent/cutover/handover.js";

export const HANDOVER_ID = "019d0000-0000-7000-8000-00000000c0de";

/** The cutover from Inngest at `createdAt`, its stop the newest row before it. */
export function cutoverAt(createdAt: Date, stop: Date | null): Handover {
  return { id: HANDOVER_ID, createdAt, reach: { kind: "before_stop", stop } };
}

/** A rebuild from an empty Temporal at `createdAt`. */
export function rebuildAt(createdAt: Date): Handover {
  return { id: HANDOVER_ID, createdAt, reach: { kind: "last_day" } };
}

/** A handover written after every row of a test that lets the database date them. */
export function handoverAfter(id: string): Handover {
  return { ...rebuildAt(new Date(Date.now() + 60_000)), id };
}
