# Messaging Architecture `[confirmed]`

How messages flow from a platform to the agent and back, across all channels.

| Subject | Doc |
|-|-|
| Who a platform user is, and who may write | [identity.md](identity.md) |
| Which conversation a chat is on | [sessions.md](sessions.md) |
| When a burst of messages becomes a turn | [debounce.md](debounce.md) |
| Which chats get the reply | [response-routing.md](response-routing.md), [streaming.md](streaming.md) |
| What a channel implements | [adapters.md](adapters.md), [telegram.md](telegram.md), [direct-ingress.md](direct-ingress.md), [web-ui.md](../web-ui.md) |
| Photos and files | [attachments.md](attachments.md) |

## Core Concepts

| Concept | What it is | Owned by |
|-|-|-|
| Channel | A platform connection, with its credentials | Org |
| User | Owns conversations and personal memory. Platforms know them through `user_identities` | Org |
| Channel session | Maps a platform address to a conversation | Channel side |
| Inbound message | One normalized platform message, waiting to be batched into a turn | Channel side |
| Conversation | An agent dialogue: shared LLM context and a profile | Agent |
| Message | One row of the dialogue. A user row may hold several inbounds | Agent |

"Conversation" always means the agent dialogue. The agent never sees channel sessions.

## Ownership Boundaries

| | Writes | Reads |
|-|-|-|
| **Channel side**: adapters, through `Transport` | `inbound_messages`, `channel_sessions`, conversations | `channel_sessions`, `user_identities` |
| **Routing** | Nothing: it calls the adapters | `channel_sessions`, `inbound_messages` |
| **Agent side** | `messages`, and the batching columns of `inbound_messages` | `inbound_messages`, `messages` |

A scheduled fire, a scheduled skill's result and a pipeline start also insert inbounds or move sessions, through the transport store.

## The path of a message

1. The adapter receives the platform's update and normalizes it. It handles a control command itself: the command isn't stored as an inbound and starts no turn.
2. It resolves the address's session, or creates a conversation ([sessions.md](sessions.md)).
3. `transport.emit(sessionId, content, platformTs)` writes the inbound row and owes `inbound/arrived` in one transaction ([owed-events.md](../owed-events.md)).
4. The debounce window waits for quiet, then `inbound/ready` wakes the conversation ([debounce.md](debounce.md)).
5. `route-wake` defers the message to a running turn or records `turn/wake`, and admission batches the waiting rows into a turn ([turn-batching.md](../turn-batching.md)).
6. The turn runs on the conversation's lane, streams to the target sessions, stores the reply, and sends each session what its stream didn't cover ([turn-workflow.md](../turn-workflow.md)).

Events carry ids and the kind of wake, never content. They are listed in [debounce.md → Events](debounce.md#events).

The agent returns markdown. Adapters render it for the platform; there is no richer format in between.

## Schemas

The source of truth is the Drizzle schema in `src/<module>/store/schema.ts`.

| Table | In |
|-|-|
| `channel_sessions`, `inbound_messages` | [sessions.md](sessions.md#schema-1) |
| `boundary_pending` | [sessions.md](sessions.md#schema) |
| `users`, `user_identities` | [identity.md](identity.md#schema) |
| `profiles` | Below; memory columns in [memory.md](../memory.md) and [evolution.md](../evolution.md), voice in [voice.md](../voice.md), streaming in [streaming.md](streaming.md#per-profile-presentation-knobs-confirmed) |

```sql
channel_identity_mode  AS ENUM ('fixed', 'mapped', 'create');  -- identity.md
message_role           AS ENUM ('user', 'assistant');

channels (
  id                     UUID v7 PK,
  type                   TEXT NOT NULL,              -- 'direct', 'telegram', 'web'
  credentials            JSONB NOT NULL,             -- names secrets, e.g. { tokenSecretName }; holds none
  identity_mode          channel_identity_mode NOT NULL,
  voice_max_reply_chars  INTEGER NOT NULL DEFAULT 700,  -- voice.md
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (type) WHERE identity_mode = 'fixed'        -- one fixed-identity channel per type; key of `insertOrRecoverFixedChannel`
);

profiles (
  id               UUID v7 PK,
  user_id          UUID FK → users,                  -- NULL = org profile, read-only through Transport (adapters.md → Profile admin)
  name             TEXT NOT NULL,
  base_prompt      TEXT NOT NULL,
  model            TEXT NOT NULL,
  tool_set         JSONB NOT NULL,                   -- enabled tool names
  private          BOOLEAN NOT NULL DEFAULT false,   -- permanent once set (agents.md → Private Profiles)
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, name) NULLS NOT DISTINCT          -- one org "default"; a user can still have their own
);

conversations (
  id               UUID v7 PK,
  user_id          UUID FK → users NOT NULL,
  profile_id       UUID FK → profiles NOT NULL,
  is_private       BOOLEAN NOT NULL,                 -- identity.md
  voice_mode, cooldown_state,                        -- voice.md; agent-resilience.md → Storage
  alias            TEXT,                             -- the user's name for it; sessions.md → Aliases
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, alias) WHERE alias IS NOT NULL
);

messages (
  id                       UUID v7 PK,
  conversation_id          UUID FK → conversations NOT NULL,
  role                     message_role NOT NULL,
  content                  JSONB NOT NULL,           -- StoredMessageContentSchema (prompt-caching.md → Stored shapes)
  profile_id               UUID FK → profiles NOT NULL,
  origin                   TEXT,                     -- origin tag of the class its profile had; NULL: unknown (../memory.md → Whose words a turn holds)
  model                    TEXT NOT NULL,
  last_inbound_message_id  UUID NOT NULL,
  first_inbound_message_id UUID,                     -- turn rows older than `turns` only
  transcript_head          JSONB,                    -- assistant rows only (prompt-caching.md → Head check)
  input_tokens, output_tokens,                       -- context-management.md → Fast Path
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Index: (conversation_id, id), for context assembly
```

`messages` is insert-only. An inbound's content never changes; its `batch_status` and `turn_id` do.

## Profile and Model Stamping

Every `messages` row carries `profile_id` and `model`, stamped at insert and never updated: a conversation's profile can change, and so can a profile's model, so neither alone says what produced a turn.

- **One snapshot per turn.** The turn's preparation reads the conversation's profile and its model, and every row of the turn carries that pair. The exception is a switch between two attempts of the preparation ([turn-workflow.md → Failure modes](../turn-workflow.md#failure-modes)).
- **A switch takes effect on the next turn.** A running turn or compaction finishes on its own snapshot.
- **`model` has no default**, so an insert that forgets the snapshot doesn't compile.
- **`<legacy>`** marks rows older than the stamp. An audit of usage filters `model <> '<legacy>'`.

## Message Attribution

- **A turn's inbounds are its `turns` row's `inbound_ids`** ([turn-batching.md](../turn-batching.md)). Read those, not a range of ids: a row with a lower id can commit after a later reply.
- **`last_inbound_message_id`** is the greatest id in the turn's batch, the same on every row of the turn. For history older than `turns`, the inbounds a reply answered are those between the previous assistant row's cursor and its own.
- **`first_inbound_message_id`** has no reader, and new rows leave it null.

## Channels

| Channel | Sessions | Notes |
|-|-|-|
| Telegram | One per DM | Primary |
| Web UI | One per open tab | Settings, memory browser, history |
| Direct | One per client address | HTTP routes with a token per client, replies on a feed: the console script, automations, tests |

### Group channels `[proposed]`

None is built: no adapter serves a group, Slack or Discord, and Telegram drops every update from outside a private chat. If one is:

- **It answers only an @mention in a group, and every message in a DM.** Production bots (Claude, ChatGPT, Dust, GitHub Copilot) all require the mention; auto-replying in threads failed through noise, cost, loops and answers in the wrong context.
- **One thread is one conversation.** A mention in a channel starts a thread.
- **Our database owns the history**, other people's messages in the thread included. The platform's can't be relied on: Slack's free plan hides messages after 90 days, admins set retention, deletions break threads, and its history API is limited to about one call a minute for apps outside the marketplace.
- **Memory needs a rule first** ([identity.md](identity.md#memory-scoping)).
- **The Observer** would meet many short threads as well as long DMs, which need different extraction.

## Retention `[proposed]`

Nothing deletes raw messages. The intended lifecycle is active, extracted by the Observer into memory, then deleted under a retention policy per channel. When to delete is not designed.
