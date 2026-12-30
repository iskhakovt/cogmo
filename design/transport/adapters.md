# Adapter Contract `[confirmed]`

The interface between channel adapters and the transport layer. First-party adapters (Telegram, Direct) use the same contract — designed for future third-party plugins.

## Overview

An adapter handles platform-specific IO. It receives a `Transport` scoped to its channel and works through it and the narrow deps in `AdapterDeps`. It holds no store, with one exception: Telegram reads a coding task's row through `codingProgress`.

This boundary also enables future permission tuning — e.g. restricting a third-party adapter from creating `receive: "all"` sessions or accessing certain profiles.

## Transport

An excerpt: `transport/transport.ts` has the rest (uploads, keyed acceptance, and the `boundary`, `coding`, `pipelines`, `skills`, `scheduling` and `mcp` namespaces). Return types are shown as `Promise<T>` for readability. Actual return semantics vary by method:

- **Result-based** (`Promise<Result<T, TransportError>>`): `createConversation`, `resumeConversation`, `emit`, and all admin mutators (`conversations.{list, getCurrent, setAlias, setProfile}`, `profiles.{list, create, update, delete}`).
- **Raw values** (no Result wrapper): `senders.admits` (`boolean`), `resolveSession` (`Session | null`), `closeSession` and `closeActiveSession` (their outcomes), `uploadAttachment` (`string`), `models.list` (`string[]`).

Adapter authors should not assume uniform Result behavior — check the interface for each method.

```typescript
interface Transport {
  // Admission (hot path) — asked before any work for an inbound update
  senders: { admits(platformUserHandle: string): Promise<boolean> };

  // Sessions (hot path — top-level)
  resolveSession(platformAddress: string): Promise<Session | null>;
  createConversation(platformAddress: string, platformUserHandle: string, opts: {
    isPrivate: boolean;
    supersede?: boolean;       // open a fresh conversation over the address's active session; without it, join that session
    profileId?: string;        // with supersede only
  }): Promise<Session>;
  resumeConversation(
    platformAddress: string,
    platformUserHandle: string,
    target: { alias: string } | { conversationId: string },
  ): Promise<Session>;  // rejects if !isPrivate or user mismatch
  closeSession(sessionId: string): Promise<CloseSessionOutcome>;
  closeActiveSession(platformAddress: string): Promise<CloseActiveSessionOutcome>;

  // Inbound (hot path — top-level)
  emit(sessionId: string, content: InboundContent, platformTs: Date): Promise<{ inboundMessageId: string }>;

  // Conversations (admin) — every mutator takes platformUserHandle for ACL
  conversations: {
    list(platformUserHandle: string): Promise<ConversationSummary[]>;
    getCurrent(platformUserHandle: string, platformAddress: string): Promise<CurrentConversation | null>;  // session + profile snapshot
    setAlias(platformUserHandle: string, conversationId: string, alias: string | null): Promise<void>;
    setProfile(platformUserHandle: string, conversationId: string, profileId: string): Promise<void>;     // takes effect next turn
  };

  // Profiles (admin)
  profiles: {
    list(platformUserHandle: string): Promise<Profile[]>;          // returns org profiles + caller's user profiles
    create(platformUserHandle: string, input: ProfileInput): Promise<Profile>;  // user_id = caller
    update(platformUserHandle: string, profileId: string, changes: Partial<ProfileInput>): Promise<Profile>;  // rejects if profile.user_id !== caller (incl. org profiles)
    delete(platformUserHandle: string, profileId: string): Promise<void>;  // rejects if profile.user_id !== caller, or if conversations/messages reference it
  };

  // Models (read-only — discovery for /model command)
  models: { list(): Promise<string[]> };  // SELECT DISTINCT model FROM model_providers WHERE user_selectable = true
}

interface ConversationSummary {
  id: string;
  profileName: string;
  alias: string | null;
  lastMessagePreview: string;
  lastMessageAt: Date;
}

interface CurrentConversation {
  conversationId: string;
  profileId: string;
  profileName: string;
  model: string;
}

interface ProfileInput {
  name: string;
  basePrompt: string;
  model: string;             // must exist in model_providers with user_selectable = true (else model_unavailable)
  toolSet: string[];
}
```

```typescript
type TransportError =
  | { code: "identity_rejected" }
  | { code: "conversation_not_found" }
  | { code: "profile_not_found" }
  | { code: "profile_in_use" }            // delete blocked: conversations, messages, schedules, skill runs or steering rules reference it
  | { code: "profile_name_taken" }
  | { code: "model_unavailable"; model: string }  // no user-selectable model_providers row
  | { code: "alias_taken" }
  | { code: "operation_not_permitted" }   // ACL — see Trust Boundary
  | { code: "access_denied"; reason: string };
// and session_not_found, session_closed (emit), private_profile_conversation (setProfile), and each namespace's own
```

The adapter maps errors to platform-appropriate responses ("No conversation named 'work'", etc.).

`channelId` is not a parameter — it's baked into the context when the runtime creates it for the adapter.

Identity resolution is internal — the adapter passes `platformUserHandle`, the transport resolves it based on the channel's identity mode (`fixed`, `mapped`, `create`). The adapter never passes a user id or touches `user_identities`. Profile DTOs carry `userId`, which it reads only to tell the user's own profiles from org ones.

## Operations

### Admission

- `senders.admits` — whether the channel admits a sender at all, asked before any work for an inbound update by an adapter whose channel can be `mapped` ([identity.md](identity.md) → Allowlist enforcement).

### Session management

- `resolveSession` — find the active session for a platform address
- `createConversation` — resolve identity, create conversation, insert session row. Rejects if identity resolution fails (e.g. `mapped` mode, unknown handle).
- `resumeConversation` — link a platform address to an existing conversation by alias or conversationId. Rejects if the conversation is non-private or the user doesn't own it. Used by `/resume` (alias) and Web UI sidebar (conversationId).
- `closeSession` — set `status = 'closed'`, stops delivery.
- `closeActiveSession` — the same for the address's active session. Used by `/end`.

A session's `receive` mode is the channel's, set when its transport is built: `all` for the web UI, `routed` elsewhere.

### Conversation admin

- `conversations.list` — list user's conversations (scoped by adapter permissions). Returns alias, profile name, last-message preview.
- `conversations.setAlias` — set or clear a human-readable alias (unique per user). Aliases are user-supplied; auto-naming is a future enhancement (see todo).
- `conversations.setProfile` — switch the active profile. Takes effect on the *next* turn; in-flight turns finish on the old profile. See [overview.md](overview.md) → Profile and Model Stamping.

### Profile admin

Profiles have two scopes:

- **Org profiles** (`profiles.user_id IS NULL`) — managed out-of-band (the wizard, `cogmo profile`). Visible to all users via `list`/`switch`, but `update`/`delete` always reject with `access_denied` from Transport. Use case: shared "default", "compliance-bot", anything an admin wants centrally curated and centrally evolved.
- **User profiles** (`profiles.user_id = <userId>`) — owned by one user. That user can update/delete; other users cannot see or touch them.

Methods:

- `profiles.list` — returns the union of (a) all org profiles and (b) caller's user profiles. Other users' profiles are never visible.
- `profiles.create` — always sets `user_id = caller`. Org profiles cannot be created via Transport.
- `profiles.update` — caller must own the profile (`profile.user_id = caller.userId`). Org profiles always reject with `access_denied`. Validates `model` against `model_providers` (`user_selectable = true` only — see [providers.md](../providers.md)) and unique `(user_id, name)`.
- `profiles.delete` — caller must own the profile. Rejects with `profile_in_use` while a conversation, stamped message history, a schedule that runs as it (`scheduled_tasks`, a live scheduled skill), a skill run that ran as it or a steering rule scoped to it references it, or while a private profile has pending memories; callers migrate conversations (via `conversations.setProfile`) and remove or disable the schedules first. Message history and skill run history pin a profile for good.

Adapters never touch store rows directly. All profile mutations go through Transport so the ownership check and validation live in one place. There is no admin bypass in Transport — admin ops happen out-of-band.

### Model discovery

`models.list` returns user-selectable models only (`SELECT DISTINCT model FROM model_providers WHERE user_selectable = true`). Used by the `/model` command in interactive adapters. Models not returned by `list()` will fail `profiles.update({ model })` with `model_unavailable`. The `user_selectable` flag (see [providers.md](../providers.md) → Model policy) lets admins keep internal-only models (cheap summarization, experimental) out of the user-facing picker.

### Inbound

`emit` persists an `inbound_messages` row and owes its `inbound/arrived` in the same transaction; the relay publishes it ([owed-events.md](../owed-events.md)). The adapter normalizes platform input (strip @mentions, resolve refs, convert entities) before calling emit.

Control commands (`/new`, `/resume`, `/sessions`, `/name`, `/profile`, `/model`, `/start`) are handled by the adapter using the session/conversation/profile methods directly — they never call `emit`. See [telegram.md](telegram.md) for the canonical command table.

### Outbound

A turn streams to an adapter that implements `StreamingAdapter`, then sends each target session what its stream didn't cover: the `deliverToSession` activity calls `DeliveryRouter.sendToSession`, which renders the part and calls `adapter.deliver()` (or `sendVoice()`) with the session's `platformAddress` ([streaming.md](streaming.md)). The adapter implements the platform-specific sending (Telegram `sendMessage`, Slack `postMessage`, etc.). A session whose chat the user has left is refused before the adapter is called, and its delivery row is settled as skipped.

## Adapter Flows

**First message (DM-style):**
```
session = transport.resolveSession(address)
if (!session) session = transport.createConversation(address, userHandle, { isPrivate: true })
transport.emit(session.id, content)
```

**`/new` command:**
```
session = transport.createConversation(address, userHandle, { isPrivate: true, supersede: true })
// respond with confirmation
```

**`/new coder` (with profile):**
```typescript
session = transport.createConversation(address, userHandle, { isPrivate: true, supersede: true, profileId })
```

**`/profile list`:**
```typescript
profiles = transport.profiles.list(userHandle)
// render profile list in platform-native UI
```

**`/profile switch coder` (mid-conversation):**
```typescript
transport.conversations.setProfile(userHandle, currentSession.conversationId, coderProfileId)
// confirmation — next turn uses the new profile
```

**`/profile new <name>` (create — always user-owned):**
```typescript
profile = transport.profiles.create(userHandle, { name, basePrompt, model, toolSet: [...] })
// adapter-specific flow collects basePrompt/model interactively
```

**`/model <model>` (change active profile's model):**
```typescript
models = transport.models.list()                                                  // user-selectable only
transport.profiles.update(userHandle, currentProfile.id, { model: chosen })       // rejects access_denied if currentProfile is org-owned
```

**`/name <alias>`:**
```typescript
transport.conversations.setAlias(userHandle, currentSession.conversationId, alias)
```

**`/resume work` (alias):**
```typescript
// resumeConversation closes any existing session on the address and opens a new one atomically
session = transport.resumeConversation(address, userHandle, { alias: "work" })
```

**Web UI — view conversation:**
```typescript
session = transport.resumeConversation(tabId, userHandle, { conversationId })
// when the stream disconnects:
transport.closeSession(session.id)
```

## Web UI Delivery `[confirmed]`

SSE + POST — industry standard for AI chat apps (ChatGPT, Claude web, Vercel AI SDK). POST for inbound (calls `transport.emit()`), SSE for outbound (stream events). Consider WebSocket if bidirectional needs emerge (streaming tokens, typing indicators).

The turn's activities and the SSE handler share the process: the `WebUiAdapter` is a `StreamingAdapter` that writes each stream event to the open responses it holds in memory ([web-ui.md](../web-ui.md)). Zero additional infra.

Frames carry no event id, and the replay of missed events from the DB is not built: a tab that lost its stream mid-turn is told once the reply is stored, and reads it from history ([web-ui.md → Chat path](../web-ui.md#chat-path)).

Evaluated alternatives: WebSocket (viable, may upgrade later), MQTT (overkill — pub/sub without an audience), WebTransport (no Node.js ecosystem).

## Adapter Interface

```typescript
// Instance: running adapter, batch delivery
interface Adapter {
  stop(): Promise<void>;
  liveness(): ChannelLiveness | null; // null: no receive loop of its own (liveness.md)
  // context names the persisted reply; absent for a notice
  deliver(platformAddress: string, content: RenderedMessage | JsonValue, context?: DeliveryContext): Promise<void>;
  sendVoice?(platformAddress: string, audio: OutboundVoice, context?: DeliveryContext): Promise<void>;
  act?(action: ChannelAction): Promise<ChannelActionVerdict<ChannelActionKind>>; // Channel actions, below
}
```

`StreamingAdapter` replaces `deliver` with `openStream`; an adapter may implement both ([streaming.md → Streaming Adapter](streaming.md#streaming-adapter)).

The runtime reads channel rows from the DB, creates a scoped `Transport` per channel, finds the `AdapterModule` with the channel's type and calls its `setup(deps)` (`transport/registry.ts`). The `DeliveryRouter` calls the running adapters directly ([streaming.md](streaming.md)).

Adapters manage their own platform connection (polling, webhooks, WebSocket) — this is internal to `setup()`.

### Channel actions

An outbound action on a channel that is not a reply — rewriting a resolved boundary prompt ([sessions.md](sessions.md) → Prompt cleanup on resolution), posting a parked pipeline gate's keyboard ([pipelines.md](../pipelines.md) → Execution Model), following a coding task's progress ([coding-delegation.md](../coding-delegation.md#telegram-coding-progress)), posting a coding task's failure ([coding-delegation.md](../coding-delegation.md#skills-repo-pre-submit-proposed) → Announcing), posting how a skill's register ended ([skills.md](../skills.md#notifications-and-undo) → Notifications and undo), asking a skill draft's owner to decide ([skill-drafts.md](../skill-drafts.md)), posting what a scheduled skill returned ([skills.md](../skills.md#scheduled-results-confirmed)) — goes through one optional method on the running adapter and one port in transport:

```typescript
// transport/types.ts: each kind of action's own outcomes
interface ChannelActionOutcomes {
  edit_boundary_prompt: "edited" | "edit_failed";
  post_pipeline_gate: "posted" | "post_failed";
  follow_coding_task: "following" | "follow_failed";
  post_coding_failure: "posted" | "post_failed";
  post_skill_deploy_outcome: "posted" | "post_failed";
  post_skill_draft_card: "posted" | "post_failed";
  post_skill_result: "posted" | "post_failed";
}
type Performed = {
  [K in ChannelActionKind]: { kind: "performed"; action: K; outcome: ChannelActionOutcomes[K] };
};
type ChannelActionVerdict<K extends ChannelActionKind> = Performed[K] | { kind: "unsupported" };

// On Adapter and StreamingAdapter, beside sendVoice?
act?(action: ChannelAction): Promise<ChannelActionVerdict<ChannelActionKind>>;

// transport/channel-actions.ts: addressed by channel id
interface ChannelActions {
  perform<A extends ChannelAction>(
    channelId: string,
    action: A,
  ): Promise<ChannelActionVerdict<A["kind"]> | { kind: "no_channel" }>;
}
```

`ChannelAction` is a closed discriminated union with a Zod schema (`ChannelActionSchema`, `transport/types.ts`), one variant per kind of action: `edit_boundary_prompt` (`boundaryId`, `platformAddress`, `promptMessageId`, `reason`), `post_pipeline_gate` (`platformAddress`, `runId`, `gateKey`, `pipelineName`, `stageId`, `prompt`, `timeoutMs`), `[confirmed]` `follow_coding_task` (`platformAddress`, `taskId`), which subscribes the chat to the task's progress once and renders the task's current state from its row, `post_coding_failure` (`platformAddress`, `taskId`, `reason`, `detail`, `branch`; a null `detail` is a row that holds none, a null `branch` a task that never pushed one), `post_skill_deploy_outcome` (`platformAddress`, `outcome`: a `live` or `pending_approval` deploy with its ids, name, tier, sha and facts, or a `rejected` register with its task's id, name, sha and errors), `post_skill_draft_card` (`platformAddress`, `draftId`, `parkSeq`, `skillName`, `card`: the `spec` to approve with its permissions, or why the draft is `stuck` with its findings, its task's failure and whether Retry can help), and `post_skill_result` (`platformAddress`, `messageId`, `conversationId`, `text`), the one every channel performs: Telegram as a plain message, Direct as a notice in the client's feed, the Web UI as a `history-changed` or `moved` frame, `posted` with no tab open too, since history lists it. An adapter module that performs `post_pipeline_gate` declares `pipelineGates`, which `start_pipeline` checks a run's channels against. Actions and verdicts are plain data, so an adapter in another process can take them over RPC. An adapter answers `performed` with the action's kind and that kind's outcome, or `unsupported`, which is also what the port returns for an adapter without `act`; a caller of `perform` gets the outcomes of the kind it sent. The port looks the channel up among the adapters `startChannels` started, returns `no_channel` when none runs for the id, parses the action before the adapter sees it, and throws when an adapter answers for another kind, a bug in that adapter. A failed action is an outcome the adapter logs, never a throw; a failed send's log line holds ids and `loggableError` (`util/loggable-error.ts`), since a channel library's error holds the message.

`performOnSessions` (`transport/perform-on-sessions.ts`) performs an action on every active session of a conversation at once, so a send that hangs holds up no other chat, and returns each session's `{ channelId, result }`. The coding failure notice, the deploy outcome, the scheduled skill's result and the auto-register's rejection go through it. The gate prompt and the coding progress take their sessions in turn.

A Temporal function that acts on a channel depends on `ChannelActions` alone, and a new kind of action adds a variant, its entry in `ChannelActionOutcomes`, and each adapter's handling in `act`.

## Response Rendering `[confirmed]`

Two layers: the LLM writes **canonical markdown**; adapters transform its output for the wire. The model never learns platform-specific syntax — it stays in its strongest domain (standard markdown), and the adapter does the mechanical conversion.

### Channel-specific instructions

All behavioral instructions — global, profile-scoped, and channel-scoped — live in the `steering_rules` table. This includes channel-specific guidance like "avoid tables on Telegram" and "prefer concise replies." No separate prompt field on the adapter; no code-level guidance strings.

A rule's nullable `profile_id` and `channel_type` say where it applies:

| `profile_id` | `channel_type` | Applies to |
|---|---|---|
| null | null | everywhere |
| set | null | one profile, all channels |
| null | set | all profiles, one channel |
| set | set | one profile on one channel |

Prompt assembly reads the live rules visible to the user and the profile. Every channel's rules render, each labelled with its channel, and the turn context names the channel types the reply can reach ([prompt-caching.md](../prompt-caching.md#system-prompt-snapshot-confirmed) → System Prompt Snapshot).

Default channel rules are seeded when a channel is configured (setup wizard, same pattern as profile seeding), with `source = 'seed'`. They render last in `# Rules`, under Channel defaults, so a user's instruction or learned rule outranks them ([evolution.md](../evolution.md) → Explicit Instructions → Precedence); the Observer and consolidation leave them alone.

### Output rendering (format-level)

An adapter may implement `renderOutput(markdown) → RenderedMessage`, a pure function from canonical markdown to channel-ready content, which the `DeliveryRouter` calls just before a batch send; Telegram does. Its stream renders its own chunks. This is mechanical conversion, not behavioral — it lives on the adapter, not in steering rules.

```typescript
interface AdapterModule {
  channelType: string;
  setup: (deps: AdapterDeps) => Promise<AdapterSetupResult>;
  renderOutput?: (markdown: string) => RenderedMessage;
}

interface RenderedMessage {
  text: string;
  parseMode?: "HTML" | "MarkdownV2" | undefined;
  // and the images and documents to send with it
}
```

Each adapter picks the rendering path that suits its platform:

- **Telegram**: `marked` (GFM → HTML) + custom post-processor → Telegram HTML subset, `parseMode: "HTML"`. Post-processor handles: table → `<pre>` wrapping, emoji+bold adjacency fix, `<blockquote>` for `>` blocks, stripping unsupported tags. Streaming sends plain; final edit re-sends with formatting. On Telegram 400 *"can't parse entities"*, retry the same edit with plain text. A stream splits the markdown before it renders; a batch send splits the rendered HTML at the message cap. Informed by OpenClaw's production issues: server-side table conversion, emoji preprocessing, native blockquote tags.
- **Direct** (console/tests): identity — `{ text: markdown }`.
- **Slack** (future): `marked` HTML as starting point, different post-processor.
- **Discord** (future): native markdown, split at 2000 chars.

### Cross-channel conversations

A conversation can have sessions on multiple channels simultaneously (e.g., Telegram DM + web UI). Two implications:

1. **Output** — `DeliveryRouter` calls each adapter's `renderOutput` per session. Same canonical markdown, different renders per channel. No special logic needed in the orchestrator.
2. **Prompt** — The turn context lists every active channel type, and a labelled rule applies when its channel is among them ([Channel-specific instructions](#channel-specific-instructions)).

### Why this design

- **LLMs are fluent in standard markdown** — millions of training tokens. They drift off HTML or MarkdownV2 and emit unsupported constructs. Keep the model in its strongest domain.
- **Conversion is deterministic** — parsers don't hallucinate; prompts do.
- **Decoupling** — the model writes one reply whatever the channels, though its turn context names them. Fan-out to multiple channels requires zero change at the model layer.
- **Single evolution surface** — all behavioral instructions (global, profile-scoped, channel-scoped) live in `steering_rules`. One table, one graduation/consolidation lifecycle. No parallel override machinery.

**Researched alternatives considered and rejected:**
- MS Bot Framework `Activity` model — too heavy for our needs
- Adaptive Cards (semantic JSON UI), Botpress content types — overkill
- Letting the LLM emit platform-specific formatting (HTML / MarkdownV2 / Block Kit directly) — model drifts to unsupported constructs, output tokens wasted, couples model layer to transport
- `channels.prompt_guidance` DB column — requires inventing a merge rule (replace vs append vs template) and stores evolving and static guidance in parallel surfaces. Steering rules already do the evolving-preferences job.
- `AdapterModule.promptGuidance` code string — static, can't evolve without code deploy, splits behavioral instructions across code and DB

**Industry consensus:** Letta, OpenClaw, Dust, Vercel AI SDK, LangChain all follow the same pattern — agent outputs markdown, adapters render. If rich rendering is ever needed (charts, interactive views), a standalone artifact renderer returns a URL that works in any channel.

## Full Picture

```
Platform → Adapter → Transport → Transport Layer
DeliveryRouter → Adapter → Platform
```

Inbound: adapter calls `transport.emit()` (push). Outbound: the turn's activities call the adapter through the `DeliveryRouter`.

## Trust Boundary

The adapter is a trust boundary. An untrusted or compromised adapter could:

- Fabricate content via `emit()` on any session it has access to
- Discover active sessions via `resolveSession()`
- Read the content of the responses it delivers
- Mutate profiles via `profiles.{create, update, delete}` — including changing the active model

**v0 policy:** all first-party adapters (Telegram, Direct, Web UI) are trusted and may call any Transport method. There is no per-adapter ACL today. Only `coding.approvePlan` returns `operation_not_permitted`, for a task with no conversation; an ACL would use it too.

**Future:** for third-party plugins, the Transport will be wrapped per-adapter with a permission policy (e.g., "this adapter cannot create profiles" or "this adapter cannot create `receive: all` sessions"). Also consider E2E encryption between the user's device and the agent, making the adapter a blind pipe that routes encrypted content without being able to read or forge it.
