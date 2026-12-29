import { err, ok, type Result, ResultAsync } from "neverthrow";
import { match, P } from "ts-pattern";
import { uniqueViolationAs } from "../agent/store/errors.js";
import { type ProfileToolSet, profileToolMatcher } from "../agent/tool-matchers.js";
import type { ToolSpec } from "../agent/tools.js";
import type { Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import type { SecretsStore } from "../secrets/store/index.js";
import { describeError } from "../util/describe-error.js";
import { mcpDescriptorToToolSpec } from "./adapter.js";
import { hashToolSchema } from "./approval.js";
import { McpConnectionPool } from "./client/pool.js";
import type { Runner } from "./client/runner.js";
import {
  composeMcpToolName,
  type McpServer,
  type McpServerSpec,
  type McpServerStatus,
  validateServerName,
} from "./config.js";
import {
  describeMcpPoolError,
  type McpAddServerError,
  type McpApproveServerError,
} from "./errors.js";
import { MCP_SERVER_NAME_CONSTRAINT, type McpStore } from "./store/index.js";

export interface ResolveToolsParams {
  /** The turn's profile. An empty tool set surfaces no MCP tool. */
  profile: ProfileToolSet;
  /** Override the registry's default tool budget for this call. */
  budget?: number;
}

export interface McpRegistry {
  start(): Promise<void>;
  stop(): Promise<void>;
  /**
   * Build the per-turn MCP tool list. Surfaces a tool only when:
   *   1. its server is `enabled` AND `approval_status = approved`,
   *   2. its pin's `approval_status = approved`,
   *   3. its composed name (`mcp__<server>__<tool>`) is one the profile offers,
   *   4. a private server's, only when the profile is private too,
   *   5. it survives the alphabetical-cap at `budget` (or the registry default).
   */
  resolveTools(params: ResolveToolsParams): Promise<readonly ToolSpec[]>;

  addServer(spec: McpServerSpec): Promise<Result<McpServer, McpAddServerError>>;
  removeServer(id: string): Promise<void>;
  listServers(): Promise<readonly McpServerStatus[]>;
  /**
   * Configured tool budget — the alphabetical drop cap applied per
   * `resolveTools` call. Exposed so admin commands can warn operators
   * when the merged approved-tool count exceeds it.
   */
  toolBudget(): number;
  /**
   * Connect, refresh the tool pin set against the server's current `listTools`
   * (added → pending; mutated → pending; removed → deleted; unchanged → keep
   * existing approval status), and flip the server's own approval to
   * `approved`. Per-tool approval still requires `approveTool`.
   *
   * Resets any prior `unhealthy` pool state — operator action implies the
   * intent to retry.
   */
  approveServer(id: string): Promise<Result<void, McpApproveServerError>>;
  /**
   * Flip a single tool to `approved`. Returns `true` if the pin existed and
   * was updated, `false` if no pin exists for `(serverId, toolName)`. The
   * boolean lets the operator-facing layer distinguish "approved" from
   * "the tool name was a typo" — without it, Postgres reports a zero-row
   * UPDATE as success and the operator gets a false-positive confirmation.
   */
  approveTool(serverId: string, toolName: string): Promise<boolean>;
  /** Same not-found semantics as `approveTool`. */
  rejectTool(serverId: string, toolName: string): Promise<boolean>;
}

export interface McpRegistryOptions {
  store: McpStore;
  secrets: SecretsStore;
  runInTx: Transactor;
  runner: Runner;
  /** Per-call timeout for tool dispatch (ms). */
  callTimeoutMs: number;
  /** Idle eviction threshold (ms) — live connections idle longer get closed. */
  idleEvictionMs: number;
  /** Most sessions one server may have open; see `McpConnectionPoolOptions`. */
  maxSessionsPerServer: number;
  /** Maximum MCP tools surfaced per `resolveTools` call. */
  toolBudget: number;
}

export class McpRegistryImpl implements McpRegistry {
  #store: McpStore;
  #runInTx: Transactor;
  #pool: McpConnectionPool;
  #callTimeoutMs: number;
  #toolBudget: number;

  constructor(opts: McpRegistryOptions) {
    this.#store = opts.store;
    this.#runInTx = opts.runInTx;
    this.#callTimeoutMs = opts.callTimeoutMs;
    this.#toolBudget = opts.toolBudget;
    this.#pool = new McpConnectionPool({
      store: opts.store,
      secrets: opts.secrets,
      runInTx: opts.runInTx,
      runner: opts.runner,
      idleEvictionMs: opts.idleEvictionMs,
      maxSessionsPerServer: opts.maxSessionsPerServer,
    });
  }

  toolBudget(): number {
    return this.#toolBudget;
  }

  async start(): Promise<void> {
    // Connections are lazy; nothing to warm up. Reserved hook for future
    // eager-connect of latency-sensitive servers.
  }

  async stop(): Promise<void> {
    await this.#pool.close();
  }

  async resolveTools(params: ResolveToolsParams): Promise<readonly ToolSpec[]> {
    if (params.profile.toolSet.length === 0) return [];
    const offered = profileToolMatcher(params.profile);

    const pinned = await this.#runInTx((tx) => this.#store.listApprovedToolPins(tx));
    const tools = pinned
      .filter(
        ({ server, pin }) =>
          // A private profile's matcher offers a server's tool only by naming the server.
          (!server.private || params.profile.private) &&
          offered(composeMcpToolName(server.name, pin.toolName), "mcp"),
      )
      .map(({ server, pin }) =>
        mcpDescriptorToToolSpec({
          server,
          descriptor: {
            name: pin.toolName,
            description: pin.schemaSnapshot.description,
            inputSchema: pin.schemaSnapshot.inputSchema,
          },
          pool: this.#pool,
          timeoutMs: this.#callTimeoutMs,
        }),
      )
      .toSorted((a, b) => a.name.localeCompare(b.name));
    const budget = params.budget ?? this.#toolBudget;
    if (tools.length > budget) {
      logger.warn(
        { dropped: tools.slice(budget).map((t) => t.name), budget, total: tools.length },
        "MCP tool budget exceeded; dropping alphabetically",
      );
    }
    return tools.slice(0, budget);
  }

  async addServer(spec: McpServerSpec): Promise<Result<McpServer, McpAddServerError>> {
    const named = validateServerName(spec.name);
    if (named.isErr()) return err(named.error);
    // The violation aborts the whole transaction, which this call owns, so
    // it is matched outside `runInTx` rather than inside a savepoint.
    return uniqueViolationAs(
      MCP_SERVER_NAME_CONSTRAINT,
      { code: "name_taken", name: spec.name },
      () => this.#runInTx((tx) => this.#store.addServer(tx, spec)),
    );
  }

  /**
   * The row goes first: a connect that starts after it finds no server, and
   * the eviction then ends those in flight and closes the live sessions.
   */
  async removeServer(id: string): Promise<void> {
    await this.#runInTx((tx) => this.#store.removeServer(tx, id));
    await this.#pool.evict(id);
  }

  async listServers(): Promise<readonly McpServerStatus[]> {
    return this.#runInTx((tx) => this.#store.listServerStatuses(tx));
  }

  async approveServer(id: string): Promise<Result<void, McpApproveServerError>> {
    const server = await this.#runInTx((tx) => this.#store.getServerById(tx, id));
    if (!server) return err({ code: "server_not_found", serverId: id });

    // Operator action — clear any prior unhealthy state so connect retries.
    // `reset` is narrow by design: it only clears `unhealthy`, and leaves
    // conversations' live sessions open.
    this.#pool.reset(id);

    // A session of its own: the listing never runs in a conversation's.
    const session = await this.#pool.withSession(id, Symbol("approveServer"), async (connection) =>
      ok(
        await ResultAsync.fromPromise(
          connection.listTools(),
          (e): McpApproveServerError => ({
            code: "connection_failed",
            serverId: id,
            reason: describeError(e),
          }),
        ),
      ),
    );
    const listed = session
      .mapErr((error) =>
        match(error)
          .returnType<McpApproveServerError>()
          // Removed since the lookup above: before the connect, or during it.
          .with({ code: P.union("server_not_found", "evicted") }, () => ({
            code: "server_not_found",
            serverId: id,
          }))
          .with(
            {
              code: P.union(
                "server_unhealthy",
                "at_capacity",
                "pool_closed",
                "connect_failed",
                "session_ended",
              ),
            },
            (e) => ({
              code: "connection_failed",
              serverId: id,
              reason: describeMcpPoolError(e),
            }),
          )
          .exhaustive(),
      )
      .andThen((tools) => tools);
    if (listed.isErr()) return err(listed.error);

    const snapshots = listed.value.map((tool) => {
      const schemaSnapshot = {
        description: tool.description,
        inputSchema: tool.inputSchema,
      };
      return {
        toolName: tool.name,
        schemaHash: hashToolSchema(schemaSnapshot),
        schemaSnapshot,
      };
    });

    // One transaction: upsert all pins (preserving approved status when the
    // hash matches), delete pins for vanished tools, flip server status to
    // approved. Crash mid-sync can't leave the server `pending` with
    // partially-applied pins.
    await this.#runInTx((tx) =>
      this.#store.syncServerApproval(tx, { serverId: server.id, snapshots }),
    );
    return ok(undefined);
  }

  async approveTool(serverId: string, toolName: string): Promise<boolean> {
    return this.#runInTx((tx) => this.#store.setToolApproval(tx, serverId, toolName, "approved"));
  }

  async rejectTool(serverId: string, toolName: string): Promise<boolean> {
    return this.#runInTx((tx) => this.#store.setToolApproval(tx, serverId, toolName, "rejected"));
  }
}
