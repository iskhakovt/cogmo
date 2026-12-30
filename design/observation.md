# Observation by Turn `[proposed]`

The Observer ([evolution.md](evolution.md#observer-and-consolidation-confirmed), [memory.md](memory.md#observer-pattern-post-conversation-extraction-confirmed)) extracts corrections and memories from a conversation's **turns**, one turn at a time and in order. Each turn and phase has a state row. Every write is keyed on the turn's durable identity, and nothing the model produces is used as a key. The idle trigger stays as the debounce. Each fire works through the turns not yet observed, up to a cap, and asks for a follow-up fire while a backlog remains.

This is a document of its own because it specifies a data model, a state machine and a failure contract that both extraction phases share ([state-machines.md](../.agents/rules/state-machines.md)). evolution.md and memory.md keep the extraction semantics (what a correction is, what a fact is, the rules each obeys) and link here for how the Observer moves through a conversation.

Industry practice it follows:

- **Mem0** extracts from each new user/assistant exchange, given a running summary and the last ~10 messages.
- **Zep/Graphiti** ingests one episode at a time, keyed by episode id.
- **LangMem** debounces before extracting.

## The Unit `[proposed]`

### Definition

A **turn** is the set of `messages` rows in one conversation that share a `last_inbound_message_id`, the **turn cursor**. Both writers stamp every row they write for a turn with that cursor:

- **Chat turns.** The turn workflow's `prepareTurn` (`src/agent/handle-message/record-user-message.ts`) and `persistTurn` (`src/agent/handle-message/persist-turn-rows.ts`) use the batch's last inbound.
- **Pipeline stage turns.** `prepareStageTurn` (`src/agent/pipeline/prepare-stage-turn.ts`) and `persistTurn` use the stage's prompt inbound.

No other code inserts messages: `TranscriptStore.insertMessage` and `insertMessages` (`src/agent/store/transcript.ts`) are the only writers.

**Identity.** A turn's durable id is `(conversation_id, turn_cursor)`. Inbound ids are UUIDv7 and unique across conversations, so the cursor alone also names the turn. That is what external keys (Hindsight document ids) use. The cursor is not a foreign key: `inbound_messages` rows are its source, but `messages` never referenced them.

**Parts of a turn.** All of them share the cursor:

| Part | Rows | How it is told apart |
|-|-|-|
| Turn row | The newest user row that `isTurnRowContent` (`src/llm/content.ts`) accepts (no `tool_result` block, no block tagged with a `HARNESS_ROW_TAGS` value), as `TranscriptStore.findUserMessageByInbound` finds it | Content predicate; `NOT_TURN_ROW_JSONPATH` in SQL |
| Earlier duplicate turn rows | Older user rows the same predicate accepts, in history that predates `turns`, left when the insert re-ran after its commit | Same predicate, not the newest |
| Tool rounds | Assistant rows with `tool_use` blocks, and user rows with `tool_result` blocks | Block type |
| Harness rows | The continuation prompt (user `text`, `harness: "continuation"`) and the volume nudge (`tool_result`, `harness: "volume_nudge"`) | Harness tag |
| Reply | Assistant rows with text. The last one is the final reply, which may carry a `truncation_notice` block or be the degraded reply | Role and block type |

**Order.** Turns are ordered by the smallest row id in each group. Rows are UUIDv7, and a turn's turn row is written before its replies, so this is arrival order. Grouping is by cursor, not by adjacency, so a pipeline stage's rows interleaving with a chat turn's still form two turns.

**Kind.** Read once, at discovery, from `inbound_messages.source` for the cursor, and stored on the observation row:

- `user` gives a `chat` turn;
- `scheduled` gives a `scheduled` turn;
- `pipeline` gives a `pipeline` turn;
- a missing inbound row gives `chat`. Rows go missing in fixtures, before inbound buffering, and when `TransportStore.removeChannel` (`src/transport/store/index.ts`) or `cogmo setup` reset (`src/setup/reset.ts`) deletes a channel's sessions with their inbounds, which are all `user` inbounds.

**Answered.** A turn is answered when at least one assistant row carries its cursor. `persistTurn` writes all of a turn's assistant rows in one transaction, so a turn becomes answered atomically. The only rows that can join an answered turn later are duplicate replies (edge case 3), from history before PR 0 or before `turns` (Late replies): `completeTurn` writes a turn's reply once ([turn-batching.md](turn-batching.md)).

**Batch range.** A turn admitted under [turn-batching.md](turn-batching.md) names its rows in its `turns` row, and a row is in at most one completed turn, so its words reach one answered turn. A failed chat turn's user row is no unit of its own: its rows return to `pending`, and the turn that later answers them observes the words ([turn-batching.md → What reads the turn](turn-batching.md#what-reads-the-turn)). The range below applies to `handle-message` turn rows that predate `turns`: `messages.first_inbound_message_id` is the batch's first inbound and the cursor its last, so `[first_inbound_message_id, last_inbound_message_id]` holds the inbounds that turn re-read. Nothing writes the column for a turn with a `turns` row; it is NULL on every other row (assistant, tool and harness rows, pipeline stage prompts) and on turn rows written before PR 0.

**Covered.** A later non-pipeline turn row B covers a `chat` or `scheduled` turn A when B re-batched A's inbounds: B was admitted while A was unanswered, and the same words sit in both turn rows. The test is `B.first_inbound_message_id <= A.cursor < B.last_inbound_message_id`. For a B written before PR 0 (NULL range start) it falls back to row order, `A.cursor < B.last_inbound_message_id AND B.id < A.firstAssistantId`, which is sufficient but misses a B whose turn row committed after A's reply. Covering happens in history that predates `turns`, when a failed turn's retry landed after the next turn started ([Late replies](#late-replies)).

**Superseded.** A is superseded when a turn covering it is answered and not itself superseded, so the words are observed there and only there. A covering turn that is unanswered observes nothing, and A's words reach no later turn: in that history the next turn re-batched only the inbounds above the newest reply's cursor, and that reply is A's. Discovery therefore decides turns newest first: a covering turn's disposition is known before the turns it covers, from its row if it has one (`superseded` is terminal, so a decided row never changes) or from the same pass.

**Profile.** Every row of a turn carries the turn's `profile_id` snapshot (design/transport/overview.md → Profile and Model Stamping). The Observer uses the **turn's** profile, not the conversation's current one, for:

- the extraction model (`extractionModel ?? model`);
- `seesUserRules` (`admitsFirstParty`);
- the `profile_class` tag.

A `/profile` switch mid-conversation therefore observes each turn under the profile it ran under.

**Channels.** Correction scoping reads the turn's `turn_contexts.context.channelTypes` (keyed to the turn row, read through `TranscriptStore`). It falls back to `TransportStore.getActiveChannelTypes` only for a turn row with no stored context.

### Disposition at discovery

| Group | Disposition |
|-|-|
| Answered `chat` turn, not superseded | Observed in both phases |
| Answered `scheduled` or `pipeline` turn, not superseded | Memories observed. Corrections skipped as `not_user_speech`: its user row is a task prompt, not the user's words. The user's reaction to its reply arrives in the next chat turn, which carries this turn as context. |
| Answered, superseded (`chat` or `scheduled`) | Skipped in both phases as `superseded`. Its words are observed in the covering turn. |
| Answered, not superseded, covered by an unanswered turn that is last | Not discovered: the covering turn is in flight or awaiting its retry. Once it is answered, A is superseded; once it is unanswered and not last, A is observed. |
| Answered, last message older than `BACKFILL_MAX_AGE`, found only by the backfill | Skipped in both phases as `aged_out` ([Backlog and Backfill](#backlog-and-backfill-proposed)) |
| Unanswered, not last | Skipped in both phases as `unanswered`. Not terminal: discovery reopens it if assistant rows appear (a late retry). |
| Unanswered and last | Not discovered: in flight, or awaiting its retry. A later fire decides. |

A turn is **last** when no later non-pipeline turn row exists. Pipeline stage prompts don't count, so a pipeline stage turn after an unanswered covering turn doesn't end the deferral of the turns it covers.

An unanswered **chat** turn's words reach the next chat turn, which admits its rows once they are `pending` again ([attachments.md](transport/attachments.md)), and an unanswered scheduled turn's prompt reaches the next scheduled turn the same way: a batch is one source class, the other class waiting for the turn after. A pipeline stage that kept nothing wrote only a prompt the pipeline authored.

### Late replies

In history that predates `turns`, a failed turn's retry could run between a younger turn's steps, so it may hold a reply for inbounds the younger turn re-batched, so one user sentence sits in two turn rows; observed in both, a contradiction counted twice retires a learning rule ("any other turn retires").

- **Root fix: explicit membership** ([turn-batching.md](turn-batching.md)). Admission claims rows into one `turns` row per run, so no two runs answer one batch; a run whose turn failed while it lived reads `failed` before each iteration and at persist, and writes nothing ([turn-workflow.md → Failure modes](turn-workflow.md#failure-modes)).
- **Batch range.** A turn row that predates `turns` carries its batch range where PR 0 wrote one, which the Covered test reads.
- **Backstop here.** `superseded` is the Covered test, evaluated at discovery once both turn rows exist and the covering turn is answered, so it catches history from before `turns` (by the range, or the row-order fallback before PR 0). The covering turn observes the words once. Residual: facts in the superseded reply's tool output are not extracted.

Pipeline stage turns need neither: admission never claims `pipeline` inbounds (`batch_status` `exempt`).

### Rendering a turn

- **Included:** the turn row, the tool rounds, and the replies.
- **Dropped:**
  - earlier duplicate turn rows;
  - harness prompts (`isHarnessPrompt`, `src/llm/content.ts`);
  - images and thinking blocks;
  - the turn context's rendered block. Recalled memories are reference data from Hindsight, so extracting them again would feed memories back into themselves.
- **Kept:** the truncation notice, which is part of the reply.
- **Tool calls** render as `[Tool: name(input)] → result`, as `formatTranscript` (`src/agent/evolution/extract-corrections.ts`) does today.
- **Forwarded text** stays inside its `<forwarded_message>` element.

### Edge cases

1. **Debounced batch.** Several inbounds give one turn row, and the cursor is the batch's last inbound.
2. **Duplicate turn row** (in history that predates `turns`, an insert re-run after its commit). The group still has one cursor and one turn, and the newest turn row is the one rendered.
3. **Duplicate reply rows** (a persist re-run after its commit before PR 0, or two overlapping runs of the same batch). The turn renders them twice, but it is still one unit with one extraction. Apply collapses that extraction's items on the same target, so the turn reinforces or contradicts a rule at most once. If the duplicates land after the turn was extracted, the stored extraction stands.
4. **Degraded turn.** The degraded reply is the final assistant row, so the turn is answered and observed. Its kept tool rounds are part of it, and the dropped iteration was never persisted.
5. **Continuation prompt and volume nudge.** They belong to the turn and are not rendered. A continuation prompt never becomes a turn row: `isTurnRowContent` rejects it.
6. **Cooldown reply.** Writes no `messages` row, so it is no turn.
7. **Summaries.** `conversation_summaries` rows are context, never turns. A summary whose `through_message_id` falls inside a turn doesn't split it.
8. **Turn in flight at discovery.** If the turn row has committed but `persistTurn` hasn't, the turn is unanswered and last, so it is not discovered. Discovery is an anti-join, not a cursor, so the next fire finds it however late its transaction commits.
9. **Mixed profiles in one conversation.** Each turn is observed under its own profile. A fire may resolve several extraction models.
10. **Deletion.** No code deletes conversations or messages. `messages.conversation_id` has no `ON DELETE` action, and `turn_observations.conversation_id` follows it. A future delete path removes a conversation's observation rows with its messages.

## State Machine `[proposed]`

### Storage

The state lives in a table, `turn_observations`, with one row per turn and phase, declared in `src/agent/store/schema/turn-observations.ts` behind the `schema.ts` barrel.

Why not columns:

- **On `messages`:** that would put mutable processing state on append-only rows.
- **On `conversations`:** that is a cursor again, the unit without identity.
- **Two status columns on one row per turn:** that would couple the phases' lifecycles, and every future phase would need a migration of its own.

With one row per turn and phase, the phases advance independently (they fail independently), and a new phase is a new enum value.

| Column | Type | Notes |
|-|-|-|
| `id` | UUIDv7 PK | DB-generated. The step's argument and the provenance reference. |
| `conversation_id` | UUID NOT NULL | FK → `conversations.id`, no `ON DELETE` action, as on `messages` |
| `turn_cursor` | UUID NOT NULL | The turn's `last_inbound_message_id`. Not an FK. |
| `turn_kind` | pgEnum `turn_kind` NOT NULL | `chat`, `scheduled`, `pipeline` |
| `phase` | pgEnum `observation_phase` NOT NULL | `corrections`, `memories` |
| `status` | pgEnum `observation_status` NOT NULL | `pending`, `held`, `held_extracted`, `extracted`, `applied`, `failed`, `skipped` |
| `skip_reason` | pgEnum `observation_skip_reason`, nullable | Set exactly when `status = 'skipped'`: `unanswered`, `not_user_speech`, `superseded`, `empty`, `backfilled`, `aged_out` |
| `attempts` | integer NOT NULL | Turn-caused failed attempts. Written explicitly (0) at insert, with no default. |
| `extraction` | JSONB, nullable | `TurnExtractionSchema`, via `jsonbZod`. Required in `held_extracted`/`extracted`, and in `applied` (a corrections row applied before 1b has none); forbidden in `pending`/`held`/`skipped`, optional in `failed` (kept when the turn failed after extraction). |
| `failure_kind` | pgEnum `observation_failure_kind`, nullable | The last counted failure's `TurnFailure` kind: `context_overflow`, `refusal`, `output_cut_off`, `parse`, `rejected` (added by 1b), and Slice 1a's `exhausted`. Set exactly when `attempts > 0`. |
| `failure_message` | TEXT, nullable | That failure's message, a `rejected` one led by its status. Set exactly when `failure_kind` is. |
| `updated_at` | TIMESTAMPTZ NOT NULL | Set by every transition |
| `created_at` | TIMESTAMPTZ NOT NULL | `now()` default |

Constraints and indexes:

- `UNIQUE (conversation_id, turn_cursor, phase)`.
- A partial index on `(conversation_id, phase)` `WHERE status IN ('pending', 'held', 'held_extracted', 'extracted') OR skip_reason = 'unanswered'`, which serves discovery and planning.
- CHECK `chk_turn_observations_state`:

  ```sql
  (status = 'skipped') = (skip_reason IS NOT NULL)
  AND (status NOT IN ('held_extracted', 'extracted', 'applied') OR extraction IS NOT NULL OR created_at < <the 1b migration's time>)
  AND (status NOT IN ('pending', 'held', 'skipped') OR extraction IS NULL)
  AND (attempts > 0) = (failure_kind IS NOT NULL)
  AND (failure_kind IS NULL) = (failure_message IS NULL)
  AND (status NOT IN ('held', 'held_extracted') OR phase = 'memories')
  AND (status <> 'failed' OR attempts > 0)
  AND (skip_reason <> 'not_user_speech' OR (phase = 'corrections' AND turn_kind <> 'chat'))
  AND (skip_reason <> 'superseded' OR turn_kind <> 'pipeline')
  ```

`extraction` groups atomic state ([architecture rules](../.agents/rules/architecture-rules.md)): the items, the run that wrote them, what rendering dropped (truncation), and what the evidence check dropped are written together, once, and never rewritten or erased. Hindsight document ids are positioned on it.

`held` and `held_extracted` are two states because they release to different states. `failed` with or without an extraction is one state: it is terminal, and no transition or plan reads which it is, so the extraction there is data kept for the audit, not lifecycle.

### States and transitions

```mermaid
stateDiagram-v2
  [*] --> pending: discover (answered)
  [*] --> skipped: discover (unanswered, not_user_speech, superseded by an answered turn) / backfill
  skipped --> pending: unanswered turn gains a reply
  skipped --> skipped: unanswered turn gains a reply, superseded or not_user_speech
  pending --> held: memories, a binding rule unseen by the turn's profile
  extracted --> held_extracted: memories, a binding rule appeared before retain
  held --> pending: released
  held_extracted --> extracted: released
  pending --> extracted: extraction stored
  pending --> skipped: renders empty
  pending --> pending: turn-caused failure, attempts < 3
  pending --> failed: attempts = 3, or a terminal turn failure
  extracted --> applied: writes committed (corrections) / retain acknowledged (memories)
  extracted --> extracted: turn-caused apply failure, attempts < 3
  extracted --> failed: attempts = 3, or a terminal turn failure (extraction kept)
  applied --> [*]
  failed --> [*]
```

| From | To | By | Guard | Writes |
|-|-|-|-|-|
| — | `pending` / `skipped` | `discoverTurns` | `INSERT … ON CONFLICT (conversation_id, turn_cursor, phase) DO UPDATE SET phase = <the same phase>`, the no-op-SET shape from [store-pattern.md](../.agents/rules/store-pattern.md#keyed-inserts) | Row, `attempts = 0` |
| `skipped` (`unanswered`) | `pending`, or `skipped` (`superseded`, or `not_user_speech` for a non-chat corrections row) | `discoverTurns` | `WHERE id = ANY($1) AND status = 'skipped' AND skip_reason = 'unanswered'`, for turns now answered. The target follows the disposition table, as at insert; a turn covered by an unanswered last turn stays `unanswered` until a later fire. | `status`, `skip_reason` |
| `pending` | `held` | `extractTurn` (memories) | `WHERE id = $1 AND status = 'pending'` | — |
| `extracted` | `held_extracted` | `retainTurnMemories` | `WHERE id = $1 AND status = 'extracted'` | — (extraction kept) |
| `held` | `pending` | `releaseHeldTurns` | `WHERE id = ANY($1) AND status = 'held'`, for turns no binding unseen rule holds | — |
| `held_extracted` | `extracted` | `releaseHeldTurns` | `WHERE id = ANY($1) AND status = 'held_extracted'`, for turns whose extraction's profile no binding unseen rule holds | — (extraction kept) |
| `pending` | `extracted` | `extractTurn` | `WHERE id = $1 AND status = 'pending'` | `extraction` (carrying `runId`) |
| `pending` | `skipped` (`empty`) | `extractTurn` | `WHERE id = $1 AND status = 'pending'` | `skip_reason` |
| `pending`, `extracted` | same status | `recordTurnAttempt` | `WHERE id = $1 AND status = $from AND attempts = $seen`, both from the failed step's recorded `turn_failure` | `attempts + 1`, `failure_kind`, `failure_message` |
| `pending`, `extracted` | `failed` | `recordTurnAttempt` | Same guard. Taken when `attempts + 1 = MAX_ATTEMPTS` (3) or the failure is terminal for the turn. | `attempts + 1`, `failure_kind`, `failure_message`; extraction kept |
| `extracted` | `applied` | `applyTurnCorrections` / `retainTurnMemories` | `WHERE id = $1 AND status = 'extracted'`. For corrections, the first statement of the transaction that writes the rules. | — |

`$from` and `$seen` come from the recorded outcome of the step that failed (extract sets `from: "pending"`, apply `from: "extracted"`), so a re-run attempt step matches nothing and records once, and a row another run moved on matches nothing either.

**Illegal**, so no store method expresses them:

- any transition out of `applied`, out of `failed`, or out of `skipped` with a reason other than `unanswered`. No command reopens a `failed` row ([Decisions](#decisions));
- `extracted → pending`, and any write that erases or rewrites `extraction`;
- `pending → applied` without an extraction, for a row written from 1b on (an `applied` row of [Slice 1a](#slice-1a) has none, and the CHECK exempts it);
- `held` or `held_extracted` in the corrections phase, which the CHECK rejects.

Every transition is a store method returning whether it moved, `{ kind: "transitioned" } | { kind: "stale"; status }`, the shape of `DrizzleCodingStore.transitionTaskStatus`. A stale transition is an expected outcome, not an `Err`. Each use case owns one group of transitions, as [Files](#types-and-boundaries-proposed) lists. Re-entry guards live inside the steps, and the workflow branches only on their recorded outcomes.

### One turn, one phase, one fire

The `observer` function ([Steps](#steps)) is triggered by `conversation/idle`. A second function runs the same workflow on `observer/backlog`, since a function has one trigger, and both share a lane of one run per conversation: a trigger that arrives mid-run queues behind it. A `/reflect` can run beside a lane run, so correctness rests on the guarded transitions, not on serialization. A change to a step's result shape is additive, and a change to the steps a run issues goes behind `patched()`.

| Step | Body | Returns (recorded) |
|-|-|-|
| `discover-turns` | `discoverTurns` (list open turn groups in SQL, insert rows for undiscovered turns, reopen answered `unanswered` skips), then `releaseHeldTurns`, then one read for the daily budget and the plan of both phases. Each runs in its own transaction and is idempotent. | `ObservationPlan`: per phase, up to the cap of turn refs, plus `remaining` |
| `extractTurn` | Read the row. If it is `extracted` (by any run), return `stored`. If terminal, `held` or `held_extracted`, return that. Otherwise render the turn and its context, check for a binding unseen rule, call the model, check evidence, and write `pending → extracted` with this run's id. If that UPDATE comes back `stale`, return `taken`. | `StepResult<ExtractOutcome>` |
| `applyTurn` | Read the stored extraction from the row, not from the step's arguments. Corrections: one transaction moves `extracted → applied` and then writes the rules. Memories: re-check `held`, `retainBatch` with positional document ids, then `extracted → applied`. | `StepResult<ApplyOutcome>` |
| `recordObservationAttempt` | Runs when extract or apply returned a `turn_failure`. Records the attempt with `$seen` from that result. | `AttemptOutcome` |
| `request-follow-up` | Sends `observer/backlog` with event id `observer-follow-up:<runId>` and `chain + 1`, or, for a delayed one, the event of the function that sends it later ([Follow-ups](#follow-ups-confirmed)) | — |

Steps take the DB-minted `observationId` from the recorded plan, and `runId` is the workflow id. No step argument is model output, a clock or a fresh uuid.

**Per phase, the body walks the planned turns in order and stops the phase at the first outcome that isn't a clean move:**

| Outcome | Then |
|-|-|
| `extracted`, `stored` | Apply |
| `applied`, `alreadyApplied`, `stale`, `held`, `skipped`, `terminal` | Next turn |
| `taken` | Stop the phase: another live run is ahead on this turn |
| `Err` `turn_failure` | Attempt step, then stop the phase (whether `retryLater` or `failed`) |
| `Err` `paused` | Stop the phase; delayed follow-up |
| A step that throws (after its attempts) | Stop the phase as `paused` (`unavailable`); delayed follow-up |

Stopping at a `failed` turn bounds a misclassified account-wide error to one `failed` turn per phase per fire.

## Types and Boundaries `[proposed]`

Sealed unions, matched with ts-pattern `.exhaustive()`. Expected failures are tagged values in a `Result`; a throw is a step failure for Temporal to retry or an invariant violation ([code-style.md](../.agents/rules/code-style.md) → Error handling). Branded value types and readonly data, as in [tooling.md](tooling.md#kotlin-developer-patterns).

```typescript
// Value types
type ConversationId = Brand<string, "ConversationId">;
type TurnCursor = Brand<string, "TurnCursor">;            // messages.last_inbound_message_id
type TurnObservationId = Brand<string, "TurnObservationId">;
type ObservationRunId = Brand<string, "ObservationRunId">; // the workflow id; a fresh uuid per /reflect call
type ObservationPhase = "corrections" | "memories";        // pgEnum observation_phase
type TurnKind = "chat" | "scheduled" | "pipeline";         // pgEnum turn_kind
type SkipReason =                                          // pgEnum observation_skip_reason
  | "unanswered" | "not_user_speech" | "superseded" | "empty" | "backfilled" | "aged_out";

interface TurnRef {
  readonly observationId: TurnObservationId;
  readonly conversationId: ConversationId;
  readonly cursor: TurnCursor;
  readonly kind: TurnKind;
  readonly phase: ObservationPhase;
}

// The state a row holds. Parsed from the row at the store boundary, so an
// incoherent row is a parse error, not a branch. A Slice 1a row parses too:
// `applied` with no extraction, `failed` with `exhausted`. 1b's open-group
// read meets only 1a's `pending` rows (terminal rows aren't open), and
// plans them like its own.
type TurnObservationState =
  | { readonly status: "pending"; readonly attempts: number }
  | { readonly status: "held"; readonly attempts: number }
  | { readonly status: "held_extracted"; readonly attempts: number; readonly extraction: TurnExtraction }
  | { readonly status: "extracted"; readonly attempts: number; readonly extraction: TurnExtraction }
  | { readonly status: "applied"; readonly extraction: TurnExtraction | null } // null: a 1a row
  | { readonly status: "failed"; readonly attempts: number; readonly failure: TurnFailure; readonly extraction: TurnExtraction | null }
  | { readonly status: "skipped"; readonly reason: SkipReason };

type TurnExtraction =
  | {
      readonly phase: "corrections";
      readonly runId: ObservationRunId;
      readonly items: ReadonlyArray<CorrectionItem>;  // rule labels already resolved to rule ids
      readonly dropped: { readonly noEvidence: number; readonly unknownRule: number };
      readonly truncation: Truncation | null;
    }
  | {
      readonly phase: "memories";
      readonly runId: ObservationRunId;
      readonly profileId: ProfileId;                  // the profile it ran under, its class and
      readonly profileClass: string | null;           // whether it saw the user's rules (Slice 2a)
      readonly seesUserRules: boolean;
      readonly items: ReadonlyArray<MemoryItem>;      // position = document id suffix
      readonly dropped: { readonly noEvidence: number };
      readonly truncation: Truncation | null;
    };

// Counted on the row (`failure_kind` + `failure_message`).
type TurnFailure =
  | { readonly kind: "context_overflow"; readonly message: string } // terminal: the turn can't fit the budget, or a context-length 400
  | { readonly kind: "refusal"; readonly message: string }          // terminal
  | { readonly kind: "output_cut_off"; readonly message: string }   // terminal
  | { readonly kind: "parse"; readonly message: string }            // counted: chatTyped's repair spent
  | { readonly kind: "rejected"; readonly status: number; readonly message: string } // counted: an unplaced 4xx (provider or Hindsight); 1b
  | { readonly kind: "exhausted"; readonly message: string };      // counted: a Slice 1a step failed for good, not in the extraction call

// Not caused by the turn: stops the phase for this fire, records no attempt.
type PhasePause =
  | { readonly kind: "auth"; readonly message: string }            // 401, 403
  | { readonly kind: "billing"; readonly message: string }         // 402, a billing/quota 400
  | { readonly kind: "model_not_found"; readonly message: string } // 404
  | { readonly kind: "config"; readonly message: string }          // ProviderConfigError
  | { readonly kind: "unavailable"; readonly message: string }     // a step that threw, out of retries
  | { readonly kind: "daily_budget" };

// The Err of every per-turn use case
type ObservationFailure =
  | { readonly kind: "turn_failure"; readonly failure: TurnFailure; readonly from: "pending" | "extracted"; readonly seen: number }
  | { readonly kind: "paused"; readonly pause: PhasePause };

// Ok values: small, JSON-safe
type ExtractOutcome =
  | { readonly kind: "extracted"; readonly items: number }
  | { readonly kind: "stored"; readonly by: ObservationRunId }  // already extracted, by this or a dead run: apply it
  | { readonly kind: "taken"; readonly by: ObservationRunId }   // this step's own pending → extracted UPDATE was stale
  | { readonly kind: "held" }
  | { readonly kind: "skipped"; readonly reason: "empty" }
  | { readonly kind: "terminal"; readonly status: "applied" | "failed" | "skipped" };

type ApplyOutcome =
  | { readonly kind: "applied"; readonly counts: PhaseCounts }
  | { readonly kind: "alreadyApplied" }
  | { readonly kind: "stale"; readonly status: "failed" | "held_extracted" } // another run moved the row
  | { readonly kind: "held" };

type AttemptOutcome =
  | { readonly kind: "retryLater"; readonly attempts: number }
  | { readonly kind: "failed"; readonly attempts: number }
  | { readonly kind: "stale" };                                 // the row moved since `seen`

// What an extract or apply step returns; the workflow branches only on it.
// Recorded in workflow history, so it changes additively.
type StepResult<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "err"; readonly error: ObservationFailure };

// The aggregate: one conversation's open turns and their observation rows.
// Pure; built from one read, never mutated; plans what a fire does.
// `from` throws on a read that breaks an invariant below: a bug, not an outcome.
class ConversationObservation {
  static from(
    groups: ReadonlyArray<TurnGroup>,
    rows: ReadonlyArray<TurnObservationRow>,
  ): ConversationObservation;
  /** Rows discovery must insert: answered turns without one, and skips. */
  undiscovered(): ReadonlyArray<NewTurnObservation>;
  /** `unanswered` skips whose turn now has a reply, each to its disposition: `pending`, `superseded` or `not_user_speech`. */
  reopenable(): ReadonlyArray<Reopen>;
  /** Held turns whose profile is not in `stillBinding`. */
  releasable(stillBinding: ReadonlySet<ProfileId>): ReadonlyArray<TurnObservationId>;
  /** Up to `limit` `pending`/`extracted` turns of `phase`, in turn order, and how many remain beyond. */
  plan(phase: ObservationPhase, limit: number): PhasePlan;
}

interface PhasePlan {
  readonly phase: ObservationPhase;
  readonly turns: ReadonlyArray<TurnRef>;
  readonly remaining: number;
}

// Use cases: one file each, (deps, args)
function discoverTurns(deps: DiscoverDeps, args: { conversationId: ConversationId }): Promise<DiscoverySummary>;
function releaseHeldTurns(deps: ReleaseDeps, args: { conversationId: ConversationId }): Promise<{ readonly released: number }>;
function extractTurn(deps: ExtractDeps, args: { turn: TurnRef; runId: ObservationRunId }):
  Promise<Result<ExtractOutcome, ObservationFailure>>;
function applyTurnCorrections(deps: ApplyCorrectionsDeps, args: { turn: TurnRef }):
  Promise<Result<ApplyOutcome, ObservationFailure>>;
function retainTurnMemories(deps: RetainMemoriesDeps, args: { turn: TurnRef }):
  Promise<Result<ApplyOutcome, ObservationFailure>>;
function recordTurnAttempt(deps: AttemptDeps, args: { turn: TurnRef; failure: TurnFailure; from: "pending" | "extracted"; seen: number }):
  Promise<AttemptOutcome>;

// The provider edge (`extraction-call.ts`)
function callExtractionModel<T>(deps: ExtractionCallDeps, args: ExtractionCallArgs<T>):
  Promise<Result<TypedChatResult<T>, TurnFailure | Exclude<PhasePause, { kind: "unavailable" | "daily_budget" }>>>;
```

**Error classification.** The provider layer fails by throwing: `chatTyped` and `FallbackLlmProvider` throw `RefusalError`, `OutputCutOffError`, `MissingToolCallError`, `ProviderProtocolError`, a `ZodError` once the feedback retry is spent, `AllProvidersFailedError`, and SDK errors carrying `status`; the resolver throws `ProviderConfigError`; `MemoryProvider.retainBatch` throws after its own `withRetry`. That is the provider-stream channel code-style.md allows, so the Observer converts it to a value once, at its edge: `callExtractionModel` (resolve the turn's model, `chatTyped`) and the retain call in `retainTurnMemories` pass every throw through `classifyObservationFailure(err): TurnFailure | PhasePause | "transient"`:

Rows match top to bottom. `OutputCutOffError`, `ToolArgsCutOffError` and `MissingToolCallError` extend `ProviderProtocolError` (`src/llm/errors.ts`), so they are matched before it.

| Thrown | Value |
|-|-|
| `RefusalError` | `refusal` |
| `OutputCutOffError`, `ToolArgsCutOffError` | `output_cut_off` |
| `MissingToolCallError` | `parse` |
| `ProviderProtocolError`, `ZodError` | `parse` |
| `ProviderConfigError` | `config` |
| `status` 401, 403 / 402 / 404 | `auth` / `billing` / `model_not_found` |
| `status` 400 whose provider error type or message names the context length / billing or quota | `context_overflow` / `billing` |
| Any other 4xx | `rejected` |
| `AllProvidersFailedError`, no status, 408, 425, 429, 5xx (what `isRetriableProviderError` in `src/llm/fallback.ts` retries) | `"transient"` |

`"transient"` rethrows the original error, so Temporal retries the step. `isRetriableProviderError` says only whether to try the next provider and treats every other 4xx alike; the classifier adds whether the turn caused it. `ProviderConfigError` is resolved per turn (the turn's profile picks the model), so it pauses the phase rather than failing the whole fire, as `loadObserverFire` does ([Steps](#steps)). A database error other than the `40001` the transactor retries is not classified: it throws, as a step failure. Store transitions return plain outcome unions; the Observer touches none of the `agent/store/errors.ts` `Err` variants except consolidation's `rule_group_changed`, unchanged.

**Aggregate invariants** (`ConversationObservation.from` throws on a read that breaks one):

1. There is at most one row per turn and phase.
2. Every row read belongs to an open group, or to a covering turn named in some open group's covering cursors. No code deletes messages.
3. `plan` returns `pending` and `extracted` turns in turn order, never a terminal, held or `skipped` one. A phase's turns run in that order, and the walk stops at the first outcome that isn't a clean move, so a later turn is never applied ahead of an earlier one that can still succeed.
4. Held turns (`held`, `held_extracted`) neither block a phase nor take a place in its plan. Otherwise a run of held third-party turns would fill every plan and starve the turns after them. Holding a fact from turn 5 doesn't change what turn 6 means, so order matters less for facts.
5. Dispositions are decided newest turn first, and every turn covering an open turn is either among the groups read or has its rows read.

**Where a throw lands.** A `"transient"` failure or an invariant violation throws out of the step. Temporal retries it; once it fails for good, `settle` returns it as a value ([Steps](#steps)), and the walk stops the phase as `paused` (`unavailable`), logged at error and listed in `failedPhases`. Every expected non-transient failure is an `Err` value, so that value means exactly "threw, out of its attempts". `/reflect` calls each step once and lets a throw reach the user. Attempts never depend on the throw path: they come from `turn_failure` errors.

**Files** (`src/agent/evolution/observation/`), each a pure module or the use case for one group of transitions ([state-machines.md](../.agents/rules/state-machines.md)):

| File | Contents | Transitions |
|-|-|-|
| `turns.ts` | `classifyTurn`, `renderTurn` | — |
| `conversation-observation.ts` | The aggregate | — |
| `failure.ts` | `classifyObservationFailure` | — |
| `extraction-call.ts` | `callExtractionModel` | — |
| `budget.ts` | Per-fire cap, chain and daily budgets | — |
| `discover-turns.ts` | `discoverTurns` | — → `pending`/`skipped`; `skipped` (`unanswered`) → `pending`/`skipped` (`superseded`, `not_user_speech`) |
| `release-held-turns.ts` | `releaseHeldTurns` | `held` → `pending`; `held_extracted` → `extracted` |
| `extract-turn.ts` | `extractTurn`, dispatching on phase to `extract-corrections.ts` and `extract-memories.ts`, which become pure prompt-and-parse modules over one rendered turn | `pending` → `extracted`/`held`/`skipped` (`empty`) |
| `apply-turn-corrections.ts` | `applyTurnCorrections` | `extracted` → `applied` (corrections) |
| `retain-turn-memories.ts` | `retainTurnMemories` | `extracted` → `applied`/`held_extracted` (memories) |
| `record-turn-attempt.ts` | `recordTurnAttempt` | `pending`/`extracted` → same or `failed` |

`observer.ts` keeps the per-fire sequence and `observer-function.ts` its activities, with consolidation and the drain unchanged.

**Store.** `TurnObservationStore` / `DrizzleTurnObservationStore` in `src/agent/store/turn-observations.ts`, with `turn-observations.test.ts` beside it: stateless, `tx` first, per [store-pattern.md](../.agents/rules/store-pattern.md). The Observer's use cases depend on it directly, with the narrow `TranscriptStore` and `SteeringRuleStore` they also call. Its reads are `listOpenTurnGroups`, `listTurnObservations` and `getTurnObservation`, plus one method per row of the transition table. The daily budget reads `EvolutionEventStore.listFireCalls` ([Follow-ups](#follow-ups-confirmed)). `listOpenTurnGroups` groups in SQL (`GROUP BY last_inbound_message_id`, with min row id, first assistant id, batch range, whether the turn is answered, whether it is last (no later non-pipeline turn row, as in [Disposition at discovery](#disposition-at-discovery)), and the cursors of the later non-pipeline turn rows covering it, with the row-order fallback, the turn-row test being `NOT_TURN_ROW_JSONPATH`), restricted by `notExists` to cursors lacking a terminal row in some phase. A terminal row is `applied`, `failed`, or `skipped` with a reason other than `unanswered`, the complement of the partial index. `listTurnObservations` reads the rows of those groups and of their covering turns, and the aggregate decides `superseded` from both. Rendering reads a turn and its context through a new `TranscriptStore.listTurnMessages(tx, conversationId, cursors)`. A fire reads its open turns, not the transcript.

## Context `[proposed]`

Each extraction gets the turn and, before it, labelled context:

```
<earlier_conversation>   already observed; use only to resolve references
  <summary>…</summary>   newest conversation_summaries row whose through_message_id precedes the turn's first row
  <turn>…</turn>          previous turn(s), newest last
</earlier_conversation>
<turn>…</turn>            the turn being observed; extract only from here
```

**What the context holds.** The previous two answered turns, each rendered as:

- its user text;
- its final reply;
- its tool calls collapsed to `[Tool: name]`.

Corrections need this most: a correction in turn N reacts to turn N−1's reply.

**Budget.** It comes from `resolveLimits` / `computeBudget` (`src/llm/models.ts`) for the extraction model. After the system prompt, the turn gets up to half, and the context up to a quarter.

**Allocation.** Context is filled in priority order, and every message is capped individually (head and tail kept, the cut marked `[… N characters truncated]`). The order is:

1. turn N−1's final reply;
2. turn N−1's user text;
3. the summary;
4. turn N−2.

A huge earlier message is cut to its share and never pushes out the exchange right before the turn.

**Truncating the turn.** A turn over its share is truncated in this order:

1. tool results;
2. tool inputs;
3. replies;
4. the user's text last (head and tail).

What was cut is recorded in `extraction.truncation` and counted in the audit row. The turn is still processed whole, and there is no intra-turn position to lose a tail past.

**Too small.** A model whose budget can't hold the system prompt plus a minimal turn fails the turn at once as `context_overflow`. One whose budget can't fit the context sends the turn without it, and the truncation records that.

**Context cannot double-count.** Every write is keyed on the turn being observed, and a turn is applied once (`extracted → applied`):

- **Re-extraction cannot repeat writes.** Re-extracting turn N — a retried step, a run in flight across a deploy, a concurrent `/reflect` — finds the stored extraction or loses the conditional UPDATE, so it never writes twice.
- **Context items are filtered by evidence.** Context can still be misread as new, with the model reporting a correction from turn N−1 while observing turn N. The evidence check below filters it.

**Evidence, not citations.** The unit is one turn, so there is nothing to number. Each item carries `evidence`, a short verbatim quote, checked after normalizing case, whitespace and quote marks (the `rule_set` quote check's normalization):

| Phase | The quote must appear in |
|-|-|
| Corrections | The turn's user text, typed or transcribed. Forwarded text and documents don't count. A correction is the user's own reaction. |
| Memories | Any rendered text of the turn, tool results included, since facts come from tool output too |

An item that fails is dropped and counted (`dropped.noEvidence`). The quote filters items. It is never a key, so a paraphrased quote costs one item and changes no identity. The eval reports the drop rate, and a high one is a prompt problem, not a correctness problem.

## Writes and Keys `[proposed]`

### Corrections

The apply transaction runs in this order:

1. `UPDATE turn_observations SET status = 'applied' … WHERE id = $1 AND status = 'extracted' RETURNING extraction`. No row back writes nothing and returns `alreadyApplied`, or `stale` with the status another run moved it to.
2. The stored items, collapsed to one action per target rule. A contradiction wins over a reinforcement of the same rule.
3. The writes, through `SteeringRuleStore.upsertCorrection` and `contradictLearningRule` (`src/agent/store/steering-rules.ts`). `contradictLearningRule` takes `{ id, turnObservationId, saidAt }` in place of the conversation id and still returns what it did (`ContradictionOutcome`); `upsertCorrection` takes the turn's date as `saidAt` ([Read late](#follow-ups-confirmed)).

Under REPEATABLE READ, a concurrent apply of the same row blocks on the row lock and then fails with `40001`. The transactor retries it against a snapshot where the row is `applied`, so it writes nothing. A reinforcement is applied exactly once per turn, because the rule writes and the transition commit together.

**The contradiction marker** is `steering_rules.contradicted_in_turn_id UUID REFERENCES turn_observations(id) ON DELETE SET NULL`.

- The first contradiction of a rule still learning resets the rule and records the corrections row of its turn.
- A contradiction from any other turn, in this conversation or another, retires the rule, unless the rule was stated since.
- A contradiction from the recorded turn changes nothing. That is a backstop, since a turn applies once.

The same user words count in one turn: a superseded turn is skipped ([Late replies](#late-replies)). Residual: a pair of turns written before PR 0, where the late reply committed before the re-batching turn's row, falls outside the row-order fallback and counts twice. A rule contradicted in two turns of one chat retires. Any other retirement clears the marker, as today.

### Memories

- **Document ids.** Each stored item retains under `observer:turn:<turn_cursor>:<position>`, where `position` is the item's index in the stored `extraction.items`.
- **Re-sends.** `retainBatch` is a replace on `document_id` (Hindsight `update_mode: "replace"`, the default), so a re-sent batch names the same documents with the same content.
- **Stable positions.** The extraction is stored before the retain and never rewritten or erased, including through `held_extracted` and `failed`, so positions never shift. A re-run never re-extracts an extracted turn.
- **Tags.** As today: `network:`, `compartment:` and `trust:` come per item, and `profile_class:` comes from the turn's profile.

**Held.** The memories phase checks `bindsUnseenUserRule` (`src/agent/store/steering-rules.ts`) against the rules the turn's profile sees:

- **Inside the extract step, before any model call.** If one binds, the turn goes `pending → held`.
- **At retain.** If a binding rule appeared after extraction, the retain step moves `extracted → held_extracted`, keeping the extraction. Held rows leave the plan, so they never fill the cap. The retain runs before the guarded `extracted → applied`, so a row another run moved to `failed` or `held_extracted` in between returns `stale` with its facts retained. Residual: it takes two runs on one turn at once (a `/reflect` beside a fire), within one retain's duration.
- **On every fire.** `discover-turns` reads the memory rules once for the profiles of the held turns. It releases `held` to `pending` once nothing binds the turn (the rule is retired, or the p2 first-party-model mode lands), and `held_extracted` to `extracted` only once the rule binding the profile its extraction ran under is retired, since that extraction was prompted without it. A released turn is planned like any other, and counts as progress once it is read.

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

## Failure Modes `[proposed]`

| # | Crash or retry point | Resulting state | Why it is safe, or the residual |
|-|-|-|-|
| 1 | Inside the extract step, before the model returns | `pending` | Nothing is written. The step retry calls the model again, which is the one billable re-run. |
| 2 | After the model, before the `extracted` UPDATE commits | `pending` | Same as 1 |
| 3 | After `extracted` commits, before Temporal records the step | `extracted` | The re-run reads the row, returns `stored`, and calls no model |
| 4 | Between extract and apply | `extracted` | The rebuilt workflow replays extract from history and runs apply, which reads the extraction from the row |
| 5 | Inside the corrections apply transaction | `extracted` (rolled back) | The rule writes and the transition roll back together. The retry applies once. |
| 6 | After the apply transaction commits, before Temporal records the step | `applied` | The re-run's guarded UPDATE matches no row, returns `alreadyApplied`, and writes nothing. A row another run moved to `failed` returns `stale`. |
| 7 | Hindsight acknowledges the retain, then the step fails before `extracted → applied` | `extracted` | The retry re-sends the stored items under the same document ids, which Hindsight replaces, then transitions |
| 8 | A transient throw (provider, Hindsight, database) out of the step's retries | Unchanged, no attempt | The phase pauses (`unavailable`), with a delayed follow-up. An `extracted` row is re-sent from the stored extraction, with no model call. |
| 9 | A run dies with a row `extracted` (retain out of retries, a `/reflect` crash between extract and apply, an uncaught error) | `extracted` | The next fire's extract step returns `stored` and applies it. Apply is guarded and retains are idempotent, so the row doesn't wait for the run that wrote it. |
| 10 | Turn-caused failure (`parse`, `rejected`) | `pending`/`extracted`, `attempts + 1`; `failed` at 3 | The phase stops for this fire to keep order, with a delayed follow-up. A turn that always fails holds its phase for at most 3 fires, then is passed. |
| 11 | Terminal turn failure (`context_overflow`, `refusal`, `output_cut_off`) | `failed` at once, extraction kept if any | The phase stops for this fire, so at most one turn per phase per fire fails this way |
| 12 | Account or config failure (`auth`, `billing`, `model_not_found`, `config`) | Unchanged | No attempt. The phase pauses for this fire, so an expired key or removed model fails no turns. Delayed follow-ups retry within the chain budget, then the next idle resumes. |
| 13 | A worker rebuilds the workflow | Unchanged | Steps replay from history, the DB is the authority, and every transition is guarded |
| 14 | A run in flight across a deploy that changes a step's outcome shape | Whatever the DB holds | The shape changes additively, so the new build reads the recorded results; a change to the steps the run issues goes behind `patched()`. An activity in flight re-runs on the new build against the DB: discovery is an idempotent upsert, extract returns `stored`/terminal for moved rows, apply is guarded. Residual: a `pending` turn whose model call was in flight is billed once more. |
| 15 | A run of the transcript-era `observer` in flight across the PR 1 deploy | The old run can't resume | Its corrections may have committed while its audit row is lost or lands after the backfill read `evolution_events`, so the backfill leaves those turns `pending` and they reinforce once more. Residual: bounded by the fires in flight at the deploy; that build's concurrency limit counted steps, not runs, so a conversation could have more than one. |
| 16 | Concurrent `/reflect` and an idle fire | Each row moves once | Both may call the model for the same `pending` turn. The first `extracted` UPDATE wins, and the loser gets `taken` and stops that phase. Writes happen once (5, 6), and retains are idempotent. Residual: one duplicate model call per phase. |
| 17 | A turn's persist transaction commits after discovery's snapshot | Not discovered this fire | No cursor runs past it. The next fire's anti-join finds it. |
| 18 | History from before `turns`: a failed chat or scheduled turn's retry persisted a reply after a newer turn re-batched its inbounds ([Late replies](#late-replies)) | Its rows `skipped` (`superseded`) once the covering turn is answered | The Covered test holds whichever committed first, so its words are observed once, in the newer turn. Residual: before PR 0 only the row-order fallback applies (Writes and Keys → Corrections). |
| 19 | Hindsight accepts an async retain, then fails processing it server-side | `applied` | As today: `async: true` acknowledges a queued batch. Residual, not new. |
| 20 | A rule merged or retired between extract and apply | `applied` | Apply resolves stored rule ids against live rows. A missing or retired target counts as `unknownRuleReinforcementsSkipped`, as today. |
| 21 | A memory rule set between extract and retain | `held_extracted` (third-party) or `applied` (first-party) | A third-party turn is held at retain with its extraction. A first-party turn's extraction was prompted without the rule. Residual: a rule set in that seconds-wide window binds from the next turn on. |
| 22 | Between `discoverTurns`, `releaseHeldTurns` and the plan read, which commit separately | Rows inserted or released, no plan recorded | Each is idempotent: the step's retry re-runs all three, finds the rows, and plans from them |
| 23 | As 18, then the covering turn fails for good, and a third turn re-batches only the inbounds above the late reply | The late-reply turn `pending`; the covering turn `skipped` (`unanswered`) | Neither is superseded by an unanswered turn, so the late-reply turn observes its words and the third turn the covering turn's. While the covering turn is unanswered and last, the late-reply turn is not discovered. Residual: a dormant conversation leaves it undiscovered until the next turn. |
| 24 | A turn already discovered gains a covering answered turn: discovery ran between its late reply and the covering turn's user row, or a covering `unanswered` skip reopens with a reply | The earlier turn keeps its disposition | Residual: its words count in both turns. The first takes a fire inside the PR 0 window, which the idle debounce makes unlikely; the second takes a later non-pipeline turn row, which covers the unanswered turn, so PR 0 refuses its reply and only pre-PR 0 history reaches it; a pipeline stage turn doesn't end the deferral. |
| 25 | `observer-backlog-delay` is terminated in its sleep, or its send is repeated | Unchanged | Terminated, it sends no follow-up: the next turn's idle fire, a `/reflect` or a catch-up resumes. A repeated send has the same event id and starts nothing while Temporal retains the run it started; after that, the extra fire only moves rows still open. |

## Failure Classes Excluded `[proposed]`

| Failure class | Mechanism |
|-|-|
| The backlog never drains after a capped fire | A fire with `remaining > 0` that made progress sends `observer/backlog` as its last step, one per run ([Follow-ups](#follow-ups-confirmed)) |
| A dead run's extraction stalls its phase | `taken` only when this step's own UPDATE lost. An `extracted` row is applied by whichever run reaches it (row 9). |
| An account-wide error burns the backlog to `failed` | Only turn-caused failures touch the row. Auth, billing, not-found, config and transient failures pause the phase without an attempt, and the walk stops at the first `failed` turn of a fire. |
| Keys chosen by the model | Keys are the turn cursor, the phase, the DB-minted observation id, an item's position in the stored extraction, and the run id. Rule labels are resolved to ids at extraction and stored. The model's `evidence` filters items and never keys anything. |
| The same user words counted in two turns | `superseded` on batch ranges, decided only once the covering turn is answered (rows 18, 23, 24), for chat and scheduled turns |
| Truncation losing a message's tail past the cursor | There is no intra-turn cursor. A turn is processed whole, and what rendering cut is recorded (`extraction.truncation`, `truncated` in the audit row). Residual: cut text isn't extracted, visibly. |
| A unit that always fails stalls its phase | `attempts` with `MAX_ATTEMPTS = 3`, then `failed`. A `failed` turn no longer blocks, and the audit row counts it. |
| Unbounded cost on long or old conversations | SQL grouping of open turns only, the per-fire cap, the chain budget, the daily budget, and `BACKFILL_MAX_AGE` |
| Partial phases hidden in `/learned` | Per-phase turn counts in the audit row, rendered in `/learned` and the web table |
| Context lost when one large message precedes the turn | A context budget with per-message caps, allocated to the immediately preceding exchange first |
| Invisible skip, failure and pause reasons | `skip_reason` and `failure_kind` are pgEnums on the row. `held` and `held_extracted` are statuses. The audit row counts skips by reason and records the pause. |


## Audit and Read Surface `[proposed]`

`EvolutionEventPayloadSchema` gains `turns`, optional so older rows parse. `remaining` (null when discovery failed) and `modelCalls` ship with [Follow-ups](#follow-ups-confirmed), beside `followUp`; the other counts wait for 1b:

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
  readonly remaining: number;     // non-terminal turns beyond this fire's plan
  readonly modelCalls: number;    // extraction calls this fire made; the daily budget sums it
}
interface TurnsPayload { readonly corrections: PhaseTurnCounts; readonly memories: PhaseTurnCounts }
```

`corrections` and `memories` keep their item counts. `failedPhases` keeps meaning a phase-level failure: consolidation, drain, a plan that couldn't be read, or a turn phase stopped by a thrown step. `messageCount` is the conversation's message count ([Slice 2a](#slice-2a) → Audit). `triggered_by` gains `follow_up`.

- **Fires that write a row.** A fire writes a row when it made progress, made a model call, paused a phase, or the drain moved rows. Otherwise it returns `skipped: "nothing_new"`, which replaces `too_short` and `MIN_MESSAGES_FOR_EXTRACTION`. A short conversation's turns are observed like any other's.
- **`/learned`.** The digest line adds `turns 3 (1 held, 2 left)`, and a pause (`paused: auth`). The detail view lists the per-reason counts.
- **`/reflect`.** Runs the same loop in-process with a fresh run id and `REFLECT_TURNS_PER_PHASE = 3` (at most 6 model calls before the reply), then sends `observer/backlog` when work remains and says how many turns are left. It answers "Nothing new since the Observer last ran." for `nothing_new`.

## Backlog and Backfill `[proposed]`

**Cap.** `TURNS_PER_PHASE_PER_FIRE = 10`. A fire plans at most 3 steps per turn per phase, about 60 steps with the fixed ones.

**Cost.** One model call per turn per phase, against one per fire today. Each call repeats the system prompt (instructions, the profile's rule list, channel types) and adds one turn plus capped context. For a 20-turn conversation with a ~2k-token system prompt and ~1.5k tokens per turn with context, that is ~70k input tokens per phase against ~32k for one transcript call: about 2–3× input, plus 20 small outputs instead of one. Prompt caching is upside, not baseline: rule labels change after applies, channel types vary per turn, and short prompts fall below providers' minimum cacheable length. The prompt puts the static instructions first and the rules and channel types after, so what can cache does. PR 1 ships one turn per call and measures against this estimate; batching k turns per call (each turn keeping its row) comes only if real days exceed it.


**Backfill.** Existing conversations' turns are marked from `evolution_events` by DML inline in the generated migration that moves each phase to turns (`0081_turn_observations` for corrections), never a separate custom migration. Every fire before turns read the whole transcript by id and recorded its length as `messageCount`, and no code deletes messages, so the read covered exactly the first `messageCount` messages by id. Rows written from `0094_observation_memories` on are no boundary: their `messageCount` is the conversation's count when the row was written. For each conversation and phase, the boundary is the `messageCount`-th message by id of the latest qualifying fire.

A fire qualifies for a phase only on positive evidence that its extraction returned, since a non-qualifying fire costs a re-observation and a wrongly qualifying one loses the turns for good:

- **Corrections.** `failedPhases` is present and lacks `corrections`, or it is absent and a correction count (`extracted`, `reinforced` or `contradictions`) is positive. A failed phase records the all-zero fallback, and rows written before `failedPhases` existed may hold that fallback with no field (event-schema.ts: absent means unknown), so a zero-count row without the field is unknown.
- **Memories.** `memories.extracted > 0`. `extractMemories` catches every `chatTyped` error, transient included, and returns 0 extracted with no `failedPhases` entry, and a held or failed phase also records 0, so a positive count is the only proof the call returned. Making `extractMemories` surface failures wouldn't help: the rows already written stay ambiguous.
- **Both.** `messageCount` is present and no larger than the conversation's message count.

A memories fire that doesn't qualify retained nothing (an extraction of zero items writes nothing), so re-observing its turns can't double-count. A corrections fire can: `extract-corrections` commits its rule writes inside the step, so an attempt that committed but went unrecorded, followed by a retry that failed for good, records `failedPhases: ["corrections"]` over committed writes. Residual: those turns are re-observed and reinforce once more. Re-observing costs model calls, bounded by `BACKFILL_MAX_AGE` and the daily budget.

Effect of the backfill:

- **Answered turns entirely at or below the boundary** get a `skipped` (`backfilled`) row for the phase.
- **Answered turns whose last row is older than `BACKFILL_MAX_AGE`** (30 days) get a `skipped` (`aged_out`) row. A long conversation whose old full-transcript fires all failed would otherwise put its whole history in the backlog.
- **Everything else gets no row**, so discovery inserts it as `pending`. That covers:
  - a turn straddling the boundary (a fire landing between a turn row and its replies);
  - recent turns of a phase with no qualifying fire;
  - recent turns of a conversation the Observer never fired on.

Residuals:

- The straddling turn, at most one per conversation, is observed again. A correction in it can reinforce once more, and a fact in it is retained under a turn document id beside the transcript-era document. If its contradiction is the one that reset a rule, the marker points at the newest `backfilled` row, a different turn, so re-observing it retires that rule.
- A memories phase whose retain Hindsight acknowledged before the step failed for good records 0, so its turns are retained again under turn document ids.
- A whole turn whose rows committed after the fire read rows with larger ids sits under the boundary by id without the fire having read it, and is `backfilled` unobserved. The window is one transaction's commit latency, against the idle debounce.

**`contradicted_in_conversation_id`.** For each non-null value, the corrections backfill sets `contradicted_in_turn_id` to the newest `backfilled` corrections row of that conversation. A conversation with none leaves it NULL, so that rule's next contradiction resets it rather than retiring it. Migration 0122 drops the old column (Rollout step 3).

## Hindsight Raw Retain `[proposed]`

Research against Hindsight 0.10.1:

- **`document_id` is a per-bank upsert.** `update_mode: "replace"` (the default) deletes the document and every fact extracted from it before reprocessing. `"append"` concatenates and reprocesses. Both diff chunks by hash, so unchanged chunks keep their facts (hindsight-docs `developer/api/retain.mdx`; client `MemoryItem.update_mode`).
- **Item `tags` are the document's tag set**, copied to every fact extracted from it (hindsight-api `engine/retain/fact_storage.py`).
- **Per-fact tags exist only through bank config `entity_labels`.** These are label groups with a key, a description, a type (`value`, `multi-values`, `text`, …), allowed values, and `tag: true`. The last writes each fact's `key:value` into that fact's tags, which is cogmo's `network:x` / `compartment:y` / `trust:z` syntax.
  - Values outside the list are dropped silently.
  - Removing a value doesn't relabel stored facts.
  - Labels, `retain_mission` and `retain_custom_instructions` are per-bank, or per named `retain_strategies` entry, which an item selects with `strategy` (hindsight-docs `developer/api/memory-banks.mdx`, `configuration.mdx`; client `LabelGroupInput`, `BankConfig`).
- **Hindsight's own fact types don't map to cogmo's networks.** Extraction yields `world` and `experience` (the assistant's own actions). `observation` comes only from consolidation, and `opinion` was removed. Cogmo's world/bank/opinion/observation split would need a `network` label group.
- **Input format.** `content` takes text or a JSON `{role, content}` array, split at turn boundaries. Speaker attribution comes from `context`. `timestamp` anchors relative dates.

**Verdict: possible, not a drop-in. Keep cogmo's extraction for this design.** A raw per-turn retain is one document, `observer:turn:<turn_cursor>`, with `update_mode: "replace"`, document-level tags `profile_class:` and `source:conversation`, and per-fact `network`, `compartment` and `trust` through per-bank `entity_labels`. A bank is a user, so the labels can be synced from that user's `custom_compartments`. It would:

- remove one of today's two extraction passes (cogmo extracts facts, then Hindsight extracts again from each);
- make a re-run exact, since replace deletes the turn's previous facts.

What is missing or costly:

1. **`memory`-category rules.** Hindsight's only extraction steering is `retain_mission` or custom instructions, per bank or per strategy. Rules visible per profile would have to be synced into one strategy per profile, a second copy of the rules that can drift. The `held` semantics stay cogmo-side.
2. **Validation.** An out-of-list label is dropped silently, where cogmo's Zod schema rejects it and repairs.
3. **Label lifecycle.** Renaming or removing a custom compartment leaves old facts labelled. Today's path has the same property per fact, but the labels would now live in two places.
4. **Network semantics.** `opinion` (the agent's assessments) and `observation` (patterns) become prompt-described labels on Hindsight's extractor, which runs on the Hindsight server's model rather than the profile's.
5. **Pending memories.** `memory_retain` and skill rows still need classifying, or a strategy carrying the same labels.

Recommendation: a later spike behind a flag, measured on the memory routing eval ([memory.md](memory.md#evaluation)) against per-turn cogmo extraction. The turn state machine is unchanged by it: the memories phase's extraction becomes `{ phase: "memories"; mode: "raw" }`, and apply is the one retain.

## Private Profiles `[confirmed]`

A conversation under a [private profile](agents.md#private-profiles-confirmed) is not observed. `loadObserverFire` returns `skipped: private_profile`, which `/reflect` shows, and `discoverTurns` returns an empty plan in the transaction that would insert the rows, for a conversation switched to the profile while a fire runs. No row is written for its turns: the conversation's profile says why, for all of them, and it can't change. Rows from before the mark stay as they are, open ones included, once no fire is running: only a fire on their own conversation takes them, and it gets none, so the profile is their reason too. A fire the mark overtakes may still finish the turns it had planned and release held ones, which nothing then extracts. The drain of the user's [staged memories](memory.md) is part of the fire, so it waits too, for the next idle of a conversation whose profile isn't private: a user who chats only in private ones leaves a scheduled skill's writes staged.

<a id="slice-1a"></a>

## Slice 1a: Corrections by Turn `[confirmed]`

The first step of PR 1 (Rollout): the corrections phase on the turn unit, with the part of the state machine that gives the Observer a durable cursor. Each fire extracts corrections from the turns no fire has observed, one model call per turn, and a turn's corrections commit once. Memory extraction keeps reading the whole transcript until PR 2. Slice 1a is `[confirmed]` on its own, ahead of the rest of this document.

### The cursor is the turn

The cursor is this design's: a turn's `turn_observations` row, keyed on `(conversation_id, turn_cursor, phase)`, and discovery's anti-join over turns without one. A per-conversation high-water mark (an `observer_cursors` row holding the last observed message id) was rejected:

- **It skips rows.** Message ids are minted at insert, inside transactions that commit out of id order (a pipeline stage beside a chat turn, a retried persist), so a mark passes rows that commit later with smaller ids, and nothing ever reads them. The anti-join finds a turn whenever its reply commits (Failure Modes row 17).
- **Its window has no identity.** A contradiction keyed on "the messages between two marks" can't tell a retry of one window from the next window once a re-plan moves the bounds. A turn's id is the inbound cursor every row of it already carries.
- **It is a second cursor.** The turn rows are what PR 1b and PR 2 build on.

### What 1a ships, and what waits

| Part | In 1a | Later |
|-|-|-|
| Unit | Answered turns by cursor, kind from the inbound, `not_user_speech` for scheduled and pipeline turns | `superseded`, covering turns, and `unanswered` skip rows that reopen (1b). An unanswered turn gets no row until a reply makes it answered. |
| States | `pending`, `applied`, `failed`, `skipped` (`not_user_speech`, `empty`, `backfilled`, `aged_out`) | `held`, `held_extracted`, `extracted` and the stored extraction (PR 2) |
| Steps | `discoverCorrectionTurns`, then one `observeCorrectionTurn` per planned turn, holding extraction and apply; `recordObservationAttempt` after a turn's step fails for good outside the extraction (the rules read, prompt build and provider call) ([Steps](#steps)) | Separate extract, apply and attempt steps (1b) |
| Context | The turn answered before, its user text and final reply, each capped at 1,500 characters, head and tail | The summary, two turns, token budgets, truncating the turn (1b) |
| Failures | Turn-caused throws classified (`classifyTurnFailure`) and counted; a step that fails for good outside the extraction (loading, applying or skipping the turn) counted as `exhausted`; `MAX_TURN_ATTEMPTS` (3) counts fail the turn. Anything else the extraction throws, bugs included, is not counted. | `PhasePause` values (1b) |
| Profile and channels | The conversation's current profile and active channel types | The turn's profile and `turn_contexts` channel types (1b) |
| Budget | `TURNS_PER_PHASE`: 10 per idle or follow-up fire, 3 per `/reflect`; [follow-ups](#follow-ups-confirmed) take the rest, under a chain and a daily budget | — |
| Audit | The row's shape unchanged, `corrections` summed over the fire's turns; per-turn counts logged; `turns` with each phase's `remaining` and `modelCalls`, and `followUp` | The other `turns` counts (1b) |

### Storage

`turn_observations` as in [Storage](#storage), without `extraction`, with only the enum values 1a writes, `failure_kind` among them holding `exhausted`. The failure is a pgEnum reason and its message under the CHECK, not a JSONB detail, so the reason stays queryable, as `coding_tasks` keeps its failure. The CHECK:

```sql
(status = 'skipped') = (skip_reason IS NOT NULL)
AND (attempts > 0) = (failure_kind IS NOT NULL)
AND (failure_kind IS NULL) = (failure_message IS NULL)
AND (status <> 'failed' OR attempts > 0)
AND (skip_reason <> 'not_user_speech' OR turn_kind <> 'chat')
```

A 1a `applied` row has no extraction. [Slice 2a](#slice-2a) adds the column, and its CHECK requires `extraction` on memories rows only; 1b's exempts the corrections rows applied before it. `TurnObservationState` parses both.

The partial index serves the plan alone: `(conversation_id, phase) WHERE status = 'pending'`. [Slice 2a](#slice-2a) widens it to `pending`, `held`, `held_extracted` and `extracted` (`idx_turn_observations_open`).

### 1a states and transitions

```mermaid
stateDiagram-v2
  [*] --> pending: discover (answered chat turn)
  [*] --> skipped: discover (not_user_speech) / migration (backfilled, aged_out)
  pending --> applied: rule writes committed
  pending --> skipped: no user text (empty)
  pending --> pending: counted failure, attempts < 3
  pending --> failed: attempts = 3, or a terminal turn failure
  applied --> [*]
  failed --> [*]
  skipped --> [*]
```

| From | To | By | Guard | Writes |
|-|-|-|-|-|
| — | `pending`; `skipped` (`not_user_speech`) for a scheduled or pipeline turn | `discoverTurns` | `INSERT … ON CONFLICT (conversation_id, turn_cursor, phase) DO UPDATE` with a no-op SET | Row, `attempts = 0` |
| `pending` | `applied` | `applyTurnCorrections`, the first statement of the transaction that writes the rules | `WHERE id = $1 AND status = 'pending'` | — |
| `pending` | `skipped` (`empty`) | `skipEmptyTurn`, for a turn row with no user text, before any model call | Same | `skip_reason` |
| `pending` | `pending` | `recordTurnAttempt`, short of the cap: from the turn step on a turn-caused failure, `$seen` read at the step's start; from the exhausted step, `$seen` the recorded plan's count | `WHERE id = $1 AND status = 'pending' AND attempts = $seen` | `attempts + 1`, `failure_kind`, `failure_message` |
| `pending` | `failed` | Same, at `attempts + 1 = 3` or on a terminal failure (`context_overflow`, `refusal`, `output_cut_off`) | Same | Same |
| — | `skipped` (`backfilled`, `aged_out`) | Migration `0081_turn_observations` | — | Row |

Any other transition is illegal, and no store method writes one: nothing leaves `applied`, `failed` or `skipped`. `TurnObservationStore` (`src/agent/store/turn-observations.ts`) returns `{ kind: "transitioned" } | { kind: "stale"; status }` from each guarded write. Each use case is a file of `src/agent/evolution/observation/`. Because `$seen` is fixed before the write, a re-run of an attempt whose write committed matches nothing and counts once.

### One fire

`discoverCorrectionTurns` inserts the undiscovered turns' rows and reads the plan in one transaction, so a retry plans from the rows it wrote. `walkTurns` walks the plan in turn order, one step per turn, matching each `TurnOutcome` exhaustively:

| Outcome | Then |
|-|-|
| `applied`, `skipped` (`empty`), `done` (the row had left `pending` before the step began) | Next turn |
| `taken` (this step's guarded write lost to another run) | Stop the phase |
| `retryLater`, `failed` | Stop the phase: within one plan, a later turn is never applied ahead of an earlier one that can still succeed |
| A turn's step failed for good with an uncounted kind ([Steps](#steps)): the rules read, prompt build or provider call threw something not placed as the turn's, the provider didn't load or resolve, or the worker was lost | Stop the phase as failed, counting nothing |
| A turn's step failed for good with anything else | `recordObservationAttempt` counts it against the turn; stop the phase as failed |
| `discoverCorrectionTurns` failed for good | Stop the phase as failed |

A phase that stops as failed is named in `failedPhases`; the turns it applied keep their counts, and the fire's later phases run. Every expected failure inside a step is a value, so a failed step is "threw, out of its attempts", read as a value ([Steps](#steps)). `/reflect` has no retries: a throw reaches the user who asked, and nothing is counted.

### Keys

Every write a turn's corrections make commits with its row's `pending → applied`, so a correction is reinforced once per turn that carries it, however many fires read the conversation. One extraction moves a rule once: a contradiction of a rule wins over a reinforcement of it, and repeats collapse. An item counts only when its `evidence` quotes the turn's user text (case, whitespace and quote marks folded; forwarded text left out), so a correction the model reads in the context turn is dropped, not counted again.

`contradictLearningRule(tx, { id, turnObservationId, saidAt })` keys the marker on the turn: the first contradiction of a rule still learning resets it and records the turn; one from any other turn, in this conversation or another, retires it, unless the rule was stated since; one from the recorded turn changes nothing. A rule contradicted in two turns of one long conversation so retires. The CHECK holds the marker to learning and retired rows.

### Backfill

[Backlog and Backfill](#backlog-and-backfill-proposed) → Backfill, for corrections, as DML inside `0081_turn_observations` after the DDL: answered turns at or below the latest qualifying fire's boundary get `skipped` (`backfilled`), answered turns older than 30 days `skipped` (`aged_out`), every other turn no row, so the first fire discovers it as `pending`. A fire whose `messageCount` is larger than its conversation's message count doesn't qualify. Each contradiction record moves to the newest `backfilled` turn of its conversation, or NULL where there is none, and the conversation column is cleared. The CHECK is re-added last, so a row it refuses rolls the file back.

### Failure modes

| # | Crash, race or deploy | State left | Why it is safe, or the residual |
|-|-|-|-|
| a | Inside a turn's step before its apply commits: the model call in flight, or between the model and the commit | `pending` | The retry calls the model again, the one billable re-run; nothing was written |
| b | After the apply commits, before Temporal records the step | `applied` | The re-run reads the row at its start, returns `done`, and calls no model |
| c | A database error inside the apply transaction | `pending` | The rule writes roll back with the move; the step retries, and the model is billed again |
| d | A turn-caused failure, and a crash after its attempt commits | `pending` with `attempts + 1`, or `failed` | The re-run reads the new count and is the next attempt. A crash can spend one attempt early. |
| e | The extraction throws something the classifier doesn't place as the turn's, out of the step's retries: anything thrown by the rules read, the prompt build or the provider call (an outage, a rate limit, an expired key, billing, an unknown model, a network failure, which undici reports as `TypeError: fetch failed`), bugs included | `pending`, uncounted | The phase stops for the fire, and delayed follow-ups retry the turn within the chain's budget. Residual until 1b's `PhasePause`: while the cause lasts, the conversation's walk stalls at that turn, one model call per step attempt per fire; a bug in that region stalls it until fixed. |
| e′ | A 400 or other 4xx that no rule places as the turn's: the overflow messages the classifier knows are Anthropic's "prompt is too long" and "exceed context limit" and OpenAI's and OpenRouter's "maximum context length" and `context_length_exceeded` | `pending`, uncounted | As row e. Residual: a request the provider will always reject for this turn (an overflow worded otherwise, a parameter the turn's size breaks) stalls the conversation's walk for good. 1b's classification decides it. |
| e″ | A turn's step fails for good with something thrown outside the extraction: loading the turn, applying it, or skipping it (a database error, a bug) | `pending` with `attempts + 1` (`exhausted`), or `failed` at 3 | The exhausted step counts it, guarded on the plan's count, so a re-run counts once. A turn that keeps failing holds the conversation's later turns for at most `MAX_TURN_ATTEMPTS` fires, then is passed. Cost: at most 3 fires × 2 step attempts × 2 `chatTyped` calls (one repair retry), about 12 billed calls, when the failure lands after the model call. |
| f | Two fires at once for one conversation: `/reflect` beside an idle fire (the lane runs one idle fire at a time) | Each row moves once | Discovery is an idempotent upsert, and an insert racing it raises `40001`, which the transactor retries. Both may call the model for one turn. The first apply commits; the second's guarded UPDATE waits on the row lock, raises `40001`, and its retry finds the row `applied`: it returns `taken`, writes nothing and stops its phase. Residual: one duplicate model call. |
| g | A turn's reply commits after discovery's snapshot | Not discovered this fire | No mark runs past it; the next fire's anti-join finds it |
| h | A run of an earlier engine's build in flight across the deploy that moves the Observer | Whatever the database holds | It never resumes. Its turns stay at their rows' state and wait for the conversation's next fire, which plans them as any other. |
| i | A run in flight across a later deploy that changes `TurnOutcome` | — | `TurnOutcome` is an activity result in history: it changes additively, and a change to the steps the workflow issues goes behind `patched()` ([Steps](#steps), row e) |
| j | Backfill | See [Backfill](#backfill) | Residuals as in Backlog and Backfill: a straddling turn is observed again; a fire that committed corrections and then recorded `failedPhases: ["corrections"]` leaves its turns to reinforce once more; a contradiction re-observed from such a turn retires the rule its first reading reset; a whole turn that committed after the fire read larger ids is `backfilled` unobserved |
| k | A late reply in the window PR 0 can't see, an unanswered turn a late retry answers, or history written before PR 0 within the last 30 days | Both turns `pending`, then `applied` | The user's words count in both turns, for good: 1b decides `superseded` at discovery, so a turn 1a already applied stays applied. 1a removes the backstop the full design gives this history. |
| l | A rollback to the previous build after the migration | Its writes land on `contradicted_in_conversation_id` | That build's graduation clears only the conversation column, so a rule carrying a turn marker would fail the CHECK on it: the rollback procedure ([infrastructure.md](infrastructure.md) → Rolling back the Observer's turn cursor) runs `UPDATE steering_rules SET contradicted_in_turn_id = NULL` first. Its next contradiction of a reset rule then resets again rather than retiring. Residual: a process of the old build outliving the migration fails its graduations of marked rules until it stops. |
| l′ | A roll forward after such a rollback | The rows the migration wrote; nothing for the rollback's fires | The old build wrote no `turn_observations` rows and the backfill doesn't run again, so every turn it read is discovered `pending` and applied a second time: its corrections reinforce once more, and a contradiction it applied (keyed on the conversation, in a column the new build doesn't have) resets the rule once more. Residual of the same class as row k, bounded by the turns the rollback's fires read. |
| m | More pending turns than the cap | `pending` | [Follow-ups](#follow-ups-confirmed) take them, oldest first. Past a chain's budget they wait for the conversation's next idle fire or a [catch-up](#catch-up). |
| n | A rule merged or retired between extraction and apply | `applied` | `upsertCorrection` returns `stale`, counted as `unknownRuleReinforcementsSkipped` |
| o | A worker rebuilds the workflow (cache eviction, restart) | Unchanged | It replays from history: recorded steps return their results without re-running, the database is the authority, and every transition is guarded |

**Re-read cost.** Each fire, discovery scans every message row of the conversation twice, ids, roles and cursors and no content: `listUndiscoveredTurns`'s anti-join and `listOpenTurns`'s turn starts. Content is read for the planned turns and each one's context turn. A model call per turn replaces one per fire over the whole transcript.

<a id="slice-2a"></a>

## Slice 2a: Memories by Turn `[confirmed]`

Each fire extracts facts from the turns no fire has observed for memories, one model call per turn. It stores the extraction on the turn's `memories` row and then retains it under document ids keyed on the turn and each fact's position. A re-run re-sends the stored facts without a model call, and Hindsight replaces the documents it already holds. No fire reads the whole transcript. This is Rollout step 2, on [Slice 1a](#slice-1a)'s machine, ahead of 1b.

### What 2a ships, and what waits

| Part | In 2a | Later |
|-|-|-|
| Unit | Answered turns by cursor, as 1a. Every kind is observed, scheduled and pipeline turns included ([Decisions](#decisions)) | `superseded`, `unanswered` (1b) |
| States | `pending`, `held`, `held_extracted`, `extracted`, `applied`, `failed`, `skipped` (`empty`, `backfilled`, `aged_out`); the stored extraction | — |
| Steps | `discoverMemoryTurns`, then one `observeMemoryTurn` per planned turn, running extraction and retain; `recordObservationAttempt` as 1a's ([Steps](#steps)) | Separate extract, apply and attempt steps (1b) |
| Context | 1a's: the turn answered before, its user text and final reply, capped | 1b's budget |
| Failures | 1a's classification of the extraction call; a throw from the retain uncounted; `exhausted` as 1a's, guarded on the status and count the plan read | `PhasePause`, `rejected` (1b) |
| Profile | The conversation's current profile when the turn is extracted: its model and the rules it sees. The extraction records it, with its `profile_class` and whether it sees the user's rules | The turn's profile (1b) |
| Budget | As 1a | — |
| Audit | `memories` summed over the fire's turns; a fire that changed nothing writes no row (`nothing_new`); `turns` as 1a | The other `turns` counts (1b) |

### Storage

`turn_observations` as in [Storage](#storage), with the memories phase's values: `memories` in `observation_phase`; `held`, `held_extracted` and `extracted` in `observation_status`. The `extraction` column is nullable JSONB, `TurnExtractionSchema` through `jsonbZod`, holding its memories variant:

```typescript
interface MemoriesExtraction {
  readonly phase: "memories";
  readonly runId: string;             // the workflow id; a fresh uuid per /reflect. Provenance.
  readonly profileId: string;         // the profile the extraction ran under
  readonly profileClass: string | null; // its class, tagged on every fact
  readonly seesUserRules: boolean;    // whether its prompt could list the user's rules (admitsFirstParty)
  readonly items: ReadonlyArray<{     // index = document id suffix
    readonly fact: string;
    readonly network: MemoryNetwork;
    readonly compartment: string;     // loose: a custom compartment may be removed later
    readonly trust: MemoryTrust;
    readonly context?: string;
    readonly evidence: string;
  }>;
  readonly dropped: { readonly noEvidence: number };
}
```

The CHECK adds the memories phase's terms to 1a's:

```sql
(status = 'skipped') = (skip_reason IS NOT NULL)
AND (attempts > 0) = (failure_kind IS NOT NULL)
AND (failure_kind IS NULL) = (failure_message IS NULL)
AND (status <> 'failed' OR attempts > 0)
AND (skip_reason <> 'not_user_speech' OR (phase = 'corrections' AND turn_kind <> 'chat'))
AND (status NOT IN ('held', 'held_extracted', 'extracted') OR phase = 'memories')
AND (extraction IS NULL OR phase = 'memories')
AND (status NOT IN ('pending', 'held', 'skipped') OR extraction IS NULL)
AND (phase <> 'memories' OR status NOT IN ('held_extracted', 'extracted', 'applied') OR extraction IS NOT NULL)
```

The partial index widens to `WHERE status IN ('pending', 'held', 'held_extracted', 'extracted')`. The plan reads `pending` and `extracted` rows, the release `held` and `held_extracted` ones.

Two migrations. `0093_observation_memories_values` adds the enum values in a file of their own, since the CHECK, the index predicate and the backfill name them ([architecture rules](../.agents/rules/architecture-rules.md) → splitting one migration into two). `0094_observation_memories` adds the column, the index and the CHECK, with the backfill inline.

### 2a states and transitions

The corrections phase keeps 1a's. The memories phase:

```mermaid
stateDiagram-v2
  [*] --> pending: discover (answered turn)
  [*] --> skipped: migration (backfilled, aged_out)
  pending --> held: the fire's profile is bound
  held --> pending: released
  pending --> skipped: renders empty
  pending --> extracted: extraction stored
  pending --> pending: counted failure, attempts < 3
  pending --> failed: attempts = 3, or a terminal turn failure
  extracted --> held_extracted: the extraction's profile is bound, and it holds a fact
  held_extracted --> extracted: released
  extracted --> applied: retain acknowledged, or no fact to retain
  extracted --> extracted: counted failure, attempts < 3
  extracted --> failed: attempts = 3 (extraction kept)
  applied --> [*]
  failed --> [*]
  skipped --> [*]
```

| From | To | By | Guard | Writes |
|-|-|-|-|-|
| — | `pending` | `discoverTurns` | 1a's upsert | Row, `attempts = 0` |
| `held` | `pending` | `releaseHeldTurns`, when the fire's profile is not bound | `WHERE conversation_id = $1 AND phase = 'memories' AND status = 'held'` | — |
| `held_extracted` | `extracted` | `releaseHeldTurns`, for the rows whose extraction's profile is not bound | `WHERE id = ANY($1) AND status = 'held_extracted'` | — |
| `pending` | `held` | `holdTurn` | `WHERE id = $1 AND status = 'pending'` | — |
| `pending` | `skipped` (`empty`) | `skipEmptyTurn` | Same | `skip_reason` |
| `pending` | `extracted` | `storeTurnExtraction` | Same | `extraction` |
| `extracted` | `held_extracted` | `retainTurnMemories`, before the retain, when the extraction holds a fact and its profile is bound | `WHERE id = $1 AND status = 'extracted'` | — |
| `extracted` | `applied` | `retainTurnMemories`, once Hindsight acknowledges, or at once for an extraction with no facts | Same | — |
| `pending`, `extracted` | same, or `failed` | `recordTurnAttempt` | `WHERE id = $1 AND status = $from AND attempts = $seen` | `attempts + 1`, `failure_kind`, `failure_message`; `failed` at 3, or on a terminal failure from `pending`; extraction kept |
| — | `skipped` (`backfilled`, `aged_out`) | Migration `0094_observation_memories` | — | Row |

A turn-caused failure is counted from `pending`, with `$seen` read at the step's start. The exhausted step takes `$from` and `$seen` from the plan, so it counts nothing on a row another run moved since, whether it extracted the turn, held it or applied it. A step that stored its own extraction before failing for good counts nothing that fire; the next fire plans the row `extracted` and counts a recurrence. A corrections row is never `extracted`, so the corrections phase's transitions stay 1a's. Any other transition is illegal, and no store method writes one: nothing leaves `applied`, `failed` or `skipped`, and `extraction` is written once, by `pending → extracted`, and never rewritten or cleared.

### Held

A profile is **bound** when it doesn't see the user's instruction rules (`admitsFirstParty`) and one of the user's own memory rules is global or scoped to it (`bindsUnseenUserRule`, `src/agent/store/steering-rules.ts`). Its model can't be shown the rule, so it can't honour it.

- **Before the model call.** The step reads the fire's memory rules with the row. A bound fire moves the turn `pending → held` and calls no model.
- **Before the retain.** The step reads the rules of the profile the extraction recorded. When that profile is bound (`seesUserRules` false and a user's rule applies to it) and the extraction holds a fact, the step moves `extracted → held_extracted`, keeps the extraction, and retains nothing. An extraction with no facts has nothing a rule could forbid, and moves to `applied`. The test is the extracting profile's, not the fire's, because the prompt was that profile's.
- **Release**, in `discoverMemoryTurns`, before the plan:
  - `held → pending` when the fire's profile is not bound, since the extraction then runs under the rules that profile sees;
  - `held_extracted → extracted` for each row whose extraction's profile is no longer bound: the rule was retired.

Held rows leave the plan, so they never fill the cap. A `held_extracted` row stays held for as long as the rule that binds its extracting profile is live.

### One fire

`discoverMemoryTurns` runs `releaseHeldTurns` in one transaction. 1a's `discoverTurns` then runs for the phase in another, inserting the undiscovered turns' rows and reading the plan. The plan holds the `pending` and `extracted` turns, oldest first, up to `TURNS_PER_PHASE`, each with its status and attempt count. A turn's step:

1. Reads the row. A row in neither `pending` nor `extracted` returns `done`.
2. On a `pending` row it reads the fire's memory rules, and a bound fire holds the row. A turn that renders no text is `skipped` (`empty`). Otherwise the step calls the extraction, checks the evidence and stores the extraction (`pending → extracted`).
3. On an `extracted` row, read at the start or just stored, it reads the extracting profile's rules, and holds the row when that profile is bound and the extraction holds a fact. Otherwise `retainBatch` sends the stored items, unless there are none, and the row moves `extracted → applied`.

The retain runs outside any transaction. A throw from it returns `retain_unavailable`: Hindsight unreachable, or a 5xx or 4xx after the adapter's retries. The step retries it. Once the retries are spent, the row stays `extracted`, uncounted, and the next fire re-sends the stored items without a model call. A 4xx isn't counted against the turn because it can be account-wide: a removed bank, or a document id Hindsight refuses.

The walk matches each outcome as 1a's does, and `held` is a clean move:

| Outcome | Then |
|-|-|
| `applied`, `held`, `skipped` (`empty`), `done` | Next turn |
| `taken` | Stop the phase |
| `retryLater`, `failed` | Stop the phase |
| A turn's step failed for good with an uncounted kind, `retain_unavailable` and the compartments' load among them | Stop the phase as failed, counting nothing |
| A turn's step failed for good with anything else | `recordObservationAttempt` counts it against the turn on the plan's status and count; stop the phase as failed |
| `discoverMemoryTurns` failed for good | Stop the phase as failed |

The memories phase runs after corrections and consolidation, then the drain. A fire with nothing planned or staged runs 4 steps and writes no audit row; each planned turn adds one, each walk stopping at its first outcome that isn't a clean move.

**Files** (`src/agent/evolution/observation/`), one use case per group of transitions:

| File | Transitions |
|-|-|
| `release-held-turns.ts` | `held` → `pending`; `held_extracted` → `extracted` |
| `observe-turn-memories.ts` | The activity's use case: reads the row, dispatches to the use cases below |
| `hold-turn.ts` | `pending` → `held` |
| `store-turn-extraction.ts` | `pending` → `extracted` |
| `retain-turn-memories.ts` | `extracted` → `applied` / `held_extracted` |
| `walk-turns.ts` | Both phases' walk, the exhausted step |

`skip-empty-turn.ts`, `record-turn-attempt.ts` and `discover-turns.ts` serve both phases. `extract-memories.ts` is the prompt and the call over one rendered turn.

### Keys

- **Document ids.** Item `i` of a turn's stored extraction retains under `observer:turn:<turn_cursor>:<i>`. `retainBatch` replaces on `document_id`, and the stored items never change, so a re-send names the same documents with the same content and tags.
- **Tags and metadata.**
  - `network:`, `compartment:` and `trust:` come from the item.
  - `profile_class:` comes from the extraction's `profileClass`.
  - Metadata is `source: conversation`, with `per_tag` observation scopes.
- **Evidence.** An item counts only when its `evidence` quotes the turn's rendered text, tool results and forwarded text included, with case, whitespace and quote marks folded as in 1a. An item that fails is dropped and counted in `dropped.noEvidence`. A fact the model reads in the context turn is therefore not retained again.
- **Prompt.** The memory extraction prompt reads one `<turn>`, after an optional `<earlier_conversation>` holding context to resolve references with, as the correction prompt does.

### Audit

- `memories.extracted` and `byNetwork` count the facts this fire retained, and `skippedForUnseenRules` the turns it held.
- A fire that changed nothing writes no row and returns `skipped` (`nothing_new`). That is a fire with no turn planned in either phase, no staged row loaded, and no phase failed. A released row lands in the same fire's plan. A short conversation's turns are observed like any other's. `/reflect` then answers "Nothing new since the Observer last ran."
- `messageCount` is the conversation's message count, read in the audit row's transaction.

### Backfill

The memories half of [Backlog and Backfill](#backlog-and-backfill-proposed) → Backfill, as DML inside `0094_observation_memories`. A fire qualifies on `memories.extracted > 0` and a `messageCount` no larger than its conversation's message count. Rows then follow the latest qualifying fire's boundary:

- an answered turn at or below it is `skipped` (`backfilled`);
- any other answered turn whose newest row is over 30 days old is `skipped` (`aged_out`);
- every other turn gets no row.

The CHECK is added after the DML, so a row it refuses rolls the file back.

### Failure modes

| # | Crash, race or deploy | State left | Why it is safe, or the residual |
|-|-|-|-|
| a | Inside the step, before `pending → extracted` commits | `pending` | The retry calls the model again, the one billable re-run; nothing was written |
| b | After `extracted` commits, before Hindsight acknowledges | `extracted` | The retry reads the row, calls no model, and retains the stored items |
| c | Hindsight acknowledges, then the step fails before `extracted → applied` commits | `extracted` | The retry re-sends the same items under the same document ids and tags, which Hindsight replaces, then moves the row. Residual: if a rule binding the extracting profile appears in between, the retry moves the row to `held_extracted` with its facts already retained. |
| d | After `applied`, `held`, `held_extracted` or `skipped` commits, before Temporal records the step | That status | The re-run returns `done`. Residual: the audit row counts neither the facts of a turn applied this way nor a turn held this way. |
| e | A turn-caused extraction failure | `pending` with `attempts + 1`, or `failed` | As 1a's row d |
| f | The extraction throws something the classifier doesn't place | `pending`, uncounted | As 1a's row e |
| g | The retain throws, out of the step's retries | `extracted`, uncounted | The phase stops for the fire, and later fires re-send from the stored extraction. Residual until 1b classifies Hindsight's refusals: a batch Hindsight always refuses stalls the conversation's memories walk. |
| h | The step fails for good outside the extraction call and the retain: loading the turn or the rules, a transition, a bug | `pending` or `extracted` with `attempts + 1` (`exhausted`), or `failed` at 3 | As 1a's row e″, on the plan's status and count. When the step stored its extraction before failing, a recurrence is counted from the next fire on. A row can reach `failed` with its facts retained, when the failure followed an acknowledged retain. |
| i | Two fires at once | Each row moves once | Both may call the model for one `pending` turn. The first `pending → extracted` commits; the second's guarded UPDATE waits, raises `40001`, and its retry finds `extracted`: `taken`. A turn-caused failure in the second run is guarded on `pending`, so it counts nothing on the first run's extraction. Two runs on one `extracted` row both retain the same documents, idempotently, and one moves the row. Residual: one duplicate model call. A run that retains while another moves the row to `held_extracted`, or to `failed` at the cap, leaves its facts retained under that row for good; the race takes two runs on one turn within one retain's duration. |
| j | A memory rule set after the extraction's rules read, under a profile that sees the user's rules | `applied` | Residual: the extraction was prompted without the rule, so the rule binds from the next turn on |
| k | Between `releaseHeldTurns` and `discoverTurns`, which commit separately | Rows released, no plan recorded | The step's retry finds nothing to release and plans the released rows |
| l | A turn's reply commits after discovery's snapshot | Not discovered this fire | As 1a's row g |
| m | A run of an earlier engine's build in flight across the deploy that moves the Observer | Whatever the database holds | As 1a's row h |
| n | A run in flight across a later deploy that changes `MemoryTurnOutcome` | — | As 1a's row i |
| o | A rollback to the previous build after the migrations | Memories rows unread | That build reads only corrections rows and retains from the whole transcript under fresh ids. Its writes satisfy the CHECK, and it parses the audit rows 2a writes. Residual on rolling forward: the turns its fires read get memories rows `pending` and are retained again under turn document ids. |
| p | Backfill | Backfill above | Backlog and Backfill's residuals: a straddling turn is retained again; a fire whose retain Hindsight acknowledged before its step failed for good recorded 0, so its turns are retained again; a whole turn that committed after the fire read larger ids is `backfilled` unobserved |
| q | Hindsight accepts an async retain, then fails processing it server-side | `applied` | As the main table's row 19 |
| r | More open turns than the cap, or held turns, on a conversation nobody returns to | `pending`, `extracted`, `held` | As 1a's row m. A held turn waits for a fire whose profile isn't bound, and asks for no follow-up. |
| s | The conversation's profile changes between fires | Each turn extracted under the fire's profile | Residual until 1b: a turn's facts follow the rules, and carry the class, of the profile the conversation had when the turn was extracted |
| t | A worker rebuilds the workflow | Unchanged | As 1a's row o |

**Re-read cost.** Each phase's discovery and plan scan the conversation's message rows (ids, roles and cursors) as 1a's do. Content is read for the planned turns and each one's context turn.

<a id="steps"></a>

## Steps `[confirmed]`

One sequence runs a fire: `runObserver` (`src/agent/evolution/observer.ts`), pure, over `ObserverCalls`, the fire's steps. Two callers run them:

- **`conversation/idle`** and **`observer/backlog`** start `observerWorkflow` (`observer.workflow.ts`) as the `observer` and `observer-backlog` functions (`observer-function.ts`): one lane, one run at a time per conversation, each step an activity. Database steps get a 1-minute `startToCloseTimeout`; the model and Hindsight steps (`observeCorrectionTurn`, `observeMemoryTurn`, `consolidateCorrectionRules`, `classifyPendingMemoryBatch`, `retainPendingMemoryBatch`) 15 minutes, heartbeating every 10 seconds under a one-minute `heartbeatTimeout` and aborting their provider calls on the activity's cancellation. A Hindsight retain takes no signal, so a cancel waits for one in flight, which is idempotent by document id; a turn's retain that has not answered in two minutes reads as `retain_unavailable`, so a hung Hindsight leaves the attempt uncounted. Each step has 2 attempts. `runId` is the workflow id.
- **`/reflect`** (`trigger-reflection.ts`) calls the same steps directly, once each, with a fresh uuid as `runId`. A step's failure reaches the user who asked and counts nothing: an `ObserverStepError` as the same typed kind the workflow reads, and any other throw as it was thrown, where the workflow reads `internal`.

| Step | Reads and writes |
|-|-|
| `loadObserverFire` | The conversation, its profile and active channel types, in one transaction; resolves the profile's model. No conversation or profile: the fire returns `skipped`. A model that doesn't resolve fails the run with a non-retryable `config` failure, before any phase, and writes no audit row. |
| `discoverCorrectionTurns`, `discoverMemoryTurns` | Discovery and the plan ([Slice 1a](#slice-1a), [Slice 2a](#slice-2a) → One fire) |
| `observeCorrectionTurn`, `observeMemoryTurn` | One planned turn, by its row, after loading the provider and, for memories, the compartments and the profile's class |
| `recordObservationAttempt` | The `exhausted` count after a turn's step failed for good |
| `consolidateCorrectionRules` | Consolidation, when the active rule count crosses its threshold |
| `loadPendingMemoryBatch`, `classifyPendingMemoryBatch`, `retainPendingMemoryBatch`, `deletePendingMemoryBatch` | The drain: the batch's ids, then the classifier's labels per id, a custom compartment as its row's id, then the retain of the classified rows, which names each compartment again and returns the ids it retained, then the delete of those and the withheld rows. Each step re-reads its rows by id: a classified row the retain left out, deleted since by another fire's drain or classified under a custom compartment deleted since, is neither deleted nor counted in `drained`. |
| `recordObserverEvent` | The audit row, keyed on the workflow's execution (`<workflowId>@<runId>`, since a rebuilt Temporal can start a workflow id again), with the conversation's message count. The fire's [follow-up](#follow-ups-confirmed) is sent after it, so the next fire's daily budget counts this one. |

**Payloads.** A step takes and returns ids, counts, enums and verdicts. Message text, extractions, memory content and the names the user gave stay in Postgres, and history holds none of it. The profile's class, the custom compartments and the turn's provider are loaded inside the step that uses them.

**Failures are values.** A step that can fail for a reason that isn't the turn's returns a `Result` with `ObserverStepError` (`observation/step-error.ts`), which `resultActivity` converts once:

| Kind | When | Disposition |
|-|-|-|
| `extraction_unavailable` | The extraction throws something `classifyTurnFailure` doesn't place as the turn's; or, in a turn step, the provider, the compartments or the profile's class don't load | Retryable |
| `retain_unavailable` | Hindsight refuses or misses a turn's retain | Retryable |
| `config` | The model doesn't resolve (`ProviderConfigError`), in any step | Non-retryable |

`ObserverSteps.settle` runs a step and returns `{ ok: true, value }` or `{ ok: false, failure }`, where `failure` is the step and a kind: one of the above, `timed_out` for a start-to-close timeout, `worker_lost` for a heartbeat timeout, or `internal` for anything else (`readStepFailure`). In the workflow the step's own cancellation rethrows; `/reflect`'s `settle` rethrows every failure. A turn walk counts `internal` and `timed_out` against the turn (`countsAgainstTurn`), recording `<step>: <kind>` as the attempt's message: a turn whose step runs past its timeout on every attempt would otherwise hold the walk for good. Every other kind leaves the turn uncounted. Inside consolidation and the drain, any failure, the provider's and the compartments' included, costs that phase. A failed step's phase is named in `failedPhases`, and the fire's later phases and audit row still run.

**Messages stay in the worker.** A failure crosses history as its kind: the worker's activity interceptor logs the class, codes and stack frames of what a step threw and fails it with the error's class name and a fixed message in place of the error's text, and an untyped throw once the step's cancellation has aborted becomes a `CancelledFailure`, while a typed failure passes as it is ([orchestration-temporal.md](orchestration-temporal.md) → Errors).

**Failure modes of the steps.** Each turn's row is its re-entry guard ([Slice 1a](#slice-1a), [Slice 2a](#slice-2a) → Failure modes), so a step's second attempt finds what its first committed.

| # | Crash, race or deploy | State left | Why it is safe, or the residual |
|-|-|-|-|
| a | A step commits, then its attempt fails before Temporal records the result | The committed state | The retry reads the rows and changes nothing twice: discovery upserts, a turn returns `done`, a drain re-classifies and re-retains under the row's id as document id, a delete deletes nothing |
| b | `recordObserverEvent` commits, then its attempt fails | One audit row | The row is keyed on `evolution_events.run_id`, so the retry returns it. Residual: a call scheduled by a release without the key carries no run id, and its retry inserts a second row. |
| b′ | The audit row commits, then the worker dies before the follow-up is sent | The row | The workflow resumes at `emit`, which is retried until Temporal takes it. Under `/reflect` a send that fails is logged and named in the reply, though the row still says `immediate`, and the turns wait for the next idle fire. |
| c | A worker dies inside a model or Hindsight step | Unchanged | The missed heartbeat fails the attempt within a minute and the retry runs elsewhere |
| c′ | A turn step runs past its start-to-close timeout on both attempts | `pending` or `extracted` with `attempts + 1` (`exhausted`), or `failed` at 3 | `timed_out` counts, so a turn that always runs too long is given up after `MAX_TURN_ATTEMPTS` fires rather than holding the walk |
| c″ | A turn step's heartbeats stop on both attempts | The row as the last attempt left it, uncounted | `worker_lost` is not the turn's: the phase fails, and a later fire retries the turn. An `extracted` row is re-sent from its stored extraction. |
| d | Two runs at once for one conversation: `/reflect` beside a lane run | Each row moves once | As Slice 1a's row f |
| e | A deploy with a run open | The run continues | The workflow replays its history on the new build; a change to the steps it issues goes behind `patched()` ([temporal.md](../.agents/rules/temporal.md) → Versioning), as `observer-follow-ups` guards the follow-up's `emit`: a run whose last task ran before follow-ups existed finishes without one |


## Rollout `[proposed]`

Each PR is shippable and reviewable on its own. Migration numbers shift if other migrations land first, so the names are what matter.

0. **Late replies**, first. `0070_messages_first_inbound`, generated: the nullable `messages.first_inbound_message_id`, written by `create-user-message`, with the `messages` schema in [transport/overview.md](transport/overview.md) and the [data-model.md](data-model.md) index entry updated. `persistTurn` returns `persisted` when its cursor already has a reply and refuses when a later turn covers it ([Late replies](#late-replies)); the `handle-message` durability map in [crash-recovery.md](crash-recovery.md) gains PR 0's crash rows. Tests: a `TranscriptStore.isCursorRebatched` PGlite test (a covering chat turn row, a later pipeline stage prompt that doesn't count, a NULL range start); replay tests of a retried turn landing after a younger one (no row, no delivery, `superseded`, the degradation still reported), of a second run of the same batch (`superseded`), of a re-run after commit with a covering turn row committed in between (`persisted`, emits and delivery run, no duplicate rows), and of a legacy `{ id }` memo parsed as `persisted`.
1. **Turn store and corrections by turn**, in two PRs.

   1a. **The cursor**, as [Slice 1a](#slice-1a) specifies:
   - `renderTurn`, `renderContext` and the evidence check (`src/agent/evolution/observation/turns.ts`), `classifyTurnFailure` (`failure.ts`);
   - `TurnObservationStore`, with its transitions and their PGlite tests, the CHECK violations among them; `TranscriptStore.listTurnMessages` and `findAnsweredCursorBefore`;
   - `discoverTurns`, `observeTurnCorrections` and a use case per transition (`applyTurnCorrections`, `skipEmptyTurn`, `recordTurnAttempt`), the per-turn walk in `observer.ts`, and `TURNS_PER_PHASE`;
   - `contradictLearningRule` on `contradicted_in_turn_id`;
   - `0081_turn_observations`, generated, with the corrections backfill inline: the enums, the table, `steering_rules.contradicted_in_turn_id`;
   - `turn_observations` in [data-model.md](data-model.md)'s table index, pointing here.

   Tests: the premise (two fires over one transcript reinforce once), Failure Modes rows a, b, e, e″, f and h as tests, (b) and (h) as replay tests, the classification matrix, the migration's backfill, and the learning-loop cassette re-recorded.

   1b. **The rest of the corrections phase**: `ConversationObservation`, `superseded` and `unanswered`; separate extract, apply and attempt steps; `PhasePause` and `callExtractionModel`; the turn's profile and channel types; the context budget; the rest of `turns.corrections` in the audit row, `/learned` and the web table; the corrections variant of `extraction`, with a CHECK that exempts the corrections rows applied before it, in a generated migration; the memories variant keeps parsing 2a's rows. Tests: each remaining Failure Modes row that applies to corrections, a lost result as the step's use case re-run over the rows it committed, a history in `replay.test.ts` for each branch with commands of its own, each `TurnFailure` and `PhasePause` to its transition, `/reflect`'s throw, and a concurrent-apply test on the real driver.
2. **Memories by turn**, as [Slice 2a](#slice-2a) specifies, ahead of 1b:
   - the memories phase on 1a's machine: `held` and `held_extracted`, the stored extraction, positional document ids, and evidence;
   - `0093_observation_memories_values` and `0094_observation_memories`, generated, with the memories backfill inline in the second;
   - `nothing_new` for a fire that changed nothing, with `too_short` retired, and `messageCount` the conversation's message count;
   - the run id threaded into `runObserver` and recorded on each extraction;
   - memory.md's extraction section updated.

   Tests: Slice 2a's Failure Modes rows b, c, d, g, h, i, k and m, with (b), (c), (h) and (m) as replay tests; held release to both targets; each CHECK refusal; `nothing_new` planning the same steps on a replay; the migration's backfill; and the learning-loop cassette re-recorded.
3. **Drop `contradicted_in_conversation_id`** `[confirmed]`: `0122_drop_conversation_contradiction_marker`, generated. Releases have carried 1a since 2.16.0.
4. **Hindsight raw-retain spike**, optional, as in [Hindsight Raw Retain](#hindsight-raw-retain-proposed).

When 1b merges, this document's sections move to `[confirmed]`; [Slice 1a](#slice-1a) and [Slice 2a](#slice-2a) already are.

**Side bugs**, separate fixes found while designing this:

- A scheduled fire's rows and a user message never share a batch: a batch is one source class ([turn-batching.md](turn-batching.md#admission)), so a failed fire followed by a user message fails no turn of the user's.

## Decisions

- **One model call per turn.** Measured against the ~2–3× input estimate ([Backlog and Backfill](#backlog-and-backfill-proposed)); k turns per call only if real days exceed it.
- **Scheduled and pipeline turns are observed for memories.** The evidence check filters restated tool output, and the per-fire cap bounds the cost, with the daily budget from 1b on.
- **No operator retry for `failed` yet.** `failed` is visible in `/learned` and the audit row; a command comes when a real `failed` turn needs it.
- **PR 1 carries the store and corrections together. Memories are PR 2**, shipped on Slice 1a's machine ahead of 1b ([Slice 2a](#slice-2a)).
- **PR 1 ships in two**: 1a is the cursor on this design's unit and keys ([Slice 1a](#slice-1a)), 1b the rest of the corrections machine on the same rows.
- **`/reflect` is sync**, capped at `REFLECT_TURNS_PER_PHASE = 3`, with a follow-up for the rest.
- **`BACKFILL_MAX_AGE` is 30 days.** Older dormant history is skipped as `aged_out`, terminally.
- **The late-reply fix ships first, as PR 0**, with the batch range it and `superseded` share. `superseded` is the backstop for history and for the interleaving PR 0 can't see, for turns 1b discovers: a turn [Slice 1a](#slice-1a) already applied keeps its count (its row k).
- **#607 closes** once this design is accepted: its token-budget chunks had no durable identity, and its idempotency keys came from model citations.
- **memory.md's `observation` facts sentence** (Recall says the extraction LLM produces them routinely; Hindsight's extraction yields only `world` and `experience`, and `observation` comes from consolidation) is corrected in a separate docs PR. The recall-filter override stays.
