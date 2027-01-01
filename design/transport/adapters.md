# Adapter Contract `[confirmed]`

The interface between a channel adapter and the transport layer. The first-party adapters (Telegram, Direct, web) use it, and it is meant to be the boundary for third-party plugins.

An adapter does platform IO, and reads and writes conversations through a `Transport` scoped to its channel. That alone would not confine a third-party adapter, since `AdapterDeps` hands every adapter more:

- **`attachments`**: the whole `AttachmentStore`, which can list, read and delete any attachment.
- **`codingProgress`**, whether or not coding is enabled: the writable `CodingStore`, a transaction runner and the progress streams. Only Telegram uses it, to read a task's row.

## Transport

`transport/transport.ts` is the contract. The calls every adapter's flow is made of:

| Call | Does |
|-|-|
| `senders.admits(handle)` | Whether the channel admits a sender, asked before any work ([identity.md](identity.md#allowlist-enforcement-confirmed)) |
| `resolveSession(address)` | The address's active session, or null |
| `createConversation(address, handle, { isPrivate, supersede?, profileId? })` | A new conversation and its session. With `supersede`, over the active session; without it, joins that session if there is one |
| `resumeConversation(address, handle, { alias } \| { conversationId })` | Puts the address on an existing conversation of the user's |
| `emit(sessionId, content, platformTs)` | Stores the message and owes its event. The adapter has normalized it |
| `closeSession(id)`, `closeActiveSession(address)` | Stops delivery there |
| `questions.answer(code, handle)` | Hands a tapped button's code to the feature its prefix names (`agent/question.ts`), which checks who answers and which version. Returns the toast and what becomes of the message: it stays, is replaced, keeps its text and gets a line under it, or gives way to the question asked again in full. A code nothing reads is out of date. A refused tap leaves the buttons to whoever may answer |
| `conversations`, `profiles`, `models` | The admin operations behind `/sessions`, `/name`, `/profile`, `/model` |

Also: uploads, Direct's keyed acceptance, and the `boundary`, `skills`, `skillDrafts`, `scheduling` and `mcp` namespaces, among others.

- **Expected failures are a `Result<T, TransportError>`**, a union of codes the adapter turns into the platform's words. Some methods return a plain value instead (`resolveSession`, the closes, `uploadAttachment`, `models.list`), so read each signature.
- **An adapter never passes a user id.** It passes the platform handle, and the transport resolves it. Profile DTOs carry `userId`, which it reads only to tell the user's own profiles from org ones. Nor does it pass a channel id: that is bound when its `Transport` is built.
- **A control command never calls `emit`.** The adapter handles it with the methods above ([telegram.md](telegram.md) has the table).

A first message:

```
session = transport.resolveSession(address)
if (!session) session = transport.createConversation(address, handle, { isPrivate: true })
transport.emit(session.id, content, platformTs)
```

### Profile admin

| | Org profile (`user_id` null) | User profile |
|-|-|-|
| Seen by | Everyone | Its owner |
| Changed by | The operator, outside `Transport` (the wizard, `cogmo profile`). Here every change is `access_denied` | Its owner |

- **Every change goes through `Transport`**, so ownership and validation have one home. It has no admin bypass.
- **`create`** always sets the caller as owner. **`create`** and **`update`** take only a model that `models.list` returns, or fail `model_unavailable`; `user_selectable` keeps internal models out of the list ([providers.md](../providers.md) → Model policy).
- **`setProfile`** takes effect on the next turn ([overview.md](overview.md#profile-and-model-stamping)). It refuses to take a conversation off a private profile (`private_profile_conversation`), or to give one that holds a restricted class's words to a profile not cleared for it (`restricted_conversation`, [memory.md](../memory.md#beyond-memory-confirmed)).
- **`delete`** fails `profile_in_use` while anything refers to the profile: a conversation, stamped messages, a schedule or live scheduled skill that runs as it, a skill run, a steering rule scoped to it, or a private profile's pending memories. Message and skill-run history pin a profile for good.

<a id="web-ui-delivery-confirmed"></a>

The web UI's delivery, POST in and SSE out, is in [web-ui.md → Chat path](../web-ui.md#chat-path).

## Adapter Interface

```typescript
interface AdapterModule {
  channelType: string;
  setup: (deps: AdapterDeps) => Promise<AdapterSetupResult>;
  renderOutput?: (markdown: string) => RenderedMessage;
}

interface Adapter {
  stop(): Promise<void>;
  liveness(): ChannelLiveness | null; // null: no receive loop of its own (liveness.md)
  // context names the persisted reply; absent for a notice
  deliver(platformAddress: string, content: RenderedMessage | JsonValue, context?: DeliveryContext): Promise<void>;
  sendVoice?(platformAddress: string, audio: OutboundVoice, context?: DeliveryContext): Promise<void>;
  act?(action: ChannelAction): Promise<ChannelActionVerdict<ChannelActionKind>>;
}
```

`StreamingAdapter` has `openStream` in place of `deliver`; a class may implement both ([streaming.md](streaming.md#streaming-adapter)).

The registry reads the channel rows, finds the module with each row's type, resolves its secrets and calls `setup(deps)` (`transport/registry.ts`). The platform connection (polling, webhooks) is the adapter's own.

### Channel actions

An outbound action that is not a reply goes through one optional method on the running adapter and one port, addressed by channel id:

```typescript
// On Adapter and StreamingAdapter
act?(action: ChannelAction): Promise<ChannelActionVerdict<ChannelActionKind>>;

// transport/channel-actions.ts
interface ChannelActions {
  perform<A extends ChannelAction>(
    channelId: string,
    action: A,
  ): Promise<ChannelActionVerdict<A["kind"]> | { kind: "no_channel" }>;
}
```

**Kinds.** Each is a variant of `ChannelActionSchema` (`transport/types.ts`), with its own outcomes:

| Kind | Does | Owner |
|-|-|-|
| `edit_boundary_prompt` | Rewrites a resolved boundary prompt | [sessions.md](sessions.md#prompt-cleanup-on-resolution-confirmed) |
| `post_question` | Asks the owner: the text whole, over several messages if need be, and the buttons under the last, so none is offered under a part. Each later message replies to the first. The web channel takes only one that its conversation's page lists (`listedIn`), which it answers `posted` with no tab open. What it says and its buttons' codes are the asking feature's (`agent/question.ts`). A module that performs it declares `questions`, which `start_pipeline` checks a run's channels against | [pipelines.md](../pipelines.md), [skill-drafts.md](../skill-drafts.md) |
| `post_notice` | Posts a notice of Cogmo's own, whole, as plain text | [mcp.md](../integrations/mcp.md#schema-pins), [pipelines.md](../pipelines.md#safety-proposed) |
| `follow_coding_task` | Subscribes the chat to a task's progress once, and renders its current state | [coding-delegation.md](../coding-delegation.md#telegram-coding-progress) |
| `post_coding_failure` | Posts a coding task's failure | [coding-delegation.md](../coding-delegation.md) |
| `post_skill_deploy_outcome` | Posts how a skill's register ended | [skills-deploy.md](../skills-deploy.md#notifications-and-undo) |
| `post_skill_result` | Posts what a scheduled skill returned. The one kind every channel performs: a message on Telegram, a notice on Direct's feed (`unsupported` for an address that isn't a client's, `post_failed` for a client that is gone or revoked), a history frame to web tabs, `posted` even with none open | [skills-runs.md](../skills-runs.md#scheduled-results-confirmed) |

- **Actions and verdicts are plain data**, so an adapter in another process could take them over RPC. The port parses an action before the adapter sees it.
- **The answer** is `performed` with the kind and its outcome, `unsupported` (also for an adapter with no `act`), or `no_channel` when none runs for the id. An answer for another kind is a bug, and the port throws.
- **A failed action is an outcome, never a throw.** The adapter logs it with ids and `loggableError`, since a channel library's error can hold the message. The edit of a resolved boundary prompt logs the raw error; the only text it sends is the prompt's fixed outcome.
- **`performOnSessions`** acts on every active session of a conversation at once, so a send that hangs holds up no other chat. The changed tools' notice, a question, the coding failure, the deploy outcome, the scheduled result and the auto-register's rejection use it; the coding progress takes its sessions in turn.
- **A new kind** adds a variant, its outcomes, and each adapter's handling. A function that acts on a channel depends on `ChannelActions` alone.

## Response Rendering `[confirmed]`

The model writes **standard markdown**, and the adapter converts it. Models are fluent in markdown and drift when asked for Telegram HTML or MarkdownV2; a parser is deterministic; and one reply can go to several channels, each with its own rendering.

### Channel-specific instructions

"Avoid tables on Telegram" is a steering rule like any other, not a field on the adapter. A rule's nullable `profile_id` and `channel_type` say where it applies, null meaning everywhere.

- **Every channel's rules render**, each labelled with its channel, and the turn context names the channels the reply can reach. So a conversation open on two channels needs no second prompt ([prompt-caching.md](../prompt-caching.md#system-prompt-snapshot-confirmed)).
- **Setup seeds each channel's defaults** with `source = 'seed'`. They render last, so an instruction or a learned rule outranks them ([evolution.md](../evolution.md) → Explicit Instructions → Precedence), and the Observer and consolidation leave them alone.

A `channels.prompt_guidance` column or a string in the adapter module would split one kind of instruction over two places, and neither could evolve.

### Output rendering

`renderOutput(markdown)` is a pure function to `RenderedMessage` (text, parse mode, images, documents), which the `DeliveryRouter` calls just before a batch send. Telegram has one; without it the markdown goes out as it is. A stream renders its own chunks.

**Telegram:** `marked`, then a post-processor to Telegram's HTML subset: tables become `<pre>`, `>` becomes `<blockquote>`, unsupported tags go, and an emoji beside bold text is kept from breaking it. A stream splits the markdown before it renders; a batch send splits the rendered HTML at the message cap. If Telegram can't parse the HTML, the same text goes as plain.

**Rejected:** a rich message model (Bot Framework activities, Adaptive Cards, Botpress content types) is more than one user needs. If charts or interactive views are ever needed, a renderer that returns a URL works in any channel.

## Trust Boundary

An untrusted or compromised adapter could write any message on a session it can reach, find active sessions, read every reply it delivers, and change profiles and their models.

**Today every adapter is first-party and trusted.** It may call any `Transport` method; there is no ACL per adapter.

**For third-party adapters** `[proposed]`: wrap each one's `Transport` in a permission policy, such as "cannot create profiles" (`todo.md`; it would answer `operation_not_permitted`). End-to-end encryption between the user's device and the agent would make an adapter a blind pipe that can neither read nor forge.
