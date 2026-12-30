# Skill runs

What happens from an invocation to its recorded end: the run's state machine, how each failure is classed, what a schedule's fire does, and how a scheduled result reaches the user. Who may invoke a skill, and as whom: [skills.md → Invocation](skills.md#invocation-confirmed). The processes that run the code: [skills-runtime.md](skills-runtime.md). Code: `src/skills/invoke/`, `runs-sweeper.ts`, `cron-ticker.ts`, `cron-fire.ts`, `transport/skill-run-returned*`.

## At-most-once invocation `[confirmed]`

`runner.invoke` takes an optional `idempotencyKey`. With one, the skill's body runs at most once per key, and every later attempt gets the stored result. An attempt that died after writing its row is refused as `inflight`, never run again. The pattern is Brandur Leach's [idempotency keys in Postgres](https://brandur.org/idempotency-keys): atomic phases and recovery points. It lives in the database and not in the workflow engine, so it survives crashes the engine can't see and serves workflow and CLI runs on one path.

`skill_runs.recovery_point` is the phase and `status` the verdict:

| Transition | Guard | Writes, in one statement | Outcome |
|-|-|-|-|
| insert → `started` | none; with a key, `ON CONFLICT (idempotency_key) DO UPDATE` with a no-op SET recovers the row the key has | the skill, trigger, inputs, key, `git_sha`, run-as, `shadow`; `status = 'running'` | `new` or `recovered` |
| `started` → `dispatched`, immediately before `task_invoke` is sent | `recovery_point = 'started'` | `deadline_at` | `dispatched`; `swept` when the sweeper took the row, and the task is not sent |
| `dispatched` → `executed` | `recovery_point = 'dispatched'` | the worker's `output`, or `error` and `error_kind`; `resource_usage`, `finished_at` | `transitioned`; `swept`, logging the output it discards |
| `started` → `executed`, failed before dispatch | `recovery_point = 'started'` | an `error` of a pausing kind saying no skill code ran | as above |
| `executed` → `finished` | `recovery_point = 'executed'` | `status` and the verdict, after the output is checked against the skill's schema | `transitioned`, or `already_finished` with what another attempt settled |
| `started`, `dispatched` → `finished`, swept | the row's recovery point, and its age or `deadline_at` | `error_kind` `host_lost` or `result_lost` | `swept`, or `moved_on` |
| insert → `finished`, a cron fire's skip (`skipKeyedRun`) | a key that holds a row recovers it untouched | `error_kind = 'fire_skipped'`, `skip_reason`; no sha or run-as, since nothing ran | `inserted`, `recovered` or `no_skill` |

### Per-state data

| `recovery_point` | `status` | `output` / `error` | Other |
|-|-|-|-|
| `started` | `running` | both null | |
| `dispatched` | `running` | both null | `deadline_at` |
| `executed` | `running` | `output` (null when nothing was returned), or `error` with its kind | `resource_usage`, `finished_at` |
| `finished` | `success` | `output`, possibly null | the same |
| `finished` | `error` | `error` with its kind; `output` only with `output_invalid` | the same |

The `chk_skill_runs_*` CHECKs pin these shapes for every writer. The payload stays in columns rather than one JSONB per state: the CHECKs give the same all-or-none invariant. In code the transitions take `ExecutedOutcome` and `SkillRunVerdict` values, so no caller can write half a payload.

A write a CHECK refuses (`23514`) is a bug and throws: in `dispatched → executed` the row stays `dispatched` until the sweeper finishes it `result_lost`; in `executed → finished` a keyed retry meets the same throw until the writer is fixed.

### Recovery branches

A call is first refused `not_found`, `disabled`, `invalid_inputs` or `sandbox_unavailable`, before its key is read. `[residual]` So a skill disabled or changed since hides a result its key already has (`todo.md`). Then `startOrRecoverRun`'s row decides:

| Row | The runner |
|-|-|
| new | executes |
| recovered, `finished` | returns the stored result; no runtime is touched |
| recovered, `executed` | checks the stored output and finishes |
| recovered, `started` or `dispatched` | refuses as `inflight`, naming the run: the row can't tell a crash from another attempt at work, and running again could repeat side effects |

A warm-pool skill whose key has no row starts the pool before that write, so a pool that can't start leaves no row, and the retry runs the skill. A key that has a row skips that step, so **a keyed row must not be deleted while its key can come again**: the insert that follows would find no runtime prepared, and throws. Any retention of `skill_runs` has to keep it.

`[proposed]` A manifest flag `idempotent_invocation: true` could opt a skill into running again.

| Caller | Key |
|-|-|
| a cron fire | `skill-cron:<skillId>:<scheduledFor>` |
| a tool call in a turn | `skill-tool:` and the loop's key: turn token, iteration, position and a digest of the name and canonical arguments (`toolCallKey`) |
| the CLI | none, and several null keys coexist |

## Run failures `[confirmed]`

`error_kind` is set iff `error` is. Its class is a pure function of the kind (`skillRunErrorClass`):

| Class | Kinds | Counts toward [auto-disable](skills-authoring.md#auto-disable) `[proposed]` | A cron fire runs again `[proposed]` |
|-|-|-|-|
| defect | `skill_raised` (an uncaught exception), `output_invalid`, `load_failed` (syntax, import, no `run`), `wall_clock_exceeded`, `memory_exceeded` | yes | no |
| expected | `skill_failed` (a `SkillError`), `input_invalid` (pydantic refused what ajv passed) | no | no |
| pausing | `skill_retryable` (a retryable `SkillError`), `runtime_unavailable`, `dependency_unavailable`, `egress_unavailable`, `credential_unavailable`, `host_lost` | no | once |
| lost | `result_lost`: no result after the task was sent, so the body may have acted | no | no |
| skipped | `fire_skipped`: a cron fire's tombstone; no code ran | no | no |
| legacy | `unknown`, on old rows | no | no |

- **A refusal before the row exists** is a `SkillInvokeRejection`. A later failure is the run's own error.
- **The model is told by class**: a lost run may have acted, a pausing one may succeed later, and an `output_invalid` one acted and returned the output it kept.
- **An output JSON can't carry** (`NaN`, a `set`, an integer past 2^53, two keys JSON writes alike) is `output_invalid`, decided in the worker, so no value reaches the host changed.

**Who decides each kind:**

| Kind | Decided by |
|-|-|
| `load_failed`, `skill_raised`, `output_invalid` (past the frame cap too), `input_invalid`, `skill_failed`, `skill_retryable` | the worker. The container tier's `load_failed` also covers a `run` that isn't `async` |
| `memory_exceeded` | the worker, on a `MemoryError`; on the container tier also a task process killed by `SIGKILL`, the OOM killer's signal. A process that dies any other way is `skill_raised` |
| `wall_clock_exceeded` | the container tier's relay; the host for the wasm tier |
| `runtime_unavailable`, `dependency_unavailable`, `result_lost` | the runtime host: before the send, the first two; after it, the last. On the container tier the task's own processes also report the first two after the send: a venv that won't activate, or a protocol mismatch, which a `ctx` reply can reveal once the skill is running |
| `output_invalid` against the skill's schema | `finishRun` |
| `egress_unavailable` | the runner or container host: the proxy is down before a task that needs it, or found down behind a networked skill's own error; or it has no CA yet, which fails every container-tier task, networked or not |
| `credential_unavailable` | the runner, in place of the skill's own error, when the proxy refused one of the run's requests for want of a bound secret's value and that refusal could be read back |
| `host_lost`, `result_lost` | the sweeper |

`[residual]` A container-tier skill shares its task process's stdout with the runner, so it can write its own `task_result` and name any kind a worker reports. The kind is the worker's claim, as its message is. The wasm tier's frames are written by host JavaScript, and a skill that tampers with its report gets `skill_raised`.

**A failed run's notice** `[proposed]` (S12). Every run that ends in an error is to emit `skills/run.failed` `{ skillId, runId, trigger, errorKind }` after the commit that finishes it, so a crash between them loses the notice, though auto-disable, which reads `skill_runs`, still counts the failure at the next one; a cron run's tells its run-as user the skill, the error, the last success and offers Disable, through the [delivery](#delivery) results use. Today only a tool run's failure reaches anyone, through the model; a cron run's is in `skill_runs` and the log.

### Stuck runs

`deadline_at` is the send plus `wall_clock_s` plus 60 s for the kill, the result and a one-shot container's teardown. The runtime calls the runner's `DispatchGate` after the pool lease, the handshake and the populate, so the deadline counts from the send. `skill-runs-sweeper` runs every 5 minutes:

| Row | Swept | `error_kind` |
|-|-|-|
| `started` | 15 min after `created_at`: the worker's start, the populate, and a bound on the pool's queue | `host_lost`: nothing ran |
| `dispatched` | past `deadline_at` | `result_lost`: the body may have acted |

Each move is a conditional UPDATE that also revokes the run's egress credential. A keyed retry replays the swept error.

| Failure mode | State left | Why it is safe, or the residual |
|-|-|-|
| A crash between the `dispatched` commit and the send | `dispatched` | swept `result_lost`: the row can't tell an unsent task from a sent one |
| The worker dies between the dispatch and the send | `executed`, `runtime_unavailable` | the gate checks the worker again before the send |
| The worker dies or hangs after the send, or the process dies before `executed` commits | `result_lost` | the body may have acted; nothing retries it |
| The sweeper finishes the row before the dispatch, or before `executed` | `finished` | the late write matches no row, and the invocation returns the swept error |
| The sweeper and a transition race | whichever commits first | the later raises `40001`, retries and matches nothing |
| An attempt stalls after its `dispatched` commit for longer than the wall clock and grace | `finished`, `result_lost` | `[residual]` it sends the task when it wakes: no row write is atomic with a send |

## Cron fires `[confirmed]`

`skill-cron-ticker` runs every minute. One transaction locks the due `skills` rows (`FOR UPDATE SKIP LOCKED`), advances `next_run_at` and owes one `skills/cron.fire` per row, id `<skillId>:<scheduledFor>` ([owed-events.md](owed-events.md)). `skill-cron-fire` runs each on its skill's lane, so a skill's fires never overlap. A schedule that can't be read holds up no other skill, and its owner is told once ([scheduling.md](scheduling.md#unreadable-schedules)). A schedule with no later occurrence fires its last one, keeps it as `next_run_at`, and the tick passes over it from then on.

The fire reads its run by key before it looks at the skill: a run in flight is waited out (every 5 s, heartbeating), a finished one gives its result whatever happened to the skill since. A fire with no run, or one left `executed`, meets the skill's checks. Every fire that doesn't run writes a **skip tombstone** under its key, so an attempt still preparing can't run later:

| `skip_reason` | When |
|-|-|
| `skill_not_found`, `not_scheduled`, `skill_disabled`, `invalid_inputs`, `sandbox_unavailable` | the skill can't run as it now stands |
| `wasm_packages_unavailable` | its packages can't be had: at once when no retry can help (`wheel_unavailable`, `hash_mismatch`), else once the activity's attempts are out |
| `handler_failed`, `cancelled` | the dispatch failed for good, or was cancelled |

| Failure mode | State left | Why it is safe, or the residual |
|-|-|-|
| The attempt loses the orchestrator while the skill runs | in flight | the retry waits for the run to finish or be swept, and the fire takes its result; the lane is held until then. A wait past the activity's 35 min on its last attempt fails the fire |
| The attempt waits in a full pool past 35 min | swept `host_lost` | the retry replays it. `[residual]` the first may still queue while the lane advances; the dispatch gate withholds its task |
| The skill is disabled or unscheduled between an attempt cut off early and its retry | a tombstone | the first attempt, if it wakes, meets the tombstone in its keyed insert. A deleted skill has none: the foreign key refuses the attempt's row |
| The same after the run reached `executed` | `executed` | `[residual]` the fire skips and the row stays unfinished |
| A skip races a stalled attempt's insert | one row per key | whichever commits first holds it; a skip that finds a run in flight waits for it instead |
| The dispatch fails for good, or is cancelled | a tombstone, or the run's own outcome | the closing activity (`fenceSkillCronFire`) writes the tombstone, closes a run still `started` as swept, and waits out a dispatched one. On a cancel it runs in a non-cancellable scope |
| The closing activity fails too | no tombstone | `[residual]` logged; an attempt still preparing may run |

### Fires as rows `[proposed]`

S12 (`todo.md`) gives a fire a row, `skill_cron_fires`, keyed `(skill_id, scheduled_for, attempt)`, so that why a digest didn't run is a query, and so that a run of a pausing kind is fired once more.

```
advance ─▶ owed ──dispatch──▶ dispatched ──run finished──▶ completed
             └──skip, handler failed, or past expires_at──▶ skipped
run finished pausing at attempt 0 ──▶ attempt 1: retry_owed ──due──▶ owed
```

| Transition | By | Notes |
|-|-|-|
| insert → `owed` | the ticker, in the transaction that advances the schedule | the latest due slot, with earlier ones counted in `missed_slots`; `expires_at` is the later of the next occurrence and five minutes on ([scheduling.md → Lateness](scheduling.md#lateness)) |
| `owed` → `dispatched` | the dispatch activity, in the transaction that inserts the run | not past `expires_at`. An event with no row, from an older build, inserts it first, with no deadline |
| `owed` → `skipped` | the same, the workflow's catch, or the tick past the deadline (`expired`) | `skip_reason`, `skip_detail` |
| `dispatched` → `completed` | the run's finish, the sweeper's included, in its transaction | at attempt 0 with a pausing kind, inserts attempt 1 as `retry_owed` with the backoff's end and attempt 0's deadline |
| `retry_owed` → `owed`, or `skipped: expired` | the ticker, once due | the event id gains `:retry` |

- The re-fire's run is keyed `…:retry`, while its `ctx.run()["key"]` is the original fire's, so a write the first attempt may have made carries the same `Idempotency-Key`.
- A `sandbox_unavailable` becomes retryable as `wasm_packages_unavailable` is.
- `skills/cron.fire` for an `owed` row more than a tick late is owed again under its id.

To settle first:

- recovery of a fire nothing claims: a repeated id is one the engine already accepted and drops, and `handler_failed` ends a fire a later delivery could run, where a scheduled task's stays `owed` and is shown to the operator ([scheduling.md → Unresolved fires](scheduling.md#unresolved-fires));
- a fire left `dispatched` when its run reaches `executed` and the host stops;
- the run-as, sha and schedule, read in transactions apart from the claim;
- supersession after a deploy rewrites `next_run_at` ([scheduling.md → Admission](scheduling.md#admission) guards a task by its highest dispatched slot);
- a status for a schedule with no later occurrence, and a changed `USER_TIMEZONE` against a stored `next_run_at`.

```sql
skill_cron_fires (            -- [proposed]; UNIQUE (skill_id, scheduled_for, attempt)
  skill_id, scheduled_for TIMESTAMPTZ, attempt INT,   -- 0 the fire, 1 its re-fire; retry_owed only at 1
  status, due_at TIMESTAMPTZ, missed_slots INT,
  expires_at TIMESTAMPTZ,     -- null only on a row adopted from an event
  run_id,                     -- set iff dispatched or completed
  skip_reason, skip_detail,   -- iff skipped; skill_cron_skip_reason gains 'expired'
  resolved_at                 -- iff skipped or completed
)
```

## Scheduled results `[confirmed]`

What a successful scheduled run returns reaches its run-as user as a message, with no model turn. The run keeps the output whatever happens to the message.

**Nothing to report.** `hasResult` decides: `null`, a blank string, and a list or object whose values are all nothing are nothing, and send nothing. `0` and `false` are something. So a skill that runs often returns something only when there is news.

**Unit.** A `skill_run_messages` row, one per run (unique `run_id`):

```
result owed ──placed──▶ sending ──a chat has it──▶ sent
                 │          └──no chat took it, or the outcome is lost──▶ failed
                 └──no reachable chat, or never placed──▶ skipped
```

| Transition | By | Guard | Writes |
|-|-|-|-|
| the result is owed | `finishRun`, in the finishing transaction | the run succeeded, its trigger is `cron`, `shadow` is false, and `hasResult` | the owed event `skills/run.returned` `{ skillId, runId }`, id `skill-run-returned-<runId>` |
| insert → `sending` | `deliverSkillResult`, once the text is built | keyed on `run_id`; a chat is reachable | `conversation_id`, `text`; for an idle chat, the rotation too |
| insert → `skipped: no_reachable_channel` | the same | no chat is reachable | |
| insert → `skipped: not_placed` | `settleSkillResult`, once `deliverSkillResult`'s attempts are out | no row yet | |
| `sending` → `sent`, or `failed: no_open_chat` / `post_failed` | `deliverSkillResult`, after the send | `status = 'sending'` | |
| `sending` → `failed: outcome_lost` | an attempt that finds the row `sending`, or `settleSkillResult` | `status = 'sending'` | neither sends |
| shown | the preparation of the conversation's next chat turn, storing its context | `sent` or `failed`, not yet shown | `shown_message_id`, the turn's user row |

### Delivery

`skill-run-returned` runs `deliverSkillResult` (2 min, 5 attempts) and, if that fails for good, `settleSkillResult` (1 min, 5 attempts). The row is committed as `sending` before anything is sent, and only the attempt that inserted it sends. So a run has at most one send, and the price is a send whose outcome is lost: it isn't tried again, since the chat may have it.

- **Where it goes:** the conversation a scheduled task's fire would land in, by the same code, rotation included ([scheduling.md → Admission](scheduling.md#admission)). That conversation runs the run's own profile, and a chat on another profile's conversation is not reachable, so a private profile's result never enters another profile's chat. It goes to every active session of the conversation.
- **With no reachable chat** nothing is sent later: a result is news of its moment. The output stays in `skill_runs`.
- **The Web UI** lists results among a conversation's messages by time, so there a result is `sent` whether or not a tab is open. An open tab is told to read it, without the text ([web-ui.md → Chat path](web-ui.md#chat-path)).

**The text** (`renderSkillResult`), built once and stored: a string as it is; a list as one line per item that isn't nothing; an object as one `name: value` line per such field, or, when one field is left, its value by these same rules. Deeper lists and objects are JSON. The channel puts the skill's name above it.

- **Secrets.** Before anything is stored, the value of every secret the manifest declares at the run's sha is masked, in each string and field name and again in the finished text, and so is what `redactSecretsInText` recognises. A secret that can't be read or decrypted fails the attempt. `[residual]` A value the skill derived from a secret passes unless it has a known shape, and so does one that changed between the run and the send.
- **Length.** Cut at 20,000 characters, after masking; Telegram cuts to one message.
- **Untrusted.** Every channel shows it as plain text, and no tap or command is read from it. A channel that makes `/command` tappable must break it up, as Telegram's adapter does with a word joiner, since a tap would send it as the user's message.

**The next question.** The conversation's next chat turn carries the results not yet shown in its [turn context](prompt-caching.md#turn-context-confirmed): the skill, the time, whether it was sent or may not have arrived, and the text as [content from outside](agents.md#security-content-from-outside-confirmed). The ten newest are shown, each cut at 4,000 characters, with a count of the older ones, which are marked shown with them. A private profile's result is told only to a turn of that profile. A list of conversations previews a result by its skill's name, never its text. A placed result counts as activity on a conversation that has messages, so a skill that reports more often than the idle window keeps its conversation open. The Observer doesn't extract results into memory.

| Failure mode | State left | Why it is safe, or the residual |
|-|-|-|
| The process dies before the finish commits | the run `executed` or earlier | the finish and the event commit together. `[residual]` a run no attempt finishes owes nothing |
| The event is delivered twice | one row | the second finds it settled or `sending` |
| The activity dies before its insert | no row | the retry starts over |
| It dies after the insert | `failed: outcome_lost` | `[residual]` the message can be lost; the run has the output, and the next turn is told the user may not have it |
| Its attempts run out before the insert | `skipped: not_placed` | `[residual]` no message; logged |
| `settleSkillResult`'s attempts run out too | no row, or `sending` | `[residual]` logged; no turn is told |
| The chat refuses the message | `failed: post_failed` | logged, not tried again. With two chats, one that took it makes it `sent` |
| The chat moves on between the insert and the send | `failed: no_open_chat` | `[residual]` no message; the conversation it was placed in is told at its next turn |
| Two results are published out of order | both `sent` | `[residual]` the older arrives last |
| A turn is prepared while the row is `sending` | not shown | the turn after shows it. `[residual]` a result older than the ones a turn counts, sent between its read and its mark, is marked shown uncounted |
| Preparation is retried after its commit | shown | the first attempt's stored context is kept |
| Temporal's database is lost | no row, or `sending` | `[residual]` a published event is not published again |

## Decisions

| Decision | Why, and what was rejected |
|-|-|
| A scheduled result is a message Cogmo sends, on by default, with returning nothing as the way to stay quiet | the author already decides what `run` returns. **A manifest field** adds a second answer to the same question, and a skill that forgets it is silent. **A model turn** to word it costs a call on every run and reads outside text with tools at hand. **A row in `messages`** would put outside text in the assistant's own voice |
| `inflight` is a refusal, not a second run | non-idempotent side effects; `ctx.run()["key"]` lets a destination dedup what a crash leaves unknown |
