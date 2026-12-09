# Debounce & Message Batching `[confirmed]`

## Problem

User sends rapid messages: "hey" / "can you check" / "my calendar". Without debounce, each triggers a separate agent response — first two are useless, third is the only one that matters. Bad UX, wasted cost.

## Design

Two paths picked at construction time from `DebounceConfig`. Both end at the same orchestrator (`handle-message`) via `inbound/ready`.

### Path 1 — native fast path (default) `[confirmed]`

Used when `idleTimeoutMs >= 1000` (Inngest's minimum debounce period) and `maxWaitMs` is either `0` or `>= 1000`. The router carries Inngest's native `debounce` config keyed on `conversationId`:

```typescript
{
  debounce: {
    // Floor to whole seconds (Inngest's period/timeout types accept the
    // `${number}s` template only). Floor under-shoots the configured idle
    // by up to 999 ms, which is safer than over-shooting.
    period: `${Math.max(1, Math.floor(idleTimeoutMs / 1000))}s`,
    // `timeout` is omitted entirely when maxWaitMs === 0 — Inngest treats
    // a missing timeout as "no ceiling," matching the legacy "idle-only" mode.
    ...(maxWaitMs > 0 && { timeout: `${Math.max(1, Math.floor(maxWaitMs / 1000))}s` }),
    key: "event.data.conversationId",
  }
}
```

Inngest coalesces same-key events at the queue layer. Two `inbound/arrived` events arriving milliseconds apart for the same conversation produce **one** router run, with `event` set to the last event in the burst. The router emits a single `inbound/ready` and returns, triggered by the conversation's newest inbound ([The window's trigger](#the-windows-trigger)). No idle/maxwait timer functions exist in this path.

This is the cancel-race-free path. It replaces the cancel-based state machine for the configs we actually run in production.

### Path 2 — legacy state machine (fallback) `[confirmed]`

Used when the config doesn't fit native debounce: `idleTimeoutMs == 0` (no-debounce mode), sub-second debounce, or maxwait-only. Up to four Inngest functions per inbound message (router, idle timer, maxwait timer, orchestrator). The cancel-listener race documented below applies to this path; admission absorbs the duplicate wakes after the fact.

### Events

| Event | Payload | Emitted by | Consumed by |
|-|-|-|-|
| `inbound/arrived` | conversationId, inboundMessageId | Adapter | debounce-router |
| `debounce/idle` | conversationId, inboundMessageId, timeoutMs | debounce-router | debounce-idle (cancelOn: debounce/idle, debounce/cancel) |
| `debounce/maxwait` | conversationId, inboundMessageId, timeoutMs | debounce-router | debounce-maxwait (cancelOn: debounce/cancel) |
| `inbound/ready` | conversationId, triggerInboundId (nullable), origin (`window`, `maxwait`, `settlement`; absent reads as `window`), turnId (a settlement wake's) | debounce functions, debounce-router (no debounce), a turn's Complete (settlement wake, [turn-batching.md](../turn-batching.md#admission)) | handle-message |
| `debounce/cancel` | conversationId | orchestrator (optional, not emitted currently) | debounce-idle, debounce-maxwait (cancelOn) |
| `response/ready` | conversationId, messageId | orchestrator | respond function |

### Debounce Config

Org-level setting (per-user overrides possible later). Hardcoded for v0 — move to a config table when per-user or per-profile overrides are needed.

```typescript
interface DebounceConfig {
  idleTimeoutMs?: number;   // resets on each message — "user stopped typing"
  maxWaitMs?: number;       // hard deadline — "don't wait forever"
}
```

| idleTimeout | maxWait | Behavior |
|---|---|---|
| set | set | Fire on whichever comes first |
| set | unset | Pure debounce, could wait indefinitely |
| unset | set | Pure throttle, fire every N ms |
| unset | unset | No debounce — router emits `inbound/ready` directly |

What happens to a message that arrives while a turn runs is the busy policy, `TURN_BUSY_POLICY` ([turn-batching.md → Busy policy](../turn-batching.md#busy-policy)): `queue`, the default and the only value before plan slice 6. Boot refuses a set `DEBOUNCE_RESUME_POLICY`, naming each old value's replacement.

### Functions

#### debounce-router

Listens to `inbound/arrived`. Reads debounce config and emits the appropriate events. The adapter stays dumb — just says "message arrived." The router decides what to do.

```typescript
inngest.createFunction({
  id: "debounce-router",
  triggers: [{ event: "inbound/arrived" }],
}, async ({ event, step }) => {
  const config = await step.run("config", () => getDebounceConfig());
  const { conversationId, inboundMessageId } = event.data;
  const events = [];

  if (config.idleTimeoutMs)
    events.push({ name: "debounce/idle", data: { conversationId, inboundMessageId, timeoutMs: config.idleTimeoutMs } });
  if (config.maxWaitMs)
    events.push({ name: "debounce/maxwait", data: { conversationId, inboundMessageId, timeoutMs: config.maxWaitMs } });
  if (events.length === 0)
    events.push({ name: "inbound/ready", data: { conversationId, triggerInboundId: inboundMessageId } });

  await fromStepTools(step, publisher).sendEvent("route", events);
  return { emitted: events.map(e => e.name) };
});
```

#### debounce-idle & debounce-maxwait

Both share the same handler — sleep for `timeoutMs`, then emit `inbound/ready`. Two differences: the `cancelOn` config (idle resets on each new message, maxwait doesn't), and the trigger. The idle timer closes the conversation's window, so it fires with the conversation's newest inbound and `origin: window` ([The window's trigger](#the-windows-trigger)); a maxwait timer fires with the inbound that started it and `origin: maxwait`, which admission skips as `stale` once a turn has claimed that inbound.

```typescript
function buildDebounceTimer(id: string, trigger: string, cancelOn: CancelOn[]) {
  return inngest.createFunction({
    id,
    triggers: [{ event: trigger }],
    cancelOn,
  }, async ({ event, step }) => {
    await step.sleep("wait", `${event.data.timeoutMs}ms`);
    await fromStepTools(step, publisher).sendEvent("fire", {
      name: "inbound/ready",
      data: {
        conversationId: event.data.conversationId,
        triggerInboundId: event.data.inboundMessageId,
      },
    });
  });
}

// Idle: cancelled by next message (resets timer). Only last survives.
const debounceIdle = buildDebounceTimer("debounce-idle", "debounce/idle", [
  { event: "debounce/idle", match: "data.conversationId" },
  { event: "debounce/cancel", match: "data.conversationId" },
]);

// MaxWait: lives unconditionally. Every message gets its own timer.
// Most are skipped as `stale`: a turn already claimed their inbound.
const debounceMaxwait = buildDebounceTimer("debounce-maxwait", "debounce/maxwait", [
  { event: "debounce/cancel", match: "data.conversationId" },
]);
```

#### handle-message (orchestrator)

This single function runs a turn end to end: admit a batch, run the agent, persist the response, emit delivery events. All within `conversationTurnConcurrency` — a limit of 1 on an env-scoped key per conversation, shared with `pipeline-stage-runner` — so one turn, chat batch or pipeline stage, runs at a time per conversation and no two of its steps run in parallel. Ordering is best-effort by run age: a step retried after an error can run between two steps of a younger turn (see `src/inngest/concurrency.ts`).

Admission decides in one transaction whether the wake opens a turn and which pending rows it claims, with explicit outcomes: `admitted`, `none` (nothing the wake may admit is pending), `stale` (a maxwait wake whose inbound a turn already claimed), `deferred` (a turn is open and takes the rows for its settlement wake) and `cooldown`. Membership is explicit: the turn's `turns` row names its rows, so a row is answered once whatever order ids commit in ([turn-batching.md → Admission](../turn-batching.md#admission)). Nothing runs after the reply for messages that arrived during the turn: their own wakes, queued behind the turn or woken by its Complete, admit them.

#### The window's trigger

A window fires with the conversation's newest committed inbound, not the last event it happened to receive: a `newest-inbound` step reads it (`TransportStore.getNewestInboundId`, `pipeline` inbounds excluded) and the emit carries the greater of it and the event's own id. An `inbound/arrived` can reach a window late, after newer inbounds: the owed-event relay retries a failed publish after newer rows for the conversation are published ([owed-events.md](../owed-events.md#relay-confirmed)). Native debounce hands the router only that late event, and a late `debounce/idle` cancels the newer inbound's idle timer, so without the read the window would fire with the late id. The cooldown notice reads the trigger, so the read also keeps a late arrival from deciding whether a wake sends one.

```
t=0   msg1 committed; its inbound/arrived fails and is owed
t=1   msg2 → window → inbound/ready(msg2) → turn claims msg1 + msg2
t=10  msg3 → inbound/arrived → window opens
t=11  relay publishes msg1's inbound/arrived → the window's last event
t=14  window closes → newest inbound = msg3 → inbound/ready(msg3) → turn claims msg3
```

A late arrival after the newer inbound's window has fired opens a window of its own, fires with that newest inbound, and admits `none` once a turn has claimed it. One relayed into a window with no newer message is a late turn for its own inbound if that inbound is still `pending`.

The read is a memoized step, so every invocation emits the id it returned. A re-run of the read after a crash, before Inngest recorded it, may return a newer id; only the emit that follows the recorded read is sent. A retried emit re-sends the same trigger, and admission absorbs the duplicate: the rows it would take are claimed. `routeInbound`'s direct emit (no debounce) is not a window and keeps the event's id: every inbound gets its own `inbound/ready` there.

The step is safe to add under runs in flight: the router and the timers plan no parallel group, so no step of theirs is requested by name ([inngest.md](../../.agents/rules/inngest.md)), and a run resumed by the new build meets `newest-inbound` as its next unmemoized step and runs it. A sleeping idle timer resumes into it; a router or timer that had already sent its emit runs one unused read.

Residuals:

- A window that fires as a newer inbound N commits, before N's own arrival is routed, runs N's turn then, and N's own wake finds nothing. A row with a lower id that commits after that admission stays `pending` and is admitted by its own wake.
- Under cooldown, that window and N's own each send a cooldown notice when a `user` row triggered them, as any two windows do while the rows stay `pending` ([agent-resilience.md](../agent-resilience.md#in-cooldown-reply-confirmed)).

### Adapter: Event Emission

The adapter is dumb — always emits `inbound/arrived`. The debounce-router reads config and decides what to do.

```typescript
// Adapter — after persisting inbound message:
await inngest.send({
  name: "inbound/arrived",
  data: { conversationId, inboundMessageId: inboundMessage.id },
});
```

## Flow Examples

### Rapid messages, idle fires first

```
t=0  msg1 → inbound/arrived → router → debounce/idle + debounce/maxwait
     → idle-A(2s), maxwait-A(30s)
t=1  msg2 → inbound/arrived → router → debounce/idle + debounce/maxwait
     → idle-A KILLED, idle-B(2s), maxwait-B(30s)
t=2  msg3 → inbound/arrived → router → debounce/idle + debounce/maxwait
     → idle-B KILLED, idle-C(2s), maxwait-C(30s)
t=4  idle-C fires → inbound/ready(trigger=msg3)
     → orchestrator: admits msg1+2+3
t=30 maxwait-A fires → inbound/ready(trigger=msg1) → msg1 claimed → stale
t=31 maxwait-B fires → inbound/ready(trigger=msg2) → stale
t=32 maxwait-C fires → inbound/ready(trigger=msg3) → stale
```

### User keeps typing past maxWait

```
t=0   msg1 → inbound/arrived → router → idle-A(30s), maxwait-A(10s)
t=5   msg2 → inbound/arrived → router → idle-A KILLED, idle-B(30s), maxwait-B(10s)
t=10  maxwait-A fires → inbound/ready(trigger=msg1)
      → orchestrator: admits msg1+msg2
t=15  maxwait-B fires → inbound/ready(trigger=msg2) → msg2 claimed → stale
t=35  idle-B fires → inbound/ready(trigger=msg2) → nothing pending → none
```

### Messages during processing

```
t=0   msg1 → inbound/arrived → router → idle + maxwait → fires at t=2
t=2   inbound/ready(msg1) → orchestrator starts, turn T1 claims msg1
t=5   msg2 → inbound/arrived → router → idle-D(2s), maxwait-D(30s)
t=7   idle-D fires → inbound/ready(msg2) → QUEUED (concurrency lock)
t=30  T1 completes → lock releases → queued inbound/ready(msg2) fires
      → admits msg2
```

A wake that reaches admission while T1 is open (the concurrency key is best-effort) Defers msg2 to T1, and T1's Complete records the settlement wake that admits it. [turn-batching.md → Messages that arrive while a turn runs](../turn-batching.md#messages-that-arrive-while-a-turn-runs) has the failure case.

### Race condition: cancelOn vs sendEvent (legacy path only)

Inngest registers cancel listeners *after* the function starts, and cancels between steps rather than during a step. Two windows where this matters:

```
# Window 1 — cancel listener not yet registered
event #1 inbound/arrived → debounce-idle starts running
event #2 inbound/arrived (~tens of ms later) → cancel signal fires
  but #1's listener isn't registered yet → both runs proceed to completion

# Window 2 — sleep just completed, sendEvent in flight
debounce sleep completes → sendEvent starts executing → inbound/arrived arrives
→ sendEvent completes (event emitted) → function cancelled → new debounce starts
→ TWO inbound/ready events exist
```

**Issue #121** documented Window 1: Telegram's automatic long-message split delivered two messages 7 ms apart, both `debounce-idle` runs survived the cancel race, both `debounce-maxwait` runs always survive (no cancel by design), and `handle-message` ran 4× for one user turn.

**Mitigation in the legacy path:** Admission absorbs leaked events. The first wake claims every pending row; a leaked one finds them claimed and skips (`none`, or `stale` for a maxwait timer), or Defers to the open turn. Wasted Inngest runs but no duplicate replies, whether or not the first run succeeds: a failed turn returns its rows to `pending` and arms the cooldown, which the leaked wakes then meet.

**Eliminated in the native path:** Inngest's native debounce dedupes at enqueue time using the debounce key, not via post-start cancel listeners. No race window exists.

### Observability

Both paths feed the `debounceWaitMs` histogram, but with different semantics:

- **Legacy path:** `kind: "idle" | "maxwait"` — exact sleep duration recorded by the timer function.
- **Native path:** `kind: "native"` — approximated as `Date.now() - event.ts` for the trigger event, read in the step after the `inbound/ready` emit. Inngest doesn't expose internal debounce timing, so this is the best proxy. For idle-dominated bursts it's close to the actual debounce period; for maxwait-dominated bursts it under-reports because the trigger event is the most recent one, not the first.

Each fire records at most one sample, in its own `record-wait` step after the emit, so a replay doesn't record it again (`.agents/rules/inngest.md`). A legacy idle timer cancelled between its `fire` and `record-wait` steps sends `inbound/ready` without one.

### Are the guards now obsolete?

`cancelOn` on the legacy timers is obsolete in the native path (no timer functions exist to cancel) and still load-bearing in the legacy path (sub-second / edge configs). Admission's `stale` skip for a maxwait wake goes with the legacy timers (plan slice 3).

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

## Future migration: collapse to native-only `[proposed]`

The legacy state machine exists only to cover three modes that native Inngest debounce can't express:

- `idleTimeoutMs == 0` — no-debounce passthrough (mostly used in tests)
- sub-second debounce (Inngest's minimum is 1s; not used in any realistic config)
- maxwait-only (`idleTimeoutMs == 0, maxWaitMs > 0`) — pure throttle (not used)

If none of these turn out to be load-bearing — i.e. tests adopt a small minimum like 1s and no production deployment ever wants sub-second or maxwait-only — collapse to **native-only**: delete `debounce-idle`, `debounce-maxwait`, the `debounce/idle` / `debounce/maxwait` / `debounce/cancel` events, and the legacy branch in `createDebounceFunctions`. The router becomes a 15-line function with native debounce config and a single `Durable.sendEvent`.

The move to Temporal on the `next-major` train carries this out: its slice 3 deletes the state machine and its events, and one debounce window takes any period ([orchestration-temporal.md](../orchestration-temporal.md) → Migration plan).

Trigger to revisit, until then: when changing the debounce config schema, when the legacy code path next breaks, or after ~6 months of no production use of the edge modes. The `debounce/cancel` event is already dead code and can be deleted independently of this migration when nothing else changes in this area.
