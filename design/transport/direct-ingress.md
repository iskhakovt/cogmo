# Direct ingress `[proposed]`

The Direct channel's door once Inngest leaves: an authenticated HTTP edge on cogmo's own server that accepts a user turn under a caller's idempotency key, a status read from durable rows, and a reply feed that replaces `adapter/direct/outbound`. It is the first part of slice 7 in [orchestration-temporal.md → Migration plan](../orchestration-temporal.md#migration-plan-proposed).

## Today

- **Inbound.** A client posts `adapter/direct/inbound` to Inngest's event API (`scripts/console.ts:31-40`, `test/pipeline-run.integration.test.ts:459`). `direct-inbound` (`transport/adapters/direct.ts:112-116`) runs `/new` as `closeActiveSession`, else resolves or creates the address's session and calls `transport.emit`, each in its own step (`:36-94`). The event carries no id, so a retried post is a second turn.
- **Outbound.** `deliver` and `sendVoice` send `adapter/direct/outbound` (`direct.ts:120-159`): text and images in one event, voice in a later one with empty content (`agent/handle-message/deliver-reply.ts:49-67`); documents are dropped. The console polls `messages` over `DATABASE_URL` (`console.ts:68-99`). `pipeline`, `pipeline-run` and `skill-authoring` capture the event with a test Inngest function (`test/pipeline.integration.test.ts:98-107`, `test/pipeline-run.integration.test.ts:130`).
- **The integration and e2e tiers** otherwise seed rows by hand and post `inbound/arrived`, which slice 3 moves to the publisher. `smoke.e2e` waits on the transcript (`test/smoke.e2e.test.ts:113`).
- **The Web channel** emits in the request: `POST /api/chat/:cid` calls `transport.emit` (`web/chat.ts:310`), which commits the inbound row and owes `inbound/arrived` in one transaction (`transport/namespaces/sessions.ts:163-205`, [owed-events.md](../owed-events.md)). Its adapter only streams (`transport/adapters/web/index.ts:103`): no batch `deliver`, images or voice.

## Decisions

**Direct is a channel with its edge on the web server.** Routes under `/api/direct/` on the existing listener ([web-ui.md → Topology](../web-ui.md#topology)), which `serve` always starts; an absent SPA build affects only static routes (`web/static.ts:20`). Direct is the batch adapter the integration tier delivers images and voice through, and the scriptable door for the console and automations. Open question 1.

**The request writes the inbound row; no event carries it.** The route accepts the message in one transaction, as the Web channel does, and `inbound/arrived` takes its id from the row ([Event fan-out](../orchestration-temporal.md#event-fan-out)). The caller's key protects the row, so the "request edge with no row" id rule does not apply, and Direct has no Inngest or Temporal function. Open question 2.

**Auth is a bearer token derived from the master key.** `HKDF(COGMO_MASTER_KEY, "cogmo/direct-token/v1")`, base64url, stored nowhere, compared in constant time; `cogmo direct-token` prints it. It is the web login token's mechanism (`web/auth/login-token.ts`) under its own purpose, so it drives Direct and never mints a web session. The server dispatches `/api/direct/` ahead of its global CSRF gate (`web/server.ts:229`): these routes read only `Authorization: Bearer` and ignore cookies, which a browser attaches unasked, so there is no ambient credential to forge. Identity is the channel's `fixed` owner ([identity.md](identity.md)). One token reaches every address. Rotating it takes a release that bumps the purpose suffix, or a master-key rotation; either breaks every client at once. Open question 3.

**The caller's key lives on the inbound row.** `inbound_messages.idempotency_key` holds `direct:<key>`: the actor is the channel's one owner and the prefix names the operation, the scope [temporal.md → Ids and events](../../.agents/rules/temporal.md) asks for. The CHECK `chk_inbound_source_session` (`transport/store/schema.ts:176-180`) becomes: a `user` row has a session and an optional key; any other source has no session and a key. Keys never expire; a reused key answers from its row while the row exists. Open question 4.

**Replies are a process-local feed, read by long poll.** Direct delivers whole messages, so one JSON response per batch serves it as well as a stream would. The reply's text is also read durably, from the status route. Open question 5.

## Routes

| Route | Input | Success | Refusals |
|-|-|-|-|
| `POST /api/direct/messages` | Header `Idempotency-Key`, 1–255 printable ASCII. Body `{ address, text, sentAt }`: `address` 1–200 chars, `text` non-empty, `sentAt` ISO 8601 | `202 { conversationId, inboundMessageId }`; a replay returns the stored values with `Idempotent-Replayed: true` | `400` missing key or bad body · `401` · `403` identity rejected · `413` over 64 KiB (`web/body.ts:8`) · `422` key reused with a different payload · `503` not provisioned or shutting down |
| `GET /api/direct/messages/{inboundMessageId}` | — | `200 DirectStatus` | `401` · `404` unknown, or not written by this ingress |
| `GET /api/direct/replies` | `address`; `after` cursor, optional; `wait` seconds, 0–25 | `200 { cursor, replies: DirectReply[] }`, empty when `wait` elapses | `400` · `401` · `429` past 16 open polls |
| `DELETE /api/direct/sessions/{address}` | — | `200 { closedSessionId \| null }` | `401` · `503` |

`/new` is the `DELETE` route: a control command never calls `emit` ([adapters.md](adapters.md)). Text `/new` on the messages route is an ordinary message.

The status route reads durable rows only, and builds on [turn-batching.md](../turn-batching.md) as proposed: each inbound carries `batch_status` and `turn_id`, and each `turns` row its `status`, `failure_kind`, `inbound_ids` and, exactly in `completed`, `reply_message_id`. If that design changes, this read changes with it. The route answers only for a row with a `direct:` key, so a Web, Telegram or pre-ingress Direct row is `404`, and it returns nothing the caller lacks beyond the reply. `DirectStatus`, a Zod schema in `packages/contracts`:

| `state` | Read from | Means |
|-|-|-|
| `pending` | `batch_status = 'pending'`, and no `failed` turn is the newest of the conversation's turns whose `inbound_ids` hold the row | No turn has taken it yet |
| `running` | `claimed`, whatever its turn's status | A turn holds it |
| `answered` | `answered`; its `turn_id`'s turn is `completed` | `{ messageId, text }`: `reply_message_id` and its row's text, an empty string for a reply that is only images |
| `failed` | `pending`, and that newest turn is `failed` | `{ failureKind }`. Not terminal: the row waits for the next wake, which retries it ([turn-batching.md → After a failure](../turn-batching.md#after-a-failure)) |

An inbound is answered by exactly one turn and a turn has one reply, so `messageId` is the one id every delivery of that reply carries.

The table covers the turn statuses turn batching defines through slice 4. Slice 6 adds `paused`, which reads `running` here since the turn keeps its claim, and with the interrupt policy a turn that ends without a reply after taking the row; its review gives that row's state its member of `DirectStatus`, and the schema's consumers handle a state they don't know as `running`.

`DirectReply`, a Zod schema in `packages/contracts`: `{ seq, kind: "reply" | "voice" | "notice", messageId?, text, images?: { data, mediaType }[], voice?: { data, mediaType } }`, bytes base64. `reply` and `voice` entries carry the reply row's `messageId`; a `notice` (`notifyConversation`) carries none. The adapter receives it through an optional delivery context, `{ messageId }`, that the turn's `DeliveryHandle` passes to `deliver` and `sendVoice`: the turn's `reply_message_id`, which `deliverReply` holds from `persistTurn`. It is an additive change to the `Adapter` contract (`transport/types.ts:110`); `notifyConversation` passes none.

## Inbound

**Unit and durable id:** one accepted message, the `inbound_messages` row keyed `direct:<Idempotency-Key>`.

`Transport.acceptKeyed(platformAddress, content, platformTs, idempotencyKey)` runs one transaction over the store helpers `emit` and `createConversation` already compose (`transport/namespaces/sessions.ts:109-205`):

1. **Look up the key.** Found: compare the stored row's text (exact), `platform_ts` (as an instant, to the millisecond) and its session's `platform_address` (exact) with the request. Equal returns the row as a replay; a difference returns `payload_mismatch`. Neither writes.
2. **Resolve or create the address's session**, with the identity check, and take its share lock as `emit` does.
3. **Insert the row** with `ON CONFLICT DO UPDATE` and a no-op SET, returning `xmax = 0` ([store-pattern.md](../../.agents/rules/store-pattern.md)), and record the owed `inbound/arrived`.

The key's lookup is the transaction's first read, and every write commits or rolls back together, so a refused or losing request leaves nothing: two first attempts with one key at two unused addresses both create a session, the second insert raises `40001` against the committed winner, its session rolls back with it, and the transactor's retry answers from step 1. A close that commits on the session after the snapshot also raises `40001`, and the retry resolves the address again. Three attempts that all serialize-fail surface as a throw, a `500`, which the client retries with its key.

It returns `Result<{ inboundMessageId, conversationId, replayed }, DirectAcceptError>`, where `DirectAcceptError` is `identity_rejected` (the client must change something: `403`) or `payload_mismatch` (`422`). Session errors cannot arise inside the one transaction. The route maps both with an exhaustive match.

```mermaid
stateDiagram-v2
  [*] --> accepted: key unseen, session active
```

| From | To | Guard | Writes |
|-|-|-|-|
| no row | accepted | key unseen; identity admitted | inbound row with key, owed `inbound/arrived`, a session when the address had none |

A request whose key names a row reads it and writes nothing. Everything after `accepted` is the turn's lifecycle ([orchestration-temporal.md → Turn](../orchestration-temporal.md#turn-proposed)).

## Replies

**Unit:** one delivery, held in `DirectReplies` (`transport/adapters/direct/replies.ts`), the batch counterpart of `WebStreamRegistry`. In memory, so no `pgEnum` and no table; its states are `held` and `evicted`.

- **Cursor:** `<epoch>:<seq>`. `epoch` is minted at process start; `seq` counts deliveries across the process, so a cursor means the same for every address. No cursor, or one from another epoch, returns everything held for the address.
- **Correlation:** the status route names the reply's `messageId`; a client keeps the feed entries with that id, so a held reply to an earlier message, which a cursor-less first poll returns, does not match. Voice is a separate later `voice` entry with the same id. Duplicates are dropped by `(messageId, kind)`. No entry marks a turn's end: the adapter is not told when one ends.
- **Readers:** polls read and never consume, so two pollers on one address both see every entry. At most 16 polls are open; a disconnect releases its slot.
- **Wait:** at most 25 seconds, under nginx's 60-second `proxy_read_timeout` and Cloudflare's 100-second limit. A poll returns as soon as a delivery for its address lands; shutdown ends open polls with an empty `200` ([infrastructure.md → Shutdown](../infrastructure.md#shutdown-confirmed)).
- **Retention:** per address the newest 32 entries, each for 15 minutes, and 64 MiB in total, oldest evicted first.
- **Text is durable; the feed carries the rest live.** `persistTurn` commits the reply before `deliverReply` runs (`agent/handle-message.ts:359-393`), so a status read can show a reply whose entries have not landed yet, and no durable row records a delivery. A client therefore takes the reply's text from the status route and waits on the feed only for images and voice, up to a deadline of its own; it never infers loss from an empty feed. An attachment missing at that deadline is late or lost, and the client cannot tell which. A change of `epoch` between its polls says entries may have been dropped, not that one was.

The console sends with `COGMO_URL` and `COGMO_DIRECT_TOKEN` and reads the feed for its address.

## Failure modes

| Crash point or race | State left | Why it is safe, or the residual |
|-|-|-|
| Process dies before the commit | Nothing | The client retries its key. |
| Process dies after the commit, before the response | Row, owed event | The retry replays; the relay publishes the event ([owed-events.md → Relay](../owed-events.md#relay-confirmed)). |
| Two requests with one key at once, any addresses | One row, one session | The insert arbitrates and the loser's transaction rolls back whole; its retry replays or refuses. |
| A close commits on the session mid-transaction | Nothing from the request | `40001`; the retry lands on the address's current session. |
| A reply with no reader | Held, then evicted | Residual: its images and voice are gone; the status route keeps the text. |
| Process restart mid-turn | New epoch, empty feed | The turn resumes and delivers into the new feed, which the old cursor reads in full. Residual: entries unread at the restart are gone, and their attachments with them; the text stays on the status route. |
| `deliverReply` retried after its delivery landed | Two entries of one `(messageId, kind)` | The client drops the second. A retried notice has no id and shows twice. |
| A retried `DELETE` after a newer message opened a session | That session closed | Residual: the next message starts another conversation; a sequential client never retries across sends. |
| A client posting to Inngest's event API after the cutover | Lost | Clients move before the cutover ([Cutover residuals](../orchestration-temporal.md#cutover-residuals)). |

Cost bounds: an accept is one transaction of up to three attempts and no model call; a status read is at most three primary-key or per-conversation reads; the feed holds at most 64 MiB, and each of at most 16 polls holds a connection for 25 seconds.

## Rollout

1. **Ingress.** The routes, `cogmo direct-token`, `acceptKeyed` with the CHECK migration, the delivery context, and `DirectReplies`. `deliver` and `sendVoice` feed it and send `adapter/direct/outbound` as well. [deploy.md](../../deploy.md) gains the token, the routes and their exposure: the ingress answers wherever the web port does.
2. **Clients.** The console moves to the routes. `pipeline`, `pipeline-run` and `skill-authoring` read the feed through a handle `bootstrap()` returns; `pipeline-run` sends its chat turn through `acceptKeyed`, and `pipeline` drives one turn over HTTP. `smoke.e2e` exposes the web port, derives the token from its master key, and asserts a feed entry for its turn.
3. **The Inngest path goes.** `direct-inbound`, `directInbound`, `directOutbound` and the adapter's `inngest.send`. [deploy.md → Securing internal services](../../deploy.md#securing-internal-services) loses its `adapter/direct/inbound` example; [integrations.md](../integrations.md), [overview.md](overview.md), [testing.md](../testing.md) and [architecture.md](../architecture.md) describe Direct over HTTP.

Breaking, in the major: an external client that posts `adapter/direct/inbound` or consumes `adapter/direct/outbound` moves to the routes before the cutover.

## Tests

- **Unit, `acceptKeyed` (PGlite):** accept; replay; `payload_mismatch` on each of text, `sentAt` and address, with nothing written; `identity_rejected`; the new CHECK's four cases, and a migration test over existing rows.
- **Unit, routes:** bearer only, a cookie alone `401`; a header-less POST passes (no CSRF gate); `400`, `413`, `422`, `429`; the replay header; the status route `404` on a Web or Telegram inbound; the token differs from the web login token.
- **Unit, status read (PGlite):** each `state` from its rows; `answered` with an empty text; `failed` while the row waits, then `running` once a later turn claims it; `404` for an unkeyed row.
- **Unit, `DirectReplies`:** cursor order and epoch; two pollers; the poll cap and release on disconnect; wake, `wait` and shutdown; the three caps; `reply`, `voice` and `notice` entries with their context.
- **Integration:** one key at two unused addresses at once on the real driver leaves one row, one session, one owed event; the image and voice round trips over the feed; one turn over HTTP.
- **E2e:** `smoke.e2e`'s turn through the ingress, asserted on the feed.

## Rejected

- **Fold Direct into the Web channel.** Its adapter streams only, a script must hold an SSE stream open before sending (`web/chat.ts:300-304`), the session closes on disconnect, and cookie login needs CSRF headers a script has to fake.
- **A test-only in-process edge.** Leaves the console and automations without a door, and the e2e tier without one into the binary.
- **A separate idempotency table.** A second row beside one the request already writes.
- **A synchronous reply on the POST.** Replies are not one per message: debounce merges turns, and scheduled tasks deliver unprompted.
- **SSE for replies.** Nothing to stream, and a reconnecting stream needs the same buffer and cursor ([WHATWG HTML → Server-sent events](https://html.spec.whatwg.org/multipage/server-sent-events.html)).
- **Webhooks.** The console would have to serve HTTP and verify signatures; a capped long poll needs neither ([RFC 6202](https://www.rfc-editor.org/rfc/rfc6202)).
- **Status codes and key semantics** follow [draft-ietf-httpapi-idempotency-key-header-09](https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header) (`400` missing, `422` reused with a different payload) and [Stripe](https://docs.stripe.com/api/idempotent_requests) (parameters compared, mismatch refused); its `409` for a duplicate in progress has no case, since acceptance is one transaction.

## Open questions

1. **Does Direct stay a channel?** Recommended: yes, on the web server. Folding it into the Web channel or a test-only edge costs the integration tier its batch delivery and the console its door.
2. **Accept in the request, or publish `adapter/direct/inbound` with the caller's key as its id?** Publishing keeps a `direct-inbound` function on Temporal and needs no schema change, but dedup then lasts only the namespace's retention, and the payload check needs a store of its own. Recommended: accept in the request.
3. **A derived token, or revocable per-client tokens?** A token table like `connectors` gives per-client revocation and rotation without a release; it is a data-model change. With the derived token, one token reaches every address and rotating it breaks every client. Recommended: derived, until a second client needs its own.
4. **Relax `chk_inbound_source_session` for keyed user rows?** A data-model change, needed only if question 2 is answered "accept in the request". Recommended: yes.
5. **Process-local feed or a durable outbox?** In memory, a restart or a reader late by 15 minutes loses images and voice, and a client cannot tell a lost attachment from a late one; the status route keeps the text. A table keeps everything, at the cost of a schema, a retention sweeper and object storage for the bytes. Recommended: in memory, for a console and tests that read within seconds.
