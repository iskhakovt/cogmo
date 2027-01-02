# Response Routing `[confirmed]`

Which chats get a reply. How it is sent is in [streaming.md](streaming.md).

The turn delivers its own reply. `DeliveryRouter` (`src/transport/delivery-router.ts`) resolves the target sessions each time an iteration's attempt opens its stream, and again when the turn ends. So a chat the user leaves mid-turn sees at most the rest of the iteration already streaming to it and gets no final delivery, while one the system moves still gets a source-routed or already planned reply ([sessions.md](sessions.md#replies-follow-a-move-confirmed)). A broadcast selects only active sessions on the turn's own conversation, so a session moved before the targets are resolved misses it. `response/ready` announces the reply and delivers nothing.

## Strategies

The turn's `batch_source` picks the routing (`turnRouting`, `src/agent/handle-message/inbound-batch.ts`):

| Routing | For a batch of | Targets |
|-|-|-|
| `reply` | `user` messages | Every session that sent one of the turn's `inbound_ids`, except one with `receive = 'none'`. A closed session counts while a system move has carried its chat on |
| `broadcast` | A `scheduled` fire or a `pipeline` stage, which has no session behind it | Every active session on the conversation, whatever its `receive`, except a Telegram group's or a revoked Direct client's |

- **A batch holds one source class**, so a scheduled fire never decides where a user's answer goes.
- **`receive: 'all'` sessions are added to both** on a private conversation, so a web tab showing it always gets the reply. A session reached both ways gets it once.
- **A non-private conversation uses `reply` only.** A `broadcast` on one throws, and the `receive: 'all'` overlay is skipped: anything else would carry a group's context into a private chat.
- **Notices bypass both.** `notifyConversation` sends a text to the same sessions as a broadcast, and `notifyTurn` adds the chats that asked for the turn. Neither reads `receive`, and both skip an adapter with no batch `deliver`, so a web tab gets none. A pipeline gate's is in the conversation's history, which the tab is told to read.

## Source Routing

`TransportStore.getSourceSessions` traces the turn's `inbound_ids` to their sessions. It reads the ids and not a cursor range, since a row with a lower id that commits after a later reply belongs to the turn that admitted it ([turn-batching.md](../turn-batching.md#what-reads-the-turn)).
