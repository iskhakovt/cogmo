# Identity & User Attribution `[confirmed]`

How platform users map to internal users, and how conversations are scoped.

## Identity Resolution

Each channel has an identity mode controlling how platform users map to internal users:

| Mode | Behavior | Use case |
|-|-|-|
| `fixed` | All messages map to one user (wildcard identity) | Personal TG agent, Direct |
| `mapped` | Lookup by platform handle, reject if not found | Family / corp — pre-registered users only |
| `create` `[proposed]` | Lookup by platform handle, create if not found. The creation isn't built and setup makes no such channel, so today it is `mapped` | Open access |

Identity resolution is internal to the transport layer — adapters pass `platformUserHandle`, the transport resolves it. See [adapters.md](adapters.md).

`resolveUser` matches the channel's wildcard row first, then the handle's row. The Invariant below keeps a wildcard row off `mapped` and `create` channels, so each mode reduces to one query:

| Mode | Query | On miss |
|-|-|-|
| `fixed` | `WHERE channel_id = ? AND is_wildcard = true` | — (always exists) |
| `mapped` | `WHERE channel_id = ? AND platform_handle = ?` | Reject |
| `create` | `WHERE channel_id = ? AND platform_handle = ?` | Reject; auto-creating the user and identity isn't built |

### Invariant

The channel's `identity_mode` determines which type of `user_identities` records are allowed. Enforced at the application level by whatever writes identity records (channel setup, admin operations, `create` mode auto-creation) — not via DB constraint.

| Mode | Allowed records |
|-|-|
| `fixed` | Exactly one wildcard record (`is_wildcard = true`, `platform_handle = NULL`) |
| `mapped` | Per-handle records only (`is_wildcard = false`, `platform_handle NOT NULL`) |
| `create` | Per-handle records only (`is_wildcard = false`, `platform_handle NOT NULL`) |

Wildcard and per-handle entries never coexist on the same channel.

**Future consideration:** PostgreSQL EXCLUDE constraint with `int4range(hashtext(platform_handle), ...) WITH &&` can enforce this at the DB level — `hashtext(NULL)` produces an unbounded range that overlaps everything. Requires `btree_gist` extension and has a theoretical hash collision caveat on non-NULL values. Evaluate if app-level enforcement proves insufficient.

## Schema

```sql
users (
  id               UUID v7 PK,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

```sql
user_identities (
  id               UUID v7 PK,
  user_id          UUID FK → users NOT NULL,
  channel_id       UUID FK → channels NOT NULL,
  platform_handle  TEXT,                        -- NULL for wildcard entries
  is_wildcard      BOOLEAN NOT NULL,            -- true ⟺ platform_handle IS NULL
  auto_created     BOOLEAN NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (channel_id, platform_handle), -- one wildcard per channel (PG15+)
  CHECK (is_wildcard = (platform_handle IS NULL))
);
```

The `user_identities` table IS the allowlist. No separate allowlist mechanism needed.

### Allowlist enforcement `[confirmed]`

An adapter on a channel that can be `mapped` (Telegram today) asks `transport.senders.admits(platformUserHandle)` before any handler runs for an inbound update; adapters whose channel is always `fixed` (Direct, web) skip it. A `fixed` channel admits every sender, and a `mapped` channel a handle with a `user_identities` row on it. Nothing auto-creates identities yet, so a `create` channel admits only such a handle too. A channel with no row admits no one, logged at warn.

An update from a sender the channel doesn't admit is dropped silently, whatever it is: a message, media, a command (`/start` included) or a callback tap. It gets no reply, no typing indicator and no download, and nothing is dispatched; the adapter logs the handle, never the content, once at info. A bot is publicly discoverable, so any reply confirms it is live and tells a stranger what it accepts, and any work done before the check, such as downloading a file into the attachment store, is an abuse path. A DB error during the check drops that update unprocessed: failing open would answer strangers.

Transport methods that take the caller's handle check it as well: an admitted user gets `access_denied` on someone else's conversation, and `identity_rejected` on someone else's coding task or pipeline run. The session path (`resolveSession`, `emit`, `boundary.append`, `boundary.resolve`) takes no sender. Telegram serves private chats only, so no two users share an address; a group channel would have to check the sender there.

The setup wizard, or `COGMO_TELEGRAM_ALLOWED_USERS` in a non-interactive setup, writes a `user_identities` row for each allowed Telegram user id. Nothing reads the variable at runtime.

## User Attribution

The userId lives on the conversation (`conversations.userId`). The conversation owner is the user who created it — resolved from identity at conversation creation time.

In group chats (`isPrivate: false`), the conversation is still owned by one user — the one who invoked the agent. Other people's messages are context, not separate user attributions.

## Memory Scoping

Memory is scoped by the conversation's user and its **profile**: its `memory_scope`, compartments and class ([memory.md](../memory.md), [evolution.md](../evolution.md)). `isPrivate` doesn't scope it. It gates resume, aliases, broadcasts and listing.

So a group channel needs a memory rule before it ships: a user who told the agent something in a DM and then calls it in a group would have it recalled there.

Adapter sets `isPrivate` when calling `createConversation()`.

## Group Chats `[proposed]`

No adapter serves them: Telegram drops every update from outside a private chat. What the transport already enforces for a non-private conversation:

Group conversations (`isPrivate: false`) are scoped to their platform thread:

- Forced `source` routing — responses stay in the originating thread
- No aliases or resume
- Not visible in Web UI
- Conversation owned by the invoking user

The agent may see messages from other participants (platform-dependent — Slack threads include all replies, Telegram groups include all messages). These are context for the agent, not separate user attributions. The conversation's userId determines memory access and billing.
