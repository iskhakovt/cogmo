# Crash Recovery `[confirmed]`

How `handle-message` survives worker crashes, what re-executes on resume, and why some side effects intentionally re-run.

## The Inngest model in one paragraph `[confirmed]`

Inngest does not pause and resume coroutines. It re-invokes the entire function over the wire — **at every step boundary, on success, not just on retry**. The SDK matches each `step.run("id", ...)` against state stored on the Inngest server and, if the ID is already in the state, returns the cached value **without calling the body**. Code outside `step.run` runs on every invocation, so a function with N steps executes its bare body up to N+1 times on a clean run.

SDK v4's checkpointing usually collapses that: sequential steps execute in one request, with results checkpointed in the background. But checkpointing is an *optimization with documented fallbacks*, not the contract — the SDK drops back to one-invocation-per-boundary orchestration whenever it hits parallel steps (`Promise.all` over durable tools does this every time), a step failure/retry, a lease migration, or the connect-mode `maxRuntime` (300s of continuous execution). Design every function for the per-boundary model; treat single-request execution as a bonus.

This has two consequences:

1. **Side effects inside `step.run` are exactly-once across replays and retries.** Inserting a row, sending an event via `step.sendEvent`, calling an LLM via `step.run` — all run once, then their results are cached. Side effects *emitted from inside a step body* (streaming tokens to a transport, pushing a status banner) fire live on the execution and are suppressed on replay — only the *return value* must be JSON-serializable, not the work.
2. **Everything outside `step.run` is at-least-once — typically once per remaining boundary.** A DB write, an API call, or an LLM call in the bare function body re-fires on every re-invocation. On the happy path. This is not a retry concern: a clean turn with three durable tool calls re-executes its bare body about four times.

The bug class to catch is #2 — and to catch it you have to **count boundaries, not retries**. The contract below makes #1 vs #2 explicit for `handle-message`.

## `handle-message` durability map `[confirmed]`

| Phase | Step ID | Body | Side effect | Replays from cache |
|-|-|-|-|-|
| Load | `load-conversation` | `agentStore.getConversation` | DB read | ✓ |
| Load | `last-assistant` | `agentStore.getLastAssistantMessage` | DB read | ✓ |
| Load | `load-inbound` | `transportStore.getUnbatchedInbound` | DB read | ✓ |
| Persist | `create-user-message` | `agentStore.insertMessage` (user), cursored on the batch's last inbound — returns nothing. First normalizes the batch's attachments ([transport/attachments.md](transport/attachments.md)) | **DB write**; S3 reads and writes, image decoding, `attachment_originals` writes, and `countTokens` for text documents | ✓ |
| Load | `load-turn-transcript` | `loadTurnHistory` (`findUserMessageByInbound` + `getLatestSummary` + `listMessages` / `getHistoryAfter` + `listTurnContexts` + `listRejectedAttachmentOriginals`) — returns the compacted view, earlier turns led by their stored turn contexts, a ref to a rejected original as its placeholder, positionally-aligned message ids, turn-context inputs and transcript heads (absent from a memo written before heads), and the turn's own row (id and `created_at`), found by the inbound cursor it was written with | DB read | ✓ |
| Load | `freeze-core-memory-scope` | `loadCoreMemoryScope` — returns the turn's core-memory scope: none, unclassed, or the profile's class with its restricted flag | freezes non-durable reads (profile, profile classes) | ✓ |
| Load | `freeze-turn-inputs` | `resolveVoiceMode`, `delivery.hasBatchTargets()` and `freezeToolTable` over the live tool catalog — returns `{ voiceMode, batchDelivery, tools }`, the table (definitions + dispatch policy) as JSON text | freezes non-durable reads (profile, voice config, delivery handle, tool catalogs) | ✓ |
| Load | `load-system-prompt` | `loadSystemPrompt` — renders the system prompt and its configuration digest from the frozen scope and tool table, and loads the conversation's latest snapshot, the delivery channels and the core-memory changes since the snapshot | DB read + assembly | ✓ |
| Load | `freeze-model-limits` | `freezeLimits` — freezes the context window and output limit the budget derives from, and the route's attachment limits the cutoff and the size cap derive from | freezes non-durable reads (row limits, LiteLLM catalog, the provider's route) | ✓ |
| Recall | `auto-recall` (conditional) | `service.memory.recall` (failure degraded to no-memories and counted in `cogmo.memory.recall.failures`, both inside the body) | **embedding + vector search** | ✓ |
| Compact | `load-last-tokens` | `getLastTokens` — freezes the skip-counting input, which `persist-new-messages` rewrites mid-run | DB read | ✓ |
| **Compact** | *(none — runs on every invocation)* | `compactMessages` (token count, summarize, truncate) over the history rendered under the attachment cutoff, which the bare body fixes first from the sizes the refs carry ([prompt-caching.md](prompt-caching.md#sources-and-fixes) → source (d)), with this turn's message led by its undeduplicated turn context | token counting + decision | ✗ |
| Compact | `count-tokens-<n>` (conditional — the turn counts) | `provider.countTokens` over the view, after the turn's Strategy 1 clearing | **full-payload POST** | ✓ |
| Compact | `summarize-prefix-outcome` (conditional) | status push, the span's fork rendering (its own attachment cutoff where the summarization route's budget is smaller) + `provider.chat` for prefix summarization, its `input_transformations` counted in `cogmo.prompt.server_mismatches`; returns `{ text, stopReason }` | **LLM call + stream push** | ✓ |
| Compact | `persist-summary` (conditional) | `agentStore.insertOrRecoverSummary` — stores what `summarize-prefix-outcome` produced; failures degrade inside the body | **DB write** | ✓ |
| Context | `open-system-prompt-epoch` (conditional — the turn doesn't continue the epoch) | `openSystemPromptEpoch` — renders the system prompt again and `insertOrRecoverSystemPromptSnapshot`s it with the turn's attachment cutoff, keyed on the turn's row, with its `reason`; returns the epoch. `[confirmed]` When its insert stored the row and the head check found a violation, counts `cogmo.prompt.prefix_violations{site: "turn"}` and logs the first diverging assistant row | **DB write** | ✓ |
| Context | `render-turn-context` | `storeTurnContext` — renders the turn context with the memories and core-memory changes no surviving turn context shows, and the delivery channels, and `insertOrRecoverTurnContext`s it; returns the stored text, which replaces the provisional block | **DB write** | ✓ |
| **Streaming glue** | *(none — runs on every invocation)* | the attachment cutoff and the renderer (refs resolved through the process memo; a JSON-string turn row's inbound attachments downloaded), `getProfile`, `deliveryRouter.prepare`, the live tool catalog and its binding to the frozen table, the provisional turn context and its swap, the epoch decision and thinking-block stripping, `compactMessages` orchestration, opening the turn's transcript (its history sanitization and h₀, the digest of the system prompt and tools its heads chain from) and recording each request it sends, the head checks `[confirmed]`, the loop's control flow and its entry check that the registry it dispatches on defines the transcript's tools | cheap reads + deterministic assembly | ✗ |
| Loop | `llm-iter<N>` (one per iteration) | the late-reply check, which returns `superseded` without a provider call when another reply owns the turn's inbounds ([Late replies](#late-replies-confirmed)), then stream drain + in-step Class C repair; tokens stream to the delivery layer live from inside the body. `[confirmed]` Also returns the head of the request it sent and the `input_transformations` the adapter surfaced, which it counts in the body ([prompt-caching.md](prompt-caching.md#head-check-confirmed) → Head check); both are optional, absent from a memo written before them. Every invocation compares the head with the request it rebuilds | **LLM stream + emission** | ✓ |
| Loop | `tool-iter<N>-<P>` (per durable tool call) | the tool handler | **tool side effect** | ✓ |
| Loop | `emit-tool-results-iter<N>` (per tool-bearing iteration) | push the iteration's `tool_result` events to the delivery layer | **stream pushes (media cards)** | ✓ |
| Loop | `truncation-notice-iter<N>` (conditional — final iteration stopped at `max_tokens` with text) | push the truncation notice after the partial reply | **stream push** | ✓ |
| Degrade | `degraded-reply` (conditional) | `synthesizeDegradedReply` (its `input_transformations` counted in `cogmo.prompt.server_mismatches`) + retract/apology pushes; returns the apology text | **LLM call + stream pushes** | ✓ |
| Close | `finish-stream` | `delivery.finish`; returns the sessions whose stream failed | **stream writes** | ✓ |
| Persist | `persist-new-messages` | In one transaction, reading only rows newer than the `last-assistant` reply: `findLastAssistantMessageByInbound` on the turn's cursor (a reply with this run's final content is its own earlier write: `persisted` with its id; a different one is another run of the batch: `superseded`; neither writes), then `isCursorRebatched` (a later turn row covers the cursor: `superseded`, nothing written), else `agentStore.insertMessages` (batch INSERT: intermediate tool turns + final assistant) and the cooldown clear. Records `cogmo.agent.iterations` unless it found its own earlier write (a `superseded` attempt retried before Inngest stored its result records twice). Returns `{ kind: "persisted"; messageId } \| { kind: "superseded" }`; a `{ id }` memo reads as `persisted` ([Late replies](#late-replies-confirmed)). `[confirmed]` Each assistant row carries its `transcript_head`, hashed in the body, whose status comes from the turn's compaction, the iteration outcomes and the in-turn check; an in-turn divergence is counted here (`site: "iteration"`), on the attempt that inserts the rows | **DB write** | ✓ |
| Persist | `emit-cooldown-cleared` (conditional — `persisted`, the turn probed an elapsed cooldown) | `step.sendEvent("conversation/cooldown/cleared")` | Inngest event | ✓ |
| Persist | `emit-conversation-degraded` (conditional — the loop degraded, `persisted` or `superseded`: the apology already streamed) | `step.sendEvent("conversation/degraded")` | Inngest event | ✓ |
| Deliver | `batch-delivery` (conditional — `persisted`, batch targets) | image resolution via `Promise.allSettled` + `delivery.deliverBatch` | **S3 GET + network send to batch adapters** | ✓ |
| Deliver | `redeliver-unstreamed` (conditional — `persisted`, a stream failed at finish) | `delivery.deliverUnstreamed`: the reply's text through those sessions' batch `deliver` | **network send** | ✓ |
| Notify | `send-response` (conditional — `persisted`) | `step.sendEvent("response/ready")` for the persisted reply's id | Inngest event | ✓ |
| Resume | `flush` (conditional — `persisted`, resume policy `flush`) | `step.sendEvent("inbound/ready")` | Inngest event | ✓ |

The handler (`src/agent/handle-message.ts`) runs one module per phase from `src/agent/handle-message/`, in order: `admit-turn`, `record-user-message`, `load-turn-transcript`, `freeze-turn-inputs`, `resolve-turn-model`, `render-turn-view`, `check-turn-head`, `assemble-turn-context`, `compact-turn`, `finalize-turn-context`, `run-turn-loop`, `persist-turn`, `deliver-reply`. `onFailure` is `report-turn-failure`. Each module's doc lists the steps it plans.

The non-durable regions are:

- **`compactMessages` orchestration.** The threshold decisions are cheap relative to what a step would cost to freeze, and `historyMessages` carries resolved base64 image payloads that must not land in Inngest state. Its inputs are stable across invocations (durable history + durable `auto-recall` + the frozen tool table + `load-last-tokens` + deterministic image resolution), and each count is a durable `count-tokens-<n>`, so every replay reaches the same verdicts. Its one LLM call, summarization, is durable — see [Why only summarization's LLM call is durable](#why-only-summarizations-llm-call-is-durable-confirmed) below.
- **Head checks** `[confirmed]`. The across-turn check (`check-turn-head`) hashes the turn's view, the loaded history as the epoch sends it, through the latest stored head, and compares no digest when the turn advanced its attachment cutoff; the in-turn check compares the head of each request the loop's transcript records with the head its iteration's memo holds, when it holds one. Both re-run on every invocation over memoized inputs (`load-turn-transcript`, `load-system-prompt`, `freeze-turn-inputs`, the `llm-iter<N>` outcomes), so every invocation reaches the same verdict, unless an attachment the turn sent becomes unreadable in between, which renders as a placeholder and diverges (the residual in [prompt-caching.md](prompt-caching.md#head-check-confirmed) → Replay safety); neither counts: `open-system-prompt-epoch` and `persist-new-messages` do, once ([prompt-caching.md](prompt-caching.md#head-check-confirmed) → Head check).
- **Streaming glue.** The loop's control flow, delivery-handle preparation, per-turn tool-handler/service assembly, and image resolution re-run on every invocation. This is fine *because* everything expensive or emitting inside the loop is a step: the drain of each LLM iteration (including its live token emission) runs inside `llm-iter<N>`, so a replayed invocation walks the loop over cached outcomes without touching the provider or the user's screen. Note the once-believed constraint here — "you cannot stream out of `step.run`" — conflated two things: *returning* a stream from a step (impossible; the return value is a single JSON payload) and *emitting* to a transport from inside a step body (normal, and suppressed on replay, which is exactly the desired behavior). See "Durable LLM iterations" below.

**Turn inputs are frozen.** `freeze-turn-inputs` records what a turn resolves from reads that can change or fail between invocations: in chat turns the voice decision and whether there are batch targets, and in chat and stage turns the tool table (a stage's is restricted to the stage). The tool table is each spec's data half — the provider-facing definition plus `durable`, `parallelSafe`, `sideEffectful` and `invocationBudget` — returned as JSON text and parsed on every invocation, the first included, because the server re-sorts object keys in memoized output (`src/agent/turn-tools.ts`). Every invocation still builds the live catalog, where `SkillRunner.listToolDefs` skips a skill whose source is unreadable and `buildSkillTools` returns `[]` when the whole list fails, and `bindFrozenTools` attaches its handlers to the frozen table, so the offered tools, `# Tools`, the step graph and the Class D verdicts are the same on every invocation. A frozen tool missing from the live catalog answers with an `is_error` result, or replays its `tool-iter<N>-<P>` result if that step already ran; a live tool the turn didn't freeze is not offered. `voice-delivery` and `batch-delivery` are gated on the frozen decisions and re-check the live capability inside their bodies. `freeze-core-memory-scope`, in chat and stage turns, records which core memory the turn reads and writes ([memory.md](memory.md#core-memory-scope-by-profile-class-confirmed)); the prompt, the turn's Service and the tool table all take it from there. It is its own step because `freeze-turn-inputs`' result is a contract with runs in flight across a deploy, and it runs before the live catalogs are built, so the invocation that executes it reads none of them. `freeze-model-limits`, in chat and stage turns, records the model's resolved context window and output limit, and the route's attachment limits, which a memo from before Append-only step 4a lacks; such a memo fixes no cutoff and keeps the 20 MB size cap. It runs before `auto-recall`, since the attachment cutoff decides the epoch the turn's context is assembled against; a sequential run in flight across that reorder plans the step at its new position and runs it once. A model catalog refresh can replace the process's catalog between invocations ([providers.md](providers.md#limits-resolution)), and the budget derived from those limits decides which compaction steps the turn plans. Accepted residuals:

- The frozen table and the base prompt can come from profile reads in different invocations if a settings change lands between them. `# Tools` and `tools` always match.
- A tool edited mid-turn keeps its frozen definition while the live handler serves the call.
- On a deploy that adds a step (`freeze-turn-inputs`, `load-turn-transcript`, `render-turn-context`, `freeze-core-memory-scope`, `load-system-prompt`, `open-system-prompt-epoch`, `freeze-model-limits`, `finish-stream`, `redeliver-unstreamed`), an in-flight run whose later steps are requested by name (it has planned a parallel tool group) reaches the unrun step. The SDK neither runs nor reports a new step while another is requested, so after its 10-second step timeout it answers `step-not-found` and that attempt fails. Other in-flight runs execute the step once.
- A deploy that moves a compaction threshold changes which compaction steps a run in flight across it plans. A run whose fast path skipped counting can plan `count-tokens-1`; one whose memoized count sits between the old and new summarization trigger can plan `summarize-prefix-outcome`, a recount and `persist-summary` when its prefix is eligible. Such a run fails as above when it has planned a parallel tool group, and its later iterations send the new clearing intent. A summary it adds after a memoized `llm-iter<N>` changes the prefix that iteration was sent: the head check records the violation, and where preserved thinking is enforced the iteration's thinking blocks mismatch on the next request.
- A run in flight across the deploy that adds `freeze-core-memory-scope` keeps the unscoped prompt and tool table it memoized, while its reads and writes follow the scope the new step records: a third-party profile's turn can offer the core-memory tools, and the Service refuses its writes.
- A run in flight across the deploy that adds the snapshot steps runs them once, and its turn opens the conversation's first epoch. Iterations it memoized before were sent the prompt `assemble-prompt` built, so the turn's thinking blocks from them sit after the epoch's opening row and replay on every turn of that epoch: a cache miss on the turn's next request, and where preserved thinking is enforced, a mismatch on every later turn until the next epoch opens.

**The turn context is rendered once.** `render-turn-context` adds one step boundary per turn (chat and stage alike), so one more bare-body pass on a run that doesn't checkpoint it away. What the bare body gains is rendering over memoized values: the provisional block from the turn row's `created_at`, the `auto-recall` result and the frozen voice decision; the deduplication over the compacted view and `load-turn-transcript`'s stored inputs; and swapping the step's stored text into the turn's message. The step returns a string, so the server's key sorting can't reach it, and the message id it stores under is the turn row's, from `load-turn-transcript`. A retry after the insert commits returns the stored row's text (see [prompt-caching.md](prompt-caching.md) → Turn Context → Data model).

**The system prompt is a snapshot.** A turn that continues its epoch has one prompt step, `load-system-prompt`; one that opens an epoch adds `open-system-prompt-epoch`, one more bare-body pass. The bare body decides over memoized values alone: what `load-system-prompt` returns, `load-turn-transcript`'s message ids, the compacted view, and whether `persist-summary` returned — a permanently failed one rethrows its cached error on every invocation — so every invocation reaches the same verdict, strips the same thinking blocks, announces the same blocks and plans the same steps. Both steps return objects whose request-bearing fields are strings, times as ISO text, so the server's key sorting changes nothing the request carries. The opening step renders again rather than store `load-system-prompt`'s text, so the snapshot's `created_at` is when the core memory it shows was read ([prompt-caching.md](prompt-caching.md#system-prompt-snapshot-confirmed) → Announcement tracking).

**Where the turn's row comes from.** The turn context is keyed to the turn's user row and shows its `created_at`. `load-turn-transcript` reads that row in the same transaction as the history, with `findUserMessageByInbound` on the cursor the row was written with: in a chat turn the batch's last inbound, in a stage turn the prompt inbound `persist-stage-prompt` returns. Neither insert step returns the row (why: `.agents/rules/inngest.md` → A memoized result is a contract with runs in flight). The lookup applies the turn-row predicate in [prompt-caching.md](prompt-caching.md#stored-shapes-confirmed) → Stored shapes. A cursor with no row behind it fails the step without retries (`TurnRowMissingError`).

**Batch delivery is durable.** The `batch-delivery` step runs *after* the non-durable streaming section completes and the assistant message is persisted, so it doesn't inherit the streaming constraint. Wrapping it gives exactly-once `sendMessage` / `sendPhoto` to batch adapters on retry + observability in the Inngest UI. Generated-image bytes flow through the step body in memory; the return value is only a small `{ delivered, failed }` record, so state stays lean. The step is gated by the frozen `batchDelivery` decision — for pure-streaming setups (Telegram-only), the block is skipped entirely and no S3 downloads happen.

### Late replies `[confirmed]`

`conversationTurnConcurrency` counts executing steps, not runs (`src/inngest/concurrency.ts`), so a failed turn's retry can run between a younger turn's steps. Admission's staleness guard compares against the memoized `last-assistant`, so the retry doesn't see the younger turn, which re-batched the failed turn's inbounds: `getUnbatchedInbound` loads every non-`pipeline` inbound above the newest answered cursor. Persisting the retry's reply would answer the same words twice. The design, and how the Observer uses the batch range, is in [observation.md](observation.md#late-replies); this section is the durability contract.

`create-user-message` therefore records the batch's range on the turn row (`messages.first_inbound_message_id`, [transport/overview.md](transport/overview.md#inbound-message--message-attribution)). A later non-pipeline turn row B **covers** the cursor C when `B.first_inbound_message_id <= C < B.last_inbound_message_id`; a B with no range start (an unknown range) covers any C below its cursor. Pipeline stage prompts never count, by the same `source <> 'pipeline'` left join as `getLastAssistantMessage`.

`persist-new-messages` reads both conditions in its insert's transaction, over rows newer than the reply `last-assistant` found, so its cost tracks the current turn (a range scan on `idx_messages_conv_id`):

1. An assistant row already carries the cursor: a run of this batch committed. Messages carry no run id, so the newest such row's content tells the runs apart. The turn's final message comes from a memoized step (`llm-iter<N>` or `degraded-reply`), so this run's own earlier write holds exactly that content (`jsonb` equality): it returns `persisted` with that row's id and writes nothing. A different content is another run of the same batch, which owns the cursor: `superseded`.
2. Otherwise a covering turn row exists: `superseded`, nothing written.
3. Otherwise it inserts the turn's rows and clears an elapsed cooldown.

On `superseded` the run skips `emit-cooldown-cleared` (no cooldown was cleared), delivery, `send-response` and `flush`, and returns `{ status: "skipped", reason: "superseded" }`. It still runs `emit-conversation-degraded` when the loop degraded, because the apology already streamed. The step records `cogmo.agent.iterations` for every outcome whose loop ran in this run: an insert and both `superseded` cases, not the re-run that finds its own write.

**Before an iteration streams.** Each `llm-iter<N>` body first asks `isTurnSuperseded` (`src/agent/handle-message/is-turn-superseded.ts`), which asks the persist check's two questions in one transaction, over the same rows and without the content comparison: does an assistant row carry the cursor (`isCursorAnswered`), and does a turn row cover it (`isCursorRebatched`)? Before the turn persists, an assistant row on its cursor is another run's, because this run's persist step comes after every iteration step. So either answer means another reply owns the inbounds: persist would refuse the turn's reply, or, for another run's identical reply, read it as its own write and deliver the same text again. When one holds, the step returns `{ kind: "superseded" }` without calling the provider and the loop stops. `finish-stream` then closes the stream as finished, and the run returns `{ status: "skipped", reason: "superseded" }` without `degraded-reply`, `persist-new-messages` or anything after it. The verdict is stored with the iteration, so every replay plans the same steps. A check that throws fails the step into its retries, as a provider outage does. A stopped turn records no `cogmo.agent.iterations`. The check runs per iteration because one check before the loop would miss a younger turn that starts while the loop runs. The turn stops rather than persist its reply as a non-turn row, which would count the user's words twice.

| Crash or retry point | Result |
|-|-|
| A run in flight across the deploy, `persist-new-messages` memoized as `{ id }` | Parsed as `persisted`; the run continues as before |
| `persist-new-messages` re-runs after its first attempt committed, and a covering turn row committed in between | The reply check runs first, finds this run's content and returns `persisted`, so the emits, delivery and `send-response` run for the committed rows |
| `persist-new-messages` re-runs after its first attempt committed, nothing in between | `persisted`, no duplicate rows |
| A run in flight across the deploy that adds the pre-stream check | Its stored iterations ran without it; each iteration it hasn't run yet asks |
| Two runs of the same batch: a queued `inbound/ready` for an earlier inbound of the batch runs between a failed run's step retries, passes the staleness guard, and re-batches the same inbounds under the same cursor | The later run stops at its next iteration once the other run's persist has committed. If its loop had already finished, its persist finds the other run's reply and returns `superseded`: it delivers nothing, and only the first run's reply is announced. Residual: two overlapping REPEATABLE READ persists each miss the other and both write and deliver; a later run whose final content equals the first's reads as its own write and delivers the same text again. |

Residuals:

- **The window before the younger turn row commits.** The younger turn re-batches from its `last-assistant` step through `load-turn-snapshot`, `load-inbound` and `transcribe-voice` until `create-user-message` commits, and none of those writes. A retried iteration or persist in that window finds no turn row and goes ahead, and both replies reach the user. The check also relies on the conversation concurrency limit to keep it from overlapping the younger turn's `create-user-message`; that limit is best-effort, and two overlapping REPEATABLE READ transactions each miss the other.
- **What streamed before the stop.** An iteration that started before the covering row committed streams in full, and persist refuses it; so does a `degraded-reply` that runs after the last check. At the stop, `finish-stream` closes the stream with whatever it holds: earlier iterations' output, the fragment a failed attempt of the retried iteration streamed, a status banner, and in append-only mode the text still below a chunk boundary, which goes out then. None of it gets a transcript row, so the next turn's model never sees what the user read. The user has the younger turn's reply to the same words. Tool calls an earlier iteration made still run, step retries included.
- **A covering turn that fails for good.** A covering turn counts once its user row exists, before it is answered. If it then fails for good, the older turn was stopped or refused and neither persists a reply: the user may see a failure notice, after whatever the older turn streamed before it stopped. `getLastAssistantMessage` still returns the reply before both, so the next turn's `getUnbatchedInbound` re-batches both turns' inbounds and the words are answered again.

## Why only summarization's LLM call is durable `[confirmed]`

The compaction pipeline (`compactMessages`) has three kinds of work:

1. **Cheap, deterministic-ish:** decide whether to summarize, truncate. Pure functions over the inputs.
2. **Counts:** each `count-tokens-<n>` is a full-payload POST, so it is a durable step of its own, as is `load-last-tokens`, the skip decision's input.
3. **Expensive:** the summarization LLM round trip — easily 5-10 seconds and a few cents of tokens.

Wrapping the entire pipeline in a `step.run` would:

- **Freeze the decision against stale inputs.** The pipeline closes over `model` and `budget`. If those changed between attempts, the cached compacted history would be consistent with the OLD inputs while the agent loop received the NEW ones. Both are durable (the turn snapshot and `freeze-model-limits`), as are the system prompt and the turn's context (`load-system-prompt`, `auto-recall`), which weakens this leg; the image-payload leg below still decides it.
- **Persist large image payloads.** By the time compaction runs, `historyMessages` may contain base64 `image` blocks for the latest inbound attachments (~150-700KB per Telegram photo). Storing that in step state on every image-bearing turn is wasteful.

Wrapping only the counts and the summarize callback avoids both. The cached values are integers and the summary text (a few KB). `compactMessages` runs on every retry, so its decisions always reflect the actual inputs the agent loop will receive. If summarization triggers and the step has a cached value, the LLM call is skipped; otherwise it runs fresh.

The summarization step does close over `system` (the system prompt at call time) and `msgs` (the prefix slice), so the cached summary may technically have been generated against a slightly different system prompt than the current attempt. In practice this is fine: the prefix messages are stable (`history` is durable), and the summary content depends on those messages — not on the persona variation in the system prompt.

**Failure mode: when summarization itself fails.** If the summarize step body throws (LLM error, timeout), Inngest's per-step retries fire first. Once those exhaust, the rejection bubbles into `compactMessages`, which catches it (`context.ts`), logs a warning, and falls through to the truncation strategy. The function-level `retries: 2` does **not** see this failure — the function never throws. This is the deliberate design: truncation is a safe fallback (degraded context beats a failed turn), and the user gets a response on the same attempt. The honest framing of the contract is therefore "summarization is exactly-once **if it ever succeeds**" — if every retry fails, the conversation downgrades silently to truncation. If silent downgrade ever becomes a debugging problem, the fix is to surface compaction events (`logger.info` already emits `strategies` per turn) to a metrics sink.

## What this means in practice `[confirmed]`

### Durable LLM iterations

Each pass of `runStreamingAgentLoop` runs its model call inside `step.run("llm-iter<N>")`, where `<N>` is the SDK-local iteration counter. The step body drains the stream — forwarding `text_delta` / `tool_start` events to the delivery layer live as they arrive — and returns a JSON `LlmIterationOutcome`: the reconstructed content blocks, stop reason, usage, whether the in-step Class C repair consumed a budget, and an `emitted` ledger of exactly what was forwarded. On a replayed invocation the cached outcome reproduces the iteration bit-for-bit with **no provider call and no re-emission**.

What this buys, per failure mode:

| Problem | Why it goes away |
|-|-|
| N× token spend per turn | The model is billed once per iteration, not once per iteration per remaining boundary |
| Duplicate streamed preambles | Memoized step ⇒ no re-emission; the `#activeStreams` handle only ever sees each token once |
| `step-not-found` run failures | Cached content ⇒ identical tool_use blocks ⇒ identical downstream step graph on every replay |
| Semantic mismatch on tool cache hits | A replayed iteration cannot emit a different tool at the same position |

**Class C lives inside the step body.** `classifyStreamError` and the non-streaming replay run inside `llm-iter<N>` and come back as *data* (`repaired` / a degrade outcome), not as throws. A `ProviderProtocolError` that escaped the body would be blind-retried by Inngest (bypassing the repair budgets) and would eventually surface wrapped in Inngest's step-failure error, where `instanceof` classification can no longer see it. Only Class A errors (network, 5xx — where a blind retry is the correct treatment) throw; they fail the step and Inngest's per-step retries own them. Budget decrements happen in the loop, driven by the returned outcome, so replays recompute identical budget state from the cache.

**Tool_result emission is its own step (`emit-tool-results-iter<N>`).** The bare-body continuation after a `Promise.all` of steps is the wrong place for a push: Inngest executes a parallel group's bodies in *targeted* requests that run only the step body (and once a run has seen parallel steps, `disableImmediateExecution` pins even single steps to that pattern), so the continuation only ever runs in later, fully-memoized invocations. A bare-body emission there is deterministically lost for durable tools — no invocation both runs the body and reaches the emission. Wrapping the pushes in a step makes the emission exactly-once: live in the invocation whose targeted request runs the body, suppressed on every replay.

**The `streamed` ledger.** `AgentLoopResult.streamed` (all forwarded text + tool_start ids) is rebuilt from the cached `emitted` ledgers, so the orchestrator's degraded-turn retraction sees the same picture on every invocation. An orchestrator-side ledger of live emissions would come back empty on a replay whose iterations all came from cache — and the retraction would silently no-op.

**What a mid-step crash still costs.** If the process dies mid-stream the step never completed, so the retry re-runs the body and re-streams from the top of that iteration (and re-bills it — inherent to any retry of a failed attempt). The runId-keyed `#activeStreams` dedup turns the re-stream into edits of the same message. Durable steps cover the boundary-replay path; the dedup map covers the crash path. Keep both. Two narrower crash-window residuals, both accepted:

- *Duplicated in-body pushes on step retry.* If a step body fails after some of its pushes (the `summarize-prefix-outcome` status banner, the `degraded-reply` apology, a partially-emitted `emit-tool-results-iter<N>`), the per-step retry re-runs the body and pushes again. Media dedups by path at the handle; text banners and non-media cards may append twice. Cosmetic, and bounded by the step's retry budget.
- *File-freshness cache after process death.* `createFileService`'s read-before-mutate gate lives in a process-lifetime map. A cross-process replay reads every `read_file` and `write_file` result from its step without re-executing it, so the new process lacks every file the turn read or created before the old one died. A later live `edit_file` errors with "read the file first", which is itself the recovery instruction: the model re-reads and retries. Self-healing; not worth persisting the cache.

**Bare-body cost scales with the boundary count.** Durable iterations and durable tools took a turn from roughly 4 bare-body executions to roughly `3×iterations + tools + 4`, and everything left in the streaming glue pays that multiplier. The one that is not merely cheap is attachment rendering: `attachments.download()` is an S3 GET plus a base64 encode per image, so a 5-iteration turn carrying a photo does ~15 of each, and from Append-only step 4 every attachment in view is rendered. It is an idempotent read, so it is correct — but "idempotent" is a correctness claim, not a cost one. The attachment memo `[proposed]` lands with the same step ([prompt-caching.md](prompt-caching.md#one-renderer-confirmed) → One renderer), in process and deliberately not step state, since the payloads are exactly what must stay out of Inngest's store.

**Replayed tool results.** A non-durable tool re-executes per invocation. A result that changes between invocations — a read after a same-turn write, a timestamp, an error flipping to success — reaches later iterations, the persisted row and Class D's side-effect gate, which in the worst case reaches a different degrade verdict and diverges the step graph. `[confirmed]` Every tool whose output can change is durable ([Tool durability policy](#tool-durability-policy)), so a replayed invocation reads each result from its step, and the in-turn head check reports any rebuilt request that differs from the one sent ([prompt-caching.md](prompt-caching.md#head-check-confirmed) → Head check).

### When the streaming section crashes

If the loop throws a Class A error (network blip, 5xx, OOM):

1. The error escapes the `llm-iter<N>` body and fails the step; Inngest's per-step retries re-run just that iteration (every earlier step — including earlier iterations — replays from cache).
2. On each re-invocation, the streaming glue re-runs from scratch: `attachments.download` re-fetches images (idempotent read), `deliveryRouter.prepare` reuses the runId-keyed handle, the loop walks its cached outcomes.
3. Deterministic 4xx provider errors short-circuit: the injected `stepRun` wrapper converts them to `NonRetriableError` inside the step body, so the run fails to `onFailure` immediately instead of burning retries.
4. If the retried iteration succeeds, the turn continues; `persist-new-messages` inserts everything exactly once.

The user observes a message that took longer than usual, but never sees a corrupted conversation, never a duplicate user message, and is never re-billed for completed iterations, summarization, or durable tools.

### Tool durability policy

Tool handlers run in the loop, in the bare body unless marked durable — so a non-durable handler re-executes **once per remaining step boundary of the turn**, not merely on retry. That count is what decides the flag:

**Durable (side-effectful or billable — replay-safe per turn):** `generate_image`, `web_answer`, `web_search`, `fetch_url`, `memory_recall`, `memory_reflect`, `memory_retain`, `write_file`, `edit_file`, `core_memory_update`, `schedule_task`, `remove_task`, `activate_pipeline`, `define_pipeline`, `start_pipeline`, `delegate_coding`, `register_skill`, `send_document`, every `subagent__*` tool, and every MCP tool (`src/mcp/adapter.ts`).

**Durable because the output changes during the turn** `[confirmed]`: `read_file`, `list_files`, `list_tasks`, `list_pipelines`, `core_memory_read` and `get_current_time`.

- `get_current_time` returns a new millisecond timestamp on each re-execution.
- A read re-executed after a same-turn write returns the written state: `read_file` after `edit_file`, `list_tasks` after `schedule_task`, `core_memory_read` after `core_memory_update`.
- Non-durable, later iterations and the persisted row would carry output the model never saw: a cache miss, and where preserved thinking is enforced, a 400 for every later thinking block ([prompt-caching.md](prompt-caching.md#sources-and-fixes) → source (g)).
- Step state holds their outputs: `read_file` stops at 100,000 characters, `list_files` returns one S3 page of up to 1,000 keys, and the other list tools return every row they match.
- `durable` is in the frozen tool table, which the configuration digest hashes: changing a flag opens one `configuration` epoch per conversation at its next turn, and a run in flight keeps the policy its `freeze-turn-inputs` froze until the turn ends.

**Non-durable:** a handler whose output is a pure function of its input. No built-in tool qualifies. `tools.test.ts` holds every built-in durable, so a built-in that qualifies is named there as an exemption in the same change.

Marking a tool `durable: true` is a cost decision with two sides: it buys exactly-once for the handler and pins the recorded `tool_result` to what the model actually saw, and it charges one extra step boundary — which, with LLM iterations durable, costs a cheap cached replay rather than a fresh model call. Justify both sides in the PR that flips a flag.

#### The crash window each durable tool still carries

`durable: true` buys replay-safety, not exactly-once: the body still runs at least once, and a crash between its side effect committing and Inngest recording the step result re-runs it. Closing that needs a caller-supplied idempotency key with somewhere to attach it. The loop mints one per call (`ToolCallContext.idempotencyKey`, see [Per-tool durability](#per-tool-durability)); whether a tool can use it depends on whether its side effect has a dedup point.

| Tool | Crash-window disposition |
|-|-|
| `delegate_coding` | **Keyed** — `coding_tasks.idempotency_key`, plain `UNIQUE` + `ON CONFLICT DO UPDATE` with a no-op SET and an `xmax = 0` discriminator (see `.agents/rules/inngest.md`). A duplicate would mint a second sandbox, a second billable claude session and a second PR. |
| `schedule_task` | **Keyed** — `scheduled_tasks.idempotency_key`. The worst duplicate on this list: it fires on every tick from then on, and only an explicit `remove_task` stops it. |
| `start_pipeline` | **Keyed** — `pipeline_runs.idempotency_key`, written by `insertOrRecoverRun` with `ON CONFLICT DO UPDATE`. A retry looks the run up by key first and re-sends the first `pipeline/stage.due`, which is bus-deduped on the run cursor. A duplicate would open a second run, conversation and session rotation. |
| skill tools (`buildSkillToolSpec`) | **Keyed** — forwarded to `runner.invoke`, which drives the `skill_runs` `recovery_point` state machine. |
| `register_skill` | Self-deduping — a register against an unchanged branch tip resolves as `no_op` rather than a second deploy. |
| `activate_pipeline` | Naturally idempotent — activation is a state, not an event; re-activating the same version converges. |
| `define_pipeline` | Residual: a retry compiles again (re-billed) and saves a second definition version. Versions are immutable and inert until activated, so the cost is a stray row plus one compile. |
| `write_file`, `core_memory_update` | Naturally idempotent — last-writer-wins on identical content. |
| `edit_file` | Self-protecting — the second apply finds its match already replaced and errors rather than double-applying. |
| `memory_retain` | Absorbed — memory writes are additive by design, and the consolidation Hindsight runs inside every `retain()` deduplicates ([memory.md](memory.md#hindsight-operations-confirmed) → Hindsight Operations). |
| `remove_task` | Naturally idempotent — deleting an already-deleted row is `not_found`. |
| `web_search`, `web_answer`, `fetch_url`, `memory_recall`, `memory_reflect`, `subagent__*` | Reads and generations with no persistent duplicate state. Durable because billable; a crash retry costs one extra call. No upstream idempotency slot to key on. |
| `read_file`, `list_files`, `list_tasks`, `list_pipelines`, `core_memory_read`, `get_current_time` | Reads with no side effect. A crash retry reads again, and the step records the retry's output. |
| `generate_image`, `send_document` | Residual: a retry re-bills the generation and can deliver a second copy. The delivery layer's `#activeStreams` dedup covers the streamed path, not a batch send. |
| MCP tools | Residual, unclosable here: the MCP tool contract has no idempotency-token slot. `ToolCallContext` is available to forward the day a server accepts one. |

The residuals are accepted at single-user scale, and all of them fail in the safe direction — a duplicate the user can see, never a silently-dropped request.

### Per-tool durability

Individual tool handlers may opt into durability via `ToolSpec.durable = true`. When set, the agent loop wraps that specific handler invocation in `step.run("tool-iter<N>-<P>", fn)`, where `<N>` is the agent-loop iteration counter and `<P>` is the position of the block within that iteration's `tool_use` sub-list — i.e. the index after filtering out text/thinking blocks. Both indices are derived purely from SDK-local state — the loop counter increments by one per iteration of the same function invocation, and the position is a simple array index over the filtered list the SDK produced. They are byte-identical on every attempt regardless of what the LLM emits.

The step id must never derive from model output. The LLM-minted `tool_use_id` (e.g. `toolu_01ABC`) is stable across *boundary replays* now that the iteration content is cached, but it is NOT stable across a **mid-step retry** — a crash inside `llm-iter<N>` re-runs the drain, the provider mints fresh ids, and the non-streaming `runAgentLoop` never had iteration steps at all. A step id keyed on `tool_use_id` would yield a different hash on those paths; Inngest's planner pins the first attempt's hash, can't find a matching step, and fails the run with `Could not find step <hash> to run; timed out` — a stalled turn plus a silent 60s cooldown lockout from `recover-conversation`. Keying on `(iteration, position)` keeps the step graph in sync regardless of what the model emits.

**Semantic mismatch on cache hit — now confined to the mid-step-crash path.** With iteration outcomes cached, a boundary replay reproduces the exact tool_use blocks, so a cached `tool-iter<N>-<P>` always pairs with the same call that produced it. The mismatch (attempt 0 cached `tool-iter1-0 = fetch_url("/A")` → attempt 1's fresh drain emits `fetch_url("/B")` at position 0, which replays "/A"'s contents) survives only when the *iteration step itself* re-ran — i.e. a crash mid-`llm-iter<N>` after a durable tool of that iteration had completed. The Anthropic pairing invariant holds (the `tool_result` is rebuilt with the current attempt's id), the repair budgets and Class D bound the damage, and the alternative (step-not-found plus cooldown lockout) remains strictly worse.

The same reasoning covers Class C asymmetry across attempts: iteration numbering is derived from cached outcomes, so it can only shift on a mid-step retry, where an unmatched `tool-iter<N>-<P>` id simply misses the cache and the tool re-executes — the double-bill exposure, not a deadlock.

**Rejections are step results.** The step body returns `{ ok: true, content } | { ok: false, message }` (`src/agent/tool-step-result.ts`), so a handler's rejection ([agents.md](agents.md#handler-signature-confirmed)) memoizes like a success and replays without the handler running. Every invocation, the one that ran the body included, parses the memo with Zod; a run in flight may hold a bare-string memo, which reads as a success. A throw — a bug — fails the step (final); `runOne` (`src/agent/loop.ts`) answers the re-throw with an `is_error` result. Either way the result carries `isError`, which `iterationHadSideEffect` filters out, so a stuck-loop fingerprint doesn't credit the iteration with progress it never made.

The chat path runs with provider-default sampling (temperature unset, no seed) — see the `chatParams` construction in `src/agent/loop.ts`. With iterations durable this only matters on the mid-step-crash path; pinning sampling would shrink that window further and is tracked as optional hardening.

The LLM call itself IS durable — see "Durable LLM iterations" above. (An earlier revision of this section argued it couldn't be, on the premise that streaming can't cross a `step.run` boundary; that premise confused returning a stream from a step with emitting to a transport from inside the body. The emission works, and its suppression on replay is the fix for duplicate streamed output.)

See the unit regression tests in `src/agent/loop.test.ts` ("emits identical step ids across attempts even when the LLM mints different tool_use ids", the "durable LLM iterations (stepRun)" describe block) and the wire-level tests in `src/agent/handle-message.replay.test.ts` ("durable tool step body is not re-executed when the iteration-keyed step is cached", "does not call the provider when the llm-iter1 step is cached").

Handlers execute **between** stream events (after the stream iteration finishes for a turn, before the next `onEvent("tool_result")` emission). Wrapping a single handler in `step.run` therefore doesn't reorder `onEvent` emissions — it just turns a direct `await handler(...)` into an `await step.run(id, () => handler(...))`, awaited in exactly the same place in the loop. Stream-handle side effects still see events in the same order as without durability.

The flag policy — which tools are durable and why — lives in "Tool durability policy" above.

### Streaming dedup across the same process

`deliveryRouter.prepare()` re-runs on every re-invocation — each step boundary, plus retries — and would normally call `openStream()` again, creating a second Telegram message. Streaming adapters dedupe via the Inngest `runId` (stable across all invocations of the same run):

```typescript
// TelegramAdapter
#activeStreams = new Map<string, TelegramStreamHandle>();

async openStream(platformAddress, runId) {
  const existing = this.#activeStreams.get(runId);
  if (existing) return existing; // retry — reuse the existing Telegram message
  // ... create new ...
}
```

The map lives in memory in the long-running Inngest connect-mode worker, so it survives within-process retries. A handle leaves it once it settles, failure included, so the retry of a step whose push failed streams into a fresh handle. See [transport/streaming.md](transport/streaming.md) → "Retry Deduplication".

### Process death

If the entire Node process dies (OOM, supervisor kill) and a different worker picks up the retry:

- Durable steps still replay correctly — they live in Inngest's state store, not in process memory.
- The streaming dedup map is lost, and with it everything the old handle held: buffered sub-500ms-throttle deltas that were never flushed to Telegram, and the knowledge of what was already delivered. The new worker's fresh handle receives only what the REMAINING live steps push — completed iterations replay from cache without re-emitting. The visible symptom is a truncated turn on the user's screen with a complete transcript in the DB: mid-turn, the tail of the reply streams into a new message while the head stays in the orphaned one; after all steps completed, nothing more is pushed at all. Pushes that happened inside now-cached step bodies (the `degraded-reply` retraction/apology, `emit-tool-results-iter<N>` cards) are likewise not re-issued — a retraction that was buffered but unflushed when the process died is permanently lost.

This is documented as accepted (same trigger class as before durable iterations — process death — with the symptom flipped from "duplicate message" to "missing tail"). Cross-process stream resumption would require persisting `(runId → platform message ID)` plus a delivered-cursor to the DB before tokens are sent. Out of scope for v0; revisit if process deaths become common. Note the corollary: the streaming UX now assumes a single long-lived worker per run — routine multi-invocation turns spread pushes across invocations, and only the in-process handle stitches them into one message.

## Test coverage `[confirmed]`

`src/agent/handle-message.replay.test.ts` exercises the durability contract via `@inngest/test`'s `steps:` mechanism, which is Inngest's memoization model exposed for tests. Each test provides a step in `steps:` to simulate "this step already ran in a prior attempt" and asserts the step body's side effects do not repeat. `@inngest/test` mints a fresh `runId` on every invocation, where a real run keeps one, so a test of logic keyed on the run id pins it with `transformCtx`.

The cases:

1. `create-user-message` cached → no user-role `insertMessage` call, and no normalization or upload; with the cached result empty, the turn is served from the row `load-turn-transcript` finds on its inbound cursor, which keys the stored turn context and whose `created_at` the context shows.
2. `persist-new-messages` cached → no `insertMessages` call (no persistence of any new messages: tool turns + assistant).
3. `summarize-prefix-outcome` cached → no `provider.chat` call for summarization, and the cached summary text appears in the history passed to the agent loop (non-vacuity check).
4. All listed durable steps cached, the snapshot steps included → `runStreamingAgentLoop` is still called (canary: the loop's bare-body glue re-runs per invocation by design), and no message, snapshot or turn context is written.
5. `llm-iter1` cached (real loop wired in) → `provider.chatStream` never called, no `text_delta` reaches the delivery handle, cached content persists — the no-re-billing / no-duplicate-preamble contract at the wire.
6. `degraded-reply` cached → no synthesis `chat` call, no retract/apology pushes, cached apology persists.
7. `auto-recall` cached → no `memory.recall` round trip, cached memories reach the turn context.
8. `tool-iter1-0` cached → the durable tool handler body does not run; the cached output flows into the transcript.
9. `persist-summary` cached → no `insertOrRecoverSummary` call, with the same run uncached asserted to reach the store (non-vacuity check).
10. `freeze-turn-inputs` cached → the prompt, the loop and voice delivery follow the cached voice decision and tool table, not this invocation's reads.
11. `freeze-turn-inputs` cached as the server returns it, object keys sorted at every depth → the replay sends the same `tools` bytes as the run that executed the step.
12. `render-turn-context` cached → no `insertOrRecoverTurnContext` call, and the loop sends the cached text; uncached, the run stores the context it sends (non-vacuity check). A retried render step whose insert hits the stored row sends the stored text, not the one it rendered.
13. Replay equality: `llm-iter2`'s request, through a real `AnthropicProvider` behind the wire recorder, is byte-identical between a fresh run and one replaying every earlier step as the server returns it — over an earlier stored turn context, deduplicated memories and a tool input emitted out of canonical order.
14. Every step before the agent loop cached except `freeze-core-memory-scope` (a run started on a build without it) → the run completes, no memoized step re-runs, and the new step runs once and scopes the turn's write.
15. `freeze-core-memory-scope` cached → the prompt's core memory and the Service's writes follow the cached class after the profile loses it.
16. `open-system-prompt-epoch` cached → no snapshot insert, and the loop sends the cached prompt; uncached, the conversation's first turn opens its epoch (non-vacuity check).
17. `load-system-prompt` cached → no render and no snapshot read, and the epoch decision follows the cached snapshot.
18. Replay equality (as 13) on a turn that continues its epoch and announces a core-memory change, the earlier turn's thinking block kept.
19. Every step before the agent loop cached from a build without the snapshot steps (an `assemble-prompt` memo in their place) → the run completes, no memoized step re-runs, and the new steps run once.
20. `persist-new-messages` uncached with a covering turn row → no `insertMessages`, of the post-persist steps only `emit-conversation-degraded` planned, `{ status: "skipped", reason: "superseded" }`; the same turn without one plans all of them (non-vacuity check).
21. `persist-new-messages` cached as a `{ id }` memo (a run from before the deploy) → `persisted`: every post-persist step runs and `send-response` names the memo's id.
22. `persist-new-messages` re-run after its commit, with a covering turn row since → `persisted` with the committed reply's id: no `insertMessages`, every post-persist step runs.
23. `persist-new-messages` uncached with another run's different reply on the cursor → `superseded`: no `insertMessages`, of the post-persist steps only `emit-conversation-degraded` planned.

Two tests run a turn with nothing cached while a live read changes between its invocations: a skill that stops loading once its tool step has run (both LLM requests carry the same `tools`, and the follow-up carries the skill's replayed result), and a profile switched off voice after `load-system-prompt` (the turn still delivers the voice reply its prompt was assembled for). `handle-message.test.ts` replays a turn over one step memo while batch targets appear or disappear, and checks both invocations plan the same steps.

Two more run a turn with nothing cached and count metrics recorded inside a step. Across all of the turn's re-invocations, `cogmo.agent.iterations` records once, from `persist-new-messages`, and a failed recall adds one to `cogmo.memory.recall.failures`, from `auto-recall`. That makes them once per turn across replays, not exactly-once. A crash after the metric is recorded but before Inngest records the step result re-runs the body, which records it again. This is the same residual as any other side effect inside a step.

The loop-level companions live in `src/agent/loop.test.ts` → "durable LLM iterations (stepRun)": cached iterations don't call the provider or re-emit, the `streamed` ledger rebuilds from cached outcomes, cached durable tools don't re-emit their `tool_result` events, and repair budgets recompute deterministically from cached outcomes.

**Why only side-effectful steps get individual tests.** Tests 1-3, 9, 12 and 16 cover the steps where re-execution would cause concrete harm (duplicate DB writes, duplicate LLM round trips). The pure-read steps (`load-conversation`, `last-assistant`, `load-inbound`, `load-turn-transcript`) are exercised collectively by test 4 and aren't worth individual coverage: if one of them accidentally moved out of `step.run`, the only consequence on retry would be a wasted DB query, not corruption. The cost-of-bug is too low to justify a test per read.

For **wire-level** crash recovery (real Inngest server, real retries, side-effect counters across actual HTTP re-invocations) we rely on Inngest itself — that path is library-tested upstream and our integration test in `pipeline.integration.test.ts` proves the full end-to-end works against a real dev server. We do not currently simulate a forced crash there; if recovery bugs surface in practice, the right escalation is an integration test that throws on first attempt and asserts the second attempt completes.

## State serialization `[confirmed]`

Inngest stores step return values via JSON, so anything returned from a `step.run` body must round-trip through `JSON.stringify` / `JSON.parse` losslessly. Lossless means values, not key order: the server hands memoized objects back with their keys sorted at every depth, so a result whose bytes are compared downstream is returned as a string (see `.agents/rules/inngest.md`). `load-turn-transcript` returns `{ messages, messageIds, turnContexts, turn }`, where `messageIds` and `turnContexts` carry `null` for the synthetic summary entry (and `turnContexts` for a row without a stored context) — `null` survives JSON, `undefined` would not, which is why the loader emits the former — and `turn` carries the row's `created_at` as an ISO string, since a `Date` doesn't survive JSON. Its step id changes with its payload's shape: a memo without `turn`, replayed into this reader, would dereference `undefined` (`.agents/rules/inngest.md` → A memoized result is a contract with runs in flight). `summarize-prefix-outcome` carries a new id for the same reason — its payload became `{ text, stopReason }` where the old `summarize-prefix` returned a bare string, and the old value replayed into the new reader would have reached `summary.trim()` as `undefined` and degraded the turn to truncation through `compactMessages`' catch. Steps returning user-supplied or model-supplied data: `summarize-prefix-outcome` (text + stop reason) and `degraded-reply` (a string), `auto-recall` (Hindsight memories — plain string/metadata records), `tool-iter<N>-<P>` (the handler's outcome as `{ ok, content | message }`), `freeze-turn-inputs` (the tool table as JSON text, its schemas from Zod, skill manifests and MCP servers), `load-system-prompt` and `open-system-prompt-epoch` (the system prompt, which renders core memory and rules), and `llm-iter<N>` (`LlmIterationOutcome`, whose `content: ContentBlock[]` is the interesting payload).

For `ContentBlock[]`, the type contract guarantees JSON safety:

- `ImageBlock.data` is `string` (base64 or URL), never a `Buffer` — `attachments.download()` returns a Buffer but `handle-message` immediately calls `.toString("base64")` before placing the bytes in any block.
- `ToolUseBlock.input` is `unknown` but only ever holds JSON-parsed LLM output.
- `ToolResultBlock.content` is `string`.

If a future change introduces a binary field anywhere in `ContentBlock`, it must be encoded to a string before reaching any `step.run` return path. `Durable.run` rejects a result type the compiler can see won't round-trip (a `Date`, a `Map`, a class with methods, `undefined` in a union), but it can't see into `unknown`, so the rule lives here.

**Size.** `llm-iter<N>` is the only step whose output scales with model verbosity: one iteration's content — including full thinking blocks and their signatures — is bounded by `maxOutputTokens` (roughly a few hundred KB of JSON at a 64k-token cap, typically far less). That sits comfortably under Inngest's per-step output limits, but run state is cumulative across iterations and the executor re-ships memoized state on every invocation, so a long thinking-heavy turn pays O(boundaries × state) transfer to the local server. Acceptable at personal scale; if step-state size ever becomes a problem, note that stripping thinking blocks from the outcome is not an option (they must be replayed to the API on subsequent iterations) — the real levers are a lower thinking budget or a tighter iteration cap. `freeze-turn-inputs` carries every offered tool's schema once per turn, so it scales with the tool catalog rather than the turn. `[confirmed]` Durable reads ([Tool durability policy](#tool-durability-policy)) add their outputs to that state, so it also scales with what a turn reads, and two or more parallel-safe durable calls in one iteration are a parallel step group, which pins the run to `disableImmediateExecution`: every later boundary is its own invocation.

## Adding a new durable boundary `[confirmed]`

Before wrapping (or deciding not to), **count the boundaries**: state how many step boundaries follow the code in question on a typical run — that's how many times it re-executes when left bare, on success. "It only happens on retry" is the framing error that shipped the N× model-billing bug.

Wrap work in `step.run` when **all** of these are true:

- The RETURN VALUE is JSON-serializable and bounded: Inngest stores it and re-ships it on every later invocation ([State serialization](#state-serialization-confirmed) → Size). The work itself may stream, emit to a transport, or take minutes — side effects fired from inside the body happen live and are suppressed on replay, which is usually exactly what's wanted (see `llm-iter<N>`).
- Re-executing it would be expensive, billable, wrong, or visible to the user. A read whose output can change during the run and reaches the model, a persisted row or the step graph is wrong to re-execute, however cheap — every tool read is durable for this reason ([Tool durability policy](#tool-durability-policy)).
- The step's inputs are themselves durable, OR the cached output remains valid even if the inputs drift slightly between attempts. Otherwise the cache freezes against stale inputs.
- If the step is conditional, the condition derives from durable state — a gate on a non-durable read can flip between invocations and diverge the step graph (`summarize-prefix-outcome` and `auto-recall` carry a documented residual of this against concurrent profile edits).

Do **not** wrap:

- Reads whose output can't change during the run, and reads whose payload must stay out of step state (`attachments.download()`, whose bytes the renderer re-fetches each invocation).
- Code that must genuinely observe every invocation (the `#activeStreams`-deduped `deliveryRouter.prepare`, the loop's control flow) — a step would freeze its first execution's view.
- The loop's *orchestration* (`runStreamingAgentLoop` as a whole) — it is deterministic glue over cached outcomes and must re-walk them each invocation. The expensive work inside it is already wrapped: each iteration in `llm-iter<N>`, each durable tool in `tool-iter<N>-<P>`.
- Pipelines that build large intermediate values (image base64, full message histories) just to return a small final result. Wrap only the expensive sub-step.

When adding a new step, add a corresponding case to `handle-message.replay.test.ts` proving the body does not re-execute on cached replay.
