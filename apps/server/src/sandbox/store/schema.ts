import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  check,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { jsonbZod, pk, ts } from "../../db/helpers.js";
import { serveInstances } from "../../serve/store/schema.js";
import { ContainerLabelsSchema, ResourceLimitsSchema } from "../types.js";

// --- Enums ---

/** The supervisor and the proxy write `runc`; older rows may carry `sysbox-runc`. */
export const containerRuntime = pgEnum("container_runtime", ["sysbox-runc", "runc"]);
export const containerStatus = pgEnum("container_status", [
  "starting",
  "running",
  "exited",
  "reaped",
]);
/**
 * Why a row is `reaped`. `unknown` is written by nothing but the migration
 * that added the column, on rows reaped before it existed.
 */
export const containerReapedReason = pgEnum("container_reaped_reason", [
  "ttl_expired",
  "cascade",
  "dead_instance",
  "crash_reconcile",
  "start_failed",
  "unknown",
]);
export const networkStatus = pgEnum("network_status", ["created", "reaped"]);
export const volumeStatus = pgEnum("volume_status", ["created", "reaped"]);
/**
 * Why a `networks` or `volumes` row is `reaped` (design/sandbox.md → Network
 * and volume state machine). `superseded` occurs on volumes only.
 */
export const sandboxObjectReapedReason = pgEnum("sandbox_object_reaped_reason", [
  "removed_by_task",
  "gone",
  "superseded",
  "ttl_expired",
  "cascade",
  "dead_instance",
  "crash_reconcile",
]);

// --- Tables ---

/**
 * One row per sandbox client a Cogmo process builds. `created_at` is when;
 * `stopped_at` is set on graceful shutdown, or by the next boot's reconcile
 * once it has reaped the instance's containers. Crash detection joins
 * `containers.instance_id → cogmo_instances.id` — any container whose instance
 * row has a non-null `stopped_at` (or whose pid is no longer alive on the host)
 * is an orphan.
 */
export const cogmoInstances = pgTable("cogmo_instances", {
  id: pk(),
  host: text("host").notNull(),
  pid: integer("pid").notNull(),
  stoppedAt: timestamp("stopped_at", { withTimezone: true }),
  /** The process that built the client. */
  serveInstanceId: uuid("serve_instance_id")
    .notNull()
    .references(() => serveInstances.id),
  createdAt: ts(),
});

/**
 * Every container Cogmo creates or proxies, with full lineage. Labels (JSONB)
 * mirror the Docker labels on the actual container; DB is authoritative.
 *
 * `parent_id` is a real FK; `root_task_id` is denormalized (no FK) so a
 * container can record its task scope without forcing every container to
 * belong to a coding task.
 */
export const containers = pgTable(
  "containers",
  {
    id: pk(),
    dockerId: text("docker_id").notNull().unique(),
    parentId: uuid("parent_id").references((): AnyPgColumn => containers.id),
    rootTaskId: uuid("root_task_id").notNull(),
    depth: integer("depth").notNull(),
    image: text("image").notNull(),
    runtime: containerRuntime("runtime").notNull(),
    labels: jsonbZod("labels", ContainerLabelsSchema).notNull(),
    resourceLimits: jsonbZod("resource_limits", ResourceLimitsSchema).notNull(),
    status: containerStatus("status").notNull(),
    reapedReason: containerReapedReason("reaped_reason"),
    ttlExpiresAt: timestamp("ttl_expires_at", { withTimezone: true }).notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    exitedAt: timestamp("exited_at", { withTimezone: true }),
    instanceId: uuid("instance_id")
      .notNull()
      .references(() => cogmoInstances.id),
    createdAt: ts(),
  },
  (t) => [
    index("idx_containers_instance_id").on(t.instanceId),
    index("idx_containers_root_task_id").on(t.rootTaskId),
    index("idx_containers_status_ttl").on(t.status, t.ttlExpiresAt),
    check(
      "chk_containers_reaped_reason",
      sql`(${t.status} = 'reaped') = (${t.reapedReason} IS NOT NULL)`,
    ),
  ],
);

/**
 * Docker networks the proxy creates for a task. Same lineage shape as
 * `containers`: parent is the task's depth-0 row (lineage only),
 * `root_task_id` is the cascade scope, `instance_id` ties the row to a Cogmo
 * process for orphan reconcile. `created | reaped`, with `reaped_reason` set
 * exactly when `reaped`. A network id is never reused, so `docker_id` is
 * unique across every row.
 */
export const networks = pgTable(
  "networks",
  {
    id: pk(),
    dockerId: text("docker_id").notNull().unique(),
    parentId: uuid("parent_id").references(() => containers.id),
    rootTaskId: uuid("root_task_id").notNull(),
    depth: integer("depth").notNull(),
    labels: jsonbZod("labels", ContainerLabelsSchema).notNull(),
    status: networkStatus("status").notNull(),
    reapedReason: sandboxObjectReapedReason("reaped_reason"),
    ttlExpiresAt: timestamp("ttl_expires_at", { withTimezone: true }).notNull(),
    instanceId: uuid("instance_id")
      .notNull()
      .references(() => cogmoInstances.id),
    createdAt: ts(),
  },
  (t) => [
    index("idx_networks_instance_id").on(t.instanceId),
    index("idx_networks_root_task_id").on(t.rootTaskId),
    index("idx_networks_status_ttl").on(t.status, t.ttlExpiresAt),
    check(
      "chk_networks_reaped_reason",
      sql`(${t.status} = 'reaped') = (${t.reapedReason} IS NOT NULL)`,
    ),
  ],
);

/**
 * Predicate of `uq_volumes_docker_id_created`, spelled as Postgres stores it.
 * An `ON CONFLICT` inferring that partial index repeats it as `targetWhere`,
 * a literal rather than a bound parameter, which a generic plan cannot match
 * against the index's predicate.
 */
export const CREATED_VOLUME = sql`status = 'created'::volume_status`;

/**
 * Docker volumes — same shape as `networks`. `docker_id` holds the volume
 * name, which can be reused once the volume is removed, so it is unique
 * among `created` rows only.
 */
export const volumes = pgTable(
  "volumes",
  {
    id: pk(),
    dockerId: text("docker_id").notNull(),
    parentId: uuid("parent_id").references(() => containers.id),
    rootTaskId: uuid("root_task_id").notNull(),
    depth: integer("depth").notNull(),
    labels: jsonbZod("labels", ContainerLabelsSchema).notNull(),
    status: volumeStatus("status").notNull(),
    reapedReason: sandboxObjectReapedReason("reaped_reason"),
    ttlExpiresAt: timestamp("ttl_expires_at", { withTimezone: true }).notNull(),
    instanceId: uuid("instance_id")
      .notNull()
      .references(() => cogmoInstances.id),
    createdAt: ts(),
  },
  (t) => [
    index("idx_volumes_instance_id").on(t.instanceId),
    index("idx_volumes_root_task_id").on(t.rootTaskId),
    index("idx_volumes_status_ttl").on(t.status, t.ttlExpiresAt),
    // Declared unqualified, as migration 0095 built it; Postgres stores it as `CREATED_VOLUME`.
    uniqueIndex("uq_volumes_docker_id_created").on(t.dockerId).where(sql`status = 'created'`),
    check(
      "chk_volumes_reaped_reason",
      sql`(${t.status} = 'reaped') = (${t.reapedReason} IS NOT NULL)`,
    ),
  ],
);
