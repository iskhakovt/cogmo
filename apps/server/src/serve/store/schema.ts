import { sql } from "drizzle-orm";
import { check, pgEnum, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { pk, ts } from "../../db/helpers.js";

/**
 * Where a serve process's egress listener stands (design/skills.md → Egress
 * proxy → One path → Listener state).
 */
export const egressListenerStatus = pgEnum("egress_listener_status", [
  "starting",
  "listening",
  "failed",
  "stopped",
]);

/**
 * One row per serve process that keeps a heartbeat, its id the process's
 * instance id. It carries no status: liveness is the heartbeat's.
 */
export const serveInstances = pgTable("serve_instances", {
  id: pk(),
  createdAt: ts(),
});

/** What a serve process publishes for processes that share its database and not its memory. */
export const serveHeartbeats = pgTable(
  "serve_heartbeats",
  {
    id: pk(),
    instanceId: uuid("instance_id")
      .notNull()
      .unique()
      .references(() => serveInstances.id),
    egressListener: egressListenerStatus("egress_listener").notNull(),
    /** Why the listener failed, as an error code; set iff it did. */
    failure: text("failure"),
    /** The database's clock, at each transition and heartbeat. */
    heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }).notNull(),
    createdAt: ts(),
  },
  (t) => [
    check(
      "chk_serve_heartbeats_failure",
      sql`(${t.egressListener} = 'failed') = (${t.failure} IS NOT NULL)`,
    ),
  ],
);
