import { err, ok, type Result, ResultAsync } from "neverthrow";
import { match, P } from "ts-pattern";
import type { ToolProvider } from "../agent/live-tool-catalog.js";
import type { AnsweredFrom, Question } from "../agent/question.js";
import { uniqueViolationAs } from "../agent/store/errors.js";
import { type ProfileToolSet, profileToolMatcher } from "../agent/tool-matchers.js";
import type { ToolSpec } from "../agent/tools.js";
import type { Transaction, Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import type { SecretsStore } from "../secrets/store/index.js";
import { describeError } from "../util/describe-error.js";
import { mcpDescriptorToToolSpec } from "./adapter.js";
import { pinnedTools } from "./approval.js";
import { McpConnectionPool } from "./client/pool.js";
import type { Runner } from "./client/runner.js";
import {
  composeMcpToolName,
  isUntrustedStdio,
  type McpServer,
  type McpServerSpec,
  type McpServerStatus,
  type McpToolDescriptor,
  validateServerName,
} from "./config.js";
import {
  describeMcpPoolError,
  type McpAddServerError,
  type McpApproveServerError,
  type McpSessionEnded,
} from "./errors.js";
import { MCP_SERVER_NAME_CONSTRAINT, type McpStore, type ToolApproval } from "./store/index.js";
import { describeTooLongChange, toolChange } from "./tool-change.js";
import { checkToolDefinition, type ToolApprovalsWithdrawn } from "./tool-definitions.js";

export interface ResolveToolsParams {
  /** The turn's profile. An empty tool set surfaces no MCP tool. */
  profile: ProfileToolSet;
  /** Override the registry's default tool budget for this call. */
  budget?: number;
}

export interface McpRegistry extends ToolProvider {
  readonly source: "mcp";
  /** Warn of approved servers that can't start. Connections are lazy, so nothing connects here. */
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
   * `approved`. Per-tool approval still requires `approveTool`. A stdio server
   * the owner hasn't trusted is refused.
   *
   * Resets any prior `unhealthy` pool state — operator action implies the
   * intent to retry.
   */
  approveServer(id: string): Promise<Result<void, McpApproveServerError>>;
  /**
   * Approve a server's tool, unless it changed since it was approved: then
   * nothing is approved, and the answer is the question to put to the owner.
   * `stale` when its definition changed while this approved it.
   */
  approveToolOrAsk(serverId: string, toolName: string): Promise<ToolApprovalOrQuestion>;
  /**
   * What the owner is asked about the tools that changed since they were
   * approved. One whose change is too long to ask about says where to decide,
   * and has no button.
   */
  waitingToolChanges(): Promise<readonly Question[]>;
  /**
   * Approve the definition whose hash starts with `revision`, and no other,
   * unless its change is longer than a question shows. From a `page`, only a
   * tool `waitingToolChanges` asks about.
   */
  approveTool(
    params: { pinId: string; revision: string },
    answeredFrom: AnsweredFrom,
  ): Promise<ToolApproval | TooLongChange | { kind: "not_waiting"; toolName: string }>;
  /** Returns `false` if the server has no such tool. */
  rejectTool(serverId: string, toolName: string): Promise<boolean>;
}

/** A change too long to ask about, which only the CLI approves. */
export interface TooLongChange {
  kind: "too_long";
  serverName: string;
  toolName: string;
}

export type ToolApprovalOrQuestion =
  ToolApproval | { kind: "changed"; question: Question } | TooLongChange;

/** The most a page of an approval's listing may take. */
const LIST_TIMEOUT_MS = 60_000;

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
  /** Told of each tool a call finds changed, once per approval it loses. */
  onApprovalsWithdrawn: (withdrawn: ToolApprovalsWithdrawn) => void;
}

export class McpRegistryImpl implements McpRegistry {
  readonly source = "mcp";
  #store: McpStore;
  #runInTx: Transactor;
  #pool: McpConnectionPool;
  #callTimeoutMs: number;
  #toolBudget: number;
  #onApprovalsWithdrawn: McpRegistryOptions["onApprovalsWithdrawn"];

  constructor(opts: McpRegistryOptions) {
    this.#store = opts.store;
    this.#runInTx = opts.runInTx;
    this.#callTimeoutMs = opts.callTimeoutMs;
    this.#toolBudget = opts.toolBudget;
    this.#onApprovalsWithdrawn = opts.onApprovalsWithdrawn;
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
    const servers = await this.#runInTx((tx) => this.#store.listServers(tx));
    const refused = servers.filter((s) => s.approvalStatus === "approved" && isUntrustedStdio(s));
    if (refused.length > 0) {
      logger.warn(
        { servers: refused.map((s) => s.name) },
        "these approved MCP servers run as programs with Cogmo's own rights and won't start until you trust each with `cogmo mcp trust <server>`",
      );
    }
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
          pin,
          checkDefinition: (connection, ctx) =>
            checkToolDefinition(
              {
                store: this.#store,
                runInTx: this.#runInTx,
                timeoutMs: this.#callTimeoutMs,
                onApprovalsWithdrawn: this.#onApprovalsWithdrawn,
              },
              connection,
              {
                server,
                toolName: pin.toolName,
                ...(ctx !== undefined && {
                  signal: ctx.signal,
                  conversationId: ctx.conversationId,
                }),
              },
            ),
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
      (
        await ResultAsync.fromPromise(
          connection.listTools({ timeoutMs: LIST_TIMEOUT_MS }),
          (e): McpApproveServerError => ({
            code: "connection_failed",
            serverId: id,
            reason: describeError(e),
          }),
        )
      ).match<Result<Result<readonly McpToolDescriptor[], McpApproveServerError>, McpSessionEnded>>(
        // An ended session is listed once more, in a new one.
        (listing) => listing.map((tools) => ok(tools)),
        (failed) => ok(err(failed)),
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
          .with({ code: "untrusted_stdio" }, (e) => e)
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

    const snapshots = pinnedTools(listed.value);

    // One transaction: upsert all pins (preserving approved status when the
    // hash matches), delete pins for vanished tools, flip server status to
    // approved. Crash mid-sync can't leave the server `pending` with
    // partially-applied pins.
    await this.#runInTx((tx) =>
      this.#store.syncServerApproval(tx, { serverId: server.id, snapshots }),
    );
    return ok(undefined);
  }

  async approveToolOrAsk(serverId: string, toolName: string): Promise<ToolApprovalOrQuestion> {
    const found = await this.#runInTx(async (tx) => {
      const pin = await this.#store.getToolPin(tx, serverId, toolName);
      return pin && (await this.#store.getToolPinById(tx, pin.id));
    });
    if (!found) return { kind: "not_found" };
    const { serverName, pin } = found;
    return (
      match(toolChange(serverName, pin))
        .returnType<Promise<ToolApprovalOrQuestion>>()
        // A transaction of its own, whose retry still approves the definition read above.
        .with({ kind: "none" }, () =>
          this.#runInTx((tx) =>
            this.#approveShown(tx, { pinId: pin.id, revision: pin.schemaHash }),
          ),
        )
        .with({ kind: "changed" }, async (changed) => changed)
        .with({ kind: "too_long" }, async ({ kind }) => ({ kind, serverName, toolName }))
        .exhaustive()
    );
  }

  async waitingToolChanges(): Promise<readonly Question[]> {
    const changed = await this.#runInTx((tx) => this.#store.listChangedTools(tx));
    return changed.flatMap(({ serverName, pin }) =>
      match(toolChange(serverName, pin))
        .returnType<Question[]>()
        // Changed, and changed back.
        .with({ kind: "none" }, () => [])
        .with({ kind: "changed" }, ({ question }) => [question])
        .with({ kind: "too_long" }, () => [
          { text: describeTooLongChange({ serverName, toolName: pin.toolName }), buttons: [] },
        ])
        .exhaustive(),
    );
  }

  async approveTool(
    params: { pinId: string; revision: string },
    answeredFrom: AnsweredFrom,
  ): Promise<ToolApproval | TooLongChange | { kind: "not_waiting"; toolName: string }> {
    return this.#runInTx(async (tx) => {
      const found = await this.#store.getToolPinById(tx, params.pinId);
      if (answeredFrom === "page" && found?.pin.schemaHash.startsWith(params.revision)) {
        const { serverName, pin } = found;
        const waits =
          pin.approvalStatus === "pending" && toolChange(serverName, pin).kind !== "none";
        if (!waits) return { kind: "not_waiting", toolName: pin.toolName };
      }
      return this.#approveShown(tx, params);
    });
  }

  /** Approve that definition, unless its change is longer than a question shows. */
  async #approveShown(
    tx: Transaction,
    params: { pinId: string; revision: string },
  ): Promise<ToolApproval | TooLongChange> {
    const found = await this.#store.getToolPinById(tx, params.pinId);
    if (found?.pin.schemaHash.startsWith(params.revision)) {
      const { serverName, pin } = found;
      const { kind } = toolChange(serverName, pin);
      if (kind === "too_long") return { kind, serverName, toolName: pin.toolName };
    }
    return this.#store.approveTool(tx, params);
  }

  async rejectTool(serverId: string, toolName: string): Promise<boolean> {
    return this.#runInTx((tx) => this.#store.rejectTool(tx, serverId, toolName));
  }
}
