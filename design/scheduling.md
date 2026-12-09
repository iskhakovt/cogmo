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

For crons that touch N independent items (sweep N repos, reconcile N user accounts), fan out via `Durable.sendEvent` (an emit step through the publisher) to a per-item handler instead of a serial loop. Each per-item run gets its own retry budget and lane in the dashboard, and per-item failures don't block siblings.

```typescript
// Cron emits one event per repo
const sweepCron = inngest.createFunction(
  { id: "sweep-cron", retries: 2, triggers: [{ cron: "0 4 * * 0" }] },
  async ({ step }) => {
    const repos = await step.run("list-repos", () => listRepos());
    if (repos.length === 0) return { repos: 0 };
    await fromStepTools(step, publisher).sendEvent("fan-out",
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
  lateness        JSONB NOT NULL,                -- LatenessSchema, the fire's deadline policy (Fires → Lateness)
  last_dispatched_for TIMESTAMPTZ,               -- nullable: the highest slot dispatched (Fires)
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
// Fire function (Fires → On Temporal): a lane of one per task, whose one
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

Why not pure per-row `step.sleepUntil`: it works for one-offs but is awkward for recurring tasks (each task needs a self-restarting workflow; edit/delete require cancellation tokens via `step.waitForEvent`). Why not `pg_cron`: SQL-only, can't re-enter the agent loop, requires superuser. Why not `pg_boss` / `BullMQ`: adding a second queue duplicates the durability we already get from Inngest.

The fan-out shape matches `src/agent/coding/cleanup-orphan-run-branches.ts` and the documented "Fan-out cron" pattern above — per-row failures don't block siblings, each fire gets its own retry budget and dashboard lane.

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
}) → Result<{ id, nextRunAt }, ValidationError>
list_tasks() → Array<{ id, cron, prompt, nextRunAt, enabled }>
remove_task({ id }) → Result<void, NotFound>
```

Each `schedule` branch is strict: an unknown field, `catchupMissed` included, is refused, as is a `grace` outside 300 to 31,536,000 whole seconds (`invalid_grace` from the service for a caller past the tool's schema). Cron strings are validated with `croner` (zero-dep, `Intl.DateTimeFormat`-backed for IANA tz). The handler restricts to standard 5-field cron (rejecting croner's optional 6-field-with-seconds form so "minutes" stays the smallest unit) and enforces a per-user task cap (200, `DEFAULT_SCHEDULED_TASK_CAP`). Validation errors are structured (`unsupported_field_count` / `invalid_timezone` / `malformed` / `interval_too_short` / `no_next_occurrence`) so the LLM can self-correct from the `tool_result` — the openclaw#9283 cautionary tale shows unstructured cron errors cause infinite retry loops.

DST contract (verified empirically in `src/agent/scheduling/cron.test.ts`):
- **Spring forward**: a cron targeting a missing local time fires at the first valid instant after the gap, as Vixie cron does. "Every day at 01:00 local" in `Europe/London` fires once at 02:00 BST on the DST-start day (= 01:00 UTC), and 02:30 in `Australia/Sydney`'s 02:00 → 03:00 gap fires at 03:00, then normal cadence resumes. Preserves "fires daily" semantics across the transition.
- **Fall back**: a cron targeting a repeated local hour fires once at the first occurrence and skips the second. "Every day at 01:00 local" fires at 01:00 BST, not again at 01:00 GMT the same day.

### Synthetic conversation turn

When a fire event lands, the fire function's admission dispatches the synthetic inbound, then re-enters the standard inbound pipeline via `inbound/arrived`. The agent loop is the composer for every user-facing surface — scheduled fires use it for the same reason inbounds do.

**Dispatch decision: engaged reuse, or fresh-conversation rotate.**

1. Resolve the most recent private conversation for `(userId, profileId)`. If its last message is within `idleTimeoutMs`, the conversation is *engaged* — the user is mid-conversation. Otherwise the conversation is *idle* (or absent entirely).
2. **Engaged → reuse.** Persist a synthetic `inbound_messages` row on the existing conversation with `source='scheduled'` and `channel_session_id=NULL`. The agent composes the reminder; `DeliveryRouter` delivers to whatever channels are currently attached to the conversation. `[confirmed]` Reuse also requires an active session on the conversation ([Admission](#admission)).
3. **Idle, or no prior conversation → rotate.** Find every reachable channel for `(userId, profileId)` via `findReachableChannelsForUserProfile`. If none, skip with reason `no_reachable_channel`. Otherwise create a fresh conversation, `swapSession` each reachable channel onto it (preserving each channel's prior `receive` mode), and persist the synthetic inbound on the new conversation. Same shape as `/new` + first inbound, just triggered by a clock event instead of a user command.

**Synthetic inbound shape.** `inbound_messages.source` is an enum (`'user' | 'scheduled' | 'pipeline'`) that records the origin. Scheduled rows carry `channel_session_id IS NULL` (no originating session) and an `idempotency_key TEXT NOT NULL` (`${taskId}:${scheduledFor}`); user rows are the reverse. A check constraint enforces the link for every non-user source and a partial unique index on `idempotency_key` rejects duplicate inserts. The content carries the stored prompt, the scheduled-for timestamp and, when the tick coalesced earlier slots into it, their count ("at least 1000" at the cap), so the model can render "this was meant for 09:00, it's now 10:30" without an extra system-prompt round-trip.

**Dispatch idempotency.** `[confirmed]` The fire's row is the guard ([Fires](#fires-confirmed)): the admission claims it in the transaction that rotates and persists the inbound, and a retry that lands after the commit reads the claim and returns the committed inbound's `(conversationId, inboundId)` without writing. The partial unique index on `idempotency_key` is the database-level safety net.

**Routing for scheduled turns.** `RoutingContext.kind` is `'broadcast'` when any inbound in the turn's range is `source='scheduled'`. `DeliveryRouter.prepare()` skips source routing in this mode and delivers to every reachable session on the conversation — source routing would find nothing for a synthetic inbound with no originating session. The `receive: 'all'` overlay for private conversations still applies, so Web UI tabs watching the conversation receive the response too. `broadcast` is rejected on `isPrivate=false` conversations to prevent leaking proactive context into group threads; scheduled fires only target private conversations.

**Authority for scheduled turns** `[proposed]`. `source='scheduled'` also limits what the turn's tools may do ([agents.md → Turn Authority](agents.md#turn-authority-proposed)). The limit comes from the turn's inbound rows, not from who created the task: a wizard or CLI task's fire reads content no more trusted than an agent-created one's.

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

- **Owner:** `agent/store/`. A skipped fire's one datum is its reason, so the fire's per-state data stays single columns under CHECKs, the exception `skill_cron_fires` takes.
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

Each schedule has a deadline policy, `lateness`, set by `schedule_task` and the operator. A fire is expired when `expires_at <= now`.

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
- **The final slot.** The cron helpers return a missing successor as a value, distinct from a cron or timezone that does not parse. With no occurrence after `now`, the task fires its slot and is disabled with its cursor set to that slot; that fire's `next_occurrence` deadline is `now` + 5 minutes. The cursor's slot is fired when `last_run_at` is set and `next_run_at` is not after it. Enabling a task with no occurrence after `now` whose cursor's slot is fired is refused, `schedule_exhausted`; one whose slot has not fired, ahead, due or past, is enabled, and the tick fires that slot as any due one. The due pick skips a task whose cursor's slot is fired, so a row enabled past the refusal never fires a slot again. A task whose schedule does not parse, an empty cron included, is disabled, logged at error with its id and the parse error, and fires nothing; the other due tasks advance, and `list_tasks` and `/schedules` show it disabled.

#### Admission

`admitScheduledFire(deps, { taskId, scheduledFor })` is the one admission, called by the fire function's activity and by the operator's retry. One transaction:

1. Lock the task row `FOR UPDATE`, the transaction's first statement, and read the fire. No task or no fire: `not_found`, nothing written (the task was removed, or the fire pruned). The inbound's idempotency key is the fire's own, `${taskId}:${scheduled_for}` from its row, however the event spelled the slot.
2. The fire is not `owed`: return its committed verdict.
3. Resolve the destination: the most recent private conversation when it is engaged or empty and has an active session; otherwise every reachable channel, rotated onto a fresh conversation.
4. Sample `now` from the injected clock, after the lock wait and the reads and again on a `40001` retry, and decide; the first match wins: expired; `last_dispatched_for >= scheduled_for`, `superseded`, under every lateness; no destination, `no_reachable_channel`; otherwise `dispatched`.
5. Write: for `dispatched`, the task's `last_dispatched_for` (the fire's slot, above every one dispatched before it), the fire's claim (`WHERE status = 'owed'`), the rotation, the inbound, and the `inbound/arrived` owed event (`inbound-arrived-<inboundId>`), in that order; for a skip, the fire alone.

It returns `dispatched { conversationId, inboundId } | skipped { reason } | not_found`, each a committed fact that a retry returns again. A database error is thrown for the activity's retry. The command reports a `40001` that outlasted the transactor's three attempts as `contended`, naming it on stderr and exiting 1 as any failed command does: nothing was written and the retry is safe to repeat.

- **One dispatch per slot, and none below a dispatched one, is enforced by rows.** Every admission of a task holds its row lock, and a dispatch writes the task row. An admission whose snapshot is stale fails with `40001` on the task, or at the fire's conditional write, and decides again.
- **The destination is the snapshot's.** A channel or session removed while the admission runs can leave a fire `dispatched` onto a conversation with nothing to deliver to; the turn's routing delivers to the sessions that exist. A rotation that meets a session changed under it fails with `40001` and is decided again.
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
- **Lock order:** task, then fire, in the advance, the admission and a task delete's cascade.

#### Unresolved fires

A fire nothing claims stays `owed`: its trigger was refused or lost, or the function failed through its attempts. Nothing re-drives it; the operator does:

- `cogmo schedules fires list` shows `owed` fires with their age, and the fires skipped in the last 24 hours with their reasons, so a short-period fire that failed and expired inside the warning's threshold is still seen.
- `cogmo schedules fires retry <id>` calls the admission. An expired fire is resolved `expired` and reported, not run. A dispatched one's arrival is published by `serve`'s relay.
- `cogmo schedules fires discard <id>` writes `skipped: discarded` on the fire alone, `WHERE status = 'owed'`.

Neither command touches `owed_events`. A refused trigger keeps `events:owed` warning until `cogmo events owed discard`; retried there instead, it is delivered and reads whatever the fire has become.

**`fires:unresolved`** is one check in the registry ([liveness.md](liveness.md#surface-confirmed)), component id `scheduled-task-fires`, from a store read of the oldest `owed` fire's age, under the read rules of `events:owed` ([owed-events.md](owed-events.md#liveness-confirmed)): a 10 s deadline, one read in flight, the last result aged. It warns `stale` when no read has succeeded for over 5 minutes, `observedValue` the seconds since the last success (or the check's start), as `events:owed` does, or when the oldest `owed` fire is over 15 minutes old, `observedValue` its age in seconds; it passes otherwise.

An automatic re-drive is deferred. It needs an exhaustion signal the outbox cannot give, since a settled owed event says the publisher accepted it, not that a handler ran: either the engine's durable failure report for the fire's run, or a cutoff accepted as abandoning work still queued.

#### On Temporal

`scheduled-task-fire` is a `defineFunction` on `agent/scheduled-task.fire` with a lane of one per `taskId`, which spares lock waits; the rows carry correctness. It declares no idempotency key, so its job id is the event id and a slot is one job. Its one activity is the admission: `startToCloseTimeout` 1 minute, three attempts, the admission's union returned as the result, a thrown error retried. It has no `emit`. An attempt retried on a newer build, or a redelivery past the namespace's retention, reads the fire as any delivery does.

#### Failure modes

| Crash point or race | State left | Why it is safe, or the residual |
|-|-|-|
| The advance transaction rolls back | No fire, no event, the task still due | The next tick fires the slot its `now` yields. |
| Crash after the advance commits | `owed`, its event `pending`; or `skipped: expired`, born past its deadline, with no event | The relay publishes an owed fire's event ([owed-events.md](owed-events.md)); a fire born expired owes nothing and needs nothing. |
| A full batch of short-period tasks behind a long outage | The advance holds the batch's task locks while it counts missed slots | **Bounded cost:** counting is about 1,000 `nextRun` calls a task at the cap, about 3 s for a batch of 100 minutely tasks, inside the advance's transaction. An admission of one of those tasks, an operator's `fires retry` included, waits on the task lock until the advance commits. |
| The publisher or the engine is down for hours | `owed`, one fire per slot ticked | On recovery each is admitted: expired past its deadline, `superseded` at or below a dispatched slot. Fires with no deadline run in the order delivered, so the first admitted supersedes the older ones. |
| The trigger is refused, the engine drops the event, or the function exhausts its attempts | `owed` | `fires:unresolved` warns after 15 minutes; a fire with a deadline is expired by the sweep and listed with its reason. |
| Crash after the claim statement, before the commit | `owed` | The transaction rolls back whole: no inbound, no arrival, no rotation, no `last_dispatched_for`. |
| The admission commits and its result is lost | `dispatched`, the arrival owed | The retry returns the verdict; the relay publishes the arrival. |
| Two admissions of one task at once, same fire or not | One decides after the other | The task lock, and `40001` for the one whose snapshot is stale. |
| A discard or the sweep races an admission of one fire | One of the two | Each writes `WHERE status = 'owed'`. If the skip commits first, the admission's claim fails before any inbound or rotation; if the claim does, the skip returns `dispatched` and cancels nothing. |
| The task removed while its fire is `owed` | No fire | Delete and admission take the task lock. Delete first: `not_found`. Admission first: the inbound and its owed arrival are committed, and the cascade removes only the fire. |
| The clock steps back | A fire past `expires_at` reads live | It is `superseded` if a later slot dispatched; otherwise it runs once, late. |
| The clock steps forward | Fires expired early; the tick's slot is ahead of real time | **Residual:** occurrences between real time and the stepped clock fire only as that one slot. |
| A one-off fired | `last_run_at` set, `enabled = false` | **Accepted residual:** "fired" is read from `last_run_at`, not a status as state-machines.md would have it. The advance sets it in the transaction that writes the fire and nothing clears it, so it cannot disagree with the fire, which the sweep prunes after 30 days; a status column would duplicate it on every row. |

#### Rollout

The slices land on the train before the major is released. Slice 1 moves `scheduled-task-fire` to Temporal, the plan's slice 2 for it ([orchestration-temporal.md](orchestration-temporal.md#migration-plan-proposed)). In each, the tick, the event's schema, the owed-event parser and the fire function change together.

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
| `admitScheduledFire`, fake deps and clock | Red first, against the existing interface: a fire skipped `no_reachable_channel` is dispatched by a second delivery once a channel is reachable; a fire of a removed task dispatches; a fire delivered after a newer one dispatched runs; the reuse path dispatches onto a conversation with no session. Then: the verdict order, expiry at equality; the clock sampled after the reads; the write order; a resolved fire and a missing one write nothing; expiry across a clock stepped back and forward. |
| Tick, fake deps | Fire and event roll back with the advance; the latest slot and `missed_slots` within `[next_run_at, now]`, checked against forward enumeration for fixed-time and interval expressions, across a DST gap and fold; `expires_at` per policy; a slot born expired owes nothing and still advances; a final slot fires and disables one task while the rest advance (red first: it rolls the batch back); an unparseable schedule; the sweep. |
| Fire function and CLI | A failing activity leaves the fire `owed`; no event is sent; the publisher failing after the commit leaves the arrival owed; retry and discard against each fire state. The workflow's history joins `replay.test.ts`. |
| Integration, real driver | Two concurrent admissions of one fire, and of two fires of one task; a discard racing an admission, and a delete racing one, both orders; each loser's `40001` or empty write as specified. |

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
