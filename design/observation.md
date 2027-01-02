# Observation by Turn `[confirmed]`

The Observer extracts corrections and memories from a conversation one **turn** at a time, in order. Each turn has a state row per phase in `turn_observations`, and every write is keyed on the turn, never on anything a model produced. A fire starts when the conversation goes idle, or on `/reflect`, and works through the turns no fire has observed, up to a cap. A fire that leaves turns starts a [follow-up](#follow-ups-confirmed).

[evolution.md](evolution.md#observer-and-consolidation-confirmed) says what a correction is and what it does to a rule; [memory.md](memory.md#observer-pattern-post-conversation-extraction-confirmed) says what a fact is. This document says how the Observer moves through a conversation. Paths are relative to `apps/server/src/agent/evolution/`.

| Part | State |
|-|-|
| Turn rows, discovery, per-turn corrections and memories, stored extractions, held turns, counted failures, the drain, follow-up fires for a backlog, delayed retries, a daily budget, the operator's catch-up | Built |
| The turn's own profile and channels, a token budget for context, the rest of the per-turn counts in the audit row and `/learned` | [Designed only](#rollout-step-1b-the-rest-of-the-design-proposed) |
| Letting Hindsight extract from raw turns | [Researched only](#hindsight-raw-retain-research) |

## How Far a Fire Reads `[confirmed]`

**A fire observes at most `TURNS_PER_PHASE` turns in each phase: 10 on an idle or follow-up fire, 3 on `/reflect`. [Follow-ups](#follow-ups-confirmed) read the rest, under a chain and a daily budget.** Turns that a spent budget or a lasting failure leaves stay in Postgres until the conversation's next fire: nothing sweeps them and nothing ages them out.

- **What starts a fire.** One chat reply arms one idle timer. A pipeline stage's reply arms none. A fire that leaves turns starts the next, and `/reflect` and a [catch-up](#catch-up) start one too.
- **How to recover turns left behind.** `cogmo observer backlog` lists them and `--send` has them read; or `/resume` the conversation and send `/reflect` or a message.
- **What shows it.** The audit row records the turns left and what reads them, `/learned` and `/reflect`'s reply say so, and a budget that stops a chain logs a warning.
- **What isn't affected.** Discovery inserts rows for every undiscovered turn, so the cap limits extraction only. Held turns take no place in it. The drain of [staged memories](memory.md#live-retains-via-staging-confirmed) is per user, so a later fire that may classify those picks them up.

## The Unit `[confirmed]`

<a id="the-unit-proposed"></a>

A **turn** is the `messages` rows of one conversation that share a `last_inbound_message_id`, the **turn cursor**. Its durable id is `(conversation_id, turn_cursor)`. Inbound ids are unique across conversations, so the cursor alone names the turn in external keys. It is not a foreign key.

| Part | Rows | Told apart by |
|-|-|-|
| Turn row | The newest user row `isTurnRowContent` accepts (`src/llm/content.ts`) | [Its content](prompt-caching.md#stored-shapes-confirmed) |
| Tool rounds | Assistant rows with `tool_use`, user rows with `tool_result` | Block type |
| Harness rows | The continuation prompt, the volume nudge | Harness tag |
| Reply | Assistant rows with text; the last is the final reply. A truncated, degraded or interrupted one counts | Role and block type |

- **Order.** Turns are ordered by their smallest row id, leaving out the user row of a failed chat or scheduled turn. A failed stage turn's row stays, since a restarted stage's turns share one cursor and are one unit. Grouping is by cursor, not adjacency, so a stage's rows interleaved with a chat turn's still form two turns.
- **Kind** is read once, at discovery, from the cursor's `inbound_messages.source`: `user`, or no row, is `chat`; the others are `scheduled` and `pipeline`.
- **Answered** means an assistant row carries the cursor. A turn's assistant rows commit in one transaction, so it becomes answered at once. An interrupted turn is answered.
- **Not a turn:** a cooldown reply, which writes no `messages` row, and a conversation summary.
- **A failed chat or scheduled turn** is no unit: its inbounds return to `pending`, and the turn that later answers them observes the words ([turn-batching.md → What reads the turn](turn-batching.md#what-reads-the-turn)).

### What each turn gets

| Turn | Corrections | Memories |
|-|-|-|
| Answered `chat` turn | Observed | Observed |
| Answered `scheduled` or `pipeline` turn | Skipped as `not_user_speech`: its user row is a task prompt. The user's reaction to its reply arrives in the next chat turn | Observed; the evidence check filters restated output |
| Unanswered | No row until a reply makes it answered | The same |

Residual: a conversation with turns from before the `turns` table may hold two answered turns for the same user words (a failed turn's retry that landed late). Both are observed, so the words count twice.

### Rendering a turn

`renderTurn` (`observation/turns.ts`) includes the turn row, the tool rounds (`[Tool: name(input)] → result`) and the replies, with the truncation notice. Images and documents render as `[Image: name]` and `[Document: name]`. Forwarded text stays inside its `<forwarded_message>` element. Left out: harness prompts, thinking, the turn context, and the results of `memory_recall` and `memory_reflect`, since extracting recalled memories would feed them back into themselves.

**Context.** The prompt holds the turn in `<turn>`, after an `<earlier_conversation>` holding the one answered turn before it: that turn's user text and final reply, each cut to 1,500 characters, head and tail. Either prompt gets it only when both turns hold [the words of one known origin](memory.md#whose-words-a-turn-holds-confirmed). A correction in turn N reacts to turn N−1's reply.

**Evidence.** Each extracted item carries a short verbatim quote, compared with case, whitespace and quote marks folded:

| Phase | The quote must appear in |
|-|-|
| Corrections | The turn's user text, typed or transcribed. Forwarded text and documents don't count |
| Memories | Any rendered text of the turn, tool results and forwarded text included. |

An item that fails is dropped and counted. So an item the model read in the context isn't counted again. The quote filters; it is never a key.

## State Machine `[confirmed]`

### Storage

`turn_observations` (`src/agent/store/schema/turn-observations.ts`), one row per turn and phase.

| Column | Type | Notes |
|-|-|-|
| `id` | UUIDv7 PK | The step's argument and the provenance reference |
| `conversation_id` | UUID NOT NULL | FK → `conversations.id` |
| `turn_cursor` | UUID NOT NULL | Not an FK |
| `turn_kind` | pgEnum NOT NULL | `chat`, `scheduled`, `pipeline` |
| `phase` | pgEnum `observation_phase` NOT NULL | `corrections`, `memories` |
| `status` | pgEnum `observation_status` NOT NULL | `pending`, `held`, `held_extracted`, `extracted`, `applied`, `failed`, `skipped` |
| `skip_reason` | pgEnum `observation_skip_reason`, nullable | Set exactly when `skipped`: `not_user_speech`, `empty`, `backfilled`, `aged_out`. Migrations alone write the last two, for turns read before turns had rows and turns then older than 30 days |
| `attempts` | integer NOT NULL | Counted failures |
| `failure_kind` | pgEnum `observation_failure_kind`, nullable | `context_overflow`, `refusal`, `output_cut_off`, `parse`, `rejected`, `exhausted`. Set exactly when `attempts > 0` |
| `failure_message` | TEXT, nullable | Set exactly when `failure_kind` is |
| `extraction` | JSONB, nullable | `TurnExtractionSchema`; memories only |
| `updated_at`, `created_at` | TIMESTAMPTZ NOT NULL | |

`UNIQUE (conversation_id, turn_cursor, phase)`, and a partial index on `(conversation_id, phase)` over the four open statuses. The CHECK `chk_turn_observations_state` ties each status to its data:

- `skip_reason` exactly when `skipped`; `failure_kind` and `failure_message` exactly when `attempts > 0`; `failed` only with `attempts > 0`;
- `not_user_speech` only for corrections of a non-chat turn;
- `held`, `held_extracted`, `extracted` and any extraction only in the memories phase;
- a memories row has an extraction in `held_extracted`, `extracted` and `applied`, never in `pending`, `held` or `skipped`, and may keep one in `failed`.

**Why a table of its own.** On `messages` it would put mutable state on append-only rows. One row per phase lets the phases fail independently, and a new phase is a new enum value.

**Deleting a conversation** has to delete its observation rows first: the foreign key has no `ON DELETE` action. Nothing deletes one today.

**Why not a high-water mark** per conversation. Message ids are minted inside transactions that commit out of order, so a mark passes rows that commit later with smaller ids, and nothing reads them. Discovery is an anti-join over turns without a row, so it finds a turn whenever its reply commits.

<a id="slice-1a"></a>

### Corrections by Turn

```mermaid
stateDiagram-v2
  [*] --> pending: discover (answered chat turn)
  [*] --> skipped: discover (not_user_speech)
  pending --> applied: rule writes committed
  pending --> skipped: no user text (empty)
  pending --> pending: counted failure, attempts < 3
  pending --> failed: attempts = 3, or a terminal failure
  applied --> [*]
  failed --> [*]
  skipped --> [*]
```

| From | To | By | Guard |
|-|-|-|-|
| — | `pending`, or `skipped` (`not_user_speech`) | `discoverTurns` | `INSERT … ON CONFLICT DO UPDATE` with a no-op SET |
| `pending` | `applied` | `applyTurnCorrections`, the first statement of the transaction that writes the rules | `WHERE id = $1 AND status = 'pending'` |
| `pending` | `skipped` (`empty`) | `skipEmptyTurn`, before any model call | The same |
| `pending` | `pending`, or `failed` at the third count or on a terminal failure | `recordTurnAttempt` | `… AND attempts = $seen` |

**Keys.** A turn's rule writes commit with its row's move to `applied`, so a correction counts once per turn that carries it, however many fires read the conversation. One extraction moves a rule once: a contradiction wins over a reinforcement, and repeats collapse.

`steering_rules.contradicted_in_turn_id` keys a contradiction on the turn, by its first message, so a rule doesn't depend on the Observer's rows. The first contradiction of a rule still learning resets it and records the turn. One from any other turn, in this conversation or another, retires it, unless the rule was stated since. One from the recorded turn changes nothing. A turn read late is weighed by its own date ([Read late](#read-late)).

<a id="slice-2a"></a>

### Memories by Turn

```mermaid
stateDiagram-v2
  [*] --> pending: discover (answered turn)
  pending --> held: the fire's profile is bound
  held --> pending: released
  pending --> skipped: renders empty
  pending --> extracted: extraction stored
  pending --> pending: counted failure, attempts < 3
  pending --> failed: attempts = 3, or a terminal failure
  extracted --> held_extracted: the extraction's profile is bound, and it holds a fact
  held_extracted --> extracted: released
  extracted --> applied: retain acknowledged, or no fact to retain
  extracted --> extracted: counted failure, attempts < 3
  extracted --> failed: attempts = 3 (extraction kept)
  applied --> [*]
  failed --> [*]
  skipped --> [*]
```

| From | To | By | Guard |
|-|-|-|-|
| — | `pending` | `discoverTurns` | The same upsert |
| `held` | `pending` | `releaseHeldTurns`, when the fire's profile isn't bound | The conversation's `held` rows |
| `held_extracted` | `extracted` | `releaseHeldTurns`, for rows whose extraction's profile isn't bound | `WHERE id = ANY($1) AND status = 'held_extracted'` |
| `pending` | `held` | `holdTurn` | `WHERE id = $1 AND status = 'pending'` |
| `pending` | `skipped` (`empty`) | `skipEmptyTurn` | The same |
| `pending` | `extracted` | `storeTurnExtraction` | The same |
| `extracted` | `held_extracted` | `retainTurnMemories`, before the retain | `WHERE id = $1 AND status = 'extracted'` |
| `extracted` | `applied` | `retainTurnMemories`, once Hindsight acknowledges, or at once with no fact to retain | The same |
| `pending`, `extracted` | the same, or `failed` | `recordTurnAttempt` | `… AND status = $from AND attempts = $seen` |

**The stored extraction** (`observation/turn-extraction.ts`) holds the items, the run id, how many items the evidence check dropped, and the profile it ran under, with whether it saw the user's rules. It is written once, by `pending → extracted`, and never rewritten or cleared.

**Keys.** Item `i` retains under the document id `observer:turn:<turn_cursor>:<i>`. A retain replaces by document id and the stored items never change, so a re-send, which needs no model call, names the same documents with the same content. `network:`, `compartment:` and `trust:` tags come from the item, the origin from [the turn's rows](memory.md#whose-words-a-turn-holds-confirmed).

#### Held

A profile is **bound** when it doesn't see the user's instruction rules (`admitsFirstParty`) and one of the user's own `memory` rules is global or scoped to it (`bindsUnseenUserRule`). Its model can't be shown the rule, so it can't honour it.

- **Before the model call,** a bound fire moves the turn to `held` and calls no model.
- **Before the retain,** when the profile the extraction ran under is bound and the extraction holds a fact, the turn moves to `held_extracted` and nothing is retained. The test is the extracting profile's, because the prompt was that profile's.
- **Release** runs before the plan. `held` returns to `pending` once the fire's profile isn't bound. `held_extracted` returns to `extracted` only once the rule that binds its extracting profile is retired.

### Illegal transitions

Nothing leaves `applied`, `failed` or `skipped`, and no store method expresses any transition missing from the tables. Every guarded write of one row returns `transitioned` or `stale`; the two bulk releases return how many rows moved. `$seen` is fixed before the write, so a re-run of an attempt whose write committed matches nothing and counts once.

## One Fire `[confirmed]`

<a id="steps"></a>

### Steps

`runObserver` (`observer.ts`) is one pure sequence over the fire's steps. Two callers run it:

- **`conversation/idle`** and **`observer/backlog`** start `observerWorkflow`, as the functions `observer` and `observer-backlog`, on one lane of one run per conversation, each step an activity with 2 attempts. Database steps time out after 1 minute, model and Hindsight steps after 15, heartbeating every 10 seconds under a one-minute timeout. `runId` is the workflow id.
- **`/reflect`** (`trigger-reflection.ts`) calls each step once, in-process and beside the lane, with a fresh uuid as `runId`. A step that throws ends the fire, counts nothing and is only logged, so the user gets no answer (`todo.md`); a failure the turn caused is [counted](#which-failures-count) as on idle.

| | Step | What it does |
|-|-|-|
| 1 | `loadObserverFire` | Reads the conversation, its profile and channel types, and resolves the model. No conversation, or a [private profile](#private-profiles-confirmed): the fire returns `skipped`. A model that doesn't resolve fails the run, with no audit row |
| 2 | `discoverCorrectionTurns` | In one transaction, inserts the undiscovered turns' rows and plans the oldest `pending` ones |
| 3 | `observeCorrectionTurn`, per planned turn | Extraction and apply |
| 4 | `consolidateCorrectionRules` | Only when, after the last applied turn, the fire's profile may be shown more than 20 live learned rules. It merges those ([evolution.md](evolution.md#scope)) |
| 5 | `discoverMemoryTurns` | Releases held turns, then discovers and plans `pending` and `extracted` ones |
| 6 | `observeMemoryTurn`, per planned turn | Holds, skips or extracts; then retains, outside any transaction, waiting at most two minutes. The wait ends and the request goes on, so Hindsight can still accept a retain the fire reported as `retain_unavailable`; the re-send names the same documents |
| 7 | `loadPendingMemoryBatch`, `classifyPendingMemoryBatch`, `retainPendingMemoryBatch`, `deletePendingMemoryBatch` | The [drain](memory.md#live-retains-via-staging-confirmed) of at most 100 staged rows. Classifying and retaining re-read their rows by id |
| 8 | `recordObserverEvent` | The [audit row](evolution.md#audit-log--manual-trigger-confirmed), unless nothing was planned or staged, no phase failed and the follow-up verdict is `none` (`nothing_new`). It is keyed on the workflow's execution, `<workflowId>@<runId>`, since a rebuilt Temporal can start a workflow id again |
| 9 | The [follow-up](#follow-ups-confirmed)'s send | After the audit row, so the next fire's daily budget counts this one |

`recordObservationAttempt` runs after a turn's step that failed for good for a [counted](#which-failures-count) reason.

**The conversation's current profile** and active channel types serve the whole fire: its model extracts, and its rules apply.

**Payloads** hold ids, counts, enums and verdicts. Message text, extractions, memory content and names the user chose stay in Postgres.

### The walk

`walkTurns` (`observation/walk-turns.ts`) takes a phase's plan in turn order and stops at the first outcome that isn't a clean move, so a later turn is never applied ahead of an earlier `pending` or `extracted` one. A held turn is the exception: the walk passes it, and it is applied after later ones once its rule releases it.

| Outcome | Then |
|-|-|
| `applied`, `held`, `skipped`, `done` (the row had moved on before the step began) | Next turn |
| `taken` (this step's guarded write lost to another run), `retryLater`, `failed` | Stop the phase |
| The step, or discovery, failed for good | Stop the phase and name it in `failedPhases` |

The turns already applied keep their counts, and the fire's later phases still run. Stopping at a `failed` turn, though it can't succeed, bounds an account-wide error misread as the turn's to one `failed` turn per phase per fire.

### Which failures count

A turn's row counts only failures the turn caused, so an outage or an expired key doesn't fail turns.

| Failure | Kind | Effect |
|-|-|-|
| The request outgrew the context window, a refusal, a cut-off reply | `context_overflow`, `refusal`, `output_cut_off` | `failed` at once |
| Output that doesn't parse after `chatTyped`'s repair | `parse` | Counted; `failed` at `MAX_TURN_ATTEMPTS` (3) |
| A request the provider clearly refuses for its own content or size (`isRejectedRequest`): a documented code that says so, a 413, or a 422 whose error is plain text | `rejected` | The same |
| The step failed for good outside the extraction call and the retain (`internal`), or ran past its timeout (`timed_out`) | `exhausted` | Counted, on the status and count the plan read |
| Anything else out of the extraction (`extraction_unavailable`): an outage, a rate limit, a key, billing, an unknown model, any other 4xx, a bug in the prompt build | — | Retried, then the phase stops; uncounted |
| Hindsight refuses or misses a retain (`retain_unavailable`) | — | The same. A 4xx can be account-wide, so it isn't the turn's |
| The model doesn't resolve (`config`), or the worker died (`worker_lost`) | — | The phase stops; uncounted |

A step returns the typed kinds as a `Result` (`ObserverStepError`), which `resultActivity` converts once; `readStepFailure` reads them back. A counted failure's message is stored in `turn_observations.failure_message`, a provider's or a parser's words included; every other failure is logged without its text, by its class, codes and stack frames (`loggableError`) or by its step and kind, and no text reaches Temporal.

## Failure Modes `[confirmed]`

| # | Crash, race or deploy | State left | Why it is safe, or the residual |
|-|-|-|-|
| a | Inside a step, before its extraction or apply commits | `pending` | The retry calls the model again; nothing was written |
| b | After `applied`, `held` or `skipped` commits, before Temporal records the step | That status | The re-run returns `done`. Residual: the audit row misses what that turn did |
| c | After `extracted` commits, before Hindsight acknowledges | `extracted` | The retry retains the stored items without a model call |
| d | Hindsight acknowledges, then the step fails before `applied` commits | `extracted` | The retry re-sends the same documents. Residual: a rule binding the extracting profile set in between moves the row to `held_extracted` with its facts already retained |
| e | A counted failure, and a crash after its count commits | `attempts + 1`, or `failed` | The re-run is the next attempt, so a crash can spend one early |
| f | A failure that isn't the turn's, for as long as its cause lasts | Unchanged | The conversation's walk stalls at that turn, and delayed follow-ups retry it within the chain's budget. Residual: a turn whose request is always refused without clearly naming its content or size (a plain 400, a 403, an unknown code, a 422 with an error object), or a batch Hindsight always refuses, stalls it for good. [Step 1b](#pauses-and-counted-refusals) decides the second |
| g | A turn that keeps failing outside the extraction and its inputs (a throw while loading the provider or the compartments reads as `extraction_unavailable`, row f; a provider that isn't configured as `config`) | `failed` after 3 fires | It holds the later turns for 3 fires, each up to 2 attempts of 3 provider calls. A memories turn can take a fourth: a step that stored its extraction before failing moved the row past the status the plan read, so that fire counts nothing. A memories row can reach `failed` with its facts retained |
| g′ | A turn whose request the provider clearly refuses, on every attempt (`rejected`) | `failed` after 3 counted attempts | It holds the later turns until then, usually for 3 fires. Residuals: the next turn can carry the refused one as its context and fail the same way; a 422 about a setting counts too when its `error` is plain text, since the SDK drops a code beside it. Once the cause is fixed, `UPDATE turn_observations SET status = 'pending', attempts = 0, failure_kind = NULL, failure_message = NULL WHERE status = 'failed' AND failure_kind = 'rejected'` puts the turns back for the next fire |
| h | Two fires at once: `/reflect` beside a lane run | Each row moves once | Both may call the model for one turn. The second's guarded write raises `40001`, retries and finds the row moved: `taken`. Residual: one duplicate model call; and a retain beside a run that moves the row to `held_extracted` or `failed` leaves its facts retained |
| h′ | Between the release of held turns and discovery, which commit separately | Rows released, no plan recorded | The step's retry finds nothing to release and plans the released rows, up to the cap; its count of releases reads 0 |
| i | A turn's reply commits after discovery's snapshot | Not discovered | The next fire's anti-join finds it |
| j | A follow-up budget spent, or held turns, in a conversation nobody returns to | Unchanged | [Residual](#how-far-a-fire-reads-confirmed) |
| k | A rule merged or retired between extraction and apply | `applied` | Counted as `unknownRuleReinforcementsSkipped` |
| l | A memory rule set after the extraction read the rules, under a profile that sees them | `applied` | Residual: it binds from the next turn on |
| m | The conversation's profile changes between fires | Extracted under the fire's profile | Residual until step 1b: a turn's facts follow the rules of the later profile. They keep [the class they were spoken under](memory.md#whose-words-a-turn-holds-confirmed) |
| n | Hindsight accepts an async retain, then fails to process it | `applied` | Residual ([liveness.md](liveness.md) watches stuck operations) |
| o | `recordObserverEvent` commits, then its attempt fails | One audit row | The row is keyed on `evolution_events.run_id`, so the retry returns it. Residual: a call scheduled by a release without the key carries no run id, and its retry inserts a second row |
| p | The classifier fails for a staged row in the drain | The row stays staged | The fire counts it as `unclassified`, with no failed phase. Residual: a row that always fails takes a place in every batch |
| q | A worker rebuilds the workflow, or a deploy finds one open | Unchanged | It replays. A changed step result is additive, and changed steps go behind `patched()` |
| r | A worker shutting down on a step's last attempt | `attempts + 1` | Residual: read as `internal`, so a deploy can count against a turn |

**Cost.** One model call per turn and phase. Discovery scans the conversation's message rows (ids, roles, cursors) on every fire; content is read for the planned turns and each one's context turn.

## Private Profiles `[confirmed]`

A conversation under a [private profile](agents.md#private-profiles-confirmed) is not observed. `loadObserverFire` returns `skipped: private_profile`, which `/reflect` shows, and `discoverTurns` returns an empty plan for a conversation switched to such a profile while a fire runs. No row is written for its turns: the profile says why, and it can't change.

- Rows from before the mark stay as they are, open ones included.
- A fire the mark overtakes may finish the turns it had planned.
- The drain is part of the fire, so it waits for the next idle of a conversation whose profile isn't private. A user who chats only in private ones leaves a scheduled skill's writes staged.

<a id="follow-ups-proposed"></a>

## Follow-ups `[confirmed]`

A fire takes at most `TURNS_PER_PHASE` turns per phase, and a conversation that has ended gets no further idle fire. So a fire that leaves turns asks for the next one itself, on the conversation's lane, until the turns are read or a budget stops it. `decideFollowUp` (`observation/follow-up.ts`) reads where each turn phase ended:

| Fire ends with | Follow-up |
|-|-|
| The daily budget spent, and turns waiting | `daily_budget`: delayed until enough of the counted fires leave the 24-hour window, plus up to 30 minutes by conversation id, so that waiting conversations don't all start in one second |
| A phase that failed, or stopped on `retryLater` or `taken` | `delayed`, by 30 minutes |
| Turns left in a phase that moved at least one | `immediate` |
| None of these, or only held turns | `none` |
| Any but `none`, at chain 20 | `chain_budget`: nothing is sent |

A phase that moved no turn starts nothing by itself, since the next fire would plan the same ones. A held turn has left the plan, so it neither counts as left nor keeps a chain going. A fire that fails as a whole (its model doesn't resolve, its audit row can't be written) asks for a delayed follow-up before it fails; under `/reflect` it asks for none: the error is logged, and the turns wait for the next idle fire.

**Events.** The `observer-backlog` function runs `observerWorkflow` on `observer/backlog { conversationId, chain }`, in the lane `observer` uses, so one run per conversation reads at a time and a message that arrives during a chain is read after the turns before it. A conversation can have two chains, an idle fire's and a catch-up's: their fires take turns on the lane, and each chain ends once nothing is left. The event's id is `observer-follow-up:<runId>`, where `runId` is the fire's workflow id: one run sends at most one, and a repeated send starts nothing. A delayed one goes first to `observer-backlog-delay`, as `observer/backlog-delayed { conversationId, chain, runId, delaySeconds }` with id `observer-follow-up-delay:<runId>`. That function sleeps on a server timer and then sends `observer/backlog`. It takes no lane, so it holds up no other fire. Whether the profile is private is read when a fire starts, not when it was queued.

**Chain budget.** `conversation/idle`, `/reflect` and a catch-up start a chain at 0, and each follow-up carries `chain + 1` up to `MAX_FOLLOW_UP_CHAIN` (20), about 200 turns per phase. Delayed follow-ups count too, so an outage longer than about ten hours ends the chain. The turns left then wait for the next idle fire or a catch-up.

**Daily budget.** Discovery sums the turn model calls in the audit rows of the user's fires of the last 24 hours (`listFireCalls`, `dailyBudget`), and at `OBSERVER_TURN_CALLS_PER_DAY` (400) plans nothing. A fire's `modelCalls` counts one per turn whose step went as far as the extraction call, including a turn held after it and one already finished, by a lost attempt or by a `/reflect` beside the fire. So it can overcount, as it does for a turn that failed before the call. A fire under the budget may pass it by its plan, at most 20 calls per fire in flight. Not counted: a fire that died before its audit row, and a step's own retries and repairs.

**Visible.** The audit row records the turns left and the follow-up's kind, and `/learned` shows both. Either budget stopping a chain logs a warning with the turns left per phase.

<a id="catch-up"></a>

**Catch-up.** Nothing sweeps old conversations on its own. `cogmo observer backlog` lists every conversation with unread turns and how many each phase has, and changes nothing: it doesn't migrate the database either. It counts what a fire would read, so a held turn counts once no rule holds it, and the conversations of private profiles are left out. With `--send` it starts a chain for each, oldest first, 15 seconds apart, as far as the user's daily budget has room for their unread turns; the rest wait for another run of the command. The last conversation started may pass the budget, and its chain then waits for it.

<a id="read-late"></a>

**Read late.** A follow-up or a catch-up can read a turn long after it took place, so each phase uses the turn's own date, its first message's `created_at`:

- **Facts** go to Hindsight with it as their `timestamp`, and the extraction prompt gives it as the day to read "tomorrow" or "last week" against, in the user's time zone.
- **Corrections** don't override what was said since. `steering_rules.stated_at` is when the statement a rule rests on was made. A reinforcement from before the recorded contradiction is `stale`. A correction, contradictions included, whose rule was withdrawn after its turn is dropped. The recorded contradiction is never newer than the last statement, so a contradiction of a rule still learning falls in one of three places (`contradictLearningRule`):

  | The contradicting turn is | Outcome |
  |-|-|
  | Older than the recorded contradiction | `unchanged` |
  | Older than the last statement only | `recorded`: it replaces the recorded one, and the statement keeps its count |
  | Newer than both | `reset`, or `retired` when another turn was recorded before |

  `# Rules` orders ties by `stated_at`, so a rule learned late from an old turn doesn't lead a newer one.

Residuals:

- An old correction worded unlike the rule withdrawn since is learned as a new rule, which stays out of the prompt until a second turn repeats it.
- A contradiction acts only on a rule still learning when it is read. Read before the rule exists, or once it is live, it leaves no trace; read before the statement that would first have taken the rule live, it counts. The rule then comes to the statements since the last contradiction that did act. In every other order it comes to what reading in order does (`apply-corrections-order.test.ts`).
- Going live drops the recorded contradiction, so a statement from before it, read later still, adds to a live rule's count. That count only weighs a merge.
- Read out of order, a contradiction can retire a rule where in order it only resets it, or the reverse. Either way no statement from before counts, and it takes two new ones.
- Rules from before `stated_at` that nothing contradicted or retired are dated by their row's `created_at`, and a learning one reinforced since a contradiction by the migration.

**Failure modes**

| Crash or retry point | Resulting state | Why it is safe, or the residual |
|-|-|-|
| The audit row commits, then the worker dies before the follow-up is sent | The row | The workflow resumes at `emit`, which is retried until Temporal takes it. Under `/reflect` a send that fails is logged and named in the reply, though the row still names the follow-up, and the turns wait for the next idle fire |
| `observer-backlog-delay` is terminated in its sleep, or its send is repeated | Unchanged | Terminated, it sends no follow-up: the next turn's idle fire, a `/reflect` or a catch-up resumes. A repeated send has the same event id and starts nothing while Temporal retains the run it started; after that, the extra fire only moves rows still open |
| A deploy finds a fire open from before follow-ups existed | The run finishes without one | Its `emit` is behind `patched("observer-follow-ups")` |

<a id="rollout"></a>

## Rollout step 1b: The Rest of the Design `[proposed]`

None of this is built, except where marked. `todo.md` calls it step 1b.

### Pauses and counted refusals

`PhasePause` names why a phase stopped without the turn's fault: `auth` (401, 403), `billing` (402, or a billing 400), `model_not_found` (404), `config`, `unavailable`, `daily_budget`. Each counts no attempt and gets a delayed follow-up. The extraction call's `rejected` failure is [built](#which-failures-count). A 4xx from Hindsight that no rule places becomes one too, so a batch that is always refused fails its turn after three fires instead of stalling the walk (row f).

### The turn's own profile and channels

Extraction uses the profile stamped on the turn's rows, for the model and the visible rules, and the channel types in its turn context, falling back to the conversation's active channels only for a turn row with no stored context: an empty set would make a channel's correction global. A `/profile` switch then affects only later turns (row m).

### Context budget

The turn gets up to half of the extraction model's budget and the context a quarter, filled in this order: the previous turn's reply, its user text, the newest summary whose `through_message_id` precedes the turn's first row (not the conversation's latest, which could show the model later exchanges), the turn before it. A turn over its share loses tool results first, then tool inputs, replies, and the user's text last. What was cut is stored with the extraction and counted. A model that can't hold the prompt and a minimal turn fails the turn as `context_overflow`; one that can't fit the context sends the turn without it.

### Separate steps

Extraction, apply and the counted attempt become steps of their own, and corrections store their extraction as memories do, with rule labels already resolved to ids: a label is a position among the rules of the moment, so resolving it at apply could name another rule. The CHECK exempts the corrections rows applied before.

### Superseded and unanswered turns

`superseded` skips a turn whose words a later turn re-batched, when that turn is answered and not itself superseded. Otherwise, with B covering A and C covering B but not A, skipping both would lose A's words; so discovery decides the newest turn first. `unanswered` records a turn that got no reply and reopens if one lands. Both concern history from before the `turns` table, where a batch could be answered twice.

### Audit and Read Surface

`EvolutionEventPayloadSchema` gains `turns`, optional so older rows parse. `remaining` (null when discovery failed) and `modelCalls` are built, beside `followUp`; the other counts are not:

```typescript
interface PhaseTurnCounts {
  readonly applied: number;
  readonly held: number;
  readonly retried: number;       // attempts recorded, still retryable
  readonly failed: number;
  readonly skipped: Readonly<Partial<Record<SkipReason, number>>>;
  readonly taken: number;
  readonly truncated: number;
  readonly droppedNoEvidence: number;
  readonly paused: PhasePause["kind"] | null;
  readonly remaining: number | null;  // non-terminal turns beyond this fire's plan
  readonly modelCalls: number;    // extraction calls this fire made; the daily budget sums it
}
interface TurnsPayload { readonly corrections: PhaseTurnCounts; readonly memories: PhaseTurnCounts }
```

`corrections` and `memories` keep their item counts. `failedPhases` keeps meaning a phase-level failure: consolidation, drain, a plan that couldn't be read, or a turn phase stopped by a thrown step. `messageCount` is the conversation's message count ([One Fire](#one-fire-confirmed)).

- **Fires that write a row.** A fire writes a row when it made progress, made a model call, paused a phase, or the drain moved rows. Otherwise it returns `skipped: "nothing_new"`, which replaces `too_short` and `MIN_MESSAGES_FOR_EXTRACTION`. A short conversation's turns are observed like any other's.
- **`/learned`.** It says how many turns a fire left and what reads them; the turns held and a pause (`paused: auth`) join the digest line, and the per-reason counts the detail view.

## Hindsight Raw Retain `[research]`

<a id="hindsight-raw-retain-proposed"></a>

Could Hindsight extract facts from raw turns, instead of Cogmo extracting them and Hindsight extracting again from each? Researched against Hindsight 0.10.1; check again before acting.

**Possible, not a drop-in; Cogmo keeps its own extraction.** A turn would be one document under `observer:turn:<turn_cursor>`, replaced on a re-run, with per-fact `network`, `compartment` and `trust` tags through the bank's `entity_labels`. It would remove one extraction pass. Against it:

- Hindsight steers extraction per bank or strategy only, so rules visible per profile need one strategy each, a copy that can drift. Holding stays Cogmo's.
- A label outside the list is dropped silently, where Cogmo's schema rejects and repairs.
- Removing a compartment leaves old facts labelled, in two places.
- Hindsight yields `world` and `experience` facts; `observation` comes only from its consolidation, and `opinion` is gone. Cogmo's networks would become prompt-described labels, on the Hindsight server's model rather than the profile's.
- Staged memories still need classifying.

## Decisions

- **One model call per turn.** It costs an estimated 2–3× the input of one call over the whole transcript. Several turns per call, each keeping its row, comes only if real days cost more than that.
- **Scheduled and pipeline turns are observed for memories.** The evidence check filters restated output, and the cap bounds the cost.
- **No operator retry for a `failed` turn** until a real one needs it.
- **`/reflect` is synchronous,** capped at 3 turns a phase.
- **No sweep of dormant conversations.** What follow-ups leave waits for the conversation's next turn, a `/reflect` or the operator's catch-up.
