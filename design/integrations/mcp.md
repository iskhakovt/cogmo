# MCP Integration

Model Context Protocol client layer. Lets users add third-party MCP servers (GitHub, Gmail, Calendar, Linear, Slack, etc.) declaratively, exposes their tools through the existing `ToolRegistry` contract, scopes them per-profile, and survives server crashes.

## Status

| Phase | Scope | Marker |
|-|-|-|
| A — core | stdio transport, host runner, schema pins taken at approval, profile globs, budget, secrets injection, `/mcp` admin commands | `[confirmed]` |
| A — pin enforcement | comparing a server's tools with their pins when it connects and when they change | `[proposed]`, not built |
| B — security | container runner for `untrusted`, egress allowlist | `[proposed]` |
| C — remote | Streamable-HTTP transport, manual-token auth via `SecretRef` headers, explicit `terminateSession` on close | `[confirmed]` |
| D — auth | OAuth 2.1 + DCR + refresh persistence | `[research]` |
| E — eval | Resources / prompts | `[research]` |

## Goals & non-goals

**Goals.** Long-lived MCP client layer, declarative server config in DB, per-profile glob filtering, hard tool budget, schema pinning against rug-pull, sandboxed execution for untrusted servers (Phase B), secrets via the encrypted secrets table, no MCP-shape leakage above the `McpRegistry` facade.

**Non-goals (deferred, justified).**
- **Resources & prompts primitives.** ~80% of real servers ship tools-only ([digitalapplied.com 2026 stats](https://www.digitalapplied.com/blog/mcp-adoption-statistics-2026-model-context-protocol)). The client declares no capabilities and surfaces neither to the agent until a concrete use case appears.
- **OAuth Dynamic Client Registration.** Manual token entry in v1; OAuth in Phase D.
- **Hindsight via MCP.** Hindsight stays on its native HTTP client (`MemoryProvider`). See [Hindsight: native client, not MCP](#hindsight-native-client-not-mcp).
- **Public plugin marketplace / deep-link install.** Out of scope until UX exists.
- **WASM tool execution.** Tracked separately under [integrations.md → Plugin Extensibility](../integrations.md#plugin-extensibility-research).

## Architecture

### Module layout

New module: `src/mcp/`. Owns its store, client pool, ToolSpec adapter. The orchestrator imports a single facade.

```
src/mcp/
  store/
    schema.ts            # mcp_servers, mcp_server_tools tables
    index.ts             # McpStore interface + Drizzle impl
  client/
    transport.ts         # transport factory (stdio | http; refuses sse)
    client.ts            # thin wrapper over @modelcontextprotocol/sdk Client
    pool-state.ts        # per-server entry (health, sessions) as a pure state machine
    pool.ts              # process-scoped connection pool: drives the machine, carries out its effects
    runner.ts            # connects a server; stdio servers run as host subprocesses
  registry.ts            # McpRegistry: facade consumed by handle-message
  adapter.ts             # McpToolAdapter: ToolSpec → MCP callTool
  approval.ts            # tool-schema hash, and a pin diff no production code calls
  config.ts              # zod schemas for server config + glob matchers
  errors.ts              # pool, addServer and approveServer error unions
  mark-server-private.ts # `cogmo mcp private`
  private-server-secret.ts # whether a private server's config names a secret
```

**Boundary rule.** `src/agent/` depends on `McpRegistry` (interface), never on `@modelcontextprotocol/sdk` directly. Same pattern as `MemoryProvider` and `LlmProvider`.

### Where it slots in

| Cogmo surface | MCP integration |
|-|-|
| `ToolRegistry` ([src/agent/tools.ts](../../apps/server/src/agent/tools.ts)) | Stays static, in-process tools only. MCP tools are merged at request time. |
| The turn's tool list ([live-tool-catalog.ts](../../apps/server/src/agent/handle-message/live-tool-catalog.ts)) | `buildLiveToolCatalog` merges MCP tools with the native and skill ones when a turn's inputs are frozen, and again in each tool call. The turn offers the frozen table. |
| `Service` ([src/agent/service.ts](../../apps/server/src/agent/service.ts)) | Unused: an MCP handler ignores the `Service` it is passed. |
| `profiles.toolSet` ([src/agent/store/schema/profiles.ts](../../apps/server/src/agent/store/schema/profiles.ts)) | Its globs cover MCP tools (`mcp__github__*`). |
| `secrets` ([src/secrets/store/schema.ts](../../apps/server/src/secrets/store/schema.ts)) | Per-server credentials stored as rows; resolved at spawn / request. |
| Sandbox ([sandbox.md](../sandbox.md)) | Phase B: reused for untrusted stdio servers. |
| LLM tool format ([src/llm/types.ts](../../apps/server/src/llm/types.ts)) | JSON Schema is already the lingua franca. MCP tool schemas pass through unchanged. |
| Durability | Each MCP call is an activity that settles its `turn_tool_results` row, under the adapted spec's `retry` class ([turn-workflow.md](../turn-workflow.md#tools-under-activities)). |

## Data model

### mcp_servers `[confirmed]`

```ts
// config validated via McpServerConfigSchema (Zod, discriminated union over `transport`)
{
  id: pk(),                                  // UUID v7
  createdAt: ts(),
  name: text("name").notNull().unique(),     // used in mcp__<name>__<tool>; /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/
  config: jsonbZod("config", McpServerConfigSchema).notNull(),
  //   { transport: "stdio", command, args, env: { [k]: McpValueSource } }
  //   { transport: "http",  url,    headers: { [k]: McpValueSource } }
  //   { transport: "sse",   url,    headers: { [k]: McpValueSource } }
  enabled: boolean("enabled").notNull(),
  private: boolean("private").notNull().default(false), // see Private servers; the default lets an older release still add one
  approvalStatus: pgEnum("pending" | "approved" | "needs_reapproval").notNull(),
  lastConnectedAt: timestamp("last_connected_at", { withTimezone: true }),
  lastError: text("last_error"),
}
```

Transport is **not** a separate column — the discriminator lives inside the JSONB blob. One source of truth; no risk of column/JSONB drift. If transport-keyed indexing becomes useful later, add the column with a CHECK that mirrors the JSONB.

Trust is also **not** a column. See [Trust model](#trust-model-proposed).

`name` uniqueness + the `/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/` regex gate the tool-naming convention (`mcp__<name>__<tool>`).

`McpValueSource` is a discriminated union over `kind`: `{kind:"literal", value}` or `{kind:"secret", name}`. Lets `env`/`headers` mix constants with encrypted secret refs in the same map.

### mcp_server_tools `[confirmed]`

Schema pin + per-tool approval. One row per tool exposed by a server.

```ts
{
  id: pk(),
  createdAt: ts(),
  serverId: uuid("server_id").references(() => mcpServers.id, { onDelete: "cascade" }).notNull(),
  toolName: text("tool_name").notNull(),     // server-local, without mcp__ prefix
  schemaHash: text("schema_hash").notNull(), // sha256({ description, inputSchema })
  schemaSnapshot: jsonbZod("schema_snapshot", ToolSchemaSnapshotSchema).notNull(),
  approvalStatus: pgEnum("pending" | "approved" | "rejected").notNull(),
  // unique(server_id, tool_name)
}
```

The pin is what the model is offered: `resolveTools` builds each tool from `schema_snapshot`, not from what the server lists today. So a server that rewrites a description or an input schema (a rug-pull: safe on day 1, exfiltrating on day 7) doesn't get the new text to the model until someone runs `/mcp approve` again, and then the changed tool goes back to `pending`. What the server does with a call is outside the pin's reach, and nothing notices the change in between: see [Schema pins](#schema-pins).

### Profile filtering

`profiles.toolSet` covers native and MCP tools alike. An entry is an exact name or a glob (`"mcp__github__*"`, `"mcp__linear__list_*"`; `src/agent/tool-matchers.ts`).

### Private servers `[confirmed]`

`mcp_servers.private` marks a server whose data must stay with the profiles meant to have it. A private server's tools are offered only to a [private profile](../agents.md#private-profiles-confirmed) whose `tool_set` names the server: an entry that starts with a literal `mcp__<server>__` and matches the tool. `*`, `mcp__*` and `!x` never offer them. `resolveTools({ profile, budget })` takes the profile's `toolSet` and `private`, and applies this where it applies the globs.

- **Its secrets are its own.** `ctx.secrets.get` refuses a name any private server's config refers to, whatever the skill's manifest declares, as it refuses the egress CA's, and the egress proxy never fills one in for a skill that binds it. Removing the server ends that; the secret's row stays. Another server may name the same secret, which is the operator's to decide, and its tools then reach what the secret opens.
- **Setting it.** `cogmo mcp private <server>`. It lists the private profiles that name the server, the profiles its tools are withheld from because they aren't private, the secrets skills are refused, and the servers that share one and aren't private. `cogmo profile tools` warns when a profile that isn't private names a private server. `/mcp list` shows the mark. Nothing takes it off but removing the server; one added again starts without tools and without the mark.
- **From before the mark.** A conversation under a profile that isn't private keeps what it read, and the Observer may still extract it. Mark a new server before storing its credential and before `/mcp approve`, while it has nothing to give away. A skill could have read the credential of one already in use: replace it where it was issued, then with `cogmo secrets set`.

A call that listed the tools before the mark finishes; the next finds none.

### Secrets

Reuse `secrets` ([infrastructure.md](../infrastructure.md)) verbatim. `McpServerConfigSchema` references secrets by name through a typed `SecretRef`:

```ts
// `env` and `headers` are Record<string, McpValueSource>, where:
type McpValueSource =
  | { kind: "literal"; value: string }
  | { kind: "secret"; name: string };

// example stdio config
{
  transport: "stdio",
  command: "npx",
  args: ["@modelcontextprotocol/server-github"],
  env: {
    GITHUB_PERSONAL_ACCESS_TOKEN: { kind: "secret", name: "mcp:github:token" },
    NODE_ENV: { kind: "literal", value: "production" },
  },
}
```

The runner resolves and injects at spawn time. Naming convention `mcp:<server>:<key>` is not enforced on a reference, so a config can name any secret already stored. The value is stored with `cogmo secrets set <name>`, which creates an `mcp:` row only when a server's config refers to it ([infrastructure.md](../infrastructure.md#replacing-a-secret-confirmed)), so it never passes through chat.

This avoids OpenCode's `{env:VAR}` interpolation hack — typed `SecretRef` is cleaner than string-templating.

## Interfaces

### McpRegistry (orchestrator-facing)

```ts
export interface McpRegistry {
  start(): Promise<void>;                    // process boot
  stop(): Promise<void>;                     // process shutdown

  // per conversation turn — returns ToolSpecs to merge with native registry
  resolveTools(params: {
    profile: ProfileToolSet;                 // { toolSet, private }; an empty tool set = no MCP tools
    budget?: number;                         // overrides the registry's cap for this call
  }): Promise<readonly ToolSpec[]>;

  // admin operations: Telegram's /mcp, the web UI's list, the conversation status
  addServer(spec: McpServerSpec): Promise<Result<McpServer, McpAddServerError>>;
  removeServer(id: string): Promise<void>;
  listServers(): Promise<readonly McpServerStatus[]>;
  approveServer(id: string): Promise<Result<void, McpApproveServerError>>;
  toolBudget(): number;
  approveTool(serverId: string, toolName: string): Promise<boolean>; // false: no such pin
  rejectTool(serverId: string, toolName: string): Promise<boolean>;
}

type McpAddServerError =
  | { code: "invalid_name"; name: string; reason: string }
  | { code: "name_taken"; name: string };

type McpApproveServerError =
  | { code: "server_not_found"; serverId: string }        // gone before or during the connect
  | { code: "connection_failed"; serverId: string; reason: string }; // connect or listTools
```

Expected failures are values. A database failure in the registry's own reads throws; one in the pool's server lookup surfaces as `connection_failed`.

The turn's tool list merges them (`src/agent/handle-message/live-tool-catalog.ts`):

```ts
const mcpTools = await mcpRegistry.resolveTools({ profile });
return composeTurnTools({ builtIns, skillTools, mcpTools, profile });
```

`ToolRegistry` stays static. The merge runs when a turn's inputs are frozen and again in each tool call.

### McpConnection (internal)

```ts
interface McpConnection {
  callTool(name: string, input: unknown, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<Result<unknown, McpSessionEnded>>;
  listTools(): Promise<readonly McpToolDescriptor[]>;
  onToolsChanged(cb: () => void): () => void;
  onClose(cb: () => void): () => void;
  close(): Promise<void>;
}
```

Tool naming: **`mcp__<server>__<tool>`** (Claude Code convention). Stable, glob-friendly, escape-safe through Telegram (already handled by [src/transport/adapters/telegram/adapter.ts](../../apps/server/src/transport/adapters/telegram/adapter.ts) plain-text fallback).

## Lifecycle

### Process boot

`McpRegistry.start()` does nothing. A conversation's first call to a server opens its session.

### Connection establishment (lazy)

On first call to a server's tool:
1. Pool checks for the conversation's live session. None → runner spawns subprocess (or opens HTTP transport).
2. The SDK client's `connect()` runs the `initialize` handshake.
3. The call is dispatched.

### Schema pins

`/mcp approve <server>` is the only thing that lists a server's tools. In one transaction it pins each tool's hash and schema and approves the server: an unchanged tool keeps its approval, a new or changed one becomes `pending`, and a vanished one loses its row. `/mcp approve <server> <tool>` then approves each tool.

**Not built `[proposed]`:** comparing the server's tools with their pins when it connects and when it announces a change, marking it `needs_reapproval`, and failing its calls until it is approved again. `diffPins`, `needs_reapproval` and `onToolsChanged` exist and have no production caller (`todo.md`: "Enforce MCP schema pins at connect and call time").

### Tool dispatch

- Per-call timeout (`MCP_CALL_TIMEOUT_MS`, default **30s** — Claude Code's #1 failure mode is the missing timeout, [issue #15945](https://github.com/anthropics/claude-code/issues/15945)).
- On timeout: the SDK sends `notifications/cancelled` and stops waiting, as the MCP spec directs; the connection stays open and the handler rejects the call, so the model gets an `is_error` tool_result.
- The limit covers `tools/call` alone. The connect before it, and the `tools/list` of `/mcp approve`, have the SDK's default of 60s.
- A JSON-RPC error answering the call with `InvalidParams` or `MethodNotFound` is the server refusing it, and rejects the same way. Any other `McpError` (a closed connection, a server-internal error) throws.
- A call in an HTTP session that is answered 404 runs once more, in a new session ([Connection pool](#connection-pool-confirmed) → Ended session).
- On transport close, the in-flight call fails with a tool error and the next call reconnects; two failed connects in a row mark the server unhealthy.
- A settled MCP call is never run again: the server is non-deterministic, and the turn reads the stored result back. One whose result was lost follows its `retry` class ([turn-workflow.md](../turn-workflow.md#tools-under-activities)).

### Configuration changes

A server can be added, approved, marked private and removed. Removal closes its sessions. Nothing edits a config or disables a server (`setEnabled` has no production caller): to change one, remove it and add it again.

### Connection pool `[confirmed]`

**Each conversation has its own session with each server.** A server may keep state by session: a browser server's tabs, cookies, logins and page text belong to it. A connection is one session, and the pool keys it by server and conversation (`ToolCallContext.conversationId`), so no conversation's call goes through another's. Calls within a conversation reuse theirs, and pay one cold start.

| Caller | Session |
|-|-|
| Chat turn | Its conversation's |
| Scheduled turn | That of the conversation the fire was admitted to: the engaged one, or a fresh one ([scheduling.md](../scheduling.md)) |
| Pipeline stage | The run's conversation's, so a run's stages share one |
| Sub-agent | None: it has no tools |
| `/mcp approve`, or a call with no conversation | One of its own, under a `Symbol` key only it holds, closed when it ends |

This holds for every server, with no setting to share a session: only the server knows whether it keeps state, and a wrong guess leaks one conversation into another. What a server keeps outside its sessions stays shared: accounts, files, and a browser profile on disk. Playwright MCP needs `--isolated`; without it, sessions use one profile, and a second conversation's calls fail with `Browser is already in use` until the first's session closes.

A server whose config sets the `Mcp-Session-Id` header, which would put every conversation in one session, is refused when it connects.

**It relies on protocol sessions** (`Mcp-Session-Id`), which the 2026-07-28 spec removes and the SDK in use still has. Under a client without them, a separate HTTP connection isolates nothing by itself: moving to that revision needs another way to tell a server which conversation is calling.

One entry per server, driven by a pure `transition(entry, event)` in `pool-state.ts` that returns the next entry and its effects as data; `McpConnectionPool` feeds it, supplying the `AbortController` a connect runs under, and carries them out. Same shape as the skills worker machine ([skills.md](../skills.md) → Host-side worker lifecycle). An entry holds the server's health, its sessions, and the connections of ended sessions that calls still hold; a healthy server with nothing open has none.

| Session | Meaning |
|-|-|
| none | Nothing open; the next call connects, unless the server is unhealthy |
| `connecting` | One connect in flight, under its own `AbortController`; the conversation's concurrent calls wait on it |
| `live` | A connection, watched for its transport closing and for idling out, with a count of the calls holding it |

| Health | Meaning |
|-|-|
| `ok` | With the number of connects that failed in a row, 0 or 1 |
| `unhealthy` | Two in a row failed, whichever conversations': no session opens until `reset` (`/mcp approve`). Live sessions keep serving |

| Event | About | Does |
|-|-|-|
| `get` | session | Hands out the live connection, joins the connect, or starts one, making room at the cap |
| `released` | session | The call is done with it; a `Symbol`'s session closes |
| `spawned` | session, health | The session goes live; health is `ok` with no failures |
| `spawn_failed` | session, health | The session ends and its waiters fail; the failure counts |
| `transport_closed` | session | The session ends; the next call reconnects |
| `session_ended` | session | The session leaves; its connection closes once the last call holding it lets go |
| `idle` | session | Closes it, or re-arms its timer |
| `reset` | health | `unhealthy` becomes `ok`, as it does when a connect already in flight succeeds |
| `evict`, `pool_closed` | server | Ends every session and forgets the health |

A connect that fails looking up its server spends no attempt. A failure counts only while the health is the one its connect started under, so connects that one outage fails together count once and leave the server its retry, and one from before a reset or a success doesn't count.

`withSession(serverId, key, use)` runs `use` on the key's connection and releases it when `use` settles. What `use` throws passes through; a call the pool could not run is an `McpPoolError` value: `server_not_found`, `server_unhealthy` (with the last connect's error), `at_capacity`, `evicted`, `pool_closed`, `connect_failed` (with the lookup's or spawn's error), or `session_ended` (with the 404, when the new session's call got one too). The tool handler turns it into the call's error text.

- **Cap.** A session with a stdio server is a subprocess, and with an HTTP server is state it holds, so a server has at most `MCP_MAX_SESSIONS_PER_SERVER` (default **10**) open or connecting. A new one past that closes the least recently used session no call holds, whose conversation loses its state as it would by idling; when each is held by a call or still connecting, the new call fails with `at_capacity`. `/mcp approve`'s session counts, so it can displace one too. The replacement connects once the old one is closed. A session closing for another reason no longer counts, so for a moment there can be more processes than the cap.
- **Ended session.** An HTTP server answers a session it has ended, as by restarting, with 404, and the spec has the client initialize again. The SDK only throws, so `SdkMcpConnection.callTool` returns `session_ended` for a 404 to a call that carried a session id.
  - `withSession` then runs `use` once more on a new session. By the spec, 404 is the server refusing the session id, and the server SDKs refuse it before running a tool. A proxy that answered 404 for a call its server had run would break this. A second 404 goes to the model. Nothing else is repeated: after a timeout, a lost connection or a 5xx the tool may have run, and a 404 without a session id is about the address.
  - The old connection stays open, outside the cap, for its other calls. Closing it would fail them without saying whether they ran; each gets its own answer. Another conversation's session is left until its own call finds out.
  - For the first call answered 404, the new session takes the old one's place at the cap in the same step, before any other caller can. If two connects in a row had failed by then, the server is unhealthy and that call gets `server_unhealthy` instead.
  - A later call answered 404 on the old connection joins the new session while the pool still holds it. Once that session is gone, the call connects like any other: it may displace an unused session, or fail with `at_capacity` or `server_unhealthy`.
  - An ended session is sent no `DELETE`: a server that reuses ids would end whichever session has the id by then.
  - Session ids are assumed unique across a server's restarts, as the spec recommends. A server that counts them from 1 again can give one conversation's new session the id another still holds, and the two then share it.
  - The server's health doesn't change; a reconnect that fails counts as any connect does.
  - A result the repeated call gets tells the model that the old session's state may be gone; a server that keeps nothing by session has lost nothing. The repeat hides the failure, and a call that relied on that state (a selected project, a login) can succeed on the wrong thing.
  - Only a 404 to a call still waiting counts; after a timeout or a cancel, the conversation's next call finds out. One on the optional GET stream doesn't, since a server without that stream may answer 404 instead of 405. Nor does a 400, with which some servers answer an unknown session: it has other causes, told apart only by its text.
- **Teardown.** `evict` (server removed) and `close` (shutdown) close every live session and every ended one's connection, fail each in-flight connect's waiters, abort it, close any connection it still yields, and resolve once all are closed. Every close the pool makes, here, on idling or at the cap, sends an HTTP session's `DELETE`, unless the server has ended the session. A handshake that fails sends none (`todo.md`). `removeServer` deletes the row first, so a connect after the delete finds no server, and none spawns a process for it.
- **Abort.** The MCP spec forbids cancelling `initialize`, so the pool's signal never reaches the SDK. The SDK's own 60s timeout does break the rule: it sends `notifications/cancelled` for `initialize` before it closes the client. A stdio server receives it; over HTTP the close aborts the request first. While the handshake runs, the runner answers an abort by closing the connection, and rejects once it is closed, which for stdio is once the server process has exited or, if it ignored SIGTERM, been sent SIGKILL. A handshake that fails by itself rejects then too. A spawn that has resolved ignores the signal, so a live session keeps its connect's controller, aborted when it leaves the entry, which unsubscribes from its close and disarms its idle timer.
- **Stale events.** `spawned`, `spawn_failed`, `transport_closed`, `session_ended` and `idle` count only for the session's own connect or connection, as `released` does; a connection from any other connect is closed.
- **Bookkeeping.** `last_connected_at` and `last_error` are written after the caller has its outcome, so a slow `last_error` write for one connect can land after a quick retry's `last_connected_at`, leaving a stale error beside a newer connect time. So can conversations connecting at once. Accepted: both columns are observability, and the next connect or failure rewrites them.

### Idle eviction

A live session unused for `MCP_IDLE_EVICTION_MS` (default **10 min**) is closed, whatever the server's other sessions do; the conversation's next call opens a new one, without the old one's state. A call in flight keeps its session open. Each live connection has one unref'd timer; when it fires on a connection used since, or in use, it re-arms for the rest of the period, so a call costs no timer work. Nothing runs while no connection is live. To turn it off, set a very large value (the cap still applies): a delay past Node's timer ceiling (~24.8 days) is capped there and re-armed.

## Trust & sandboxing

**Every server runs with full trust today.** A stdio server is a subprocess on the host Cogmo runs on, with that user's access and the environment its config names; Phase A has no trust check and no sandbox. Adding a server is the trust decision.

### Trust model `[proposed]`

Binary, **declared in code, not DB** (Phase B):

```ts
const SHIPPED_TRUSTED_SERVERS: ReadonlySet<string> = new Set([
  // first-party servers shipped with Cogmo
]);
```

Anything not in the set is `untrusted`. Auditable in PR; can't be flipped at runtime by a compromised admin path.

This is a Cogmo-specific safety move — none of Claude Code, OpenCode, Cline, Cursor, Continue have a trust concept; they treat all servers equally. Goose has signed extensions, Docker MCP Gateway has a curated catalog. Closest prior art.

### Sandboxed execution `[proposed]`

Reuse `Sandbox.createTaskContainer()` ([sandbox.md](../sandbox.md)) for stdio servers when untrusted:

- Read-only rootfs.
- No host bind mounts.
- Default-deny egress; per-server allowlist (e.g. `api.github.com:443`).
- CPU / memory caps.

Trusted servers run on the host (~100ms cold start vs ~1s for a container).

HTTP transports go through the Node `fetch`, so there is no subprocess to sandbox. The defense is the server's auth. No URL is refused: the config takes any valid one.

Docker's research found 43% of public MCP servers have command-injection flaws ([docker.com/blog/mcp-security-explained](https://www.docker.com/blog/mcp-security-explained/)). Running untrusted servers on the host is the actual risk; sandboxing puts Cogmo ahead of every consumer surveyed.

## Auth & secrets

**Phases A / C — manual tokens.** `env` vars (stdio) and HTTP headers (streamable-http) carry secret references resolved at spawn / request time from the encrypted secrets table. Typed `SecretRef` instead of string interpolation. Header values are resolved once at transport construction and passed via `requestInit.headers` — the SDK merges them with per-request `accept`, `content-type`, and `mcp-session-id` automatically. `transport.terminateSession()` runs on close so server-side session state (Linear, Notion, Atlassian all keep state keyed by `Mcp-Session-Id`) is released cleanly; the call is best-effort. It takes no signal and undici sets no request timeout, so the transport's `fetch` puts an `AbortSignal.timeout` (2s) on the session's DELETE, the only DELETE the SDK sends. A failed DELETE, a missed deadline included, is logged twice: at warn through the transport's `onerror` (`MCP transport error`), and at debug by the close that continues past it.

**Secret rotation cadence.** Resolved plaintext (env vars for stdio, header values for streamable-http) is captured at transport construction and held for the lifetime of the connection. A session opened after a rotation has the new secret; one already open keeps the old until it closes (idle eviction at 10min, the cap, the server's removal, or process restart). This matches every consumer's mental model of "edit secret → restart" but is worth being explicit about — there is no per-request re-read of the secrets table.

**Phase D — OAuth 2.1.** Spec-mandated PKCE + Dynamic Client Registration ([dev.to/composiodev MCP OAuth 2.1](https://dev.to/composiodev/mcp-oauth-21-a-complete-guide-3g91)). Refresh tokens stored encrypted in `secrets`. Refresh **proactively** before tool dispatch (gemini-cli #23296: refresh failing mid-call is a real footgun).

**Streamable HTTP only.** The legacy split-channel SSE transport (deprecated in spec revision `2025-03-26`) is rejected at the transport factory with a guidance message pointing at `transport: "http"`. Atlassian removes SSE 2026-06-30; modern remote servers all expose Streamable HTTP. Re-evaluate if a target server appears that only offers SSE.

## Failure handling

| Failure | Mitigation |
|-|-|
| Tool hang | 30s per-call timeout; the SDK cancels the request |
| Transport drop (`-32000 Connection closed`) | The conversation's next call reconnects; two failed connects in a row mark the server unhealthy |
| One conversation reading another's state in a server | A session per conversation; a server that keeps state outside its sessions still shares it |
| Schema rug-pull | The model sees the pinned description and schema, and `/mcp approve` sends a changed tool back to `pending`. Between approvals nothing detects a change and calls go on ([Schema pins](#schema-pins)) |
| Stdout pollution | Stdio strictly through SDK transport; server stderr → structured log |
| Tool count explosion | Hard budget (default 25 MCP tools) + glob filter |
| Prompt injection in what a tool returns | Results and errors reach the model as `<external_content>` ([agents.md](../agents.md#security-content-from-outside-confirmed)); lowers the odds, not a boundary |
| Tool-description prompt injection | None yet: approval shows no descriptions ([Approval UX](#approval-ux)). Later: a heuristic flag for high-risk strings |
| Localhost binding | We don't host MCP servers — N/A |

Tool budget rationale: Cursor's hard ~40-tool cap is real ([forum.cursor.com](https://forum.cursor.com/t/about-limitation-of-the-number-of-mcp-tools/107844)) because (a) prompt token cost, (b) LLM tool-selection accuracy degrades after ~30. Over budget, the tools past the cap in alphabetical order are dropped with a log warning. The model isn't told; `/mcp list` warns the operator.

## Hindsight: native client, not MCP

Hindsight ships an MCP server ([hindsight.vectorize.io/developer/mcp-server](https://hindsight.vectorize.io/developer/mcp-server)) exposing 26-29 tools — a strict subset of its full HTTP API. Their docs do **not** state a preference between API and MCP.

**Decision: keep the native HTTP client (`MemoryProvider`) for Cogmo's own memory; do not route it through MCP.**

| Reason | Detail |
|-|-|
| Hot path | Auto-recall runs every turn. JSON-RPC roundtrip + tool-shape adapter + schema pinning is pure overhead. |
| Typed contract | Orchestrator depends on `service.memory.recall(...)` directly. Routing through MCP loses that. |
| Cogmo-specific semantics | Observer extraction, profile tags as bank scoping, four-network model don't map cleanly onto generic tool surface. |
| Validation forcing function | Day-1 dogfooding wants a real third-party server (GitHub) — not our own first-party dependency. |

## Per-user vs global servers

**Phase A: global.** Single user; `mcp_servers` is unscoped.

**When multi-tenant lands:** add `userId NOT NULL`. Real benefits are downstream:
- Per-user GitHub PAT (without scoping, user-scoped secrets under a global server are semantically muddled).
- Per-user enable / disable.
- Tenant isolation.

Don't half-do it now — add `userId` in the same migration that wires up multi-tenant elsewhere.

## Approval UX

| Decision | When | UI |
|-|-|-|
| **Server approval** (OK to run) | On add, and to take new pins | `/mcp approve <server>`: connects, pins the tools as `pending`, approves the server |
| **Tool approval** (OK to offer) | Per new or changed tool | `/mcp approve <server> <tool>` |
| **Per-call approval** (run this specific call right now) | Per call, only if a future risk tier requires it | Inline button, like coding delegation's plan approval |

Per-call approval isn't built, and waits for a tier that requires it ([integrations.md](../integrations.md)).

**Decided and not built:** approval shows each tool's description before it takes effect. `/mcp approve` replies after the server is approved, and `/mcp list` and `/mcp pending` show counts only, so a description can be read only from the server or the database. It comes with Phase B's approval work (`todo.md`).

## Testing

| Tier | What |
|-|-|
| Unit | Mock `McpConnection`. Test `McpToolAdapter` (ToolSpec generation, schema hashing), glob filtering, budget cap, profile resolution. PGlite for store. |
| Integration | The real registry and the turn against `@modelcontextprotocol/server-everything` over HTTP and a server over stdio: approve, list, call, remove, and over HTTP a session ended by a restart. Timeouts and schema drift are covered by unit tests only. |

No test runs a real third-party server.

## Decisions captured

| Decision | Rationale |
|-|-|
| `mcp__<server>__<tool>` naming | Claude Code convention. Glob-friendly. Escape-safe through existing Telegram plain-text path. |
| Per-request tool merge, not registry mutation | Stateless per invocation. Profile filtering composes naturally. |
| Process-singleton lazy-connect pool, one session per server and conversation | A conversation pays one cold start (~100-500ms stdio) and shares no session state with another. |
| Eliminated: one session per server for the process | The simplest pool, but conversations would share a server's tabs, cookies and logins. |
| Eliminated: a session per call | A cold start every call, and a browser that forgets its page between a navigation and a click. |
| Eliminated: a per-server setting to share a session | Saves processes for stateless stdio servers, but Cogmo can't tell which those are. Idle eviction and the cap bound the cost. |
| Trust as code-level allowlist, not DB column | Auditable in PR; can't be flipped at runtime. |
| Schema-hash pinning per tool | Defends against rug-pull, once enforced ([Schema pins](#schema-pins)). CyberArk MCPTox: Claude 3.7-Sonnet refused <3% of attacks ([practical-devsecops.com](https://www.practical-devsecops.com/mcp-security-vulnerabilities/)). |
| Tools-only in v1 | 80% of real servers are tools-only. Resources / prompts deferred until concrete use case. |
| Native HTTP client for Hindsight, not MCP | Hot path; typed contract; Cogmo-specific semantics. |
| Extend `profiles.toolSet` with globs in place | Symmetry with native tools. Backwards compatible. |
| Budget cap (25) | LLM tool-selection accuracy degrades > ~30 (Cursor data). |
| Use the official `@modelcontextprotocol/sdk` | ~17 transitive deps including unused server-side HTTP frameworks (express, hono, ajv, jose, pkce-challenge, eventsource — the SDK ships client + server in one package, no split available as of 2026-05). Accepted because runtime cost is zero (server-side TS, no browser bundle) and tracking spec changes upstream is more valuable than dep minimalism. Alternatives evaluated: `mcp-use` (smaller, but lags spec), hand-rolled JSON-RPC client (~300-500 LOC, no help when OAuth lands in Phase D). Re-evaluate if a CVE in the unused server path forces it. |

## References

- [Claude Code MCP](https://code.claude.com/docs/en/mcp), [Agent SDK MCP](https://platform.claude.com/docs/en/agent-sdk/mcp), [issue #15945](https://github.com/anthropics/claude-code/issues/15945)
- [OpenCode MCP servers](https://opencode.ai/docs/mcp-servers/)
- [Cline MCP](https://docs.cline.bot/mcp/configuring-mcp-servers)
- [Cursor MCP](https://cursor.com/docs/mcp), [tool count limits](https://forum.cursor.com/t/about-limitation-of-the-number-of-mcp-tools/107844)
- [Continue MCP tools](https://docs.continue.dev/customize/mcp-tools), SEP-1300 Tool Groups
- [Goose MCP](https://block.github.io/goose/docs/mcp/jetbrains-mcp/)
- [@modelcontextprotocol/typescript-sdk](https://github.com/modelcontextprotocol/typescript-sdk)
- [mcp-use multi-server](https://mcp-use.com/docs/typescript/advanced/multi-server-setup)
- [Docker MCP security](https://www.docker.com/blog/mcp-security-explained/)
- [CyberArk: Poison Everywhere](https://www.cyberark.com/resources/threat-research-blog/poison-everywhere-no-output-from-your-mcp-server-is-safe)
- [PracticalDevSecOps MCPTox](https://www.practical-devsecops.com/mcp-security-vulnerabilities/)
- [MCP OAuth 2.1 guide](https://dev.to/composiodev/mcp-oauth-21-a-complete-guide-3g91)
- [Hindsight MCP server](https://hindsight.vectorize.io/developer/mcp-server)
