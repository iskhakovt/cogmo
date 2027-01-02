# MCP Integration

Cogmo is an MCP client. An operator adds a server, approves it and its tools, and profiles name the tools they offer. MCP tools join a turn beside the native ones, under names of the form `mcp__<server>__<tool>`. The code is `src/mcp/`; `src/agent/` depends on its `McpRegistry` interface and never on the SDK.

## Status

| Phase | Scope | Marker |
|-|-|-|
| A — core | stdio servers as host subprocesses, schema pins taken at approval, profile globs, tool budget, secrets injection, `/mcp` commands | `[confirmed]` |
| A — pin enforcement | a call runs only while the server lists the approved definition; a changed tool waits for the owner, who sees what changed | `[confirmed]` |
| B — security | a stdio server starts only once the owner has trusted it | `[confirmed]` |
| B — sandbox | container runner for third-party stdio servers, egress allowlist, a first approval that shows descriptions | `[proposed]`, not built |
| C — remote | Streamable HTTP, manual tokens in headers, `terminateSession` on close | `[confirmed]` |
| D — auth | OAuth 2.1 + Dynamic Client Registration + stored refresh tokens | `[research]` |
| E — resources and prompts | Most servers ship tools only. The client declares no capabilities and surfaces neither until a use case appears. | `[research]` |

Out of scope: a public marketplace or deep-link install, and WASM tools ([integrations.md → Plugin Extensibility](../integrations.md#plugin-extensibility-research)).

## Data model

`src/mcp/store/schema.ts`.

### mcp_servers `[confirmed]`

| Column | Shape |
|-|-|
| `name` | `TEXT`, unique, `/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/`, so that `mcp__<name>__<tool>` splits one way |
| `config` | JSONB, `McpServerConfigSchema`: `stdio` (`command`, `args`, `env`) or `http` / `sse` (`url`, `headers`). The transport factory refuses `sse`. |
| `enabled` | `BOOLEAN` |
| `private` | `BOOLEAN`, default false, which lets an older release still add a server ([Private servers](#private-servers-confirmed)) |
| `trusted` | `BOOLEAN`, default false for the same reason: whether a stdio server may start ([Trust model](#trust-model-confirmed)) |
| `approval_status` | `pending`, `approved`, `needs_reapproval` (never set) |
| `last_connected_at`, `last_error` | null until the first connect; the latest failed connect's error, cleared by the next that succeeds |

The transport lives only inside the JSONB, so no column can drift from it. The table is global: with a second user it needs `user_id NOT NULL`, added with the rest of multi-tenancy, since a user's own token under a shared server makes no sense.

### mcp_server_tools `[confirmed]`

One row per tool a server listed when it was last approved, with its definition as of then or of the change a call last found: `server_id` (cascade), `tool_name` (without the `mcp__` prefix), `schema_hash` (SHA-256 of the description and input schema), `schema_snapshot` (both of them, `ToolSchemaSnapshotSchema`), `approval_status` (`pending`, `approved`, `rejected`), `approved_snapshot` (what the owner last approved, on a row that holds a changed or rejected definition; a CHECK keeps it null on an approved row). Unique on (`server_id`, `tool_name`).

### Schema pins

`/mcp approve <server>` lists a server's tools and, in one transaction, pins each tool's hash and schema and approves the server: an unchanged tool keeps its approval, a new or changed one becomes `pending`, and a vanished one loses its row. `/mcp approve <server> <tool>` then approves each tool. `/mcp reject <server> <tool>` hides one, until its schema changes or it is approved.

The model is offered the pin: `resolveTools` builds each tool from `schema_snapshot`, not from what the server lists today. So a server that rewrites a description or an input schema (a rug-pull: safe on day 1, exfiltrating on day 7) doesn't get the new text to the model.

Approval, and the check before a call, read every page of `tools/list`. A list longer than 100 pages fails either with that reason.

Nor does the changed tool run. Before each call, `checkToolDefinition` (`src/mcp/tool-definitions.ts`) lists the server's tools in the call's session and holds them against the pins, so a call costs one request more for each page of the listing. Any approved or pending tool listed under another definition is pinned as `pending` with that definition, the last approved one kept in `approved_snapshot`; the server's other tools keep working. Then:

| The tool called | The call |
|-|-|
| is listed as the owner approved it | runs |
| is listed under another definition | is refused, naming the command that approves it |
| isn't listed | is refused; its pin stays, so a tool that comes back as it was needs no approval |
| was rejected since the turn began | is refused |
| can't be checked: the listing or the database failed | is refused; a database error never reaches the model, since it can quote the new definition |

A change the server announces (`tools/list_changed`) during the listing starts it over, twice at most. Cancelling the call cancels the listing. A tool whose definition holds what `jsonb` can't, NUL or a lone surrogate, counts as not listed.

A tool that loses its approval this way is also named to the owner, once, in the chats of the conversation that called, as a `post_notice` ([adapters.md](../transport/adapters.md) → Channel actions): in a scheduled turn or a pipeline stage nobody may read what the model says of it. It says no more until the tool is approved again, however often its definition changes meanwhile. It is a [notice](../transport/notices.md), tried once. `[residual]` A conversation with no chat that takes a notice leaves the log's warning and `/mcp pending`; a crash right after the commit may leave only `/mcp pending`.

| Approval | Guard | Does |
|-|-|-|
| `/mcp approve <server> <tool>`, never approved, or as it was approved | read in the same transaction | approves it |
| `/mcp approve <server> <tool>`, changed since it was approved | none | shows each value that differs, before and after, with characters that don't show written as escapes, and an Approve button, as a question (`src/mcp/tool-change.ts`). A change of more than 20,500 characters, five full Telegram messages, isn't asked about, and the reply names the next row's command. |
| `cogmo mcp approve <server> <tool>`, on the server | `--revision` is the whole pinned hash | prints the whole change and its revision; with `--revision`, approves that revision |
| the button (`src/mcp/tool-question.ts`), in a chat or on the web UI's [Agent page](../web-ui.md#what-waits-for-an-answer-confirmed), which lists every tool that waits | the pinned hash starts with the 160 bits it carries, and the change is no longer than that, in the same transaction | approves it and clears `approved_snapshot`; on a tool that changed again it is refused |

`[residual]` A server can change a tool between the listing and the call, and what it does with a call is outside the pin's reach in any case. While two of a server's sessions list different definitions, as when a stdio server was upgraded and one conversation still holds the old process, each call undoes the other's approval until the old session idles out. A tool that `/mcp approve <server>` finds gone loses its row, so one that comes back later is new, with nothing to compare.

### Profile filtering `[confirmed]`

`profiles.tool_set` covers native and MCP tools alike. An entry is an exact name or a glob (`"mcp__github__*"`, `"mcp__linear__list_*"`; `src/agent/tool-matchers.ts`). An empty tool set offers no MCP tool.

### Private servers `[confirmed]`

`mcp_servers.private` marks a server whose data must stay with the profiles meant to have it. A private server's tools are offered only to a [private profile](../agents.md#private-profiles-confirmed) whose `tool_set` names the server: an entry that starts with a literal `mcp__<server>__` and matches the tool. `*`, `mcp__*` and `!x` never offer them. `resolveTools({ profile, budget })` takes the profile's `toolSet` and `private`, and applies this where it applies the globs.

- **Its secrets are its own.** `ctx.secrets.get` refuses a name any private server's config refers to, whatever the skill's manifest declares, as it refuses the egress CA's, and the egress proxy never fills one in for a skill that binds it. Removing the server ends that; the secret's row stays. Another server may name the same secret, which is the operator's to decide, and its tools then reach what the secret opens.
- **Setting it.** `cogmo mcp private <server>`. It lists the private profiles that name the server, the profiles its tools are withheld from because they aren't private, the secrets skills are refused, and the servers that share one and aren't private. `cogmo profile tools` warns when a profile that isn't private names a private server. `/mcp list` shows the mark. Nothing takes it off but removing the server; one added again starts without tools and without the mark.
- **From before the mark.** A conversation under a profile that isn't private keeps what it read, and the Observer may still extract it. Mark a new server before storing its credential and before `/mcp approve`, while it has nothing to give away. A skill could have read the credential of one already in use: replace it where it was issued, then with `cogmo secrets set`.

A call that listed the tools before the mark finishes; the next finds none.

### Secrets `[confirmed]`

A value in `env` or `headers` is `{ kind: "literal", value }` or `{ kind: "secret", name }`, a typed reference rather than string interpolation:

```ts
{
  transport: "stdio",
  command: "node",
  args: ["/opt/mcp/server-github/dist/index.js"],
  env: {
    GITHUB_PERSONAL_ACCESS_TOKEN: { kind: "secret", name: "mcp:github:token" },
    NODE_ENV: { kind: "literal", value: "production" },
  },
}
```

The convention `mcp:<server>:<key>` is not enforced on a reference, so a config can name any secret already stored. The value is stored with `cogmo secrets set <name>`, which creates an `mcp:` row only when a server's config refers to it ([infrastructure.md](../infrastructure.md#replacing-a-secret-confirmed)), so it never passes through chat.

A secret is read when a connection is made and held for its lifetime. After a rotation, a session already open keeps the old value until it closes: by idling, at the cap, on the server's removal, or when the process restarts.

## A turn's tools `[confirmed]`

The registry is one of the turn's [tool providers](../agents.md#sources-confirmed), asked when a turn's inputs are frozen, and again in each tool call; the turn offers the frozen table. `McpRegistry.resolveTools` offers a tool when its server is enabled and approved, its pin is approved, the profile offers its name and the private-server rule allows it. Past `MCP_TOOL_BUDGET` (default 25) it drops the rest in alphabetical order with a log warning. The model isn't told; `/mcp list` warns the operator. The budget exists because every definition costs prompt tokens, and a model picks tools less well past about 30.

A pin's input schema passes to the model as pinned, but for key order, which `jsonb` doesn't keep. The handler sends the model's input to the server unchecked. Checking it is the server's job, and a refusal, as an `isError` result or an `InvalidParams` error, reaches the model as a tool error. The handler ignores the `Service` it is passed.

## Lifecycle `[confirmed]`

Nothing connects at boot. A conversation's first call to a server opens its session: the runner starts the subprocess or opens the HTTP transport, the SDK runs the `initialize` handshake, and the call goes out. A stdio server's stderr goes to Cogmo's log.

A server can be added, approved, marked private and removed. Removal closes its sessions. Nothing edits a config or disables a server (`setEnabled` has no production caller): to change one, remove it and add it again. `[proposed]` With editing, a changed command, environment or URL restarts the server's sessions, and a toggle, an approval or a timeout doesn't.

### Tool dispatch

- A call has `MCP_CALL_TIMEOUT_MS` (default **30s**). On a timeout the SDK sends `notifications/cancelled` and stops waiting; the connection stays open, and the model gets an `is_error` result.
- The limit covers `tools/call`, and each page of the `tools/list` before it on its own. The `initialize` request before it, and the `tools/list` of `/mcp approve`, have the SDK's default of 60s each. Starting the transport has no limit of its own. A cancelled call still waits for its connect to end (`todo.md`).
- An `InvalidParams` or `MethodNotFound` error is the server refusing the call, and becomes a tool error the same way. Any other `McpError` (a closed connection, a server-internal error) throws, which the model also sees as a failed call. It is not repeated, since the tool may have run.
- A call in an HTTP session that is answered 404 runs once more, in a new session ([Connection pool](#connection-pool-confirmed) → Ended session).
- An MCP tool is `retry: "once"`: its effect is unknown and the protocol has no idempotency key. A settled call is read back and never run again; one whose result was lost follows that class ([turn-workflow.md](../turn-workflow.md#tools-under-activities)).
- Results and errors reach the model as `<external_content>` ([agents.md](../agents.md#security-content-from-outside-confirmed)). That lowers the odds of a prompt injection; it is not a boundary.

### Connection pool `[confirmed]`

**Each conversation has its own session with each server.** A server may keep state by session: a browser server's tabs, cookies, logins and page text belong to it. A connection is one session, and the pool keys it by server and conversation (`ToolCallContext.conversationId`), so no conversation's call goes through another's. Calls within a conversation reuse theirs, and pay one cold start. **One registry and pool serve the whole process**, channels' `/mcp` and turns alike, so a removal closes the sessions turns use and the cap counts them all.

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

One entry per server, driven by a pure `transition(entry, event)` in `pool-state.ts` that returns the next entry and its effects as data; `McpConnectionPool` feeds it, supplying the `AbortController` a connect runs under, and carries them out. An entry holds the server's health, its sessions, and the connections of ended sessions that calls still hold; a healthy server with nothing open has none.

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

A connect that fails looking up its server, or finds a stdio one that isn't trusted, spends no attempt. A failure counts only while the health is the one its connect started under, so connects that one outage fails together count once and leave the server its retry, and one from before a reset or a success doesn't count.

`withSession(serverId, key, use)` runs `use` on the key's connection and releases it when `use` settles. What `use` throws passes through; a call the pool could not run is an `McpPoolError` value: `server_not_found`, `untrusted_stdio` ([Trust model](#trust-model-confirmed)), `server_unhealthy` (with the last connect's error), `at_capacity`, `evicted`, `pool_closed`, `connect_failed` (with the lookup's or spawn's error), or `session_ended` (with the 404, when the new session's call got one too). The tool handler turns it into the call's error text. Approval maps a missing or evicted server to `server_not_found`, keeps `untrusted_stdio`, and maps any other failure to connect or list to `connection_failed`; a database failure in its own reads and writes throws.

- **Cap.** A session with a stdio server is a subprocess, and with an HTTP server is state it holds, so a server has at most `MCP_MAX_SESSIONS_PER_SERVER` (default **10**) open or connecting. A new one past that closes the least recently used session no call holds, whose conversation loses its state as it would by idling; when each is held by a call or still connecting, the new call fails with `at_capacity`. `/mcp approve`'s session counts, so it can displace one too. The replacement connects once the old one is closed. A session closing for another reason no longer counts, so for a moment there can be more processes than the cap.
- **Ended session.** An HTTP server answers a session it has ended, as by restarting, with 404, and the spec has the client initialize again. The SDK only throws, so `SdkMcpConnection.callTool` and `listTools` return `session_ended` for a 404 to a request that carried a session id.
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
- **Bookkeeping.** `last_connected_at` and `last_error` are written after the caller has its outcome, so a slow `last_error` write for one connect can land after a quick retry's `last_connected_at`, leaving a stale error beside a newer connect time. So can conversations connecting at once. That is accepted: both columns are for observability, and the next connect or failure rewrites them.
- **Idling.** A live session unused for `MCP_IDLE_EVICTION_MS` (default **10 min**) is closed, whatever the server's other sessions do; the conversation's next call opens a new one, without the old one's state. A call in flight keeps its session open. To turn it off, set a very large value; the cap still applies, and a delay past Node's timer ceiling (~24.8 days) re-arms.

### HTTP transport

Header values go to the SDK as `requestInit.headers`, which it merges with its own. Closing a session calls `transport.terminateSession()`, so a server that keeps state by session releases it. That call is best effort: it takes no signal and undici sets no request timeout, so the transport's `fetch` gives the DELETE 2s. A failed one is logged at warn through the transport's `onerror` and at debug by the close, which goes on.

The older split-channel SSE transport is refused with a message pointing at `transport: "http"`: the spec deprecated it, and current remote servers offer Streamable HTTP.

## Trust and sandboxing

A stdio server is a subprocess where Cogmo itself runs: in the shipped image, Cogmo's container, which has `node` and no `npx`. Its environment is what its config names plus `HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM` and `USER`, but that is no boundary. It runs as Cogmo's user, so it can read every file Cogmo can, `_FILE` secrets included, and through `/proc` Cogmo's own environment with the master key. There is no sandbox, so only a server the owner has trusted starts. For an HTTP server the defense is its auth: no URL is refused.

### Trust model `[confirmed]`

`cogmo mcp trust <server>` sets `mcp_servers.trusted`, and prints the command the server runs and the secrets it is given. It is a shell command, so no chat message, the owner's own account included, can start a program. Nothing edits a server's config, so the mark holds for the command it was given for; removing the server ends it, and one added again starts without it.

The pool checks it before every connect, so it covers `/mcp approve` and each call's session alike. Refused, a server starts nothing, keeps its approval and doesn't count as unhealthy, and the reason and the command are in what `/mcp approve` answers and in the tool result the model reads. `/mcp add` and `/mcp list` say it too, and `cogmo serve` logs a warning at start with the approved servers it won't run.

### Sandboxed execution `[proposed]`

A third-party stdio server runs in a container ([sandbox.md](../sandbox.md)) with a read-only root, no host bind mounts, default-deny egress with an allowlist per server (such as `api.github.com:443`), and CPU and memory caps. An HTTP server's URL is checked against an allowlist too. One the owner trusts stays on the host, where it starts in about 100 ms rather than a second. The reason is [Docker's finding](https://www.docker.com/blog/mcp-security-explained/) that 43% of public MCP servers have command-injection flaws.

### OAuth `[research]`

OAuth 2.1 with PKCE and Dynamic Client Registration, with refresh tokens in `secrets`. Refresh before a tool is dispatched, not after a failure: a refresh that fails mid-call loses the call.

## Approval

In a chat only the installation's owner approves or rejects ([identity.md](../transport/identity.md#allowlist-enforcement-confirmed)).

| Decision | When | How |
|-|-|-|
| **Server** (OK to run) | On add, and to take new pins | `/mcp approve <server>`: clears `unhealthy`, connects, pins the tools (a new or changed one as `pending`), approves the server |
| **Program** (OK to run beside Cogmo) | Once per stdio server, before the first approval | `cogmo mcp trust <server>` |
| **Tool** (OK to offer) | Per new or changed tool | `/mcp approve <server> <tool>`, and for a changed one the button under what changed |
| **One call** `[proposed]` | If a risk tier ever requires it ([integrations.md](../integrations.md#permission-tiers-proposed)) | An inline button, as for a coding plan |

**Decided and not built:** a tool's first approval shows its description before it takes effect. `/mcp approve` replies after the server is approved, and `/mcp list` and `/mcp pending` show counts and the names of changed tools, so nothing guards against an injection in a new tool's description but reading it at the server or in the database. It comes with the container runner (`todo.md`), as may a flag for high-risk wording.

## Hindsight: native client, not MCP

Hindsight ships an MCP server with a subset of its HTTP API. Cogmo's own memory stays on the HTTP client (`MemoryProvider`):

- Auto-recall is on the path of every turn whose profile and message call for it, where the extra roundtrip, tool-shape adapter and pins are pure overhead.
- The orchestrator depends on the typed `service.memory.recall(...)`.
- Observer extraction, profile tags and banks don't map onto generic tools.

## Testing

| Tier | What |
|-|-|
| Unit | The pool's state machine and pool, the adapter, schema hashing, glob filtering, the budget, resolution by profile, approval. PGlite for the store. Timeouts and schema drift are covered here only. |
| Integration | The real registry against `@modelcontextprotocol/server-everything` over stdio and HTTP: approve, list, call, remove. A session ended by a restart, against a server of the test's own. A chat turn that calls an MCP tool over HTTP. |

No test runs a real third-party server. `[proposed]` One against GitHub's, run by hand or nightly behind `MCP_E2E=1`.

## Decisions

| Decision | Reason |
|-|-|
| `mcp__<server>__<tool>` names | Claude Code's convention; works with globs. |
| Tools merged per turn, the registry never changed | Profile filtering composes, and no turn's state outlives it. |
| One session per server and conversation, opened on first use | A conversation pays one cold start (about 100–500 ms over stdio) and shares no session state with another. |
| Not one session per server | Conversations would share a server's tabs, cookies and logins. |
| Not a session per call | A cold start every call, and a browser that forgets its page between a navigation and a click. |
| No setting to share a session | It would save processes for stateless servers, but Cogmo can't tell which those are. Idling and the cap bound the cost. |
| A stdio server trusted by a shell command, not a list in code | The owner decides per installation, and a message in chat can't. |
| A schema hash pinned per tool | Defends against a rug-pull ([Schema pins](#schema-pins)). A model rarely refuses a poisoned tool by itself. |
| The official `@modelcontextprotocol/sdk` | It brings unused server-side HTTP frameworks (about 17 transitive packages), which cost nothing at run time, and tracks the spec. `mcp-use` lags the spec; a hand-rolled client would not help with OAuth. Re-evaluate if a CVE in the unused server path forces it. |
