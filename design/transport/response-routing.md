# Response Routing `[confirmed]`

How agent responses reach the right platform chats.

The turn delivers its own reply. The `DeliveryRouter` (`src/transport/delivery-router.ts`) resolves the target sessions each time the turn opens its stream and again when the turn ends, so a chat the user leaves mid-turn gets no reply and one the system moves still does ([sessions.md](sessions.md#replies-follow-a-move-confirmed)), and serves both streaming and batch adapters ([streaming.md](streaming.md)); `response/ready` announces the reply and delivers nothing. This doc covers how targets are chosen.

The router never touches channel implementations: a new channel registers an adapter ([adapters.md](adapters.md)), and the turn doesn't change.

## Strategies

Which channel session(s) receive the response. The turn's `batch_source` picks `RoutingContext.routing` (`turnRouting`, `src/agent/handle-message/inbound-batch.ts`):

- `reply` — source routing: every session that sent one of the turn's `inbound_ids`, except one with `receive = 'none'`. The kind of a `user` batch.
- `broadcast` — every active session on the conversation, whatever its `receive`. The kind of a `scheduled` or `pipeline` batch: its inbound has no originating session to source-route against, so delivery falls back to "wherever this conversation is reachable right now." A batch holds one class, so a scheduled fire never decides the routing of a user's message.

`broadcast` takes active sessions only (`status = 'active'`); `reply` also takes a closed one whose chat a system move has carried to another conversation ([sessions.md](sessions.md#replies-follow-a-move-confirmed)). On a private conversation both add its `receive: 'all'` sessions, so Web UI tabs watching the conversation always get the response. A session both ways reach gets the reply once.

**Notices bypass both.** `notifyConversation` sends a one-shot text to every active session of the conversation, and `notifyTurn` adds the chats that asked for the turn. Neither reads `receive`, and both skip an adapter with no batch `deliver`, so a web tab gets none.

**Non-private conversations (`isPrivate: false`) use source routing only.** Group responses must stay in the group thread that triggered them; any other routing would leak group context into private chats. So `broadcast` on a non-private conversation throws (`resolveSessions` in `src/transport/delivery-router.ts`), and the `receive: 'all'` overlay is skipped. Non-private conversations cannot be aliased, resumed, or viewed in the Web UI — they are scoped to their platform thread.

### Web UI

Web UI is a normal channel — creates sessions, sends inbound messages through the pipeline, participates in routing like Telegram. No special routing flags.

When a user opens a conversation in the Web UI, the adapter creates a `receive: "all"` session (see [sessions.md](sessions.md)). This is how the UI gets live updates — a tab that has sent nothing has no inbound message to route by, yet it receives all responses for the conversation. This only applies to private conversations (`isPrivate: true`). Non-private conversations are not surfaced in the Web UI.

What the UI displays (unread badges, notifications, filtering by channel) is a client-side concern, not routing.


## Source Routing

The inbound rows this response covers are the turn's `inbound_ids` ([turn-batching.md](../turn-batching.md#what-reads-the-turn)), not a cursor range: a lower-id row that committed after a later reply belongs to the turn that admitted it. Source routing traces them back to their channel sessions (`TransportStore.getSourceSessions`).

```sql
SELECT DISTINCT im.channel_session_id FROM inbound_messages im
JOIN channel_sessions cs ON cs.id = im.channel_session_id
WHERE im.conversation_id = ?
  AND im.id = ANY(?)            -- the turn's inbound_ids
  AND may_get_owed_reply(cs)     -- active, or continued by its address's active session; no revoked client
  AND cs.receive <> 'none';
```
