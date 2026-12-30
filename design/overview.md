# Overview

Personal life-management agent runtime. Long-running Node.js process that orchestrates specialist sub-agents, maintains persistent cross-session memory, schedules its own background work, and self-evolves through a 6-stage ladder.

## Glossary `[confirmed]`

| Term | Meaning |
|-|-|
| **Tool** | An LLM-callable function. Defined by name, description, and JSON Schema input. The LLM decides when to call it via `tool_use`. Implementation can be simple (return current time) or heavy (run a nested agent loop). See `ToolSpec` in `src/agent/tools.ts`. |
| **Agent** | A system prompt and a model that do one job. The conversation agent loops over tools. A sub-agent is one LLM call without tools, exposed to the conversation agent as a Tool ([agents.md](agents.md)); both kinds of tool are `ToolSpec` entries. |
| **Service** | Scoped runtime dependencies injected into tool handlers by the orchestrator. The ACL boundary — tools reach memory, files, core memory, coding, skill authoring, scheduling and pipelines through this interface, never via direct service references. A live skill's tool calls the skill runner, handing it the turn's service. Web, image and sub-agent tools call their providers with dependencies of their own, and what they send can hold user data. Scoped per conversation turn (userId, profile rules baked in). See `Service` in `src/agent/service.ts`. |
| **Channel** | A platform connection (Telegram, Direct, Web UI). DB row with credentials and identity mode. Each channel type has an `AdapterModule` in `src/transport/adapters/`. |
| **Channel Session** | Maps a platform address to an active conversation (a Telegram DM, a Direct client's address, a Web UI tab). Invisible to the agent — only the transport layer manages sessions. |
| **Conversation** | A dialogue thread with shared LLM context. No explicit lifecycle — just goes idle. |
| **Profile** | A named agent configuration: base prompt, model, enabled tools. Conversations use a profile. |
| **Orchestrator** | `handle-message`, the turn workflow ([turn-workflow.md](turn-workflow.md)). Thin controller — its activities admit the turn, construct the scoped service, run the loop's iterations and tool calls, persist and deliver the reply. Zero business logic. |
| **Control Command** | A channel command that doesn't go through the orchestrator (`/new`, `/profile`, `/model`, `/voice`). Intercepted by the channel adapter, executed via domain services directly. Most answer at once without an LLM call; `/compact` and `/reflect` make one. Distinct from regular messages which flow through the full pipeline. |
| **Steering Rules** | Dynamic behavioral rules stored as DB rows, injected into system prompts at invocation time. Can be global or scoped to a profile. Managed by evolution stages. |
| **Observer** | Post-conversation extraction. Runs after a conversation goes idle, extracts facts into Hindsight memory and corrections into steering rules. |

## What It Is For `[confirmed]`

- **Manages life-wide knowledge:** email, calendar, finances, health, travel, recipes, people, decisions
- **Proactively acts:** morning briefings, nudges, and, planned, scheduled ingestion of email, calendars and other sources
- **Learns over time:** extracts facts from every interaction, evolves prompts and skills as data accumulates
- **Exposes pluggable interfaces:** Telegram first, but messenger is just transport

Month 6 should be qualitatively different from month 1.

## Constraints `[confirmed]`

| Constraint | Value |
|-|-|
| Local LLM | Cloud only for now — revisit when local hardware justifies it |
| Language | TypeScript on Node.js (not Bun — documented memory leaks in long-running processes) |
| Framework | None — raw Anthropic/OpenAI SDK |
| Budget | ~$80-200/mo API costs (Sonnet for real-time); coding delegation runs `claude -p` on a subscription |

## Cost Model `[confirmed]`

| Use case | Method | Cost |
|-|-|-|
| Interactive (Telegram) | Anthropic SDK, per-token | ~$80-200/mo (Sonnet) |
| Background (extraction, evolution, scheduled turns) | Configured API provider | Per-token |
| Coding delegation | `claude -p` headless in a sandbox | $0 (subscription) |
| Local sub-tasks (planned) | Ollama | $0 after hardware |

## Scaling Path `[proposed]`

Monitor RAM and API costs. Scale the host or add local inference when actual pressure appears, not before ([infrastructure.md](infrastructure.md) → Scaling Triggers).
