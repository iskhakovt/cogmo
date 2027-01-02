import { and, count, eq, isNotNull, ne, sql } from "drizzle-orm";
import * as R from "remeda";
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
  type PinnedToolSnapshot,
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

/** What an approval of one definition came to. */
export type ToolApproval =
  | { kind: "approved"; toolName: string }
  /** The tool's definition is no longer the one the approval was for. */
  | { kind: "stale"; toolName: string }
  | { kind: "not_found" };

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

  /** The tools that changed since they were approved and wait for it again, by server and name. */
  listChangedTools(tx: Transaction): Promise<readonly { serverName: string; pin: McpToolPin }[]>;

  /**
   * The approved pins of every enabled, approved server, each with its server,
   * ordered by server name, then tool name. Hot path: called from resolveTools.
   */
  listApprovedToolPins(tx: Transaction): Promise<readonly ApprovedToolPin[]>;

  setEnabled(tx: Transaction, id: string, enabled: boolean): Promise<void>;

  /** Mark a server private. Returns whether it wasn't before; the caller checks it exists. */
  markServerPrivate(tx: Transaction, id: string): Promise<boolean>;

  /** Let a stdio server run. Returns whether it wasn't trusted before; the caller checks it exists. */
  trustServer(tx: Transaction, id: string): Promise<boolean>;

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

  /** The pin of a server's tool. */
  getToolPin(tx: Transaction, serverId: string, toolName: string): Promise<McpToolPin | undefined>;

  /** The pin `pinId`, and the name of its server. */
  getToolPinById(
    tx: Transaction,
    pinId: string,
  ): Promise<{ serverName: string; pin: McpToolPin } | undefined>;

  /**
   * Approve the tool's definition whose hash starts with `revision`. Any other
   * is left as it is: the owner approved what they were shown.
   */
  approveTool(tx: Transaction, params: { pinId: string; revision: string }): Promise<ToolApproval>;

  /**
   * Hide a tool. Returns `false` if no pin exists for `(serverId, toolName)`,
   * so that a mistyped name isn't confirmed.
   */
  rejectTool(tx: Transaction, serverId: string, toolName: string): Promise<boolean>;

  /**
   * Pin as `pending` every approved or pending tool that `listed` has under
   * another definition, keeping the last approved one beside it. A rejected
   * tool stays as it is. Returns the names of
   * those that were approved until now.
   */
  recordToolChanges(
    tx: Transaction,
    serverId: string,
    listed: ReadonlyArray<PinnedToolSnapshot>,
  ): Promise<ReadonlyArray<string>>;

  /** Remove a single pin (when a tool disappears from the server's listTools). */
  deleteToolPin(tx: Transaction, serverId: string, toolName: string): Promise<void>;

  /**
   * Atomic counterpart to the per-row `upsertToolPin` / `deleteToolPin` /
   * `setServerApprovalStatus` triplet. In a single transaction:
   *   1. read existing pins for `serverId`,
   *   2. for each incoming snapshot — upsert with `approvalStatus = "pending"`
   *      unless the existing pin's `schemaHash` matches (in which case the
   *      prior approval status is preserved verbatim); the approved definition
   *      of a tool that changed stays beside the new one,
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
      snapshots: ReadonlyArray<PinnedToolSnapshot>;
    },
  ): Promise<void>;
}

// --- Implementation ---

/** A tool whose definition changed after it was approved, and that nobody has decided on since. */
const AWAITS_REAPPROVAL = and(
  eq(mcpServerTools.approvalStatus, "pending"),
  isNotNull(mcpServerTools.approvedSnapshot),
);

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
    const changed = await tx
      .select({ serverId: mcpServerTools.serverId, toolName: mcpServerTools.toolName })
      .from(mcpServerTools)
      .where(AWAITS_REAPPROVAL)
      .orderBy(mcpServerTools.toolName);
    const changedByServer = R.groupBy(changed, (c) => c.serverId);
    return rows.map((r) => ({
      ...rowToServer(r.server),
      toolCount: Number(r.toolCount),
      approvedToolCount: Number(r.approvedToolCount),
      changedTools: (changedByServer[r.server.id] ?? []).map((c) => c.toolName),
    }));
  }

  async listChangedTools(
    tx: Transaction,
  ): Promise<readonly { serverName: string; pin: McpToolPin }[]> {
    const rows = await tx
      .select({ serverName: mcpServers.name, pin: mcpServerTools })
      .from(mcpServerTools)
      .innerJoin(mcpServers, eq(mcpServers.id, mcpServerTools.serverId))
      .where(AWAITS_REAPPROVAL)
      .orderBy(mcpServers.name, mcpServerTools.toolName);
    return rows.map(({ serverName, pin }) => ({ serverName, pin: rowToToolPin(pin) }));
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

  async trustServer(tx: Transaction, id: string): Promise<boolean> {
    const trusted = await tx
      .update(mcpServers)
      .set({ trusted: true })
      .where(and(eq(mcpServers.id, id), eq(mcpServers.trusted, false)))
      .returning({ id: mcpServers.id });
    return trusted.length > 0;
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
            approvedSnapshot: null,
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

  async getToolPin(
    tx: Transaction,
    serverId: string,
    toolName: string,
  ): Promise<McpToolPin | undefined> {
    const rows = await tx
      .select()
      .from(mcpServerTools)
      .where(and(eq(mcpServerTools.serverId, serverId), eq(mcpServerTools.toolName, toolName)));
    return rows.map(rowToToolPin)[0];
  }

  async getToolPinById(
    tx: Transaction,
    pinId: string,
  ): Promise<{ serverName: string; pin: McpToolPin } | undefined> {
    const rows = await tx
      .select({ serverName: mcpServers.name, pin: mcpServerTools })
      .from(mcpServerTools)
      .innerJoin(mcpServers, eq(mcpServers.id, mcpServerTools.serverId))
      .where(eq(mcpServerTools.id, pinId));
    return rows.map(({ serverName, pin }) => ({ serverName, pin: rowToToolPin(pin) }))[0];
  }

  async approveTool(
    tx: Transaction,
    { pinId, revision }: { pinId: string; revision: string },
  ): Promise<ToolApproval> {
    const rows = await tx.select().from(mcpServerTools).where(eq(mcpServerTools.id, pinId));
    const pin = rows[0];
    if (pin === undefined) return { kind: "not_found" };
    const { toolName, schemaHash } = pin;
    if (!schemaHash.startsWith(revision)) return { kind: "stale", toolName };
    // A definition pinned since the read raises 40001, and the retry reads it.
    await tx
      .update(mcpServerTools)
      .set({ approvalStatus: "approved", approvedSnapshot: null })
      .where(and(eq(mcpServerTools.id, pinId), eq(mcpServerTools.schemaHash, schemaHash)));
    return { kind: "approved", toolName };
  }

  async rejectTool(tx: Transaction, serverId: string, toolName: string): Promise<boolean> {
    const pin = await this.getToolPin(tx, serverId, toolName);
    if (pin === undefined) return false;
    await tx
      .update(mcpServerTools)
      .set({
        approvalStatus: "rejected",
        // So that approving a later definition still shows what changed.
        ...(pin.approvalStatus === "approved" && { approvedSnapshot: pin.schemaSnapshot }),
      })
      .where(eq(mcpServerTools.id, pin.id));
    return true;
  }

  async recordToolChanges(
    tx: Transaction,
    serverId: string,
    listed: ReadonlyArray<PinnedToolSnapshot>,
  ): Promise<ReadonlyArray<string>> {
    const pins = await tx
      .select()
      .from(mcpServerTools)
      .where(
        and(eq(mcpServerTools.serverId, serverId), ne(mcpServerTools.approvalStatus, "rejected")),
      );
    const pinned = new Map(pins.map((pin) => [pin.toolName, pin]));
    const changed = listed.flatMap((now) => {
      const pin = pinned.get(now.toolName);
      return pin === undefined || pin.schemaHash === now.schemaHash ? [] : [{ now, pin }];
    });
    for (const { now, pin } of changed) {
      await tx
        .update(mcpServerTools)
        .set({
          schemaHash: now.schemaHash,
          schemaSnapshot: now.schemaSnapshot,
          approvalStatus: "pending",
          approvedSnapshot:
            pin.approvalStatus === "approved" ? pin.schemaSnapshot : pin.approvedSnapshot,
        })
        .where(
          and(
            eq(mcpServerTools.id, pin.id),
            eq(mcpServerTools.approvalStatus, pin.approvalStatus),
            eq(mcpServerTools.schemaHash, pin.schemaHash),
          ),
        );
    }
    // Pages that overlap list a tool twice.
    return R.unique(
      changed.filter(({ pin }) => pin.approvalStatus === "approved").map(({ pin }) => pin.toolName),
    );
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
      snapshots: ReadonlyArray<PinnedToolSnapshot>;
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
      const approvedSnapshot =
        prev?.approvalStatus === "approved" && status === "pending"
          ? prev.schemaSnapshot
          : (prev?.approvedSnapshot ?? null);
      await tx
        .insert(mcpServerTools)
        .values({
          serverId: params.serverId,
          toolName: snap.toolName,
          schemaHash: snap.schemaHash,
          schemaSnapshot: snap.schemaSnapshot,
          approvalStatus: status,
          approvedSnapshot,
        })
        .onConflictDoUpdate({
          target: [mcpServerTools.serverId, mcpServerTools.toolName],
          set: {
            schemaHash: snap.schemaHash,
            schemaSnapshot: snap.schemaSnapshot,
            approvalStatus: status,
            approvedSnapshot,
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
    trusted: row.trusted,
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
    approvedSnapshot: row.approvedSnapshot,
    createdAt: row.createdAt,
  };
}
