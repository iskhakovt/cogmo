# Streaming `[confirmed]`

How a reply reaches the chats while the model writes it, and what happens to the parts a stream didn't show. Which chats is in [response-routing.md](response-routing.md); the turn's side, with fences, coverage and take-backs, is in [turn-workflow.md → Streaming and delivery](../turn-workflow.md#streaming-and-delivery).

## The path of a reply

```
1. prepareTurn        after admission: write the user row, load the context, freeze the inputs
2. per iteration      llmIteration pushes the model's events to the stream handles;
                      toolCall runs each tool; completeIteration pushes the results
3. finishStream       finish every handle; report what each session was shown
4. persistTurn        the reply and its delivery rows, for the targets resolved just before
5. deliverToSession   one row at a time, each session and part the stream didn't cover
6. announceReply      emit response/ready (a chat turn)
```

Targets are known before the reply exists, from the turn's inbounds and the conversation's sessions; that is what lets a turn stream. `DeliveryRouter` resolves them and calls the adapters, inline: no function runs per channel, and the turn calls no adapter itself.

| Path | Interface | When | Carries |
|-|-|-|-|
| Streaming | `StreamingAdapter`: `openStream` → `push` → `finish` | While the model answers | Text, tool calls and results |
| Batch | `Adapter.deliver` | After the reply is stored | The text a session's stream didn't show in full, and the media its handle didn't send |
| Voice | `sendVoice` | After the reply is stored | The spoken reply |

- **An adapter with no batch `deliver`** (web) has uncovered text settled `skipped`, and unsent media of a covered reply isn't sent. Its tabs are told to read the reply from history ([web-ui.md → Chat path](../web-ui.md#chat-path)). A web push never fails, but its `finish` errs when a content frame reached no tab, so a tab that missed part isn't counted covered. A tool's result counts only when the tab got that tool's start.
- **`response/ready` delivers nothing.** It tells the idle timer the reply is stored.
- **A process that dies mid-stream** leaves the iteration unstored: the retry runs it again under a larger lease and streams it from the top. A stored iteration is read back and streams nothing.
- **A turn that fails** tries to abort every handle still streaming, and the adapter adds an error to the partial message; a close out of attempts is logged and the turn still fails. One that fails after its stream finished, while resolving targets or persisting, leaves the finished message as it is. No reply is stored, so there is no delivery row; a chat turn's failure notice goes out through `notifyTurn`, except for the kinds `abandoned`, `rows_deleted` and `released`. A pipeline turn sends none there: where its failure fails the run, the stage workflow sends the notice through `notifyConversation`. An interrupted turn aborts with "Stopped to read your new message."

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

The union is the orchestrator's channel to the adapters, so not every member comes from a provider. Finish and abort are `StreamHandle` methods, since they are not content. Nothing emits `status` (`todo.md`).

- **`tool_start` carries complete, parsed input** and an `id`, since `retract` names tool calls by it: an adapter that draws a marker for a call must find it again from the id.
- **`retract` names streamed output that won't be kept.** It comes from the degraded off-ramp, which names what the turn won't persist ([agent-resilience.md](../agent-resilience.md#degraded-reply)), and from the stream fence, when another attempt takes over an iteration, which names all that iteration showed. Earlier iterations' output stays. Media already sent can't be taken back.
- **`thinking_delta` is not drawn, by contract.** It is one event per thinking block, with its full text and the `signature` that lets the block be replayed to the provider. Telegram and the web client drop it, and a new adapter should too unless it is a debugging view: it is the model's scratch work, long enough to use up a message, and no part of the reply. One that shows it keeps it visibly apart and out of the reply's text budget.

**No broadcaster.** Every consumer of stream events is an adapter behind the `DeliveryRouter`. To observe raw events for debugging, hook the push in `src/transport/fenced-streams.ts`.

## Streaming Adapter

Adapters that stream implement `StreamingAdapter`; `Adapter` is batch delivery. They are separate interfaces, and one class may implement both, as Telegram's does.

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

A handle reports delivery failures as values, never as rejections. Once it fails it writes nothing more: every later call errs with the same reason, and the adapter's next `openStream` for the run returns a fresh handle.

### Per-Profile Presentation Knobs `[confirmed]`

Two columns on `profiles` become `RoutingContext.streamOpts`. The web stream honors neither.

| Column | Default | Effect |
|-|-|-|
| `stream_chunk_chars` | 4000 (CHECK 100–4000), under Telegram's 4096 with room for HTML tags | The source text a message holds before the reply goes on in a new one. A lower value gives several short bubbles instead of one growing edit |
| `stream_edits` | `true` | `false` is append-only: whole chunks at a boundary or the end, no tool lines (they would land stale, mid-paragraph), and the platform's typing indicator for progress |

### Adapter Rendering

| Event | Telegram |
|-|-|
| `text_delta` | Buffered. With edits, `editMessage` about every 500 ms; past `chunkChars`, a new message |
| `tool_start`, `status` | A status line, dropped in append-only mode |
| `tool_result` | Not drawn, since the model tells the user. Images and documents go out at once as `sendPhoto` or `sendDocument` |
| `retract` | Cuts the named text, and what the buffer holds after it, keeping the message for the next text. A chunk already sent as its own message stays. If nothing follows and the buffer is empty, the finish deletes the live message, unless a photo's or file's banner emptied it |
| `finish()` | The rest of the buffer, with HTML formatting |
| `abort(error)` | `⚠️ ${error}` appended, as a new message in append-only mode |

In append-only mode the first push starts `sendChatAction("typing")` every 3.5 s, until the end, and off while the turn is paused ([turn-workflow.md → Pauses](../turn-workflow.md#pauses)).

The web UI gets every event as SSE and draws tool cards and streaming text. Direct is batch only: the reply is an entry on the client's feed ([direct-ingress.md → Replies](direct-ingress.md#replies)).

## Delivery Router

`DeliveryRouter` (`src/transport/delivery-router.ts`) is the turn's one door to the channels:

| Method | Used by | What it does |
|-|-|-|
| `prepareIteration(ctx, { iteration, lease })` | `llmIteration` | Opens or rejoins the turn's stream on each target session, fenced to one iteration and lease, so a superseded attempt's pushes drop |
| `prepareAppend(ctx)` | `llmIteration`, `completeIteration`, `degradedReply` | The same stream, for the truncation notice, the tool results and the apology |
| `quietStream(streamKey, belowLease)` | `pauseTurn` | Takes the typing hints off the chats while the turn is paused |
| `closeStream(streamKey, ending)` | `finishStream` | Finishes or aborts every handle and reports what each session was shown |
| `resolveReplyTargets(ctx)` | the activity of that name, and the freezing of the turn's inputs | The sessions the reply goes to, and whether each takes voice and batch sends |
| `sendToSession(sessionId, outbound, context)` | `deliverToSession` | Renders one text or voice part for the session's channel and sends it. A session whose chat the user has left ([sessions.md](sessions.md#replies-follow-a-move-confirmed)), or one whose adapter isn't running or lacks the capability, is `refused`, a part with no content is `nothing_to_send`, and an adapter's failure rejects, for the activity's retry |
| `notifyConversation(identity, conversationId, text)` | cooldown and pipeline notices | Sends a [notice](notices.md) to every active session with a batch `deliver`; a session's failure is logged |
| `historyChanged(conversationId)` | whatever writes a conversation's history outside a stream | Tells the clients that show it to read history again |
| `notifyTurn(identity, turn, text)` | the turn's failure and pause notices | `notifyConversation`, and the chats that asked for the turn where a system move has taken them; each session once |

`ctx` is the turn's `RoutingContext`: the conversation, its privacy, the stream key, the routing and the `StreamOpts`. Every prepare resolves the target sessions again, and so does the ending ([response-routing.md](response-routing.md)).

A push calls every handle at once and errs with a `StreamDeliveryError` listing each target that failed, whether it returned its failure or rejected. One failing target never keeps the others from an event or their ending. Each adapter call has 45 s (`STREAM_CALL_DEADLINE_MS`), past which the handle is quarantined.

## Retry Deduplication

Each iteration, and each attempt of one, calls `openStream()` again. Without dedup, each would open a second message.

- **The key** is the turn's `execution_key`, the same on every attempt, plus the chat, since one turn can reach two chats of one adapter. The adapter keeps open handles by it in memory and returns the one it has.
- **Memory is enough:** the worker lives in one long process. If that dies, so does the id of the old message, and a new one is right.
- **A handle leaves the map once it settles.** A failed one leaving lets the turn recover: the next iteration opens a fresh handle in a new message, and the session gets the stored reply at delivery.
- **Media sent are recorded per turn and chat, not per handle,** so a fresh handle doesn't send a photo twice, and reports it in `sentMedia()`.

## LLM Provider: `chatStream()`

A provider adapter turns its native stream into `ChatStreamFrame`s (the `text_delta`, `thinking_delta` and `tool_start` members above) and ends with a `done` frame that carries the stop reason and usage ([providers.md](../providers.md) → Call contract).

**It never yields partial tool input.** Providers stream it as JSON fragments; the adapter buffers them and yields one `tool_start` with the parsed input, so every `tool_start` is a complete call. Tools run after the iteration is stored.

## Telegram stream handle `[confirmed]`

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
