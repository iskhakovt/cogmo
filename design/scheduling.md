# Scheduling & Orchestration

## Decision: Inngest (Self-Hosted) `[confirmed]`

Event-driven durable execution platform. Handles queues, scheduling, durable workflows, human-in-the-loop, and observability in one tool.

| Attribute | Detail |
|-|-|
| Package | `inngest` (npm SDK) |
| Server | `inngest-cli` (single Go binary, self-hosted) |
| License | SDK: Apache 2.0, Server: SSPL (fine for personal use) |
| Architecture | Event-driven — send events, functions trigger. Connect mode uses persistent WebSocket (no inbound ports needed) |
| Durability | Each `step.run()` checkpoints. Crash between steps → resume from last completed step |
| Dependencies | PostgreSQL + Redis (or SQLite + in-memory for dev) |
| Performance | Connect + Checkpointing: ~2ms per step transition |
| Dashboard | Built-in observability UI with step-level traces |

## Why Inngest

Inngest is purpose-built for durable, event-driven workflows. It provides everything an agent runtime needs in a single tool:

| Feature | What Inngest provides |
|-|-|
| Durable execution | Each `step.run()` checkpoints — crash between steps resumes from last completed step |
| Event-driven | Core design — send events, functions trigger automatically |
| Human-in-the-loop | `step.waitForEvent()` suspends with zero resources while waiting |
| Observability | Built-in dashboard with step-level traces |
| AI features | `step.ai.infer()`, AgentKit for multi-agent |
| Cron/scheduling | Native cron triggers on any function |
| Queues/concurrency | Built-in concurrency control and rate limiting |

## Core Patterns `[proposed]`

### Message handling (event-driven pipeline)

```typescript
const handleMessage = inngest.createFunction(
  { id: "handle-message", triggers: [{ event: "inbound/ready" }] },
  async ({ event, step }) => {
    const context = await step.run("load-context", () =>
      loadConversation(event.data.conversationId)
    );

    const memories = await step.run("recall-memories", () =>
      hindsight.recall(event.data.text)
    );

    // Agentic loop — each Claude call is a durable step
    let messages = context.messages;
    let i = 0;
    while (true) {
      const response = await step.run(`claude-${i}`, () =>
        claude.messages.create({ model: "claude-sonnet-4-20250514", messages, tools })
      );

      if (response.stop_reason === "end_turn") {
        await step.run("respond", () => sendToUser(response));
        break;
      }

      const results = await step.run(`tools-${i}`, () =>
        executeTools(response.content)
      );
      messages.push(...results);
      i++;
    }

    await step.run("save", () => saveConversation(messages));
  }
);
```

### Scheduled jobs (cron)

```typescript
const morningBriefing = inngest.createFunction(
  { id: "morning-briefing", triggers: [{ cron: "30 7 * * *" }] },
  async ({ step }) => {
    const summary = await step.run("generate", () => generateBriefing());
    await step.run("send", () => sendToTelegram(summary));
  }
);
```

### Post-conversation extraction (delayed)

```typescript
const extractMemories = inngest.createFunction(
  { id: "extract-memories", triggers: [{ event: "conversation/idle" }] },
  async ({ event, step }) => {
    // Wait 5 min after idle detected (debounce)
    await step.sleep("wait-for-silence", "5m");

    const transcript = await step.run("load", () =>
      loadMessages(event.data.conversationId)
    );

    const facts = await step.run("extract", () =>
      extractFacts(transcript)
    );

    await step.run("retain", () => retainAll(facts));
  }
);
```

### Human-in-the-loop (approval)

```typescript
const reviewSkill = inngest.createFunction(
  { id: "review-skill", triggers: [{ event: "skill/created" }] },
  async ({ event, step }) => {
    await step.run("notify", () =>
      sendToTelegram(`New skill: ${event.data.name}. Approve?`)
    );

    const approval = await step.waitForEvent("skill/reviewed", {
      match: "data.skillId",
      timeout: "24h",
    });

    if (approval?.data.approved) {
      await step.run("activate", () => activateSkill(event.data.skillId));
    }
  }
);
```

### Long-running Claude Code tasks (async)

```typescript
const codingTask = inngest.createFunction(
  { id: "coding-task", triggers: [{ event: "coding-task/requested" }] },
  async ({ event, step }) => {
    await step.run("prepare", () =>
      createWorktree(event.data.branch)
    );

    await step.run("spawn", () =>
      spawnClaudeSession(event.data.prompt, event.data.worktreePath)
    );

    // Claude session runs independently — wait for completion event
    const result = await step.waitForEvent("coding-task/completed", {
      match: "data.taskId",
      timeout: "2h",
    });

    if (result?.data.success) {
      await step.run("review", () => reviewDiff(event.data.branch));
    }

    await step.run("cleanup", () => cleanupWorktree(event.data.branch));
  }
);
```

### Fan-out cron (per-item retry lanes) `[confirmed]`

For crons that touch N independent items (sweep N repos, reconcile N user accounts), fan out via `step.sendEvent` to a per-item handler instead of a serial loop. Each per-item run gets its own retry budget and lane in the dashboard, and per-item failures don't block siblings.

```typescript
// Cron emits one event per repo
const sweepCron = inngest.createFunction(
  { id: "sweep-cron", retries: 2, triggers: [{ cron: "0 4 * * 0" }] },
  async ({ step }) => {
    const repos = await step.run("list-repos", () => listRepos());
    if (repos.length === 0) return { repos: 0 };
    await step.sendEvent("fan-out",
      repos.map((r) => sweepRepoEvent.create({ repoId: r.id })));
    return { repos: repos.length };
  },
);

// Per-repo handler with its own concurrency cap + default retries
const perRepo = inngest.createFunction(
  { id: "sweep-repo", concurrency: { limit: 2 }, triggers: [sweepRepoEvent] },
  async ({ event, step }) => {
    // ... per-repo work, each item in its own step.run ...
  },
);
```

Concrete example, on Temporal ([orchestration-temporal.md](orchestration-temporal.md)): `src/agent/coding/cleanup-orphan-run-branches.ts` sweeps `cogmo/run/*` refs from GitHub. The weekly cron workflow lists repos and emits one `coding/run-branch-sweep/repo` per repo through the `emit` activity, each id `<cron trigger id>:<functionId>:fan-out-<repoId>`; the per-repo function runs on one lane with limit 2. Its workflow plans the sweep in one activity (`listMatchingRefs` via `octokit.paginate`, joined with `coding_tasks`) and runs each `git.deleteRef` in an activity of its own, at most 500 a run, oldest first, so a single 5xx doesn't redo successful deletes, and a delete out of attempts is counted and passed over. A missing identity or a 4xx fails a plan or a delete at once; a network failure, a 5xx or a rate limit is retried.

### Don't return secrets through `step.run` `[confirmed]`

Inngest persists every `step.run` return value into its internal state store (necessary for replay-correctness). A step body that decrypts a secret and returns it leaks the plaintext into Inngest's database and logs.

Pattern: load secrets **outside** `step.run`. Either at function-load time (top-level await), or inline before the step that consumes them. Inside step bodies you can decrypt + use a secret freely — just don't return it.

```typescript
// ❌ leaks the PAT into Inngest state
const identity = await step.run("load-identity", () =>
  resolveGitHubIdentity(secretsStore, name));

// ✓ uses the PAT but doesn't return it
const identity = await resolveGitHubIdentity(secretsStore, name);  // outside step.run
const sessionState = await step.run("create-container", async () => {
  const session = await sandbox.create({
    worktree: { ..., auth: { username: "x-access-token", password: identity.pat } },
  });
  return session.state;  // sessionState carries no PAT
});
```

The inline DB read is itself idempotent (a secret decrypt has no side effects), so re-running it on replay is safe even though it's not checkpointed. Concrete examples in `src/agent/coding/plan-sandbox.ts` and `src/agent/coding/execute-sandbox.ts`. Temporal records activity arguments and results in workflow history in the clear, so the same rule holds there: `src/agent/coding/cleanup-orphan-run-branches.ts` resolves the identity inside each activity that calls GitHub and passes only its name between them.

## Agent Self-Scheduling `[proposed]`

One primitive — `scheduled_tasks` — covers both agent-authored reminders ("remind me to take meds at 9am every day") and user/wizard-authored recurring jobs (morning briefing, ingestion polling). Morning briefings, calendar/email polling, and "every weekday at 9am check X" are all instances of the same primitive, not special-cased Inngest cron functions.

### Why not a runtime `inngest.createFunction`

Inngest cron triggers are declared statically on `createFunction` and registered at SDK boot. There is no SDK call, REST endpoint, or `step.cron` primitive for adding/removing cron triggers at runtime; Inngest's REST API exposes run reads, not function CRUD. Open issues (`inngest/inngest` #3219, #2631) confirm cron handling is still a moving target. So dynamic schedules must live in our DB and be dispatched by a static ticker, not in Inngest's function registry.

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
  catchup_missed  BOOLEAN NOT NULL,              -- false = fire-latest-only, true = backfill
  source          schedule_source NOT NULL,      -- pgEnum: 'agent' | 'wizard' | 'manual'
  idempotency_key TEXT UNIQUE,                   -- caller-supplied deterministic-per-request token from the tool call's ToolCallContext; null for callers with no retry semantics (wizard, CLI), which Postgres's NULL-not-equal unique semantics let coexist. A duplicate schedule fires on every tick from then on, so this is the durable tool whose crash window matters most — see design/crash-recovery.md → Tool durability policy.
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

// Activity: lock the due rows (FOR UPDATE SKIP LOCKED, LIMIT 100), advance
// each via croner, and record one owed `agent/scheduled-task.fire` per row,
// id `${taskId}:${scheduledFor}`, all in one transaction (owed-events.md);
// then wake the relay, which publishes them.
async function advanceDueScheduledTasks(deps): Promise<{ picked: number }> { /* … */ }

// Workflow: one attempt at the advance. The fires are owed by its commit.
export async function scheduledTaskTickerWorkflow(_args: CronArgs) {
  return advanceDueScheduledTasks();
}
```

```typescript
// Fire handler: synthetic conversation turn. Re-enters the agent loop.
const scheduledTaskFire = inngest.createFunction(
  { id: "scheduled-task-fire", triggers: [{ event: "agent/scheduled-task.fire" }] },
  async ({ event, step }) => {
    // Identical shape to inbound message processing, minus transport.
    // Prompt body includes scheduledFor so the model can say "this was meant for 09:00, now 10:30".
  },
);
```

Why not pure per-row `step.sleepUntil`: it works for one-offs but is awkward for recurring tasks (each task needs a self-restarting workflow; edit/delete require cancellation tokens via `step.waitForEvent`). Why not `pg_cron`: SQL-only, can't re-enter the agent loop, requires superuser. Why not `pg_boss` / `BullMQ`: adding a second queue duplicates the durability we already get from Inngest.

The fan-out shape matches `src/agent/coding/cleanup-orphan-run-branches.ts` and the documented "Fan-out cron" pattern above — per-row failures don't block siblings, each fire gets its own retry budget and dashboard lane.

### One-offs

A one-off is a `scheduled_tasks` row with `kind = 'one_off'`: the tick fires its slot and disables it. No fire is sent outside the table. Every `agent/scheduled-task.fire` comes from the tick.

### Agent tool surface

```typescript
schedule_task({ cron: string, prompt: string, timezone?: string, kind?: "recurring" | "one_off", catchupMissed?: boolean }) → Result<{ id, nextRunAt }, ValidationError>
list_tasks() → Array<{ id, cron, prompt, nextRunAt, enabled }>
remove_task({ id }) → Result<void, NotFound>
```

Cron strings are validated with `croner` (zero-dep, `Intl.DateTimeFormat`-backed for IANA tz). The handler restricts to standard 5-field cron (rejecting croner's optional 6-field-with-seconds form so "minutes" stays the smallest unit) and enforces a per-user task cap (200, `DEFAULT_SCHEDULED_TASK_CAP`). Validation errors are structured (`unsupported_field_count` / `invalid_timezone` / `malformed` / `interval_too_short` / `no_next_occurrence`) so the LLM can self-correct from the `tool_result` — the openclaw#9283 cautionary tale shows unstructured cron errors cause infinite retry loops.

DST contract (verified empirically in `src/agent/scheduling/cron.test.ts`):
- **Spring forward**: a cron targeting a missing local time fires at the first valid instant after the gap, as Vixie cron does. "Every day at 01:00 local" in `Europe/London` fires once at 02:00 BST on the DST-start day (= 01:00 UTC), and 02:30 in `Australia/Sydney`'s 02:00 → 03:00 gap fires at 03:00, then normal cadence resumes. Preserves "fires daily" semantics across the transition.
- **Fall back**: a cron targeting a repeated local hour fires once at the first occurrence and skips the second. "Every day at 01:00 local" fires at 01:00 BST, not again at 01:00 GMT the same day.

### Synthetic conversation turn

When a fire event lands, the fire handler dispatches the synthetic inbound, then re-enters the standard inbound pipeline via `inbound/arrived`. The agent loop is the composer for every user-facing surface — scheduled fires use it for the same reason inbounds do.

**Dispatch decision: engaged reuse, or fresh-conversation rotate.**

1. Resolve the most recent private conversation for `(userId, profileId)`. If its last message is within `idleTimeoutMs`, the conversation is *engaged* — the user is mid-conversation. Otherwise the conversation is *idle* (or absent entirely).
2. **Engaged → reuse.** Persist a synthetic `inbound_messages` row on the existing conversation with `source='scheduled'` and `channel_session_id=NULL`. The agent composes the reminder; `DeliveryRouter` delivers to whatever channels are currently attached to the conversation.
3. **Idle, or no prior conversation → rotate.** Find every reachable channel for `(userId, profileId)` via `findReachableChannelsForUserProfile`. If none, skip with reason `no_reachable_channel`. Otherwise create a fresh conversation, `swapSession` each reachable channel onto it (preserving each channel's prior `receive` mode), and persist the synthetic inbound on the new conversation. Same shape as `/new` + first inbound, just triggered by a clock event instead of a user command.

**Synthetic inbound shape.** `inbound_messages.source` is an enum (`'user' | 'scheduled' | 'pipeline'`) that records the origin. Scheduled rows carry `channel_session_id IS NULL` (no originating session) and an `idempotency_key TEXT NOT NULL` (`${taskId}:${scheduledFor}`); user rows are the reverse. A check constraint enforces the link for every non-user source and a partial unique index on `idempotency_key` rejects duplicate inserts. The content carries the stored prompt and the scheduled-for timestamp so the model can render "this was meant for 09:00, it's now 10:30" without an extra system-prompt round-trip.

**Dispatch idempotency.** The handler wraps the rotate-and-persist sequence in one transaction and pre-checks `findInboundByIdempotencyKey` at entry. A retry that lands after a successful commit (worker died between tx commit and Inngest step ack) short-circuits to the existing inbound's `(conversationId, inboundId)` and emits the same `inbound/arrived` event id downstream. The partial unique index is the database-level safety net for concurrent retries. `[proposed]` [Fires](#fires-proposed) replaces this guard.

**Routing for scheduled turns.** `RoutingContext.kind` is `'broadcast'` when any inbound in the turn's range is `source='scheduled'`. `DeliveryRouter.prepare()` skips source routing in this mode and delivers to every reachable session on the conversation — source routing would find nothing for a synthetic inbound with no originating session. The `receive: 'all'` overlay for private conversations still applies, so Web UI tabs watching the conversation receive the response too. `broadcast` is rejected on `isPrivate=false` conversations to prevent leaking proactive context into group threads; scheduled fires only target private conversations.

**Authority for scheduled turns** `[proposed]`. `source='scheduled'` also limits what the turn's tools may do ([agents.md → Turn Authority](agents.md#turn-authority-proposed)). The limit comes from the turn's inbound rows, not from who created the task: a wizard or CLI task's fire reads content no more trusted than an agent-created one's.

### Fires `[proposed]`

**Unit.** A fire: one slot of one task, a `scheduled_task_fires` row keyed `(task_id, scheduled_for)`. The tick writes it, one admission claims it, and every delivery of its event, duplicate, late or out of order, reads what the first one committed.

```
scheduled_task_fires (
  id            UUID v7 PK,
  task_id       UUID NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
  scheduled_for TIMESTAMPTZ NOT NULL,             -- the slot, a UTC instant
  missed_slots  INT NOT NULL,                     -- earlier slots coalesced into this one; 0 unless the tick was late
  status        scheduled_task_fire_status NOT NULL,  -- pgEnum: owed | dispatched | skipped
  expires_at    TIMESTAMPTZ,                      -- nullable: null = no cutoff
  skip_reason   scheduled_task_fire_skip_reason,  -- pgEnum: expired | superseded | no_reachable_channel | discarded; set iff status = 'skipped' (CHECK)
  resolved_at   TIMESTAMPTZ,                      -- nullable: set iff status <> 'owed' (CHECK)
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (task_id, scheduled_for)                 -- written through ON CONFLICT DO UPDATE with a no-op SET
)
INDEX scheduled_task_fires_owed_idx ON (created_at) WHERE status = 'owed'

scheduled_tasks
  + lateness            JSONB NOT NULL,   -- LatenessSchema: { kind: 'next_occurrence' } | { kind: 'grace', seconds } | { kind: 'none' }
  + last_dispatched_for TIMESTAMPTZ,      -- nullable: the highest slot dispatched; null = none yet
  - catchup_missed
```

- **Owner:** `agent/store/`. A fire's per-state data is single fields under CHECKs, as in `skill_cron_fires`.
- **Event:** `agent/scheduled-task.fire` carries `taskId` and `scheduledFor` and nothing else, id `${taskId}:${scheduledFor}`. The tick owes it only when it inserted the fire, so one id never meets two payloads.
- **The inbound** of a dispatched fire is the `inbound_messages` row whose `idempotency_key` is the event id. The fire holds no reference: the transport schema imports the agent schema, and a foreign key back would be an import cycle.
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

Each schedule has a deadline policy, `lateness`, set by `schedule_task` and the operator:

| `lateness` | `expires_at` | Default for |
|-|-|-|
| `next_occurrence` | The later of the next occurrence after the slot and the tick's `now` + 5 minutes | Recurring |
| `grace` | The slot + `seconds`, at least 60 | — |
| `none` | null: the fire runs however late | One-off |

- **Missed slots coalesce.** The tick fires one slot per task: the latest occurrence at or before its `now`, with `missed_slots` counting the earlier ones up to 1,000 and a floor past that. The slot is the event id and the time the synthetic inbound states, with the count.
- **Slot selection.** `latestRun` (a new helper in `cron.ts`) is croner's `previousRuns(1, next)`, `next` being the first occurrence after `now`: `previousRuns` excludes its reference, so this includes a slot equal to `now`. A slot is one UTC instant across a DST gap or fold, the instant `nextRun` yields.
- **The floor** keeps a short-period schedule from starving: a minutely task ticked at second 50 has five minutes, not ten seconds. Fires whose deadlines overlap are resolved by supersession.
- **The deadline is a freshness cutoff.** It can pass with no later fire dispatched. A slot already past it at the tick is inserted `skipped: expired`, and no event is owed.
- **A one-off's `grace`** counts from `run_at`: "join the 15:00 call" is worthless at 15:30, "call mom" is not.
- **A recurring task with no later occurrence** fires its slot and is disabled. `computeNextRun` returns the missing successor as a value, so one task's exhausted schedule fails no other task's advance.
- **No policy fires every missed slot** ([Open questions](#open-questions)).

#### Admission

`dispatchScheduledFire` runs one transaction per delivery:

1. Lock the task row `FOR UPDATE`, the transaction's first statement, and read the fire. No task or no fire: nothing is written (the task was removed, or the fire pruned).
2. The fire is not `owed`: return its committed verdict.
3. An inbound is already stored under the fire's key: claim `dispatched` onto it and owe its arrival.
4. Resolve the destination: the most recent private conversation when it is engaged or empty and has an active session; otherwise every reachable channel, rotated onto a fresh conversation.
5. Sample `now` from the injected clock and decide; the first match wins: `expires_at <= now` is `expired`; `last_dispatched_for >= scheduled_for` is `superseded`; no destination is `no_reachable_channel`; otherwise `dispatched`.
6. Write: for `dispatched`, the task's `last_dispatched_for`, the fire's claim, the rotation, the inbound, and the `inbound/arrived` owed event (`inbound-arrived-<inboundId>`), in that order; for a skip, the fire alone.

- **One dispatch per slot, and none below a dispatched one, is enforced by rows.** Every admission of a task holds its row lock, and a dispatch writes the task row, so a second admission that read stale state fails with `40001` on the task or the fire and decides again on a fresh snapshot. No write reaches the inbound's unique key before the claim.
- **The clock** is sampled after the lock wait and the reads, immediately before the verdict, and again on a `40001` retry. An engine retry after the commit returns the committed verdict.
- **The destination is the snapshot's.** A channel or session removed while the admission runs can leave a fire `dispatched` onto a conversation with nothing to deliver to; the turn's routing delivers to the sessions that exist. A rotation that meets a session changed under it fails with `40001` and is decided again.
- **The task's current row is what fires.** A task disabled after the tick still fires: disabling stops new slots, not work already owed.
- **The fire function publishes nothing.** It wakes the relay after the commit.

#### Transitions

| Transition | By | Guard | Writes |
|-|-|-|-|
| insert → `owed` | the tick's advance transaction | the due task, locked `FOR UPDATE SKIP LOCKED`; the keyed insert, whose insert arm alone owes the event | the row; the task's `next_run_at`; the owed event |
| insert → `skipped: expired` | the same | the slot's deadline is at or before the tick's `now` | the row, resolved |
| `owed` → `dispatched` | the admission | `status = 'owed'`, under the task lock | step 6 |
| `owed` → `skipped` | the admission (`expired`, `superseded`, `no_reachable_channel`); the sweep (`expired`); `cogmo schedules fires discard` (`discarded`) | `status = 'owed'`; in the sweep also `expires_at <= now` | `skip_reason`, `resolved_at` |

`dispatched` and `skipped` are terminal. A conditional write that matches no row reports it, and the caller returns the row's verdict.

- **Enabling a fired one-off** is refused in the enable's own conditional write (`NOT (kind = 'one_off' AND last_run_at IS NOT NULL)`), as `schedule_already_fired`. A second run is a new task.
- **The sweep** is the tick activity's second transaction, after the advance commits: at most 100 `owed` fires past `expires_at`, `FOR UPDATE SKIP LOCKED`, then the pruning. It locks fires only.
- **Lock order:** task, then fire, in the advance, the admission and a task delete's cascade.

#### Unresolved fires

A fire nothing claims stays `owed`: its trigger was refused or lost, or the function failed through the engine's retries, which stay as they are. The design does not re-drive it. A `fires:unresolved` check ([liveness.md](liveness.md#sources-proposed)) warns `stale` while an `owed` fire is more than 15 minutes old, and the operator settles it:

- `cogmo schedules fires list` shows `owed` fires with their age.
- `cogmo schedules fires retry <id>` runs the admission in the command's process. An expired fire is resolved `expired` and reported, not run; a dispatched one's arrival waits for `serve`'s relay.
- `cogmo schedules fires discard <id>` resolves it `discarded`.

An automatic re-drive is deferred. It needs an exhaustion signal the outbox cannot give, since a settled owed event says the publisher accepted it, not that a handler ran: either the engine's durable failure report for the fire's run, or a cutoff accepted as abandoning work still queued.

#### On Temporal

`scheduled-task-fire` is a `defineFunction` on `agent/scheduled-task.fire` with a lane of one per `taskId`. It declares no idempotency key, so its job id is the event id and a slot is one job. Its one activity is the admission, three attempts, verdicts returned as outcomes through `resultActivity`; it has no `emit`. A redelivery past the namespace's retention starts a second run, which reads the resolved fire.

#### Failure modes

| Crash point or race | State left | Why it is safe, or the residual |
|-|-|-|
| The advance transaction rolls back | No fire, no event, the task still due | The next tick fires the slot its `now` yields. |
| Crash after the advance commits | `owed`, its event `pending` | The relay publishes it ([owed-events.md](owed-events.md)). |
| The publisher or the engine is down for hours | `owed`, one fire per slot ticked | On recovery each is admitted: past its deadline `expired`, below a dispatched slot `superseded`. With `none`, every fire still `owed` runs, oldest slot not guaranteed first. |
| The trigger is refused, the engine drops the event, or the function exhausts its retries | `owed` | `fires:unresolved` warns after 15 minutes; the operator retries or discards. A fire with a deadline is `expired` by the sweep. |
| Crash after the claim statement, before the commit | `owed` | The transaction rolls back whole: no inbound, no arrival, no rotation, no `last_dispatched_for`. |
| The admission commits and its result is lost | `dispatched`, the arrival owed | The retry returns the verdict; the relay publishes the arrival. |
| The arrival's publish keeps failing | `dispatched`, the arrival `pending` | `events:owed` warns. |
| A redelivery past the engine's dedup window | Unchanged | It reads a resolved fire; a skipped fire stays skipped. |
| A late fire first delivered after a newer one dispatched | `skipped: superseded` or `expired` | `last_dispatched_for`, which pruning does not erase. |
| Two admissions of one task at once, same fire or not | One decides after the other | The task lock, and `40001` for the one whose snapshot is stale. |
| The sweep and an admission act on one fire | One of the two | The sweep skips a locked fire; a fire changed under either snapshot raises `40001`. |
| A `40001` retry of the advance | One fire per slot, one event | The unique key; only the insert arm owes. |
| The task removed while its fire is `owed` | No fire | Delete and admission take the task lock. Delete first: the delivery finds nothing. Admission first: the inbound and its owed arrival are committed, and the cascade removes only the fire. |
| A channel or session removed around the admission | `skipped: no_reachable_channel`, or `dispatched` | As [Admission](#admission) allows. |
| The clock steps back | A fire past `expires_at` reads live | It is `superseded` if a later slot dispatched; otherwise it runs once, late. |
| The clock steps forward | Fires `expired` early; the tick's slot is ahead of real time | **Residual:** occurrences between real time and the stepped clock fire only as that one slot. |

#### Rollout

The slices land on the train after the plan's slice 2 moves `scheduled-task-fire` to Temporal ([orchestration-temporal.md](orchestration-temporal.md#migration-plan-proposed)) and before the major is released.

| Slice | Content |
|-|-|
| 1 | The table and enum, `last_dispatched_for`, the event's two-field payload; the tick's insert and sweep; the admission, with the arrival owed; the enable guard; the missing-successor outcome; `fires:unresolved`; `cogmo schedules fires`. `scheduled_task_fires` joins [data-model.md](data-model.md) and store-pattern.md's table. Every fire has a null `expires_at`, and a `catchup_missed` task is exempt from supersession until slice 2. |
| 2 | Lateness: `lateness` replaces `catchup_missed` (recurring rows become `next_occurrence`, one-offs and catch-up rows `none`); the tick fires the latest slot with `missed_slots` and `expires_at`; `schedule_task` takes `lateness`. |
| 3 | With S12: the lateness rule on `skill_cron_fires` ([skills.md → Cron fires](skills.md#cron-fires-proposed)). |

**At the cutover** nothing of a fire is in flight. A fire the last Inngest release had sent is the cutover's listed loss ([Cutover residuals](orchestration-temporal.md#cutover-residuals)), `owed_events` ships empty, and no Inngest run's memoized step resumes in the major. So no fire event exists without a row. A slot that release dispatched has an inbound and no fire; the tick never records it again, since its task's cursor is past it and a fired one-off cannot be enabled. Landing after the major's release instead would need an adoption path for events recorded without a row, which this design does not specify.

#### Testing

| Tier | Covers |
|-|-|
| Store, PGlite | The keyed insert returns one row and reports its insert arm; each transition matches no row from another state; the CHECKs reject a half-set skip; the cascade; pruning leaves `owed` fires and stops at its limit; the enable's guard. |
| `dispatchScheduledFire`, fake deps and clock | Red first, against the existing interface: a fire skipped `no_reachable_channel` is dispatched by a second delivery once a channel is reachable; a fire of a removed task dispatches; a fire delivered after a newer one dispatched runs; the reuse path dispatches onto a conversation with no session. Then: the verdict order at exact deadline equality; the clock sampled after the reads; the write order; a resolved fire writes nothing; an inbound under the key is adopted and its arrival owed; expiry across a clock stepped back and forward. |
| Tick, fake deps | Fire and event roll back with the advance; the latest slot and `missed_slots`, checked against forward enumeration for fixed-time and interval expressions, across a DST gap and fold; `expires_at` per policy and the floor; a slot born expired owes nothing; a missing successor disables one task and advances the rest (red first: it rolls the batch back); the sweep. |
| Fire function | A failing activity leaves the fire `owed`; the function sends no event; the publisher failing after the commit leaves the arrival owed. Its workflow history joins `replay.test.ts`. |
| Integration, real driver | Two concurrent admissions of one fire, and of two fires of one task, leave one dispatch each as the rules allow, the loser's `40001` retried; a delete racing an admission, both orders. |

#### Open questions

1. **The per-schedule deadline's shape.** One `lateness` policy with three kinds, default `next_occurrence` floored at 5 minutes for recurring. Alternatives: a bare grace duration on every schedule; no floor. Recommendation: as specified. The next occurrence needs no number and scales with the schedule, and the floor is the one constant.
2. **The one-off default.** `none`, with `grace` when the creating tool judges the time to be the point; or a fixed grace for all one-offs. Recommendation: `none`. A reminder dropped in silence is the worse failure, and a late one states the time it was meant for.
3. **Catch-up.** Dropping `catchup_missed` removes a shipped option. Keeping it means a policy that fires every missed slot, one a tick in slot order, exempt from supersession, admitted in whatever order the relay delivers, and never closing its lag on a minutely schedule. Recommendation: drop it; `none` covers "run it however late", and no task replays a stored prompt once per missed day.
4. **No automatic re-drive.** A fire nothing claims waits for the operator, shown by a check. Recommendation: accept; revisit with a durable failure signal if unresolved fires recur.
5. **Skills take the lateness rule only.** Their fire's recovery stays S12's, so the two tickers differ there until S12 settles it. Recommendation: accept the split.

### Idempotency, drift, catch-up

| Concern | Approach |
|-|-|
| Idempotency | Event `id = ${task_id}:${next_run_at.toISOString()}`, from the row. The advance records the fire as an owed event in its transaction ([owed-events.md](owed-events.md)), so a commit whose activity result is lost keeps its fire. The advance has one attempt; the next tick finds the row advanced and records nothing, and a republish carries the same key. |
| Drift | The next occurrence is searched from the tick's `now` (`computeAdvance`, `src/agent/scheduling/ticker.ts`), or from the just-fired `next_run_at` under catch-up, in the task's timezone. Occurrences are the cron's own instants, so a late tick shifts none. |
| Catch-up on outage | Default: fire-latest-only. After downtime the ticker finds `next_run_at <= now()` and emits one event using *that* `next_run_at`. The scheduled-for timestamp goes into the prompt so the model can be self-aware. `catchup_missed: true` rows backfill every missed occurrence. `[proposed]` [Fires → Lateness](#lateness). |
| Multi-user from day 1 | `user_id NOT NULL`. The fire event carries `{ userId, profileId, taskId }`; `Service` is scoped to that user just like for an inbound turn. |
| Schema evolution | Append-only column policy; `next_run_at` is recomputed from `cron` on every fire, so editing the row mid-flight is safe. |

### Industry precedents

ChatGPT Tasks (Jan 2025), Hermes Agent's `cron_create`, AnythingLLM scheduled agents, and Temporal's "ambient agents" all converge on the cron-as-tool pattern with an executor that replays a stored prompt under the user's identity. The `request_heartbeat=true` pattern from Letta/MemGPT is the in-loop continuation primitive; it complements rather than replaces durable cron.

Schedulers separate three choices for a late run. Coalescing: Quartz's default for a cron trigger fires once, now; Airflow's `catchup` is off by default and runs the most recent interval; APScheduler coalesces by default (3.x `coalesce`, 4.x `CoalescePolicy.latest`); a systemd timer with `Persistent=true` activates once. A deadline: Kubernetes `startingDeadlineSeconds` is unset by default; APScheduler's `misfire_grace_time` is one second in 3.x and `None` in 4.x; Temporal's catchup window is one year. Overlap is a third, separate setting (Kubernetes `concurrencyPolicy`, Temporal's overlap policy). Coalescing with a configurable grace is the common shape; a cutoff at the next occurrence is Cogmo's own default.

## Connection Modes `[confirmed]`

| Mode | How | Latency | Use when |
|-|-|-|-|
| **Connect (WebSocket)** | App dials out to Inngest server, persistent bidirectional | ~10-50ms/step | Self-hosted, long-running process (our case) |
| **Connect + Checkpointing** | WebSocket + local step execution, async persistence | ~2ms/step | Default for us |
| **HTTP serve** | Inngest calls your HTTP endpoints per step | 100-500ms/step | Serverless platforms |

We use Connect + Checkpointing. No inbound ports needed.

## Why Not Other Options `[confirmed]`

See `decisions.md` for the full eliminated options table. Key points:
- **BullMQ:** No durable execution, no events, no HITL. Building durability on top is a known trap.
- **Temporal:** not eliminated. It is the decided replacement for Inngest, shipping in the next major release ([orchestration-temporal.md](orchestration-temporal.md)).
- **DBOS Transact:** Library approach (no extra service), MIT, PostgreSQL-only, with queues, a debouncer and cron. No event-triggered functions, and its Conductor recovery layer needs a paid key in production.
- **Restate:** Clean API, light binary, but no cron/scheduling. Would need a separate scheduler.
