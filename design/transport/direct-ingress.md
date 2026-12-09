# Direct ingress `[proposed]`

The Direct channel's door once Inngest leaves: an authenticated HTTP edge on cogmo's own server that accepts a user turn under a caller's idempotency key, and a reply feed that replaces `adapter/direct/outbound`. It is the first part of slice 7 in [orchestration-temporal.md → Migration plan](../orchestration-temporal.md#migration-plan-proposed).

## Today

- **Inbound.** A client posts `adapter/direct/inbound` to Inngest's event API (`scripts/console.ts:31-40`); `direct-inbound` (`transport/adapters/direct.ts:112-116`) runs `/new` as `closeActiveSession`, else resolves or creates the address's session and calls `transport.emit` in three steps (`:36-94`). The event carries no id, so a retried post is a second turn. Its only client is the console; no test posts it.
- **Outbound.** `deliver` and `sendVoice` send `adapter/direct/outbound` (`direct.ts:120-159`): text and images in one event, voice in a separate one with empty content; documents are dropped. The console ignores it and polls `messages` over `DATABASE_URL` (`console.ts:68-99`). `pipeline` and `skill-authoring` register a test Inngest function that captures it (`test/pipeline.integration.test.ts:98-107`); the image and voice round trips assert on it.
- **The integration and e2e tiers** seed `channel_sessions` and `inbound_messages` rows by hand and post `inbound/arrived` to the event API; slice 3 moves those posts to the publisher. What slice 7 moves from them is the outbound capture, and `smoke.e2e`'s door into the binary.
- **The Web channel** already emits in the request: `POST /api/chat/:cid` calls `transport.emit` (`web/chat.ts:310`), which commits the inbound row and owes `inbound/arrived` in one transaction (`transport/namespaces/sessions.ts:163-205`, [owed-events.md](../owed-events.md)). Its adapter is streaming-only (`transport/adapters/web/index.ts:103`): no batch `deliver`, no images, no voice.

## Decisions

**Direct stays a channel; its edge moves onto the web server.** Routes under `/api/direct/` on the existing listener (`WEB_HOST`/`WEB_PORT`, [web-ui.md → Topology](../web-ui.md#topology)): no second server, no new port. Direct remains the batch adapter the integration tier delivers images and voice through, and the scriptable door for the console and automations. Open question 1.

**No `adapter/direct/inbound` event.** The route runs the inbound use case in the request, as the Web channel does. `emit` commits the inbound row and owes `inbound/arrived`, whose id derives from that row ([Event fan-out](../orchestration-temporal.md#event-fan-out)), so the caller's key protects the row, not an event: a row exists, so the "request edge with no row" id rule does not apply. `direct-inbound` and both Direct events are deleted, not moved. Open question 2.

**Auth is a bearer token derived from the master key.** `HKDF(COGMO_MASTER_KEY, "cogmo/direct-token/v1")`, base64url, stored nowhere, constant-time compared; `cogmo direct-token` prints it. This is the web login token's mechanism ([web-ui.md → Auth and bind](../web-ui.md#auth-and-bind), `web/auth/login-token.ts`) under its own HKDF purpose, so a leaked Direct token drives the Direct channel and never mints a web session. Rotation bumps the suffix. `/api/direct/*` accepts only `Authorization: Bearer`: a session cookie there is ignored, so a browser cannot be made to send a credential, and the cookie CSRF gate does not apply. Identity is the channel's `fixed` owner ([identity.md](identity.md)). Open question 3.

**The caller's key lives on the inbound row.** `inbound_messages.idempotency_key` holds `direct:<key>` for a keyed user row. The CHECK `chk_inbound_source_session` (`transport/store/schema.ts:176-180`) changes to: a `user` row has a session and an optional key; any other source has no session and a key. The partial unique index stays. Keys never expire: a reused key answers from its row for as long as the row exists, which is the published expiry policy the IETF draft asks for. Open question 4.

**Replies are a process-local feed, read by long poll.** The adapter's `deliver` and `sendVoice` append to a per-address buffer; a client reads it with a long-poll GET and a cursor. Direct is a batch adapter, so there are no tokens to stream and SSE buys nothing over one JSON response per batch. Open question 5.

## Routes

| Route | Body / query | Success | Refusals |
|-|-|-|-|
| `POST /api/direct/messages` | Header `Idempotency-Key` (1–255 printable ASCII). Body `{ address, text, sentAt }`: `address` 1–200 chars, `text` non-empty, `sentAt` ISO 8601 | `202 { conversationId, inboundMessageId }`; a replay returns the stored row's values with `Idempotent-Replayed: true` | `400` missing key or bad body · `401` · `413` over the 64 KiB body cap (`web/body.ts:8`) · `422` key reused with a different payload · `409` session closed twice in a row · `403` identity rejected · `503` channel not provisioned or shutting down |
| `DELETE /api/direct/sessions/{address}` | — | `200 { closedSessionId \| null }` | `401` · `503` |
| `GET /api/direct/replies` | `address`, `after` (cursor, optional), `wait` (seconds, 0–30) | `200 { cursor, replies: DirectReply[] }`, empty when `wait` elapses | `400` · `401` |

`/new` becomes the `DELETE` route: a control command never calls `emit` ([adapters.md](adapters.md)). Text `/new` on the messages route is an ordinary message.

`DirectReply` is today's `directOutbound` payload without `platformAddress` and with a `seq`: `{ seq, text, images?: { data, mediaType }[], voice?: { data, mediaType } }`, bytes base64. A Zod schema in `packages/contracts` is shared by the route and the console.

## Inbound

**Unit and durable id:** one accepted message, the `inbound_messages` row keyed `direct:<Idempotency-Key>`. The actor is the channel's one owner and the operation is the prefix, so the key is scoped by both, as [temporal.md → Ids and events](../../.agents/rules/temporal.md) requires.

The use case `acceptDirectMessage` (`transport/adapters/direct/`), called by a thin route in `src/web/direct.ts`:

1. **Look up the key.** Found: compare the stored row's text, `platform_ts` and its session's `platform_address` with the request. Equal is a replay (`202`); any difference is `422` and writes nothing.
2. **Resolve or create the address's session**, as `handleDirectInbound` does today.
3. **`emit` with the key.** `transport.emit` gains an optional `idempotencyKey`. The insert is `ON CONFLICT DO UPDATE` with a no-op SET returning `xmax = 0` ([store-pattern.md](../../.agents/rules/store-pattern.md)): an insert records the owed `inbound/arrived`; a conflict records nothing and goes back to step 1's comparison. Under REPEATABLE READ a conflict with a row committed after the snapshot raises `40001`, and the transactor's retry lands on the winner's row. `session_closed` re-resolves the address once, as today.

It returns `Result<Accepted, DirectInboundError>`, `Accepted` carrying `replayed`. The error union splits what the client must change (`payload_mismatch` → `422`, `identity_rejected` → `403`) from what a retry with the same key can clear (`session_closed` → `409`, `shutting_down` → `503`). The route maps each with an exhaustive match.

```mermaid
stateDiagram-v2
  [*] --> accepted: emit commits row + owed event
  accepted --> accepted: same key, same payload (replay) or different payload (422)
```

The state is the row's existence, so there is no status column.

| From | To | Guard | Writes |
|-|-|-|-|
| no row | accepted | key unseen; session active at `emit` | inbound row with key, owed `inbound/arrived`, maybe a session |
| accepted | accepted (replay) | stored payload equals the request | none |
| accepted | accepted (refused) | stored payload differs | none; `422` |

There is no in-progress state: the row and its owed event commit together, so a concurrent duplicate either sees the committed row or loses the insert to it. Everything after `accepted` is the turn's lifecycle ([orchestration-temporal.md → Turn](../orchestration-temporal.md#turn-proposed)).

## Replies

**Unit:** one delivery to one address, held in `DirectReplies` (`transport/adapters/direct/replies.ts`), the batch counterpart of `WebStreamRegistry`. Process-local and in memory: nothing about it is durable, so it carries no `pgEnum` and no table. Its states are `held` then `evicted`.

- **Cursor:** `<epoch>:<seq>`, where `epoch` is minted when the process starts and `seq` counts deliveries per address. A cursor from another epoch, or none, returns everything held.
- **Retention:** per address the newest 32 replies, each for 15 minutes, and at most 64 MiB in total, evicting the oldest first. Voice and images count at their decoded size.
- **Long poll:** a `GET` with nothing past its cursor waits up to `wait` seconds and returns as soon as a delivery for the address lands. Shutdown ends open polls with an empty `200`, so the client polls the next process ([infrastructure.md → Shutdown](../infrastructure.md#shutdown-confirmed)).
- **Listeners are optional.** A delivery appends whether anyone polls; a reply nobody reads in time is evicted, and the transcript keeps its text.

The console sends with `COGMO_URL` and `COGMO_DIRECT_TOKEN`, then polls replies for its address; it no longer reads `DATABASE_URL` or the Inngest settings.

## Failure modes

| Crash point or race | State left | Why it is safe, or the residual |
|-|-|-|
| Process dies before the commit | No row; maybe an empty session | The client retries the key and lands a fresh accept; the session is resolved on retry. |
| Process dies after the commit, before the response | Row, owed event | The retry finds the row and replays. The relay publishes the owed event. |
| The publish fails after the commit | Row, event owed | The relay republishes it ([owed-events.md → Relay](../owed-events.md#relay-confirmed)). |
| Two requests with one key at once | One row | The unique index decides; the loser replays, or gets `422` if its payload differs. |
| Session closed between resolve and `emit`, twice | No row | `409`; the retry with the same key accepts on the address's current session. |
| A reply with no listener | Held, then evicted | Residual: the feed loses it after 15 minutes or under the caps; the transcript keeps the text, not images or voice. |
| Process restart mid-turn | New epoch, empty feed | The turn resumes in the new process and delivers into its feed; the client's old cursor reads all of it. Residual: replies held and unread at the restart are gone from the feed. |
| `deliverReply` retried after its delivery landed | Two entries | Residual: the client sees the reply twice. |
| A retried `DELETE` after a newer message opened a session | That session closed | Residual: the next message starts another conversation; a sequential client never retries across sends. |
| A client still posting to Inngest's event API after the cutover | Lost | Clients move before the cutover ([Cutover residuals](../orchestration-temporal.md#cutover-residuals)). |

Cost bounds: a request is one or two transactions and no model call; the feed is capped at 64 MiB; a poll holds a connection for at most 30 seconds.

## Rollout

1. **Ingress.** The routes, `cogmo direct-token`, `emit`'s key with the CHECK migration, and `DirectReplies`. `deliver` and `sendVoice` append to the feed and still send `adapter/direct/outbound`, so nothing breaks. [deploy.md](../../deploy.md) gains the token, the routes and their exposure: the Direct ingress answers wherever the web port is reachable.
2. **Clients.** The console moves to the routes. `pipeline` and `skill-authoring` read the feed through a handle `bootstrap()` returns instead of capturing the event; `pipeline` drives one turn through the HTTP routes. `smoke.e2e` exposes the web port, derives the token from its master key and runs its turn through the ingress.
3. **Delete the Inngest path.** `direct-inbound`, `directInbound`, `directOutbound` and the adapter's `inngest.send`. [deploy.md → Securing internal services](../../deploy.md#securing-internal-services) drops the `adapter/direct/inbound` example; [integrations.md](../integrations.md), [overview.md](overview.md), [testing.md](../testing.md) and [architecture.md](../architecture.md) describe Direct over HTTP.

Breaking, in the major: an external client that posts `adapter/direct/inbound` or consumes `adapter/direct/outbound` moves to the routes before the cutover.

## Tests

- **Unit, `acceptDirectMessage`:** accept; replay with the stored values; `422` on a difference in each of text, `sentAt` and address; `session_closed` re-resolved once, then `409`; a conflict on `emit` routed back to the comparison.
- **Unit, store (PGlite):** a keyed user row inserts and conflicts through the `xmax` arm; the new CHECK accepts a keyed and an unkeyed user row and still refuses a sessionless user row and an unkeyed scheduled row; a migration test over existing rows.
- **Unit, route:** bearer only, a cookie alone is `401`; no CSRF gate; missing key `400`; `413`; the `Idempotent-Replayed` header; the token differs from the web login token and verifies in constant time.
- **Unit, `DirectReplies`:** cursor order; another epoch returns everything; per-address, TTL and byte caps; a poll wakes on delivery and ends on `wait` and on shutdown; text, images and voice from `deliver` and `sendVoice`.
- **Integration:** concurrent first attempts with one key on the real driver yield one row and one owed event; the image and voice round trips over the feed; one turn through the HTTP routes.
- **E2e:** `smoke.e2e`'s turn through the ingress and the feed.

## Rejected

- **Fold Direct into the Web channel.** The Web adapter streams only, with no images or voice; a script must hold an SSE stream open before sending (`web/chat.ts:300-304`), its session closes on disconnect, and cookie login needs CSRF headers a script has to fake.
- **A test-only in-process edge.** Leaves the console and automations without a door, and the e2e tier without one into the binary.
- **Publish `adapter/direct/inbound` with the caller's id.** An event and a function between the request and a row the request can write itself; the Web channel already emits in the request.
- **A separate idempotency table.** A second row beside one that already exists, and a cross-row transaction to keep them in step.
- **A synchronous reply on the POST.** Replies are not one per message: debounce merges turns, and scheduled tasks deliver unprompted.
- **SSE for replies.** No tokens to stream; a reconnecting stream needs the same buffer and cursor ([WHATWG HTML → Server-sent events](https://html.spec.whatwg.org/multipage/server-sent-events.html)).
- **Webhooks.** The console would have to serve HTTP and verify signatures; a long poll needs neither ([RFC 6202](https://www.rfc-editor.org/rfc/rfc6202) on long polling's costs, which a 30-second cap and one client keep small).
- **Status codes and key semantics** follow [draft-ietf-httpapi-idempotency-key-header-09](https://datatracker.ietf.org/doc/html/draft-ietf-httpapi-idempotency-key-header) (`400` missing, `422` reused with a different payload) and [Stripe's idempotent requests](https://docs.stripe.com/api/idempotent_requests) (parameters compared, mismatch refused); `409` for an in-progress duplicate is not needed, since acceptance commits in one transaction.

## Open questions

1. **Does Direct survive as a channel?** Recommended: yes, on the web server (above). The alternatives are rejected for what they cost the test tiers' batch delivery and the console.
2. **Emit in the request instead of publishing `adapter/direct/inbound`.** The plan's slice 7 row names the event; this design deletes it. Recommended: emit in the request.
3. **A derived token or revocable per-client tokens.** A token table like `connectors` (add, revoke, rotate) is a data-model change and pays off only with several clients. Recommended: derived, until a second client needs its own.
4. **Relax `chk_inbound_source_session` for keyed user rows.** A data-model change. Recommended: yes; the alternative is the rejected separate table.
5. **Process-local feed or a durable outbox.** A table would survive restarts and keep images and voice, at the cost of a schema, a retention sweeper and object storage for the bytes. Recommended: process-local, since its clients are a console and tests that read within seconds.
