import { and, count, eq, sql } from "drizzle-orm";
import { single } from "../../db/helpers.js";
import type { Transaction } from "../../db/index.js";
import {
  assertValidServerName,
  type McpServer,
  type McpServerApprovalStatus,
  type McpServerSpec,
  type McpServerStatus,
  type McpToolApprovalStatus,
  type McpToolPin,
  type ToolSchemaSnapshot,
} from "../config.js";
import { mcpServers, mcpServerTools } from "./schema.js";

// --- Interface ---

/** The unique constraint on `mcp_servers.name`. */
export const MCP_SERVER_NAME_CONSTRAINT = "mcp_servers_name_unique";

/** An approved tool pin with the server it belongs to. */
export interface ApprovedToolPin {
  server: McpServer;
  pin: McpToolPin;
}

export interface McpStore {
  /**
   * Insert a new server. A taken name raises the driver's unique violation on
   * `MCP_SERVER_NAME_CONSTRAINT`; the name's shape is validated upstream, so
   * an invalid one throws as a bug.
   */
  addServer(tx: Transaction, spec: McpServerSpec): Promise<McpServer>;

  /** Delete a server by id. Cascades to tool pins. No-op if not found. */
  removeServer(tx: Transaction, id: string): Promise<void>;

  /** Get a server by id. */
  getServerById(tx: Transaction, id: string): Promise<McpServer | undefined>;

  /** Get a server by unique name. */
  getServerByName(tx: Transaction, name: string): Promise<McpServer | undefined>;

  /** All servers, ordered by name. */
  listServers(tx: Transaction): Promise<readonly McpServer[]>;

  /**
   * All servers with tool counts. Heavier than `listServers` — runs an extra
   * aggregation per call. Used for `/mcp list` admin output, not the hot path.
   */
  listServerStatuses(tx: Transaction): Promise<readonly McpServerStatus[]>;

  /**
   * The approved pins of every enabled, approved server, each with its server,
   * ordered by server name, then tool name. Hot path: called from resolveTools.
   */
  listApprovedToolPins(tx: Transaction): Promise<readonly ApprovedToolPin[]>;

  setEnabled(tx: Transaction, id: string, enabled: boolean): Promise<void>;

  /** Mark a server private. Returns whether it wasn't before; the caller checks it exists. */
  markServerPrivate(tx: Transaction, id: string): Promise<boolean>;

  setServerApprovalStatus(
    tx: Transaction,
    id: string,
    status: McpServerApprovalStatus,
  ): Promise<void>;

  recordLastConnected(tx: Transaction, id: string, at: Date): Promise<void>;

  recordLastError(tx: Transaction, id: string, error: string): Promise<void>;

  /** Replace (or insert) a tool pin. The unique (server_id, tool_name) drives upsert. */
  upsertToolPin(
    tx: Transaction,
    params: {
      serverId: string;
      toolName: string;
      schemaHash: string;
      schemaSnapshot: ToolSchemaSnapshot;
      approvalStatus: McpToolApprovalStatus;
    },
  ): Promise<McpToolPin>;

  /** All pins for a server, ordered by tool name. */
  getToolPins(tx: Transaction, serverId: string): Promise<readonly McpToolPin[]>;

  /**
   * Update a single pin's approval status. Returns `true` if the row existed
   * and was updated, `false` if no pin exists for `(serverId, toolName)`.
   * Lets the caller distinguish "approved" from "silently no-oped" — Postgres
   * reports a zero-row UPDATE as success, so the void variant would let
   * `/mcp approve <name> <typo>` confirm to the operator with nothing changed.
   */
  setToolApproval(
    tx: Transaction,
    serverId: string,
    toolName: string,
    status: McpToolApprovalStatus,
  ): Promise<boolean>;

  /** Remove a single pin (when a tool disappears from the server's listTools). */
  deleteToolPin(tx: Transaction, serverId: string, toolName: string): Promise<void>;

  /**
   * Atomic counterpart to the per-row `upsertToolPin` / `deleteToolPin` /
   * `setServerApprovalStatus` triplet. In a single transaction:
   *   1. read existing pins for `serverId`,
   *   2. for each incoming snapshot — upsert with `approvalStatus = "pending"`
   *      unless the existing pin's `schemaHash` matches (in which case the
   *      prior approval status is preserved verbatim),
   *   3. delete pins for tool names that aren't in the incoming set,
   *   4. flip `mcp_servers.approval_status` to `"approved"`.
   *
   * Used by `approveServer` so a crash partway through can't leave the
   * server `pending` while pins are partially synced (or vice versa).
   */
  syncServerApproval(
    tx: Transaction,
    params: {
      serverId: string;
      snapshots: readonly {
        toolName: string;
        schemaHash: string;
        schemaSnapshot: ToolSchemaSnapshot;
      }[];
    },
  ): Promise<void>;
}

// --- Implementation ---

export class DrizzleMcpStore implements McpStore {
  async addServer(tx: Transaction, spec: McpServerSpec): Promise<McpServer> {
    assertValidServerName(spec.name);
    const rows = await tx
      .insert(mcpServers)
      .values({
        name: spec.name,
        config: spec.config,
        enabled: spec.enabled,
        approvalStatus: "pending",
      })
      .returning();
    return rowToServer(single(rows));
  }

  async removeServer(tx: Transaction, id: string): Promise<void> {
    await tx.delete(mcpServers).where(eq(mcpServers.id, id));
  }

  async getServerById(tx: Transaction, id: string): Promise<McpServer | undefined> {
    const rows = await tx.select().from(mcpServers).where(eq(mcpServers.id, id)).limit(1);
    const row = rows[0];
    return row ? rowToServer(row) : undefined;
  }

  async getServerByName(tx: Transaction, name: string): Promise<McpServer | undefined> {
    const rows = await tx.select().from(mcpServers).where(eq(mcpServers.name, name)).limit(1);
    const row = rows[0];
    return row ? rowToServer(row) : undefined;
  }

  async listServers(tx: Transaction): Promise<readonly McpServer[]> {
    const rows = await tx.select().from(mcpServers).orderBy(mcpServers.name);
    return rows.map(rowToServer);
  }

  async listServerStatuses(tx: Transaction): Promise<readonly McpServerStatus[]> {
    const rows = await tx
      .select({
        server: mcpServers,
        toolCount: count(mcpServerTools.id),
        approvedToolCount: sql<number>`count(*) filter (where ${mcpServerTools.approvalStatus} = 'approved')`,
      })
      .from(mcpServers)
      .leftJoin(mcpServerTools, eq(mcpServerTools.serverId, mcpServers.id))
      .groupBy(mcpServers.id)
      .orderBy(mcpServers.name);
    return rows.map((r) => ({
      ...rowToServer(r.server),
      toolCount: Number(r.toolCount),
      approvedToolCount: Number(r.approvedToolCount),
    }));
  }

  async listApprovedToolPins(tx: Transaction): Promise<readonly ApprovedToolPin[]> {
    const rows = await tx
      .select({ server: mcpServers, pin: mcpServerTools })
      .from(mcpServerTools)
      .innerJoin(mcpServers, eq(mcpServerTools.serverId, mcpServers.id))
      .where(
        and(
          eq(mcpServers.enabled, true),
          eq(mcpServers.approvalStatus, "approved"),
          eq(mcpServerTools.approvalStatus, "approved"),
        ),
      )
      .orderBy(mcpServers.name, mcpServerTools.toolName);
    return rows.map((row) => ({ server: rowToServer(row.server), pin: rowToToolPin(row.pin) }));
  }

  async setEnabled(tx: Transaction, id: string, enabled: boolean): Promise<void> {
    await tx.update(mcpServers).set({ enabled }).where(eq(mcpServers.id, id));
  }

  async markServerPrivate(tx: Transaction, id: string): Promise<boolean> {
    const marked = await tx
      .update(mcpServers)
      .set({ private: true })
      .where(and(eq(mcpServers.id, id), eq(mcpServers.private, false)))
      .returning({ id: mcpServers.id });
    return marked.length > 0;
  }

  async setServerApprovalStatus(
    tx: Transaction,
    id: string,
    status: McpServerApprovalStatus,
  ): Promise<void> {
    await tx.update(mcpServers).set({ approvalStatus: status }).where(eq(mcpServers.id, id));
  }

  async recordLastConnected(tx: Transaction, id: string, at: Date): Promise<void> {
    await tx
      .update(mcpServers)
      .set({ lastConnectedAt: at, lastError: null })
      .where(eq(mcpServers.id, id));
  }

  async recordLastError(tx: Transaction, id: string, error: string): Promise<void> {
    await tx.update(mcpServers).set({ lastError: error }).where(eq(mcpServers.id, id));
  }

  async upsertToolPin(
    tx: Transaction,
    params: {
      serverId: string;
      toolName: string;
      schemaHash: string;
      schemaSnapshot: ToolSchemaSnapshot;
      approvalStatus: McpToolApprovalStatus;
    },
  ): Promise<McpToolPin> {
    const row = single(
      await tx
        .insert(mcpServerTools)
        .values({
          serverId: params.serverId,
          toolName: params.toolName,
          schemaHash: params.schemaHash,
          schemaSnapshot: params.schemaSnapshot,
          approvalStatus: params.approvalStatus,
        })
        .onConflictDoUpdate({
          target: [mcpServerTools.serverId, mcpServerTools.toolName],
          set: {
            schemaHash: params.schemaHash,
            schemaSnapshot: params.schemaSnapshot,
            approvalStatus: params.approvalStatus,
          },
        })
        .returning(),
    );
    return rowToToolPin(row);
  }

  async getToolPins(tx: Transaction, serverId: string): Promise<readonly McpToolPin[]> {
    const rows = await tx
      .select()
      .from(mcpServerTools)
      .where(eq(mcpServerTools.serverId, serverId))
      .orderBy(mcpServerTools.toolName);
    return rows.map(rowToToolPin);
  }

  async setToolApproval(
    tx: Transaction,
    serverId: string,
    toolName: string,
    status: McpToolApprovalStatus,
  ): Promise<boolean> {
    const updated = await tx
      .update(mcpServerTools)
      .set({ approvalStatus: status })
      .where(and(eq(mcpServerTools.serverId, serverId), eq(mcpServerTools.toolName, toolName)))
      .returning({ id: mcpServerTools.id });
    return updated.length > 0;
  }

  async deleteToolPin(tx: Transaction, serverId: string, toolName: string): Promise<void> {
    await tx
      .delete(mcpServerTools)
      .where(and(eq(mcpServerTools.serverId, serverId), eq(mcpServerTools.toolName, toolName)));
  }

  async syncServerApproval(
    tx: Transaction,
    params: {
      serverId: string;
      snapshots: readonly {
        toolName: string;
        schemaHash: string;
        schemaSnapshot: ToolSchemaSnapshot;
      }[];
    },
  ): Promise<void> {
    const existing = await tx
      .select()
      .from(mcpServerTools)
      .where(eq(mcpServerTools.serverId, params.serverId));
    const existingByName = new Map(existing.map((p) => [p.toolName, p]));
    const incomingNames = new Set(params.snapshots.map((s) => s.toolName));

    for (const snap of params.snapshots) {
      const prev = existingByName.get(snap.toolName);
      // Pinning rule: identical hash → preserve prior approval status; new
      // or mutated → pending. The operator must explicitly re-approve a
      // changed tool — we never silently transition pending → approved on
      // schema drift.
      const status: McpToolApprovalStatus =
        prev && prev.schemaHash === snap.schemaHash ? prev.approvalStatus : "pending";
      await tx
        .insert(mcpServerTools)
        .values({
          serverId: params.serverId,
          toolName: snap.toolName,
          schemaHash: snap.schemaHash,
          schemaSnapshot: snap.schemaSnapshot,
          approvalStatus: status,
        })
        .onConflictDoUpdate({
          target: [mcpServerTools.serverId, mcpServerTools.toolName],
          set: {
            schemaHash: snap.schemaHash,
            schemaSnapshot: snap.schemaSnapshot,
            approvalStatus: status,
          },
        });
    }

    for (const pin of existing) {
      if (!incomingNames.has(pin.toolName)) {
        await tx
          .delete(mcpServerTools)
          .where(
            and(
              eq(mcpServerTools.serverId, params.serverId),
              eq(mcpServerTools.toolName, pin.toolName),
            ),
          );
      }
    }

    await tx
      .update(mcpServers)
      .set({ approvalStatus: "approved" })
      .where(eq(mcpServers.id, params.serverId));
  }
}

// --- Row mappers ---

function rowToServer(row: typeof mcpServers.$inferSelect): McpServer {
  return {
    id: row.id,
    name: row.name,
    config: row.config,
    enabled: row.enabled,
    approvalStatus: row.approvalStatus,
    private: row.private,
    lastConnectedAt: row.lastConnectedAt,
    lastError: row.lastError,
    createdAt: row.createdAt,
  };
}

function rowToToolPin(row: typeof mcpServerTools.$inferSelect): McpToolPin {
  return {
    id: row.id,
    serverId: row.serverId,
    toolName: row.toolName,
    schemaHash: row.schemaHash,
    schemaSnapshot: row.schemaSnapshot,
    approvalStatus: row.approvalStatus,
    createdAt: row.createdAt,
  };
}
