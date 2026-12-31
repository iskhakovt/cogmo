import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { jsonbZod, pk, ts } from "../../db/helpers.js";
import { McpServerConfigSchema, ToolSchemaSnapshotSchema } from "../config.js";

export const mcpServerApprovalStatus = pgEnum("mcp_server_approval_status", [
  "pending",
  "approved",
  "needs_reapproval",
]);

export const mcpToolApprovalStatus = pgEnum("mcp_tool_approval_status", [
  "pending",
  "approved",
  "rejected",
]);

/**
 * One row per configured MCP server. `config` is a discriminated union
 * over `transport` (stdio / http / sse) — the discriminator lives inside
 * the JSONB blob, not as a separate column. `jsonbZod` validates the full
 * shape at the store boundary on every read and write.
 *
 * Tool exposure is gated through these fields:
 * - `enabled` — operator toggle without delete.
 * - `approval_status` — `pending` until the operator approves the listed
 *   tools. Nothing sets `needs_reapproval`: a changed tool waits by itself
 *   (`mcp_server_tools.approval_status`).
 * - `private` — only a private profile that names the server gets its tools.
 * - `trusted` — a stdio server starts only once the owner has trusted it.
 */
export const mcpServers = pgTable("mcp_servers", {
  id: pk(),
  name: text("name").notNull().unique(),
  config: jsonbZod("config", McpServerConfigSchema).notNull(),
  enabled: boolean("enabled").notNull(),
  approvalStatus: mcpServerApprovalStatus("approval_status").notNull(),
  /**
   * Set by `markServerPrivate` and never cleared: removing the server is the
   * way back. It has a default so that an older release can still add a server.
   */
  private: boolean("private").notNull().default(false),
  /**
   * Set by `cogmo mcp trust` and never cleared: no command edits a server's
   * config, so it holds for the program the owner saw. It has a default so
   * that an older release can still add a server.
   */
  trusted: boolean("trusted").notNull().default(false),
  lastConnectedAt: timestamp("last_connected_at", { withTimezone: true }),
  lastError: text("last_error"),
  createdAt: ts(),
});

/**
 * One row per tool exposed by an MCP server. `schema_hash` is sha256 of the
 * pinned `{description, inputSchema}` snapshot, and what an approval is for: a
 * call whose tool the server now lists otherwise pins the new definition as
 * `pending` and keeps the approved one in `approved_snapshot`, for the owner to
 * compare. Cascades on server delete so removing a server cleans up its pins.
 */
export const mcpServerTools = pgTable(
  "mcp_server_tools",
  {
    id: pk(),
    serverId: uuid("server_id")
      .notNull()
      .references(() => mcpServers.id, { onDelete: "cascade" }),
    toolName: text("tool_name").notNull(),
    schemaHash: text("schema_hash").notNull(),
    schemaSnapshot: jsonbZod("schema_snapshot", ToolSchemaSnapshotSchema).notNull(),
    approvalStatus: mcpToolApprovalStatus("approval_status").notNull(),
    /** What the owner last approved, while the row holds a changed or rejected definition; else null. */
    approvedSnapshot: jsonbZod("approved_snapshot", ToolSchemaSnapshotSchema),
    createdAt: ts(),
  },
  (t) => [
    unique("uq_mcp_server_tool").on(t.serverId, t.toolName),
    check(
      "chk_mcp_server_tool_approved_snapshot",
      sql`${t.approvalStatus} <> 'approved' OR ${t.approvedSnapshot} IS NULL`,
    ),
  ],
);
