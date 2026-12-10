# Debounce & Message Batching `[confirmed]`

## Problem

User sends rapid messages: "hey" / "can you check" / "my calendar". Without debounce, each triggers a separate agent response — first two are useless, third is the only one that matters. Bad UX, wasted cost.

## Design

The debounce router is a debounce window per conversation on the flow layer ([orchestration-temporal.md → Debounce window](../orchestration-temporal.md#debounce-window)), over `inbound/arrived`, with no order: an inbound's UUIDv7 is allocated before its row commits, so an arrival with a lower id than the last fire's can be the only one owed a wake. Every arrival restarts the window, whatever its id. Once the conversation has been quiet for the period, or the ceiling has passed since the window's first arrival, the window starts one `debounceRouterWorkflow` run with its last arrival, and the run emits `inbound/ready` to the orchestrator (`handle-message`). The adapter only says "message arrived"; the window decides when the turn starts.

```typescript
defineFunction({
  id: "debounce-router",
  trigger: "inbound/arrived",
  workflowType: "debounceRouterWorkflow",
  debounce: {
    key: (data) => data.conversationId,
    periodMs, // and timeoutMs: from DebounceConfig, below
    timeoutMs,
  },
});
```

| Unit | Id |
|-|-|
| The window | `debounce:debounce-router:<conversationId>` |
| A run | `debounce-router:<window's first run id>:<n>`, the window's `n`th fire, started `REJECT_DUPLICATE` |
| Its wake | `inbound/ready`, `origin: window`, id `<run id>:emit-ready` |

The run reads its trigger in the `newestInboundTrigger` activity ([The window's trigger](#the-windows-trigger)), then emits through the `emit` activity, which publishes to both engines. Its history holds ids only.

### Events

| Event | Payload | Emitted by | Consumed by |
|-|-|-|-|
| `inbound/arrived` | conversationId, inboundMessageId; id `inbound-arrived-<inboundMessageId>` | The inbound edge and a scheduled fire, owed in the committing transaction ([owed-events.md](../owed-events.md)) | The debounce router's window; the idle timer's cancel |
| `inbound/ready` | conversationId, triggerInboundId (nullable), origin (`window`, `settlement`; absent reads as `window`), turnId (a settlement wake's) | The router's run; a turn's Complete (settlement wake, [turn-batching.md](../turn-batching.md#admission)) | handle-message |
| `response/ready` | conversationId, messageId | orchestrator | the idle timer, the pipeline stage runner |

### Debounce Config

Org-level setting from the environment (`DEBOUNCE_IDLE_SECONDS`, `DEBOUNCE_MAXWAIT_SECONDS`), read at boot. A window carries the timing it started with, so a change applies from the next window.

```typescript
interface DebounceConfig {
  idleTimeoutMs: number; // resets on each message — "user stopped typing"; 0 for none
  maxWaitMs: number;     // from the burst's first message — "don't wait forever"; 0 for none
}
```

| idleTimeout | maxWait | Window | Behavior |
|-|-|-|-|
| set | set | Period the smaller of the two, ceiling `maxWait` | Fire on whichever comes first |
| set | 0 | Period `idleTimeout`, no ceiling | Pure debounce, could wait indefinitely |
| 0 | set | Period and ceiling `maxWait` | Fires `maxWait` after the burst's first message |
| 0 | 0 | Period 1 ms, no ceiling | No debounce: fires right after each arrival |

Any period is honoured, sub-second ones included.

What happens to a message that arrives while a turn runs is the busy policy, `TURN_BUSY_POLICY` ([turn-batching.md → Busy policy](../turn-batching.md#busy-policy)): `queue`, the default and the only value before plan slice 6. Boot refuses a set `DEBOUNCE_RESUME_POLICY`, naming each old value's replacement.

### handle-message (orchestrator)

This single function runs a turn end to end: admit a batch, run the agent, persist the response, emit delivery events. All within `conversationTurnConcurrency` — a limit of 1 on an env-scoped key per conversation, shared with `pipeline-stage-runner` — so one turn, chat batch or pipeline stage, runs at a time per conversation and no two of its steps run in parallel. Ordering is best-effort by run age: a step retried after an error can run between two steps of a younger turn (see `src/inngest/concurrency.ts`).

Admission decides in one transaction whether the wake opens a turn and which pending rows it claims, with explicit outcomes: `admitted`, `none` (nothing the wake may admit is pending), `deferred` (a turn is open and takes the rows for its settlement wake) and `cooldown`. Membership is explicit: the turn's `turns` row names its rows, so a row is answered once whatever order ids commit in ([turn-batching.md → Admission](../turn-batching.md#admission)). Nothing runs after the reply for messages that arrived during the turn: their own wakes, queued behind the turn or woken by its Complete, admit them.

#### The window's trigger

A window hands its run the last arrival to land, which may be a late one: the owed-event relay retries a failed publish after newer rows for the conversation are published ([owed-events.md](../owed-events.md#relay-confirmed)), and a lower id can commit after a higher one. So the run wakes with the conversation's newest committed inbound, not the arrival it was handed: `newestInboundTrigger` reads it (`TransportStore.getNewestInboundId`, `pipeline` inbounds excluded) and returns the greater of it and the arrival's id. The cooldown notice reads the trigger, so the read also keeps a late arrival from deciding whether a wake sends one.

```
t=0   msg1 committed; its inbound/arrived fails and is owed
t=1   msg2 → window → inbound/ready(msg2) → turn claims msg1 + msg2
t=10  msg3 → inbound/arrived → window opens
t=11  relay publishes msg1's inbound/arrived → window restarts
t=15  window fires with msg1's arrival → inbound/ready(msg3) → turn claims msg3
t=20  relay publishes msg1's arrival again → new window → fires with newest inbound msg3 → none
```

A late arrival relayed into a window with no newer message is a late turn for its own inbound if that inbound is still `pending`.

The read's result is recorded in the run's history, so a retried run emits the trigger it returned. A read re-run before Temporal recorded it may return a newer id; only the emit after the recorded read is sent. A retried emit re-sends the same event id, and admission absorbs a duplicate delivery: the rows it would take are claimed.

Residuals:

- A window that fires as a newer inbound N commits, before N's own arrival is routed, runs N's turn then, and N's own wake finds nothing. A row with a lower id that commits after that admission stays `pending` until its own arrival, which restarts the window, or, when it lands while the window hands its run on, opens the next window: either way a later fire's wake admits it.
- Under cooldown, that window and N's own each send a cooldown notice when a `user` row triggered them, as any two windows do while the rows stay `pending` ([agent-resilience.md](../agent-resilience.md#in-cooldown-reply-confirmed)).

#### Failure modes

The window's own are in [orchestration-temporal.md → Debounce window](../orchestration-temporal.md#debounce-window).

| Crash or race | State left | Why it is safe, or the residual |
|-|-|-|
| The run dies before its trigger read is recorded | Run open | The activity retries on a worker; the read is a read. |
| The trigger read fails all 5 attempts (30 s each) | Run failed, no wake; rows `pending` | Residual: the run is unlaned, so nothing reports it; the rows wait for the conversation's next arrival. |
| The emit commits and Temporal doesn't record it | Run open | The retry publishes the same event id, which Inngest drops within its 24 h dedup window; past it, admission absorbs the second wake. |
| An arrival delivered again after its window fired | A second window, or the next fire of the open one | Residual: a run of its own, so one extra wake per redelivered arrival. It ends `none` when nothing is `pending`, `deferred` to an open turn, an early admission of rows already waiting for their own window, or, under cooldown, one repeated notice when a `user` row is the trigger. Batched with a late lower-id arrival in one relay pass, the fire's wake admits the late row. |
| An arrival while a run is starting, whatever its id | The window `firing`, the arrival held | The window fires again with it, under the next run name ([orchestration-temporal.md → Debounce window](../orchestration-temporal.md#debounce-window)). |
| A run in flight across a deploy | Run open | The new build replays its history: a release that changes the commands `debounceRouterWorkflow` issues, or their order, puts the change behind `patched()` ([temporal.md](../../.agents/rules/temporal.md) → Versioning). The run carries ids only, so its arguments stay valid. |
| Two runs for one conversation at once (a successor fire, or a second window) | Two `inbound/ready` | Admission serialises them on the conversation write: the first admits the pending rows; the second is `none` when nothing is left, `deferred` to the open turn for rows that committed since, or a second `cooldown`, with its own notice when a `user` row triggered it. |

### Adapter: Event Emission

The adapter persists the inbound and owes its `inbound/arrived` in the same transaction; the relay publishes it through the publisher, which reaches the window ([owed-events.md](../owed-events.md)):

```typescript
await owedEvents.record(tx, [
  buildInboundArrivedEvent({ conversationId, inboundMessageId: inbound.id }),
]);
```

## Flow Examples

### Rapid messages, the period passes first

```
t=0  msg1 → inbound/arrived → window opens: quiet deadline t=3, ceiling t=30
t=1  msg2 → inbound/arrived → window: newest msg2, deadline t=4
t=2  msg3 → inbound/arrived → window: newest msg3, deadline t=5
t=5  window fires → run → inbound/ready(trigger=msg3)
     → orchestrator: admits msg1+2+3
```

### User keeps typing past maxWait

```
idle 3 s, maxWait 10 s; a message every 2 s
t=0   msg1 → window opens: deadline t=3, ceiling t=10
t=2   msg2 → deadline t=5
t=4   msg3 → deadline t=7
t=6   msg4 → deadline t=9
t=8   msg5 → deadline t=11, past the ceiling
t=10  window fires at the ceiling → inbound/ready(trigger=msg5)
      → orchestrator: admits msg1..msg5
t=10  msg6 → a new window
```

### Messages during processing

```
t=0   msg1 → window fires at t=3
t=3   inbound/ready(msg1) → orchestrator starts, turn T1 claims msg1
t=5   msg2 → new window → fires at t=8
t=8   inbound/ready(msg2) → QUEUED (concurrency lock)
t=30  T1 completes → lock releases → queued inbound/ready(msg2) fires
      → admits msg2
```

A wake that reaches admission while T1 is open (the concurrency key is best-effort) Defers msg2 to T1, and T1's Complete records the settlement wake that admits it. [turn-batching.md → Messages that arrive while a turn runs](../turn-batching.md#messages-that-arrive-while-a-turn-runs) has the failure case.

### Observability

`cogmo.debounce.wait_ms` (`kind: window`) records, per run, the age of the arrival the window handed on when the run reads its trigger, from the arrival's UUIDv7 time: close to the period for a burst that went quiet, under it for one the ceiling cut. A retried read samples again.

## Inngest Concurrency Queue

When `inbound/ready` fires while the orchestrator is busy (concurrency limit 1 per conversation), the function invocation is **queued by Inngest**, not dropped:

- Queue is persistent, FIFO ordered
- Queued invocations fire automatically when the slot opens
- No TTL by default (configurable via `timeouts.start`)
- This is what makes the `queue` busy policy work without explicit resume logic

## Failed Turn Recovery

A turn that fails returns its rows to `pending` and arms the cooldown (`recover-conversation`'s Fail, [turn-batching.md → After a failure](../turn-batching.md#after-a-failure)). The first wake after the lapse admits them with whatever arrived since. The failed turn's user row stays in the transcript; the next turn writes its own.

## response/ready

The orchestrator emits `response/ready { conversationId, messageId }` after persisting the assistant response. This event is consumed by the respond function. See [response-routing.md](response-routing.md) for delivery routing details.

## What Drives the Two-Table Design

`inbound_messages` exists because of debounce. Without debounce, every inbound message IS a conversation turn — one table suffices. With debounce, raw messages need a staging area (inbound_messages) before they're batched into turns (messages).

## Schema

```sql
inbound_messages (
  id                UUID v7 PK,
  channel_session_id UUID FK → channel_sessions NOT NULL,
  conversation_id   UUID FK → conversations NOT NULL,  -- denormalized for query performance
  content           JSONB NOT NULL,                     -- InboundContentSchema (src/agent/conversation/inbound-content.ts): text, images, files, voice
  platform_ts       TIMESTAMPTZ NOT NULL,               -- when the user sent it (from platform API)
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()   -- when we persisted it
);
```

`conversation_id` is denormalized from `channel_sessions` — set once at persist time, never mutated. Avoids a join when admission reads the pending rows (`WHERE conversation_id = ? AND batch_status = 'pending'`, `idx_inbound_pending`). Each row's `batch_status` and `turn_id` are its place in turn batching ([turn-batching.md → Schema](../turn-batching.md#schema)).

User is derived from `conversation.userId`, not stored on the inbound message.
