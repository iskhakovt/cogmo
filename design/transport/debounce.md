# Debounce & Message Batching `[confirmed]`

A user sends "hey", "can you check", "my calendar". Answering each wastes two replies, so a turn starts only once the conversation has been quiet. That is why inbounds have a table of their own: they wait there to be batched into a turn.

## Design

A debounce window per conversation on the flow layer ([orchestration-temporal.md → Debounce window](../orchestration-temporal.md#debounce-window)). The adapter only says "a message arrived"; the window decides when the turn starts.

1. Every `inbound/arrived` restarts the window, whatever its id. A UUIDv7 is allocated before its row commits, so an arrival with a lower id than the last fire's can be the only one owed a wake.
2. Once the conversation has been quiet for the period, or the ceiling has passed since the first arrival, the window starts one `debounceRouterWorkflow` run.
3. The run reads its [trigger](#the-windows-trigger) and emits `inbound/ready`, from which `route-wake` starts the turn.

| Unit | Id |
|-|-|
| The window | `debounce:debounce-router:<conversationId>` |
| A run | `debounce-router:<window's first run id>:<n>`, the window's `n`th fire, started `REJECT_DUPLICATE` |
| Its wake | `inbound/ready`, `origin: window`, id `<run id>:emit-ready` |

### Events

| Event | Payload | Emitted by | Consumed by |
|-|-|-|-|
| `inbound/arrived` | conversationId, inboundMessageId; id `inbound-arrived-<inboundMessageId>` | The inbound edge, a resolved boundary hold and a scheduled fire, owed in the committing transaction ([owed-events.md](../owed-events.md)) | The window; the idle timer's cancel |
| `inbound/ready` | conversationId, triggerInboundId (nullable), origin (`window`, `settlement`, `cooldown_lapse`; absent reads as `window`), turnId (a settlement wake's) | The window's run; a turn's settlement; a cooldown's lapse | `route-wake`, which defers the rows to a held turn (under `interrupt` it can also ask that turn to stop), records an owed `turn/wake`, or finds nothing pending ([turn-workflow.md → Routing a wake](../turn-workflow.md#routing-a-wake)) |
| `turn/wake` | conversationId, wakeEventId, origin, triggerInboundId (nullable), turnId (a settlement wake's) | `route-wake` | `handle-message`, on the conversation's lane |
| `response/ready` | conversationId, messageId | The turn, once its reply is stored and delivered | The idle timer |

### Configuration

`DEBOUNCE_IDLE_SECONDS` and `DEBOUNCE_MAXWAIT_SECONDS`, read at boot. A window keeps the timing it started with, so a change applies from the next one.

| Idle | Max wait | Behaviour |
|-|-|-|
| set | set | Fires after the smaller of the two in quiet, or `maxWait` after the burst's first message |
| set | 0 | Fires after quiet, however long that takes |
| 0 | set | Fires `maxWait` after the burst's first message |
| 0 | 0 | Fires after 1 ms of quiet, so arrivals closer than that share a fire |

A message that arrives while a turn runs is the [busy policy](../turn-batching.md#busy-policy)'s, `TURN_BUSY_POLICY`. Boot refuses a set `DEBOUNCE_RESUME_POLICY` and names each old value's replacement.

### The window's trigger

The window hands its run the last arrival to land, which can be a late one: the relay retries a failed publish after newer ones, and a lower id can commit after a higher. So the run wakes with the conversation's **newest committed inbound**: `newestInboundTrigger` returns the greater of the arrival's id and `getNewestInboundId` (`pipeline` inbounds excluded). The cooldown notice reads the trigger, so this also keeps a late arrival from deciding whether a wake sends one.

```
t=0   msg1 committed; its inbound/arrived fails and is owed
t=1   msg2 → window → inbound/ready(msg2) → turn claims msg1 + msg2
t=10  msg3 → window opens
t=11  relay publishes msg1's inbound/arrived → window restarts
t=15  window fires with msg1's arrival → inbound/ready(msg3) → turn claims msg3
t=20  relay publishes msg1's arrival again → new window → fires with msg3 → nothing to claim
```

A retried read may return a newer id, but only the emit after the recorded read is sent.

Residuals:

- **A window that fires just as a newer inbound commits** answers it then, and its own wake finds nothing. A row with a lower id that commits after that admission waits for its own arrival.
- **Under a cooldown**, that window and the newer inbound's each send a notice when a `user` row triggered them ([agent-resilience.md](../agent-resilience.md#in-cooldown-reply-confirmed)).

### Failure modes

The window's own are in [orchestration-temporal.md → Debounce window](../orchestration-temporal.md#debounce-window).

| Crash or race | State left | Why it is safe, or the residual |
|-|-|-|
| The run dies before its trigger read is recorded | Run open | The activity retries; it only reads |
| The trigger read fails all 5 attempts (30 s each) | Run failed, no wake; rows `pending` | Residual: the run is unlaned, so nothing reports it. The rows wait for the conversation's next arrival |
| The emit commits and Temporal doesn't record it | Run open | The retry publishes the same event id, which starts nothing within the namespace's retention. Past it, admission absorbs the second wake |
| An arrival delivered again after its window fired | A second window, or the next fire of the open one | Residual: one extra wake per redelivery, admitted as two runs at once are (below), or as an early admission of rows still waiting for their own window |
| An arrival while a run is starting, whatever its id | The window `firing`, the arrival held | The window fires again with it, under the next run name |
| A run in flight across a deploy | Run open | The new build replays its history: a release that changes the commands `debounceRouterWorkflow` issues puts the change behind `patched()` ([temporal.md](../../.agents/rules/temporal.md) → Versioning) |
| An operator resets the window's workflow | Its fire count rewinds | Residual: a later fire can reuse a taken run name and wake nothing (`todo.md`) |
| Two runs for one conversation at once (a successor fire, or a second window) | Two `inbound/ready` | Admission serialises them on the conversation write: the first takes the pending rows; the second finds nothing, defers rows that committed since to the open turn, or meets the cooldown, with its own notice when a `user` row triggered it |

## Flow Examples

```
idle 3 s, maxWait 10 s; a message every 2 s
t=0   msg1 → window opens: deadline t=3, ceiling t=10
t=2   msg2 → deadline t=5
...
t=8   msg5 → deadline t=11, past the ceiling
t=10  window fires at the ceiling → the turn takes msg1..msg5
t=10  msg6 → a new window
```

What happens to messages that arrive during a turn, or after one fails, is in [turn-batching.md](../turn-batching.md#messages-that-arrive-while-a-turn-runs).

## Observability

`cogmo.debounce.wait_ms` (`kind: window`) records, per run, the age of the arrival the window handed on: close to the period for a burst that went quiet, under it for one the ceiling cut. A retried read samples again.
