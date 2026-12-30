import { sql } from "drizzle-orm";
import { check, pgEnum, pgTable, timestamp, uuid } from "drizzle-orm/pg-core";
import { pk, ts } from "../../db/helpers.js";

/**
 * Where a serve process's egress listener stands (design/skills-egress.md → Egress
 * proxy → One path → Listener state).
 */
export const egressListenerStatus = pgEnum("egress_listener_status", [
  "starting",
  "listening",
  "failed",
  "stopped",
]);

/** Why a listener is `failed`. */
export const egressListenerFailure = pgEnum("egress_listener_failure", [
  "ca_unavailable",
  "start_failed",
  "probe_failed",
]);

/**
 * One row per Cogmo process that keeps records of its own: every `cogmo serve`,
 * and a CLI command that builds a sandbox client. Its id is the process's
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
    /** Why the listener failed; set iff it did. */
    failure: egressListenerFailure("failure"),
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
