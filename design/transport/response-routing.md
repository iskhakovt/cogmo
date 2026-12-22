# Response Routing `[confirmed]`

How agent responses reach the right platform chats.

The turn delivers its own reply. The `DeliveryRouter` (`src/transport/delivery-router.ts`) resolves the target sessions once per turn and serves both streaming and batch adapters ([streaming.md](streaming.md)); `response/ready` announces the reply and delivers nothing. This doc covers how targets are chosen.

The router never touches channel implementations: a new channel registers an adapter ([adapters.md](adapters.md)), and the turn doesn't change.

## Strategies

Which channel session(s) receive the response. `RoutingContext.kind` selects the primary set:

The turn's `batch_source` picks the kind (`turnRouting`, `src/agent/handle-message/inbound-batch.ts`):

- `"reply"` — source routing: every session that sent one of the turn's `inbound_ids`. The kind of a `user` batch.
- `"broadcast"` — every reachable session on the conversation. The kind of a `scheduled` batch — a scheduled fire's inbound has no originating session to source-route against, so delivery falls back to "wherever this conversation is reachable right now." A batch holds one class, so a scheduled fire never decides the routing of a user's message.

All strategies filter to active sessions (`status = 'active'`, not expired). Both modes still apply the `receive: 'all'` overlay for private conversations, so Web UI tabs watching the conversation always get the response.

```typescript
type RoutingStrategy = "all" | { source?: boolean; lastInbound?: boolean };
```

| Flag | Behavior | Query |
|-|-|-|
| `source` | Session(s) that sent input for this turn | See Source Routing below |
| `lastInbound` | Session that sent the most recent inbound message | `inbound_messages WHERE conversationId ORDER BY id DESC LIMIT 1` → channelSessionId (if session still active) |
| `"all"` | All sessions linked to the conversation | `channel_sessions WHERE conversationId` (filtered) |

Flags compose — `{ source: true, lastInbound: true }` delivers to the union (deduped). `"all"` is an override that ignores flags and broadcasts everywhere.

Default to `{ source: true }`. Hardcoded for v0 — move to a config table when per-org or per-user selection is needed.

**Non-private conversations (`isPrivate: false`) always use `source` routing regardless of config.** Group responses must stay in the group thread that triggered them — routing to `lastInbound` or `all` would leak group context into private chats. `kind: 'broadcast'` is rejected on non-private conversations for the same reason. Non-private conversations cannot be aliased, resumed, or viewed in the Web UI — they are scoped to their platform thread.

### Web UI

Web UI is a normal channel — creates sessions, sends inbound messages through the pipeline, participates in routing like Telegram or Slack. No special routing flags.

When a user opens a conversation in the Web UI, the adapter creates a `receive: "all"` session (see [sessions.md](sessions.md)). This is how the UI gets live updates — the session has no inbound messages to trigger `source` or `lastInbound` routing, yet it receives all responses for the conversation. This only applies to private conversations (`isPrivate: true`). Non-private conversations are not surfaced in the Web UI.

What the UI displays (unread badges, notifications, filtering by channel) is a client-side concern, not routing.


## Source Routing

The inbound rows this response covers are the turn's `inbound_ids` ([turn-batching.md](../turn-batching.md#what-reads-the-turn)), not a cursor range: a lower-id row that committed after a later reply belongs to the turn that admitted it. Source routing traces them back to their channel sessions (`TransportStore.getSourceSessions`).

```sql
-- DISTINCT here is for illustration only — in practice, each strategy
-- collects session IDs independently and dedup happens at the final stage
-- programmatically (e.g. source + lastInbound + web UI → collect all → dedup)
SELECT DISTINCT im.channel_session_id FROM inbound_messages im
JOIN channel_sessions cs ON cs.id = im.channel_session_id
WHERE im.conversation_id = ?
  AND im.id = ANY(?)            -- the turn's inbound_ids
  AND cs.status = 'active'
  AND cs.receive <> 'none';
```
