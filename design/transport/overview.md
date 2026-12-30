# Messaging Architecture `[confirmed]`

How messages flow from platform to agent and back, across all channels.

## Core Concepts

| Concept | What it is | Owned by |
|-|-|-|
| Channel | Platform connection. Holds credentials (token, OAuth). | Org |
| User | Conversation owner. Owns conversations and personal memory. Identified on platforms via `user_identities`. | Org |
| Channel Session | Maps a platform address to an active conversation. Invisible to the agent. | Channel adapter |
| Inbound Message | Raw normalized platform input. Staging buffer for debounce batching. References the channel session it arrived through. Its content never changes; its batching columns do. | Channel adapter |
| Conversation | Agent dialogue thread. Shared LLM context, linked to a profile. | Agent |
| Message | One agentic conversation turn (user or assistant). A user message may consolidate multiple inbound messages; an assistant message is always a single response. | Agent |

> **"Conversation"** always means the agent dialogue (our DB entity). **"Channel Session"** maps a platform address to a conversation — the channel-side link. The agent never sees channel sessions.

## Data Model

| Table | Key columns | Notes |
|-|-|-|
| `channels` | type, credentials, identityMode | Org-level. `credentials` names secrets (`tokenSecretName`), which the registry resolves from the encrypted store at start. |
| `users` | id | Conversation owners. |
| `user_identities` | userId, channelId, platformHandle | Maps platform handle on a channel to internal UUID. IS the allowlist. |
| `profiles` | name, model | Org-scoped — shared across users. |
| `channel_sessions` | id, channelId, platformAddress, conversationId, status, receive, expiresAt | Maps platform address to conversation. `status`: `active` \| `closed`, at most one `active` row per `(channelId, platformAddress)` (`uq_sessions_active_address`). `receive`: `none` \| `routed` \| `all`. See [sessions.md](sessions.md). |
| `conversations` | id, userId, profileId, isPrivate | Agent-side. No reference to channels. `isPrivate` gates resume, aliases, broadcast and listing. |
| `messages` | id, conversationId, role, content, profileId, model, lastInboundMessageId, transcript_head | Immutable. `transcript_head` is set on assistant rows only (`chk_messages_transcript_head_assistant`; [prompt-caching.md](../prompt-caching.md#head-check-confirmed)). `lastInboundMessageId` on all messages for attribution. `profileId` + `model` stamp which profile+model was active — required because a conversation's profile can change and a profile's model can change, so neither alone identifies what produced a given turn. |
| `inbound_messages` | id, channelSessionId, conversationId, content, platformTs, batchStatus, turnId | `content` never changes; `batchStatus` and `turnId` move with [turn batching](../turn-batching.md#schema). `content` is `InboundContentSchema`, the domain's inbound block model in `src/agent/conversation/inbound-content.ts`; the transport store imports it for the column, and the table stays transport's to migrate. `platformTs` = when user sent it (from platform API). `conversationId` denormalized from channel_sessions for query performance. User derived from `conversation.userId`. |

### Core Table Schemas

Source of truth is the Drizzle ORM schema in `src/<module>/store/schema.ts`. These capture design intent — validate against code before treating as final. Transport-specific tables (`channel_sessions`, `inbound_messages`, `user_identities`) are documented in their respective docs.

```sql
-- Enums
channel_identity_mode  AS ENUM ('fixed', 'mapped', 'create');  -- See identity.md.
message_role           AS ENUM ('user', 'assistant');

channels (
  id               UUID v7 PK,
  type             TEXT NOT NULL,              -- 'direct', 'telegram', 'slack', 'web'
  credentials      JSONB NOT NULL,             -- names secrets, e.g. { tokenSecretName }; holds none
  identity_mode    channel_identity_mode NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (type) WHERE identity_mode = 'fixed'  -- one fixed-identity channel per type; key of `insertOrRecoverFixedChannel`
);

profiles (
  id               UUID v7 PK,
  user_id          UUID FK → users,            -- NULL = org profile (read-only via Transport, managed out-of-band: the wizard, `cogmo profile`); set = user profile (owned by that user)
  name             TEXT NOT NULL,
  base_prompt      TEXT NOT NULL,
  model            TEXT NOT NULL,              -- LLM model identifier
  tool_set         JSONB NOT NULL,             -- enabled tool names
  private          BOOLEAN NOT NULL DEFAULT false, -- permanent once set. See ../agents.md → Private Profiles
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, name) NULLS NOT DISTINCT    -- org profiles (user_id = NULL) treated as equal by name, so "default" can only exist once across all org profiles; a user can still pick "default" for themselves
);

conversations (
  id               UUID v7 PK,
  user_id          UUID FK → users NOT NULL,
  profile_id       UUID FK → profiles NOT NULL,
  is_private       BOOLEAN NOT NULL,           -- see identity.md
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

See [identity.md](identity.md) — identity modes (`fixed`, `mapped`, `create`), user attribution via `conversations.userId`, memory scoping, non-private conversations.

## Ownership Boundaries

**Channel side (adapters via `Transport` interface):**

- **Writes:** `inbound_messages`, `channel_sessions`
- **Reads:** `channel_sessions` (resolve session), `user_identities`
- **Creates:** conversations, sessions
- **Manages:** session lifecycle (create, supersede, resume, close), identity resolution

**Routing layer:**

- **Reads:** `channel_sessions` (resolve delivery targets), `inbound_messages` (source routing)
- **Writes:** none — calls the adapters

**Agent side (orchestrator):**

- **Writes:** `messages`, and the batching columns of `inbound_messages`
- **Reads:** `inbound_messages` (to build turn), `messages` (history)
- **Through the transport store:** a scheduled fire and a pipeline start insert inbounds and move sessions

Sequential handoff — channel side is done writing before orchestrator reads. The `Transport` and `Adapter` interfaces are the boundary.

## Inbound Flow

1. Channel adapter receives raw platform input (webhook, polling, stdin)
2. Normalize: strip @mention, resolve platform refs, convert entities to markdown
3. Resolve or create session via `transport.resolveSession()` / `transport.createConversation()` (identity resolved internally)
4. Emit via `transport.emit(sessionId, content, platformTs)` — persists the inbound message and owes `inbound/arrived` in one transaction ([owed-events.md](../owed-events.md))

**Control commands** (`/start`, `/new`, `/sessions`, `/resume`, `/name`, `/end`, `/profile`, `/model`, `/cancel`) intercepted by adapter before step 2. No persist, no event, no LLM call — they call `Transport` admin methods directly (or adapter-local state for interactive dialogs like `/profile new|edit` and its `/cancel`). See [sessions.md](sessions.md), [adapters.md](adapters.md), and [telegram.md](telegram.md) for the canonical command table.

## Agent Pipeline

Shared core — same for all platforms. The agent never knows which platform the message came from.

1. Receive `turn/wake`, which `route-wake` records for an `inbound/ready` (from the debounce layer) that needs a turn ([turn-workflow.md → Routing a wake](../turn-workflow.md#routing-a-wake))
2. Admit the conversation's `pending` inbound rows into a `turns` row, or defer them to the open turn, or claim nothing in cooldown — one transaction behind the conversation write ([turn-batching.md → Admission](../turn-batching.md#admission))
3. Read the conversation's current `profile_id`; resolve `profile.model`. This is the snapshot used for the entire turn.
4. Batch the turn's rows into one user `messages` row (set `lastInboundMessageId` = max inbound ID; stamp `profile_id` + `model` from the turn snapshot) and record it as the turn's `user_message_id`
5. Load conversation history
6. Load the conversation's system prompt snapshot, or open an epoch and render one from the profile, steering rules, core memory and tools. Recalled memories go in the user message's turn context ([prompt-caching.md](../prompt-caching.md))
7. Run agentic loop using the snapshotted model
8. Persist all new messages produced by the loop (intermediate tool_use/tool_result turns + final assistant), each as a `messages` row with full `ContentBlock[]` content. All carry the same `lastInboundMessageId`, `profile_id`, and `model`.
9. Emit `response/ready` event

Concurrency: the `conversation-turn` lane (`limit: 1`, keyed on `conversationId`) — one batch at a time per conversation; the second queues in the lane until the first completes. `pipeline-stage-runner` runs on the same lane, so stage turns queue with chat turns on a run's conversation.

## Event Bus

Four boundary events connect adapters to the agent pipeline. The debounce window between `inbound/arrived` and `inbound/ready` is in [debounce.md](debounce.md).

| Event | Payload | Emitter | Consumers |
|-|-|-|-|
| `inbound/arrived` | conversationId, inboundMessageId | The inbound edge; a resolved boundary hold; a scheduled fire | Debounce layer; the idle timer's cancel |
| `inbound/ready` | conversationId, triggerInboundId (nullable), origin; a settlement's turnId | Debounce layer; a settled turn; a lapsed cooldown | `route-wake` |
| `turn/wake` | conversationId, wakeEventId, origin, triggerInboundId (nullable); a settlement's turnId | `route-wake` | Orchestrator |
| `response/ready` | conversationId, messageId | Orchestrator | Idle timer |

Events carry ids and what kind of wake it is, never content. Consumers derive what they need from their own tables.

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

No join table, no FK from inbound to messages. The cursor is set once at message creation.

**Batch membership.** A `handle-message` turn's rows are the `inbound_ids` of its `turns` row, and each row's `batch_status` says whether it waits (`pending`), belongs to an open turn (`claimed`, with `turn_id`), or was answered ([turn-batching.md](../turn-batching.md)). The cursor range above stays the attribution of history. Turn rows written before `turns` carry `first_inbound_message_id`, the batch's first inbound, so `[first_inbound_message_id, last_inbound_message_id]` is the batch that turn re-read; the Observer's Covered test reads it for that history only ([observation.md](../observation.md)). Nothing writes it for a turn with a `turns` row, and it is NULL on every other row.

**Why ID cursor over timestamp?** Monotonic UUIDv7, no clock skew, no precision edge cases. Same pattern as Kafka offsets and Stripe settlement cursors.

## Response Routing and Streaming

The turn streams to the target sessions while the model answers and, once the reply is persisted, sends each session what its stream didn't cover. One channel-agnostic `DeliveryRouter` resolves the targets and calls the adapters; no event carries a delivery. See [response-routing.md](response-routing.md) and [streaming.md](streaming.md).

## Channels

| Channel | Type | Sessions per instance | Notes |
|-|-|-|-|
| Direct | Programmatic | Many | HTTP routes on the web server, one revocable token per client, replies on a feed ([direct-ingress.md](direct-ingress.md)). Console script, automations, tests. |
| Telegram | Interactive | 1 (personal DM) | Primary. See [telegram.md](telegram.md). |
| Web UI | Interactive | Many | Full control. Settings, memory browser, history. |

Slack and Discord adapters are not built.

### Thread & Mention Model `[proposed]`

For a group channel, none of which is built: Telegram drops every update from outside a private chat.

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

**Retention lifecycle** `[proposed]`. Steps 1 and 2 are built; nothing deletes raw messages:
1. **Active** — messages in DB, used for conversation context
2. **Extracted** — Observer has processed them into Hindsight memories
3. **Recycled** — raw messages deleted per channel retention policy, facts live on in memory

Per-channel retention policies (e.g., delete Slack messages after Observer extraction) would address platform compliance.

**Observer implication:** Multi-channel means the Observer must handle both long conversations (Telegram DM) and many short fragments (Slack threads). Different extraction patterns — summarize vs aggregate-and-connect. Not a blocker for channel design, but a constraint for Observer design.

## Platform Mapping

| | Direct messages | Group chats (not built) | Web UI |
|-|-|-|-|
| Channel to Chats | 1:many (one per user) | 1:many (threads) | 1:many (tabs) |
| Address to Conversations | 1:many (`/new`) | 1:1 (thread = conv) | many:many (sidebar) |
| Turn trigger | Every message | @mention only | Every message |
| Delivery | sendMessage | postMessage(thread) | SSE + POST |
| Thinking indicator | sendChatAction | Emoji reaction | Custom spinner |

## Interfaces

See [adapters.md](adapters.md) for the `AdapterModule` / `Adapter` / `Transport` interfaces.

Agent returns markdown text. Adapters handle platform-specific rendering. No rich intermediate representation.

## Open Questions

| Question | Status |
|-|-|
| Inbound message retention | Not designed — when to delete after Observer extraction |
