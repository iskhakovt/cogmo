# Identity & User Attribution `[confirmed]`

How a platform user maps to an internal user, and who may write to the bot.

## Identity Resolution

An adapter passes the `platformUserHandle`, and the transport resolves it. A channel's `identity_mode` says which rows it may have:

| Mode | Lookup in `user_identities` | On a miss | `user_identities` rows allowed | Used by |
|-|-|-|-|-|
| `fixed` | The channel's wildcard row | Can't happen | Exactly one wildcard (no handle) | Direct, web |
| `mapped` | The handle's row | Reject | One per handle | Telegram |
| `create` `[proposed]` | The handle's row | Create the user and identity. **Not built**: it rejects, and setup makes no such channel | One per handle | Open access |

**Wildcard and per-handle rows never share a channel, and the allowlist depends on it.** Resolution takes a wildcard row on a `fixed` channel only, and the handle's row otherwise, so a wildcard row on a `mapped` channel admits nobody. The writers of identity rows hold the rule (channel setup, admin operations); nothing in the database does.

## Schema

```sql
users (
  id               UUID v7 PK,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

user_identities (
  id               UUID v7 PK,
  user_id          UUID FK → users NOT NULL,
  channel_id       UUID FK → channels NOT NULL,
  platform_handle  TEXT,                        -- NULL is the wildcard
  auto_created     BOOLEAN NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (channel_id, platform_handle) -- one wildcard per channel
);
```

`user_identities` is the allowlist; there is no other. The setup wizard, or `COGMO_TELEGRAM_ALLOWED_USERS` in a non-interactive setup, writes a row for each allowed Telegram user id. Nothing reads the variable at runtime.

### Allowlist enforcement `[confirmed]`

**Asked before any work.** An adapter whose channel can be `mapped` (Telegram) asks `transport.senders.admits(platformUserHandle)` before any handler runs. Direct and web are always `fixed` and skip it.

| Channel | Admits |
|-|-|
| `fixed` | Every sender |
| `mapped`, `create` | A handle with a `user_identities` row on it |
| No channel row | No one, logged at warn |

**A refused update is dropped in silence**, whatever it is: a message, media, a command (`/start` included) or a button tap. No reply, typing indicator, download or dispatch. The adapter logs the handle, never the content. A bot can be found by anyone, a reply tells a stranger it is live, and work done before the check, such as storing a file, is an abuse path.

**It fails closed:** a database error during the check drops the update.

**Transport methods that take a handle check it too:** an admitted user gets `access_denied` on someone else's conversation, and `identity_rejected` on someone else's coding task or pipeline run. Skills and MCP servers belong to the whole installation, so only its owner, the oldest `users` row, approves, denies, disables, enables or rolls back a skill's deploy, approves an MCP server, and approves or rejects an MCP tool (`resolveOwner`, and `ownerOnly` for a button); anyone else is refused. The CLI acts as the owner. The session path (`resolveSession`, `emit`, `boundary.append`, `boundary.resolve`) takes no sender. That is safe while Telegram serves private chats only, so no two users share an address; a group channel would have to check the sender there.

## User Attribution

A conversation belongs to the user who created it (`conversations.user_id`), and a message's user is its conversation's.

## Memory Scoping

Memory is scoped by the conversation's user and its **profile**: its `memory_scope`, compartments and class ([memory.md](../memory.md), [evolution.md](../evolution.md)). `is_private` doesn't scope it.

So a group channel needs a memory rule before it ships: what a user told the agent in a DM would be recalled when they call it in a group.

## Non-private conversations

The adapter sets `isPrivate` when it creates a conversation. No adapter serves groups today, but the transport already holds a non-private conversation to its own thread:

- Only source routing: a broadcast throws ([response-routing.md](response-routing.md)).
- No alias, resume or history read (`access_denied`).
- Not listed in `/sessions` or the web UI.
- Owned by the user who invoked the agent. Other people's messages would be context, not separate users.
