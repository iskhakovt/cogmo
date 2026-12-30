# Integrations

## Channel Adapters `[confirmed]`

Each adapter implements the `AdapterModule` contract (`channelType` + `setup()`) and receives a scoped `Transport`. The channel registry discovers adapters from the DB and starts them at boot. See [transport/adapters.md](transport/adapters.md) for the interface contract. Per-channel:

- **Direct** — registered clients over HTTP: `/api/direct/` on the web server, a reply feed per client ([transport/direct-ingress.md](transport/direct-ingress.md)). The console script (`scripts/console.ts`) is one such client, for dev interaction.
- [transport/telegram.md](transport/telegram.md) — Telegram (primary): grammY, long polling, DMs only
- [web-ui.md](web-ui.md) — Web UI: single-user browser cockpit (chat channel + admin surface over `Transport`)
- Discord, Slack — future

## MCP Integrations `[confirmed]`

The client is built for stdio and Streamable HTTP servers. See [integrations/mcp.md](integrations/mcp.md) for its design and the phases still open.

Target third-party servers, in priority order. Cogmo ships and preconfigures none of them; an operator adds a server with `/mcp add`:

| Integration | MCP Server | Priority |
|-|-|-|
| Gmail | Community | High |
| Google Calendar | Community | High |
| GitHub | Official | Medium |
| Strava | Community or custom | Medium |
| Banking | Custom (Open Banking API) | Medium |
| Linear | Official | Low (team use) |
| Slack | Official | Low (team use) |

Hindsight stays on the native HTTP client (`MemoryProvider`) — see [integrations/mcp.md → Hindsight](integrations/mcp.md#hindsight-native-client-not-mcp).

## Skill Library

Built as Python, one directory per skill: [skills.md](skills.md). For loading a skill in tiers, see Stage 2 of [evolution.md](evolution.md). Two ideas from the research are still open:

- `[research]` **Many skills.** A model picks skills less well past about 50–100. Then the list needs a hierarchy: categories, or retrieval by an embedding of each description, as Voyager does.
- `[research]` **Runtime tool registration over MCP** (`notifications/tools/list_changed`): a server announces a new tool and the agent finds it on its next `tools/list`. Cogmo's skills reach the agent without it.

## Permission Tiers `[proposed]`

| Tier | Actions | Examples |
|-|-|-|
| Read-only | Query, search, summarize | Email search, calendar view, spending report |
| Read-write (auto) | Create, modify low-risk items | Create calendar event, draft email (not send) |
| Read-write (approval) | Destructive or irreversible | Send email, transfer money, delete data |

Not built. A tool's only per-tool authority today is `requires` (`any_turn` or `user_turn`, `src/agent/tools.ts`).

Approval tier parks a row, with a workflow that waits out its deadline and Telegram callback buttons that resolve it, as pipeline gates do ([pipelines.md](pipelines.md)).

## Plugin Extensibility `[research]`

Goal: open-source ecosystem where people publish and install plugins (tools, integrations, channels).

### Execution models evaluated

| Model | Idle cost | Cold start | Isolation | Can exec | Ecosystem examples |
|-|-|-|-|-|-|
| In-process import | Memory | 0 | None | Yes | Home Assistant, Obsidian, LangChain |
| MCP subprocess (stdio) | Per-process | ~100-500ms | Process | Yes | VS Code, Claude, Cursor |
| WASM (Extism) | Zero | ~1-5ms | Sandbox | No | Figma, Envoy, Helm 4 |
| Container (HTTP+SSE) | High | ~1-5s | Full | Yes | No major plugin system uses this for per-call |

### Leading candidate: WASM + capability bus

A WASM plugin can't exec, reach the network or touch the filesystem unless the host grants it. The host exposes capabilities as requests it can check:

```
WASM plugin → request: exec("git", args) → Host ACL check → subprocess → result
WASM plugin → request: http(url)         → Host ACL check → fetch → result
WASM plugin → request: db.query(sql)     → Host ACL check → query → result
```

The host decides what each plugin may do, logs every request against the plugin, and limits its rate. WASM itself can't spawn a subprocess, which is what the bus is for. Extism is the runtime to evaluate first (Helm 4 uses it). A plugin compiled from TypeScript is about 12 MB, against about 100 KB from Rust.

### Plugin trust tiers `[proposed]`

Plugins (and profiles that use them) operate at different trust levels. The trust tier controls what memory and capabilities are accessible:

| Tier | Who | Memory access | Capability access |
|-|-|-|-|
| **First-party** | Profiles you control (assistant, coder, buddy) | Full (filtered by compartment) | All granted capabilities |
| **Third-party trusted** | Vetted community plugins | Only `trust:any` memories | Restricted capability set |
| **Third-party sandboxed** | Untrusted/new plugins | No memory access | Minimal capabilities (e.g., no network, no filesystem) |

Trust tier is enforced at two layers:
1. **Memory (partly built):** a profile's `memory_scope` can limit recall to `trust:any` memories, by tag in Hindsight (see `memory.md` → Memory Access Control). A null scope adds no such limit, no setting denies memory altogether, and nothing derives a scope from a plugin's tier
2. **Capabilities (not built):** the WASM bridge exposes different `Service` based on trust tier — a sandboxed plugin simply doesn't have memory or network capabilities available

### Plugin tool validation

Plugin tools (WASM, MCP, future execution models) describe their input in JSON Schema. In-process TypeScript tools use Zod (converted to JSON Schema via `z.toJSONSchema()`). No dynamic JSON Schema → Zod conversion — each environment uses its native validator:

| Environment | Schema source | Validator | Typed handler |
|-|-|-|-|
| In-process (TypeScript) | Zod → JSON Schema | Zod `.parse()` | Yes (`input: T`) |
| MCP server | JSON Schema from its tool pin | The server's own, if it has one: Cogmo sends the model's input unchecked | No |
| Plugin (WASM, future) | JSON Schema directly | ajv or alternative (decide at implementation time) | No (`input: Record<string, unknown>`) |

JSON Schema is the universal contract format. Zod is a convenience, not a requirement. See `agents.md` → Tool Architecture for the full design.

### Order

In-process tools (`ToolSpec` over `Service`) and the MCP client are built. WASM with a capability bus is to be evaluated for an open plugin ecosystem, beside MCP: MCP for integrations that need full OS access, WASM for sandboxed community plugins. `Service` would become the functions a WASM plugin imports from the host, the contract in-process tools are written against. The web, image and sub-agent tools don't fit it yet: they reach external systems directly or through injected dependencies.

These cover tools a model calls. Work that cogmo's own state machines drive — a coding task's execution, later a channel — is to go to out-of-process connectors over gRPC: [connectors.md](connectors.md), whose contract and server are built.
