# Liveness `[proposed]`

Some of cogmo's work fails by not happening: a Telegram receive loop that has exited, a cron that no longer fires. Such a failure leaves at most one log line, and `/health` stays `pass`. This doc defines the checks that turn that absence into a signal, the registry they report to, and what an operator alerts on. It serves [#801](https://github.com/iskhakovt/cogmo/issues/801) (channel adapters), [#427](https://github.com/iskhakovt/cogmo/issues/427) (crons) and [#429](https://github.com/iskhakovt/cogmo/issues/429) (memory).

**Decisions** (the owner, 2026-11-22, except 4 and 5, 2026-12-22, which the owner has yet to confirm):

1. Adapter contract: `liveness(): ChannelLiveness | null`, required on `Adapter` and `StreamingAdapter`; `startChannels` reports every row ([Channel contract](#channel-contract-confirmed)).
2. Surface: `/health`'s top-level `status` stays public, and `checks` appears only for a valid web session ([Surface](#surface-confirmed)).
3. Polling state: the supervisor's `PollingState` gains a receive sub-state and its projection's fields ([Telegram receive loop](#telegram-receive-loop-confirmed)).
4. Cron storage: none in Postgres. Temporal holds each cron's Schedule and its completed runs, and the check reads them ([Cron heartbeats](#cron-heartbeats-confirmed)), plus a `cogmo.cron.last_tick` gauge.
5. Cron builder: `defineFunction`'s `cron` alone; a cron workflow does nothing for its heartbeat.
6. Thresholds: 90 s stale, 5 min wedged, two 409s in a row; a cron overdue 5 min past the second tick after its reference, or 30 min past the next tick for a period of a day or more.

## Sources `[proposed]`

| Component | Can stop silently | Check |
|-|-|-|
| Telegram adapter | Yes: polling goes down on a 401 or a setup rejection, a second poller keeps it restarting, grammY retries other `getUpdates` errors forever, and a hung handler stalls it | `telegram:polling`, one entry per channel row |
| Cron-triggered functions | Yes: #427, two months without a fire | `crons:heartbeat`, one entry per function |
| Owed-event relay | Yes: a stopped loop or Temporal down leaves recorded events unpublished, and a refused event waits for an operator | `events:owed`, one entry ([owed-events.md](owed-events.md#liveness-confirmed)) |
| Scheduled-task fires | Yes: a fire nothing claims stays `owed` | `fires:unresolved`, one entry ([scheduling.md](scheduling.md#unresolved-fires)) |
| Turn batching | Yes: an owner that ends with no report holds its conversation, and a `pending` row with no wake coming waits for the next message ([turn-batching.md](turn-batching.md#failure-modes)) | `turns:open`, one entry ([Open turns](#open-turns-confirmed)) |
| Temporal workflows | Yes: the server retries a failing workflow task indefinitely, and every job behind the workflow waits | `workflows:stalled`, one entry ([Stalled workflows](#stalled-workflows-confirmed)) |
| Skills egress proxy | Yes: a proxy that is down fails every skill's requests, and its listener retries by itself | `skills:egress`, one entry where the proxy is on ([Skills egress listener](#skills-egress-listener-confirmed)) |
| Hindsight | Yes: a turn goes on without memories when recall fails, and a consolidation stuck in `processing` stops its bank's later ones | `memory:recall` and `memory:operations`, one entry each ([Memory](#memory-confirmed)) |
| Skill drafts `[proposed]` | Yes: a draft whose workflow keeps ending is restarted by the hourly sweep, so nothing else shows it | `drafts:restarting`: warns while an open draft has four or more starts ([skills.md → The wake](skills.md#the-wake)) |
| Direct and web adapters | No loop: both are routes on the server that answers `/health`; direct writes its replies to a feed, web to the SSE registry | none |
| Connector server | No: an inbound gRPC server; a connector that never dials in surfaces as `unavailable` at dispatch | none |
| MCP pool, skills warm pool | Fail per call; pool spawn failures are a `todo.md` entry | none |

## Surface `[confirmed]`

One in-process check registry, read three ways:

1. **`/health`**, after the IETF health+json draft ([draft-inadarei-api-health-check-06](https://datatracker.ietf.org/doc/html/draft-inadarei-api-health-check-06)). Its top-level `status` is public: `warn` when any check warns, always at HTTP 200, the draft's code for healthy with concerns. Its `checks`, a key per component (`{componentName}:{measurementName}`) holding entries told apart by `componentId`, appear only for a valid web session: `/health` shares the web UI's port, so it is as reachable as the UI, and Spring Boot's actuator likewise hides health details by default, with `when-authorized` to show them to authenticated users. A request without the session cookie reads memory only; one with it resolves the session under a 2 s deadline, catching a rejected lookup in the route (the server's outer catch would answer 500), and any session that doesn't resolve gets the public body, still 200. Both bodies carry `Cache-Control: no-store`, since one URL serves two bodies and a shared cache must not hand the session's to a caller without one.
2. **The `cogmo.check.status` gauge**, an OTel observable gauge, as a state set after [`hw.status`](https://opentelemetry.io/docs/specs/semconv/hardware/common/): exactly the attributes `check`, `component_id` and `status` (`pass` | `warn`), 1 for the entry's current status and 0 for the other. No unit, so a Prometheus translation adds no suffix.
3. **One log line per verdict change**, of status or of reason: `liveness check warn` (with `check`, `componentId`, `reason`, `output` and the check's `detail`) and `liveness check pass`.

The registry evaluates every check on a 15-second tick, the first when it is built; `/health` and the gauge render the last tick from memory. A check that throws, a bug, reports `warn` (`check_error`) and logs at error. Probes alert on `status`; the gauge and the log lines name the failing check.

**Only fixed text leaves the process.** `output` is a text per reason and cause from a constant table, plus a normalized code: digits, a system code (`[A-Z][A-Z0-9_]*`), a node-fetch `type` (`[a-z][a-z-]*`), else `unknown`. The gauge carries no text. A Bot API error's own text can echo the request URL or the bare token from a custom `apiRoot`, so it reaches log lines only. The Telegram adapter's setup registers its configured token with the logger (`maskInLogs`), which masks a secret of 16 characters or more, as every Bot API token is, by value in every serialized line, raw or with any character but a letter or digit percent-encoded in either hex case, before the URL shapes; since it matches the serialized line, it covers the verdict line's `detail`, an error's cause chain and every nesting.

The public body, and the same with a session:

```json
{ "status": "warn", "version": "2.17.0", "description": "cogmo",
  "notes": ["node: v26.1.0", "startedAt: 2026-11-19T08:00:00.000Z"] }
```

```json
{
  "status": "warn", "version": "2.17.0", "description": "cogmo",
  "notes": ["node: v26.1.0", "startedAt: 2026-11-19T08:00:00.000Z"],
  "checks": {
    "telegram:polling": [{ "componentId": "0194…", "componentType": "component", "status": "warn",
      "reason": "failed", "observedValue": 412, "observedUnit": "s", "time": "2026-11-19T09:00:15.000Z",
      "output": "failed: the platform refused the channel's credentials (401)" }],
    "crons:heartbeat": [{ "componentId": "scheduled-task-ticker", "componentType": "component",
      "status": "pass", "observedValue": 23, "observedUnit": "s", "time": "2026-11-19T09:00:15.000Z" }]
  }
}
```

`observedValue` is the seconds since the last progress or served tick; `reason` is a user-defined key the draft allows.

| Alternative | Why not |
|-|-|
| `fail` with a 503 | Liveness probes act on the status code: a revoked token would restart-loop, and the supervisor already restarts on a 409 in-process. |
| `checks` for every caller | `/health` is as reachable as the UI, and channel errors and cron names are the operator's. |
| An optional `liveness?()` | Fails by omission: an adapter with a loop that forgets it reports nothing, and unlike a missing `sendVoice?`, nothing notices. |
| `AdapterSetupResult.liveness` | Splits the running adapter's lifecycle between `stop()` and a getter returned beside it. |
| Beside the boot checks, where `hindsightCompat` fails | Boot checks run once and fail boot closed; these watch what stops after boot, which failing boot wouldn't fix. |
| `/health/ready` | Readiness gates traffic, so an orchestrator would take the web UI out of service over a Telegram fault; cogmo has no load balancer to gate. |
| A separate checks endpoint | A second route and gate for what one cookie check on `/health` does; the restart risk is the status code, not the body. |
| One projection alone | `/health` alone needs a JSON exporter for a metrics-based alerting stack; the gauge alone leaves operators without one nothing to probe; log rules alone miss a state reached without a transition (a stale poll, a cron that stops). |
| A Prometheus scrape endpoint | A runtime dependency and a second export path beside OTLP, and the scraper needs a route to a port deploy.md publishes on loopback only; `absent_over_time` covers the missing `up`. |
| Dead-man's-switch pings per cron | A ping URL and key per check in cogmo, an outbound call per fire, and crons only. |
| Persisting channel state | [Not persisted](#not-persisted). |

## Channel contract `[confirmed]`

`Adapter` and `StreamingAdapter` each require `liveness(): ChannelLiveness | null`, both because `AdapterSetupResult.adapter` is either and web is streaming-only; Telegram's one method satisfies both. An adapter with a receive loop returns a projection of its own state; `null` means no loop, and direct and web return it explicitly.

```ts
/** A channel's receive loop, projected from its adapter's state. Times are monotonic ms. */
interface ChannelLiveness {
  readonly state: LoopState;
  /** The later of the last valid update batch or finished update, and the current run's start or backoff. */
  readonly progressAt: number;
  readonly handlingSince: number | null;   // when handling the update in hand began
  readonly conflicts: number;              // conflict restarts in a row; zero once a run resets the streak
  readonly thresholds: { staleAfterMs: number; wedgedAfterMs: number };
}
type LoopState =
  | { kind: "starting" } | { kind: "receiving" }
  | { kind: "retrying"; since: number; cause: RetryCause; error: ChannelError }
  | { kind: "failed"; reason: "unauthorized" | "rejected" | "ended"; error: ChannelError | null }
  | { kind: "stopped" };
type RetryCause = "conflict" | "network" | "rate_limited" | "server_error" | "client_error" | "bad_reply" | "unknown";
/** `code` is normalized and is all `/health` shows; `detail` is the platform's text, for logs, which mask the token. */
interface ChannelError { readonly code: string; readonly detail: string | null }
```

A pure `channelCheck(liveness, now)` turns a projection into a reading ([Verdict](#verdict-and-thresholds)), reusable by a later channel with a loop. Ages are monotonic.

`startChannels` returns each row it read: the started ones with their adapter and `channelId`, and the ones whose type this build has no adapter for, which it skips with a warning; each skipped row gets a `channels:adapter` entry that always warns `unsupported`. A setup that throws fails boot (design/infrastructure.md → Boot-Time Blocking Policy), so no running process has a channel whose setup threw. `bootstrapRuntime` builds the registry from those rows and the function registry's unpaused crons, and returns it on `RuntimeDeps` for `/health` and the gauge. The tick timer is unref'd and cleared on shutdown.

## Telegram receive loop `[confirmed]`

This extends the polling supervisor's `PollingState` ([design/transport/telegram.md → Polling Supervision](transport/telegram.md#polling-supervision-confirmed), #800), and adds no second machine. The unit is one channel's loop in one `cogmo serve` process, keyed by the channel id.

```ts
type ReceiveState =
  | { kind: "starting" }   // bot.start()'s setup, until getUpdates returns a batch
  | { kind: "receiving" }
  | { kind: "retrying"; since: number; cause: Exclude<RetryCause, "conflict">; error: ChannelError };
type PollingState =
  | { kind: "idle" }
  | { kind: "polling"; run: Promise<void>; startedAt: number; conflicts: number;
      receive: ReceiveState }   // written in place, since the supervisor finds the run by identity
  | { kind: "backoff"; timer: NodeJS.Timeout; conflicts: number; since: number; error: ChannelError }
  | { kind: "failed"; reason: "unauthorized" | "rejected" | "ended"; error: ChannelError | null }
  | { kind: "stopped"; drained: Promise<void> };
```

Beside the state, the adapter keeps `#progressAt` (set at construction and on each progress) and `#handlingSince`, which span runs.

### Signals

Two writers add what the supervisor can't see, a `getUpdates` error grammY retries and a handler in progress. grammY long-polls with a 30 s `timeout` and handles a batch's updates one at a time.

| Writer | Sees | Writes |
|-|-|-|
| An API transformer (`bot.api.config.use`), installed before polling starts, filtering on `getUpdates` | Every `getUpdates` outcome | The current run's `receive`; `#progressAt` on a valid batch |
| The update-tracking middleware, ahead of every handler | Each update's start and end | `#handlingSince` when handling begins. Its `finally` clears it and, only for an `update_id` that is a safe integer, sets `#progressAt` and the handled id `stop()` confirms past, so a malformed update can't credit progress or store a `NaN` offset. Once `stop()` fixes its offset, it runs no handler and writes nothing |

The transformer returns `prev`'s result, or rethrows its error, unchanged, and its bookkeeping can't throw: grammY reads a transformer's throw as a failed request. grammY hands it the parsed reply before checking `ok`, and wraps a failure of the request, its reply or its client timeout in an `HttpError`; a throw while building the request propagates unwrapped.

| `getUpdates` outcome | `receive` | `cause`, `code` |
|-|-|-|
| `ok: true`, `result` an array whose every element's `update_id` is a safe integer; an empty array is a long-poll timeout | `receiving`, with progress | — |
| `ok: false` with 401 or 409 | unchanged: the supervisor's | — |
| `ok: false` with 429, 5xx, or another 4xx | `retrying` | `rate_limited`, `server_error` or `client_error`; the `error_code` |
| Any other reply: `ok: true` with another `result` or none, no boolean `ok`, an `error_code` outside 400–599 | `retrying` | `bad_reply`, `unexpected-reply` |
| An `HttpError` wrapping a node-fetch error, told by its `name` (`FetchError`, `AbortError`) | `retrying` | `bad_reply` for `invalid-json` (a reply that isn't JSON), else `network`; the error's system `code`, else its `type` |
| An `HttpError` wrapping grammY's client timeout, recognised by its fixed message prefix | `retrying` | `network`, `timeout` |
| Any other throw, an `HttpError` wrapping another error included | `retrying` | `unknown`, `unknown` |

Only a valid batch counts as progress: grammY polls again at once on `ok: true` with no `result`, and handles an element with no `update_id`, so either would read as a healthy poll. A `result` that is present but not iterable (a number, an object, `null`) ends the run instead: grammY's loop throws iterating it, and the supervisor reads the `TypeError` as `failed` (`rejected`). A string `result` is walked a character at a time, as updates with no id. `detail` is Telegram's `description` when it is a string, else null; no error message reaches a `ChannelError`, since a `FetchError`'s names the request URL. The supervisor's transitions map their errors the same way: a `GrammyError` by its `error_code`, `unknown` unless a non-negative integer, and anything but a `GrammyError` or `HttpError` as `unknown`.

### States

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> polling: setup() starts polling
  state polling {
    [*] --> starting
    starting --> receiving: a valid batch
    retrying --> receiving: a valid batch
    starting --> retrying: an outcome grammY retries
    receiving --> retrying: an outcome grammY retries
  }
  polling --> backoff: 409
  backoff --> polling: timer fires
  polling --> failed: 401, other rejection, loop ends without stop()
  idle --> stopped: stop()
  polling --> stopped: stop()
  backoff --> stopped: stop()
  failed --> stopped: stop()
```

Polling Supervision's table holds every top-level transition. This design adds:

| From | To | By | Guard | Writes |
|-|-|-|-|-|
| `idle`, `backoff` | `polling` / `starting` | The supervisor's `#poll` | — | `receive` |
| `polling` / any | `polling` / `receiving` | Transformer | A valid batch | `receive` on entry, `#progressAt` |
| `polling` / any | `polling` / `retrying` | Transformer | A `retrying` row above | `since` on entry, `cause`, `error` |
| `polling` | `backoff` | Supervisor, on a 409 | — | `conflicts` (the new streak), `since`, `error` |
| `polling` | `failed` | Supervisor | — | `error` |

An outcome changes nothing unless the run its call was made in is still the current state, such as `stop()`'s confirmation or a reply that lands after its run ended. No transition logs a line of its own: the supervisor's lines cover its transitions, and the verdict-change line covers a warning the sub-state raises.

| `PollingState` | Projected `LoopState` | `progressAt` from |
|-|-|-|
| `idle` | `starting` | `#progressAt` |
| `polling` | its `receive` | the later of `#progressAt` and `startedAt` |
| `backoff` | `retrying` (`conflict`) | the later of `#progressAt` and `since`: a 409 is an answer |
| `failed`, `stopped` | `failed`, `stopped` | `#progressAt` |

`conflicts` projects as the backoff's streak, the run's while it is younger than the supervisor's `HEALTHY_RUN_MS` (10 min), and zero otherwise, so it clears when the supervisor's streak would reset.

### Verdict and thresholds

The first matching row decides:

| Condition | Status | `reason` |
|-|-|-|
| `failed` | warn | `failed` |
| `stopped` | pass | — |
| An update in hand for at least `wedgedAfter` | warn | `wedged` |
| `conflicts` ≥ 2 | warn | `flapping` |
| `retrying` for at least `staleAfter` | warn | `retrying` |
| No update in hand, and `progressAt` at least `staleAfter` ago | warn | `stale` |
| Otherwise | pass | — |

- **Order:** terminal, then what needs a restart, contention, a transient retry, and `stale` as the catch-all. A higher row masks a lower one, but a reason change logs, so `flapping` giving way to `wedged` is seen.
- **`staleAfter` = 90 s**, three 30 s long polls: a healthy poll answers within one even with no update. It flags a half-open connection grammY would hold for 500 s, a setup stuck in grammY's retries, and a loop that stopped unnoticed.
- **Flapping at the second 409 in a row**, on the supervisor's streak. A first 409 (a webhook, a poller that has gone) clears in a restart whose backoff is 2.5–5 s, so `retrying` covers only what grammY retries within a run. A poller that stays keeps both sides below the 10-minute run that resets the streak (Polling Supervision → Backoff), so the warning holds until the run after the last 409 has lasted 10 minutes.
- **`wedgedAfter` = 5 min**, bounded by handlers: `/compact` and `/reflect` call the model inline, under the SDK's 10-minute timeout, while every other update waits.

With `@grammyjs/runner` (`todo.md`), `handlingSince` becomes the oldest update in hand.

### Failure modes

| # | Crash, race or event | State left | Why it is safe, or the residual |
|-|-|-|-|
| a | The process exits | Gone | `/health` stops answering; every series stops, which an absence rule catches. The next boot starts at `idle`. |
| b | Network outage in the loop | `polling` / `retrying` (`network`) | Warns after 90 s; recovers on its own. |
| c | Network outage in a run's setup | `polling` / `starting` | grammY's setup retries back off up to 20 min out of the transformer's sight; `stale` 90 s after the run's start. |
| d | Half-open connection | `polling` / `receiving`, progress ageing | `stale` at 90 s; at 500 s grammY's client gives up, `retrying` (`network`, `timeout`). |
| e | A 4xx only `getUpdates` draws (none known to recur) | `polling` / `retrying` (`client_error`) | grammY retries it every 3 s; warns after 90 s. |
| f | A wrong `apiRoot` that answers like a Bot API | `failed` (`rejected`) | The setup's 404 `GrammyError` is rethrown; the supervisor logs a terminal line. |
| f′ | A wrong `apiRoot` that doesn't resolve or serves HTML | `polling` / `starting` | grammY's setup retries the `HttpError` forever; `stale` at 90 s, with no supervisor line for a log rule on those lines to see. Residual. |
| g | A second poller that stays | `polling` and `backoff` in turn | `flapping` until the run after the last 409 has lasted 10 minutes. |
| g′ | A competitor polling less often than every 10 minutes | `receiving`, with a short backoff per 409 | The streak resets each time, so the check stays `pass`; each 409 logs at error. Residual: a rolling count would catch it but outlive the competitor by its window. |
| h | 401 | `failed` (`unauthorized`) | Warns until the token is replaced and cogmo restarts. |
| i | A handler hangs | `polling`, `#handlingSince` ageing | `wedged` at 5 min, ahead of any other warning. Residual: the operator restarts. |
| j | The loop stops unnoticed (a bug) | `polling`, progress ageing | `stale`: the time-derived verdict backs the machine. |
| k | A restart while a second poller stays | `idle`, then `polling` | A poller already at the supervisor's cap supersedes this one up to 5 min after boot and again 2.5–5 min later, so `flapping` shows 2.5–10 min after boot. Residual. |
| l | A channel row whose type this build has no adapter for | No adapter | Its entry warns `unsupported`. |
| m | `DEBUG=grammy:*` | — | grammY prints polling errors itself, outside pino and the redaction. Residual: an operator opt-in. |
| n | An error `deliver` or a stream handle throws to its caller | — | It keeps grammY's text; a line that logs it masks the token, by URL shape or by the registered value. Residual: what the caller does with it beyond logging. |

### Not persisted

The state describes this process's own loop, means nothing once the process ends, and has only in-process readers. Persisting would cost a write per poll and leave a stale row after a crash: the case the absence rule and the liveness probe already cover.

## Cron heartbeats `[confirmed]`

One `crons:heartbeat` entry per function the registry declares with an unpaused `cron`, its `componentId` the function id. **Scope: a cron fires and completes, not that its work succeeds.** A run that returns normally after failing inside, as `direct-reply-sweep` does when it keeps some entries, counts. A handler-reported outcome is `[research]`.

**Signal.** Temporal records what the check needs, so cogmo writes nothing. At most once a minute, one read under `CachedRead`'s rules, `readCronRuns` (`src/temporal/cron-runs.ts`), asks for each function, its requests sharing a 10 s deadline:

1. **Its Schedule**, `cron:<function id>`: absent, paused or active, and when it was created.
2. **When a run of it last completed**: the newest closed run of the function's own workflow type with `ExecutionStatus = "Completed"`. A cron alone is found by `TemporalScheduledById`. With a trigger, the Schedule's own workflow only enqueues the tick, so its runs are the lane's jobs, `<function id>:#cron:…`; an operator's `model-catalog/refresh.requested` never counts.

**Verdict.** Every tick ages the last read. The first matching row decides:

| Condition | Status | `reason` | `output` |
|-|-|-|-|
| No read has succeeded for longer than 5 min | warn | `stale` | `stale: cron runs could not be read for too long` |
| The Schedule is paused, more than 5 min after the check started | warn | `paused` | `paused: the cron's Temporal Schedule is paused` |
| There is no Schedule, more than 5 min after the check started | warn | `missing` | `missing: the cron has no Temporal Schedule` |
| Past the cutoff | warn | `overdue` | `overdue: the cron has not completed a run on schedule` |
| Otherwise | pass | — | — |

The 5 minutes cover boot, which reconciles the Schedules after the check starts: a new cron has none until then, and a paused one is resumed. The cutoff has no such grace, so a process that restarts often can't hide a stopped cron.

**The cutoff** counts from the reference: when a run last completed, or the Schedule's creation when that is later. A completion, not a start, since the Schedule skips the ticks a long run overlaps.

- **A period under a day:** 5 minutes past the second tick after the reference, so one missed or failed run passes unseen; about 7 minutes for a per-minute ticker.
- **A day or more:** 30 minutes past the first tick after it, so one missed or failed run warns. 30 minutes covers a usual run and a deploy across the tick, not every retry: `direct-reply-sweep` may take three attempts of ten minutes.

Ticks come from croner in UTC over the schedule the code declares, never the one the server holds. So a Schedule sent to another task queue or workflow, given an end or a limit, edited to fire too rarely for the cutoff, or whose runs hang or fail reads `overdue`. The cutoff is a threshold on completions, with two limits: a Schedule edited to fire a little less often stays inside it (every 3 minutes instead of every minute), and a run still working past it warns as a hung one does, since either way no tick is served meanwhile. `observedValue` is the seconds since that completion, `null` before one; `detail`, for the verdict log line only, is the declared schedule and its time.

**Operator action:** `overdue`: open the Schedule `cron:<function id>` in Temporal. A run still open holds the Schedule's single flight, or for `model-catalog-refresh` its lane, `lane:model-catalog-refresh`, so its state is the cause; failed runs carry theirs in the worker's log lines; no runs at all is the Schedule's own spec or the server. `paused` and `missing`: restart cogmo. Boot's reconcile restores a Schedule that is gone, paused, or edited to another workflow, queue, arguments or overlap policy, but not one whose timing or limit alone was edited, since the server doesn't return the cron string it holds: delete that one, then restart.

| # | Crash, race or event | Reads | Why it is safe, or the residual |
|-|-|-|-|
| a | The server or its visibility store is unreachable, or a read passes its deadline | The last read, which ages | One log line per failed streak; `stale` after 5 min, on every entry. |
| b | Visibility lags or stops indexing | An older run | Warns late by the lag, or falsely: it can't pass on a run that didn't complete. |
| c | The work throws, times out or is terminated | The run before it | `overdue` past the cutoff. |
| d | A run hangs, or works for longer than the cutoff | The run before it | The Schedule skips every tick meanwhile, or for `model-catalog-refresh` they queue behind it on the lane, so `overdue` past the cutoff. A run that was only slow clears it by completing. |
| e | cogmo is down across ticks | The last run before the stop | `overdue` from boot until a run completes, usually within a minute or two: the server kept the first missed tick's run waiting for a worker. True, since no tick was served. |
| f | The Temporal server is down across ticks | As a, then the last run | It starts the missed tick when it returns; that run's completion clears the entry. |
| g | A cron added by a deploy | No run | Counted from its Schedule's creation, which later boots keep. |
| h | A cron removed from code | Not read | Its Schedule is deleted at boot. |
| i | A cron off for a while and declared again (`MODEL_CATALOG_URL`) | Its old runs, under a new Schedule | Boot deleted the old Schedule, so it counts from the new one's creation. The same holds for a Schedule deleted to repair it. Residuals: the first read precedes boot's reconcile, so an old run reads `overdue` until the next one, about a minute; and each tick the old Schedule left queued on `lane:model-catalog-refresh` counts when it completes, so an `overdue` waits for the last of them plus one cutoff. |
| j | An operator triggers a Schedule by hand | A run that completed | Counts as a served tick: it delays an `overdue` by at most one cutoff. |
| k | The namespace's retention is shorter than a cron's period | No run | Counted from the Schedule's creation, so a healthy cron reads `overdue`. Residual: retention under about a day; deploy.md asks for 720 h. |
| l | A new, empty Temporal | No run, and no Schedule until boot's reconcile | Counted from the new Schedule's creation. |

| Alternative | Why not |
|-|-|
| A `cron_heartbeats` table, a row written by a final activity of each cron | A table, a boot baseline, an activity in every cron's history and a rule that none forgets it, to store what the server records already. It would outlast retention and an empty Temporal, where a Schedule's creation time serves. |
| The Schedule's `recentActions` alone | They say a run started, not that it completed. |
| The Schedule list instead of a describe each | One request, but eventually consistent and without the creation time. |

## Open turns `[confirmed]`

The open-turn check of [turn-batching.md](turn-batching.md#rollout) → Rollout item 5. It gates the major. One entry, `turns:open` / `turn-batching`, over three signals read in one transaction:

| Signal | Rows | Age |
|-|-|-|
| **Oldest open turn** | `turns` with `status = 'open'`, through `uq_turns_open`, oldest by its age's start | `now()` − `coalesce(turns.resumed_at, turns.created_at)`: its latest resume, else the claim's time |
| **Oldest paused turn** | `turns` with `status = 'paused'`, through `uq_turns_open` | `now()` − `turns.created_at`, the claim's time |
| **Longest-waiting row** | `inbound_messages` with `batch_status = 'pending'`, through `idx_inbound_pending`, created after the cutover, in a conversation with no held turn (`open` or `paused`) and outside its cooldown | `now()` − the later of the row's `created_at` and its conversation's cooldown end |

- **Waiting rows are `pending` rows.** A `claimed` row has a held turn (`chk_inbound_turn`, and only Complete, Fail and Interrupt end a turn, each moving its rows), so "no held turn" leaves `pending` alone. A row deferred to a paused turn is skipped with it: the pause's own verdict covers it. `legacy`, `answered` and `exempt` rows are never read.
- **The cutover** is the `orchestration_cutovers` row of kind `inngest_to_temporal`, and a row is after it when its `created_at` is strictly greater. The boot inserts that row after migrations, so after the backfill, and before the owed-event relay and the channels start ([orchestration-temporal.md](orchestration-temporal.md#cutover-proposed) → Boot). So every row the backfill left `pending` is before it, and every inbound a channel writes is after it. A fresh install inserts the row at its first boot. No row reads no waiting row; the registry is built after the cutover step, so it doesn't arise.
- **Cooldown** is read as admission reads it: `isInCooldown(cooldown_state, now())` with the database's `now()` from the same read (`agent/turn/admit-wake.ts`). A conversation in cooldown is skipped. Once the cooldown ends, the row's wait counts from its end, since no wake could admit it before.
- **No grace after a settlement.** A row a settled turn names (its `deferred_ids`, or the `inbound_ids` a Fail returned) has a wake owed, so its wait should count from the settlement. `turns` records no settlement time: a completed turn's is its reply's `created_at`, a failed one has none. And finding the turn that names a row reads `turns` by conversation and array containment, which no index serves (`turns` has `uq_turns_execution_key` and the partial `uq_turns_open` only). So the wait counts from the row, and the residual is failure-mode row l. Any other assistant row, such as a pipeline stage's reply, says nothing about the row and is not read.
- **Ages are on the database's clock**: `now()` and every timestamp come from the database, so the process clock enters only as how long no read has succeeded.

**Verdict.** The first matching row decides:

| Condition | Status | `reason` | `output` |
|-|-|-|-|
| No read has succeeded for longer than `unreadAfter` | warn | `stale` | `stale: open turns could not be read for too long` |
| The oldest open turn is at least `openAfter` old | warn | `wedged` | `wedged: a turn has been open for too long` |
| The longest-waiting row has waited at least `waitingAfter` | warn | `stale` | `stale: a message has waited too long with no turn to answer it` |
| A paused turn exists | warn | `retrying` | `retrying: a turn is paused, waiting for its model provider` |
| Otherwise | pass | — | — |

`observedValue` is the deciding age, or under `pass` the larger of the oldest open turn's and the longest-waiting row's, 0 when neither has a row; `null` before the first read. `detail`, which reaches the verdict log line only, names the row and nothing else: `conversation=<id> turn=<id> age=<s>s` or `conversation=<id> inbound=<id> age=<s>s`. No content, names or addresses.

There is no `fail`: the [Surface](#surface-confirmed) has `pass` and `warn` only, and a 503 is its rejected alternative.

**Thresholds** are warning heuristics, not bounds on legitimate work: both can warn while healthy work runs long, and the entry passes once it ends.

- **`waitingAfter` = 15 min.** With no held turn and no cooldown, a row waits for its debounce window, which `DEBOUNCE_MAXWAIT_SECONDS` closes after 30 s by default (`env.ts`), and for its conversation's lane. A pipeline stage's job holds the lane whole, pauses included, but while its turn is `open` or `paused` its rows are not read. What counts is the job outside its turn: up to 30 s for the origin turn before it; after it, its deliveries and `finishStage`, 10 minutes at most with its retries (`agent/pipeline/stage-activity-options.ts`). So a row that arrives then waits past 15 minutes only when sends time out as well. A row deferred to the stage's turn counts from its arrival, so it can warn from the turn's end: failure-mode row l.
- **`openAfter` = 30 min.** Nothing bounds a turn: up to 20 iterations (`DEFAULT_MAX_ITERATIONS`, `agent/loop.ts`), each model call under the 10-minute timeout, and each `llmIteration` given 3 attempts (`agent/handle-message/activity-options.ts`). An iteration can drain a stream and then make a repair request, so a turn of several long iterations can pass 30 minutes. A usual turn takes minutes, so past 30 a turn is long, stuck, or its owner ended with no report.
- **Cooldown**: 60 s doubling to 3600 s (`COOLDOWN_CAP_SECONDS`, `agent/cooldown.ts`); it delays the waiting signal by at most that.
- **`unreadAfter` = 5 min, a 10 s read deadline**: `fires:unresolved`'s, under the same `CachedRead` rules.

**Operator action:**

| Verdict | Action |
|-|-|
| `stale`, a message waited | If a pipeline stage is finishing on the conversation the log line names, wait for it. Otherwise send a message to that conversation: its wake admits every pending row. |
| `retrying`, a turn paused | The turn's `pause_reason` names the cause (`auth`, `billing`, `provider_unavailable`, `timed_out`). Fix the provider, then `cogmo turn resume <conversation-id>`, or let the pause timer retry it; `cogmo turn abandon <conversation-id>` gives it up. The pause ceiling fails it 24 h after admission ([turn-workflow.md → Pauses](turn-workflow.md#pauses)). |
| `wedged` | Look up the run named by the turn's `execution_key`. A live run is a long turn: leave it, and the entry passes when it settles; an `open` turn whose `failTurnAndArm` or `interruptTurn` attempts settle `failed` again and again is held in its exit's write, which the attempt lines diagnose ([turn-workflow.md → Operability](turn-workflow.md#operability)). The same on a `paused` turn reads `retrying`, and during a database outage the check reads `stale`. A closed one is an owner that ended with no report, which the reconciler fails ([turn-batching.md](turn-batching.md#the-reconciler-confirmed)). |
| `stale`, unread | The database or its pool, as every other check shows. |

| # | Crash, race or event | Reads | Why it is safe, or the residual |
|-|-|-|-|
| a | The read fails or passes its deadline | The last rows read | One log line per failed streak; `stale` (unread) after 5 min. |
| b | The database is unreachable | As a | As a, alongside every other check that reads it. |
| c | A long legitimate turn | Its open turn | `wedged` from 30 min until it settles; the operator finds its run live and leaves it. Residual: a warning on healthy work. |
| d | A pipeline's rows, and its replies | Nothing: `exempt`, and assistant rows are not read | A chat row deferred to a stage's turn can warn `stale` from the turn's end until the stage's job ends. Residual: a warning on healthy work. A stage reply never postpones a stranded row's warning. |
| e | The app's and the database's clocks differ | Database ages | `lastErroredAt` is stamped with the database's `now()`, and admission compares it with `now()` too, so the check and admission agree on when a cooldown ends. |
| f | A row the backfill left `pending` | Nothing: before the cutover | Nothing answers it unprompted, so it would hold the check at warn for good. One the re-arm hands to a turn shows through that turn while it is open. |
| g | A quiet conversation after a failure | The row, from the cooldown's end | `stale` 15 min after the cooldown ends: the quiet-conversation residual, which this signal exists to show. |
| h | `DEBOUNCE_MAXWAIT_SECONDS=0` and a burst longer than 15 min | The burst's first row | `stale` until the window fires. Residual. |
| i | A second conversation waits while the first warns | The oldest | The log line names the row at a verdict change only. Residual: a row behind the first is named once the entry passes and warns again. |
| j | The database's clock steps back | Shorter ages | A warning is late by the step. Residual. |
| k | Inbound rows deleted (a channel removed, a reset) | The rows left | A deleted row stops counting. |
| l | A turn settles with rows it names still `pending`: Complete with `deferred_ids`, and every other exit that records the settlement wake, Fail and Interrupt with `deferred_ids` whatever the kind, and an `abandoned` or `released` Fail with its own rows, neither of which arms a cooldown | The rows, from their `created_at` | A row whose wait, from the later of its arrival and the cooldown's end, has reached 15 min warns `stale` until a turn opens, usually within a tick, or once a pipeline stage's job has finished the stage; the open turn holds the signal off while it runs. A settlement wake claims one source class, so a row of the other class stays `pending` and can warn again at the next turn's settlement. An `internal` Fail arms a cooldown, whose end the wait counts from. Residual: a brief warning between turns; the grace needs a settlement time on `turns` and an index to find the turn naming a row. |
| m | An `operator`, `cancelled` or `terminated` Fail | Its own rows, `pending` with no wake owed, until the next arrival | They warn `stale` 15 min after their arrival: the failure notice asked the user to write again, and the operator who abandoned the turn expects it. Residual: a warning on a deliberate state. |

## Stalled workflows `[confirmed]`

One entry, `workflows:stalled` / `temporal`, for the workflow-task failures of [orchestration-temporal.md](orchestration-temporal.md#lane): a bug or a non-determinism error after a deploy leaves a workflow `open`, retried by the server forever.

**Signal.** The server sets the search attribute `TemporalReportedProblems` on a workflow after 5 consecutive workflow-task failures or timeouts (`system.numConsecutiveWorkflowTaskProblemsToTriggerSearchAttribute`), and removes it when a task completes. It is a keyword list, `category=WorkflowTaskFailed` or `category=WorkflowTaskTimedOut` with a `cause=…`. Each tick starts one read under `CachedRead`'s rules, `readStalledWorkflows` (`src/temporal/stalled-workflows.ts`), its requests sharing a 10 s deadline:

1. The namespace's `reportedProblemsSearchAttribute` capability. Servers before 1.30 have neither it nor the attribute, and a threshold of 0 turns both off; a count would then fail, or succeed with 0 whatever stalls.
2. The count of `ExecutionStatus = "Running" AND TemporalReportedProblems IN ("category=WorkflowTaskFailed", "category=WorkflowTaskTimedOut")`. A workflow terminated while failing keeps the attribute, hence the status.
3. When it isn't 0, up to three of those workflows' types and ids. If this request fails, the entry still warns and its log line says `sample=unread`.

The read covers the whole namespace, which is one deployment's.

**Verdict.** The first matching row decides:

| Condition | Status | `reason` | `output` |
|-|-|-|-|
| No read has succeeded for longer than 5 min | warn | `stale` | `stale: stalled workflows could not be read for too long` |
| The namespace lacks the capability | warn | `unsupported` | `unsupported: the Temporal server does not report failing workflow tasks` |
| The count isn't 0 | warn | `wedged` | `wedged: a workflow's tasks keep failing` |
| Otherwise | pass | — | — |

There is no further grace: five failures in a row are the server's threshold, and healthy work doesn't reach it. With the default 10 s workflow-task timeout, the attribute appears about 55 s after the first failure, so the entry warns after about a minute. `observedValue` is the seconds without a read under `stale`, else `null`: the server doesn't say when a stall began. `detail`, for the verdict log line only, is `count=<n> <type>=<workflow id> …`: ids, never a failure's message.

**Operator action:** the worker's `Failing workflow task` log lines carry the cause. Deploy a fix, or terminate the workflow, which loses what it holds. Retries back off to one in about 10 minutes, so the entry can stay `wedged` that long after the fix.

| # | Crash, race or event | Reads | Why it is safe, or the residual |
|-|-|-|-|
| a | The server or its visibility store is unreachable, or a read passes its deadline | The last read | One log line per failed streak; `stale` after 5 min. |
| b | Visibility lags | A stall or a recovery late | Later by the lag. Residual: a store that answers but has stopped indexing reads as no stall. |
| c | No worker polls the task queue | Nothing: a task never started neither fails nor times out | Not this check's: `serve` exits when its worker fails. |
| d | A workflow task that hangs or outruns its timeout | `category=WorkflowTaskTimedOut` | Counted after five in a row. |
| e | A second workflow stalls while the first warns, or the first's listing failed | Both, in the count | The log line is written at a verdict change only. Residual: a workflow it didn't name is named once the entry passes and warns again; the query above lists every one. |
| f | A workflow is terminated or times out while its attribute is set | Nothing: the closed run isn't running | — |
| g | A restart of cogmo | Nothing until the first read | `pass` until then, and a stall still present warns on the next tick. |

## Skills egress listener `[confirmed]`

One entry, `skills:egress` / `egress-listener`, registered only where `COGMO_SKILLS_EGRESS_DIR` turns the proxy on ([skills.md → Egress proxy](skills.md#egress-proxy-proposed)). It reads the listener's state in this process's memory. The first matching row decides:

| Condition | Status | `reason` | `output` |
|-|-|-|-|
| Listening, or stopped by shutdown | pass | — | — |
| Failed since it last listened, a retry under way included | warn | `failed` | `failed: the skills egress proxy could not read its CA`, `… could not start` or `… stopped answering` |
| Not listening for 2 min | warn | `stale` | `stale: this process has waited too long to run the skills egress proxy` |
| Otherwise | pass | — | — |

The failure is held through the retries, so one outage is one verdict line. The 2 minutes cover a deploy, whose old process holds the proxy until it exits. **Residual:** a second `cogmo serve` left running beside the holder warns `stale` for as long as it waits.

**Operator action:** `could not start` is usually the socket's directory, removed or no longer writable since the boot, or a full disk, whose error code the log line carries; `could not read its CA`, a master key other than the one that sealed it, or, before its first CA, a secret of the operator's already named `egress-ca/1`. `stale` means another process holds the proxy lock, or the database is out of reach.

## Memory `[confirmed]`

Two entries for Hindsight, both for the owner's bank, the only one a deployment has: `memory:recall` / `hindsight` and `memory:operations` / `hindsight`.

### Recall

A turn whose recall fails goes on without memories, so an outage shows only as an agent that forgets. The entry (`src/liveness/recall-check.ts`) watches every recall a turn makes, auto-recall and the `memory_recall` tool alike, and settles a failure with **a probe**: one real recall of a fixed query, with no retry, under a 30 s deadline. Hindsight's own `/health` checks its database only and stays green while the embeddings provider is down.

The unit is this process's view of Hindsight, held in memory: a restart checks again.

| State | Meaning | Probes | Auto-recall |
|-|-|-|-|
| `working` | The last evidence is a recall that worked | none | runs |
| `checking` | A recall failed, or the process just started | on the next tick, then one a minute | runs |
| `down` | Three probes in a row failed | one a minute | skipped |

| From | To | By | Writes |
|-|-|-|-|
| — | `checking` | The process starts | — |
| `working` | `checking` | A turn's recall fails, or a probe does that a working recall overtook | `since`, the error, the probe count |
| `checking` | `checking` | A turn's recall fails, or the first or second probe in a row does | That a turn's recall failed; the probe count |
| `checking` | `down` | The third probe in a row fails | The error |
| `checking` | `working` | A probe passes | One more unexplained failure, if a turn's recall had failed |
| `down` | `working` | A probe passes | No unexplained failures |
| `checking`, `down` | `checking` | A probe passes, and a turn's recall failed while it ran | As the two rows above for the failures before the probe; the newer one stays open, and the probe count restarts |
| any | `working` | A turn's recall works, and nothing failed since it began | No unexplained failures |

Failures are numbered, and a probe or a recall that works settles only those from before it started: it may have got past a fault before the fault began. A recall that works after a newer failure resets the unexplained count and leaves the state to the next probe. A failed recall in `down` changes nothing. A recall its caller aborted is no evidence. A kind of failure isn't judged: a 4xx that hits one query and a 401 that hits all both open `checking`, and the probe tells them apart.

| Condition | Status | `reason` | `output` |
|-|-|-|-|
| `down` | warn | `failed` | `failed: memory recall keeps failing, so turns go on without memories` |
| Three unexplained failures in a row | warn | `flapping` | `flapping: turns' memory recalls keep failing while a test recall works` |
| Otherwise | pass | — | — |

An outage therefore warns about two to three minutes after the first failed turn or the boot, and passes within about a minute of its end, both without traffic. An unexplained failure is one that a probe then contradicts. Three of them with no working recall between mean a fault that only real queries meet, so the entry warns, but auto-recall still runs. `observedValue` is the seconds since recall began failing under `failed`, else `null`; `detail`, for the verdict log line only, is the last failure's class, status and code, never its text, which can quote the query.

**While `down`, a turn skips auto-recall** instead of waiting for a recall and its retries, and still counts in `cogmo.memory.recall.failures`, which counts turns that went on without memories, once per preparation attempt. `memory_recall` always tries, and shows the model the real error.

**The model is told.** A turn whose recall failed or was skipped carries one line in its turn context, `Memory recall: unavailable for this message…` ([prompt-caching.md → Turn Context](prompt-caching.md#turn-context-confirmed)), so it doesn't take the missing memories for having none. The system prompt doesn't change, so no epoch opens.

| # | Crash, race or event | State | Why it is safe, or the residual |
|-|-|-|-|
| a | No traffic for hours | As probes leave it | Probes, not turns, carry an outage to its verdict and its end. An outage that starts and ends unseen is not reported. Residual: one that starts in a quiet spell shows only after the next turn or restart. |
| b | A restart while recall is broken | `checking` | Warns after three probes. With Hindsight unreachable the boot checks refuse to start at all. |
| c | Some calls fail, others work | `checking` and `working` in turn | Passes: a working recall closes the episode, unless something failed since it began, when the next probe does. The counter still shows the rate. |
| d | One query draws a 4xx | `checking`, then `working` at the next probe | One unexplained failure, cleared by the next recall that works. |
| e | A probe hangs | `checking` or `down` | Its deadline fails it; one runs at a time. |
| f | Recall takes longer than 30 s but works | `down` | By choice: 30 s is a probe's deadline, so three timeouts in a row, with no recall that began after the last of them working, skip the auto-recalls after them. It doesn't bound a turn's own recall. |
| f′ | A proxy answers 200 with a body that isn't a recall | `checking`, then `down` | A reply that isn't a list of memories fails a recall and a probe alike. |
| f″ | A recall works, but a turn's recall or a probe failed after it began | `checking` or `down`, unchanged | Residual: the state waits for the next probe, and failed probes from before that recall still count towards three, so recall can go down one or two probes early. If a probe fails during every working recall, `down` holds until a probe passes or a recall works with no failure beside it. A probe running at the time can also count a failure the recall had settled as unexplained, so `flapping` can come one failure early. |
| g | The owner's bank doesn't exist yet | `working` | Hindsight's 404 for it is an empty memory, so the probe passes: there is nothing to recall. Residual: that hides a broken embeddings provider until the first retain. |
| h | A pipeline stage, a skill | — | A stage runs no auto-recall; a skill's recalls aren't watched and still try. |

**Cost:** a probe is one query embedding, and a rerank where one is configured, at each boot and once a minute during an outage.

### Stuck operations

Hindsight runs consolidation and retains as operations, one consolidation per bank at a time. A consolidation left in `processing` by a worker that died holds its bank, and nothing is consolidated after it, while retain and recall go on working. A stuck retain of one document holds later retains of the same document, and a stuck mental-model refresh later ones of that model.

**Signal.** `GET /v1/default/banks/{bank}/operations?status=processing` lists them over HTTP at both ends of `hindsightCompat` (read from the 1.3.0 and 1.4.1 servers), each with its id, type and `updated_at`. The worker moves `updated_at` at every claim and after every batch, so its age, not the operation's, tells a long consolidation from a stuck one (`started_at` is missing from 1.3.0). Parent batches are left out: no worker runs one, so theirs doesn't move. Each tick starts one read under `CachedRead`'s rules with a 10 s deadline. A bank that doesn't exist has no operations.

| Condition | Status | `reason` | `output` |
|-|-|-|-|
| No read has succeeded for longer than 5 min | warn | `stale` | `stale: Hindsight's operations could not be read for too long` |
| An operation in `processing` hasn't moved for an hour | warn | `wedged` | ``wedged: a Hindsight operation stopped moving; run `hindsight-admin worker-status` `` |
| Otherwise | pass | — | — |

An hour is a heuristic. A consolidation batch is usually one LLM call of at most 120 s, but one with several scopes, or split after failures, makes several before it moves, so with a very slow model a healthy one can warn; the entry passes at its next move. `observedValue` is that operation's seconds without a move; `detail` is `count=<n> <type>=<operation id> …`, up to three.

**Operator action:** `hindsight-admin worker-status`, in the Hindsight container, names each operation's worker. If no running worker has that id, `hindsight-admin decommission-worker <id>` returns its operations to the queue. If one has, restart Hindsight instead, which takes back its own, and look again: the command releases everything held under the id, so work in hand would run twice. cogmo never releases one itself: it can't tell a dead worker from a slow one. A stable `HINDSIGHT_API_WORKER_ID` lets a restarted Hindsight take back its own; the default is the container's hostname, which changes when the container is recreated.

| # | Crash, race or event | Reads | Why it is safe, or the residual |
|-|-|-|-|
| a | Hindsight is unreachable | The last read, ageing | `stale` or `wedged`; `memory:recall` warns too once a turn has recalled. |
| b | The clocks of cogmo and Hindsight differ | Ages off by the difference | Residual: minutes against an hour. |
| c | More than 100 operations in `processing` | The newest 100 | A worker runs 10 at once by default, so most of so many are stuck, some of those read among them. |
| d | Operations wait in `pending` and no worker runs | Nothing | Residual: not in `processing`, and an age there is a queue's, not a fault's. |
| e | An operation failed | Nothing | A failure frees its bank. Reporting failed retains is a `todo.md` entry. |

| Alternative | Why not |
|-|-|
| Recall's own successes and failures alone, no probe | Nothing would end `down` without spending a user's turn on it, or notice an outage after one failed turn on a quiet day. |
| Classifying 4xx as harmless | A revoked key or an incompatible server is a 4xx on every call. |
| Hindsight's `/health` as the probe | Green while embeddings or the reranker fail, the outage of #429. |
| Reading Hindsight's database, or `hindsight-admin` from cogmo | Another service's schema and credentials, for what its API lists. |

## Alerting `[proposed]`

| Signal | Alert when | Absence means |
|-|-|-|
| `cogmo.check.status` | An entry's `warn` series is 1 for 5 minutes | No `crons:heartbeat` series for the deployment's `job`: cogmo is down or its export broken. No `telegram:polling` series for an expected channel: its row is gone or its type unserved, which the examples don't cover. |
| `/health` | `status` is not `pass` | The process is down or its event loop blocked |
| The supervisor's log lines | The newest of the start line and the terminal lines is terminal | Nothing: a log rule can't tell a quiet process from a dead one |

**The gauge** is exported every 60 s, both state-set series per entry each time. Through a Prometheus translation it arrives as `cogmo_check_status` with `check`, `component_id`, `status` and `job`, from `OTEL_SERVICE_NAME` (deploy.md → Observability); a backend that keeps OTel names stores `cogmo.check.status`. A collector in between needs a metrics pipeline fed by its OTLP receiver, which otherwise refuses every cogmo metric ([`otlpreceiver/otlp.go`](https://github.com/open-telemetry/opentelemetry-collector/blob/main/receiver/otlpreceiver/otlp.go)). Every `serve` registers crons, so the cron entries make "cogmo silent" independent of channels:

```promql
cogmo_check_status{job="cogmo", status="warn"} == 1                                        # for 5m
absent_over_time(cogmo_check_status{job="cogmo", check="crons:heartbeat", status="pass"}[10m])  # cogmo silent
```

`cogmo.owed_events.oldest_pending_age` gives the oldest pending owed event's age in seconds, 0 when none is pending, so a backend can alert on a relay that stopped without trusting cogmo's own evaluation.

`cogmo.cron.last_tick` gives when a run of each cron last completed, or its Schedule's creation when that is later, in seconds since the epoch, with `component_id` as above; its unit `s` makes it `cogmo_cron_last_tick_seconds` after translation, so a backend can alert on `time() -` it without trusting cogmo's own evaluation.

**`/health`:** any prober that reads the public `status`, such as Gatus with `[BODY].status == pass`.

**The supervisor's log lines:**

| Level | Text |
|-|-|
| info | `telegram polling started`, once a start's setup succeeds |
| error | `telegram polling: conflict (409), another poller or a webhook is using the bot token; starting again after a backoff` |
| error | `telegram polling: the Bot API refused the bot token (401), revoked or invalid; down until the channel's token is replaced and cogmo restarts` |
| error | `telegram polling: failed; down until cogmo restarts` |
| error | `telegram polling: ended without stop(); down until cogmo restarts` |

The rule's window reaches back to the last successful start. The lines carry no channel id, so one channel's start line hides another's terminal line, and a boot stuck in setup logs neither (rows c, f′).

## Web UI `[proposed]`

The SPA reads `/health` with its session, so it gets `checks`, and shows a status strip listing each warning's `output`. No oRPC procedure, no `Transport` change.

## Telegram self-notification `[research]`

Messaging the owner when the loop warns works only for a 409 or a wedged handler, since other faults take sending down too, and duplicates any alerting stack. Revisit with S11's owner channel (design/skills.md).

## Rollout `[proposed]`

0. Operator: a log rule on the supervisor's lines.
1. Operator: an OTLP metrics pipeline in any collector in front of the metrics backend; confirm the gauge's name.
2. cogmo: `src/liveness/` with the registry, the gauge and the verdict lines; `/health`'s public `status` and session-gated `checks`; the required `liveness()`, `null` from direct, web and the adapter test stubs; `startChannels` reporting every row; the receive sub-state; the token registered with the logger, and `%2Fbot` in `util/redact-secrets.ts`. Update deploy.md (Health check, Observability), design/web-ui.md's `/health` line, Polling Supervision, and AGENTS.md → Module Structure.
3. cogmo: the `crons:heartbeat` entries ([Cron heartbeats](#cron-heartbeats-confirmed)).
4. Operator: the gauge rules, retiring the log rule.
5. cogmo, once an operator's collector carries metrics: the `cogmo.cron.last_tick` gauge.
6. The web UI strip.

## Testing `[proposed]`

- `channelCheck`: each row and threshold at its boundary, precedence, and a reason change logged under `warn`.
- The adapter: each sub-state transition, field write and projection row (a backoff after a slow poll isn't `stale`), events refused outside `polling`, `conflicts` clearing at `HEALTHY_RUN_MS`, a transformer that passes `prev`'s result or error through unchanged, and a malformed batch then a valid update through `stop()`, which credits and confirms only the valid one.
- The outcome table, one case per row: each throw shape (system code, `invalid-json`, grammY's timeout, `AbortError`, unwrapped), no `ok`, `error_code` 302, `ok: true` with no `result`, a non-array one, and `[{}]` (`bad_reply`, no progress), `[]` (progress), and the `failed` (`rejected`) mapping; no `code` carries the URL.
- Redaction: the token, raw and percent-encoded, bare or in a URL, masked in each adapter line that carries a Bot API error once setup has registered it; `/health` shows no `detail`.
- `/health`: always 200 and `Cache-Control: no-store`; `status` without `checks` with no session, an invalid one, or a lookup that rejects or passes its deadline; `checks` with a valid one; a throwing check; an `unsupported` row.
- The gauges: exactly three attributes on `cogmo.check.status`; `cogmo.cron.last_tick` at the Schedule's creation, then at the last completion.
- Cron heartbeats: each cutoff at its boundary, per-minute, six-hourly, daily and weekly; each verdict, precedence and the reconcile grace; an entry turning `overdue` between reads; one shared read a minute; the read's queries over a fake connection; and on the dev server, completed runs in order, a Schedule paused, resumed and deleted, a run that never finishes, one terminated and one of another workflow, and a triggered cron counted by its tick's job only.
- Open turns, on PGlite: the oldest open turn's age; an open turn past `openAfter` beside an older paused turn (`wedged`), a resumed turn aged from its resume, a waiting row past `waitingAfter` beside a paused turn (`stale`), and a paused turn beside an older open turn under `openAfter` and a row under `waitingAfter` (`retrying`); a waiting row before and after the cutover, in cooldown and after it, with an open turn, and with a later stage reply counted from the row; `legacy`, `exempt` and `answered` rows not read. The verdict: each row at its threshold, precedence, and `detail` carrying ids and an age only.
- Stalled workflows: each verdict over a fake reader, precedence and the read deadline; the read's query, sample and missing capability over a fake connection; and on the dev server, in a namespace of the test's own, a workflow whose tasks really fail warning `wedged`, then passing once it recovers or is terminated.
- Memory: each transition of the recall machine, probes at their interval and one at a time, a failure at boot with no traffic, an aborted recall, three unexplained failures warning without skipping; a turn that skips recall while `down`, counts it and tells the model; the operations read's request, and its verdicts at their thresholds.
