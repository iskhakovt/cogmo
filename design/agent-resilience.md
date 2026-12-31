# Agent Resilience `[confirmed]`

What the agent does when a **provider misbehaves**: the failure classes, the cooldown after a failed turn, repairs inside the loop, the degraded reply, and stuck loops. [turn-workflow.md](turn-workflow.md) answers *we lost the worker*; this doc answers *the model returned something we can't use*. Paths are relative to `apps/server/src/`.

## Failure taxonomy `[confirmed]`

| Class | Examples | Response |
|-|-|-|
| **A. Transport / infra** | DNS or TLS timeout, 408, 425, 429, any 5xx, a mid-stream socket reset, a stream that ends before the provider marks the reply complete | `FallbackLlmProvider` tries the next candidate, then the activity's attempts retry. Out of attempts, the turn pauses and tries again later ([turn-workflow.md → Pauses](turn-workflow.md#pauses)). It fails `provider_unavailable` or `timed_out` only at the pause ceiling or `MAX_PAUSES` |
| **B. Provider-permanent** | 401, 403, `ProviderConfigError` (`auth`); 402 (`billing`); any other 4xx, such as a removed model or a malformed tool schema of ours (`bad_request`) | `auth` and `billing` pause the turn at once; `bad_request` fails it at once |
| **C. Model misbehavior** | An empty reply, tool arguments that don't parse, output that doesn't fit its schema, a refusal, a reply cut off at the output cap | [In-loop repair](#in-loop-repair) with a budget per subtype, then a [degraded reply](#degraded-reply). A text reply cut off at the cap is [kept and marked](#truncated-reply-confirmed) |
| **D. Loop pathology** | Iterations that repeat the same tool calls with no effect; the iteration cap | A [degraded reply](#degraded-reply) |

A and B belong to the provider layer ([providers.md](providers.md)) and the turn's pauses. C and D belong to the loop.

## Off-ramps `[confirmed]`

| Off-ramp | Recorded in | When |
|-|-|-|
| Normal | `turns.status` `completed` | A usable reply, one cut off at the output cap included |
| Degraded | `turn_iterations.degrade_reason`; the turn is `completed` | A Class C budget is spent, or Class D trips. The user gets an apology and can retry |
| Errored | `turns.failure_kind` | A failed turn. An arming kind starts the [cooldown](#auto-repair-confirmed) |

A turn can also end `interrupted` ([turn-workflow.md → Busy policy and interrupt](turn-workflow.md#busy-policy-and-interrupt)); a paused turn hasn't ended.

- **Degraded and errored belong to the turn, not the conversation.** The conversation has no failure status: "cooling down" is a predicate on `cooldown_state`. An enum beside it would be a second source of truth that gates nothing more.
- **Class C and D never arm the cooldown.** Repeated degrades give repeated degraded turns. A degraded reply is something the user can act on; the cooldown is for a turn that produced nothing.
- **A pipeline stage's turn** arms no cooldown. A degraded one fails its run `turn_degraded`, a truncated one `turn_truncated`.

## Auto-repair `[confirmed]`

After a turn fails with an arming kind, new inbounds wait out a cooldown that doubles with each consecutive failure, rather than block until a person resets the conversation. It is a circuit breaker per conversation. The kinds that arm it are in [turn-workflow.md → `turns`](turn-workflow.md#turns-what-slice-6-adds).

| State | Predicate | Behaviour |
|-|-|-|
| **Closed** | `cooldown_state IS NULL` | Admission goes on to its [other checks](turn-batching.md#admission) |
| **Open** | `now() < lastErroredAt + cooldownSeconds` | Admission returns `cooldown`: no model call, the rows stay `pending`, and the user gets a [terse reply](#in-cooldown-reply-confirmed) |
| Half-open | The cooldown has elapsed | Not stored: the next wake's turn is the probe. If it completes, the cooldown clears; if it fails, `cooldownSeconds` doubles. With one user there is no concurrent traffic to hold back |

### Cooldown curve `[confirmed]`

- **Curve:** 60 s, doubling per consecutive failure, capped at 3600 s. The seventh failure sets the cap, after about an hour of accumulated waits. Shorter backoffs belong to the activities' retries; past an hour the user has fixed something or moved on.
- **Reset:** a turn that completes, degraded included, clears the cooldown it probed, and the next failure starts at 60 s.
- **No jitter:** one user, no herd to spread.

### Storage `[confirmed]`

`conversations.cooldown_state`, a nullable `jsonbZod` column (`CooldownStateSchema`):

| Field | |
|-|-|
| `lastErroredAt` | The database's `now()` in the arming transaction, the clock admission and the lapse wake read it against |
| `cooldownSeconds` | |
| `consecutiveFailures` | Stored, since the seconds stop telling it apart at the cap, where a chronic failure matters most |
| `writeKey` | Optional. The arming write's key, which makes the write idempotent |
| `priorWriteKeys` | Optional. The newest three keys absorbed since the last clear, so a late attempt of an earlier write changes nothing |

What the keyed write does with each key, and the wake at the cooldown's lapse, are in [turn-batching.md → After a failure](turn-batching.md#after-a-failure). The error's text stays in the logs: neither the blob nor Temporal holds any.

### Triggers `[confirmed]`

Fail writes the cooldown, in its own transaction, from two paths: the turn's exit and `report-turn-failure`, the lane's report of a workflow that ended before its Fail ([turn-workflow.md → Failure exit and cooldown ordering](turn-workflow.md#failure-exit-and-cooldown-ordering)).

### In-cooldown reply `[confirmed]`

> I hit an error on the last message and I'm waiting before trying again. Try again in 3 minutes.

- **Sent by `notifyInCooldown`** to the conversation's sessions, built by hand from the cooldown as it stands, with no model call. The remaining time is rounded up to seconds, minutes or hours.
- **Not persisted.** It would leave an assistant row with no user row, since the inbounds stay `pending`. The next successful turn answers them.
- **One per window wake whose trigger, the newest inbound, is the user's.** A settlement wake, a lapse wake or a wake triggered by a scheduled fire sends none.
- **The inbounds aren't consumed.** They pile up, and the turns after the lapse answer them, the oldest source class first ([turn-batching.md → After a failure](turn-batching.md#after-a-failure)).

### Clear triggers `[confirmed]`

| Trigger | Why |
|-|-|
| A turn that completes past the threshold | The probe succeeded. Cleared in the transaction that writes the reply |
| `/model`, `/profile` | The user changed what may have failed. Cleared in the switch's transaction |
| `/repair`, with an alias or id for another conversation | "This conversation is stuck, let it try again." It also asks a paused turn to resume at once, and says so when there is nothing to repair |

A `/secrets rotate` command, if one is built, should clear it too: a stale credential is the likeliest cause of an `auth` failure.

### Not done `[confirmed]`

| Idea | Why not |
|-|-|
| Degraded turns arming the cooldown | They conflate "answered badly" with "couldn't answer" |
| Thresholds per error class | One conversation has one trigger. Per-class handling lives in the provider layer |

## Class C: model misbehavior `[confirmed]`

### In-loop repair

The loop classifies each iteration at three points (`agent/repair.ts`):

1. **A stream error** (`classifyStreamError`): tool arguments that don't parse, arguments cut off at the cap, a refusal the adapter throws.
2. **Post-stream** (`classifyPostStream`), before any tool runs: a refusal, context overflow, the output cap, empty content.
3. **Post-tools**, in `completeIteration`: Class D.

**Budgets are per subtype**, since a continuation prompt and a stream replay repair different things. They are counted over the turn from its stored iterations (`replayLoopControl`), so a retried activity doesn't refill a spent one.

**Arguments that fail validation spend no budget.** The tool's handler rejects them, and the model reads the `is_error` result and corrects itself, as often as `DEFAULT_MAX_ITERATIONS` (20) allows. Class D stops a model that repeats the same bad arguments.

#### Per-subtype repair

| What happened | Budget | Response |
|-|-|-|
| Tool arguments with invalid JSON | — | `jsonrepair` runs first, always. If the result parses, validation decides. If not, the next row |
| Arguments that still don't parse and weren't cut off by the cap, or a NUL in a tool's id or name or in a thinking block (`ProviderProtocolError`) | 1 | One non-streaming replay of the same request, which often completes where the stream didn't. A replay that raises a Class C signal degrades (`stream_truncation`, `refusal` or `max_tokens`); a Class A failure is handled as any. The budget is spent only when the stored outcome says a replay was used |
| Empty content with `end_turn` | 1 | A continuation prompt ("Please complete your response."), which Anthropic [documents](https://platform.claude.com/docs/en/build-with-claude/handling-stop-reasons) as the recovery; the same request again doesn't help |
| `max_tokens`, ending in a tool call | 1 | That call is answered with an `is_error` result saying its arguments were cut off and to split the work; the calls before it run. `jsonrepair` can close cut-off arguments into an object that validates, so running it would act on truncated input. A second one in the turn degrades |
| `max_tokens` cutting arguments that then don't parse (`ToolArgsCutOffError`) | 0 | Degrades. A replay would hit the same cap, and a stream that threw has no `tool_use` block to answer |
| `max_tokens` after complete tool calls, ending in text or reasoning | — | The calls run, and their results give the model room to finish |
| The third capped response of a turn that has tool calls (`MAX_OUTPUT_CAPPED_ITERATIONS`) | — | Degrades, running none of its calls. Each bills a full cap of output, and Class D doesn't trip on responses that differ |
| `max_tokens` with text and no tool call | — | [Kept and marked](#truncated-reply-confirmed) |
| `max_tokens` with no visible text | 0 | Degrades: the allowance went on reasoning |
| Context overflow | 0 | Degrades, even with partial text, which would otherwise persist as a finished answer. Compaction runs only before the loop, and every in-loop repair makes the request longer. The next turn compacts. Compact-and-retry is in `todo.md` |
| Refusal | 0 | Degrades. It is policy, not a slip, and re-routing a safety refusal to another model silently is the wrong shape. A profile's fallback chain could opt in later ([providers.md](providers.md)) |

**Anthropic's `server_timeout` is read as `max_tokens`.** The API stopped the request at its time limit, so the reply is cut off in the same way, and the notice names the output limit. Anthropic sends it only to a request that enables `resumption`, and the adapter enables none; otherwise the limit is a `timeout_error`, a Class A failure.

**Refusals are detected only from an explicit signal:** `stop_reason: "refusal"` on Anthropic; `finish_reason: "content_filter"`, a filled `refusal` field or a 400 with a content-policy code on OpenAI-compatible routes.

- A compatible provider that signals one another way (its own 400 body, an error inside a 200, empty `choices`) isn't detected. With empty content it wastes the continuation budget, then degrades.
- Refusal-shaped text in a normal reply isn't detected on purpose. Mistaking a legitimate reply ("I disagree with that approach because…") for a refusal costs more than letting a refusal through as text.

**The block order is a guess on OpenAI-compatible routes.** `anthropic.ts` keeps stream order, so the last block is the one the cap cut. `openai-compat.ts` appends buffered tool calls after the text, since the format carries no order between them, so a capped turn that ended in prose reads as ending in a cut-off call. That call is refused, not run: an iteration wasted in the safe direction. A trailing Anthropic block the adapter doesn't model (`redacted_thinking`, `server_tool_use`) has the same effect.

### Degraded reply

The turn ends with one assistant message, written by [tools-free synthesis](#tools-free-synthesis-on-degrade-confirmed) or, when that fails, a fixed text: one each for refusal, context overflow and `max_tokens`, which leave the user different next moves, and one for the rest (`degradedReplyText`).

**Persistence boundary on a degraded turn:**

| | Persisted |
|-|-|
| Earlier iterations, with their tool calls and results | Yes: their effects happened |
| The iteration that triggered the degrade | No: it would feed the model its own broken output. At the iteration cap there is none to drop. A Class D trip drops the iteration that tripped, results included. Each of its calls was of a tool that declares no side effect, or failed. A failed call may still have had one, which the transcript then doesn't show, such as a skill that wrote a file and then failed output validation |
| The continuation prompt | Yes, tagged as harness-authored, but only with a kept reply after it. The reply's thinking is bound to it, so dropping it is a history edit, refused where preserved thinking is enforced ([prompt-caching.md → Validation](prompt-caching.md#validation-confirmed)). The tag keeps it out of the web history, the Observer and the turn-row lookup ([Stored shapes](prompt-caching.md#stored-shapes-confirmed)) |
| The degraded reply | Yes, as the turn's last assistant message |

**The screen matches the transcript.** A degrade can follow output the user has already seen. `degradedReply` compares what streamed with what the turn keeps, and takes back only the dropped iteration's text and tool cards ([turn-workflow.md → Activities](turn-workflow.md#activities)):

- Earlier iterations stay on screen, since they are persisted. The apology lands under them.
- At the iteration cap everything persists, so nothing is taken back.
- After a non-streaming replay the streamed text isn't a prefix of what is kept, so it stays and final delivery sends the whole reply.
- A file or photo already sent, and text in a Telegram message already finished, can't be taken back.
- A turn that **failed** persists nothing and takes nothing back: what it showed stays on screen, though no transcript row records it.

#### Tools-free synthesis on degrade `[confirmed]`

A fixed apology can't tell the user what the model was doing or why it stopped, so every degrade makes **one** last call that asks for one to three sentences: what was attempted, what went wrong, one next step.

- **Same `system` and `tools` as the turn, with `tool_choice: none`.** The replayed thinking blocks are bound to them ([prompt-caching.md → Sources and fixes](prompt-caching.md#sources-and-fixes)). It carries the turn's clearing intent too. The OpenAI-compatible adapter, whose routes replay no reasoning, omits both tool fields.
- **One attempt, 5 s, no repair.** A failure, a timeout, a refusal, with text or without, or empty text falls back to the fixed text. A provider that doesn't resolve is not such a failure: it fails the activity's attempt.
- **`temperature: 0`** where the adapter can send it ([providers.md](providers.md)).
- **The same provider as the turn.** So an outage there also fails the synthesis: a spike of `ok: false` beside provider errors is the outage's symptom.
- **It re-sends the whole history.** `context_overflow` therefore falls back more often. If `tokensIn` on iteration-cap degrades turns out large, compact first rather than skip the call.

### Truncated reply `[confirmed]`

A text reply that stops at `max_tokens` looks like a finished one. It is the model's answer and is already on the screen, so the loop keeps it and marks the cut:

- **The notice**, `[Reply cut off: it reached the model's output limit.]`, is appended as a text block and streamed. When the cut lands inside a code fence, the notice closes the fence first, at the opener's indent. It is persisted, tagged as harness-authored, so the transcript matches the screen and the next turn's model knows its reply stops short.
- **Streamed at most once.** `llmIteration` commits the outcome, then pushes the notice and logs `agent.truncated`. A crash in between loses both from the stream; the iteration is then unsealed, so final delivery sends the reply with its notice.
- **A chat turn** persists and delivers it like any reply. **A pipeline stage** persists it and fails its run `turn_truncated`: an artifact built from half a document looks finished to the next stage.
- **No automatic continuation.** Current Claude models refuse an assistant prefill, so it would take a synthetic user turn and a loop with nothing to bound it, against a one-word follow-up from the user.

**Accepted corner cases:**

- The notice goes wherever the text goes: voice speaks it, summaries and the Observer read it. That is accurate. A consumer that must drop it uses the tag, not a string match.
- It is the first marker inside an `assistant` message, and no prompt text says it is ours. If a model starts imitating it, that sentence is the fix.
- A call that ends exactly at the cap is complete but can't be told from a cut-off one, so it is refused.
- OpenAI-compatible providers report a context overrun and an output-cap stop alike, as `finish_reason: "length"`, so an overrun there reads as a cut-off reply. `completion_tokens` misfires on providers that clamp the cap silently, and the window isn't reliable on self-hosted servers.

### Outside the agent loop

Structured calls outside the loop have no user to degrade to. `chatTyped` (`llm/typed.ts`) gives them one retry of their own: on a `ZodError` it asks again with the validation message appended.

| | In the loop | Outside |
|-|-|-|
| Budget | Per turn and subtype | Per call, default 1 |
| Exhaustion | A degraded reply | A throw to the caller, which decides |
| Persistence | The continuation prompt is stored, tagged | None |

Callers: the Observer's extractions, its consolidation and drain, the pipeline compiler; `agent/pipeline/extract-artifact.ts` has a one-retry loop of its own. A summarization is one call with no retry, and its failure falls through to truncation ([context-management.md](context-management.md#strategy-2-summarize-trigger-80)). The loop never calls `chatTyped`; the two share only the JSON pre-pass (`parseProviderJson`). What `chatTyped` does with a cut-off reply, a missing tool call or a schema the provider can't enforce is in [providers.md](providers.md) → Structured output.

## Class D: loop pathology `[confirmed]`

### Fingerprint trigger

Each iteration's fingerprint covers its **tool calls only**:

```
hash(sorted [(tool_use.name, sha256(canonical-json(tool_use.input)))])
```

- **With arguments:** three `read_file` calls on three paths is exploration, not a loop.
- **Sorted:** parallel calls in another order are the same work.
- **Without the assistant's text:** a new opener on the same calls would hide the repetition.

It trips on **three consecutive** tool rounds with one fingerprint, or **five in all** in the turn (`stuck_loop`, `stuck_loop_cumulative`), when every call in them failed (matched by position, since a provider can repeat a call id) or was of a tool with no side effect. A call whose outcome is unknown may have taken effect, so it doesn't count as failed. An iteration with no tool call between them, such as an empty reply's continuation, doesn't reset the count. The count in all is per fingerprint, so it catches alternation: strict `A, B, A, B, …` trips on the ninth iteration, A's fifth. The turn then degrades. It also bounds a model that repeats the same invalid arguments, since a rejected call counts as no progress.

**`DEFAULT_MAX_ITERATIONS` (20) is the backstop**, degrading with `iteration_cap`. Every degraded turn has a reason on its row; none is silent.

**Side effects.** The gate reads `ToolSpec.sideEffectful`, where unset means true, so a forgotten flag can't make Class D stop a tool that makes progress. Tools that declare false: `read_file`, `list_files`, `web_search`, `web_answer`, `fetch_url`, `memory_recall`, `memory_reflect` (billed, but it writes nothing), `core_memory_read`, `list_tasks`, `list_pipelines`, `get_current_time` and the sub-agent tools.

### Volume cluster trigger `[confirmed]`

The fingerprint misses similar work in volume: six `generate_image` calls with six prompts. Every further result from one tool dilutes the model's attention on the request, whether it succeeded or failed, so this trigger counts volume and not failures.

**Mechanism.** Per tool and turn, it counts the *iterations* that called the tool. Once that reaches `ToolSpec.invocationBudget`, the next iteration's calls to it are intercepted as a whole: none runs, and each gets a synthetic `is_error` result under its own id, tagged `harness: "volume_nudge"` so later counts skip it.

- **Iterations, not calls.** Ten parallel images is one decision by the model, and may be what the user asked for. It isn't a cost control: one admitted batch can hold up to 64 calls.
- **Implementation note: derive, don't store.** The count is recomputed from the turn's messages. Each iteration is its own activity and may run in another process, where a counter in memory would restart at zero.
- **The nudge** says how many times the tool was called and how many calls succeeded or failed, with the failures' first lines, and ends: "Do NOT call `T` again this turn. Either reply to the user with what you have, ask a clarifying question, or use a different tool."

| Tool | Budget (iterations) | Why |
|-|-|-|
| `generate_image` | 2 | Repeated attempts are the failure this catches |
| `memory_recall`, sub-agent tools | 3 | Repeated recalls mean the model isn't finding it; repeated delegation runs away |
| `read_file`, `list_files` | 10 | Exploration |
| Everything else | 5 | `DEFAULT_INVOCATION_BUDGET` |

**It redirects; the fingerprint terminates.** After a nudge the loop goes on. A model that ignores it tends to repeat a call it already made, and the fingerprint then degrades the turn. The two catch different things: the same call again, and one tool again whatever its arguments.

## Telemetry `[confirmed]`

Structured log lines at warn, with the turn's ids bound to the activity's logger:

```typescript
{ event: "agent.repair", subtype, instructions: { kind: "continuation_prompt" | "stream_replay" | "tool_args_cut_off" } }
{ event: "agent.repair", subtype: "volume_cluster", batchCount, callCount, blocksInBatch, budget, outcomeMix }  // one per intercepted batch
{ event: "agent.degrade", reason, subtype?, consecutiveCount?, cumulativeCount? }   // the counts for Class D
{ event: "agent.degrade.synthesis", reason, subtype?, tokensIn?, tokensOut?, durationMs, ok, fallback? }
{ event: "agent.truncated", maxTokens }
```

- `batchCount` is what the budget was compared with, `callCount` what the nudge shows.
- **An iteration-cap degrade logs `agent.degrade`** when it inserts the cap's row, with `reason: "iteration_cap"`. Two overlapping attempts can both log it.
- **A cooldown logs no event of its own:** its cause is `turns.failure_kind`, its streak `cooldown_state`.
- **The durable record is the rows:** `turn_iterations.degrade_reason` and the outcome, which says when a replay was used, until the [retention](turn-workflow.md#retention) sweep; `turns.failure_kind` for an errored turn. The proposed failure-reflector ([evolution.md](evolution.md)) would read them and join the logs by `turnId`.

## Where the layers compose `[confirmed]`

```
turn workflow's activities                   (Class A: each activity's attempts, then a pause)
  └── the loop's functions                    (Class C budgets, Class D)
        └── FallbackLlmProvider               (Class A provider chain)
              └── Anthropic / OpenAI adapter  (SDK-level HTTP retries)
```

Each layer handles one class:

- **Adapters** retry transient HTTP codes only. They wrap a parse failure as `ProviderProtocolError` where it is thrown: a bare `SyntaxError` has no `status`, so the chain would take it for a network failure.
- **`FallbackLlmProvider`** tries the next provider on Class A and propagates everything else. `isRetriableProviderError` checks for `ProviderProtocolError` and `RefusalError` before its rule that an error with no status is retriable: neither carries one, and a refusal must not be re-routed.
- **A Class A failure that escapes the chain**, such as a socket reset after the first event, fails the `llmIteration` attempt. Its retry runs that iteration again over the stored earlier ones.

## Out of scope `[confirmed]`

| Idea | Why not |
|-|-|
| A higher temperature on retry | No evidence it helps, and Anthropic advises against retrying an empty turn with the same prompt |
| Simplifying the schema on retry | `tool-input-coercion.ts` handles stringified objects and `jsonrepair` malformed JSON; rewriting schemas closes nothing they leave |
| Constrained decoding | It removes the parse failure at the source, and belongs to [providers.md](providers.md) |
| Stuck tools | [agents.md → Activity-Based Timeouts](agents.md) |
| Fallback models per tool | Fallback is per profile, in the provider resolver |

## Follow-ups `[proposed]`

None is built. Each waits for a sign that it is needed.

| Follow-up | When |
|-|-|
| A repair budget per conversation | One conversation repairs on most turns |
| Repair attempts kept past the retention sweep, for SQL | The failure-reflector needs history |
| A rate of Class C failures per provider, with an alert | There is a metrics sink |
| A `decodeRefusal` hook per OpenAI-compatible provider | The wasted continuation prompts cost something |
| Repeated degrades arming the cooldown (say 5 in 10 minutes) | Conversations loop on degraded replies |
| An `invariant` failure kind, apart from `internal` | The failure-reflector wants it |
