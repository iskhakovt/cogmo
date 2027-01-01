# Scheduling & Orchestration

When work runs, and how agents schedule their own. The engine, the flow layer and the step model are in [orchestration-temporal.md](orchestration-temporal.md); what a crash costs a turn is in [crash-recovery.md](crash-recovery.md).

## Patterns `[confirmed]`

A function is a `defineFunction` declaration in the module that owns its work, a workflow in `<name>.workflow.ts` beside it, and activities that are use cases with their deps bound at boot ([temporal.md](../.agents/rules/temporal.md)).

| Work | Shape | Example |
|-|-|-|
| React to an event | `trigger`; the run's id derives from the event's id or a declared `idempotency` key, so a redelivery starts nothing while the namespace retains the run | `skill-deploy-outcome` |
| One at a time per key, in order | `concurrency: { key, limit: 1 }`, a lane; functions that share one name a `scope` | `handle-message` and `pipeline-stage-runner`, on `conversation-turn` |
| Act once a burst settles | `debounce` with a period and an optional ceiling | `debounce-router`; `idle-timer`, cancelled by `inbound/arrived` |
| Wait for a person, up to a deadline | A workflow that sleeps until the deadline and then checks the row; the answer is written to the row, and the event it owes ends the wait early through `cancelOn` | `pipeline-gate-waiter`, `boundary-waiter` |
| Wait for a person, with no deadline | No wait: the function ends with the row parked, and the answer's event starts the next function | `coding-task-start` parks the plan; `coding/task/plan-approved` starts `coding-task-execute` |
| Run on a clock | `cron`, a Temporal Schedule with overlap `SKIP` | `sandbox-reaper`, `skill-runs-sweeper` |
| Drive one row through its states | `entity: { key }`: one workflow per row, which reads the row again on every wake | `skill-draft` |
| React to a run that failed | `trigger: "flow/function.failed"` with a `where` naming the functions it concerns | `report-turn-failure` |

### Fan-out cron (per-item retry lanes) `[confirmed]`

A cron that touches N independent items emits one event per item instead of looping: each item's run has its own retry budget, and one item's failure doesn't block the others. A lane with a `key` per item caps that item's runs; one with no `key` caps the function's runs across every item. An event a database write owes is recorded in that write's transaction and published by the relay ([owed-events.md](owed-events.md)). The scheduled-task ticker ([Agent Self-Scheduling](#agent-self-scheduling-proposed)) owes one `agent/scheduled-task.fire` per due task whose slot hasn't expired, id `${taskId}:${scheduledFor}`, and each fire runs on a lane of one per task, so a failed admission retries alone.

### No secrets in activity results `[confirmed]`

Temporal records activity arguments and results in workflow history in the clear, so neither carries a secret. An activity takes ids, resolves the credential inside its body, uses it and returns a verdict: `src/agent/coding/auto-register-skill.ts` and verify's activities take the task's id and resolve the identity themselves.

<a id="agent-self-scheduling-proposed"></a>

## Agent Self-Scheduling `[confirmed]`

One primitive, `scheduled_tasks`, holds the tasks an agent creates with `schedule_task` ("remind me to take meds at 9am every day", "every weekday at 9am check X") and the server's own message about a schedule it can't read. A morning briefing set up by the wizard and email or calendar polling are to use the same rows, not cron functions of their own. `[proposed]`: nothing writes `source` `wizard` or `manual` yet.

### Pattern: DB-backed registry + 1-min ticker + fan-out

A task is a prompt that points at a schedule, and one static Schedule runs the ticker that dispatches them. A scheduled skill points at one too ([Skills on this scheduler](#skills-on-this-scheduler-confirmed)).

```
schedules (                                      -- when something is due
  id              UUID v7 PK,
  kind            schedule_kind NOT NULL,        -- pgEnum: 'recurring' | 'one_off'
  cron            TEXT,                          -- nullable: only for kind='recurring'
  timezone        TEXT,                          -- IANA tz, e.g. "Europe/London"; NULL: `USER_TIMEZONE`, for a skill's
  next_run_at     TIMESTAMPTZ NOT NULL,
  last_run_at     TIMESTAMPTZ,
  last_dispatched_for TIMESTAMPTZ,               -- nullable: the highest slot dispatched; null = none yet
  enabled         BOOLEAN NOT NULL,
  lateness        JSONB NOT NULL,                -- LatenessSchema: { kind: 'next_occurrence' } | { kind: 'grace', seconds } | { kind: 'none' }; CHECK: next_occurrence only for kind='recurring'
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
scheduled_tasks (                                -- the prompt it fires, and whose
  id              UUID v7 PK,
  schedule_id     UUID NOT NULL UNIQUE FK → schedules ON DELETE CASCADE, -- a task is deleted through its schedule
  user_id         UUID NOT NULL FK → users,
  profile_id      UUID NOT NULL FK → profiles,
  origin          TEXT,                          -- whose words `prompt` holds: the origin of the turn that made the task; NULL: unknown (memory.md → Whose words a turn holds)
  prompt          TEXT NOT NULL,                 -- replayed as user-role message into agent loop
  source          schedule_source NOT NULL,      -- pgEnum: 'agent' | 'wizard' | 'manual'
  idempotency_key TEXT UNIQUE,                   -- caller-supplied deterministic-per-request token: the tool call's, from its ToolCallContext, or the unreadable-schedule message's; null for a caller that passes none, which Postgres's NULL-not-equal unique semantics let coexist. Without it a repeated call would leave a second schedule firing for good (crash-recovery.md → Per-tool idempotency).
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

- **The ticker**, `scheduled-task-ticker` (`agent/scheduling/ticker.ts`), is one cron function per deployment: every minute, overlap `SKIP`. Its one activity, `advanceDueScheduledTasks`, has one attempt. It locks the due rows (`FOR UPDATE SKIP LOCKED`, at most 100) and, in one transaction, writes the fire of each one's slot, advances the row and, unless the slot has already expired, owes its `agent/scheduled-task.fire`. It then wakes the relay, and in a second transaction expires overdue fires and prunes old ones.
- **The fire function**, `scheduled-task-fire`, admits one fire ([The fire function](#the-fire-function)). The admission commits a synthetic inbound with its owed `inbound/arrived`, and the turn starts from there.

| Alternative | Why not |
|-|-|
| A Temporal Schedule per task | It would hold the task's state outside Postgres: the list, its cap, a fire's lateness and its supersession would each need a second system kept in step with the row |
| A sleeping workflow per row | A recurring task needs a self-restarting workflow, and every edit or delete has to signal it |
| `pg_cron` | SQL only, needs superuser, can't re-enter the agent loop |
| `pg_boss`, `BullMQ` | A second queue beside the one Temporal gives |

### One-offs

A one-off is a task whose schedule has `kind = 'one_off'`: the tick fires its slot and disables it. No fire is sent outside the table. Every `agent/scheduled-task.fire` comes from the tick.

### Agent tool surface

```typescript
schedule_task({
  schedule:
    | { kind: "recurring", cron: string, lateness?: Lateness }               // default { kind: "next_occurrence" }
    | { kind: "one_off", runAt: string, lateness?: Exclude<Lateness, { kind: "next_occurrence" }> },  // default { kind: "none" }
  prompt: string,
  timezone?: string,
})
list_tasks()
remove_task({ id })
```

Each returns text: the new task's id and first fire, a numbered list (full id, schedule, timezone, shortened prompt, next fire, enabled or not), or a confirmation. A `SchedulingError` from the service becomes a rejection the model reads.

`list_tasks` and `remove_task` leave out the tasks of a [private profile](agents.md#private-profiles-confirmed) other than the caller's, and those made under a [restricted class](memory.md#beyond-memory-confirmed) the caller isn't cleared for; `/schedules`, which only the user reads, shows them all, up to its display cap; the web UI's System page lists them, with their ids and no cap.

Each `schedule` branch is strict: an unknown field, `catchupMissed` included, is refused, as is a `grace` outside 300 to 31,536,000 whole seconds (`invalid_grace` from the service for a caller past the tool's schema). Cron strings are validated with `croner` (zero-dep, `Intl.DateTimeFormat`-backed for IANA tz). The handler restricts to standard 5-field cron (rejecting croner's optional 6-field-with-seconds form so "minutes" stays the smallest unit) and enforces a per-user task cap (200, `DEFAULT_SCHEDULED_TASK_CAP`). Validation errors are structured (`unsupported_field_count` / `invalid_timezone` / `malformed` / `interval_too_short` / `no_next_occurrence`) so the LLM can self-correct from the `tool_result`; unstructured ones are known to cause retry loops.

DST contract (`src/agent/scheduling/cron.test.ts`):
- **Spring forward**: a cron targeting a missing local time fires at the first valid instant after the gap, as Vixie cron does. "Every day at 01:00 local" in `Europe/London` fires once at 02:00 BST on the DST-start day (= 01:00 UTC), and 02:30 in `Australia/Sydney`'s 02:00 → 03:00 gap fires at 03:00, then normal cadence resumes. Preserves "fires daily" semantics across the transition.
- **Fall back**: a cron targeting a repeated local hour fires once at the first occurrence and skips the second. "Every day at 01:00 local" fires at 01:00 BST, not again at 01:00 GMT the same day.

### Synthetic conversation turn

The admission commits a synthetic inbound, and the standard inbound pipeline takes it from `inbound/arrived`. The agent composes the message, as it does every other.

**Dispatch decision: the conversation a chat is on, or a fresh one.**

The user's reachable chats for `(userId, profileId)` come from `findReachableChats`, which leaves out group chats, and Web UI tabs unless someone is there at no other chat ([sessions.md → Reachability Lookups](transport/sessions.md#reachability-lookups)). With none, the fire is skipped as `no_reachable_channel`. Whether someone is there is each channel's answer. A tab counts only while its stream to the serve process is open: a closed one can still have an active session, from a rotation or a crash, but shows nothing. Of the chats where someone is there (all of them when there is none) that are on a conversation now, one decides: the chat active last. When all the user has is closed tabs, the user's newest private conversation decides in their place, since `/chat` opens it; if it runs another profile, there is none. Activity is the later of the session's opening and the conversation's last message or [notice the agent is told of](transport/notices.md#texts) that a chat was sent, as the idle check on an inbound measures quiet ([sessions.md → What is a Session](transport/sessions.md#what-is-a-session)), so a chat that has just resumed an old conversation is active on it.

1. **Active within `idleTimeoutMs`, or on a conversation with no message yet → reuse.** Persist a synthetic `inbound_messages` row on that chat's conversation with `source='scheduled'` and `channel_session_id=NULL`. The agent composes the reminder; `DeliveryRouter` delivers to every chat on the conversation. No chat moves.
2. **Idle, or no such chat → rotate.** Create a fresh conversation, `moveSession` each of those chats onto it, closed tabs left out (preserving each one's prior `receive` mode; a reply still owed to the chat [follows it](transport/sessions.md#replies-follow-a-move-confirmed)), and persist the synthetic inbound there. Same shape as `/new` + first inbound, just triggered by a clock event instead of a user command.

Judging the chats, not the newest conversation, gives both guarantees. The fire is posted only where the user sees it, on a conversation a chat is on or the one `/chat` opens, and a rotation moves no chat in mid-dialogue, since the chat active last is itself idle.

Two chats on different conversations: the fire goes to the one active last and leaves the other alone, even when both are active. The user sees it where they are, once, and neither dialogue is interrupted. When both are idle, both move onto the fresh conversation, so the fire reaches each.

Residual: a process that can't see a tab's stream takes it for closed. That is `cogmo schedules fires retry`, and a serve process whose tabs haven't reconnected yet. The message then lands on the newest conversation or a fresh one, which `/chat` opens on its next load, not in the open tab. And `/chat` opens one conversation, so of two fires on different profiles with every tab closed, the user sees the later one there.

**Synthetic inbound shape.** `inbound_messages.source` is an enum (`'user' | 'scheduled' | 'pipeline'`) that records the origin. Scheduled rows carry `channel_session_id IS NULL` (no originating session) and an `idempotency_key TEXT NOT NULL` (`${taskId}:${scheduledFor}`); user rows are the reverse. A check constraint enforces the link for every non-user source and a partial unique index on `idempotency_key` rejects duplicate inserts. The content carries the stored prompt, the scheduled-for timestamp and, when the tick coalesced earlier slots into it, their count ("at least 1000" at the cap), so the model can render "this was meant for 09:00, it's now 10:30" without an extra system-prompt round-trip.

**Routing for scheduled turns.** A turn whose `batch_source` is `scheduled` or `pipeline` routes as `broadcast` (`turnRouting`, `agent/handle-message/inbound-batch.ts`). The router (`resolveSessions`, `transport/delivery-router.ts`) skips source routing in this mode and delivers to every reachable session on the conversation — source routing would find nothing for a synthetic inbound with no originating session. The `receive: 'all'` overlay for private conversations still applies, so Web UI tabs watching the conversation receive the response too. `broadcast` is rejected on `isPrivate=false` conversations to prevent leaking proactive context into group threads; scheduled fires only target private conversations.

**Authority for scheduled turns.** `source='scheduled'` also limits what the turn's tools may do ([agents.md → Turn Authority](agents.md#turn-authority-confirmed)). The limit comes from the turn's `batch_source`, not from who created the task: a wizard or CLI task's fire reads content no more trusted than an agent-created one's.

### Fires `[confirmed]`

**Unit.** A fire: one slot of one task or skill, a `schedule_fires` row keyed `(schedule_id, scheduled_for)`. The tick writes it, one admission claims it, and every delivery of its event, duplicate, late or out of order, reads what the first one committed.

```
schedule_fires (
  id            UUID v7 PK,
  schedule_id   UUID NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  scheduled_for TIMESTAMPTZ NOT NULL,             -- the slot, a UTC instant
  missed_slots  INT NOT NULL,                     -- earlier slots coalesced into this one, capped at 1,000
  status        schedule_fire_status NOT NULL,  -- pgEnum: owed | dispatched | skipped
  expires_at    TIMESTAMPTZ,                      -- nullable: null = no cutoff
  skip_reason   schedule_fire_skip_reason,  -- pgEnum: expired | superseded | no_reachable_channel | discarded; set iff status = 'skipped' (CHECK)
  resolved_at   TIMESTAMPTZ,                      -- nullable: set iff status <> 'owed' (CHECK)
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (schedule_id, scheduled_for)             -- written through ON CONFLICT DO UPDATE with a no-op SET
)
INDEX schedule_fires_owed_idx ON (created_at) WHERE status = 'owed'
```

- **Owner:** `agent/store/`. A skipped fire's one datum is its reason, so the fire's per-state data stays single columns under CHECKs.
- **Event:** `agent/scheduled-task.fire` carries `taskId` and `scheduledFor` only, id `${taskId}:${scheduledFor}`. The tick owes it only on the fire's insert arm, so one id never meets two payloads. The admission takes user, profile and prompt from the task row.
- **The inbound** of a dispatched fire is the `inbound_messages` row whose `idempotency_key` is the event id. The fire holds no reference: a foreign key from the agent schema to the transport schema would be an import cycle.
- **Retention:** the sweep deletes fires resolved more than 30 days ago, at most 1,000 a tick. `last_dispatched_for` outlives them.

```mermaid
stateDiagram-v2
  [*] --> owed: the tick, with the advance and the owed event
  [*] --> skipped: the tick, a slot already past its deadline
  owed --> dispatched: claimed, inbound and arrival committed
  owed --> skipped: expired, superseded, no_reachable_channel, discarded
  dispatched --> [*]
  skipped --> [*]
```

#### Lateness

Each schedule has a deadline policy, `lateness`, set by `schedule_task`. The operator has no command for it yet. A fire is expired when `expires_at <= now`.

| `lateness` | `expires_at` | Default for | Allowed for |
|-|-|-|-|
| `next_occurrence` | The later of the next occurrence after the slot and the tick's `now` + 5 minutes | Recurring | Recurring |
| `grace` | The slot + `seconds`, an integer from 300 to 31,536,000; for a one-off, counted from `run_at` ("join the 15:00 call" is worthless at 15:30) | — | Both |
| `none` | null: no cutoff | One-off | Both |

The service validates a `grace` before writing. A value written by hand outside `LatenessSchema` (a `grace` under 300 seconds, which the CHECK admits) fails the store's decoder on every tick that locks the task.

- **Missed slots coalesce.** The tick fires one slot per task: the latest occurrence in `[next_run_at, now]`, both ends included, with `missed_slots` the earlier occurrences in that range. Nothing before the cursor is counted or fired. The slot is the event id and the time the synthetic inbound states, with the count.
- **Slot selection.** `latestRun(cron, timezone, now)` in `cron.ts` is croner's `previousRuns(1, now + 1 ms)`: an explicit reference, exclusive in croner, so a slot equal to `now` is included. `next_run_at` is itself an occurrence at or before `now`, so the result is never below it. A slot is one UTC instant across a DST gap or fold, the instant `nextRun` yields. `countRuns` counts `missed_slots` by forward enumeration from `next_run_at`, stopping at 1,000.
- **The five-minute floor** keeps a short-period schedule from starving: a minutely task ticked at second 50 has five minutes, not ten seconds. `grace` has the same minimum. Supersession resolves fires whose deadlines overlap, under every policy, `none` included.
- **The deadline is a freshness cutoff.** It can pass with no later fire dispatched. A slot already expired at the tick is inserted `skipped: expired`, and no event is owed.
- **The final slot.** The cron helpers return a missing successor as a value, distinct from a cron or timezone that does not parse. With no occurrence after `now`, the task fires its slot and is disabled with its cursor set to that slot; that fire's `next_occurrence` deadline is `now` + 5 minutes. The cursor's slot is fired when `last_run_at` is set and `next_run_at` is not after it. Enabling a task with no occurrence after `now` whose cursor's slot is fired is refused, `schedule_exhausted`; one whose slot has not fired, ahead, due or past, is enabled, and the tick fires that slot as any due one. The due pick skips a task whose cursor's slot is fired, so a row enabled past the refusal never fires a slot again. A task whose schedule does not parse, an empty cron included, is disabled, logged at error with its id and the parse error, and fires nothing; the other due tasks advance, `list_tasks` and `/schedules` show it disabled, and its owner is told ([Unreadable schedules](#unreadable-schedules)).

#### Unreadable schedules

A stored schedule can stop parsing: a croner release refuses a spelling it took, or a row is edited by hand. (`USER_TIMEZONE` can't be the cause: the server refuses to start with one that is not a time zone.) It affects only its own task or skill, and the owner is told once, in a message that quotes the schedule, gives croner's reason and asks the agent for a spelling that works. The message states what the tick found and when, since the schedule may have been corrected by the time it is read.

The message is a one-off `scheduled_tasks` row due at once (`unreadable-schedule.ts`), under the owner and profile of what it reports. So it needs no channel code of its own: the next tick fires it, and the admission below picks the destination. Its idempotency key starts `unreadable-schedule:`, and the owner's cap of tasks leaves such rows out.

| Schedule of | What the tick does | Told once per |
|-|-|-|
| An agent task | Disables it and writes the message, in the advance transaction | Slot: a task enabled again unrepaired is switched off again without a second message |
| A skill (`src/skills/cron-ticker.ts`), one whose date never comes (`0 8 31 2 *`) included | Leaves the row due, passes over it so it takes no place in the batch, and writes the message; the skill fires at the first tick that can read its schedule, or on the corrected one once registered | Registered version and run-as identity |

Residuals: with no reachable channel the message is skipped like any fire, and only the error log remains; and deleting the row of a skill's message deletes its key, so the next tick tells the owner again.

#### Admission

`admitScheduledFire(deps, { taskId, scheduledFor })` is the one admission, called by the fire function's activity and by the operator's retry. One transaction:

1. Lock the task's schedule `FOR UPDATE`, the transaction's first statement, and read the fire. No task or no fire: `not_found`, nothing written (the task was removed, or the fire pruned). The inbound's idempotency key is the fire's own, `${taskId}:${scheduled_for}` from its row, however the event spelled the slot.
2. The fire is not `owed`: return its committed verdict.
3. Resolve the destination ([Synthetic conversation turn](#synthetic-conversation-turn)): the conversation of the chat active last, when that chat is not idle; otherwise every reachable channel, rotated onto a fresh conversation. A scheduled skill's result goes where this rule says, by the same code (`transport/sessions/last-chat.ts`, [skills-runs.md → Scheduled results](skills-runs.md#scheduled-results-confirmed)).
4. Sample `now` from the injected clock, after the lock wait and the reads and again on a `40001` retry, and decide; the first match wins: expired; `last_dispatched_for >= scheduled_for`, `superseded`, under every lateness; no destination, `no_reachable_channel`; otherwise `dispatched`. The rows a dispatch was decided on are then held until it commits: for a conversation the fire keeps, that row and its chat's session or, with every tab closed, the user's row (`lockNewestConversation`), all `FOR SHARE`; for a rotation, the user's row, by a no-op write (`claimNewestConversation`), before it moves any session. If a tab the decision counted has closed by then, the transaction ends with nothing written but that no-op, and the admission starts again.
5. Write: for `dispatched`, the schedule's `last_dispatched_for` (the fire's slot, above every one dispatched before it), the fire's claim (`WHERE status = 'owed'`), the rotation, the inbound, and the `inbound/arrived` owed event (`inbound-arrived-<inboundId>`), in that order; for a skip, the fire alone.

It returns `dispatched { conversationId, inboundId } | skipped { reason } | not_found`, each a committed fact that a retry returns again. A database error is thrown for the activity's retry. The command reports a `40001` that outlasted the transactor's three attempts as `contended`, naming it on stderr and exiting 1 as any failed command does: nothing was written and the retry is safe to repeat.

- **One dispatch per slot, and none below a dispatched one, is enforced by rows.** Every admission of a task holds its schedule's row lock, and a dispatch writes that row. An admission whose snapshot is stale fails with `40001` on it, or at the fire's conditional write, and decides again.
- **A fire runs as its task's owner.** The destination is one of the owner's own conversations, and the turn's `Service` is scoped to that conversation's user, as for a message the user typed.
- **The destination holds until the commit.** Both a kept conversation (step 4) and a rotation write or lock the rows they were decided on, so a change committed first fails the admission with `40001` and it is decided again. A chat that leaves after the commit, or a tab that closes as it happens, can still leave a fire `dispatched` onto a conversation nobody watches; the turn's routing delivers to the sessions that exist.
- **`no_reachable_channel` is terminal**, though the condition can clear: nothing re-admits a fire when a destination returns, and a recurring task's next slot replaces it.
- **A task disabled after the tick still fires:** disabling stops new slots, not work already owed.

#### Transitions

| Transition | By | Guard | Writes |
|-|-|-|-|
| insert → `owed` | the tick's advance transaction | the due task's schedule, locked `FOR UPDATE SKIP LOCKED`; a one-off with `last_run_at` set, or a schedule whose `next_run_at` is not after its `last_run_at`, is never due; the keyed insert, whose insert arm alone owes the event, so a retried advance owes nothing twice | the fire of the latest slot, with `missed_slots` and `expires_at`; the schedule's `last_run_at`; `next_run_at` moved to the next occurrence after `now`, or for a one-off or a final slot `enabled = false` with `next_run_at` set to the fired slot; the owed event |
| insert → `skipped: expired` | the same | the slot is expired at the tick's `now` | the same, without the event |
| `owed` → `dispatched` | the admission | step 5's claim, under the schedule's lock | step 5 |
| `owed` → `skipped` | the admission (`expired`, `superseded`, `no_reachable_channel`); the sweep (`expired`); the operator's discard (`discarded`) | `status = 'owed'`; in the sweep also expired | `skip_reason`, `resolved_at` |

`dispatched` and `skipped` are terminal. Under REPEATABLE READ, a change to the fire committed after the writer's snapshot raises `40001` on its conditional write, and the transactor re-runs the admission, which then reads the committed verdict. A conditional write that matches no row otherwise is an invariant violation and throws.

- **Enabling** is refused for a one-off that has fired (`last_run_at` set) as `schedule_already_fired`, by its conditional write, and for a recurring task that fired its final slot as `schedule_exhausted` ([The final slot](#lateness)), read from the row in the same transaction; each is a `TransportError` the caller renders. A second run is a new task.
- **The sweep** is the tick activity's second transaction, after the advance commits: at most 100 expired `owed` fires, `FOR UPDATE SKIP LOCKED`, then the pruning. It locks fires only, as the discard does.
- **A task is deleted through its schedule**, which cascades to the task and its fires. SQL that deletes a task or a user directly leaves the schedule and its fires behind, which `fires list` and a Temporal rebuild then refuse, so delete the schedules first; Cogmo deletes no user.
- **Lock order:** schedule, then fire, in the advance, the admission and a task delete's cascade. An admission takes the rows it holds between the two: the user's, then the conversation's, then sessions; a rotation's sessions come after the fire. Every opener that writes the user's row does so before it touches a session.

#### Unresolved fires

A fire nothing claims stays `owed`: its trigger was refused or lost, or the function failed through its attempts. Nothing re-drives it but a [handover to another Temporal](temporal-rebuild.md#the-steps), which records the event again for every fire still `owed` that has none on record, so not for one whose refused event hasn't been discarded; otherwise the operator does:

- `cogmo schedules fires list` shows `owed` fires with their age, and the fires skipped in the last 24 hours with their reasons, so a short-period fire that failed and expired inside the warning's threshold is still seen.
- `cogmo schedules fires retry <id>` calls the admission, or for a skill owes its event again. An expired fire is resolved `expired` and reported, not run. A dispatched one's arrival is published by `serve`'s relay.
- `cogmo schedules fires discard <id>` writes `skipped: discarded` on the fire alone, `WHERE status = 'owed'`.

Neither command touches the fire's trigger in `owed_events`. A refused trigger keeps `events:owed` warning until `cogmo events owed discard`; retried there instead, it is delivered and reads whatever the fire has become.

**`fires:unresolved`** is one check in the registry ([liveness.md](liveness.md#surface-confirmed)), component id `scheduled-task-fires`, from a store read of the oldest `owed` fire's age, under the read rules of `events:owed` ([owed-events.md](owed-events.md#liveness-confirmed)): a 10 s deadline, one read in flight, the last result aged. It warns `stale` when no read has succeeded for over 5 minutes, `observedValue` the seconds since the last success (or the check's start), as `events:owed` does, or when the oldest `owed` fire is over 15 minutes old, `observedValue` its age in seconds; it passes otherwise.

An automatic re-drive is deferred. It needs an exhaustion signal the outbox cannot give, since a settled owed event says the publisher accepted it, not that a handler ran: either the lane's durable failure report (`flow/function.failed`) for the fire's run, or a cutoff accepted as abandoning work still queued.

#### The fire function

`scheduled-task-fire` is a `defineFunction` on `agent/scheduled-task.fire` with a lane of one per `taskId`, which spares lock waits; the rows carry correctness. It declares no idempotency key, so its job id is the event id and a slot is one job. Its one activity is the admission: `startToCloseTimeout` 1 minute, three attempts, the admission's union returned as the result, a thrown error retried. It has no `emit`. An attempt retried on a newer build, or a redelivery past the namespace's retention, reads the fire as any delivery does.

#### Failure modes

| Crash point or race | State left | Why it is safe, or the residual |
|-|-|-|
| The advance transaction rolls back | No fire, no event, the task still due | The next tick fires the slot its `now` yields. |
| Crash after the advance commits | `owed`, its event `pending`; or `skipped: expired`, born past its deadline, with no event | The relay publishes an owed fire's event ([owed-events.md](owed-events.md)); a fire born expired owes nothing and needs nothing. |
| A full batch of short-period tasks behind a long outage | The advance holds the batch's schedule locks while it counts missed slots | **Bounded cost:** counting is about 1,000 `nextRun` calls a task at the cap, about 3 s for a batch of 100 minutely tasks, inside the advance's transaction. An admission of one of those tasks, an operator's `fires retry` included, waits on the schedule's lock until the advance commits. |
| The publisher or Temporal is down for hours | `owed`, one fire per slot ticked | On recovery each is admitted: expired past its deadline, `superseded` at or below a dispatched slot. Fires with no deadline run in the order delivered, so the first admitted supersedes the older ones. |
| The trigger is refused, its run is lost, or the function exhausts its attempts | `owed` | `fires:unresolved` warns after 15 minutes; a fire with a deadline is expired by the sweep and listed with its reason. |
| Crash after the claim statement, before the commit | `owed` | The transaction rolls back whole: no inbound, no arrival, no rotation, no `last_dispatched_for`. |
| The admission commits and its result is lost | `dispatched`, the arrival owed | The retry returns the verdict; the relay publishes the arrival. |
| Two admissions of one task at once, same fire or not | One decides after the other | The schedule's lock, and `40001` for the one whose snapshot is stale. |
| Two tasks' fires open a fresh conversation at once | One conversation, holding both | Each rotation writes the user's row unchanged (`claimNewestConversation`), whichever tabs it saw open, and a fire that keeps the newest conversation holds that row. The second fails with `40001` and decides again. |
| The chat resumes another conversation while a fire keeps the one it was on | The message where the chat is now | The admission share-locks the session it decided on. A resume committed first raises `40001`, and the fire decides again; a later one waits for the dispatch. |
| The conversation a fire keeps switches profile | The fire decided again: another chat, a fresh conversation, or `no_reachable_channel` | The admission share-locks the conversation, so a switch committed first raises `40001`. |
| A private conversation is opened while a fire keeps the newest, every tab closed | The message on the new one, which `/chat` opens | A rotation, a pipeline's start, `/new` and the Web UI's new chat write the user's row before they open one, so the fire fails with `40001` and decides again. **Residual:** a first message at an address opens one without that write, since a Direct accept has already closed the address's idle session and the write would deadlock with a rotation. Only a chat the fire can't reach on the task's profile, never used on it or active on another, can do so while the fire sees nothing but closed tabs; the message then waits on the conversation below the newest. |
| A tab a fire counted on closes while the fire is admitted | The message where a new decision puts it | A closing stream writes no row the fire read once a rotation has moved the tab, so the admission asks the registry again once it holds its rows. **Residual:** a tab that closes in the last writes before the commit is one that closed just after the message. |
| A discard or the sweep races an admission of one fire | One of the two | Each writes `WHERE status = 'owed'`. If the skip commits first, the admission's claim fails before any inbound or rotation; if the claim does, the skip returns `dispatched` and cancels nothing. |
| The task removed while its fire is `owed` | No fire | Delete and admission take the schedule's lock. Delete first: `not_found`. Admission first: the inbound and its owed arrival are committed, and the cascade removes only the fire. |
| The clock steps back | A fire past `expires_at` reads live | It is `superseded` if a later slot dispatched; otherwise it runs once, late. |
| The clock steps forward | Fires expired early; the tick's slot is ahead of real time | **Residual:** occurrences between real time and the stepped clock fire only as that one slot. |
| A one-off fired | `last_run_at` set, `enabled = false` | **Accepted residual:** "fired" is read from `last_run_at`, not a status as state-machines.md would have it. The advance sets it in the transaction that writes the fire and nothing clears it, so it cannot disagree with the fire, which the sweep prunes after 30 days; a status column would duplicate it on every row. |

#### Testing

| What | Where |
|-|-|
| Each transition's guard, the CHECKs, the cascade, pruning, the due pick | `agent/store/schedule-fires.test.ts`, `scheduled-tasks.test.ts` |
| Where a fire lands among the user's chats and tabs, one closing mid-admission included | `admit-scheduled-fire-destination.test.ts`, on PGlite |
| The admission's verdict and write order, expiry at equality, a clock stepped back and forward | `admit-scheduled-fire.test.ts` |
| Slot selection against forward enumeration across a DST gap and fold; a final slot; an unparseable schedule | `cron.test.ts`, `ticker.test.ts` |
| A skill's claim, its tombstone and a skill changed under it; two claims at once | `skills/claim-fire.test.ts`, `claim-fire.integration.test.ts` |
| Concurrent admissions, and one racing a resume, a profile switch, a new conversation, a discard and a delete | `admit-scheduled-fire.integration.test.ts`, on the real driver |

#### Decisions

1. **Piled-up slots fire once**, for the latest. `none` covers "run it however late". Fires already owed when delivery stalls are separate, and each is admitted on its own.
2. **Defaults:** a recurring task's cutoff is the next occurrence with a five-minute floor. A one-off has none unless its creator sets `grace`.
3. **`no_reachable_channel` is terminal**, even if a destination returns. A queue of undelivered fires (todo.md → Scheduling) would add a held state in its place.
4. **Recovery of a fire nothing claims is manual**; revisit with a durable failure signal if such fires recur.
5. **One scheduler for prompts and skills** ([Skills on this scheduler](#skills-on-this-scheduler-confirmed)). A common row they both point at, rather than fires keyed on either: the schedule and its fires need neither to know what they start.

Quartz, Airflow and APScheduler coalesce missed runs by default; Kubernetes, APScheduler and Temporal take a configurable deadline. A cutoff at the next occurrence is cogmo's own default.

### Skills on this scheduler `[confirmed]`

A schedule supplies dated slots and says how late one may start. A fire records one attempt to hand a slot to what the schedule starts, a prompt or a skill. Handing over ends the fire; completion belongs to the turn or the skill run.

A scheduled skill points at a `schedules` row (`skills.schedule_id`), and its fires are `schedule_fires` rows. Both kinds share the slot, the missed count and the deadline (`advance-schedule.ts`), what is too late (`owed-fire.ts`), the sweep, the operator's commands and the handover's re-arm. A skill's schedule is always `recurring` with `next_occurrence`, so a late skill fires its latest slot.

| | A prompt | A skill |
|-|-|-|
| Tick | `scheduled-task-ticker`, which also sweeps both kinds' fires | `skill-cron-ticker`; neither tick's failure holds up the other's slots |
| Time zone | The schedule's own | NULL: `USER_TIMEZONE` as it is at each tick. A changed one leaves `next_run_at` and moves every later slot |
| Event | `agent/scheduled-task.fire`, `<taskId>:<slot>` | `skills/cron.fire`, `<skillId>:<slot>` |
| Handed over by | [The admission](#admission), one short transaction that picks a chat | The claim (`skills/claim-fire.ts`), in the transaction that inserts the run under the fire's key, once its runtime is prepared. The dispatch then waits for the run, on its own skill's lane |
| [Unreadable schedule](#unreadable-schedules) | Switched off | Left due, since it belongs to a registered version and the skill can still be called |
| `fires retry` | Runs the admission | Owes the event again under a new id, since only `serve` runs a skill and the engine drops a repeated id within its retention |

**The claim** locks the skill's schedule, then its row, and decides in this order:

1. The skill's `git_sha` or run-as identity is not what the run was prepared from, or it has no schedule left: nothing is written, and the dispatch starts over on the skill as it is now.
2. The fire's row is gone, with its schedule or by pruning: no run starts, and the fire ends in a `not_scheduled` tombstone, unless another fire has the slot, whose key and row it leaves alone. The event names its row (`fireId`), so this is told apart from an event an earlier release owed, whose fire gets its row here, with no deadline.
3. The fire is skipped already: no run starts.
4. It is expired, or `superseded` at or below `last_dispatched_for`: it is skipped.
5. Otherwise it is `dispatched`, `last_dispatched_for` is raised, and the run's row is inserted.

A fire whose key holds a run never meets the claim: the run gives its result.

- **A fire that can't run** ends `dispatched` with a [skip tombstone](skills-runs.md#cron-fires-confirmed), written under the claim's locks and only if the fire isn't too late, whose `skip_reason` says why. A fire the claim, the sweep or the operator skipped has its reason on its own row and no tombstone, so one skip has one record. A dispatch that fails for good is closed the same way, as `handler_failed`.
- **A deploy** writes the schedule in place and switches it on, so the skill's fires and its highest dispatched slot stay. It moves `next_run_at` past a slot that is due but not yet ticked, which drops that slot. A deploy without a schedule deletes the row and its fires; an event still on its way then ends in a `not_scheduled` tombstone.
- **A schedule with no later occurrence** fires its final slot and is switched off. The skill stays enabled and callable.

| Crash point or race | State left | Why it is safe, or the residual |
|-|-|-|
| The dispatch dies before the claim | `owed` | The retry prepares again. A fire that passes its deadline meanwhile is expired |
| The claim commits and its result is lost | `dispatched`, the run in flight | One transaction holds both, so the retry finds the run under the key |
| Two attempts claim one fire | One run | The second waits for the schedule's lock and fails with `40001` on the raised `last_dispatched_for`; its retry finds the run |
| A deploy or a disable commits before the claim | `owed` | One the claim's snapshot missed fails its lock with `40001`; step 1 then starts the dispatch over |
| A disable is open while the tick picks | The schedule still due | The tick locks both rows and passes over a locked one, so the slot is there if the skill is enabled again |
| A closing skip races a claim | A run or a tombstone | Both take the schedule's lock first. The later one fails with `40001` and finds the other's row under the key |
| A schedule is dropped and declared again, and the clock is set back over a slot that ran | A second fire of the slot, `owed` | **Residual:** the key gives the first one's result, so nothing runs twice. `fires:unresolved` warns until the sweep expires the fire or `fires discard` does |
| A discard or the sweep races the claim | One of the two | Each writes `WHERE status = 'owed'`; the later one fails with `40001` and reads the other |
| The dispatch and its closing activity both fail | `owed`, no run | The sweep expires it; until then `fires:unresolved` warns and `fires retry` runs it |

A second fire of a slot after a pausing failure is still to build ([skills-runs.md → A second fire](skills-runs.md#a-second-fire-proposed)).

### Idempotency, drift, catch-up

| Concern | Approach |
|-|-|
| Idempotency | The event's id, the fire's key and the inbound's key are one: `${taskId}:${scheduledFor}`. The advance owes the event in its transaction, so a commit whose activity result is lost keeps its fire, and the next tick finds the row advanced |
| Drift | The next occurrence is searched from the tick's `now` in the task's timezone. Occurrences are the cron's own instants, so a late tick shifts none |
| Catch-up on outage | [Lateness](#lateness) |
| Editing a row by hand | Set `next_run_at` with `cron` or `timezone`. The tick takes the stored `next_run_at` as a real occurrence, so a stale one fires once at the old time, or late when the new time is earlier. No command or tool edits a row |
