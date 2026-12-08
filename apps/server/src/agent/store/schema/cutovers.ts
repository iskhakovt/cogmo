import { pgEnum, pgTable, unique } from "drizzle-orm/pg-core";
import { pk, ts } from "../../../db/helpers.js";

/** Which move between orchestration engines an `orchestration_cutovers` row records. */
export const cutoverKind = pgEnum("cutover_kind", ["inngest_to_temporal"]);
export type CutoverKindValue = (typeof cutoverKind.enumValues)[number];

/**
 * Where the move is (design/orchestration-temporal.md → Cutover): `rearming`
 * from the first boot that inserts the row until the re-arm returns, then
 * `done`.
 */
export const cutoverStatus = pgEnum("cutover_status", ["rearming", "done"]);
export type CutoverStatusValue = (typeof cutoverStatus.enumValues)[number];

/**
 * One row per move a deployment makes, inserted by the boot that makes it.
 * `created_at` bounds what the re-arm reads: the stop is the newest inbound or
 * message before it.
 */
export const orchestrationCutovers = pgTable(
  "orchestration_cutovers",
  {
    id: pk(),
    kind: cutoverKind("kind").notNull(),
    status: cutoverStatus("status").notNull(),
    createdAt: ts(),
  },
  (t) => [unique("uq_orchestration_cutovers_kind").on(t.kind)],
);
