# Scheduling & Orchestration

## Decision: Temporal (Self-Hosted) `[confirmed]`

Every turn, event-driven function and cron runs on Temporal, in one namespace on a self-hosted server. The process dials out to that server, so orchestration needs no inbound port. A flow layer cogmo owns (`src/temporal/flow/`) adds declarative triggers, per-key concurrency, debounce, cancellation and cron on top. This doc covers when work runs and how agents schedule their own. The engine choice, the flow layer and the step model are in [orchestration-temporal.md](orchestration-temporal.md); what a crash costs a turn is in [crash-recovery.md](crash-recovery.md).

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

### Why not a Temporal Schedule per task

A Schedule can be created at runtime, but it would hold the task's state outside Postgres: the task list, its cap, the fire's lateness and its supersession would each need a second system kept in step with the row. So tasks are rows, and one static Schedule runs the ticker that dispatches them.

### Pattern: DB-backed registry + 1-min ticker + fan-out

```
scheduled_tasks (
  id              UUID v7 PK,
  user_id         UUID NOT NULL FK → users,
  profile_id      UUID NOT NULL FK → profiles,
  kind            schedule_kind NOT NULL,        -- pgEnum: 'recurring' | 'one_off'
  cron            TEXT,                          -- nullable: only for kind='recurring'
  timezone        TEXT NOT NULL,                 -- IANA tz, e.g. "Europe/London"
  prompt          TEXT NOT NULL,                 -- replayed as user-role message into agent loop
  next_run_at     TIMESTAMPTZ NOT NULL,
  last_run_at     TIMESTAMPTZ,
  enabled         BOOLEAN NOT NULL,
  lateness        JSONB NOT NULL,                -- LatenessSchema, the fire's deadline policy (Fires → Lateness)
  last_dispatched_for TIMESTAMPTZ,               -- nullable: the highest slot dispatched (Fires)
  source          schedule_source NOT NULL,      -- pgEnum: 'agent' | 'wizard' | 'manual'
  idempotency_key TEXT UNIQUE,                   -- caller-supplied deterministic-per-request token: the tool call's, from its ToolCallContext, or the unreadable-schedule message's; null for a caller that passes none, which Postgres's NULL-not-equal unique semantics let coexist. A duplicate schedule fires on every tick from then on, so this is the tool whose crash window matters most — see design/crash-recovery.md → Per-tool idempotency.
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

```typescript
// Ticker: a cron function, one per deployment. Its Temporal Schedule runs the
// workflow every minute with overlap SKIP (orchestration-temporal.md → Surface).
const scheduledTaskTickerFunction = defineFunction({
  id: "scheduled-task-ticker",
  workflowType: "scheduledTaskTickerWorkflow",
  cron: { schedule: "* * * * *", paused: false },
});

// Activity: lock the due rows (FOR UPDATE SKIP LOCKED, LIMIT 100), and for
// each write the fire of its slot, advance it via croner, and owe its
// `agent/scheduled-task.fire`, id `${taskId}:${scheduledFor}`, all in one
// transaction (owed-events.md); then wake the relay, which publishes them,
// and sweep the fires in a second transaction (Fires).
async function advanceDueScheduledTasks(deps): Promise<{ picked: number }> { /* … */ }

// Workflow: one attempt at the advance. The fires are owed by its commit.
export async function scheduledTaskTickerWorkflow(_args: CronArgs) {
  return advanceDueScheduledTasks();
}
```

```typescript
// Fire function (Fires → The fire function): a lane of one per task, whose one
// activity runs the fire's admission (Fires → Admission). The admission
// commits the synthetic inbound with its owed `inbound/arrived`; the turn
// re-enters the agent loop from there. The inbound states the slot so the
// model can say "this was meant for 09:00, now 10:30".
const scheduledTaskFireFunction = defineFunction({
  id: "scheduled-task-fire",
  trigger: "agent/scheduled-task.fire",
  workflowType: "scheduledTaskFireWorkflow",
  concurrency: { key: (data) => data.taskId, limit: 1 },
});

export async function scheduledTaskFireWorkflow(event) {
  return admitScheduledFire(event.data); // 1 minute, three attempts
}
```

Why not a sleeping workflow per row: a recurring task needs a self-restarting workflow, and every edit or delete has to signal it. Why not `pg_cron`: SQL-only, can't re-enter the agent loop, requires superuser. Why not `pg_boss` / `BullMQ`: a second queue duplicates the durability Temporal gives.

The fan-out shape is the "Fan-out cron" pattern above: per-row failures don't block siblings, and each fire gets its own retry budget.

### One-offs

A one-off is a `scheduled_tasks` row with `kind = 'one_off'`: the tick fires its slot and disables it. No fire is sent outside the table. Every `agent/scheduled-task.fire` comes from the tick.

### Agent tool surface

```typescript
schedule_task({
  schedule:
    | { kind: "recurring", cron: string, lateness?: Lateness }               // default { kind: "next_occurrence" }
    | { kind: "one_off", runAt: string, lateness?: Exclude<Lateness, { kind: "next_occurrence" }> },  // default { kind: "none" }
  prompt: string,
  timezone?: string,
}) → Result<{ id, nextRunAt }, SchedulingError>
list_tasks() → Array<{ id, kind, cron, timezone, prompt, nextRunAt, enabled }>
remove_task({ id }) → Result<void, SchedulingError>
```

Both leave out the tasks of a [private profile](agents.md#private-profiles-confirmed) other than the caller's; `/schedules`, which only the user reads, shows them all, up to its display cap; the web UI's System page lists them, with their ids and no cap.

Each `schedule` branch is strict: an unknown field, `catchupMissed` included, is refused, as is a `grace` outside 300 to 31,536,000 whole seconds (`invalid_grace` from the service for a caller past the tool's schema). Cron strings are validated with `croner` (zero-dep, `Intl.DateTimeFormat`-backed for IANA tz). The handler restricts to standard 5-field cron (rejecting croner's optional 6-field-with-seconds form so "minutes" stays the smallest unit) and enforces a per-user task cap (200, `DEFAULT_SCHEDULED_TASK_CAP`). Validation errors are structured (`unsupported_field_count` / `invalid_timezone` / `malformed` / `interval_too_short` / `no_next_occurrence`) so the LLM can self-correct from the `tool_result` — the openclaw#9283 cautionary tale shows unstructured cron errors cause infinite retry loops.

DST contract (verified empirically in `src/agent/scheduling/cron.test.ts`):
- **Spring forward**: a cron targeting a missing local time fires at the first valid instant after the gap, as Vixie cron does. "Every day at 01:00 local" in `Europe/London` fires once at 02:00 BST on the DST-start day (= 01:00 UTC), and 02:30 in `Australia/Sydney`'s 02:00 → 03:00 gap fires at 03:00, then normal cadence resumes. Preserves "fires daily" semantics across the transition.
- **Fall back**: a cron targeting a repeated local hour fires once at the first occurrence and skips the second. "Every day at 01:00 local" fires at 01:00 BST, not again at 01:00 GMT the same day.

### Synthetic conversation turn

When a fire event lands, the fire function's admission dispatches the synthetic inbound, then re-enters the standard inbound pipeline via `inbound/arrived`. The agent loop is the composer for every user-facing surface — scheduled fires use it for the same reason inbounds do.

**Dispatch decision: the conversation a chat is on, or a fresh one.** `[confirmed]`

The user's reachable chats for `(userId, profileId)` come from `findReachableChannelsForUserProfile`, which leaves out group chats, and Web UI tabs unless nothing else reaches the user ([sessions.md → Reachability Lookups](transport/sessions.md#reachability-lookups)). With none, the fire is skipped as `no_reachable_channel`. A tab counts only while its stream is open, which the admission asks the serve process's `WebStreamRegistry`: a closed one can still have an active session, from a rotation or a crash, but shows nothing. Of the chats someone reads (`hasReader`; all of them when nobody reads any) that are on a conversation now, one decides: the chat active last. When all the user has is closed tabs, the user's newest private conversation decides in their place, since `/chat` opens it; if it runs another profile, there is none. Activity is the later of the session's opening and the conversation's last message or scheduled skill's result, as the idle check on an inbound measures quiet ([sessions.md → What is a Session](transport/sessions.md#what-is-a-session)), so a chat that has just resumed an old conversation is active on it.

1. **Active within `idleTimeoutMs`, or on a conversation with no message yet → reuse.** Persist a synthetic `inbound_messages` row on that chat's conversation with `source='scheduled'` and `channel_session_id=NULL`. The agent composes the reminder; `DeliveryRouter` delivers to every chat on the conversation. No chat moves.
2. **Idle, or no such chat → rotate.** Create a fresh conversation, `moveSession` each of those chats onto it, closed tabs left out (preserving each one's prior `receive` mode; a reply still owed to the chat [follows it](transport/sessions.md#replies-follow-a-move-confirmed)), and persist the synthetic inbound there. Same shape as `/new` + first inbound, just triggered by a clock event instead of a user command.

Judging the chats, not the newest conversation, gives both guarantees. The fire is posted only where the user sees it, on a conversation a chat is on or the one `/chat` opens, and a rotation moves no chat in mid-dialogue, since the chat active last is itself idle.

Two chats on different conversations: the fire goes to the one active last and leaves the other alone, even when both are active. The user sees it where they are, once, and neither dialogue is interrupted. When both are idle, both move onto the fresh conversation, so the fire reaches each.

Residual: a process that can't see a tab's stream takes it for closed. That is `cogmo schedules fires retry`, and a serve process whose tabs haven't reconnected yet. The message then lands on the newest conversation or a fresh one, which `/chat` opens on its next load, not in the open tab. And `/chat` opens one conversation, so of two fires on different profiles with every tab closed, the user sees the later one there.

**Synthetic inbound shape.** `inbound_messages.source` is an enum (`'user' | 'scheduled' | 'pipeline'`) that records the origin. Scheduled rows carry `channel_session_id IS NULL` (no originating session) and an `idempotency_key TEXT NOT NULL` (`${taskId}:${scheduledFor}`); user rows are the reverse. A check constraint enforces the link for every non-user source and a partial unique index on `idempotency_key` rejects duplicate inserts. The content carries the stored prompt, the scheduled-for timestamp and, when the tick coalesced earlier slots into it, their count ("at least 1000" at the cap), so the model can render "this was meant for 09:00, it's now 10:30" without an extra system-prompt round-trip.

**Dispatch idempotency.** `[confirmed]` The fire's row is the guard ([Fires](#fires-confirmed)): the admission claims it in the transaction that rotates and persists the inbound, and a retry that lands after the commit reads the claim and returns the committed inbound's `(conversationId, inboundId)` without writing. The partial unique index on `idempotency_key` is the database-level safety net.

**Routing for scheduled turns.** A turn whose `batch_source` is `scheduled` or `pipeline` routes as `broadcast` (`turnRouting`, `agent/handle-message/inbound-batch.ts`). The router (`resolveSessions`, `transport/delivery-router.ts`) skips source routing in this mode and delivers to every reachable session on the conversation — source routing would find nothing for a synthetic inbound with no originating session. The `receive: 'all'` overlay for private conversations still applies, so Web UI tabs watching the conversation receive the response too. `broadcast` is rejected on `isPrivate=false` conversations to prevent leaking proactive context into group threads; scheduled fires only target private conversations.

**Authority for scheduled turns** `[confirmed]`. `source='scheduled'` also limits what the turn's tools may do ([agents.md → Turn Authority](agents.md#turn-authority-confirmed)). The limit comes from the turn's `batch_source`, not from who created the task: a wizard or CLI task's fire reads content no more trusted than an agent-created one's.

### Fires `[confirmed]`

**Unit.** A fire: one slot of one task, a `scheduled_task_fires` row keyed `(task_id, scheduled_for)`. The tick writes it, one admission claims it, and every delivery of its event, duplicate, late or out of order, reads what the first one committed.

```
scheduled_task_fires (
  id            UUID v7 PK,
  task_id       UUID NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
  scheduled_for TIMESTAMPTZ NOT NULL,             -- the slot, a UTC instant
  missed_slots  INT NOT NULL,                     -- earlier slots coalesced into this one, capped at 1,000
  status        scheduled_task_fire_status NOT NULL,  -- pgEnum: owed | dispatched | skipped
  expires_at    TIMESTAMPTZ,                      -- nullable: null = no cutoff
  skip_reason   scheduled_task_fire_skip_reason,  -- pgEnum: expired | superseded | no_reachable_channel | discarded; set iff status = 'skipped' (CHECK)
  resolved_at   TIMESTAMPTZ,                      -- nullable: set iff status <> 'owed' (CHECK)
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (task_id, scheduled_for)                 -- written through ON CONFLICT DO UPDATE with a no-op SET
)
INDEX scheduled_task_fires_owed_idx ON (created_at) WHERE status = 'owed'

scheduled_tasks
  lateness            JSONB NOT NULL,   -- LatenessSchema: { kind: 'next_occurrence' } | { kind: 'grace', seconds } | { kind: 'none' }
  last_dispatched_for TIMESTAMPTZ,      -- nullable: the highest slot dispatched; null = none yet
  CHECK chk_scheduled_tasks_lateness: kind = 'recurring' OR lateness->>'kind' <> 'next_occurrence'
```

- **Owner:** `agent/store/`. A skipped fire's one datum is its reason, so the fire's per-state data stays single columns under CHECKs, the exception `skill_cron_fires` is designed to take too (S12, not built).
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

The column holds only what `LatenessSchema` parses: the migration writes two of its shapes and the service validates a `grace` before writing, so a value written by hand outside it (a `grace` under 300 seconds, which the CHECK admits) fails the store's decoder on every tick that locks the task.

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

1. Lock the task row `FOR UPDATE`, the transaction's first statement, and read the fire. No task or no fire: `not_found`, nothing written (the task was removed, or the fire pruned). The inbound's idempotency key is the fire's own, `${taskId}:${scheduled_for}` from its row, however the event spelled the slot.
2. The fire is not `owed`: return its committed verdict.
3. Resolve the destination ([Synthetic conversation turn](#synthetic-conversation-turn)): the conversation of the chat active last, when that chat is not idle; otherwise every reachable channel, rotated onto a fresh conversation. A scheduled skill's result goes where this rule says, by the same code (`destination.ts`, [skills.md → Scheduled results](skills.md#scheduled-results-confirmed)).
4. Sample `now` from the injected clock, after the lock wait and the reads and again on a `40001` retry, and decide; the first match wins: expired; `last_dispatched_for >= scheduled_for`, `superseded`, under every lateness; no destination, `no_reachable_channel`; otherwise `dispatched`. The rows a dispatch was decided on are then held until it commits: for a conversation the fire keeps, that row and its chat's session or, with every tab closed, the user's row (`lockNewestConversation`), all `FOR SHARE`; for a rotation, the user's row, by a no-op write (`claimNewestConversation`), before it moves any session. If a tab the decision counted has closed by then, the transaction ends with nothing written but that no-op, and the admission starts again.
5. Write: for `dispatched`, the task's `last_dispatched_for` (the fire's slot, above every one dispatched before it), the fire's claim (`WHERE status = 'owed'`), the rotation, the inbound, and the `inbound/arrived` owed event (`inbound-arrived-<inboundId>`), in that order; for a skip, the fire alone.

It returns `dispatched { conversationId, inboundId } | skipped { reason } | not_found`, each a committed fact that a retry returns again. A database error is thrown for the activity's retry. The command reports a `40001` that outlasted the transactor's three attempts as `contended`, naming it on stderr and exiting 1 as any failed command does: nothing was written and the retry is safe to repeat.

- **One dispatch per slot, and none below a dispatched one, is enforced by rows.** Every admission of a task holds its row lock, and a dispatch writes the task row. An admission whose snapshot is stale fails with `40001` on the task, or at the fire's conditional write, and decides again.
- **The destination holds until the commit.** Both a kept conversation (step 4) and a rotation write or lock the rows they were decided on, so a change committed first fails the admission with `40001` and it is decided again. A chat that leaves after the commit, or a tab that closes as it happens, can still leave a fire `dispatched` onto a conversation nobody watches; the turn's routing delivers to the sessions that exist.
- **`no_reachable_channel` is terminal**, though the condition can clear: nothing re-admits a fire when a destination returns, and a recurring task's next slot replaces it.
- **A task disabled after the tick still fires:** disabling stops new slots, not work already owed.

#### Transitions

| Transition | By | Guard | Writes |
|-|-|-|-|
| insert → `owed` | the tick's advance transaction | the due task, locked `FOR UPDATE SKIP LOCKED`; a one-off with `last_run_at` set, or a task whose `next_run_at` is not after its `last_run_at`, is never due; the keyed insert, whose insert arm alone owes the event, so a retried advance owes nothing twice | the fire of the latest slot, with `missed_slots` and `expires_at`; the task's `last_run_at`; `next_run_at` moved to the next occurrence after `now`, or for a one-off or a final slot `enabled = false` with `next_run_at` set to the fired slot; the owed event |
| insert → `skipped: expired` | the same | the slot is expired at the tick's `now` | the same, without the event |
| `owed` → `dispatched` | the admission | step 5's claim, under the task lock | step 5 |
| `owed` → `skipped` | the admission (`expired`, `superseded`, `no_reachable_channel`); the sweep (`expired`); the operator's discard (`discarded`) | `status = 'owed'`; in the sweep also expired | `skip_reason`, `resolved_at` |

`dispatched` and `skipped` are terminal. Under REPEATABLE READ, a change to the fire committed after the writer's snapshot raises `40001` on its conditional write, and the transactor re-runs the admission, which then reads the committed verdict. A conditional write that matches no row otherwise is an invariant violation and throws.

- **Enabling** is refused for a one-off that has fired (`last_run_at` set) as `schedule_already_fired`, by its conditional write, and for a recurring task that fired its final slot as `schedule_exhausted` ([The final slot](#lateness)), read from the row in the same transaction; each is a `TransportError` the caller renders. A second run is a new task.
- **The sweep** is the tick activity's second transaction, after the advance commits: at most 100 expired `owed` fires, `FOR UPDATE SKIP LOCKED`, then the pruning. It locks fires only, as the discard does.
- **Lock order:** task, then fire, in the advance, the admission and a task delete's cascade. An admission takes the rows it holds between the two: the user's, then the conversation's, then sessions; a rotation's sessions come after the fire. Every opener that writes the user's row does so before it touches a session.

#### Unresolved fires

A fire nothing claims stays `owed`: its trigger was refused or lost, or the function failed through its attempts. Nothing re-drives it but a [handover to another Temporal](temporal-rebuild.md#the-steps), which records the event again for every fire still `owed`; otherwise the operator does:

- `cogmo schedules fires list` shows `owed` fires with their age, and the fires skipped in the last 24 hours with their reasons, so a short-period fire that failed and expired inside the warning's threshold is still seen.
- `cogmo schedules fires retry <id>` calls the admission. An expired fire is resolved `expired` and reported, not run. A dispatched one's arrival is published by `serve`'s relay.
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
| A full batch of short-period tasks behind a long outage | The advance holds the batch's task locks while it counts missed slots | **Bounded cost:** counting is about 1,000 `nextRun` calls a task at the cap, about 3 s for a batch of 100 minutely tasks, inside the advance's transaction. An admission of one of those tasks, an operator's `fires retry` included, waits on the task lock until the advance commits. |
| The publisher or Temporal is down for hours | `owed`, one fire per slot ticked | On recovery each is admitted: expired past its deadline, `superseded` at or below a dispatched slot. Fires with no deadline run in the order delivered, so the first admitted supersedes the older ones. |
| The trigger is refused, its run is lost, or the function exhausts its attempts | `owed` | `fires:unresolved` warns after 15 minutes; a fire with a deadline is expired by the sweep and listed with its reason. |
| Crash after the claim statement, before the commit | `owed` | The transaction rolls back whole: no inbound, no arrival, no rotation, no `last_dispatched_for`. |
| The admission commits and its result is lost | `dispatched`, the arrival owed | The retry returns the verdict; the relay publishes the arrival. |
| Two admissions of one task at once, same fire or not | One decides after the other | The task lock, and `40001` for the one whose snapshot is stale. |
| Two tasks' fires open a fresh conversation at once | One conversation, holding both | Each rotation writes the user's row unchanged (`claimNewestConversation`), whichever tabs it saw open, and a fire that keeps the newest conversation holds that row. The second fails with `40001` and decides again. |
| The chat resumes another conversation while a fire keeps the one it was on | The message where the chat is now | The admission share-locks the session it decided on. A resume committed first raises `40001`, and the fire decides again; a later one waits for the dispatch. |
| The conversation a fire keeps switches profile | The fire decided again: another chat, a fresh conversation, or `no_reachable_channel` | The admission share-locks the conversation, so a switch committed first raises `40001`. |
| A private conversation is opened while a fire keeps the newest, every tab closed | The message on the new one, which `/chat` opens | A rotation, a pipeline's start, `/new` and the Web UI's new chat write the user's row before they open one, so the fire fails with `40001` and decides again. **Residual:** a first message at an address opens one without that write, since a Direct accept has already closed the address's idle session and the write would deadlock with a rotation. Only a chat the fire can't reach on the task's profile, never used on it or active on another, can do so while the fire sees nothing but closed tabs; the message then waits on the conversation below the newest. |
| A tab a fire counted on closes while the fire is admitted | The message where a new decision puts it | A closing stream writes no row the fire read once a rotation has moved the tab, so the admission asks the registry again once it holds its rows. **Residual:** a tab that closes in the last writes before the commit is one that closed just after the message. |
| A discard or the sweep races an admission of one fire | One of the two | Each writes `WHERE status = 'owed'`. If the skip commits first, the admission's claim fails before any inbound or rotation; if the claim does, the skip returns `dispatched` and cancels nothing. |
| The task removed while its fire is `owed` | No fire | Delete and admission take the task lock. Delete first: `not_found`. Admission first: the inbound and its owed arrival are committed, and the cascade removes only the fire. |
| The clock steps back | A fire past `expires_at` reads live | It is `superseded` if a later slot dispatched; otherwise it runs once, late. |
| The clock steps forward | Fires expired early; the tick's slot is ahead of real time | **Residual:** occurrences between real time and the stepped clock fire only as that one slot. |
| A one-off fired | `last_run_at` set, `enabled = false` | **Accepted residual:** "fired" is read from `last_run_at`, not a status as state-machines.md would have it. The advance sets it in the transaction that writes the fire and nothing clears it, so it cannot disagree with the fire, which the sweep prunes after 30 days; a status column would duplicate it on every row. |

#### Rollout

The slices land on the train before the major is released. Slice 1 moves `scheduled-task-fire` to Temporal, the plan's slice 2 for it ([orchestration-temporal.md](orchestration-temporal.md#migration-record-confirmed)). In each, the tick, the event's schema, the owed-event parser and the fire function change together.

| Slice | Content |
|-|-|
| 1 | The table and enum, `last_dispatched_for`, the two-field event; the tick's insert and sweep; the admission, with the arrival owed; the due pick's and the enable's one-off guards, with a migration that disables one-offs already fired; a missing successor or an unparseable schedule handled per task, so neither fails the batch; `fires:unresolved`; `cogmo schedules fires`. `scheduled_task_fires` joins [data-model.md](data-model.md) and store-pattern.md's table. Every fire has a null `expires_at` and `missed_slots` 0: the tick fires the slot at the cursor, as before. A recurring task with no occurrence after `now` fires the slot at its cursor and stays enabled with the cursor at its next due occurrence, so each remaining slot fires, one a tick, and the task is disabled with the last. A `catchup_missed` task skips the supersession check and writes `last_dispatched_for` as the greater of the two slots. |
| 2 | Lateness. A migration fills `lateness` from the existing columns (recurring `next_occurrence`; one-offs and `catchup_missed` rows `none`), leaves every cursor as it is, and drops `catchup_missed`. The tick fires the latest slot with `missed_slots` and `expires_at`; `schedule_task` takes `lateness`. |
| 3 | With S12: the lateness rule on `skill_cron_fires` ([skills.md → Cron fires](skills.md#cron-fires-proposed)). |

**Breaking in slice 2:** `schedule_task` refuses `catchupMissed`, and a migrated catch-up task with a backlog fires its latest slot once on the first tick, not one slot a tick.

**No legacy fire trigger is imported on a supported upgrade.** The supported upgrade is from the last Inngest release to the major: the train's intermediate commits are never deployed, so no event of an earlier slice's shape is in flight when a later one lands. A fire the last Inngest release had sent is the cutover's listed loss ([Cutover residuals](orchestration-temporal.md#cutover-residuals)), `owed_events` ships empty, and no Inngest run's memoized step resumes in the major. A slot that release fired is never fired again: a recurring task's cursor is past it, and a fired one-off is disabled by slice 1's migration and never due.

#### Testing

| Tier | Covers |
|-|-|
| Store, PGlite | The keyed insert returns one row and reports its insert arm; each transition matches no row from another state; the CHECKs; the cascade; pruning leaves `owed` fires and stops at its limit; the due pick and the enable refuse a fired one-off. |
| `admitScheduledFire`, real stores on PGlite | Where a fire lands among the user's chats and tabs, one closing mid-admission included. |
| `admitScheduledFire`, fake deps and clock | Red first, against the existing interface: a fire skipped `no_reachable_channel` is dispatched by a second delivery once a channel is reachable; a fire of a removed task dispatches; a fire delivered after a newer one dispatched runs. Then: the verdict order, expiry at equality; the clock sampled after the reads; the write order; a resolved fire and a missing one write nothing; expiry across a clock stepped back and forward. |
| Tick, fake deps | Fire and event roll back with the advance; the latest slot and `missed_slots` within `[next_run_at, now]`, checked against forward enumeration for fixed-time and interval expressions, across a DST gap and fold; `expires_at` per policy; a slot born expired owes nothing and still advances; a final slot fires and disables one task while the rest advance (red first: it rolls the batch back); an unparseable schedule, which writes its owner one message; the sweep. |
| Fire function and CLI | A failing activity leaves the fire `owed`; no event is sent; the publisher failing after the commit leaves the arrival owed; retry and discard against each fire state. The workflow's history joins `replay.test.ts`. |
| Integration, real driver | Two concurrent admissions of one fire, of two fires of one task, and of two tasks' fires with every tab closed or the only one closing between them; a resume, a profile switch and a new private conversation racing an admission; a first message that doesn't wait for a rotation; a discard racing an admission, and a delete racing one, both orders; each loser's `40001` or empty write as specified. |

#### Decisions

1. **`catchup_missed` is dropped.** Breaking: slots that pile up behind the tick's cursor produce one fire per task, for the latest, not one per missed slot; `none` covers "run it however late". Fires already owed when delivery stalls are separate fires and each is admitted on its own.
2. **The defaults:** a recurring cutoff at the next occurrence with a five-minute floor, and no cutoff for a one-off unless its creator sets `grace`.
3. **`no_reachable_channel` is terminal**, even if a destination returns. A queue of undelivered fires (todo.md → Scheduling) would add a held state in its place.
4. **Recovery of a fire nothing claims is manual**, through `fires:unresolved` and `cogmo schedules fires`; revisit with a durable failure signal if such fires recur.
5. **Skills take the lateness rule only;** their fire's recovery is S12's.

### Idempotency, drift, catch-up

| Concern | Approach |
|-|-|
| Idempotency | `[confirmed]` Event `id = ${taskId}:${scheduledFor}`, the fire's key ([Fires](#fires-confirmed)): the slot is the latest occurrence in `[next_run_at, now]` the tick fired. The advance records the fire as an owed event in its transaction ([owed-events.md](owed-events.md)), so a commit whose activity result is lost keeps its fire. The advance has one attempt; the next tick finds the row advanced and records nothing, and a republish carries the same key. |
| Drift | The next occurrence is searched from the tick's `now` (`planRow`, `src/agent/scheduling/ticker.ts`), in the task's timezone. Occurrences are the cron's own instants, so a late tick shifts none. |
| Catch-up on outage | `[confirmed]` Missed slots coalesce: after downtime the tick fires the latest occurrence at or before `now` once, and counts the earlier ones as `missed_slots`. The synthetic inbound states the slot and the count, so the model can be self-aware. Whether a late fire still runs is the task's `lateness` ([Fires → Lateness](#lateness)). |
| Multi-user from day 1 | `[confirmed]` `user_id NOT NULL`; `Service` is scoped to the task's user just like for an inbound turn. The event carries `taskId` and `scheduledFor`; the admission reads the rest from the task. |
| Schema evolution | Append-only column policy; `next_run_at` is recomputed from `cron` on every fire, so editing the row mid-flight is safe. |

### Industry precedents

ChatGPT Tasks (Jan 2025), Hermes Agent's `cron_create`, AnythingLLM scheduled agents, and Temporal's "ambient agents" all converge on the cron-as-tool pattern with an executor that replays a stored prompt under the user's identity. The `request_heartbeat=true` pattern from Letta/MemGPT is the in-loop continuation primitive; it complements rather than replaces durable cron.

Schedulers separate three choices for a late run. Coalescing: Quartz's default for a cron trigger fires once, now; Airflow's `catchup` is off by default and runs the most recent interval; APScheduler coalesces by default (3.x `coalesce`, 4.x `CoalescePolicy.latest`); a systemd timer with `Persistent=true` activates once. A deadline: Kubernetes `startingDeadlineSeconds` is unset by default; APScheduler's `misfire_grace_time` is one second in 3.x and `None` in 4.x; Temporal's catchup window is one year. Overlap is a third, separate setting (Kubernetes `concurrencyPolicy`, Temporal's overlap policy). Coalescing with a configurable grace is the common shape; a cutoff at the next occurrence is Cogmo's own default.

## Why Not Other Options `[confirmed]`

[orchestration-temporal.md → Engine choice](orchestration-temporal.md#engine-choice-confirmed) compares the engines, and [decisions.md](decisions.md) lists what was eliminated and why.
