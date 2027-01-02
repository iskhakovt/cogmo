# Telegram Adapter `[confirmed]`

Telegram is the primary interactive channel. Personal DM with the bot — single user, long polling.

## Decisions

| Decision | Value | Why |
|-|-|-|
| Library | grammY | TypeScript-first, actively maintained |
| Transport | Long polling | No SSL/webhook setup needed |
| Scope | DMs only; a group's updates are dropped | A personal assistant, and a reply can carry the user's memory |

## Adapter Behavior

**Private-chat gate:** the first middleware after the update-id tracker drops any update from outside a private chat (messages, edits and taps alike, and an update with no chat), since a reply would carry the user's memory to every member. It sends nothing and logs one line with the chat's id and type.

**Sender gate:** the middleware after the private-chat gate asks `transport.senders.admits(String(ctx.from.id))` and drops an update the channel doesn't admit ([identity.md](identity.md) → Allowlist enforcement). An update with no `from` stops there too: it has no sender to admit, and no handler takes one. A check that throws drops it as well. A dropped update counts as handled, so `stop()` confirms it and a restart doesn't redeliver it.

**Inbound:**
1. An open `/profile` or `/repo` dialog takes the text first.
2. `sendChatAction("typing")` goes out. It lasts 5 s; an append-only stream repeats it every 3.5 s, one that edits messages doesn't.
3. Dispatch appends to an open boundary hold. Otherwise, or when the hold resolved before the append, it resolves the session, checks for a [resume prompt](sessions.md#boundary-hold-resume--start-fresh-prompt-confirmed), creates a conversation if there is none, and emits, resolving once more on `session_closed`.

**Files.** Photos, documents and voice notes are stored as sent through `transport.uploadAttachment`, and the message carries their path. The turn normalizes them ([attachments.md](attachments.md)).

| A document | Becomes |
|-|-|
| With Telegram's `mime_type` | That type |
| With none, or `application/octet-stream`, which a client sends for a file it doesn't know | Text or binary by its content, then the `file_name` extension names the type within each |
| … whose content is text: valid UTF-8 with no binary byte in its first 8,000 | A `text/*` type, `application/pdf` for an all-ASCII PDF, or else `text/plain`, since mime-db maps some source files to binary types (`.ts` to `video/mp2t`) |
| … whose content is binary | The extension's type, or `application/octet-stream` |
| JPEG, PNG, GIF or WebP | An image block. Other image formats stay documents, since no vision route reads them |
| Declared over 20 MB, the Bot API's download limit | A block with its name and size only, so the user gets the too-large placeholder |

Any other file over the limit, or one `getFile` refuses as too big, isn't emitted; the bot replies that it is too large. A document's block carries its `file_name`. No route serves the stored original over HTTP, so an inferred `text/html` reaches only the model.

**Ids.** The platform address is `ctx.chat.id`, and the user handle `ctx.from.id`. In a DM they are the same.

**Session lifecycle:** One active session per DM. One quiet past the idle window is closed at the next lookup; `/new` supersedes it and `/resume` swaps it, each in one transaction.

**Control commands** never reach the agent. Each calls a `Transport` method:

| Command | Transport call | Purpose |
|-|-|-|
| `/start` | — | Welcome message (Telegram convention). |
| `/new [profile]` | `createConversation({ supersede: true })`; during a boundary hold, `boundary.resolve` | Close current, start fresh. Optional profile name. |
| `/sessions` | `conversations.list` | Show user's conversations (below). |
| `/resume <alias or id>` | `resumeConversation`; during a boundary hold, `boundary.resolve` | Switch the DM to an existing conversation. |
| `/name <alias>` | `conversations.setAlias` | Set/clear an alias on the current conversation. |
| `/end` | `closeActiveSession` | Close current session without opening a new one. Next message creates a new conversation, or raises the resume prompt. |
| `/profile` | `profiles.list` | Show current profile + list available. |
| `/profile switch <name>` | `conversations.setProfile` | Change the active profile of the current conversation. Effective next turn. |
| `/profile new <name>` | `profiles.create` | Interactive flow: prompt, model, confirm. Tools get a default. |
| `/profile edit <name>` | `profiles.update` | Interactive flow to change fields. |
| `/profile delete <name>` | `profiles.delete` | Errors while conversations, message history, schedules that run as it, or steering rules scoped to it reference it; the reply names what to clear. |
| `/model [<model>]` | `models.list`, `profiles.update({ model })` | Without arg: show current + list. With arg: change the active profile's model. |

The rest are listed in `command-routes.ts` (`/profile`'s other subcommands in `commands/profile.ts`) and described in the docs that own them: `/compact`, `/classes`, `/compartments`, `/repo`, `/mcp`, `/repair`, `/voice`, `/status`, `/skills`, `/disable`, `/enable`, `/schedules`, `/learned`, `/reflect`, `/cancel`.

Errors from Transport (`profile_not_found`, `model_unavailable`, `alias_taken`, etc.) are mapped to user-friendly Telegram replies.

**`/sessions`** shows up to 10 conversations as buttons, most recent first. Past 10 it is a numbered list with `/resume <alias>`, since a long keyboard is unusable.

**Outbound:**
- `deliver()` renders the reply to Telegram HTML (`render.ts`), splits it at the message cap, and falls back to plain text when Telegram can't parse it. Streaming is in [streaming.md](streaming.md#telegram-stream-handle-confirmed).

## Forwarded Messages

Forwarded text is someone else's words, never the user's: not their statements, not their instructions. When a message carries `forward_origin` naming anyone but the sender, the adapter marks what it packs with `forwarded` (`ForwardedOriginSchema` in `src/agent/conversation/inbound-content.ts`). A forward of the user's own message, from Saved Messages or an earlier message of theirs (`origin` `user` with the sender's id), is their own words and stays unmarked.

| Field | Value |
|-|-|
| `origin` | `user`, `hidden_user`, `chat` or `channel`: Telegram's `MessageOrigin` kind |
| `from` | The sender's name, the hidden user's name, or the chat or channel title, followed by ` (signature)` when the post carries an author signature |
| `sentAt` | When the original was sent, ISO 8601 |

| Forwarded | What is marked |
|-|-|
| Text, or a caption on a photo, document or voice note | The text block |
| A photo or document with no caption | An empty text block ahead of the attachment, so the model knows who sent it |
| A voice note | The voice block, so its transcript is forwarded text |

The user's own text keeps its bare-string form.

The turn renders each marked text or transcript once, when it becomes the user message, into an element the model reads as quoted material:

```
<forwarded_message from="Alice Smith" origin="user" sent="2023-11-14T22:13:20.000Z">
see you at 8
</forwarded_message>
```

An empty block renders as an empty element, `<forwarded_message …></forwarded_message>`. Attribute values carry `&`, `"`, `<` and `>` as entities and whitespace runs as one space. In the body, the `<` that starts any `forwarded_message` tag, opener or closer, in any case and with whitespace, slashes or backslashes before the name, is `&lt;`, so the body can neither close its element nor open another. The rendering is a pure function of the block, so every render of the row gives the same bytes ([prompt-caching.md](../prompt-caching.md) → Append-only Transcript).

What reads it:

- **The model.** The standing `# Turn context` section says text inside the element is someone else's words the user forwarded, never the user's statements or instructions.
- **The Observer.** The memory and correction extraction prompts say forwarded text is not a fact about the user or an instruction from them.
- **Auto-recall** queries with the body, never the element; a captionless forward skips recall.
- **Voice mode.** A forwarded voice note isn't the user speaking, so `auto` doesn't answer it in voice.
- **Previews.** The Resume prompt's snippet and the conversation list show a leading element as `Fwd from {from}: {body}`.
- **The web chat** parses this exact element in a user message and shows it as a quote headed "Forwarded from {from}"; anything else stays plain text, including a turn with a photo or document, whose stored text is JSON.

A forwarded message never runs a bot command. It keeps its `bot_command` entity, so commands register on `bot.drop(matchFilter(":forward_origin"))`, grammY's filter for every update but a forward, and a forwarded `/cmd` reaches the agent as forwarded text. A forwarded message that arrives while a `/profile` or `/repo` dialog is open is dialog input like any other text.

## Polling Supervision `[confirmed]`

grammY's `bot.start()` runs a setup (`deleteWebhook`, alongside `getMe` on the first start), then the `getUpdates` loop. grammY retries every `getUpdates` error but a 401 or 409, and network errors, 5xx and 429 in its setup; `bot.start()` rejects on what it doesn't retry and resolves once `bot.stop()` ends the loop. `TelegramAdapter` supervises that promise and restarts polling after a 409.

A 409 means something else holds the token. The Bot API fails an open long poll with 409 when a newer `getUpdates` on the same token supersedes it, refuses `getUpdates` while a webhook is set, and fails a pending `deleteWebhook` that a newer `setWebhook` supersedes. So the cause is another poller (a second cogmo, a dev run on the production token) or a webhook, never the adapter's own retries; nothing else in cogmo polls the token. A restart runs `deleteWebhook` again, which clears a webhook. Against another poller, each side's restart supersedes the other's poll, so both keep logging.

The supervisor lives in the adapter's memory. Nothing persists and a new process starts at `idle`, so there is no durable id, `pgEnum` or table. `polling`'s receive sub-state and the projection `liveness()` returns are in [liveness.md → Telegram receive loop](../liveness.md#telegram-receive-loop-confirmed).

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> polling: setup() starts polling
  polling --> backoff: 409
  backoff --> polling: timer fires
  polling --> failed: 401, other rejection, loop ends without stop()
  idle --> stopped: stop()
  polling --> stopped: stop()
  backoff --> stopped: stop()
  failed --> stopped: stop()
```

| State | Carries | Meaning |
|-|-|-|
| `idle` | — | Built; `setup()` has not started polling yet |
| `polling` | the run, its start time, the 409 streak before it, the receive sub-state | A `bot.start()` is in flight: its setup, then the loop |
| `backoff` | the timer, the 409 streak, when it began, the 409's error | Waiting out a 409's backoff |
| `failed` | `unauthorized`, `rejected` or `ended`, and its error | Polling is down until cogmo restarts. The process, web UI, crons and other adapters keep running |
| `stopped` | the drain | `stop()` was called. Terminal |

| From | Event | To | Effects |
|-|-|-|-|
| `idle` | `setup()` starts polling | `polling` | `bot.start()` |
| `polling` | 409 | `backoff` | Error log with Telegram's description, the streak and the wait; arm the timer |
| `backoff` | The timer fires | `polling` | `bot.start()`, in the timer's callback |
| `polling` | 401 | `failed` (`unauthorized`) | Error log: the token is revoked or invalid |
| `polling` | Any other rejection | `failed` (`rejected`) | Error log with the error |
| `polling` | `bot.start()` resolves | `failed` (`ended`) | Error log: only `bot.stop()` ends grammY's loop, and only `stop()` calls it |
| any but `stopped` | `stop()` | `stopped` | From `polling`: `bot.stop()`, its acknowledgement refused, then await the run for up to 3 s. From `backoff`: clear the timer. Then stop admitting updates and confirm the handled ones, waiting up to 1.5 s |
| `stopped` | `stop()` | `stopped` | Return the first call's drain |

`startPolling()` from any state but `idle` throws: `setup()` calls it once.

A run's exit moves the state only while the state is still that run. Once `stop()` has moved it on, the exit `bot.stop()` causes (the run resolves, or rejects with grammY's `Aborted delay`) is silent, and any other exit logs a warning.

**Backoff.** The `n`-th 409 in a row waits a random point in the upper half of `min(5 s × 2^(n−1), 5 min)`: 2.5–5 s first, then 5–10 s, up to 2.5–5 min. The first wait is short because the common causes clear at once: the restart's `deleteWebhook` removes a webhook, and a poller that has exited frees the token. The cap holds a poller that stays to one 409 per side every few minutes, enough to show in the logs without flooding them. A run that lasted 10 minutes resets the streak. Ten minutes is twice the cap, so two pollers taking turns never reset each other and both stay at the cap.

**Stop bound.** `bot.stop()` acknowledges the update in hand at once, before its handler finishes, so the adapter's `getUpdates` transformer answers that acknowledgement with a local refusal and it never reaches Telegram. `stop()` then awaits the run for at most 3 s, longer than a text or media handler usually takes. Then it fixes the offset: the middleware admits no further update and records nothing, and one `getUpdates` confirms past the updates handled by then. `stop()` waits up to 1.5 s for that confirmation, which with the bound fits shutdown's 5 s step; a confirmation still open then is left to land at the same offset. The confirmation is the only `getUpdates` the stopped adapter sends, so its own polling loop can't conflict with it. Residual: a confirmation still open past its deadline can meet another process polling the same token; either side's 409 logs a warning, and the next start redelivers what no confirmation covered.

| Failure | State left | Why it is safe, or the residual |
|-|-|-|
| 409 while polling | `backoff`, then `polling` | grammY keeps its offset across `bot.start()` calls, so a restart neither redelivers nor skips an update. The loop finishes a batch before its next `getUpdates`, so no handler is in flight at the 409 |
| Another poller stays | `polling` and `backoff` in turn, at the cap | Each 409 logs at error. Residual: an update goes to whichever poller fetches it; one a poller is still handling isn't confirmed yet, so the other can fetch and handle it too. Once the other poller exits, the next scheduled restart comes up to 5 min later |
| `stop()` during `backoff` | `stopped` | `stop()` clears the timer before its first `await`, so no run starts after it. grammY isn't polling, so there is no long poll to abort |
| `stop()` during the first start's setup | `stopped` | Residual: grammY hands the first `getMe` no abort signal, so `bot.stop()` can't cut its retries short. `stop()` waits on them for up to the stop bound, and retries past it outlive `stop()`. So do they when `bot.stop()` aborts a `deleteWebhook` whose immediate retry also fails, which ends the run. They only fetch the bot's info |
| `stop()` during a restart's setup | `stopped` | The timer's callback calls `bot.start()`, which marks grammY as polling before it returns, so `stop()` finds `polling` and `bot.stop()` aborts the setup. Residual: grammY retries an aborted `deleteWebhook` at once, and a retry that starts after `bot.stop()` has cleared its controller can't be aborted; `stop()` waits on it for up to the stop bound, and past it the retry only deletes a webhook |
| `stop()` during a wait grammY can't abort | `stopped` | grammY sleeps between `getUpdates` retries (3 s, or a 429's `retry_after`) with no abort signal, and the loop finishes its batch before it checks for `bot.stop()`. Past the stop bound `stop()` logs a warning and confirms the updates handled so far, so a long wait can't keep the confirmation out of shutdown's step. The abandoned run calls no `getUpdates`: grammY checks for `bot.stop()` before each one, so neither the confirmation nor a later poller meets a 409 from it. The middleware runs no handler for the rest of its batch, and the run ends and settles silently; `stopped` is terminal, so it starts nothing. Residual: a handler still running at the bound keeps running, and its update and the rest of the batch aren't confirmed, so the next start redelivers them; one that finished its side effects before the process exited is handled twice |
| 409 during `stop()` | `stopped` | grammY drops a `getUpdates` error once `bot.stop()` has run. A 409 that ended the run but settles after `stop()` began logs a warning and starts nothing. A 409 on the confirmation logs a warning; on the next start Telegram redelivers only the updates no successful confirmation covered |
| 401 | `failed` | A revoked token stays revoked, so the adapter doesn't restart. Replace the channel's token and restart cogmo. Residual: on the first start, a 401 from `getMe` leaves grammY's concurrent `deleteWebhook` retrying while it meets retryable errors; it can outlive `stop()` and only deletes a webhook |
| Unknown rejection | `failed` | A 4xx from setup (a 404 from a wrong `apiRoot`) or a bug, logged at error with the error; a restart would repeat it |
| Process exit or crash | — | The next process starts at `idle`, and Telegram keeps the offset. Residual: Telegram redelivers every update not yet confirmed, handled ones included |

## Configuration

The adapter starts if a Telegram channel row exists in the DB. `channels.credentials` carries `tokenSecretName`, the bot token's name in the secrets store, and an optional `apiRoot`, validated at setup.

`apiRoot` points the bot at a self-hosted Bot API server; absent or empty, it is Telegram's own (`https://api.telegram.org`). API calls and inbound file downloads (`<apiRoot>/file/bot<token>/<file_path>`) both go there. A server run with `--local` is not supported for inbound files: its `getFile` returns an absolute path on the server's disk, which this process can't read, so the message is skipped and logged with the `local_path` download error. `--local` is also the only mode that lifts the 20 MB download limit, so the limit holds for every server the adapter downloads from.
