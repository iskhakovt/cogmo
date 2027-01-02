# Channel Sessions `[confirmed]`

Which conversation a platform address is on: a session's lifecycle, the prompt that asks a returning user whether to resume, and the lookups that find a user's chats.

## What is a Session

A row of `channel_sessions` links a platform address (a Telegram chat id, a Direct client's address, a web tab) to a conversation. The agent never sees it.

**`status` is reachability:** whether a reply may go to the user there now. It says nothing about engagement: a chat quiet for hours stays `active`, since the bot can still write to it. Engagement is read from the conversation's messages.

**A quiet session rotates lazily.** `resolveSession(platformAddress)` returns the address's active session, or null. It closes one quiet longer than the idle window and returns null, so the message that just arrived starts a fresh conversation, or a [resume prompt](#boundary-hold-resume--start-fresh-prompt-confirmed).

- **Quiet** counts from the latest of the session's opening, the conversation's last message, a scheduled skill's result in it and a failed coding task's notice there that a chat has or may have, so a conversation resumed after a long gap takes its first message.
- **Two sessions never rotate lazily:** one whose conversation has no messages yet, and a `receive: 'all'` one, whose sends name their conversation.
- **The idle timer closes nothing.** It only starts the Observer.

## Lifecycle `[confirmed]`

A session is a state machine ([state-machines.md](../../.agents/rules/state-machines.md)). The unit is one `channel_sessions` row; its durable id is `channel_sessions.id`. Every transition that opens a session is one store write: close every active row on the address, then insert the new one. `swapSession` is that write for an open the user or an idle reset causes, and `moveSession` for a system move, whose new session continues the one it closed ([Replies follow a move](#replies-follow-a-move-confirmed)). The partial unique index `uq_sessions_active_address` on `(channel_id, platform_address) WHERE status = 'active'` allows one active row per address, and the insert is keyed on it ([store-pattern.md](../../.agents/rules/store-pattern.md#keyed-inserts) → Keyed inserts), so an open that races another raises `40001` rather than `23505`, and the transactor's retry closes the row that won.

```
       create · supersede · resume
  ∅ ──────────────────────────────▶ active ──────────────────────────────▶ closed   (terminal)
                                          close · supersede · resume · lazy rotation
```

`expires_at` has no writer and no reader. It waits for one with an explicit state for an expired session, or to be dropped (`todo.md`).

Each open is a use case under `src/transport/sessions/`, composed inside the caller's transaction; `Transport`, the boundary resolver, the scheduled fire's admission, a scheduled skill's result and the pipeline start call the same files. A close is one conditional UPDATE on the store and has no use case.

### Transitions

| Transition | From → To | Guard | Writes | Where |
|-|-|-|-|-|
| create | ∅ → active, or nothing | the address's active session, read in the same transaction: present → returned as is and nothing is written (the caller's `isPrivate` did not apply; create takes no profile, so nothing else can disagree); absent → the open | conversation insert, then `swapSession` (which closes nothing) | `create-session.ts`, behind `Transport.createConversation` — the first-message path |
| supersede | active → closed, ∅ → active | none: whatever is active on the address goes | the user's row, unchanged, so a scheduled fire that is keeping their newest conversation decides again ([scheduling.md](../scheduling.md#failure-modes)); conversation insert, then `swapSession`; the closed id is logged — a reply in flight to it is skipped at delivery, and that line is the record | `supersede-session.ts`, behind `createConversation(…, { supersede: true })` (`/new`) and a hold resolved fresh |
| resume | active → closed, ∅ → active | the target conversation exists, is the caller's and is private | `swapSession` onto it; the closed id is logged | `findPrivateConversation`, the check a history read and an alias share, then `resume-session.ts`, behind `resumeConversation` (`/resume`, the Web UI stream open) and a hold resolved as resume |
| rotate | active → closed, ∅ → active, on every reachable channel of a user+profile, a Web UI tab only when nothing else reaches the user ([Reachability Lookups](#reachability-lookups)) | none: the caller created the conversation for that user in this transaction, so there is no ownership to check and no caller identity | `moveSession` per channel, keeping each channel's `receive`; each closed id is logged, and the replies owed to it follow the chat | `rotate-sessions.ts`, behind a scheduled fire, a scheduled skill's result (both through `last-chat.ts`) and the pipeline run start |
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
| A scheduled fire rotates the user's reachable channels onto its conversation (`findReachableChannelsForUserProfile` includes closed sessions) while a boundary hold is open on one of them, and the hold resolves fresh | the hold's supersede closes the fire's session and opens the fresh conversation; the buffered inbounds drain into it | consistent, at a cost: the fire's reply is skipped at delivery because the user's choice ended the move — the same outcome as a reply arriving after `/new` |
| Temporal unreachable when a hold resolves | `resolveBoundary` has committed the resolution with its `inbound/arrived` events and `conversation/boundary/resolved` owed; the relay's publishes throw at the dispatcher, so the rows stay pending | the call succeeds, so a tap's callback clears the keyboard and answers. The relay republishes every 30 s until Temporal returns ([owed-events.md](../owed-events.md#relay-confirmed)). Meanwhile the waiter is not cancelled and the prompt keeps its question text; the waiter, once it wakes, finds `boundary_not_found` and ends `already_resolved` |
| The janitor resolves a hold whose sender the channel no longer admits | `resolveBoundary` refuses it as `identity_rejected` before draining, so the row stays with its `expires_at` | residual: the janitor retries it every tick and logs a warning each time; its scan takes the oldest 100 expired holds, so a hundred such rows fill every batch and newer orphan holds are never resolved |

## Session Properties

| Property | |
|-|-|
| `status` | `active` or `closed`. A closed session gets only the replies owed to it, and only while its chat [continues it](#replies-follow-a-move-confirmed) |
| `receive` | The channel's, set when its transport is built: `routed` for Telegram and Direct, `all` for a web tab, which gets every reply of the private conversation it shows. Nothing writes `none`; reply routing skips such a session, broadcasts and notices don't (`todo.md`) |
| `continues_session_id` | The session whose owed replies this one's chat still takes |

## Boundary Hold: Resume / Start Fresh Prompt `[confirmed]`

Lazy rotation is invisible to the user: their next message lands in a conversation without the thread they remember. So when the prior conversation is substantial, the Telegram adapter asks: **"It's been a while since our last chat. Pick up where we left off, or start fresh?"**, with two buttons (`↶ Resume <alias-or-snippet>` / `✦ Start fresh`).

The message is held in `boundary_pending`, not in `inbound_messages`, until the user picks or the wait times out. So the agent never runs in a conversation the user didn't choose, and there is nothing to undo.

| Env var | Default | Meaning |
|-|-|-|
| `BOUNDARY_PROMPT_TIMEOUT_SECONDS` | `30` | How long to wait before starting fresh |
| `BOUNDARY_PROMPT_MIN_USER_TURNS` | `3` | The prior conversation's `user`-role rows needed to ask at all. Tool results are stored as `user` rows too, and don't count |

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
   ├─ null  ───────────────────▶ createConversation + emit       (no prompt)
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

Any message the user sends during a hold joins its buffer. Resolving drains the buffer into `inbound_messages` in arrival order, and owes one `inbound/arrived` per row and the hold's `conversation/boundary/resolved` in the same transaction ([owed-events.md](../owed-events.md)).

The adapter attaches the keyboard after the hold commits. If that edit fails, the hold keeps the message and the adapter resolves it as a fresh chat at once (`prompt_failed`); if that fails too, its timeout does.

A message that finds the hold already resolved is dispatched as if there had been none, so it lands behind the drained ones, in the conversation the hold resumed or opened.

**Known gap in a hold** (`todo.md`): a `/sessions` button tapped during a hold doesn't resolve it, so the timeout supersedes the session it resumed.

### Prompt cleanup on resolution `[confirmed]`

Once a hold resolves, its prompt is rewritten to the outcome and loses its keyboard, so no answered question or live button stays behind:

| Resolved by | Text |
|-|-|
| Resume | `↶ Picking up where we left off.` |
| Fresh | `✦ Started a fresh chat.` |
| Timeout | `✦ No reply — started a fresh chat.` |
| `/resume` | `↶ Resuming that conversation.` |

- **It hangs off `boundary/resolved`**, not the button's callback, so it covers every path, the timeout included. A tap also drops the keyboard at once.
- **Events carry ids only.** `boundary-prompt-edit` runs once per resolution, reads the chat's address from the bound session's row, and performs `edit_boundary_prompt` through the [channel action port](adapters.md#channel-actions).
- **Best effort.** It is tried once. A deleted prompt or a refused edit is logged, and a channel not running in this process is skipped; the resolution stands.

### Idempotency

| Event or run | Id | So |
|-|-|-|
| `boundary/pending` | `boundary-pending-<boundaryId>` | One waiter per hold |
| `boundary-waiter`'s run | `boundary-waiter:<boundaryId>` | A second `boundary/pending` starts nothing |
| `boundary/resolved` | `boundary-resolved-<boundaryId>` | One resolution per hold |
| `inbound/arrived` | `inbound-arrived-<inboundMessageId>` | One wake per drained row |

**Whether the hold is open is decided inside the resolve's transaction.** `boundary/resolved` cancels the waiter, but only as an optimization: a resolve that finds the row gone returns `boundary_not_found`, and nothing is drained twice. The waiter's own resolution emits the event that cancels it, so it runs the resolve uncancellable.

### Recovery: `boundary-janitor`

The waiter can't cover two failures: `boundary/pending` is not sent after the hold commits, so no waiter starts and the buttons are still shown; and the waiter's resolve fails its five attempts.

`boundary-janitor` runs every minute (overlap `SKIP`). It takes the holds whose `expires_at` is more than two prompt timeouts past, at most 100 a tick, oldest first, and resolves each as the waiter's timeout would, under the same event ids. An orphan is recovered within three prompt timeouts and a tick: about 150 s at the default. Only the janitor reads `expires_at`; the waiter sleeps on the event's timeout.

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

The unique key allows one hold per chat. The adapter's per-chat dispatch queue keeps two messages from racing to it: the prompt goes out before the row is written, so the loser would delete its prompt and open another conversation. `buffered_inbounds` is a list of `{ content, platformTs }` with no session, since the prior one is closed and the next doesn't exist until the drain.

## Session Creation

- **A `user` inbound points at its session**, and a scheduled or pipeline one at none; a CHECK holds it.
- **A reply needs a session**: routing resolves targets from them.
- **`emit(sessionId, content, platformTs)`** writes the inbound on an active session and owes its `inbound/arrived` in the same transaction. It wakes the relay and doesn't wait, so no publisher failure reaches an adapter over a committed message.

### `/new` Command

`createConversation(address, handle, { supersede: true })` opens the new conversation and swaps the chat's active session onto it in one transaction. A reply still running for the old conversation can finish streaming its current iteration, opens no stream for a later one, and is then skipped at delivery: `sendToSession` refuses a session whose chat the user has left ([Replies follow a move](#replies-follow-a-move-confirmed)).

### `/end` Command

`closeActiveSession(address)` closes the chat's active session; with none, the bot replies "No active conversation." The next message starts a fresh one, or raises the [resume prompt](#boundary-hold-resume--start-fresh-prompt-confirmed), since a session closed by `/end` counts like any other. A running reply is cut off as after `/new`.

**Stopping the turn** `[proposed]`. `/new` and `/end` will also stop the closed conversation's running chat turn through the interrupt ([turn-workflow.md → Busy policy and interrupt](../turn-workflow.md#busy-policy-and-interrupt)), so a reply nobody will receive costs no more tokens (`todo.md`). A turn whose conversation still has an active session, such as an open web tab, runs on. The interrupt is recorded only by a newer message's wake today, so closing a session needs a request and a closing copy of its own. Until then the turn finishes and its reply is skipped at delivery.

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

**Is someone there?** Each channel answers for its own addresses (`AdapterModule.isSomeoneThere`): a Web UI tab counts while its stream is open, a Direct address only when it is a client's, since no other has a feed, and a Telegram chat always.

`findReachableChats` (`transport/sessions/reachable-chats.ts`) leaves Web UI tabs (`receive: 'all'`) out of the lookup when someone is there at another address: a tab's page load mints its address, so most are closed for good, and an open one shows the conversation its user chose ([Web UI Sessions](#web-ui-sessions)). It is the canonical "where can we reach this user for this profile?", for a scheduled fire, a scheduled skill's result and a pipeline's start.

**The chat used last** is the sessions' answer too (`transport/sessions/last-chat.ts`), and where a scheduled fire and a scheduled skill's result go, by the rule in [scheduling.md](../scheduling.md#synthetic-conversation-turn). A caller reads it, holds the rows it was read from and lands on it in one transaction. A pipeline's start doesn't ask it: it opens a conversation of its own and moves every reachable chat there.

## Cleanup

No job deletes closed sessions. Removing a channel, which reconfiguring Telegram in setup does, and a setup reset of scope `channels` or `all` delete them with the active ones and their inbound rows; the reset spares Direct sessions. A cleanup, if table size ever asks for one, keeps each address's newest row per profile and every row one of those names: [Reachability Lookups](#reachability-lookups) read them, `continues_session_id` references them, and an owed reply names one.

## Aliases

A user can name a conversation (`work`, `shopping`) to find and resume it. `conversations.setAlias` sets or clears it: `/name <alias>` in Telegram, a rename in the web UI. An alias is unique per user (`alias_taken`), and only a private conversation can carry one (`access_denied` otherwise). It lives in `aliases`, a table of its own, since few conversations have one ([data-model.md](../data-model.md)). A conversation without one is listed by its last message. Suggesting names is in `todo.md`.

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
  expires_at       TIMESTAMPTZ,                            -- unused (Lifecycle)
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

inbound_messages (
  id                  UUID v7 PK,
  channel_session_id  UUID FK → channel_sessions,            -- NULL ⟺ source <> 'user'
  conversation_id     UUID FK → conversations NOT NULL,       -- a user row's is copied from its session at the insert and never changed, so admission needs no join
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
