# Context Window Management `[confirmed]`

How a conversation of any length fits the model's window: counting tokens, clearing tool results, summarizing, truncating. The code is `src/agent/context.ts`, run by the turn's preparation (`prepareTurn`, `prepareStageTurn`) between loading the history and the first model call.

## Problem

A conversation grows without bound, and past the window the provider refuses the request. Quality falls earlier: models use information in the middle of a long prompt worse than at its ends, and every request re-sends the whole prompt.

### Our Advantages

Compaction can be more aggressive here than in a system with no external memory, because what it drops is recoverable:

- **Hindsight** keeps the facts the Observer extracted, and auto-recall brings the relevant ones back each turn.
- **Core memory blocks** are in the system prompt, which compaction doesn't touch ([memory.md](memory.md) → Core Memory vs Hindsight).
- **The full transcript stays in the database.**

## Token Counting

`countTokens()` is a required method of `LlmProvider`. It takes what a chat request takes and returns the count after [tool-result clearing](#strategy-1-clear-tool-results-trigger-60).

| Provider | Method | Accuracy | Latency |
|-|-|-|-|
| Anthropic | `messages.countTokens()`, free | Exact, images included | 50–1700 ms |
| OpenAI-compatible | `js-tiktoken`, always `cl100k_base` | An estimate, whatever the model | Milliseconds for most prompts; seconds for the largest ([Encoding cost](#strategy-1-clear-tool-results-trigger-60)) |

- **Not chars/4:** its error is 20–40% depending on content, which compacts too early or gets the request refused.
- **js-tiktoken:** Anthropic publishes no tokenizer for current Claude models, `gpt-tokenizer` is more than twice the size for the same accuracy, and the WASM `tiktoken` has runtime compatibility concerns.

### Images on OpenAI-compatible routes `[confirmed]`

Each image is estimated from the dimensions its block carries, by the request's model id, after each vendor's vision docs ([transport/attachments.md](transport/attachments.md#sources)). The adapter sends no `detail`, so OpenAI models size at `auto`.

| Model id | Tokens per image |
|-|-|
| Claude (`anthropic/…`, `claude-…`) | ⌈w/28⌉ × ⌈h/28⌉, at most 4,784 |
| Gemini (`google/…`, `gemini-…`) | ⌈w/u⌉ × ⌈h/u⌉ tiles of 258, where u = ⌊min(w, h) / 1.5⌋, at least 1,120 (Gemini 3's default) and at most 2,240 (its `ultra_high`), since the tiling grows without bound as an image thins |
| OpenAI, patch-based: GPT-6 Astra, GPT-5.6, 5.5, 5.4 (and its mini and nano), 5.2, gpt-5-mini, gpt-5-nano, gpt-4.1-mini, gpt-4.1-nano, o4-mini | ⌈w/32⌉ × ⌈h/32⌉ times the model's multiplier: 1.2, but 1.5 for gpt-5-nano, 1.62 for gpt-4.1-mini, 2.46 for gpt-4.1-nano and 1.72 for o4-mini |
| OpenAI, tile-based: GPT-5.1, GPT-5, gpt-4.1, gpt-4o, gpt-4o-mini, o1, o3 | base plus tiles × per-tile, after fitting 2048 px and a 768-px short side: 70 + 140, 85 + 170 for gpt-4.1 and gpt-4o, 75 + 150 for o1 and o3, or 2,833 + 5,667 for gpt-4o-mini |
| Any other | the larger of the Claude and Gemini counts |

- **An image without dimensions** counts at its formula's most for a normalized image (at most 2000 × 2000 px): 4,784 on Claude, 2,240 on Gemini, 3,969 patches times the multiplier, or 8 tiles.
- **It over-counts in two cases, both accepted.** gpt-4o-mini's figures are billable tokens, about 33 times gpt-4o's, not context. GPT-5.4's `auto` budget is 2,500 patches, which the count doesn't cap.
- **A fixed low-detail figure (85 tokens) would undercount**, since every earlier image is in view ([prompt-caching.md](prompt-caching.md#sources-and-fixes) → source (d)).

## Context Budget

```
budget            = contextWindow - maxOutputTokens - 10K   # the buffer covers estimation error and what the provider adds
compaction budget = min(budget, 450K)
```

The window and output cap belong to the model, not the profile. `resolveLimits` takes them from an operator's override, then the model catalog, then a conservative default that compacts early ([providers.md](providers.md#limits-resolution)).

### Compaction ceiling `[confirmed]`

Clearing, summarization and the skip-counting fast path take their fractions of the compaction budget. Truncation and the counts' `countUpTo` take the full budget, since they guard the window's hard limit and not quality.

- **Effect:** with a 1M window and a 128K output cap, clearing starts at 270K tokens and summarization at 360K, where the budget alone would give 517K and 690K. A window up to 400K is unaffected.
- **Why:** quality falls and cost rises with the prompt. On Opus 5.5 a 690K prompt costs about $0.14 read from the cache and $5.50 rewritten after an hour's gap, twice what 360K costs. Claude Code compacts its 1M-window models near 367K by default.
- **Changing it:** the turn's inputs freeze the thresholds (`compactionPolicy`), so a change to the ceiling or a fraction reaches only turns prepared after it ([crash-recovery.md → Turn inputs are frozen](crash-recovery.md#turn-inputs-are-frozen-confirmed)).

**Known gap:** when the retained tail alone passes the summarization trigger, each turn that moves a message out of the tail summarizes again and rewrites the cache, until the large message leaves. It can happen at any budget. A guard is in `todo.md`.

## Persistence Model

**Compaction never rewrites the transcript.** Strategy 1 is an instruction on the request, Strategy 3 cuts the view in memory, and only Strategy 2's summary is stored, beside the messages. So the Observer and the web history read the complete conversation, cursors and message ids are unaffected, and a new threshold needs no data migration.

**A changed view is still a history edit** `[confirmed]`. The next turn has to reproduce what a turn sent, or it misses the cache and replays thinking blocks bound to a prefix it doesn't send. So a turn whose summary or truncation rewrote its history opens a system prompt epoch. If the rewrite wasn't stored, it saves its head as `compacted`, and the next turn opens another ([prompt-caching.md](prompt-caching.md#append-only-transcript-confirmed) → Append-only Transcript).

### Durable summaries `[confirmed]`

Strategy 2 costs a model call, so its output is stored in `conversation_summaries` and replayed on later turns.

| Column | Meaning |
|-|-|
| `conversation_id` | |
| `summary` | The text, exactly as it re-enters the context |
| `through_message_id` | The last `messages` row the summary stands in for, on a tool-pair boundary |
| `messages_summarized` | Real messages replaced, for the audit trail. It excludes an earlier summary folded in |
| `model` | The summarization model |
| `source` | `turn` or `manual` (`/compact`) |

- **Append-only.** Compacting again inserts a row that summarizes the previous summary plus what came since.
- **Read as an overlay.** `loadTurnHistory` takes the widest summary, drops the messages it covers and puts it first as one user message. It leads each turn-starting message with the turn context it was sent with ([prompt-caching.md](prompt-caching.md) → Turn Context), so a summary is made from what the model saw.
- **The widest wins, not the newest:** `getLatestSummary` orders by `through_message_id DESC`. They differ only when a slow `/compact` commits a narrower summary after a turn stored a wider one; by insertion order the wider one would be lost and its messages come back.
- **Idempotent:** `(conversation_id, through_message_id)` is unique, written as a keyed insert ([store-pattern.md](../.agents/rules/store-pattern.md#keyed-inserts)), so a retried activity adds no second row.
- **Cutoff:** `loadTurnHistory` returns `messageIds` aligned with the messages, `null` for the summary entry. The cutoff is the last real id in the summarized span. A span that holds only the previous summary has none, and isn't summarized again.
- **A better prompt or model doesn't reach old spans.** A stored summary is never re-derived, since that would bill every old span again for each prompt change. To force it, delete the rows: the transcript is intact.

### Manual compaction `[confirmed]`

`/compact` runs Strategy 2 now, whatever the budget, and stores the result (`src/agent/conversation/compact-conversation.ts`). It runs inline while the user waits, so an error reaches them as `compaction_failed` and nothing retries.

It splits where the triggered path would and sends the prefix as the [summarization fork](#the-summarization-request-confirmed) does, except that there is no frozen tool table outside a turn: it sends no tools and strips every thinking block. A prefix whose messages alone pass the summarization model's window, or whose bytes pass the request cap, fails.

| Outcome | When |
|-|-|
| The message counts | The summary is stored and is the widest |
| `too_short` | Fewer than `MIN_MESSAGES_TO_COMPACT` real messages outside the retained tail. An earlier summary doesn't count as one |
| `nothing_new` | Only the stored summary is outside the tail, or a concurrent turn stored the same cutoff or a wider one |
| `empty_summary` | The model returned no text. Nothing is stored |
| `truncated` | The summary hit its output cap. Nothing is stored, and running it again meets the same cap; the input cap that would help is in `todo.md` |

- **The check after the write is a separate transaction.** Under REPEATABLE READ a read in the insert's own transaction can't see what another turn committed. If it finds no summary at all, that contradicts the insert, and the command fails.
- **A turn that commits after the check** still supersedes the summary, though `/compact` reported success. Closing that would hold a lock across the model call and block the conversation's turns.
- **Racing a turn in flight is safe:** `turn_inputs` pins the summary the turn loads under, and a manual summary only covers a prefix of what the turn read.

## Strategy Pipeline

From the gentlest to the most aggressive:

| | Trigger | What it does | Cost |
|-|-|-|-|
| [1. Clear tool results](#strategy-1-clear-tool-results-trigger-60) | 60% of the compaction budget | Old tool results become a placeholder | Cache only |
| [2. Summarize](#strategy-2-summarize-trigger-80) | 80% of the compaction budget, or the [size trigger](#size-trigger-confirmed) | The prefix becomes one summary message | A model call and the cache |
| [3. Truncate](#strategy-3-truncate-trigger-95) | 95% of the budget, or the size trigger | The oldest messages are dropped | Cache, and the dropped context |

```
cutoff = attachmentCutoff(epoch, refSizes, limits)           # attachments past their budget become placeholders
messages = render(rows, cutoff)
B = min(budget, 450_000)                                     # the compaction budget
edit = clearToolResults(trigger = B * 0.60, keep = 5,        # Strategy 1: an intent every request carries
                        clearAtLeast = B * 0.10)
C = viewBytesFor(requestBytes)                               # the route's cap, less the wire's overhead
T = C * 0.80
cuts(m) = [m, truncate(m), ...]                              # each lighter than all before it, until a cut changes nothing
small(m) = bytes(last(cuts(m)))
oversized(m) = bytes(m) > T and small(m) <= C and (bytes(m) > C or small(m) <= T)
count(m) = oversized(m) ? none : countTokens(system, m, tools, edit)   # after clearing

tokens = count(messages)

if tokens is none or tokens > B * 0.80:
  messages = summarize(messages, keep=6)
  tokens = count(messages)

if oversized(messages):
  messages = first(cuts(messages), <= T) ?? first(cuts(messages), <= C)
else if tokens > budget * 0.95:
  messages = cuts(messages)[1]                               # one cut, if one shrinks it

if bytes(messages) > C: warn                                 # no cut fits it
```

The attachment cutoff comes first, so a count sends a view over the request cap only when no cut fits it ([prompt-caching.md](prompt-caching.md#sources-and-fixes) → source (d)).

It runs once, before the loop. Compacting between iterations is an option (`todo.md` has compact-and-retry on `context_overflow`). Growth inside the turn is bounded by the iteration cap and the headroom; a request that still outgrows the window degrades the turn ([agent-resilience.md](agent-resilience.md#per-subtype-repair)).

### Strategy 1: Clear Tool Results `[trigger: 60%]`

Old `tool_result` content is replaced by a placeholder, oldest first, keeping the last five results. The `tool_use` stays, so the model knows what it called and with what. It goes first because results are most of an agentic conversation's tokens and the model has already answered from them. It costs no model tokens.

**It is an intent on the request** `[confirmed]`, not an edit of the transcript. Every request of a turn carries the same one, frozen in the turn's inputs: the counts, each iteration and its replay, and the degraded-reply synthesis. The summarization fork has [its own](#the-summarization-request-confirmed).

| Route | Who clears |
|-|-|
| Anthropic's API | The server: `clear_tool_uses_20250919` (beta `context-management-2025-06-27`), sent on every request, which keeps the beta set constant. The full history is still sent, so thinking stays valid. It also clears between a turn's iterations |
| OpenAI-compatible | The adapter, on the wire body (`src/llm/tool-result-clearing.ts`), writing `[Cleared — call tool again if needed]`. These routes replay no reasoning, so the moving set costs only cache |
| A third-party Anthropic endpoint | The adapter, the same way, since it gets no request controls ([prompt-caching.md](prompt-caching.md#server-side-controls-confirmed)). Its cleared set moves within a turn, which is a history edit if that route enforces preserved thinking |

- **`clear_at_least` is a tenth of the compaction budget.** A clearing rewrites the cache from the first result it clears, so it has to buy at least half the room between the clearing and summarization thresholds.
- **Encoding cost.** The adapter's decision runs `cl100k` on the request's own thread. It starts only when the request's JSON bytes plus its attachments' token estimates pass the trigger, reads 8,192 characters at a time, stops once the sum passes the trigger, and remembers what it counted. On 16 MB in one message at a 555K trigger, about twice what the ceiling allows, it takes 0.5 s on English and up to 2.2 s on adversarial text; the count that follows, up to 3.8 s.
- **A document counts as 85 tokens** in that decision. That fits the stub an OpenAI-compatible route gets, but a third-party Anthropic endpoint can receive the document itself, so clearing there can start late.
- **Long runs are encoded 64 UTF-8 bytes at a time**, since byte-pair merging is quadratic in a piece. The drift is at most 0.3% on prose and code, and 5–12% on text made mostly of long rules or indents.

### Strategy 2: Summarize `[trigger: 80%]`

The model summarizes the prefix, and the last six messages stay verbatim. The summary replaces the prefix as one **user** message that starts `[Previous conversation summary]`: in the system prompt it would invalidate the system cache and mix conversation state with identity and rules.

- **The trigger is high** because a summary rewrites the conversation's cache: compact rarely, and by a lot.
- **The model** is configured apart from the conversation's (`summarizationModel`); a cheaper one is acceptable.
- **The prompt** asks it to keep decisions and preferences, active tasks and blockers, exact paths, URLs and identifiers, verbatim instructions and corrections, errors and their resolutions, and facts not in core memory.
- **Summaries of summaries lose detail.** The verbatim instructions slow it, and Hindsight still holds the facts.
- **If the call fails**, the view goes on to Strategy 3, which cuts it only past its own trigger, and the next turn tries again: a failed or empty summary isn't stored. A summarization model with no usable route pauses the turn as `auth`. One cut off at its output cap serves this turn and isn't stored either.

#### The summarization request `[confirmed]`

| | |
|-|-|
| **Shape** | The turn's `system` and `tools` with `tool_choice: none`, the prefix, then the instruction, so the thinking blocks it replays stay valid ([prompt-caching.md](prompt-caching.md#sources-and-fixes) → source (h)). `tool_choice` invalidates the messages cache, so it reads only the tools and system entries. A turn that opens an epoch for another reason strips every thinking block from it, since the tools the prefix was bound to aren't stored |
| **Cleared results in the fork** | Its own Strategy 1 intent, triggered at the fork's whole budget: the summarization model's [budget](#context-budget) with the fork's output cap (at most 16,000 tokens). A prefix that fits is summarized from the full results, and only one that doesn't is cleared. With the turn's trigger, every summary would be built from placeholders; with no intent, the fork could outgrow the window. It can still pass the window when the five results it keeps don't fit, or the rest hold less than `clear_at_least` |
| **Images** | A summary replaces its span's images with text; the user re-sends one the model needs again. The fork sends the span's attachments as the turn renders them, so the summary can describe them. Where the summarization route's attachment budget is smaller, it turns more of them into placeholders and strips every thinking block (`renderForkSpan`) |

**Server-side alternative** `[research]`. Anthropic's on-demand compaction (`compact-2026-09-04`) returns a signed summary block behind which a kept tail's thinking stays valid, where our summary opens an epoch that strips it. It summarizes on the conversation's model, reading its cache; it is Anthropic-only and not on Bedrock. A stored summary would keep the block and its signature.

#### Size trigger `[confirmed]`

The server clears after the request arrives, so a request carries every result, and its bytes can pass a route's cap while its count is well under the budget. The window is checked after clearing ([measured](prompt-caching.md#validation-confirmed)), so bytes are the only limit clearing hides.

**C** is the turn's route cap (its frozen `requestBytes`: 32 MB on Anthropic's API, 20 MB elsewhere) less 64 KiB for the wire format (`viewBytesFor`, `src/llm/request-size.ts`), and **T** is 80% of it. The *smallest cut* is the last of the repeated truncations, usually the marker and the tail, three to five messages in all.

| View's raw JSON | What happens |
|-|-|
| Within T | Nothing |
| Within C, but its smallest cut is past T | Sent as it is, and counted: the bytes are in the tail, and cutting would only lose history that fits |
| Its smallest cut is past C | Sent as it is, and counted, with a warning: no cut fits it. The route can refuse it, the count included. Attachments are capped at arrival ([transport/attachments.md](transport/attachments.md)), so its text is what grew |
| Any other past T | Summarized without a count, since counting sends it, even on the skip-counting path. Then the first cut within T, else the first within C |

**Residual:** only the turn's start checks bytes, so a turn's own tool results can push a later iteration's request past the cap.

### Strategy 3: Truncate `[trigger: 95%]`

The emergency fallback: it drops the oldest 30% of the messages, or two if that is more, once. It keeps at least two, and the cut moves back to keep pairs whole, so a view of a few messages may lose one or none. Only a view past the size trigger is cut again. If the first message left is the assistant's, a synthetic user message goes before it: `[Earlier conversation history was truncated]`.

The cut isn't stored, so the next turn tries the summary again. While summarization keeps failing, every truncating turn opens an epoch, which strips the kept turns' thinking.

### Pair-Aware Compaction `[confirmed]`

Anthropic requires each `tool_result` to follow the message with its `tool_use`. Both cutting strategies go through `snapToPairBoundary()`, which moves a cut back rather than orphan a result. Clearing keeps the block structure.

**Consecutive user rows.** The stored continuation prompt follows another user row. `snapToPairBoundary` keeps every user row but a turn's own with what precedes it ([prompt-caching.md](prompt-caching.md#stored-shapes-confirmed) → The turn row), so a cut never separates the two. The OpenAI-compatible adapter merges consecutive user messages, since strict-alternation templates refuse them; dropping an assistant turn that holds only thinking leaves two adjacent as well. Where text meets text at the join, strings or parts, a blank line separates them; other parts are concatenated.

### Strategy 0, retired: same-tool supersession

It compacted the middle results of a cluster of calls to one tool into a summary block.

#### Retirement `[confirmed]`

It rewrote a `tool_result` that later thinking blocks are bound to, which is a 400 where preserved thinking is enforced, and it has no server-side form. Its benefit was never measured, and Strategy 1 and the [volume trigger](agent-resilience.md#volume-cluster-trigger-confirmed) bound the volume. An append-only form, which rewrites only the span before an epoch's opening row, stays open.

On a 1M window, Strategy 1 starts only at 270K tokens, so repeated reads stay verbatim for long. If that costs quality, lower Strategy 1's trigger rather than revive this.

## Fast Path: Usage Tracking

Counting on every turn adds latency, so a turn that is clearly small skips it. Each assistant row stores the `inputTokens` and `outputTokens` its provider reported, and the next turn estimates:

```
lastInputTokens + lastOutputTokens + estimate of the new content
```

Under 50% of the compaction budget, `shouldSkipCounting` lets the view through uncounted, unless it passes the [size trigger](#size-trigger-confirmed).

- **Output counts too:** the last reply is part of the next prompt.
- **New content** is the user's text and the turn's context block, recalled memories included, at chars/4. **Known gap:** an image counts only as the characters of its stored reference, so a turn that brings images is under-counted and can skip a count it needed. `[proposed]` Count each at the [OpenAI-compatible estimate](#images-on-openai-compatible-routes-confirmed) (`todo.md`).
- **Cached input counts.** Anthropic's `input_tokens` leaves out cache reads and writes, so the adapter adds them back; otherwise a cached conversation looks empty ([prompt-caching.md](prompt-caching.md) → Usage Accounting).
- **It overstates after tool calls**, since the stored `inputTokens` is a sum over the turn's iterations: the next turn counts earlier than it needs to (`todo.md`).
- **`outputTokens = -1` means unknown** and forces a count. Rows that carry no output count hold it: user rows, and a turn's non-final rows.

Otherwise compaction counts once, and again after a summary or a truncation. Each count asks for tokens only up to the budget (`countUpTo`), past which compaction tells none apart, and the OpenAI-compatible count stops there.

## Observability

Each compaction logs which strategies fired, how many messages were summarized, the token count before and after (`null` for a view the size trigger compacts), and the view's raw bytes before. Anthropic reports each clearing in the response's `context_management.applied_edits`.

- **Summarizes too often:** clear more (a smaller `keep` or `clear_at_least`; a lower clearing trigger doesn't help, since a count at 80% has passed it), or raise the summarization threshold.
- **Truncates at all:** something is misconfigured, or summarization is failing.

## What This Doesn't Cover

| | |
|-|-|
| Retrieving old turns by relevance | Hindsight does it across conversations; within one it is a possible later step |
| The agent deciding what to evict (MemGPT, Letta) | Core memory blocks are the simpler version |
| Reclaiming thinking blocks | They go back verbatim, and only an epoch drops the leading run ([prompt-caching.md](prompt-caching.md#system-prompt-snapshot-confirmed)). The API refuses edited blocks, and `thinking.display` defaults to `omitted`, so they hold almost no text. If they ever cost real context, the tool is `clear_thinking_20251015`, server-side |
