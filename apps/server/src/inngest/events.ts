import { eventType } from "inngest";
import { match, P } from "ts-pattern";
import { z } from "zod";

/**
 * Fired when an adapter has persisted an inbound message.
 * The orchestrator (handle-message) listens for this.
 * Adapter has already resolved the session and persisted the inbound —
 * the orchestrator receives IDs, not raw content.
 */
export const inboundArrived = eventType("inbound/arrived", {
  schema: z.object({
    conversationId: z.string(),
    inboundMessageId: z.string(),
  }),
});

export type InboundArrivedData = z.infer<typeof inboundArrived.schema>;

/**
 * Build an `inbound/arrived` event payload with a bus-dedup `id` keyed on
 * the inbound message, `inbound-arrived-<inboundMessageId>`
 * (design/orchestration-temporal.md → Event fan-out). `resolveBoundary`
 * owes one per drained inbound, and the relay may publish one more than once
 * (design/owed-events.md): a repeat restarts the router's open window, and
 * one after the window fired is a run of its own, one extra wake
 * (design/transport/debounce.md → Failure modes). `transport.emit` owes one
 * per inbound it persists.
 */
export function buildInboundArrivedEvent(data: InboundArrivedData) {
  return { ...inboundArrived.create(data), id: `inbound-arrived-${data.inboundMessageId}` };
}

/**
 * Fired when the orchestrator has persisted an assistant response, with id
 * `response-ready-<messageId>`. Notification only — delivery is handled
 * inline by the DeliveryRouter. Consumed by: the idle timer, the pipeline
 * stage runner's origin-turn wait.
 */
export const responseReady = eventType("response/ready", {
  schema: z.object({
    conversationId: z.string(),
    messageId: z.string(),
  }),
});

/**
 * Fired when a conversation goes idle (no new messages after timeout).
 * The idle timer runs after each response/ready, cancelled by next inbound/arrived.
 * Consumed by: Observer (Stage 1 correction extraction, future memory extraction).
 */
export const conversationIdle = eventType("conversation/idle", {
  schema: z.object({
    conversationId: z.string(),
  }),
});

/**
 * Fired by `handle-message`'s `onFailure` handler after Inngest retries
 * exhaust. Distinct from `response/ready` so the Hindsight Observer never
 * sees errored turns (no user-facing assistant content was produced — feeding
 * the memory pipeline would dilute it with operational noise).
 *
 * Consumers (future): the recovery function in PR2 attempts a sanitize-and-
 * retry; the evolution reflector builds a failure-pattern corpus for
 * steering-rule auto-correction. PR1 only emits the event — no consumers
 * yet, intentionally.
 */
/**
 * Fired by `handle-message` when a turn exits via the degraded off-ramp:
 * either the in-loop Class C repair budget for a subtype exhausted, or
 * Class D loop-pathology / iteration-cap fingerprint tripped. Unlike
 * `conversation/errored`, the conversation stays `active` — the user got a
 * system-generated apology and can retry. See design/agent-resilience.md →
 * Off-ramps + Degraded reply.
 *
 * Emitted via `Durable.sendEvent` right after the durable persist step that
 * writes the degraded assistant message, the step shape
 * `conversation/errored` has in `onFailure`. The step sends once, with
 * at-least-once delivery: unlike that event this one carries no `id`, so a
 * retry after the send and before the step is recorded delivers a duplicate.
 * The turn workflow emits it through the `emit` activity with id
 * `conversation-degraded-<turnId>` (`conversationDegradedEventId`), and
 * `runId` carrying the turn's execution key.
 *
 * `subtype` carries the classifier verdict when the loop exited through a
 * Class C / D tagged off-ramp (`empty_end_turn`, `stream_truncation`,
 * `refusal`, `context_overflow`, `max_tokens`, `stuck_loop`,
 * `stuck_loop_cumulative`). It is `null` when the loop exited via the
 * iteration-cap backstop — that path has no classifier subtype;
 * `reason: "iteration_cap"` carries the distinguishing label. The enum mirrors `DegradeSubtype` in
 * `agent/repair.ts`; the two move together.
 */
export const conversationDegraded = eventType("conversation/degraded", {
  schema: z.object({
    conversationId: z.string(),
    runId: z.string(),
    triggerInboundId: z.string().nullable(),
    subtype: z
      .enum([
        "empty_end_turn",
        "stream_truncation",
        "refusal",
        "context_overflow",
        "max_tokens",
        "stuck_loop",
        "stuck_loop_cumulative",
      ])
      .nullable(),
    reason: z.string(),
  }),
});

export const conversationErrored = eventType("conversation/errored", {
  schema: z.object({
    conversationId: z.string(),
    runId: z.string(),
    /**
     * The triggering inbound message id from the failing run, when known.
     * Forwarded so PR2's recovery function (and any future consumer) can
     * mark just the failing inbound rather than guessing scope. Null when
     * the originating event was a flush (no specific inbound).
     */
    triggerInboundId: z.string().nullable(),
    /**
     * Class of the error Inngest saw — typically `NonRetriableError`
     * because handle-message rewraps non-retriable provider errors before
     * throwing. Preserved for parity with the run's actual exit shape.
     */
    errorClass: z.string(),
    /**
     * Class of the underlying cause when present (e.g. `BadRequestError`,
     * `RateLimitError`). When `errorClass === "NonRetriableError"` this is
     * the upstream provider error class — the bucket the evolution
     * failure-reflector actually wants. Null when there's no `cause`.
     */
    causeClass: z.string().nullable(),
  }),
});

/**
 * Type alias for the `conversation/errored` event data shape — both
 * emitters import this so changes to the schema propagate without an
 * `as` cast.
 */
export type ConversationErroredData = z.infer<typeof conversationErrored.schema>;

/**
 * Build a `conversation/errored` event payload with the bus-level dedup
 * `id` baked in. Both emitters — `handle-message`'s `onFailure` and the
 * `handle-message-reconcile` subscriber on `inngest/function.failed` —
 * MUST go through this helper. Inngest's event-id dedup window then
 * ensures `recover-conversation` runs exactly once per failed run no
 * matter which path observed the failure first (or whether both fired).
 *
 * Without the shared helper, the two emitters can drift — and silently:
 * neither file's tests can see that the OTHER emitter is missing the
 * id. The contract is two-sided, so the implementation must be too.
 *
 * `id: "errored-${runId}"` is the canonical shape; the
 * `recover-conversation` consumer also documents this format. Don't
 * change the prefix without updating both emitters AND the dedup
 * regression test in `recover-conversation-dedup.test.ts`.
 */
export function buildConversationErroredEvent(data: ConversationErroredData) {
  return {
    ...conversationErrored.create(data),
    id: `errored-${data.runId}`,
  };
}

// --- Auto-repair cooldown telemetry ---

/**
 * Discriminator for `conversation/cooldown/entered.causeClass`.
 * Matches `design/agent-resilience.md` → Failure taxonomy:
 *  - `"A"` — transport/infra transient that exhausted Inngest retries
 *    (also covers worker-disconnect via the reconcile path).
 *  - `"B"` — provider-permanent / non-retriable (rewrapped as
 *    `NonRetriableError` upstream).
 *  - `"invariant"` — history-invariant violation.
 *  - `"bug"` — programmer-bug exception or otherwise unclassified.
 *
 * Class C and D do NOT trigger cooldown so they never appear here.
 */
export const cooldownCauseClass = ["A", "B", "invariant", "bug"] as const;
export type CooldownCauseClass = (typeof cooldownCauseClass)[number];

/**
 * Fires every time `recover-conversation` writes `cooldown_state`
 * (initial arm or doubled-on-half-open-failure), and after each arming Fail
 * of the turn workflow, with id `cooldown-entered-<writeKey>`
 * (`cooldownEnteredEventId`). Subscribers: evolution
 * failure-reflector, future alerting / metrics sinks. Pairs with
 * `conversation/cooldown/cleared`.
 *
 * See `design/agent-resilience.md` → Telemetry.
 */
export const conversationCooldownEntered = eventType("conversation/cooldown/entered", {
  schema: z.object({
    conversationId: z.string(),
    /**
     * The failed turn's run: the Inngest `handle-message` run id, or the
     * turn workflow's execution key (its workflow id).
     */
    runId: z.string(),
    lastErroredAt: z.string().datetime({ offset: true }),
    cooldownSeconds: z.number().int().positive(),
    consecutiveFailures: z.number().int().positive(),
    causeClass: z.enum(cooldownCauseClass),
  }),
});

/**
 * A streak's first failure armed a cooldown (design/turn-batching.md → After
 * a failure): `recover-conversation` emits it when its keyed write returns
 * `consecutiveFailures` 1, and `cooldown-lapse-wake` runs once per arming
 * write on it. `writeKey` is that write's key, the report's
 * `conversation/errored` id, which the epoch's blob holds; `maxChecks` and
 * `minRecheckMs` are the run's caps, fixed when it is armed. Id
 * `cooldown-lapse-armed-<writeKey>`.
 */
export const conversationCooldownLapseArmed = eventType("conversation/cooldown/lapse-armed", {
  schema: z.object({
    conversationId: z.string(),
    writeKey: z.string().min(1),
    cooldownSeconds: z.number().int().positive(),
    /** Checks before the wake gives up on an epoch that reads open. */
    maxChecks: z.number().int().positive(),
    /** The shortest wait between two checks. */
    minRecheckMs: z.number().int().positive(),
  }),
});

/**
 * Discriminator for `conversation/cooldown/cleared.clearedBy`.
 * Matches `design/agent-resilience.md` → Clear triggers.
 *
 * `secrets_rotated` is reserved — the `/secrets rotate` clear trigger
 * is a deferred follow-up; the value is in the union today so
 * subscribers don't need a schema change when that command ships.
 */
export const cooldownClearedBy = [
  "success",
  "model_switch",
  "profile_switch",
  "user_repair",
  "secrets_rotated",
] as const;
export type CooldownClearedBy = (typeof cooldownClearedBy)[number];

/**
 * Fires when `cooldown_state` clears (success past the threshold,
 * `/repair`, `/model`, `/profile`, future `/secrets rotate`). Pairs
 * with `conversation/cooldown/entered`.
 *
 * `elapsedCooldownSeconds` is the wall-clock distance from
 * `cooldown_state.lastErroredAt` to the clear moment. Can be less than
 * the prior `cooldownSeconds` (e.g. `/repair` mid-window) OR greater
 * (e.g. half-open probe ran after the window elapsed). Subscribers
 * compare against the prior `entered` event's `cooldownSeconds` if
 * they want to discriminate the two.
 *
 * See `design/agent-resilience.md` → Telemetry.
 */
export const conversationCooldownCleared = eventType("conversation/cooldown/cleared", {
  schema: z.object({
    conversationId: z.string(),
    clearedBy: z.enum(cooldownClearedBy),
    elapsedCooldownSeconds: z.number().nonnegative(),
  }),
});

export type ConversationCooldownClearedData = z.infer<typeof conversationCooldownCleared.schema>;

/**
 * Build a `conversation/cooldown/cleared` event payload with a
 * required bus-dedup `id`. Mirrors `buildConversationErroredEvent` — the
 * dedup contract is symmetric across all `conversation/*` events, and a missing id is
 * always a bug in the caller (Inngest's at-least-once delivery on
 * `Durable.sendEvent` would otherwise produce duplicate events; same risk
 * for caller-side retries through `inngest.send`).
 *
 * Canonical id shape: `cooldown-cleared-${conversationId}-${lastErroredAt}`
 * — keys on the specific cooldown being cleared. Two paths attempting
 * to clear the same cooldown (theoretical race; in practice the second
 * sees `priorState === null` and skips) dedup to one event.
 */
export function buildConversationCooldownClearedEvent(
  data: ConversationCooldownClearedData,
  id: string,
) {
  return { ...conversationCooldownCleared.create(data), id };
}

// --- Boundary hold events ---

/**
 * The Telegram adapter has stashed an inbound in `boundary_pending` and
 * sent the user a "Resume previous / Start fresh" prompt. The waiter
 * function (`boundary-waiter`) consumes this and starts the timeout.
 * `boundary/resolved` cancels the wait when the user taps a button (or
 * runs `/new` / `/resume` while the hold is open).
 *
 * The waiter's run id derives from `boundaryId`, so a resend starts no
 * second waiter.
 */
export const boundaryPendingEvent = eventType("conversation/boundary/pending", {
  schema: z.object({
    boundaryId: z.string(),
    channelId: z.string(),
    timeoutMs: z.number().int().positive(),
  }),
});

export type BoundaryPendingData = z.infer<typeof boundaryPendingEvent.schema>;

export function buildBoundaryPendingEvent(data: BoundaryPendingData) {
  return { ...boundaryPendingEvent.create(data), id: `boundary-pending-${data.boundaryId}` };
}

/**
 * How a hold was resolved (`boundaryResolvedReason` in
 * `src/transport/boundary/resolved-reason.ts`). The event schema doesn't import
 * domain code; events.test.ts pins the two together.
 */
const boundaryResolvedReasons = [
  "user_resume",
  "user_resume_target",
  "user_fresh",
  "user_command",
  "waiter_timeout",
] as const;

/**
 * Fired when a boundary hold has been resolved — by user button tap,
 * by `/new` or `/resume` during the hold, or by waiter timeout falling
 * back to "fresh." Cancels the waiter and starts `boundary-prompt-edit`,
 * which rewrites the prompt on the channel that posted it.
 *
 * `resolvedConversationId` carries the conversation the buffered inbounds
 * landed in — the prior id for `resume`/`resume_target`, a freshly
 * created id for `fresh`/`waiter_timeout`.
 *
 * `channelSessionId` is the session the resolution bound, whose row holds
 * the chat's address; the event carries ids only, since it is a workflow's
 * argument. `promptMessageId` is the channel-side id of the prompt message the
 * adapter posted, copied off the holding row before it's deleted. The owning
 * adapter's editor uses it to rewrite the prompt to its outcome and strip the
 * keyboard — so a resolved hold doesn't linger as an open question (including
 * the timeout path, where no channel callback runs).
 */
export const boundaryResolvedEvent = eventType("conversation/boundary/resolved", {
  schema: z.object({
    boundaryId: z.string(),
    channelId: z.string(),
    channelSessionId: z.string(),
    promptMessageId: z.string(),
    resolvedConversationId: z.string(),
    reason: z.enum(boundaryResolvedReasons),
    drainedInboundCount: z.number().int().nonnegative(),
  }),
});

export type BoundaryResolvedData = z.infer<typeof boundaryResolvedEvent.schema>;

export function buildBoundaryResolvedEvent(data: BoundaryResolvedData) {
  return { ...boundaryResolvedEvent.create(data), id: `boundary-resolved-${data.boundaryId}` };
}

/**
 * A wake for the conversation's turn (design/turn-batching.md → Admission),
 * one shape per origin: what woke it is a closed debounce `window`, a
 * turn's `settlement`, or a `cooldown_lapse`. A `window` wake (or one with
 * no origin) carries the inbound it fired with, null for an event that names
 * none; a `settlement` wake no trigger and the settled turn's id; a
 * `cooldown_lapse` wake neither. The shapes are strict, so no wake carries
 * another origin's field.
 */
export const InboundReadySchema = z.union([
  z
    .object({
      conversationId: z.string(),
      triggerInboundId: z.string().nullable(),
      origin: z.literal("window").optional(),
    })
    .strict(),
  z
    .object({
      conversationId: z.string(),
      triggerInboundId: z.null(),
      origin: z.literal("settlement"),
      turnId: z.string(),
    })
    .strict(),

  z
    .object({
      conversationId: z.string(),
      triggerInboundId: z.null(),
      origin: z.literal("cooldown_lapse"),
    })
    .strict(),
]);

export type InboundReadyData = z.infer<typeof InboundReadySchema>;

export const inboundReady = eventType("inbound/ready", { schema: InboundReadySchema });

/**
 * A settled turn's wake for the rows deferred to it, with id
 * `turn-settled-<turnId>`: recorded as an owed event in the settling
 * transaction (design/turn-batching.md → The wake).
 */
export function buildTurnSettledEvent(data: { conversationId: string; turnId: string }) {
  return {
    ...inboundReady.create({
      conversationId: data.conversationId,
      triggerInboundId: null,
      origin: "settlement",
      turnId: data.turnId,
    }),
    id: `turn-settled-${data.turnId}`,
  };
}

/**
 * A routed wake for the conversation's turn (design/turn-workflow.md →
 * Routing a wake): `route-wake` records it, owed, for a window wake that
 * found no turn held and for every settlement and lapse wake, and
 * `handle-message` admits on it. `wakeEventId` is the routed `inbound/ready`
 * id; the origin's shape is that wake's, a window wake always naming its
 * origin. Id `turn-wake-<inbound/ready id>`.
 */
export const TurnWakeSchema = z.discriminatedUnion("origin", [
  z
    .object({
      conversationId: z.string(),
      wakeEventId: z.string().min(1),
      origin: z.literal("window"),
      triggerInboundId: z.string().nullable(),
    })
    .strict(),
  z
    .object({
      conversationId: z.string(),
      wakeEventId: z.string().min(1),
      origin: z.literal("settlement"),
      triggerInboundId: z.null(),
      turnId: z.string(),
    })
    .strict(),
  z
    .object({
      conversationId: z.string(),
      wakeEventId: z.string().min(1),
      origin: z.literal("cooldown_lapse"),
      triggerInboundId: z.null(),
    })
    .strict(),
]);

export type TurnWakeData = z.infer<typeof TurnWakeSchema>;

export const turnWake = eventType("turn/wake", { schema: TurnWakeSchema });

/**
 * The `turn/wake` an `inbound/ready` routes to, with id `turn-wake-<inbound/ready id>`.
 *
 * @public consumed by `routeWake` (turn step 5, W3).
 */
export function buildTurnWakeEvent(ready: { id: string; data: InboundReadyData }) {
  const { conversationId } = ready.data;
  const wakeEventId = ready.id;
  const data = match(ready.data)
    .returnType<TurnWakeData>()
    .with({ origin: "settlement" }, ({ turnId }) => ({
      conversationId,
      wakeEventId,
      origin: "settlement",
      triggerInboundId: null,
      turnId,
    }))
    .with({ origin: "cooldown_lapse" }, () => ({
      conversationId,
      wakeEventId,
      origin: "cooldown_lapse",
      triggerInboundId: null,
    }))
    .with({ origin: P.optional("window") }, ({ triggerInboundId }) => ({
      conversationId,
      wakeEventId,
      origin: "window",
      triggerInboundId,
    }))
    .exhaustive();
  return { ...turnWake.create(data), id: `turn-wake-${ready.id}` };
}

/**
 * Coding delegation — orchestrator entry point. The delegate_coding tool
 * (and any future automated trigger source) inserts a `coding_tasks` row
 * in `queued` status, then emits this event. The durable orchestrator
 * function (`createCodingOrchestrator`, registered in bootstrap when the
 * sandbox module is initialized) consumes it and runs the plan flow.
 */
export const codingTaskStart = eventType("coding/task/start", {
  schema: z.object({
    taskId: z.string(),
  }),
});

/**
 * Build a `coding/task/start` event under `task-start-<taskId>`, one per
 * task: admission owes it with the `queued` row, and the cutover re-arms a
 * `queued` task onto the same id.
 */
export function buildCodingTaskStartEvent(data: { taskId: string }) {
  return { ...codingTaskStart.create(data), id: `task-start-${data.taskId}` };
}

/**
 * Coding delegation — the plan gate cleared. Emitted by whichever party
 * clears it: the Telegram Approve tap, or the plan orchestrator itself for
 * a profile with `coding_autoapprove_mode='on'` and for `evolution` /
 * `signal_pipeline` triggers, which have no interactive gate. The execute
 * orchestrator consumes this event and runs `claude --resume <sid>
 * --permission-mode bypassPermissions` against the same task container.
 */
export const codingTaskPlanApproved = eventType("coding/task/plan-approved", {
  schema: z.object({
    taskId: z.string(),
    approvedAt: z.string(), // ISO timestamp
  }),
});

/**
 * Build a `coding/task/plan-approved` event under `plan-approved-<taskId>`:
 * a Revise cancels the task and re-plans under a fresh id, so one id per
 * task holds across every party that clears the gate.
 */
export function buildCodingTaskPlanApprovedEvent(data: { taskId: string; approvedAt: string }) {
  return { ...codingTaskPlanApproved.create(data), id: `plan-approved-${data.taskId}` };
}

/**
 * Coding delegation — execute phase reached `pending_verify`. Triggers
 * the slice 4.0h `coding-task-verify` orchestrator function which runs
 * verify → push → PR. Emitted by the execute orchestrator after
 * the status transition committed durably. `fixPass` is the skills repo's
 * fix pass that executed, absent at pass 0.
 */
export const codingTaskCliDone = eventType("coding/task/cli-done", {
  schema: z.object({
    taskId: z.string(),
    fixPass: z.number().int().positive().optional(),
  }),
});

/** The suffix of a per-pass event id: none at pass 0, `-f<n>` after. */
function passSuffix(fixPass: number): string {
  return fixPass === 0 ? "" : `-f${fixPass}`;
}

/**
 * Build a `coding/task/cli-done` event under `cli-done-<taskId>`, suffixed
 * per pass, which covers the crash window between the send and the step
 * recording it.
 */
export function buildCodingTaskCliDoneEvent(data: { taskId: string; fixPass: number }) {
  return {
    ...codingTaskCliDone.create({
      taskId: data.taskId,
      ...(data.fixPass > 0 && { fixPass: data.fixPass }),
    }),
    id: `cli-done-${data.taskId}${passSuffix(data.fixPass)}`,
  };
}

/**
 * Coding delegation — the skills repo's pre-submit refused a task's pushed
 * tip and granted fix pass `fixPass` (design/coding-delegation.md →
 * Skills-repo pre-submit). The execute orchestrator takes it as its second
 * trigger. It carries no findings: the fix session reads them from the row.
 */
export const codingTaskPresubmitRefused = eventType("coding/task/presubmit-refused", {
  schema: z.object({
    taskId: z.string(),
    fixPass: z.number().int().positive(),
  }),
});

/** Build a `coding/task/presubmit-refused` event under `presubmit-refused-<taskId>-f<n>` for the pass it grants. */
export function buildCodingTaskPresubmitRefusedEvent(data: { taskId: string; fixPass: number }) {
  return {
    ...codingTaskPresubmitRefused.create(data),
    id: `presubmit-refused-${data.taskId}-f${data.fixPass}`,
  };
}

/**
 * Coding delegation — the verify suite's verdict, owed with `runVerify`'s
 * write on either verdict. Observability only.
 */
export const codingTaskVerifyComplete = eventType("coding/task/verify-complete", {
  schema: z.object({
    taskId: z.string(),
    ok: z.boolean(),
    exitCode: z.number().int(),
    durationMs: z.number().int().nonnegative(),
  }),
});

export type CodingTaskVerifyCompleteData = z.infer<typeof codingTaskVerifyComplete.schema>;

/** Build a `coding/task/verify-complete` event under `verify-complete-<taskId>`, suffixed per pass: one verdict per task and pass. */
export function buildCodingTaskVerifyCompleteEvent(
  data: CodingTaskVerifyCompleteData,
  fixPass: number,
) {
  return {
    ...codingTaskVerifyComplete.create(data),
    id: `verify-complete-${data.taskId}${passSuffix(fixPass)}`,
  };
}

/**
 * Coding delegation — the verified branch is pushed and the task reads
 * `pushed`, owed with that transition. `branchSha` is the pushed tip.
 * Observability only.
 */
export const codingTaskPushed = eventType("coding/task/pushed", {
  schema: z.object({
    taskId: z.string(),
    branchSha: z.string(),
  }),
});

export type CodingTaskPushedData = z.infer<typeof codingTaskPushed.schema>;

/** Build a `coding/task/pushed` event under `pushed-<taskId>`: one push per task. */
export function buildCodingTaskPushedEvent(data: CodingTaskPushedData) {
  return { ...codingTaskPushed.create(data), id: `pushed-${data.taskId}` };
}

/**
 * Coding delegation — the task's PR is open and the task reads `pr_open`,
 * owed with that transition. `coding-auto-register-skill` consumes it. A
 * consumer reads the PR's URL from `pr_metadata` by task id; `prUrl` is not
 * sent.
 */
export const codingTaskPrOpened = eventType("coding/task/pr-opened", {
  schema: z.object({
    taskId: z.string(),
    prUrl: z.string().url().optional(),
    prNumber: z.number().int().positive(),
  }),
});

/** Build a `coding/task/pr-opened` event under `pr-opened-<taskId>`: one PR per task. */
export function buildCodingTaskPrOpenedEvent(data: { taskId: string; prNumber: number }) {
  return { ...codingTaskPrOpened.create(data), id: `pr-opened-${data.taskId}` };
}

/**
 * `coding_tasks.failure_reason`'s labels (`CODING_TASK_FAILURE_REASONS` in
 * `src/agent/coding/types.ts`). The event schema doesn't import domain code;
 * events.test.ts pins the two together.
 */
const codingTaskFailureReasons = [
  "cli_exit_error",
  "no_plan_produced",
  "claude_auth_failed",
  "push_failed",
  "branch_conflict",
  "auth_failed",
  "verify_failed",
  "verify_timed_out",
  "presubmit_refused",
  "presubmit_stale_base",
  "pr_auth_failed",
  "pr_validation_failed",
  "pr_open_failed",
  "credentials_unavailable",
  "run_terminated",
  "cutover_abandoned",
  "sandbox_not_released",
  "start_emit_failed",
  "unexpected_error",
  "user_cancelled",
  "user_requested_revisions",
  "unknown",
] as const;

/**
 * Coding delegation — task entered the `failed` terminal state in any
 * orchestrator (plan, execute, verify). Subscribers (the failure notice)
 * consume this without re-checking the row. `reason` mirrors the row's
 * `failure_reason`; the free-text `failure_detail` stays on the row, out of
 * the event. Emitted exactly once per terminal-failure transition; the
 * conditional UPDATE upstream guarantees idempotency.
 */
export const codingTaskFailed = eventType("coding/task/failed", {
  schema: z.object({
    taskId: z.string(),
    reason: z.enum(codingTaskFailureReasons),
  }),
});

/** Build a `coding/task/failed` event under `task-failed-<taskId>`: a task enters `failed` once. */
export function buildCodingTaskFailedEvent(data: z.infer<typeof codingTaskFailed.schema>) {
  return { ...codingTaskFailed.create(data), id: `task-failed-${data.taskId}` };
}

/**
 * Coding delegation — a skills-repo task's failure that no run renders,
 * emitted by `coding-announce-task-failure` on `coding/task/failed`
 * (design/coding-delegation.md → Skills-repo pre-submit → Announcing). A
 * channel renders it in the session on `conversationId` as a coding-task
 * failure, so a `skills/deploy/outcome` stays a register result alone.
 * `detail` is the failure's, masked and at most 8 KiB; `branch` is the
 * pushed `cogmo/<idShort>`.
 */
export const codingTaskFailureNotice = eventType("coding/task/failure-notice", {
  schema: z.object({
    conversationId: z.string(),
    taskId: z.string(),
    reason: z.enum(codingTaskFailureReasons),
    detail: z.string(),
    branch: z.string(),
  }),
});

export type CodingTaskFailureNoticeData = z.infer<typeof codingTaskFailureNotice.schema>;

/**
 * Build a `coding/task/failure-notice` event. The bus-dedup `id` covers a
 * re-run of the emitting step after a lost result: one notice per task.
 */
export function buildCodingTaskFailureNoticeEvent(data: CodingTaskFailureNoticeData) {
  return { ...codingTaskFailureNotice.create(data), id: `failure-notice-${data.taskId}` };
}

/**
 * Inngest system event — fires environment-wide on every terminal-failed
 * function run. The shape mirrors `FailureEventPayload` from `inngest`
 * (kept as a parallel Zod declaration here so we can name it as a trigger
 * without depending on the SDK's `internalEvents` constants at the
 * trigger callsite).
 *
 * Cogmo subscribes to this in `handle-message-reconcile` — see
 * design/agent-resilience.md → Triggers. `onFailure`
 * is not a reliable substitute on Inngest connect-mode worker death
 * ([inngest/inngest#3549](https://github.com/inngest/inngest/issues/3549));
 * this system event fires regardless of how the worker exited.
 *
 * Schema is permissive (`passthrough()` for the inner event payload and
 * the error blob) because the inner shape varies by triggering function.
 * Subscribers narrow on `function_id` and the inner `data` fields they
 * need: coding reconcile reads `data.event.data.taskId`; the
 * `handle-message` reconcile reads `data.event.data.conversationId` and
 * `data.event.data.triggerInboundId`. Each consumer's declared fields
 * stay optional here so the schema accepts every triggering event shape
 * without dropping anything to passthrough.
 */
export const inngestFunctionFailed = eventType("inngest/function.failed", {
  schema: z.object({
    function_id: z.string(),
    run_id: z.string(),
    error: z
      .object({
        message: z.string().optional(),
        name: z.string().optional(),
      })
      .passthrough(),
    event: z
      .object({
        name: z.string(),
        data: z
          .object({
            taskId: z.string().optional(),
            conversationId: z.string().optional(),
            triggerInboundId: z.string().nullable().optional(),
          })
          .passthrough(),
      })
      .passthrough(),
  }),
});

/**
 * The skill effects (`SKILL_EFFECTS` in `src/skills/types.ts`), risk tiers
 * and risk reasons (`SKILL_RISK_REASONS` in `src/skills/risk-reasons.ts`) a
 * deploy outcome names. The event schema doesn't import domain code;
 * events.test.ts pins them together.
 */
const skillEffects = [
  "reads_memory",
  "writes_memory",
  "reads_user_data",
  "writes_user_data",
  "sends_email",
  "sends_message",
  "posts_public",
  "deletes_external",
  "financial",
  "reads_filesystem",
  "writes_filesystem",
  "spawns_subprocess",
] as const;

const skillRiskTiers = ["auto", "notify", "approve"] as const;

const skillRiskReasons = [
  "binding_unenforced",
  "egress_network_missing",
  "egress_listener_missing",
  "opted_in",
  "first_deploy",
  "manifest_widened",
  "wasm_unhardened",
  "container_unenforced",
  "container_shared_worker",
  "acting_effect",
  "unlisted_dependency",
  "sensitive_dependency",
  "paid_call",
  "raw_secret",
  "reads_and_egress",
  "no_review_panel",
  "container_tier",
  "approve_gating_effect",
  "secrets_with_network",
  "secret_breadth",
  "declared_effect",
  "network_declared",
  "classifier_fallback",
] as const;

/** What a `live` or `pending_approval` outcome tells the user about the deployed version. */
const skillsDeployedOutcomeFields = {
  conversationId: z.string(),
  skillId: z.string(),
  /** The `skill_deploys` row; on `pending_approval`, the id approve and deny name. */
  deployId: z.string(),
  skillName: z.string(),
  riskTier: z.enum(skillRiskTiers),
  reasons: z.array(z.enum(skillRiskReasons)),
  gitSha: z.string(),
  /** The live version the deploy replaces; null when none was live before it. */
  priorGitSha: z.string().nullable(),
  description: z.string(),
  effects: z.object({
    declared: z.array(z.enum(skillEffects)),
    detected: z.array(z.enum(skillEffects)),
  }),
  /** The manifest's `network.allow`; empty without a `network:` block. */
  hosts: z.array(z.string()),
  secrets: z.array(z.object({ name: z.string(), bound: z.boolean() })),
  dependencies: z.array(z.string()),
  /** The manifest's cron schedule; a scheduled run runs as whoever registered it. */
  schedule: z.string().nullable(),
};

/**
 * The outcome of a skill register (design/skills.md → Notifications and
 * undo), emitted by `announceDeployOutcome` after the deploy commits, for
 * every register caller: the agent's `register_skill` tool and the coding
 * task's auto-register. A `no_op` and an `auto` deploy emit nothing; a
 * rejection is emitted only by the auto-register. A channel renders it in the
 * session on `conversationId`; a `pending_approval` message carries the
 * Approve / Deny keyboard, whose taps go straight to
 * `transport.skills.approveDeploy` / `denyDeploy`. Nothing replays a lost
 * emit: `/skills` names every skill and its pending deploy.
 *
 * `rejected` carries `skillName` empty when the rejection precedes reading
 * the manifest; `gitSha` is the branch tip, empty when the branch did not
 * resolve.
 */
export const skillsDeployOutcome = eventType("skills/deploy/outcome", {
  schema: z.discriminatedUnion("outcome", [
    z.object({ outcome: z.literal("live"), ...skillsDeployedOutcomeFields }).strict(),
    z.object({ outcome: z.literal("pending_approval"), ...skillsDeployedOutcomeFields }).strict(),
    z
      .object({
        outcome: z.literal("rejected"),
        conversationId: z.string(),
        skillName: z.string(),
        gitSha: z.string(),
        errors: z.array(z.string()),
      })
      .strict(),
  ]),
});

export type SkillsDeployOutcomeData = z.infer<typeof skillsDeployOutcome.schema>;

/**
 * Run the model catalog refresh (`src/agent/model-catalog/refresh-function.ts`)
 * now rather than at its next scheduled tick. Sent by `cogmo model refresh`.
 */
export const modelCatalogRefreshRequested = eventType("model-catalog/refresh.requested", {
  schema: z.object({}),
});

/**
 * One operator request, `requestId` naming it. No row records a request: the
 * command invocation is the unit, so it mints the id once, and a second
 * invocation is a second request.
 */
export function buildModelCatalogRefreshRequested(requestId: string) {
  return {
    ...modelCatalogRefreshRequested.create({}),
    id: `model-catalog-refresh-requested-${requestId}`,
  };
}

/**
 * One fire of a user/agent-defined scheduled task: the slot of a
 * `scheduled_task_fires` row the `scheduled-task-ticker` wrote. The fire
 * function's admission reads the task's user, profile and prompt from the
 * row, and the fire's state from its own (design/scheduling.md → Fires).
 *
 * The event `id` is `${taskId}:${scheduledFor}`, the fire's key
 * (`buildScheduledTaskFireEvent`): the ticker owes it with the advance, on
 * the fire's insert arm only (design/owed-events.md), and both engines
 * dedupe a republish on it.
 *
 * `scheduledFor` is the slot, not the wall clock at emit time, so the
 * synthetic inbound can say how late the turn runs.
 */
export const scheduledTaskFire = eventType("agent/scheduled-task.fire", {
  schema: z.object({
    taskId: z.string(),
    scheduledFor: z.iso.datetime(), // ISO 8601 UTC
  }),
});

export type ScheduledTaskFireData = z.infer<typeof scheduledTaskFire.schema>;

export function buildScheduledTaskFireEvent(data: ScheduledTaskFireData) {
  return { ...scheduledTaskFire.create(data), id: `${data.taskId}:${data.scheduledFor}` };
}

/**
 * One fire of a skill whose manifest declared a `schedule:` cron expression.
 * Emitted by the `skill-cron-ticker` (1-min cron) for each row whose
 * `next_run_at` has passed and that is not disabled. The fire handler resolves
 * the skill by id, no-ops if it has been disabled/deregistered since the tick
 * locked the row, and otherwise invokes the skill with empty inputs.
 *
 * The event `id` is `${skillId}:${scheduledFor}`, from the row
 * (`buildSkillCronFireEvent`): the ticker owes it with the advance
 * (design/owed-events.md), and both engines dedupe a republish on it.
 *
 * `gitSha` is the deploy pinned at lock time. The fire handler does not
 * enforce it against the current row's `git_sha` — `runner.invoke` reads
 * whatever sha `main` points at, which is the same semantics as a manual
 * agent invocation. A rollback between tick and fire is observable in the
 * `skill_runs` row (different sha than the event payload).
 *
 * Skills carry no `lateness` policy: a cron skill always skips ahead to the
 * first occurrence after `now()` after a missed fire. Scheduled tasks have
 * one because the user sees the lateness; skills have no equivalent surface.
 */
export const skillCronFire = eventType("skills/cron.fire", {
  schema: z.object({
    skillId: z.string(),
    skillName: z.string(),
    gitSha: z.string(),
    scheduledFor: z.string(), // ISO 8601 UTC
  }),
});

export type SkillCronFireData = z.infer<typeof skillCronFire.schema>;

export function buildSkillCronFireEvent(data: SkillCronFireData) {
  return { ...skillCronFire.create(data), id: `${data.skillId}:${data.scheduledFor}` };
}

// --- User-defined pipelines (design/pipelines.md → Execution Model) ---

/**
 * One stage of a pipeline run is due. Consumed by `pipeline-stage-runner`,
 * which executes exactly the named stage against the run row and then either
 * emits the next `pipeline/stage.due`, parks on a gate, or terminates the run.
 *
 * `iteration` is the loop counter the run sat at when the stage was
 * scheduled. Always 0 while loops are unsupported; it completes the run
 * cursor the dedup id and the stage runner's stale-delivery check key on.
 */
export const pipelineStageDue = eventType("pipeline/stage.due", {
  schema: z.object({
    runId: z.string(),
    stageId: z.string(),
    iteration: z.number().int().nonnegative(),
    /**
     * The run's own conversation, whose turns the stage shares a queue with.
     * Optional in the schema because the SDK validates a run's trigger event
     * on every invocation: a stage sent or mid-turn across the deploy that
     * added the field would otherwise fail. The runner reads the conversation
     * from the run row; `buildPipelineStageDueEvent` requires the field.
     */
    conversationId: z.string().optional(),
    /**
     * The chat conversation whose turn started the run — set on the first
     * stage only. The runner waits (bounded) for that turn's
     * `response/ready` so the stage's output doesn't stream into the same
     * chat while the starting reply is still streaming.
     */
    originConversationId: z.string().optional(),
  }),
});

export type PipelineStageDueData = z.infer<typeof pipelineStageDue.schema>;

/** Bus-dedup id keyed on the full run cursor — one stage execution per (run, stage, iteration). */
export function buildPipelineStageDueEvent(
  data: PipelineStageDueData & { conversationId: string },
) {
  return {
    ...pipelineStageDue.create(data),
    id: `pipeline-stage-due-${data.runId}-${data.stageId}-${data.iteration}`,
  };
}

/**
 * Identifies one gate checkpoint: `${runId}:${stageId}:${iteration}`. The
 * waiter's `cancelOn` and idempotency both match on it, so a resolution
 * for one gate can never cancel the waiter of a later gate in the same run.
 */
export function pipelineGateKey(runId: string, stageId: string, iteration: number): string {
  return `${runId}:${stageId}:${iteration}`;
}

/**
 * Split a gate key back into the stage and iteration it names. Run ids are
 * UUIDs and stage ids are slugs, so neither carries a colon.
 */
export function parsePipelineGateKey(gateKey: string): { stageId: string; iteration: number } {
  const parts = gateKey.split(":");
  return { stageId: parts.at(-2) ?? "", iteration: Number(parts.at(-1)) };
}

/**
 * A run has parked on a `gate` stage (`status = waiting_gate`). Two
 * independent consumers: `pipeline-gate-prompt` posts the Approve / Cancel
 * keyboard through the run conversation's channels, and
 * `pipeline-gate-waiter` sleeps out the timeout (re-arming for reminders) and
 * resolves with the declared `onTimeout` action.
 */
export const pipelineGatePending = eventType("pipeline/gate.pending", {
  schema: z.object({
    runId: z.string(),
    gateKey: z.string(),
    conversationId: z.string(),
    // The definition schema's slug bound (`MAX_SLUG_LENGTH`), which also keeps
    // the posted checkpoint message inside Telegram's length limit. The event
    // schema doesn't import domain code; events.test.ts pins the two together.
    pipelineName: z.string().max(64),
    stageId: z.string().max(64),
    timeoutMs: z.number().int().positive(),
    onTimeout: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("proceed") }),
      z.object({ kind: z.literal("abort") }),
      z.object({
        kind: z.literal("remind"),
        // The definition schema's `MAX_GATE_REMINDERS` — the waiter sleeps and
        // notifies once per reminder. events.test.ts pins the two together.
        maxReminders: z.number().int().min(1).max(10),
        finalAction: z.enum(["proceed", "abort"]),
      }),
    ]),
  }),
});

export type PipelineGatePendingData = z.infer<typeof pipelineGatePending.schema>;

/** Keyed on the gate: the waiter's run id and every id it emits derive from it. */
export function buildPipelineGatePendingEvent(data: PipelineGatePendingData) {
  return { ...pipelineGatePending.create(data), id: `pipeline-gate-pending-${data.gateKey}` };
}

export const pipelineGateDecisions = [
  "approved",
  "cancelled",
  "timeout_proceed",
  "timeout_abort",
] as const;
export type PipelineGateDecision = (typeof pipelineGateDecisions)[number];

/**
 * A gate checkpoint was resolved — by a keyboard tap (`approved` /
 * `cancelled`) or by the waiter's timeout action. Consumed by
 * `pipeline-gate-resolver`, which moves the run out of `waiting_gate` and
 * advances or cancels it, then emits `pipeline/gate.settled`.
 *
 * Its id carries the decision as well as the gate: a tap and a timeout racing
 * for the same gate are different events, both reach the resolver, and its
 * conditional `waiting_gate → running` transition picks the winner, so a
 * losing tap still hears that it came too late.
 */
export const pipelineGateResolved = eventType("pipeline/gate.resolved", {
  schema: z.object({
    runId: z.string(),
    gateKey: z.string(),
    /** The run's conversation — where the resolver reports a failure or a late tap. */
    conversationId: z.string(),
    decision: z.enum(pipelineGateDecisions),
  }),
});

export type PipelineGateResolvedData = z.infer<typeof pipelineGateResolved.schema>;

/**
 * A tap's resolution, one id per intent: this decision on this gate. A
 * repeated tap of the same button lands on the same id, so it re-sends a
 * failed send and is dropped once delivered.
 */
export function buildPipelineGateTapEvent(
  data: PipelineGateResolvedData & { decision: "approved" | "cancelled" },
) {
  return {
    ...pipelineGateResolved.create(data),
    id: `pipeline-gate-resolved-${data.gateKey}-${data.decision}`,
  };
}

/**
 * The run has left this gate. `pipeline-gate-resolver` emits it once its
 * resolution has committed, or once it finds the run moved on after its
 * resolution failed; the gate's waiter cancels on it. A resolution that fails
 * before committing emits nothing, so the gate's timeout stays armed.
 */
export const pipelineGateSettled = eventType("pipeline/gate.settled", {
  schema: z.object({
    runId: z.string(),
    gateKey: z.string(),
  }),
});

/**
 * Direct channel — external clients emit this to send messages.
 * The direct-inbound Inngest function translates to inbound/arrived.
 */
export const directInbound = eventType("adapter/direct/inbound", {
  schema: z.object({
    platformAddress: z.string(),
    text: z.string(),
    platformTs: z.string(), // ISO timestamp
  }),
});

/**
 * Direct channel — emitted when a response is ready for a direct-channel session.
 * External clients can poll for this or use DB polling.
 *
 * `images` is included when the agent generated images (base64-encoded, since
 * events must serialize). Console clients opt into rendering.
 */
export const directOutbound = eventType("adapter/direct/outbound", {
  schema: z.object({
    platformAddress: z.string(),
    content: z.string(),
    images: z
      .array(
        z.object({
          data: z.string(), // base64
          mediaType: z.string(),
        }),
      )
      .optional(),
    /**
     * Voice payload — present when the orchestrator has TTS'd the reply
     * and sent it through the session's `sendVoice`.
     *
     * Voice rides on a *separate* `directOutbound` event with `content: ""`
     * (correlated to the just-delivered text by `platformAddress`). The
     * asymmetry vs. images — which ride on the same event as the rendered
     * text — is intentional: the voice clip is its own delivery row
     * (`reply_deliveries.part = 'voice'`), sent apart from the text,
     * so there is no single-emit point where both can be packed together.
     * Console clients should treat a content-empty + voice-present event
     * as "play the audio, don't render an empty bubble."
     */
    voice: z
      .object({
        data: z.string(), // base64
        mediaType: z.string(),
      })
      .optional(),
  }),
});
