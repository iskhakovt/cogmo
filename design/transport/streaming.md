# Streaming `[confirmed]`

Real-time token delivery from the agent loop to channel adapters.

## Problem

Without streaming, Telegram users see nothing for 10-30 seconds while the LLM generates. Industry standard (Claude.ai, ChatGPT, AG-UI protocol) is to stream every turn: text appearing token-by-token, tool use indicators mid-stream, then more text.

## Architecture

```
A turn's activities
  → llmIteration: opens the target sessions' streams, push(StreamEvent) as the model answers
  → finishStream: finish() on every stream handle
  → persistTurn: the reply, with a delivery row per target session and part
  → deliverToSession: sends what a session's stream didn't cover, through deliver(content)
  → response/ready emitted (notification only — not a delivery trigger)
```

The delivery router resolves the targets and calls the adapters; the orchestrator doesn't know about channels, adapters, or delivery mechanisms. Delivery is inline: no function runs per channel.

## Stream Events

```typescript
type StreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; thinking: string; signature: string }
  | { type: "tool_start"; id: string; name: string; input: unknown }
  | { type: "tool_result"; name: string; output: string; isError?: boolean }
  | { type: "status"; message: string }
  | { type: "retract"; text: string; toolUseIds: ReadonlyArray<string> }
```

Not every member comes from a provider stream — the union is the
orchestrator→adapter presentation channel. Nothing emits `status`.
`retract` comes from the degraded off-ramp, and from the stream fence when another
attempt takes over an iteration, which names all that iteration showed. The off-ramp's names the streamed
output the turn will not persist — the degrade-triggering iteration's text (the
tail of what streamed) and its tool-call ids — so what the user is left reading
is what history holds (see `design/agent-resilience.md` → Degraded reply).
Output from earlier iterations of the turn is persisted, is not named, and
stays; mid-stream attachments cannot be taken back.

`tool_start` carries an `id` because `retract` names tool calls by it. An
adapter that renders a marker for a tool call must be able to find that marker
again from the id alone.

**`thinking_delta` is not rendered, and that is the contract, not an
oversight.** It carries Anthropic extended-thinking output: the loop emits one
event per thinking block, at block end rather than per token, with the full
accumulated text and the block's `signature`. The signature is what lets the
block be replayed back to the provider on a later turn, so the event exists to
keep thinking in the transcript and in the request, not to put it on a screen.
Both current adapters drop it — Telegram has no branch for it, the web client
skips it in `applyStreamEvent`. A new adapter should drop it too unless the
surface is explicitly a debugging view: reasoning text is the model's scratch
work, it is often long enough to blow a message budget on its own, and it is
not part of what the turn persists as the assistant's reply. An adapter that
does choose to show it must render it as visibly distinct from the reply and
must not let it consume the text budget the reply needs.

Finish and abort are signaled via `StreamHandle` methods, not events — they are adapter lifecycle, not broadcast content.

Events flow through the agent loop across multiple LLM turns:

```
LLM call 1:  text_delta, text_delta, ..., tool_start
             (tool executes)
LLM call 2:  tool_result, text_delta, text_delta, ..., tool_start
             (tool executes)
LLM call 3:  tool_result, text_delta, text_delta, ...
             (end_turn → finish)
```

## No Broadcaster

There is no `StreamBroadcaster` (a pub/sub interface for external subscribers): every consumer that needs stream events should be an adapter going through the `DeliveryRouter`. If raw observation is needed for debugging, the push in `src/transport/fenced-streams.ts` is the natural hook point.

## Streaming Adapter

Adapters that support streaming implement `StreamingAdapter`; `Adapter` is batch delivery. One class may implement both, as Telegram's does.

```typescript
interface StreamingAdapter {
  stop(): Promise<void>;
  liveness(): ChannelLiveness | null;
  openStream(
    platformAddress: string,
    streamKey: string,
    opts: StreamOpts | undefined,
    conversationId: string,  // whose text the stream carries
  ): Promise<StreamHandle>;
  historyChanged?(conversationId: string): void;  // clients showing the conversation read history again
  // and the optional sendVoice and act, as on Adapter (adapters.md → Adapter Interface)
}

interface StreamOpts {
  chunkChars: number;   // rotate to a new message past this source-text size
  allowEdits: boolean;  // false = append-only, no mid-message edits
}

interface StreamHandle {
  push(event: StreamEvent): Promise<Result<void, string>>;
  finish(): Promise<Result<void, string>>;   // resolves once the stream has settled
  abort(error: string): Promise<Result<void, string>>;
  setQuiet(quiet: boolean): void;  // keep the handle's own progress hint (typing) off the chat; local, never throws
  sentMedia(): ReadonlyArray<string>;  // generated media the run's stream delivered; [] if it shows none
}
```

No inheritance between `Adapter` and `StreamingAdapter` — they are separate interfaces for separate delivery paths. The router streams to an adapter that has `openStream` and sends a persisted part to one that has `deliver`.

A handle reports delivery failures as values, never as rejections. Once it fails it writes nothing more: every later call errs with the same reason, and the adapter's next `openStream` for the run returns a fresh handle.

### Per-Profile Presentation Knobs `[confirmed]`

`StreamOpts` is derived from the active profile in the orchestrator and forwarded to `openStream` via `RoutingContext.streamOpts`:

- `chunkChars` — soft cap on a single message's source length before the adapter rotates to a fresh message. Default 4000 (just under Telegram's 4096 char cap, leaving HTML-tag headroom). DB CHECK constrains the column to 100..4000. Lower it for a "burst of short messages" UX where the reply lands as several smaller bubbles instead of one growing edit.
- `allowEdits` — when false, the adapter never edits a message mid-stream. It emits whole chunks on boundary / finish, drops in-message tool / status banners (they'd land stale and mid-paragraph at the next chunk boundary), and surfaces progress via the platform-native typing indicator. For Telegram: `sendChatAction("typing")` on first push, refreshed every 3.5s (under the 5s auto-clear), cleared on `finish` / `abort`. The error tail in `abort` emits as a fresh chunk too, since `editMessage` is off the table.

Schema: two columns on `profiles` (`stream_chunk_chars INTEGER NOT NULL DEFAULT 4000`, `stream_edits BOOLEAN NOT NULL DEFAULT true`) plus `chk_profiles_stream_chunk_chars` CHECK. Adapters may ignore knobs that don't apply (the web stream honors neither).

### Adapter Rendering

Each adapter decides how to render `StreamEvent`s. The interface delivers typed events; the adapter is a renderer.

**Telegram:**
- `text_delta` → accumulate text; if `allowEdits` (default), throttled `editMessage` every ~500ms; rotate to a new message once accumulated source exceeds `chunkChars`
- `tool_start` / `status` → append status text (e.g. "Searching..."). **Append-only mode (`allowEdits=false`) drops these** — the typing heartbeat carries progress instead
- `tool_result` → skip (LLM will summarize); image/document results deliver out-of-band via `sendPhoto` / `sendDocument`
- `retract` → cut the named text — and anything the buffer holds after it, i.e. that iteration's own banners — out of the accumulated buffer, keeping the message id so the next text edits the message the fragment was in. Text from earlier iterations stays buffered and visible. Chunks that already overflowed into their own messages can't be edited back, so a retraction reaching into one clears the editable remainder and leaves the chunk. When nothing follows a retraction that emptied the buffer, finish deletes the live message; a buffer emptied by a sent photo's or file's banner leaves the message as it is
- First push in append-only mode also kicks `sendChatAction("typing")` on a 3.5s refresh loop, cleared on `finish` / `abort`, and off while the handle is quiet (a paused turn: [turn-workflow.md → Pauses](../turn-workflow.md#pauses))
- `finish()` → emit any remaining buffer with HTML formatting; in edit mode this is the final `editMessage`, in append-only mode it's a fresh `sendMessage`
- `abort(error)` → append `⚠️ ${error}` and emit (edit in edit mode, fresh send in append-only mode)
- Write failures: see [Telegram stream handle](#telegram-stream-handle-confirmed)

**Web UI:**
- All events pushed as SSE to the tabs whose stream is on the turn's conversation, rendered as rich components (tool cards, streaming text)

**Direct:** batch only — the reply is an entry on the client's feed ([direct-ingress.md → Replies](direct-ingress.md#replies))

## Orchestrator Changes

A turn, a chat message's or a pipeline stage's, streams from its activities: each `llmIteration` pushes tokens to the turn's stream handle as they arrive and stores only the iteration's outcome, `finishStream` closes the key and reports what each session was shown, `persistTurn` writes the reply with its delivery rows, and `deliverToSession` sends what the stream didn't cover ([turn-workflow.md → Streaming and delivery](../turn-workflow.md#streaming-and-delivery)).

**`response/ready` is a notification, not a delivery trigger.** It signals that a chat turn's response is persisted, for the idle timer.

**A failed target.** A handle that misses a push or doesn't close cleanly leaves its session uncovered, so the persisted reply is sent there through the adapter's batch `deliver`, when it has one. The web adapter has none: once the reply is stored, each tab on the conversation is told to read it from history ([web-ui.md → Chat path](../web-ui.md#chat-path)). The web handle's pushes never fail (SSE is best effort); its `finish` errs when a content frame reached no tab, so a tab that missed part of the reply isn't counted covered. A tool's result counts as received only when the tab also received that tool's start, since the browser pairs a result with a pending tool of its name.

**Crash behavior:** a process that dies mid-stream leaves the iteration unstored, so the retry runs it again under a larger lease and streams it from the top; a stored iteration is read back and streams nothing. See Retry Deduplication below.

## Delivery Router

`DeliveryRouter` (`src/transport/delivery-router.ts`) is the orchestrator's one door to the channels, for streaming and batch alike:

| Method | Used by | What it does |
|-|-|-|
| `prepareIteration(ctx, { iteration, lease })` | `llmIteration` | Opens or rejoins the turn's stream on each target session, fenced to one iteration and lease, so a superseded attempt's pushes drop |
| `prepareAppend(ctx)` | `llmIteration`, `completeIteration`, `degradedReply` | The same stream, for the truncation notice, the tool results and the apology |
| `quietStream(streamKey, belowLease)` | `pauseTurn` | Takes the typing hints off the chats while the turn is paused |
| `closeStream(streamKey, ending)` | `finishStream` | Finishes or aborts every handle and reports what each session was shown |
| `resolveReplyTargets(ctx)` | the activity of that name, and the freezing of the turn's inputs | The sessions the reply goes to, and whether each takes voice and batch sends |
| `sendToSession(sessionId, outbound, context)` | `deliverToSession` | Renders one text or voice part for the session's channel and sends it. A session whose chat the user has left ([sessions.md](sessions.md#replies-follow-a-move-confirmed)), or one whose adapter isn't running or lacks the capability, is `refused`, a part with no content is `nothing_to_send`, and an adapter's failure rejects, for the activity's retry |
| `notifyConversation(conversationId, text)` | cooldown and pipeline notices | Sends a one-shot text to every active session with a batch `deliver`; a session's failure is logged |
| `historyChanged(conversationId)` | whatever writes a conversation's history outside a stream | Tells the clients that show it to read history again |
| `notifyTurn(turn, text)` | the turn's failure and pause notices | `notifyConversation`, and the chats that asked for the turn where a system move has taken them; each session once |

`ctx` is the turn's `RoutingContext`: the conversation, its privacy, the stream key, the routing and the `StreamOpts`. Every prepare resolves the target sessions again, and so does the ending ([response-routing.md](response-routing.md)). Fences, take-backs and coverage are in [turn-workflow.md → Streaming and delivery](../turn-workflow.md#streaming-and-delivery).

A push calls every handle at once and errs with a `StreamDeliveryError` listing each target that failed, whether it returned its failure or rejected. One failing target never keeps the others from an event or their ending. Each adapter call has 45 s (`STREAM_CALL_DEADLINE_MS`), past which the handle is quarantined.

## Retry Deduplication

Each iteration of a turn, and each attempt of one, prepares its delivery and so calls `openStream()` again. Without dedup, each would open a second message.

**Solution:** `openStream()` receives the turn's stream key (`RoutingContext.streamKey`), its `execution_key`, stable across every attempt ([turn-workflow.md → Streaming and delivery](../turn-workflow.md#streaming-and-delivery)). Adapters deduplicate in-memory, keyed on the stream key and the chat, since one turn can reach two chats of one adapter:

```typescript
// Inside TelegramAdapter
#activeStreams = new Map<string, SettlingStreamHandle>();

async openStream(platformAddress: string, runId: string, opts?: StreamOpts): Promise<StreamHandle> {
  const key = streamKey(runId, platformAddress); // `${runId}:${platformAddress}`
  const existing = this.#activeStreams.get(key);
  if (existing) return existing; // a later iteration or attempt — keep writing the same message

  const handle = new TelegramStreamHandle(bot, attachments, chatId, runId, opts, sentMediaOf(key));
  this.#activeStreams.set(key, handle);
  void handle.done.then((outcome) => {
    if (this.#activeStreams.get(key) === handle) this.#activeStreams.delete(key);
    if (outcome.isOk()) this.#sentMedia.delete(key);
  });
  return handle;
}
```

This works because the worker runs in a long-lived process — the in-memory map survives across retries. If the process itself crashes, the map is lost but the old Telegram message is also unreachable (we don't know its ID), so creating a new one is correct.

A handle leaves the map once it settles — finished, aborted, or failed. A failed handle leaving is what lets the turn recover: its next iteration, or the attempt's retry, opens a fresh handle and streams into a new message, and the session gets the persisted reply at delivery. The media a run has sent to a chat are recorded per run and chat, not per handle, so the fresh handle doesn't send a photo again and reports it among `sentMedia()`; the record goes once a handle settles ok.

## LLM Provider: `chatStream()`

```typescript
interface LlmProvider {
  readonly name: string;
  chat(params: ChatParams, options?: ChatOptions): Promise<LlmResponse>;
  chatStream(params: ChatParams, options?: ChatOptions): AsyncIterable<ChatStreamFrame>;
  // and countTokens, attachmentLimits
}
```

Each provider adapter translates native stream events to canonical `ChatStreamFrame`s — the `text_delta`, `thinking_delta` and `tool_start` members of `StreamEvent` — and ends the stream with a `done` frame carrying the stop reason and usage ([providers.md](../providers.md) → Call contract). **The adapter accumulates tool input internally** — raw APIs stream tool input as JSON deltas (`input_json_delta`), but `chatStream()` yields a single `tool_start` with complete parsed input after the content block finishes. This is industry standard — Anthropic SDK, OpenAI SDK, LangChain, and Vercel AI SDK all accumulate tool calls before surfacing them.

| Provider event | ChatStreamFrame | Notes |
|-|-|-|
| Anthropic `content_block_delta` (text) | `text_delta` | Yielded immediately |
| Anthropic `input_json_delta` | (buffered) | Accumulated internally |
| Anthropic `content_block_stop` (tool_use) | `tool_start` | Yielded with complete parsed input |
| OpenAI-compatible `choices[0].delta.content` | `text_delta` | Yielded immediately |
| OpenAI-compatible `choices[0].delta.tool_calls` | (buffered), then `tool_start` | Accumulated, and parsed once complete |

**Contract:** `chatStream()` never yields partial tool input. The agent loop can safely execute tools immediately on `tool_start`.

## Agent Loop

`runLlmIteration` (`src/agent/loop.ts`) makes one model call: it drains `chatStream()`, passes each content event to its `onEvent` callback, which in a turn pushes to the iteration's stream, and returns the outcome. The loop is `runTurnBody` (`src/agent/handle-message/turn-body.ts`), workflow code: a model call, the tool calls it asked for, `completeIteration`, which pushes their `tool_result` events, and the next call, until a reply asks for none.

## Telegram Specifics

### Telegram stream handle `[confirmed]`

Rate limits: Telegram allows ~30 messages/sec globally and about one per second in one chat; edits count. grammY's guidance ([flood limits](https://grammy.dev/advanced/flood), [auto-retry](https://grammy.dev/plugins/auto-retry)) is not to throttle ahead of the limits, and on a 429 to wait `retry_after` seconds and retry. The handle coalesces previews to one per 500ms, which spares Telegram edits the next one would supersede, and otherwise follows that guidance itself rather than through the auto-retry transformer: a retry that waits without bound would hold the turn open, and a preview needs no retry at all.

`classifyWriteError` sorts failures as the auto-retry plugin does: an answer carrying `retry_after` is a rate limit; a `GrammyError` with a 5xx `error_code`, or an `HttpError` (the request got no answer), is transient — the errors the plugin retries unless `rethrowInternalServerErrors` or `rethrowHttpErrors` is set. It adds the Bot API descriptions the handle answers specially: `message is not modified`, `can't parse entities`, and an edit whose message is gone (`message to edit not found`, `message can't be edited`, `MESSAGE_ID_INVALID`).

`TelegramStreamHandle` (`stream-handle.ts`) drives a pure machine (`stream-state.ts`): `transition(state, input, opts)` returns the next state and its effects as data, and the handle carries them out.

```
 idle ─push─► streaming ─finish · abort─► finalizing ─last write lands─► done
  │               │                            │
  │               └──── a write fails ─────────┴──────────────────────► failed
  └─finish─► done        (idle ─abort─► finalizing, to write the error)
```

- **State.** `streaming` and `finalizing` carry the live message (`messageId?`), the buffer (`segments`), the chunks cut from it at `chunkChars` and not yet written, `lastEditAt`, the write in flight, and whether a retraction emptied the buffer (`takenBack`, cleared by anything buffered after it).
- **Inputs.** `push`, `retract`, `media_sent`, `finish`, `abort`, and each write's result: `api_ok(messageId)` or `api_failed(failure)`, and `throttle_elapsed` once a wait ends.
- **Effects.** `write`, `wait(ms)`, `start_typing`, `stopped`, `settled(Result)`, `log`.
- **One write at a time.** The machine starts a write only when none is in flight, and takes its result back as an input before choosing the next: chunks in order, then the abort's error tail, or at finish the deletion of a live message a take-back emptied (a failure is logged and the stream finishes), then a preview once 500ms have passed since the last. `push` resolves once no write is in flight, so on the happy path its writes have landed when it returns.

Each failure has one answer:

| Failure | Preview | Chunk or error tail |
|-|-|-|
| `message is not modified` | Landed | Landed |
| Rate limit: wait `retry_after` | Wait; the first preview after it carries the latest text | Wait, then write it again |
| Transient: wait 1s, doubling with each further failure in a row | Wait; the first preview after it carries the latest text | Wait, then write it again |
| The fifth rate-limited or transient failure in a row, or a wait over 30s | Fail | Fail |
| A wait that would end more than 60s after `finish` or `abort` | — (previews don't wait on a close) | Fail; the reply goes out again through the session's delivery row |
| `can't parse entities` | — (previews are plain) | Write the source as plain text; fail if that is rejected too |
| Edit target gone | The stream carries on in a new message: the next preview is a send | Send it as a new message, so the user never keeps a cut-short reply the turn persists in full |
| Anything else | Fail | Fail |

The delete at finish is one attempt: whatever its failure, it is logged, the message stays and the stream finishes. A send can't find its edit target gone, so a lost message costs one resend. The 60s close budget is two of the longest waits, or a whole transient backoff with room for the writes; waits while streaming don't count against it, since nothing awaits them. A throw inside `transition` fails the handle rather than leave a write it thinks is in flight, and a chunk whose HTML render throws is written as plain text.

A failed handle resolves `done` with `err(reason)`, stops the typing heartbeat, leaves `#activeStreams`, and answers every later call with its failure without writing. The heartbeat runs from `start_typing` until `stopped`, once the stream takes no more content, except while the handle is quiet; its interval is unref'd.

Accepted:

- **At-least-once writes.** A 5xx or `HttpError` on a send that in fact landed is sent again, so the user can see a message twice.
- **Media order on failure paths.** Photos and files go out when their tool result arrives, so a chunk still waiting on a retry can land after a photo that followed it.

## Routing

Targets are known before the response exists: the turn's inbound rows and the conversation's sessions decide them ([response-routing.md](response-routing.md)). That is what lets a turn stream.

### Full flow

```
1. prepareTurn        after admission: write the user row, load the context, freeze the inputs
2. per iteration      llmIteration pushes the model's events to the stream handles;
                      toolCall runs each tool; completeIteration pushes the results
3. finishStream       finish every handle; report what each session was shown
4. persistTurn        the reply and its delivery rows, for the targets resolved just before
5. deliverToSession   one row at a time, each session and part the stream didn't cover
6. announceReply      emit response/ready (a chat turn)
```

### Two delivery paths

| Path | Adapter type | When | Mechanism |
|-|-|-|-|
| Streaming | `StreamingAdapter` | Before persist (real-time) | `openStream()` → `push()` → `finish()` |
| Batch | `Adapter` | After persist | `deliver(content)` |

A session on a streaming adapter that also has `deliver` gets the batch path too, for the text its stream failed to show in full and the media its handle didn't send. The web adapter has none: text its stream didn't cover settles `skipped`, unsent media of a covered reply is not sent, and the tab is told to read the reply from history. Voice always goes after persist, through `sendVoice`.

### Error case: the turn fails

A model call that fails mid-stream is replayed without streaming, degraded, or retried by its activity or after a pause, by its cause ([agent-resilience.md](../agent-resilience.md)); a retry takes back what the failed attempt showed. When the turn itself fails, `finishStream` calls `abort()` on every handle, and the adapter appends an error indicator to the partial message. No reply is persisted, so no delivery row exists and nothing is sent in batch. An interrupted turn aborts its handles too, with "Stopped to read your new message."

### `response/ready` is a notification

`response/ready` signals that the reply is persisted; it delivers nothing. `idle-timer` consumes it, to start the Observer once the conversation goes idle.

## Dependencies

| Component | Module | Depends on |
|-|-|-|
| `StreamEvent` type | `src/llm/types.ts` | Nothing |
| `StreamingAdapter`, `StreamHandle` | `src/transport/types.ts` | `StreamEvent` |
| `DeliveryRouter` | `src/transport/delivery-router.ts`, its streams `src/transport/fenced-streams.ts` | `StreamingAdapter`, `Adapter`, `TransportStore` |
| `chatStream()` on `LlmProvider` | `src/llm/provider.ts` | `ChatStreamFrame` |
| Orchestrator changes | `src/agent/handle-message.workflow.ts`, the turn's body `src/agent/handle-message/turn-body.ts` and its activities | `DeliveryRouter` |
