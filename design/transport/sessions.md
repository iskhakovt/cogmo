# Channel Sessions `[confirmed]`

How platform addresses map to conversations. Lifecycle, types, and cleanup.

## What is a Session

A channel session is a row in `channel_sessions` that links a platform address (a Telegram chat id, a Direct client's address, a Web UI tab) to a conversation. Sessions track `status` and `receive` mode but have no lifecycle events or callbacks. The agent never sees sessions.

`status` records **reachability** — whether we can deliver to the user on this channel right now. It is not a record of conversational engagement; that is inferred from `messages.created_at` on the conversation and, for the idle check below, from when the session was opened. A Telegram chat that has been quiet for hours keeps `status='active'` indefinitely, because the bot can still DM the chat_id — the user is "idle," not "unreachable." Web UI sessions are closed when their stream disconnects; `expires_at` exists on the row but nothing reads or writes it (see [Lifecycle](#lifecycle-confirmed)).

**Session resolution:** `resolveSession(platformAddress)` returns the address's active session. If the session has been quiet longer than the idle window, `resolveSession` lazy-rotates — it closes the stale session and returns null, prompting the caller to create a fresh conversation for the inbound that just arrived. Quiet is measured from the later of the session's opening (`channel_sessions.created_at`) and the conversation's last message, or a scheduled skill's result in it when that is newer, so a conversation resumed after a long gap takes its first message. Two sessions never lazy-rotate: one whose conversation has no messages yet, and a `receive: 'all'` one, whose sends name their conversation, so a fresh one could not take them. The lookup, the idle check and the close run in one transaction (see [Lifecycle](#lifecycle-confirmed)).

## Lifecycle `[confirmed]`

A session is a state machine ([state-machines.md](../../.agents/rules/state-machines.md)). The unit is one `channel_sessions` row; its durable id is `channel_sessions.id`. Every transition that opens a session is one store write: close every active row on the address, then insert the new one. `swapSession` is that write for an open the user or an idle reset causes, and `moveSession` for a system move, whose new session continues the one it closed ([Replies follow a move](#replies-follow-a-move-confirmed)). The partial unique index `uq_sessions_active_address` on `(channel_id, platform_address) WHERE status = 'active'` allows one active row per address, and the insert is keyed on it ([store-pattern.md](../../.agents/rules/store-pattern.md#keyed-inserts) → Keyed inserts), so an open that races another raises `40001` rather than `23505`, and the transactor's retry closes the row that won.

```
       create · supersede · resume
  ∅ ──────────────────────────────▶ active ──────────────────────────────▶ closed   (terminal)
                                          close · supersede · resume · lazy rotation
```

`status` has two values. `expires_at` has no writer and, since nothing writes it, no reader: no query on `channel_sessions` filters on it. The column stays until a writer arrives with an explicit state for an expired session and a transition that frees its address, or is dropped — tracked in `todo.md`.

Each open is a use case under `src/transport/sessions/`, composed inside the caller's transaction; `Transport`, the boundary resolver, the scheduled fire's admission, a scheduled skill's result and the pipeline start call the same files. A close is one conditional UPDATE on the store and has no use case.

### Transitions

| Transition | From → To | Guard | Writes | Where |
|-|-|-|-|-|
| create | ∅ → active, or nothing | the address's active session, read in the same transaction: present → returned as is and nothing is written (the caller's `isPrivate` did not apply; create takes no profile, so nothing else can disagree); absent → the open | conversation insert, then `swapSession` (which closes nothing) | `create-session.ts`, behind `Transport.createConversation` — the first-message path |
| supersede | active → closed, ∅ → active | none: whatever is active on the address goes | the user's row, unchanged, so a scheduled fire that is keeping their newest conversation decides again ([scheduling.md](../scheduling.md#failure-modes)); conversation insert, then `swapSession`; the closed id is logged — a reply in flight to it is skipped at delivery, and that line is the record | `supersede-session.ts`, behind `createConversation(…, { supersede: true })` (`/new`) and a hold resolved fresh |
| resume | active → closed, ∅ → active | the target conversation exists, is the caller's and is private | `swapSession` onto it; the closed id is logged | `resume-session.ts`, behind `resumeConversation` (`/resume`, the Web UI stream open) and a hold resolved as resume |
| rotate | active → closed, ∅ → active, on every reachable channel of a user+profile, a Web UI tab only when nothing else reaches the user ([Reachability Lookups](#reachability-lookups)) | none: the caller created the conversation for that user in this transaction, so there is no ownership to check and no caller identity | `moveSession` per channel, keeping each channel's `receive`; each closed id is logged, and the replies owed to it follow the chat | `rotate-sessions.ts`, behind a scheduled fire, a scheduled skill's result (both through `agent/scheduling/destination.ts`) and the pipeline run start |
| close | active → closed | by id: `status = 'active'`, a conditional `UPDATE … WHERE id = $1 AND status = 'active'` whose empty RETURNING is `stale` (with the status the row holds) or `not_found`; by address: the address's active row, `none` when there is none; by Direct client: every active row at `<clientId>/…` on a `direct` channel, in the transaction that revokes the client | one conditional UPDATE each: `closeSession` / `closeActiveSession` / `closeDirectClientSessions` on the store, no use case; the last first locks its rows in a rotation's order | by id: `Transport.closeSession` (Web UI stream disconnect) and the lazy rotation in `resolve-session.ts`; by address: `Transport.closeActiveSession` (`/end`) and `Transport.closeDirectSession` (Direct's `DELETE` route, which first locks the client row), with no lookup to go stale against; by Direct client: `direct/revoke-client.ts` |

Transitions not in the table are illegal; nothing reopens a closed row. An open whose insert lands on an existing row is an invariant violation — the close in the same transaction freed the address — and throws.

### Replies follow a move `[confirmed]`

If the system moves a chat to another conversation, a reply still owed to that chat follows it. If the user leaves, it stops.

`continues_session_id` records which. A session `moveSession` opens names the first session of the unbroken run of system moves behind it: the closed session's own `continues_session_id`, or that session. Every other open leaves it null, so the run ends at `/new`, `/resume` (back to the same conversation too), an idle reset and a resolved hold. `/end` and a revoked Direct client leave no active session to continue one.

A session **may still get a reply owed to it** (`mayGetOwedReply`, `src/transport/store/reply-sessions.ts`) when it is active, or when the active session at its channel and address continues it, or continues the session it continues itself. A closed session also needs both conversations private, with the same user and profile, and neither session `none`. A revoked client's never qualify, nor a Telegram group's.

One filter decides it for every read, so no two of a turn's sends can disagree:

| Read | Used by |
|-|-|
| `getSourceSessions` | the targets of each iteration, append and final reply, and of a turn's notices; with `getReplyChannelTypes`, the channels the turn context names |
| `getReplySession` | each `sendToSession`: a first send, a retry and the reconciler's. `DeliveryRouterDeps` offers the router no other read of one session |
| `findLeftChats` | a pipeline's start, to leave alone the chats the user has left ([pipelines.md](../pipelines.md#starting-a-run-and-running-a-stage-confirmed)) |

The reply goes to the chat's address. Its `reply_deliveries` rows, stream coverage and sent media stay keyed by the session that asked, so a move in mid-turn neither repeats a part nor loses one.

A `broadcast` turn picks its targets from the sessions active on its conversation. A move in mid-turn takes a chat out of the iterations that follow; a delivery row already planned for it follows the move.

### Failure modes

| Crash point or race | State left | Why it is safe |
|-|-|-|
| Two inbounds race a lazy rotation | both read the same stale session; one close commits, the other's UPDATE hits a row changed after its snapshot → `40001` → retry → the lookup finds no active row → null. Both callers then *create*; the second's insert conflicts → `40001` → its retry's lookup joins the first's session | one conversation, one active row; the second inbound lands in it |
| Two opens race on one address and both write — supersede, resume, rotate, or a create whose lookup saw nothing | the loser's insert blocks on the winner's uncommitted row, then raises `40001`; its retry closes the winner's row (supersede, resume, rotate) or joins it (create) | one active row, the last committer's: the state one serial order of the two would leave |
| A create whose snapshot predates a supersede or resume that closed session A | its lookup still returns A, it joins A with no write, so nothing raises `40001`; the caller then `emit`s on A | `emit` reads A's row under a share lock, finds it closed and refuses with `session_closed`, writing nothing; the next row says what each adapter does with that |
| `resolveSession` returns A, then a rotate, a supersede or a by-id close commits, then `emit` on A. The Web UI's send route has this window between its resolve and its emit; Telegram awaits a chat's handlers one at a time, so there only a scheduled-fire or pipeline rotate can land in it. Direct has none: `acceptKeyed` resolves and share-locks the session inside its acceptance transaction ([direct-ingress.md → Inbound](direct-ingress.md#inbound)) | `emit`'s share-locked read sees the closed row, or — if the close commits after `emit`'s snapshot — raises `40001` and the transactor's retry sees it; either way `emit` refuses with `session_closed` and persists nothing | Telegram re-resolves the address once and emits to its current session, where the message would have landed a moment later; if that fails too, it tells the user to resend. The Web UI's send is scoped to a conversation, so it answers 409 and the SPA's next send resolves the tab's session again |
| Temporal is unreachable when an inbound is emitted | the inbound and its owed `inbound/arrived` committed; the owed row stays `pending` | `emit` succeeds, so the adapter acknowledges the message. The relay republishes until Temporal accepts ([owed-events.md](../owed-events.md#relay-confirmed)); a copy that lands twice or late meets the [consumer guards](../owed-events.md#consumer-guards). The Web UI's chat POST answers 202 once the inbound commits, so the tab shows the turn running, with no error, until the relay publishes the event and the turn ends or aborts on the stream; only reopening the conversation clears it sooner. A delivery-delayed state for the tab is not designed (todo.md) |
| Stale close — a Web UI disconnect, or a lazy rotation, closing by id a session a swap already closed | unchanged | `closeSession` returns `stale`, which the caller logs. The by-address closes (`/end`, Direct's `DELETE` session route) are one statement and have no window |
| Crash inside an open | nothing: the conversation insert and the swap are one transaction | — |
| A system move commits while a turn answers the chat | the chat's active session continues the one that asked | the turn's next read finds it, whichever side of the move the read's snapshot falls: before, the session is active; after, it is continued. The part goes to the same address either way |
| The user leaves while a system move is in flight | the later commit's session is active | the later one raises `40001` and decides again. A move that committed first is closed by the user's open, which continues nothing. A pipeline's start that lost reads the chat as left and doesn't take it; a fire that lost moves it, and the new session continues only the one the user opened, so the reply owed before stays stopped |
| A reply owed at the deploy that adds `continues_session_id` | its session closed by an earlier move, with nothing continuing it | the reply is skipped as `refused`; the transcript holds it |
| A scheduled fire rotates the user's reachable channels onto its conversation (`findReachableChannelsForUserProfile` includes closed sessions) while a boundary hold is open on one of them, and the hold resolves fresh | the hold's supersede closes the fire's session and opens the fresh conversation; the buffered inbounds drain into it | consistent, at a cost: the fire's reply is skipped at delivery because the user's choice ended the move — the same outcome as a reply arriving after `/new` |
| Temporal unreachable when a hold resolves | `resolveBoundary` has committed the resolution with its `inbound/arrived` events and `conversation/boundary/resolved` owed; the relay's publishes throw at the dispatcher, so the rows stay pending | the call succeeds, so a tap's callback clears the keyboard and answers. The relay republishes every 30 s until Temporal returns ([owed-events.md](../owed-events.md#relay-confirmed)). Meanwhile the waiter is not cancelled and the prompt keeps its question text; the waiter, once it wakes, finds `boundary_not_found` and ends `already_resolved` |
| The janitor resolves a hold whose sender the channel no longer admits | `resolveBoundary` refuses it as `identity_rejected` before draining, so the row stays with its `expires_at` | residual: the janitor retries it every tick and logs a warning each time; its scan takes the oldest 100 expired holds, so a hundred such rows fill every batch and newer orphan holds are never resolved |
| Rows written before the index exist at deploy, two of them active on one address | `CREATE UNIQUE INDEX` would fail with `23505` | migration `0074_sessions_close_duplicate_active` closes every active row but the newest per address (highest UUIDv7 id) in its own transaction before `0075_sessions_one_active_per_address` builds the index |
| A process running the previous code while 0074–0075 apply | a plain insert of a second active row between 0074 and 0075 fails the index build and halts the migration; one after 0075 fails with `23505`, which the transactor does not retry, so that turn fails | residual: the single process is stopped before it migrates, so the window is empty in practice; a halted 0075 reruns once the duplicate is closed |

## Session Properties

| Property | Purpose |
|-|-|
| `status` | `active` \| `closed` — reachability lifecycle. A closed session gets only the replies owed to it, and only while its chat [continues it](#replies-follow-a-move-confirmed). |
| `receive` | `none` \| `routed` \| `all` — how this session receives responses |
| `continuesSessionId` | Nullable: the session whose owed replies this one's chat still takes. See [Replies follow a move](#replies-follow-a-move-confirmed). |
| `expiresAt` | Nullable; nothing reads or writes it. See [Lifecycle](#lifecycle-confirmed). |

| receive | Example |
|-|-|
| `routed` | Telegram DM, Direct — normal routing |
| `all` | Web UI tab — receives everything, closed when its stream disconnects |
| `none` | Nothing writes it. Reply routing skips such a session; broadcasts and notices don't (todo.md) |

## Session Close Paths

Every open closes whatever is active on the address first; the explicit closes are a separate transition. `status` flips to `closed` by:

1. **Supersede** — `/new` and a boundary hold resolved as fresh.
2. **Rotate** — a scheduled fire into an idle conversation (which rotates every reachable channel for the user+profile; see [scheduling.md](../scheduling.md) → *Synthetic conversation turn*), a scheduled skill's result and a pipeline run's start.
3. **Resume** — `/resume`, the Web UI's stream open, a boundary hold resolved as resume.
4. **Lazy rotation on stale inbound** — `resolveSession` closes a session quiet past the idle window ([What is a Session](#what-is-a-session)) and returns null; the next inbound starts a fresh conversation (or, when the prior was substantial, fires the [boundary hold](#boundary-hold-resume--start-fresh-prompt-confirmed) instead).
5. **Explicit close** — by address, in one statement: `/end`, Direct's `DELETE` session route; by id: the Web UI's stream disconnect; by Direct client: `cogmo direct-client revoke`.

The idle timer does **not** close sessions. Its only job is emitting `conversation/idle` for the Observer; reachability is unrelated to whether the user is mid-conversation.

## Boundary Hold: Resume / Start Fresh Prompt `[confirmed]`

Lazy rotation without a signal is invisible to the user: their next message lands in a fresh conversation with no prior thread context, and they don't know they could have continued the previous one. Memory + core memory still carry across, but turn-level context doesn't.

The boundary hold is a single Telegram-native UX move: on rotation, if the prior conversation accumulated at least `BOUNDARY_PROMPT_MIN_USER_TURNS` `user`-role message rows (tool results are stored as user rows, so they count), the adapter sends an inline-keyboard prompt — **"It's been a while since our last chat. Pick up where we left off, or start fresh?"** — with two buttons (`↶ Resume <alias-or-snippet>` / `✦ Start fresh`). The inbound is buffered, not persisted to `inbound_messages`, until the user picks (or the waiter times out after `BOUNDARY_PROMPT_TIMEOUT_SECONDS`).

This avoids the "first reply generated in the wrong context" failure mode of the alternative (eagerly create a fresh conversation, repair on tap): the agent never runs in a conversation the user didn't choose, so there are no side effects to reverse.

### Lifecycle

```
inbound on stale chat
   │
   ▼
resolveSession → null           ← safety-net closed the prior session
   │
   ▼
peekPriorClosedConversation     ← guarded on userTurnCount ≥ minUserTurns
   │
   ├─ null  ───────────────────▶ createConversation + emit       (today's silent path)
   │
   ▼
send prompt, persist boundary_pending, announce boundary/pending (best effort)
   │
   ├─ button tapped (resume)  ─▶ swap session → prior conv,        drain buffer, owe events
   ├─ button tapped (fresh)   ─▶ create new conv,                  drain buffer, owe events
   ├─ /new during hold        ─▶ resolveBoundary(kind: "fresh")  ← inherits explicit profile
   ├─ /resume <alias> in hold ─▶ resolveBoundary(kind: "resume-target")
   └─ waiter timeout          ─▶ resolveBoundary(kind: "fresh", reason: "waiter_timeout")
```

Any inbound (text, photo, document, voice) that arrives while a hold is open is appended to the buffered list rather than starting a second prompt. The buffer drains in arrival order into `inbound_messages` on resolution. One `inbound/arrived` per drained row and the hold's `conversation/boundary/resolved` are owed events ([owed-events.md](../owed-events.md)): recorded in the resolve's transaction, relayed to the publisher after it. The caller wakes the relay and does not wait for its pass.

**Known gaps in a hold** (`todo.md` has the second and third):

- The adapter attaches the keyboard after the hold commits. If that edit fails, it deletes the prompt and sends the message on into a new conversation, but the hold stays open with the same message in its buffer. Later messages join the hold, and the waiter then opens another conversation and drains the first message a second time.
- An append that races the resolve updates no row, and its message is lost.
- A `/sessions` button tapped during a hold doesn't resolve it, so the timeout supersedes the session it resumed.

### Prompt cleanup on resolution `[confirmed]`

Once a hold resolves, the prompt message is rewritten in place to its settled outcome — `↶ Picking up where we left off.` / `✦ Started a fresh chat.` / `✦ No reply — started a fresh chat.` (timeout) / `↶ Resuming that conversation.` (`/resume`) — and its keyboard is stripped. Otherwise a resolved hold lingers as an already-answered question: a button tap leaves the question text dangling, a `/new` or `/resume` during the hold leaves the buttons live, and the waiter-timeout path leaves a keyboard whose taps only report "Already resolved."

Cleanup hangs off `boundary/resolved` rather than the channel callback, so it covers every resolution path uniformly — crucially the timeout path, where no Telegram callback runs. The event carries ids only, since it is a workflow's argument: `promptMessageId` (copied off the holding row before it's deleted in `resolveBoundary`) and `channelSessionId`, the session the resolution bound. `boundary/pending` likewise carries the hold's id, its channel and its timeout, not the chat's address. One Temporal function, `boundary-prompt-edit`, runs once per resolution, reads the chat's address from that session's row (a session id names one row; a channel and a conversation can have several), and asks the channel the event names to perform the `edit_boundary_prompt` action through the channel action port ([adapters.md](adapters.md) → Channel actions). A channel not running in this process is `no_channel`; an adapter that takes no actions is `unsupported`. The edit is best-effort — a user-deleted prompt or a rejected edit logs at warn and no-ops; the resolution already committed and isn't reversed by a failed edit. The button-tap callback still drops the keyboard synchronously for an instant de-fang; the adapter's `edit_boundary_prompt` action, performed by the `boundary-prompt-edit` activity, owns the authoritative text edit.

### Idempotency

Three layers of dedup keep events from double-firing:

- `boundary/pending` → `boundary-pending-${boundaryId}` (one waiter per hold).
- `boundary/resolved` → `boundary-resolved-${boundaryId}` (one resolution per hold).
- `inbound/arrived` owed by `resolveBoundary` → `inbound-arrived-${inboundMessageId}` (one router run per drained inbound row, however often the relay republishes it).

The waiter, `boundary-waiter`, is a Temporal one-shot waiter: its run id is `boundary-waiter:<boundaryId>`, so a second `boundary/pending` for the hold starts nothing, and `boundary/resolved` cancels that run. The cancel is an optimization; whether the hold is still open is decided inside the resolve's transaction. A button tap that races the waiter wake is harmless: `resolveBoundary` is idempotent — a second call against a deleted row returns `boundary_not_found` and the caller no-ops. The waiter's own resolution emits the `boundary/resolved` that cancels it, so it runs the resolve uncancellable and completes with its verdict.

### Recovery: `boundary-janitor`

The waiter alone can't cover two failure modes:
  1. The `boundary/pending` send fails after the holding row is inserted. `boundary.start` logs the failure and returns the committed hold, so the adapter shows its buttons, but no waiter ever starts.
  2. The waiter's resolve fails past its five attempts.

A crash after a resolve commits needs no janitor: its events are owed in that transaction, and the next process's relay publishes them.

The `boundary-janitor` Temporal function (a Schedule, cron `* * * * *`, overlap `SKIP`) scans `boundary_pending` for rows whose `expires_at` is before `now() − 2 × promptTimeoutMs` (a grace past the waiter's window), at most 100 per tick, oldest first, so its activity result and history stay bounded, and calls `resolveBoundary({kind:"fresh", reason:"waiter_timeout"})` per row. Same path as the waiter's timeout, idempotent against rows already drained, and owes its events under the same ids, so when waiter and janitor both fire, the second finds the hold gone and owes nothing. Without a backlog, an orphan is recovered within three prompt timeouts and a tick of its creation: about 150 s at the default 30 s.

### `expires_at`

`boundary_pending.expires_at` is set to `now() + promptTimeoutMs` at create time and is the column the janitor scans. The waiter doesn't read it (it sleeps based on the event payload); the column exists for orphan-recovery.

### Schema

```sql
boundary_pending (
  id                     UUID v7 PK,
  channel_id             UUID FK → channels NOT NULL ON DELETE CASCADE,
  platform_address       TEXT NOT NULL,
  platform_user_handle   TEXT NOT NULL,                          -- for waiter-timeout identity check
  prior_conversation_id  UUID FK → conversations NOT NULL ON DELETE CASCADE,
  prompt_message_id      TEXT NOT NULL,                          -- attach keyboard, then edit to outcome on resolve
  buffered_inbounds      JSONB NOT NULL,                         -- BufferedInboundsSchema
  expires_at             TIMESTAMPTZ NOT NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (channel_id, platform_address)
);
```

`UNIQUE (channel_id, platform_address)` guarantees one hold per chat — concurrent attempts surface as a constraint violation rather than dual prompts. `buffered_inbounds` is a JSONB array of `{content, platformTs}`; no `channel_session_id` is stored because at hold creation the prior session is already closed and the new one doesn't exist yet — both get assigned at drain time. `BoundaryPendingSchema` validates the JSONB at the store boundary per the standard `jsonbZod` rule.

### Configuration

| Env var | Default | Meaning |
|-|-|-|
| `BOUNDARY_PROMPT_TIMEOUT_SECONDS` | `30` | Waiter sleep before defaulting to fresh. |
| `BOUNDARY_PROMPT_MIN_USER_TURNS` | `3` | Prior must have at least this many `user`-role rows, tool-result rows included. |

These gate the prompt to cases where continuation is plausibly worth the tap; everything else falls through to the silent fresh-create path.

## Session Creation

Adapters manage session lifecycle. Three invariants:

- A `user`-source inbound message points at an originating session (`inbound_messages.channel_session_id` not null). `scheduled`-source inbounds have no originating session — their `channel_session_id` is null and a check constraint enforces the link.
- A session must exist to receive a response (routing resolves target sessions).
- An address holds at most one active session (`uq_sessions_active_address`); see [Lifecycle](#lifecycle-confirmed).

Session lifecycle is adapter-specific: Telegram creates a session on a chat's first message, Direct one per client address, and the Web UI keeps one while a tab is open.

### Inbound emission

`emit(sessionId, content, platformTs)` persists the inbound on an active session and owes its `inbound/arrived`, id `inbound-arrived-<inboundMessageId>`, in the same transaction ([owed-events.md](../owed-events.md)). The relay publishes it after the commit; `emit` wakes the relay and does not wait for its pass, so no publisher failure reaches an adapter over a committed inbound. A copy delivered twice or late meets its consumers' guards ([owed-events.md](../owed-events.md#consumer-guards)).

### `/new` Command

One call, `createConversation(address, handle, { supersede: true })`: in a single transaction, open the new conversation and swap the chat's active session for one pointing at it.

Closing the old session stops pending responses from the old conversation from being delivered. `sendToSession` reads the session before it sends and refuses one whose chat the user has left ([Replies follow a move](#replies-follow-a-move-confirmed)), so the delivery is skipped. This handles the "response arrives after `/new`" edge case without cancelling orchestrator runs.

### `/end` Command

`closeActiveSession(address)`: one conditional UPDATE on the chat's active session, with no lookup to go stale against; `none` replies "No active conversation." The next inbound message will create a fresh conversation via the normal first-message flow (`resolveSession` returns null → `createConversation`). Same in-flight behavior as `/new`.

**Stopping the turn** `[proposed]`. `/new` and `/end` will also stop the closed conversation's running chat turn through the interrupt ([turn-workflow.md → Busy policy and interrupt](../turn-workflow.md#busy-policy-and-interrupt)), so a reply nobody will receive costs no more tokens. A turn whose conversation still has an active session, such as an open web tab, runs on. The interrupt is recorded only by a newer message's wake today, so closing a session needs a request and a closing copy of its own. Until then the turn finishes and its reply is skipped at delivery.


### Web UI Sessions

The SPA mints a per-tab id, which is the session's `platform_address`:

1. `POST /api/chat` opens a conversation row only (`conversations.create`). The tab keeps the stream session of the conversation it is leaving until the new stream opens.
2. The stream open resumes the tab onto the conversation with `receive: "all"`, closing the previous stream session.
3. The stream's disconnect closes the session.

**A tab stays on the conversation it shows.** A rotation leaves tabs where they are, open or closed, so its next send still finds its conversation, and a closed tab gets no session back. `start_pipeline`'s answer names the run's page (`/chat/<conversation id>`); a fire's opens the next time `/chat` loads while it is the newest.

The exception is a user no other channel reaches, whose tabs a rotation still takes, so a fire or a pipeline start has somewhere to deliver. A fire takes the open ones and leaves the closed ([scheduling.md](../scheduling.md#synthetic-conversation-turn)); a pipeline start takes every tab the user has had.

Such a tab's stream stays on the old conversation, and takes what is still owed there. When something is written for the new one, the stream refuses it, and the tab is told to open the new conversation. The web adapter tells it only when the address's active session is on the new conversation, read after the stream, so a tab whose user has switched chats since isn't taken back. Until it moves, its next send answers 409, and its disconnect closes only the session its stream opened, not the one the rotation did.

## Reachability Lookups

`findReachableChannelsForUserProfile(userId, profileId)` returns distinct `(channelId, platformAddress, receive)` tuples, each with the conversation the chat is on now, for every channel the user has ever used on this profile, with the `receive` mode of the address's active session, else its newest. Closed sessions are included as a source of `(channelId, platformAddress)` tuples — a `/end`-ed Telegram chat is still reachable, and a rotation can move it onto a fresh conversation. A Telegram group (a negative chat id) and a chat whose newest session is on a group's conversation are left out, since what these callers send is the user's own, and so is a chat that another profile or another user is active at. A revoked Direct client's addresses are left out, as its sessions are from `getActiveSessionsForConversation` ([direct-ingress.md](direct-ingress.md#replies)).

Web UI tabs (`receive: 'all'`) are returned only when no other address has a reader: a tab's page load mints its address, so most are closed for good (a fire tells them apart by their streams), and an open one shows the conversation its user chose ([Web UI Sessions](#web-ui-sessions)). A Direct address outside a client's has no feed, so it doesn't count as a reader.

This is the canonical "where can we reach this user for this profile?" query, used by a scheduled fire and a scheduled skill's result, to choose the chat they go to and to rotate, and by the pipeline start.

## Cleanup

**TODO:** Consider periodic cleanup of closed sessions. [Reachability Lookups](#reachability-lookups) read them, `continues_session_id` references them and an owed reply names one, so a cleanup keeps each address's newest row per profile, and every row one of those still names. It would only save table size, and may never be needed at personal scale.

## Session and Routing

Sessions are the delivery targets for response routing. See [response-routing.md](response-routing.md) for strategies.

- **`reply` routing** traces the turn's inbound messages back to their `channelSessionId`, following a chat a system move has taken elsewhere
- **`broadcast` routing** takes every active session on the conversation, for scheduled and pipeline turns; a Telegram group's is left out (`notAtTelegramGroup`), since the bot serves private chats only
- **`receive: "all"` sessions** receive all responses for the conversation regardless of routing config (private conversations only)

## Aliases

Conversations can carry a human-readable alias (`'work'`, `'shopping'`) to enable resume-by-name and friendly listings. Aliases are user-set, not auto-generated:

- **Set/clear:** `transport.conversations.setAlias(platformUserHandle, conversationId, alias | null)`. Telegram surfaces this as `/name <alias>`. Web UI uses an inline rename.
- **Uniqueness:** scoped per user. Conflicts return `alias_taken`.
- **Storage:** the `aliases` table (see [data-model.md](../data-model.md), Phase 2). Separate table because aliases are sparse and users may want to rename without touching the conversation row.
- **Privacy:** only `isPrivate: true` conversations can carry aliases. Group conversations are scoped to their platform thread.

LLM-suggested auto-naming (e.g., generate an alias from the first turn) is a future enhancement — see todo. Until then, conversations without an alias appear in `/sessions` by their last-message preview.

## Non-Private Conversations

Sessions on `isPrivate: false` conversations are constrained:

- **`reply` routing only** — responses stay in the originating thread; a broadcast throws
- **No aliases or resume** — group conversations are scoped to their platform thread (`setAlias` rejects with `access_denied`)
- **Not visible in Web UI**

## Schema

```sql
-- Enums
channel_session_status   AS ENUM ('active', 'closed');
channel_session_receive  AS ENUM ('none', 'routed', 'all');
inbound_message_source   AS ENUM ('user', 'scheduled', 'pipeline');
inbound_batch_status     AS ENUM ('pending', 'claimed', 'answered', 'legacy', 'exempt');

channel_sessions (
  id               UUID v7 PK,
  channel_id       UUID FK → channels NOT NULL,
  platform_address TEXT NOT NULL,                          -- opaque, channel-specific
  conversation_id  UUID FK → conversations NOT NULL,
  status           channel_session_status NOT NULL,
  receive          channel_session_receive NOT NULL,
  continues_session_id UUID FK → channel_sessions,         -- the first of the system moves behind it; NULL = continues none
  expires_at       TIMESTAMPTZ,                            -- nothing reads or writes it
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

inbound_messages (
  id                  UUID v7 PK,
  channel_session_id  UUID FK → channel_sessions,            -- NULL ⟺ source <> 'user'
  conversation_id     UUID FK → conversations NOT NULL,
  content             JSONB NOT NULL,                        -- InboundContentSchema
  platform_ts         TIMESTAMPTZ NOT NULL,
  source              inbound_message_source NOT NULL,       -- 'user' | 'scheduled' | 'pipeline'
  idempotency_key     TEXT,                                  -- required unless source = 'user'; a Direct client's message carries one too
  batch_status        inbound_batch_status NOT NULL,         -- turn-batching.md → Schema
  turn_id             UUID FK → turns,                       -- set ⟺ batch_status IN ('claimed', 'answered')
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((source = 'user' AND channel_session_id IS NOT NULL)
      OR (source <> 'user' AND channel_session_id IS NULL AND idempotency_key IS NOT NULL)),
  CHECK ((source = 'pipeline') = (batch_status = 'exempt')),
  CHECK ((batch_status IN ('claimed', 'answered')) = (turn_id IS NOT NULL))
);
-- Partial unique index — idempotency for keyed inbounds
-- (scheduled fires: `${taskId}:${scheduledFor}`; pipeline stages:
-- `pipeline:${runId}:${stageId}:${iteration}`; a Direct client's:
-- `direct:${clientId}:${Idempotency-Key}`)
CREATE UNIQUE INDEX uq_inbound_idempotency_key
  ON inbound_messages (idempotency_key)
  WHERE idempotency_key IS NOT NULL;
```

Indexes:
- `uq_sessions_active_address` — UNIQUE `(channel_id, platform_address) WHERE status = 'active'`: one active session per address, the key of the keyed insert behind every open
- `idx_sessions_channel_address (channel_id, platform_address, id)` — a chat's sessions, newest by a backward scan
- `idx_inbound_pending (conversation_id, id) WHERE batch_status = 'pending'` on `inbound_messages` — what admission reads
- `(conversation_id) WHERE status = 'active' AND receive = 'all'` — receive-all session lookup for routing
