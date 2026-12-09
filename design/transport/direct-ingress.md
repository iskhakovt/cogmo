# Direct ingress `[proposed]`

The Direct channel's door once Inngest leaves: an HTTP edge on cogmo's own server where registered clients send a user turn under an idempotency key, read its status from durable rows, and read replies from a feed that replaces `adapter/direct/outbound`. It is the first part of slice 7 in [orchestration-temporal.md → Migration plan](../orchestration-temporal.md#migration-plan-proposed).

## Today

- **Inbound.** A client posts `adapter/direct/inbound` to Inngest's event API (`scripts/console.ts:31-40`, `test/pipeline-run.integration.test.ts:459`). `direct-inbound` (`transport/adapters/direct.ts:112-116`) runs `/new` as `closeActiveSession`, else resolves or creates the address's session and calls `transport.emit`, each in its own step (`:36-94`). The event carries no id, so a retried post is a second turn.
- **Outbound.** `deliver` and `sendVoice` send `adapter/direct/outbound` (`direct.ts:120-159`): text and images in one event, voice in a later one (`agent/handle-message/deliver-reply.ts:49-67`); documents are dropped. Generated images are already in object storage under `generated/` before delivery downloads them (`transport/attachment-store.ts:80`, [image-generation.md](../image-generation.md)); a voice reply is synthesized in the delivery step and exists only as bytes in flight (`deliver-reply.ts:193-199`). Nothing deletes objects: there is no sweeper, and no lifecycle rule is documented. `pipeline`, `pipeline-run` and `skill-authoring` capture the event with a test Inngest function; `smoke.e2e` waits on the transcript (`test/smoke.e2e.test.ts:113`).
- **The Web channel** emits in the request: `POST /api/chat/:cid` calls `transport.emit` (`web/chat.ts:310`), which commits the inbound row and owes `inbound/arrived` in one transaction (`transport/namespaces/sessions.ts:163-205`, [owed-events.md](../owed-events.md)).

## Decisions

**Direct is a channel with its edge on the web server.** Routes under `/api/direct/` on the existing listener ([web-ui.md → Topology](../web-ui.md#topology)), which `serve` always starts; an absent SPA build affects only static routes (`web/static.ts:20`). Direct is the batch adapter the integration tier delivers images and voice through, and the scriptable door for the console and automations.

**The request writes the inbound row; no event carries it.** The route accepts the message in one transaction, as the Web channel does, and `inbound/arrived` takes its id from the row ([Event fan-out](../orchestration-temporal.md#event-fan-out)). Direct has no Inngest or Temporal function and no `adapter/direct/inbound` event.

**Each client has its own revocable token.** A `direct_clients` row per client, in the shape of `connectors` ([connectors.md → Data model](../connectors.md#data-model-proposed)). The client is the actor: its addresses, keys, statuses and feed are its own.

**The client's key lives on the inbound row.** `inbound_messages.idempotency_key` holds `direct:<clientId>:<key>`, scoped by actor and operation ([temporal.md → Ids and events](../../.agents/rules/temporal.md)). The CHECK `chk_inbound_source_session` (`transport/store/schema.ts:176-180`) becomes: a `user` row has a session and an optional key; any other source has no session and a key. Keys never expire; a reused key answers from its row while the row exists.

## Clients

| Column | |
|-|-|
| `id`, `created_at` | UUIDv7, `now()` |
| `name TEXT NOT NULL` | unique among `active` rows |
| `status direct_client_status NOT NULL` | `active`, `revoked` |
| `token_hash TEXT NOT NULL UNIQUE` | SHA-256 hex of the token; the token itself is never stored |
| `revoked_at TIMESTAMPTZ` | set exactly when `revoked` (CHECK) |

A separate table in `transport/store/`, not `connectors`: a connector has a kind, jobs and a hub session cache, and revoking one fails its tasks; a Direct client has none of these. The token is 32 random bytes, base64url, minted and hashed by the connector's helpers (`connector/token.ts`), moved to a shared module.

| From | To | Guard | Writes |
|-|-|-|-|
| — | `active` | `cogmo direct-client add <name>`; no active row has the name | the row; the token printed once |
| `active` | `active` | `cogmo direct-client rotate <name>` | `token_hash`; the new token printed once |
| `active` | `revoked` | `cogmo direct-client revoke <name>` | `status`, `revoked_at` (`WHERE status = 'active'`) |

`list` shows names, status and creation time. A revoked row stays, so its inbound rows keep their key prefix; the name can be added again as a new row, which does not inherit the old one's addresses.

- **Auth.** Every request hashes its `Authorization: Bearer` token and reads the active row by the unique `token_hash`. Comparing hashes of a 256-bit secret leaks nothing through timing, as for connectors and `web_sessions`. There is no cache, so a revoke or rotate takes effect on the next request. The server dispatches `/api/direct/` ahead of its global CSRF gate (`web/server.ts:229`); these routes ignore cookies, so a browser has no ambient credential to send. Identity is the channel's `fixed` owner ([identity.md](identity.md)).
- **Scope.** The API's `address` is the client's own name; the session's `platform_address` is `<clientId>/<address>`. Keys carry the client id, and the status and feed routes answer only for the caller's rows, `404` otherwise. No client reads another's addresses, statuses or replies.
- **Consumers.** The console reads `COGMO_URL` and `COGMO_DIRECT_TOKEN`, a token from `add`. The integration tier mints a client through the store in its setup; `smoke.e2e` runs `cogmo direct-client add` in the app container, as it already runs `cogmo model list` there.

## Routes

| Route | Input | Success | Refusals |
|-|-|-|-|
| `POST /api/direct/messages` | Header `Idempotency-Key`, 1–255 printable ASCII. Body `{ address, text, sentAt }`: `address` 1–200 chars, `text` non-empty, `sentAt` ISO 8601 | `202 { conversationId, inboundMessageId }`; a replay returns the stored values with `Idempotent-Replayed: true` | `400` · `401` · `403` identity rejected · `413` over 64 KiB (`web/body.ts:8`) · `422` key reused with a different payload · `503` shutting down |
| `GET /api/direct/messages/{inboundMessageId}` | — | `200 DirectStatus` | `401` · `404` |
| `GET /api/direct/replies` | `address`; `after` cursor, optional; `wait` seconds, 0–25 | `200 { cursor, replies: DirectReply[] }`, empty when `wait` elapses | `400` · `401` · `429` past 16 open polls |
| `DELETE /api/direct/sessions/{address}` | — | `200 { closedSessionId \| null }` | `401` · `503` |

`/new` is the `DELETE` route: a control command never calls `emit` ([adapters.md](adapters.md)). Status codes and key semantics follow [draft-ietf-httpapi-idempotency-key-header-09](https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header) and [Stripe](https://docs.stripe.com/api/idempotent_requests); the draft's `409` for a duplicate in progress has no case, since acceptance is one transaction.

**Status.** The route reads durable rows only and builds on [turn-batching.md](../turn-batching.md) as proposed: each inbound carries `batch_status` and `turn_id`, and each `turns` row its `status`, `failure_kind`, `inbound_ids` and, exactly in `completed`, `reply_message_id`. If that design changes, this read changes with it. `DirectStatus`, a Zod schema in `packages/contracts`:

| `state` | Read from | Means |
|-|-|-|
| `pending` | `batch_status = 'pending'`, and no `failed` turn is the newest of the conversation's turns whose `inbound_ids` hold the row | No turn has taken it yet |
| `running` | `claimed`, whatever its turn's status | A turn holds it |
| `answered` | `answered`; its turn is `completed` | `{ messageId, text }`: `reply_message_id` and its row's text, empty for a reply of images only |
| `failed` | `pending`, and that newest turn is `failed` | `{ failureKind }`. Not terminal: the next wake retries it ([turn-batching.md → After a failure](../turn-batching.md#after-a-failure)) |

The table covers turn batching through slice 4. Slice 6's `paused` reads `running`, since the turn keeps its claim; its review gives an interrupted row its own state, and consumers read a state they don't know as `running`. One turn answers an inbound and has one reply, so `messageId` is the id every delivery of that reply carries.

## Inbound

**Unit and durable id:** one accepted message, the `inbound_messages` row keyed `direct:<clientId>:<Idempotency-Key>`.

`Transport.acceptKeyed(platformAddress, content, platformTs, idempotencyKey)` runs one transaction over the store helpers `emit` and `createConversation` already compose (`transport/namespaces/sessions.ts:109-205`):

1. **Look up the key.** Found: compare the stored text (exact), `platform_ts` (as an instant, to the millisecond) and the session's `platform_address` (exact). Equal returns the row as a replay; a difference returns `payload_mismatch`. Neither writes.
2. **Resolve or create the address's session**, with the identity check, and take its share lock as `emit` does.
3. **Insert the row** with `ON CONFLICT DO UPDATE` and a no-op SET, returning `xmax = 0` ([store-pattern.md](../../.agents/rules/store-pattern.md)), and record the owed `inbound/arrived`.

Every write commits or rolls back together, so a refused or losing request leaves nothing: two first attempts with one key at two unused addresses both create a session, the second insert raises `40001` against the committed winner, its session rolls back with it, and the transactor's retry answers from step 1. A close committing on the session after the snapshot also raises `40001`. Three serialization failures surface as a `500`, which the client retries with its key.

It returns `Result<{ inboundMessageId, conversationId, replayed }, DirectAcceptError>`: `identity_rejected` (`403`) or `payload_mismatch` (`422`), matched exhaustively by the route. The one transition is no row → accepted, guarded on an unseen key and an admitted identity, writing the inbound row, the owed event and a session when the address had none; a request whose key names a row only reads. What follows is the turn's lifecycle.

## Replies

**Unit:** one feed entry, a `direct_replies` row in `transport/store/` (the recommendation in the open question below): `id`, `created_at`, `client_id` FK, `platform_address`, `kind direct_reply_kind` (`reply`, `voice`, `notice`), `message_id` FK (null exactly for a `notice`, CHECK), `text`, `image_keys TEXT[]`, `voice_key TEXT` (set exactly for `voice`, CHECK). Immutable: inserted once, deleted at retention.

- **Write.** `deliver` and `sendVoice` insert the row. Images are referenced by the `generated/` keys they already have; voice is uploaded under `direct-voice/<messageId>` first, a key from durable state, so a retried step overwrites the same object. The adapter learns the `messageId` through an optional delivery context the turn's `DeliveryHandle` passes (`{ messageId }`, the turn's `reply_message_id`), an additive change to the `Adapter` contract (`transport/types.ts:110`). A unique index on `(platform_address, message_id, kind)` with the keyed-insert shape makes a retried delivery land once.
- **Read.** The cursor is the last row id returned. A read returns the address's rows past it, with image and voice bytes inlined base64, and the client may also ask by `messageId`. A long poll waits on an in-process signal the insert raises; cogmo is one process.
- **Late or lost.** The text comes from the status route. A client that sees `answered` and no entry for that `messageId` is early: `persistTurn` commits before `deliverReply` runs (`agent/handle-message.ts:359-393`). An entry exists once delivery succeeds, survives restarts, and is gone only after retention; a delivery whose step runs out of attempts never writes one, and a client cannot tell that from lateness except by its own deadline.
- **Retention.** A sweeper deletes rows older than `DIRECT_REPLY_RETENTION_DAYS` (7), deleting each row's voice object before the row, so a crash between leaves a row the next pass finishes. Images stay: the transcript owns them.
- **Limits.** At most 16 open polls, a disconnect releasing its slot; a wait of at most 25 seconds, under nginx's 60-second `proxy_read_timeout` and Cloudflare's 100-second limit; shutdown ends open polls with an empty `200`. Polls read and never consume.

## Failure modes

| Crash point or race | State left | Why it is safe, or the residual |
|-|-|-|
| Process dies before the accept commits | Nothing | The client retries its key. |
| Process dies after the commit, before the response | Row, owed event | The retry replays; the relay publishes the event ([owed-events.md → Relay](../owed-events.md#relay-confirmed)). |
| Two requests with one key at once | One row, one session | The insert arbitrates; the loser rolls back whole and its retry replays or refuses. |
| Delivery step retried after its insert | One entry | The unique index; the voice upload overwrites one key. A retried notice has no message id and lands twice. |
| Process restart mid-turn | Entries kept | The turn resumes and delivers; clients read on from their cursors. |
| An entry id allocated before a later one but committed after a client read past it | Skipped by that cursor | Residual: the client finds a reply's entries by `messageId`; a skipped notice is missed. |
| Sweeper dies between the voice delete and the row delete | Row without its object | The next pass deletes the row; a read meanwhile returns the entry without voice. |
| A client revoked mid-poll | Poll open | The poll re-reads the client before it returns entries and answers `401`. |
| A token leaked | Holder acts as that client | It can send owner turns on that client's addresses and read their replies, nothing else; `rotate` or `revoke` ends it at the next request. |
| A retried `DELETE` after a newer message opened a session | That session closed | Residual: the next message starts another conversation. |
| A client posting to Inngest's event API after the cutover | Lost | Clients move before the cutover ([Cutover residuals](../orchestration-temporal.md#cutover-residuals)). |

Cost bounds: an accept is one transaction of up to three attempts and no model call; a status read at most three keyed reads; a poll one indexed read plus object downloads for what it returns; a voice reply one upload; the sweeper one pass a day.

## Rollout

1. **Ingress.** `direct_clients` and its CLI, the routes, `acceptKeyed` with the CHECK migration, the delivery context, `direct_replies` and its sweeper. `deliver` and `sendVoice` also send `adapter/direct/outbound`. [deploy.md](../../deploy.md) gains the CLI, the retention setting and the routes' exposure: they answer wherever the web port does.
2. **Clients.** The console moves to the routes. `pipeline`, `pipeline-run` and `skill-authoring` read the feed; `pipeline-run` sends its chat turn through `acceptKeyed`, and `pipeline` drives one turn over HTTP. `smoke.e2e` exposes the web port, adds a client, and asserts a feed entry for its turn.
3. **The Inngest path goes.** `direct-inbound`, `directInbound`, `directOutbound` and the adapter's `inngest.send`. [deploy.md → Securing internal services](../../deploy.md#securing-internal-services) loses its `adapter/direct/inbound` example; [integrations.md](../integrations.md), [overview.md](overview.md), [testing.md](../testing.md) and [architecture.md](../architecture.md) describe Direct over HTTP.

Breaking, in the major: an external client that posts `adapter/direct/inbound` or consumes `adapter/direct/outbound` registers with `cogmo direct-client add` and moves to the routes before the cutover.

## Tests

- **Unit, `direct_clients` (PGlite):** add, rotate, revoke and their guards; the CHECK; a re-added name is a new client.
- **Unit, `acceptKeyed` (PGlite):** accept; replay; `payload_mismatch` on each compared field, with nothing written; `identity_rejected`; the inbound CHECK's four cases and a migration test.
- **Unit, routes:** a revoked, rotated-out or unknown token `401`; a cookie alone `401`; a header-less POST passes; `400`, `413`, `422`, `429`; another client's inbound, address and feed `404` or empty; each status `state`.
- **Unit, feed:** cursor order; lookup by `messageId`; a retried delivery lands once; wake, `wait`, shutdown and the poll cap; the sweeper's order and a pass resumed after a crash.
- **Integration:** one key at two unused addresses at once on the real driver; the image and voice round trips over the feed, voice through RustFS; one turn over HTTP.
- **E2e:** `smoke.e2e`'s turn through the ingress, asserted on the feed.

## Rejected

- **A token derived from the master key.** One credential for every client; rotating it breaks all of them.
- **A synchronous reply on the POST.** Replies are not one per message: debounce merges turns, and scheduled tasks deliver unprompted.
- **SSE or webhooks for replies.** Direct delivers whole messages, so a stream adds nothing a poll lacks ([WHATWG → Server-sent events](https://html.spec.whatwg.org/multipage/server-sent-events.html)); a webhook makes every client serve HTTP ([RFC 6202](https://www.rfc-editor.org/rfc/rfc6202) on long polling).

## Open question

**Where the reply feed lives.** Recommended: (b), above. External clients poll on their own schedule and outlive restarts, and the images it carries are already in object storage, so the row adds one upload, for voice.

| | (a) In memory | (b) Row + objects, app sweeper | (c) Row + objects, bucket lifecycle | (d) Objects only |
|-|-|-|-|-|
| Survives a restart | No | Yes | Yes | Yes |
| Late vs lost | Can't tell; entries go at 15 min or a restart | Lost only when delivery exhausts its attempts | As (b), until the rule deletes voice | As (b), with listings as the read |
| Long-poll wake | In-process | In-process on insert | In-process on insert | In-process, or listing on a timer |
| Build | Smallest: a buffer | A table, a sweeper, a voice upload | (b) without the object deletes; rows still need a sweeper | An object per entry, list-by-prefix cursors, no transactions |
| Operator | Nothing | One retention setting | A lifecycle rule on `direct-voice/`, which S3-compatibles support unevenly; `generated/` must never expire, since the transcript reads it | A lifecycle rule for everything |
| Test tiers | Nothing new | PGlite; RustFS for voice, already in the integration stack | Lifecycle support in RustFS is not stated anywhere in this repo | RustFS in unit tests, or a fake store |

Practice: an outbox row written by the producer and read by a cursor is the [transactional outbox](https://microservices.io/patterns/data/transactional-outbox.html); bucket expiry is per prefix or tag ([S3 lifecycle](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lifecycle-mgmt.html)).
