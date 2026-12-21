# Messaging Architecture `[proposed]`

How messages flow from platform to agent and back, across all channels.

## Core Concepts

| Concept | What it is | Owned by |
|-|-|-|
| Channel | Platform connection. Holds credentials (token, OAuth). | Org |
| User | Conversation owner. Owns conversations and personal memory. Identified on platforms via `user_identities`. | Org |
| Channel Session | Maps a platform address to an active conversation. Invisible to the agent. | Channel adapter |
| Inbound Message | Raw normalized platform input. Staging buffer for debounce batching. References the channel session it arrived through. Immutable. | Channel adapter |
| Conversation | Agent dialogue thread. Shared LLM context, linked to a profile. | Agent |
| Message | One agentic conversation turn (user or assistant). A user message may consolidate multiple inbound messages; an assistant message is always a single response. | Agent |

> **"Conversation"** always means the agent dialogue (our DB entity). **"Channel Session"** maps a platform address to a conversation — the channel-side link. The agent never sees channel sessions.

## Data Model

| Table | Key columns | Notes |
|-|-|-|
| `channels` | type, credentials (encrypted), identityMode | Org-level. |
| `users` | id | Conversation owners. |
| `user_identities` | userId, channelId, platformHandle | Maps platform handle on a channel to internal UUID. IS the allowlist. |
| `profiles` | name, model | Org-scoped — shared across users. |
| `channel_sessions` | id, channelId, platformAddress, conversationId, status, receive, expiresAt | Maps platform address to conversation. `status`: `active` \| `closed`, at most one `active` row per `(channelId, platformAddress)` (`uq_sessions_active_address`). `receive`: `none` \| `routed` \| `all`. See [sessions.md](sessions.md). |
| `conversations` | id, userId, profileId, isPrivate | Agent-side. No reference to channels. `isPrivate` controls memory scope. |
| `messages` | id, conversationId, role, content, profileId, model, lastInboundMessageId, transcript_head | Immutable. `transcript_head` is set on assistant rows only (`chk_messages_transcript_head_assistant`; [prompt-caching.md](../prompt-caching.md#head-check-confirmed)). `lastInboundMessageId` on all messages for attribution. `profileId` + `model` stamp which profile+model was active — required because a conversation's profile can change and a profile's model can change, so neither alone identifies what produced a given turn. |
| `inbound_messages` | id, channelSessionId, conversationId, content, platformTs | Immutable. `content` is `InboundContentSchema`, the domain's inbound block model in `src/agent/conversation/inbound-content.ts`; the transport store imports it for the column, and the table stays transport's to migrate. `platformTs` = when user sent it (from platform API). `conversationId` denormalized from channel_sessions for query performance. User derived from `conversation.userId`. |

### Core Table Schemas

Source of truth is the Drizzle ORM schema in `src/<module>/store/schema.ts`. These capture design intent — validate against code before treating as final. Transport-specific tables (`channel_sessions`, `inbound_messages`, `user_identities`) are documented in their respective docs.

```sql
-- Enums
channel_identity_mode  AS ENUM ('fixed', 'mapped', 'create');  -- See identity.md.
message_role           AS ENUM ('user', 'assistant');

channels (
  id               UUID v7 PK,
  type             TEXT NOT NULL,              -- 'direct', 'telegram', 'slack', 'web'
  credentials      JSONB NOT NULL,             -- encrypted: token, OAuth, etc.
  identity_mode    channel_identity_mode NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (type) WHERE identity_mode = 'fixed'  -- one fixed-identity channel per type; key of `insertOrRecoverFixedChannel`
);

profiles (
  id               UUID v7 PK,
  user_id          UUID FK → users,            -- NULL = org profile (read-only via Transport, managed out-of-band via psql/wizard); set = user profile (owned by that user)
  name             TEXT NOT NULL,
  base_prompt      TEXT NOT NULL,
  model            TEXT NOT NULL,              -- LLM model identifier
  tool_set         JSONB NOT NULL,             -- enabled tool names
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, name) NULLS NOT DISTINCT    -- org profiles (user_id = NULL) treated as equal by name, so "default" can only exist once across all org profiles; a user can still pick "default" for themselves
);

conversations (
  id               UUID v7 PK,
  user_id          UUID FK → users NOT NULL,
  profile_id       UUID FK → profiles NOT NULL,
  is_private       BOOLEAN NOT NULL,           -- controls memory scope. See identity.md.
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

messages (
  id                       UUID v7 PK,
  conversation_id          UUID FK → conversations NOT NULL,
  role                     message_role NOT NULL,
  content                  JSONB NOT NULL,       -- StoredMessageContentSchema: ContentBlock[] without base64 attachments, plus image_ref / document_ref. See prompt-caching.md → Stored shapes.
  profile_id               UUID FK → profiles NOT NULL,  -- active profile for the turn this row belongs to
  model                    TEXT NOT NULL,        -- model active for the turn; legacy backfill = '<legacy>' sentinel
  last_inbound_message_id  UUID NOT NULL,        -- attribution cursor. See debounce.md.
  first_inbound_message_id UUID,                 -- handle-message turn rows written before `turns`: the batch's first inbound. See Message Attribution.
  transcript_head          JSONB,                -- TranscriptHeadSchema; assistant rows. See prompt-caching.md → Head check.
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Index: (conversation_id, id) — primary query for context assembly
```

## Identity, Attribution & Memory Scoping

See [identity.md](identity.md) — identity modes (`fixed`, `mapped`, `create`), user attribution via `conversations.userId`, memory scoping via `isPrivate`, group chat constraints.

## Ownership Boundaries

**Channel side (adapters via `Transport` interface):**

- **Writes:** `inbound_messages`, `channel_sessions`
- **Reads:** `channel_sessions` (resolve session), `user_identities`
- **Creates:** conversations, sessions
- **Manages:** session lifecycle (create, close, extend), identity resolution

**Routing layer:**

- **Reads:** `channel_sessions` (resolve delivery targets), `inbound_messages` (source routing)
- **Writes:** none — emits `outbound/deliver` events

**Agent side (orchestrator):**

- **Writes:** `messages`
- **Reads:** `inbound_messages` (to build turn), `messages` (history)
- **Never touches:** `channel_sessions`, `channels`, `user_identities`

Sequential handoff — channel side is done writing before orchestrator reads. The event bus is the boundary.

## Inbound Flow

1. Channel adapter receives raw platform input (webhook, polling, stdin)
2. Normalize: strip @mention, resolve platform refs, convert entities to markdown
3. Resolve or create session via `transport.resolveSession()` / `transport.createConversation()` (identity resolved internally)
4. Emit via `transport.emit(sessionId, content: InboundContent)` — persists inbound message + emits `inbound/arrived`

**Control commands** (`/start`, `/new`, `/sessions`, `/resume`, `/name`, `/end`, `/profile`, `/model`, `/cancel`) intercepted by adapter before step 2. No persist, no event, no LLM call — they call `Transport` admin methods directly (or adapter-local state for interactive dialogs like `/profile new|edit` and its `/cancel`). See [sessions.md](sessions.md), [adapters.md](adapters.md), and [telegram.md](telegram.md) for the canonical command table.

## Agent Pipeline

Shared core — same for all platforms. The agent never knows which platform the message came from.

1. Receive `inbound/ready` event (from debounce layer)
2. Admit the conversation's `pending` inbound rows into a `turns` row, or defer them to the open turn, or claim nothing in cooldown — one transaction behind the conversation write ([turn-batching.md → Admission](../turn-batching.md#admission))
3. Read the conversation's current `profile_id`; resolve `profile.model`. This is the snapshot used for the entire turn.
4. Batch the turn's rows into one user `messages` row (set `lastInboundMessageId` = max inbound ID; stamp `profile_id` + `model` from the turn snapshot) and record it as the turn's `user_message_id`
5. Load conversation history
6. Assemble system prompt (profile base prompt + steering rules + memories)
7. Run agentic loop using the snapshotted model
8. Persist all new messages produced by the loop (intermediate tool_use/tool_result turns + final assistant), each as a `messages` row with full `ContentBlock[]` content. All carry the same `lastInboundMessageId`, `profile_id`, and `model`.
9. Emit `response/ready` event

Concurrency: `conversationTurnConcurrency` (`limit: 1`, env-scoped, keyed on `conversationId`) — one batch at a time per conversation. Second batch queues in Inngest until the first completes. The key is shared with `pipeline-stage-runner`, so pipeline stage turns queue with chat turns on a run's conversation.

## Event Bus

Four boundary events connect adapters to the agent pipeline. The debounce window between `inbound/arrived` and `inbound/ready` is in [debounce.md](debounce.md).

| Event | Payload | Emitter | Consumers |
|-|-|-|-|
| `inbound/arrived` | conversationId, inboundMessageId | Adapter | Debounce layer |
| `inbound/ready` | conversationId, triggerInboundId (nullable) | Debounce layer | Orchestrator |
| `response/ready` | conversationId, messageId | Orchestrator | Router |
| `outbound/deliver` | messageId, channelSessionId, channelId, platformAddress | Router | Per-channel adapters |

Events carry minimal data — IDs and routing info. Consumers derive what they need from their own tables.

`inbound_messages` exists because of debounce. Without debounce, every inbound message IS a conversation turn — one table suffices. With debounce, raw messages need a staging area before batching into turns. See [debounce.md](debounce.md) for the full design.

## Profile and Model Stamping

Every `messages` row carries `profile_id` and `model` — both NOT NULL, both stamped at insert time, never updated. The pair identifies the turn the row belongs to.

**Why both:** profiles can be switched mid-conversation (`/profile switch coder` updates `conversations.profile_id` for future turns), and `profile.model` can be edited independently (`/model claude-opus-4-6`). Storing only `conversations.profile_id` would lose the historical profile; storing only the profile would lose the historical model. Both are needed to answer "what was active for this turn?".

**Snapshot semantic:** at turn-start the orchestrator reads `conversations.profile_id` and resolves `profile.model`. That `(profile_id, model)` pair is the turn snapshot, stamped on every row produced by the turn — user batch, intermediate assistant, tool_result, final assistant. All share the same stamp, except after a switch between two attempts of a turn's preparation ([turn-workflow.md → Failure modes](../turn-workflow.md#failure-modes)). This makes the invariant trivially NOT NULL on every row regardless of role.

**Switch effective time:** profile and model changes take effect on the *next* turn. In-flight turns and running compactions finish on their existing snapshot. A `/profile switch` issued mid-turn updates `conversations.profile_id` but the running turn keeps stamping its original snapshot; the next turn picks up the new value.

**Legacy rows:** pre-stamping rows are backfilled with `model = '<legacy>'` (angle brackets disambiguate from real model IDs — no provider uses `<` in model strings). `profile_id` is backfilled from `conversations.profile_id`. Queries that audit usage should filter `WHERE model <> '<legacy>'`.

**No DEFAULT on `model`:** every insert site must stamp explicitly. Forgetting to pass the snapshot is a compile-time error rather than a silent fallback to a wrong value.

## Inbound Message / Message Attribution

All messages carry `lastInboundMessageId` — "the latest inbound message ID when this message was created." Set on every insert for simplicity. Attribution uses the range between consecutive **assistant** messages' cursors (not user messages — handles dangling user turn recovery correctly).

```sql
-- Which inbound messages were processed into this response?
SELECT * FROM inbound_messages
WHERE conversation_id = ?
  AND id > prev_assistant_msg.last_inbound_message_id
  AND id <= this_assistant_msg.last_inbound_message_id;
```

No join table, no FK from inbound to messages. Both tables stay immutable (insert-only). The cursor is set once at message creation.

**Batch membership.** A `handle-message` turn's rows are the `inbound_ids` of its `turns` row, and each row's `batch_status` says whether it waits (`pending`), belongs to an open turn (`claimed`, with `turn_id`), or was answered ([turn-batching.md](../turn-batching.md)). The cursor range above stays the attribution of history. Turn rows written before `turns` carry `first_inbound_message_id`, the batch's first inbound, so `[first_inbound_message_id, last_inbound_message_id]` is the batch that turn re-read; the Observer's Covered test reads it for that history only ([observation.md](../observation.md)). Nothing writes it for a turn with a `turns` row, and it is NULL on every other row.

**Why ID cursor over timestamp?** Monotonic UUIDv7, no clock skew, no precision edge cases. Same pattern as Kafka offsets and Stripe settlement cursors.

## Response Routing

`response/ready → {routing logic} → outbound/deliver per session`. A single channel-agnostic router resolves targets and emits delivery events. Per-channel adapters handle their own deliveries. See [response-routing.md](response-routing.md).

## Streaming `[proposed]`

Real-time token delivery for streaming-capable channels (Web UI). Batch channels (Telegram, Slack) receive the complete message via `outbound/deliver` after persist.

Routing targets are computable BEFORE the response exists — conversationId, source sessions, lastInbound session, `receive: "all"` sessions are all known at turn start. This enables pre-evaluated routing: determine WHERE to deliver, then stream content to streaming targets while the LLM generates.

```
1. Load inbound messages, build user turn (existing)
2. Pre-evaluate routing targets → partition into streaming vs batch
3. Start LLM call (stream: true)
4. For each chunk: push to streaming targets (in-memory EventEmitter → SSE)
5. On completion:
   a. Persist assistant message
   b. Emit response/ready (always — canonical completion signal)
   c. Respond function → outbound/deliver for ALL targets
      - Streaming targets: deliver() sends messageId (content already streamed)
      - Batch targets: deliver() sends full message content
```

Streaming happens INSIDE the orchestrator. The EventEmitter is in-process — the SSE handler listens and pushes to the browser. Zero additional infrastructure.

For v0 (Telegram only): no streaming needed. Batch delivery only.

## Channels

| Channel | Type | Sessions per instance | Notes |
|-|-|-|-|
| Direct | Programmatic | Many | HTTP routes on the web server, one revocable token per client, replies on a feed ([direct-ingress.md](direct-ingress.md)). Console script, automations, tests. |
| Telegram | Interactive | 1 (personal DM) | Primary. See [telegram.md](telegram.md). |
| Slack | Interactive | Many (threads, DMs, channels) | @mention to invoke, thread = conversation |
| Discord | Interactive | Many (same as Slack) | @mention to invoke, thread = conversation |
| Web UI | Interactive | Many | Full control. Settings, memory browser, history. |
| API | Programmatic | Many | JSON in/out. Automations and integrations. |

Email is a tool (`send_email`), not a channel — the agent sends email as an action.

### Thread & Mention Model `[confirmed]`

Researched production bots (Claude, ChatGPT, Dust, GitHub Copilot) — all require @mention. Auto-reply in threads was tried and failed due to noise, cost, loops, rate limits, and wrong-context responses.

| Context | Bot responds to | Why |
|-|-|-|
| DM (any platform) | Every message | 1:1 with bot, no ambiguity |
| Channel/group thread | @mention only | Avoids noise, cost, loops |

**Thread mapping:** One thread = one conversation. @mention in a channel creates a thread. Subsequent @mentions in the same thread continue the conversation.

### Conversation History Ownership `[proposed]`

**Our DB owns the history.** Platform APIs (Slack, Discord) are supplementary — used to load human-to-human messages for context at invocation time, but our DB is the primary store.

**Why not rely on platform history:**
- Slack free plan: 90-day limit, permanent deletion after 1 year
- Admin retention policies can auto-delete at any time
- User message deletion breaks thread context
- Slack API rate limits: 1 req/min for non-marketplace apps (May 2025)
- Letta (the one agent that does persistent memory) stores its own history for the same reasons

**What we store:**
- User messages directed at the bot (@mention text, DM text)
- Bot responses
- Human-to-human messages observed in threads (for context quality)

**Retention lifecycle** (requires Observer, future work):
1. **Active** — messages in DB, used for conversation context
2. **Extracted** — Observer has processed them into Hindsight memories
3. **Recycled** — raw messages deleted per channel retention policy, facts live on in memory

Per-channel retention policies (e.g., delete Slack messages after Observer extraction) address platform compliance. For v0, store everything.

**Observer implication:** Multi-channel means the Observer must handle both long conversations (Telegram DM) and many short fragments (Slack threads). Different extraction patterns — summarize vs aggregate-and-connect. Not a blocker for channel design, but a constraint for Observer design.

## Platform Mapping

| | Direct messages | Group chats | Web UI (future) |
|-|-|-|-|
| Channel to Chats | 1:many (one per user) | 1:many (threads) | 1:many (tabs) |
| Address to Conversations | 1:many (`/new`) | 1:1 (thread = conv) | many:many (sidebar) |
| Turn trigger | Every message | @mention only | Every message |
| Delivery | sendMessage | postMessage(thread) | SSE + POST |
| Thinking indicator | sendChatAction | Emoji reaction | Custom spinner |

## Interfaces

See [adapters.md](adapters.md) for the `StartAdapter` / `Adapter` / `Transport` interfaces.

Agent returns markdown text. Adapters handle platform-specific rendering. No rich intermediate representation.

## Open Questions

| Question | Status |
|-|-|
| Inbound message retention | Not designed — when to delete after Observer extraction |
| Observer trigger mechanism | Not designed |
