# Direct ingress `[confirmed]`

The Direct channel's door: an HTTP edge on cogmo's own server where registered clients send a user turn under an idempotency key, read its status from durable rows, and read replies from a feed. It is the first part of slice 7 in [orchestration-temporal.md → Migration record](../orchestration-temporal.md#migration-record-confirmed).

## Today

- **Inbound.** A registered client posts to `/api/direct/` (`web/direct.ts`), which accepts the turn through `Transport.acceptKeyed` (`transport/direct/accept-keyed.ts`). `scripts/console.ts` is one such client; the integration tier adds a client through the store and seeds its sessions at `<clientId>/<address>`; `smoke.e2e` adds one with the CLI and sends its turn over HTTP (`test/smoke.e2e.test.ts`).
- **Outbound.** `deliver` and `sendVoice` (`transport/adapters/direct.ts`) write an entry to the session's client's feed. A session whose address has no client prefix has no reader: its deliveries are dropped with a debug line, and its conversations stay in the transcript. Generated images are in object storage under `generated/` before delivery ([image-generation.md](../image-generation.md)); a voice clip is uploaded under `direct-voice/`.
- **The Web channel** emits in the request: `POST /api/chat/:cid` calls `transport.emit` (`web/chat.ts:310`), which commits the inbound row and owes `inbound/arrived` in one transaction (`transport/namespaces/sessions.ts:163-205`, [owed-events.md](../owed-events.md)).

## Decisions

**Direct is a channel with its edge on the web server.** Routes under `/api/direct/` on the existing listener ([web-ui.md → Topology](../web-ui.md#topology)), which `serve` always starts; an absent SPA build affects only static routes (`web/static.ts:20`).

**The request writes the inbound row; no event carries it.** The route accepts the message in one transaction, as the Web channel does, and `inbound/arrived` takes its id from the row ([Event fan-out](../orchestration-temporal.md#event-fan-out)). The ingress needs no function and no `adapter/direct/inbound` event.

**Each client has its own revocable token.** The client is the actor: its addresses, keys, statuses and feed are its own.

**Replies are durable.** Each is a `direct_replies` row with its bytes in object storage, deleted by the app's own sweep at retention ([Replies](#replies)).

**The client's key lives on the inbound row.** `inbound_messages.idempotency_key` holds `direct:<clientId>:<key>`, scoped by actor and operation ([temporal.md → Ids and events](../../.agents/rules/temporal.md)). The CHECK `chk_inbound_source_session` (`transport/store/schema.ts:176-180`) becomes: a `user` row has a session and an optional key; any other source has no session and a key. Keys never expire.

## Clients

`direct_clients` in `transport/store/`, in the shape of `connectors` ([connectors.md → Data model](../connectors.md#data-model-proposed)) but its own table: a connector has a kind, jobs and a session cache, and revoking one fails its tasks.

| Column | |
|-|-|
| `id`, `created_at` | UUIDv7, `now()` |
| `name TEXT NOT NULL` | lowercase ASCII letters, digits, `-` and `_`, letter-led, at most 32 characters, as a connector's; unique among `active` rows (`uq_direct_clients_active_name … WHERE status = 'active'`) |
| `status direct_client_status NOT NULL` | `active`, `revoked` |
| `token_hash TEXT NOT NULL UNIQUE` | SHA-256 hex of a 32-byte base64url token, minted and hashed by `util/bearer-token.ts`, which connectors share; the token is never stored |
| `revoked_at TIMESTAMPTZ` | set exactly when `revoked` (CHECK) |

```mermaid
stateDiagram-v2
  [*] --> active: add
  active --> active: rotate
  active --> revoked: revoke
```

| From | To | Guard | Writes |
|-|-|-|-|
| — | `active` | `cogmo direct-client add <name>` | `INSERT … ON CONFLICT DO NOTHING` on the active-name index (`targetWhere` its predicate), as the connector store's `insert` does, so a repeat never updates an existing row; in the same transaction the client's `direct_reply_cursors` row. A returned row prints the token once; none is `name_taken` and prints nothing |
| `active` | `active` | `cogmo direct-client rotate <name>`, `WHERE name = $1 AND status = 'active'` | `token_hash`; the new token printed once; no row is `not_found` |
| `active` | `revoked` | `cogmo direct-client revoke <name>`, `WHERE name = $1 AND status = 'active'` | `status`, `revoked_at`, and in the same transaction every active session at `<clientId>/…` closed; no row is `not_found` |

`list` shows names, status and creation time. A revoked row stays; its name can be added again as a new client, which inherits nothing.

- **Auth.** A request hashes its `Authorization: Bearer` token and reads the `active` row with that `token_hash`; a hash of a 256-bit secret leaks nothing through timing, as for connectors and `web_sessions`. There is no cache. The server dispatches `/api/direct/` ahead of its global CSRF gate (`web/server.ts:229`); these routes ignore cookies, so a browser has no ambient credential to send. Identity is the channel's `fixed` owner ([identity.md](identity.md)).
- **Requests in flight.** The accept transaction takes the client row `FOR SHARE` by token hash and `active` as its first statement and refuses `unauthorized` without it. Under REPEATABLE READ a rotate or revoke committed after the snapshot makes that lock raise `40001`, and the retry finds no row; one still running makes it wait. So an accept commits before a rotate or revoke, or not at all ([PostgreSQL → Repeatable Read](https://www.postgresql.org/docs/current/transaction-iso.html#XACT-REPEATABLE-READ)). Nothing else locks the client row, so that lock costs an accept a retry only on a rotate or revoke; its other retries are a key conflict and a close of the session it locked ([Inbound](#inbound)). The `DELETE` route closes its session in a transaction that takes the same lock first, so a close also commits before a rotate or revoke, or not at all. A poll gathers its page, then re-reads the row by the same hash and `active` in a fresh transaction: that read is the poll's authorization cutoff, and a rotated-out or revoked token gets `401`. A long poll that is waiting re-checks the same way when it wakes.
- **Scope.** The API's `address` is the client's name for a conversation; the session's `platform_address` is `<clientId>/<address>`. The address stays out of logs and spans: a session close, the one route whose path names it, is recorded as `/api/direct/sessions/{address}` on its server span (`incomingSpanAttributes`, `otel-redaction.ts`) and in the error log (`web/direct-url.ts`), and the trace-level SQL log leaves parameters out. Keys carry the client id, and the status and feed routes answer only for the caller's rows, `404` otherwise.
- **Consumers.** The console reads `COGMO_URL` and `COGMO_DIRECT_TOKEN`, a token from `add`. It prints everything the server sends without control characters, newlines and tabs aside. The integration tier adds a client through the store in its setup and seeds its sessions at `<clientId>/<address>`; `smoke.e2e` runs `cogmo direct-client add` in the app container and sends its turn over HTTP.

## Routes

| Route | Input | Success | Refusals |
|-|-|-|-|
| `POST /api/direct/messages` | Header `Idempotency-Key`, 1–255 printable ASCII. Body `{ address, text, sentAt }`: `address` 1–200 chars and not `.` or `..` (a URL client could not name it on the `DELETE`), `text` non-empty, both well-formed Unicode without U+0000, `sentAt` ISO 8601 naming an instant from `0100-01-01T00:00:00.000Z` to `9999-12-31T23:59:59.999Z`; the body well-formed UTF-8 | `202 { conversationId, inboundMessageId }`; a replay returns the stored values with `Idempotent-Replayed: true` | `400` · `401` · `403` identity rejected · `413` over 64 KiB (`web/body.ts:8`) · `422` key reused with a different payload · `503` shutting down |
| `GET /api/direct/messages/{inboundMessageId}` | — | `200 DirectStatus` | `401` · `404`, also for an id that is not a lowercase UUID |
| `GET /api/direct/replies` | `after` position, 0 when absent; `wait` whole seconds, 0–25, 0 when absent | `200 { position, replies: DirectReply[] }`, empty when `wait` elapses | `400` · `401` · `429` past 16 open polls · `503` shutting down |
| `DELETE /api/direct/sessions/{address}` | `address` percent-encoded, decoding to an `address` the POST takes | `200 { closedSessionId \| null }` | `400` · `401` · `503` shutting down |

Every route answers `503`, before reading the token, when no Direct channel is provisioned.

`/new` is the `DELETE` route: a control command never calls `emit` ([adapters.md](adapters.md)). It closes the session and nothing else: the conversation, its inbound rows and a turn running on them are untouched, and the address's next message opens a new conversation. Status codes and key semantics follow [draft-ietf-httpapi-idempotency-key-header-09](https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header) and [Stripe](https://docs.stripe.com/api/idempotent_requests); the draft's `409` for a duplicate in progress has no case, since acceptance is one transaction.

**Status.** The route reads durable rows and builds on [turn-batching.md](../turn-batching.md): each inbound carries `batch_status` and `turn_id`, and each `turns` row its `status`, `failure_kind`, `inbound_ids` and, exactly in `completed` and `interrupted`, `reply_message_id`. If that design changes, this read changes with it. `DirectStatus`, a Zod schema in `packages/contracts`, is `{ state }` with the state's fields beside it:

| `state` | Read from | Means |
|-|-|-|
| `pending` | `batch_status = 'pending'`, and the newest of the conversation's turns whose `inbound_ids` hold the row is no `failed` turn, or one `failed` as `released` | No turn holds it: none has taken it yet, or a newer message stopped the turn before its user row, and the settlement wake admits the row with it ([turn-workflow.md → Busy policy and interrupt](../turn-workflow.md#busy-policy-and-interrupt)) |
| `running` | `claimed`, whatever its turn's status | A turn holds it |
| `answered` | `answered`; its turn is `completed` | `{ messageId, text }`: `reply_message_id` and its row's text, empty for a reply of images only |
| `interrupted` | `answered`; its turn is `interrupted` | A newer message stopped the turn; the reply to both comes on the feed as the newer message's. The turn's closing row is no answer, so the state carries no `messageId` |
| `failed` | `pending`, and that newest turn is `failed` with any kind but `released` | `{ failureKind }`, the turn's kind as [turn-workflow.md → `turns`](../turn-workflow.md#turns-what-slice-6-adds) lists it, `operator` included and `released` never. Not terminal: the first wake that authorises the row while no cooldown is open retries it, such as the conversation's next message or the lapse wake after a streak's first failure ([turn-batching.md → After a failure](../turn-batching.md#after-a-failure)) |

`legacy` is assigned only by turn batching's backfill and `exempt` only to pipeline rows, so a keyed row holds neither; the route answers `500` and logs the invariant violation if one does, if an `answered` row's turn is neither `completed` nor `interrupted`, or if a `pending` row's newest turn is `interrupted`, which answers every row it holds. A state a later slice adds reads `running` to a consumer that doesn't know it. One turn answers an inbound and has one reply, so `messageId` is the id every delivery of that reply carries.

## Inbound

**Unit and durable id:** one accepted message, the `inbound_messages` row keyed `direct:<clientId>:<Idempotency-Key>`.

`Transport.acceptKeyed(tokenHash, address, text, platformTs, idempotencyKey)` runs one transaction over the store helpers `emit` and `createConversation` already compose (`transport/namespaces/sessions.ts:109-205`):

1. **Lock the client** `FOR SHARE` by token hash and `active` ([Clients](#clients)); none is `unauthorized`.
2. **Look up the key.** Found: compare the stored text (exact), `platform_ts` (as an instant, to the millisecond) and the session's `platform_address` (exact). Equal returns the row as a replay; a difference returns `payload_mismatch`. Neither writes.
3. **Resolve or create the session** at `<clientId>/<address>`, with the identity check, and take its share lock as `emit` does.
4. **Insert the row** with `ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO UPDATE`, a no-op SET, returning `xmax = 0` ([store-pattern.md](../../.agents/rules/store-pattern.md)), and record the owed `inbound/arrived`.

Every write commits or rolls back together, so a refused or losing request leaves nothing: two first attempts with one key at two unused addresses both create a session, the second insert raises `40001` against the committed winner, its session rolls back with it, and the retry answers from step 2. A close of the session committing after the accept's snapshot raises `40001` at step 3's lock, and the retry opens a new session. Three serialization failures surface as a `500`, which the client retries with its key.

It returns `Result<{ inboundMessageId, conversationId, replayed }, DirectAcceptError>`: `unauthorized` (`401`), `identity_rejected` (`403`) or `payload_mismatch` (`422`), matched exhaustively. The one transition is no row → accepted, guarded on an active client, an unseen key and an admitted identity, writing the inbound row, the owed event and a session when the address had none. What follows is the turn's lifecycle.

## Replies

**Unit:** one feed entry, a `direct_replies` row in `transport/store/`. Every column is NOT NULL unless stated:

| Column | |
|-|-|
| `id`, `created_at` | UUIDv7, `now()` |
| `client_id` FK, `position BIGINT` | unique together |
| `platform_address TEXT` | the session's `<clientId>/<address>` |
| `kind direct_reply_kind` | `reply`, `voice`, `notice` |
| `message_id` FK, nullable | null exactly for a `notice` (CHECK) |
| `text TEXT` | empty for a `voice` entry (CHECK) |
| `images JSONB -- DirectReplyImagesSchema` | `{ key, mediaType }[]`, empty but for a `reply` with images (CHECK) |
| `voice JSONB -- DirectReplyVoiceSchema`, nullable | `{ key, mediaType }`, set exactly for `voice` (CHECK) |

`(client_id, platform_address, message_id, kind)` is unique, so a `reply` or `voice` entry lands once per message and address; a notice's null `message_id` never conflicts. An index on `created_at` serves the sweep.

The counter is `direct_reply_cursors`: `id`, `created_at`, `client_id` FK UNIQUE, `next_position BIGINT`, all NOT NULL, `next_position` written 0 by `add`. It is a row of its own so that deliveries never lock the client row an accept locks, and one per client because a poll reads a client's whole feed. A `direct_replies` row is immutable, held until the sweep deletes it, so it has no status column.

```mermaid
stateDiagram-v2
  [*] --> held: delivery
  held --> [*]: sweep
```

| From | To | Guard | Writes |
|-|-|-|-|
| — | held | A delivery to a session whose address has a client prefix; the client `active`; for `reply` and `voice`, no entry with its `(client_id, platform_address, message_id, kind)` | Voice object first; then, in one transaction, the client's cursor row `FOR UPDATE`, the client's status (a plain read, which no accept's share lock blocks), the existence check, `next_position + 1` and the row at that position |
| held | deleted | The sweep, `created_at` older than the retention | The voice object (a missing one is done), then `DELETE … WHERE id = $1` |

- **Write.** `deliver` and `sendVoice` write the entry. Images keep the `generated/` keys they have, which reach the adapter as each `OutboundImage`'s `path`; voice goes to `direct-voice/<messageId>/<sha256 of platform_address>` through `AttachmentStore.put`, a key from durable state, so each address keeps one object for the message. Speech is synthesized per attempt, so an upload that replaces the object writes a different rendering of the same text, and the entry names whichever upload landed last. `sendVoice` reads for the entry before it uploads and uploads only when there is none, so a retry that finds its entry returns there, reaching neither the upload nor the insert, and one whose entry the sweep has removed uploads again before it inserts, so its entry names an object that exists unless an overlapping sweep attempt deletes the replacement object ([Failure modes](#failure-modes)). The adapter learns `messageId` through an optional delivery context (`DeliveryContext`, `{ messageId }`), an additive change to the `Adapter` contract (`transport/types.ts`): `sendToSession` passes the delivery row's `reply_message_id` for a reply's text and voice, a pipeline stage's reply included. A delivery with no context is a `notice`: what `notifyConversation` sends, and the note that replaces a clip over the voice cap, which is not the reply and so cannot take its `reply` entry. The feed has no documents: a reply's documents are not sent to a client. The existence check runs under the cursor row's lock, so a retried `reply` or `voice` lands once and consumes no position; a unique index on `(client_id, platform_address, message_id, kind)` backs it. The address is in the key because two of a client's addresses can share a conversation: a scheduled fire or a pipeline run rotates every reachable address of the user and profile onto one, and each of its sessions is owed the reply.
- **Revoked clients.** The revoke closes the client's sessions, so a delivery still owed to one settles `refused`. `getActiveSessionsForConversation` and `findReachableChannelsForUserProfile` leave its sessions and addresses out whatever their status, so a scheduled fire or a pipeline run doesn't choose one. A delivery for a revoked client writes no entry. A revoke committing after the delivery's read leaves at most that entry, which no token can read and the sweep deletes at retention.
- **Errors.** A `reply` or `voice` entry's failure propagates from `sendToSession` to its delivery row's `deliverToSession` activity, which retries it and, out of attempts, the row is settled `failed`. If that write is lost too, the reconciler tries the delivery again before it settles the row. `notifyConversation` catches and logs a failing adapter call per session, so a `notice` entry that fails to write is logged and dropped, as on every channel.
- **Notices** are everything `DeliveryRouter.notifyConversation` sends. They carry no durable id, and a retried activity sends one again, as it does to every channel; the duplicate is accepted.
- **Position.** Each client's cursor row is locked and incremented in the inserting transaction and the lock is held to commit, so the next writer for that client waits for it, and under REPEATABLE READ raises `40001` once it commits and retries with a snapshot that sees it ([PostgreSQL → Repeatable Read](https://www.postgresql.org/docs/current/transaction-iso.html#XACT-REPEATABLE-READ)). A waiter whose snapshot predates the holder's commit retries, and its third consecutive `40001` fails the write, so a burst of four or more writers for one client would exhaust a waiter's attempts. Concurrent deliveries for one client are not rare: each of its addresses holds its own conversation, whose turns run beside each other's, and a pipeline stage or a notice can land beside a turn's reply. So the writes queue in the process, one client's appends running one at a time behind a promise chain (`DirectAppendQueue`), and the row lock serializes them only across processes, which cogmo does not run. A hung append holds back its client's later appends, as the row lock does across processes; the queued closure of an attempt that timed out still runs, so a retried `reply` or `voice` reads `exists` and a notice can land twice, as accepted above. Every statement a feed write issues, the voice probe and the append, runs through one store (`DirectFeedStore`), the write use cases' only way to the database, and a failed one throws an error carrying only its class, SQLSTATE, constraint and stack frames: Drizzle's own quotes the entry's text and address. Positions are gapless and commit in order: when a reader sees position `n`, every lower position has committed. A poll returns rows with `position > after` in order, so no cursor skips a row.
- **Read.** A page holds at most 50 entries and ends with the entry that takes its decoded bytes to 16 MiB or past it; `position` is its last entry's, and an empty page's is the request's `after`, 0 when omitted. `DirectReply`, a Zod schema in `packages/contracts`, is discriminated by `kind` and carries `position`, the client's own `address`, `messageId` for a `reply` or `voice`, and the text. A `reply` or `voice` entry's identity is its `address`, `messageId` and `kind` together: two of a client's addresses on one conversation each get an entry of one message, so a client that dedups on `messageId` alone drops the second. The status route's `messageId` matches within one address. Bytes are inlined base64 as `images: { data, mediaType }[]` and `voice: { data, mediaType }`, the shape the adapter emits today, read with `AttachmentStore.read`. Every byte read counts against the page, an expired entry's included: an undecryptable object is read in full, and its unreadable result carries its size. An entry with an object that can never be read (gone to the sweep or a bucket rule, or undecryptable) returns with `expired: true` and no bytes (`images` empty, `voice` null), its text kept, and the position advances. A long poll registers its waiter before it reads, the insert signals after its commit, and a woken poll reads again, so no entry commits unseen between the empty read and the wait; cogmo is one process. The request's abort, a disconnect or a shutdown, reaches every object read and is checked again after the authorization cutoff and before the route answers, and a poll it ends answers an empty page.
- **Late or lost.** The text comes from the status route. `persistTurn` commits before `deliverToSession` runs ([turn-workflow.md → The workflow](../turn-workflow.md#the-workflow)), so `answered` with no entry yet is early. A `reply` or `voice` whose delivery exhausts its attempts writes no entry, and a client tells that from lateness only by its own deadline.
- **Retention.** `direct-reply-sweep`, a `defineFunction` cron whose Schedule runs as `cron:direct-reply-sweep`, runs daily at 04:41: the held → deleted transition for rows older than `DIRECT_REPLY_RETENTION_DAYS` (7), oldest first by id, 100 rows a listing, each listing after the last row the run reached, until one comes back short. A row whose object's delete fails is kept and counted `failed`, and the run goes on past it; a run with failures completes, logs a warning with its counts, and leaves those rows to the next run. Its one activity heartbeats, stops between rows when cancelled, and has three attempts, each resuming from the rows left. The activity's heartbeat catches a stalled attempt, and a run that never completes warns `overdue` on the sweep's `crons:heartbeat` entry ([Cron heartbeats](../liveness.md#cron-heartbeats-confirmed)). The sweep deletes objects only through the rows it deletes; it never lists the prefix. `AttachmentStore.delete(path)` treats a missing object as deleted, as S3 does. Images stay: the transcript owns them.
- **Limits.** At most 16 open polls, a slot held until its response has finished and a disconnect releasing it at once, whatever the poll is still waiting on; a response not finished five minutes after it is answered has its connection closed, which frees its slot; a wait of at most 25 seconds, under nginx's 60-second `proxy_read_timeout` and Cloudflare's 100-second limit; shutdown ends open polls with an empty `200`, a read that rejects as it fires included, and a poll that arrives after it answers `503`. Residual: a database read that never returns holds its poll's slot until the connection closes, since the abort does not reach a statement in flight.

## Failure modes

| Crash point or race | State left | Why it is safe, or the residual |
|-|-|-|
| Process dies before the accept commits | Nothing | The client retries its key. |
| Process dies after the commit, before the response | Row, owed event | The retry replays; the relay publishes the event ([owed-events.md → Relay](../owed-events.md#relay-confirmed)). |
| Two requests with one key at once | One row, one session | The insert arbitrates; the loser rolls back whole. |
| Rotate or revoke during an accept | The accept commits first or is refused | The client row lock. |
| A revoke overlaps an accept, a scheduled fire or a pipeline start that opens a session at an address with no active one | That session active, its client revoked | The lookups for a conversation's sessions and a user's channels skip it. Residual: the feed refuses a reply owed to it, and the delivery is recorded `delivered`. |
| Rotate or revoke during a `DELETE` | The close commits first or is refused | The client row lock. |
| A close during an accept at its session | The accept retries | The session's share lock raises `40001`; the retry opens a new session. |
| Rotate or revoke during a poll | `401` if it commits before the poll's cutoff read | Residual: one committing after the cutoff does not stop that one response. |
| Deliveries for one client at once | Every entry, in commit order | The process queues them, one at a time per client; across processes the cursor row serializes them, and a third consecutive `40001` fails the write: a `reply` or `voice` activity retries; a `notice` is logged and dropped. |
| A revoke overlaps a rotation of the client's active sessions | Every session closed | Both lock the sessions in `(channel_id, platform_address)` order, so neither deadlocks; the second to commit raises `40001` and retries. |
| A revoke commits after a delivery read the client `active` | One entry for a revoked client | No token reads it; the sweep deletes it at retention. |
| A revoke commits after a delivery read its session, before it read the client | No entry; the delivery recorded `delivered` | Residual: the adapter drops a refused append with a warning. |
| `add` or `rotate` commits, the process dies before printing | A token nobody holds | `revoke` and `add` again; `rotate` again. |
| `deliverToSession` retried after its insert | One `reply` or `voice` entry | The existence check, which precedes the voice upload. An upload whose entry never committed is replaced under the same key by a fresh rendering of the same text. A notice lands twice. |
| Two of a client's addresses rotated onto one conversation | An entry at each address | The key includes the address, and each address's clip has its own object. |
| Voice uploaded, its row's write fails | An object no row names | Residual: one clip leaked per occurrence, the failure already logged; nothing deletes it, and an operator may clear `direct-voice/` objects no row names by hand. |
| A revoke commits between a voice delivery's read and its append | An object no row names | Residual, as above: the clip is uploaded, the append reads `revoked` and writes no row, and no sweep finds the object. |
| Process restart mid-turn | Entries kept | The turn resumes and delivers; clients read on from their positions. |
| The sweep deletes an entry's voice while a poll that selected it reads | Entry without its object | Returned `expired`; the position advances. |
| The sweep dies between the object delete and the row delete | Row without its object | The next run deletes the row; a read meanwhile returns it `expired`. |
| A `voice` delivery retried past retention while two attempts of one sweep overlap | The re-created entry without its object | Residual: one attempt deletes the old row, the retry uploads, and the other attempt deletes the new object under the same key, before or after the retry's insert. The entry reads `expired`. |
| The sweep fails after its retries, or stops firing | Rows past retention | The next run catches up. Its `crons:heartbeat` entry warns `overdue` 30 minutes after a missed run ([liveness.md](../liveness.md#cron-heartbeats-confirmed)). |
| A clip's delete fails for good (a 403, a bucket policy) | The row kept past retention | Counted `failed` and logged each run; the sweep passes it and sweeps the rows after it. |
| A token leaked | Holder acts as that client | Owner turns and replies on that client's addresses only, until `rotate` or `revoke`. |
| A retried `DELETE` after a newer message opened a session | That session closed | Residual: the next message starts another conversation. |
| A client posting `adapter/direct/inbound` to Inngest's event API once the major runs | Lost: nothing consumes it | The operator stops each such client before the upgrade, then registers it with `cogmo direct-client add` and points it at the routes ([deploy.md → Upgrading to the Temporal major](../../deploy.md#upgrading-to-the-temporal-major)). |

Cost bounds: an accept is one transaction of up to three attempts and no model call; a status read the client and the inbound row by key, then for an `answered` row its turn and reply by key, and for a `pending` row a scan of `turns`, which no index on `conversation_id` or `inbound_ids` serves; a poll one indexed read per wake and downloads under 16 MiB plus its last entry's; a voice reply one upload; the sweep one pass a day over expired rows.

## Rollout

1. **Ingress.** `direct_clients` and its CLI, the routes, `acceptKeyed` with the CHECK migration, the delivery context, `direct_replies` and its sweep. [deploy.md](../../deploy.md) has the CLI, the retention setting and the routes' exposure: they answer wherever the web port does.
2. **Clients.** The console uses the routes. `pipeline`, `pipeline-run` and `skill-authoring` seed client-scoped addresses and read the feed; `pipeline-run` sends its chat turn through `acceptKeyed`, and `pipeline` drives one turn over HTTP. `smoke.e2e` adds a client, sends its turn over HTTP and asserts a feed entry.
3. **Unprefixed sessions.** A delivery to an unprefixed session goes nowhere, logged at debug. `turn-faults` seeds client-scoped addresses and reads the feed.

Breaking, in the major: an external client that posts `adapter/direct/inbound` or consumes `adapter/direct/outbound` is stopped before the upgrade, and once the major runs is registered with `cogmo direct-client add` and pointed at the routes. A post to Inngest's event API after the upgrade is lost.

## Tests

- **Unit, `direct_clients` (PGlite):** add, `name_taken`, rotate and revoke with their guards and `not_found`; a revoke closes the client's sessions and no other's; the CHECK; a re-added name is a new client.
- **Unit, `acceptKeyed` (PGlite):** accept; replay; `payload_mismatch` on each compared field with nothing written; `unauthorized` for a revoked and a rotated-out token; `identity_rejected`; the inbound CHECK's four cases and a migration test.
- **Unit, routes:** an unknown token `401`; a cookie alone `401`; a header-less POST passes; `400`, `413`, `422`, `429`; another client's inbound, address and feed `404` or empty; each status `state`; a rotate between gathering and writing a page answers `401`.
- **Unit, adapter:** a delivery to an unprefixed session sends nothing and logs at debug.
- **Unit, feed:** positions gapless and in order; `add` writes the cursor row; a retried delivery lands once; the page caps; an `expired` entry; wake, `wait`, shutdown and the poll cap; a notice; the sweep's order and its resume after a crash; no entry for a revoked client; a failing notice write logged, not thrown.
- **Integration:** one key at two unused addresses at once, and two deliveries to one client at once, on the real driver; an accept racing a revoke, and racing a delivery without a retry; the image and voice round trips over the feed with their `mediaType`s, voice through RustFS; one turn over HTTP.
- **E2e:** `smoke.e2e`'s turn through the ingress, asserted on the feed.

## Rejected

- **A synchronous reply on the POST.** Debounce merges turns and scheduled tasks deliver unprompted, so replies are not one per message.
- **A reply feed held in memory, retention by a bucket lifecycle rule, or objects with no rows.** In memory, a restart or a late reader loses images and voice, and a client cannot tell late from lost. A lifecycle rule lives in deployment config cogmo cannot check, differs by vendor, and must never reach `generated/`. Objects alone leave listing as the cursor, with no transaction to order it.
- **A transaction-id horizon for the cursor** (`pg_snapshot_xmin`, as outbox readers use). It holds every reader behind the oldest open transaction on the database, not just the feed's writers.
