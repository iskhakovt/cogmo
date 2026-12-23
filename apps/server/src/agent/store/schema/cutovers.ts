import { sql } from "drizzle-orm";
import { pgEnum, pgTable, text, unique, uniqueIndex } from "drizzle-orm/pg-core";
import { pk, ts } from "../../../db/helpers.js";

/**
 * Why a database's work was handed to a Temporal namespace: the move from
 * Inngest, or a rebuild after the namespace it had was lost
 * (design/temporal-rebuild.md).
 */
export const cutoverKind = pgEnum("cutover_kind", ["inngest_to_temporal", "temporal_rebuild"]);
export type CutoverKindValue = (typeof cutoverKind.enumValues)[number];

/**
 * Where the handover is (design/temporal-rebuild.md → States): `rearming` from
 * the row's insert until the re-arm returns, then `done`; `superseded` once a
 * rebuild hands the work to another namespace.
 */
export const cutoverStatus = pgEnum("cutover_status", ["rearming", "done", "superseded"]);
export type CutoverStatusValue = (typeof cutoverStatus.enumValues)[number];

/**
 * One row per namespace this database's work was handed to, the current one in
 * `rearming` or `done`. `created_at` bounds what the re-arm reads.
 */
export const orchestrationCutovers = pgTable(
  "orchestration_cutovers",
  {
    id: pk(),
    kind: cutoverKind("kind").notNull(),
    status: cutoverStatus("status").notNull(),
    /** The id the Temporal server minted for the namespace, new for one created again under its name. */
    namespaceId: text("namespace_id").notNull(),
    createdAt: ts(),
  },
  (t) => [
    unique("uq_orchestration_cutovers_namespace").on(t.namespaceId),
    uniqueIndex("uq_orchestration_cutovers_inngest")
      .on(t.kind)
      .where(sql`kind = 'inngest_to_temporal'`),
    uniqueIndex("uq_orchestration_cutovers_current")
      .on(sql`(true)`)
      .where(sql`status IN ('rearming', 'done')`),
  ],
);
