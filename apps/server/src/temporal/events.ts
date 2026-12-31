import { match, P } from "ts-pattern";
import { z } from "zod";
import { eventType } from "./event-type.js";

/**
 * Fired when an adapter has persisted an inbound message.
 * It arrives in the debounce router's window and cancels the idle timer.
 * Adapter has already resolved the session and persisted the inbound —
 * the event carries IDs, not raw content.
 */
export const inboundArrived = eventType("inbound/arrived", {
  schema: z.object({
    conversationId: z.string(),
    inboundMessageId: z.string(),
  }),
});

export type InboundArrivedData = z.infer<typeof inboundArrived.schema>;

/**
 * Build an `inbound/arrived` event payload with an `id` keyed on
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
 * inline by the DeliveryRouter. Consumed by the idle timer.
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
 * Turns of the conversation wait for the Observer beyond the last fire's cap
 * (design/observation.md → Follow-ups). `chain` counts the follow-ups since
 * the idle fire, `/reflect` or catch-up that started them.
 */
export const observerBacklog = eventType("observer/backlog", {
  schema: z.object({
    conversationId: z.string(),
    chain: z.number().int().nonnegative(),
  }),
});

/**
 * An `observer/backlog` to send in `delaySeconds`, which `observer-backlog-delay`
 * sleeps out. `runId` names what asked for it: an Observer run, or one
 * conversation of a catch-up.
 */
export const observerBacklogDelayed = eventType("observer/backlog-delayed", {
  schema: observerBacklog.schema.extend({
    runId: z.string(),
    delaySeconds: z.number().int().nonnegative(),
  }),
});

/**
 * A streak's first failure armed a cooldown (design/turn-batching.md → After
 * a failure): recorded with the arming write that sets `consecutiveFailures`
 * to 1, and `cooldown-lapse-wake` runs once per arming write on it. `writeKey`
 * is that write's key, which the epoch's blob holds; `maxChecks` and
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
  "prompt_failed",
] as const;

/**
 * Fired when a boundary hold has been resolved — by user button tap,
 * by `/new` or `/resume` during the hold, by waiter timeout falling back
 * to "fresh", or by the adapter when its buttons couldn't be shown. Cancels the waiter and starts `boundary-prompt-edit`,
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
 * `/repair`'s retry-now for a paused turn (design/turn-workflow.md →
 * Pauses): recorded, owed, in the repair's transaction for the generation it
 * read, and sent by `resume-paused-turn` as `turnControl { resume_now }`.
 */
export const TurnResumeRequestedSchema = z
  .object({
    conversationId: z.string(),
    turnId: z.string(),
    generation: z.number().int().min(1),
  })
  .strict();

export const turnResumeRequested = eventType("turn/resume.requested", {
  schema: TurnResumeRequestedSchema,
});

/** The `turn/resume.requested` for a pause, with id `turn-resume-<turnId>-<generation>`: one per pause. */
export function buildTurnResumeRequestedEvent(data: z.infer<typeof TurnResumeRequestedSchema>) {
  return {
    ...turnResumeRequested.create(data),
    id: `turn-resume-${data.turnId}-${data.generation}`,
  };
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
 * a profile with `coding_autoapprove_mode='on'` and for
 * automated triggers, which have no interactive gate. The execute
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
 * Coding delegation — a verify run granted fix pass `fixPass`, after a failed
 * suite or the skills repo's pre-submit refusal (design/coding-delegation.md →
 * Tests without credentials → State machine). The execute orchestrator takes
 * it as its second trigger. It carries no findings: the fix session reads them
 * from the row.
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
  "usage_limited",
  "no_plan_produced",
  "claude_auth_failed",
  "push_failed",
  "branch_conflict",
  "auth_failed",
  "stage_failed",
  "install_failed",
  "install_unavailable",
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
 * (design/coding-delegation.md → Skills-repo pre-submit → Announcing).
 * `coding-failure-notice` posts it to every active session on
 * `conversationId` as a coding-task failure, so a `skills/deploy/outcome`
 * stays a register's deploy alone. It reads the failure's detail and the pushed
 * branch from the task row, so neither is in the event.
 */
export const codingTaskFailureNotice = eventType("coding/task/failure-notice", {
  schema: z.object({
    conversationId: z.string(),
    taskId: z.string(),
    reason: z.enum(codingTaskFailureReasons),
  }),
});

export type CodingTaskFailureNoticeData = z.infer<typeof codingTaskFailureNotice.schema>;

/**
 * Build a `coding/task/failure-notice` event. The `id` names the notice's run,
 * so a re-run of the emitting activity after a lost result posts nothing twice.
 */
export function buildCodingTaskFailureNoticeEvent(data: CodingTaskFailureNoticeData) {
  return { ...codingTaskFailureNotice.create(data), id: `failure-notice-${data.taskId}` };
}

/**
 * A register's deploy, `live` or `pending_approval`, to post in the
 * conversation that asked for it (design/skills-deploy.md → Notifications and undo).
 * `skill-deploy-outcome` reads what the message shows from the deploy's row
 * and its version's manifest, so the event carries ids alone. A rejection has
 * no deploy and no event.
 */
export const skillsDeployOutcome = eventType("skills/deploy/outcome", {
  schema: z.strictObject({
    conversationId: z.string(),
    /** The `skill_deploys` row. */
    deployId: z.string(),
  }),
});

export type SkillsDeployOutcomeData = z.infer<typeof skillsDeployOutcome.schema>;

/** Build a `skills/deploy/outcome` event under `skill-deploy-outcome-<deployId>`: a deploy is announced once. */
export function buildSkillsDeployOutcomeEvent(data: SkillsDeployOutcomeData) {
  return { ...skillsDeployOutcome.create(data), id: `skill-deploy-outcome-${data.deployId}` };
}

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
 * `schedule_fires` row the `scheduled-task-ticker` wrote. The fire
 * function's admission reads the task's user, profile and prompt from the
 * row, and the fire's state from its own (design/scheduling.md → Fires).
 *
 * The event `id` is `${taskId}:${scheduledFor}`, the fire's key
 * (`buildScheduledTaskFireEvent`): the ticker owes it with the advance, on
 * the fire's insert arm only (design/owed-events.md), and a republish
 * lands on the same run.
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
 * Owed by the `skill-cron-ticker` (1-min cron) with each `schedule_fires` row
 * it writes for a skill. The fire handler resolves the skill by id, skips if
 * it has been disabled/deregistered since the tick locked the row, and
 * otherwise invokes the skill with empty inputs.
 *
 * The event `id` is `${skillId}:${scheduledFor}`, from the row
 * (`buildSkillCronFireEvent`): the ticker owes it with the advance
 * (design/owed-events.md), and a republish lands on the same run.
 *
 * `gitSha` is the deploy pinned at lock time. The fire handler does not
 * enforce it against the current row's `git_sha` — `runner.invoke` reads
 * whatever sha `main` points at, which is the same semantics as a manual
 * agent invocation. A rollback between tick and fire is observable in the
 * `skill_runs` row (different sha than the event payload).
 */
export const skillCronFire = eventType("skills/cron.fire", {
  schema: z.object({
    skillId: z.string(),
    gitSha: z.string(),
    scheduledFor: z.string(), // ISO 8601 UTC
    /** The slot's `schedule_fires` row; absent on an event owed before fires had rows. */
    fireId: z.string().optional(),
  }),
});

export type SkillCronFireData = z.infer<typeof skillCronFire.schema>;

export function buildSkillCronFireEvent(data: SkillCronFireData) {
  return { ...skillCronFire.create(data), id: `${data.skillId}:${data.scheduledFor}` };
}

/**
 * The operator's retry of a skill's fire, under an id of its own: the engine
 * drops a repeated one within its retention. `requestId` is minted once per
 * command; the run's key is the slot's, so however many retries deliver one run.
 */
export function buildSkillCronFireRetry(data: SkillCronFireData, requestId: string) {
  const event = buildSkillCronFireEvent(data);
  return { ...event, id: `${event.id}:retry:${requestId}` };
}

/**
 * A scheduled skill run returned something to tell its user, owed by the
 * transaction that finishes the run (design/skills-runs.md → Scheduled results).
 * `skill-run-returned` reads the result from the run's row, so the event
 * carries ids alone.
 */
export const skillRunReturned = eventType("skills/run.returned", {
  schema: z.strictObject({ skillId: z.string(), runId: z.string() }),
});

export type SkillRunReturnedData = z.infer<typeof skillRunReturned.schema>;

/** Build a `skills/run.returned` event under `skill-run-returned-<runId>`: a run finishes once. */
export function buildSkillRunReturnedEvent(data: SkillRunReturnedData) {
  return { ...skillRunReturned.create(data), id: `skill-run-returned-${data.runId}` };
}

// --- User-defined pipelines (design/pipelines.md → Execution Model) ---

/**
 * One stage of a pipeline run is due, owed by the transaction that puts the
 * run at the stage. Consumed by `pipeline-stage-runner`, which executes exactly
 * the named stage against the run row and then moves the run to its next stage,
 * parks it on a gate, or ends it.
 *
 * The data is the run's cursor and nothing of its content: a stage is named by
 * `stageIndex`, its position in the run's pinned definition, never by its slug.
 * `iteration` is the loop counter the run sat at when the stage was
 * scheduled, always 0 while loops are unsupported.
 */
export const pipelineStageDue = eventType("pipeline/stage.due", {
  schema: z.object({
    runId: z.string(),
    stageIndex: z.number().int().nonnegative(),
    iteration: z.number().int().nonnegative(),
    /** The run's own conversation, whose turns the stage shares a queue with. */
    conversationId: z.string(),
  }),
});

export type PipelineStageDueData = z.infer<typeof pipelineStageDue.schema>;

/** Keyed on the cursor: one stage execution per (run, stage, iteration). */
export function buildPipelineStageDueEvent(data: PipelineStageDueData) {
  return {
    ...pipelineStageDue.create(data),
    id: `pipeline-stage-due-${data.runId}-${data.stageIndex}-${data.iteration}`,
  };
}

/**
 * {@link buildPipelineStageDueEvent} for `cogmo pipeline resume`, whose job is
 * another than the cursor's own. `resumeId` is minted once per operator
 * request.
 */
export function buildPipelineStageResumeEvent(data: PipelineStageDueData & { resumeId: string }) {
  const { resumeId, ...cursor } = data;
  const due = buildPipelineStageDueEvent(cursor);
  return { ...due, id: `${due.id}:resume-${resumeId}` };
}

/**
 * {@link buildPipelineStageDueEvent} for a handover's re-arm, whose job is
 * another than any the cursor had: `handoverId` is the
 * `orchestration_cutovers` row's.
 */
export function buildPipelineStageHandoverEvent(
  data: PipelineStageDueData & { handoverId: string },
) {
  const { handoverId, ...cursor } = data;
  const due = buildPipelineStageDueEvent(cursor);
  return { ...due, id: `${due.id}:handover-${handoverId}` };
}

/** Identifies one gate checkpoint: `<runId>:<stageIndex>:<iteration>`. */
export function pipelineGateKey(runId: string, stageIndex: number, iteration: number): string {
  return `${runId}:${stageIndex}:${iteration}`;
}

/** Split a gate key back into the cursor it names. Run ids are UUIDs, so no part carries a colon. */
export function parsePipelineGateKey(gateKey: string): { stageIndex: number; iteration: number } {
  const parts = gateKey.split(":");
  return { stageIndex: Number(parts.at(-2)), iteration: Number(parts.at(-1)) };
}

/** Identifies one waiter of a gate; the waiter's workflow id and its cancel both key on it. */
export function pipelineGateWaiterKey(gateKey: string, waiter: number): string {
  return `${gateKey}:w${waiter}`;
}

/**
 * A run is parked on a `gate` stage (`status = waiting_gate`) with a new
 * waiter. Two independent consumers: `pipeline-gate-waiter` sleeps out the
 * timeout (re-arming for reminders) and resolves with the declared
 * `onTimeout` action, and `pipeline-gate-prompt` posts the Approve / Cancel
 * keyboard through the run conversation's channels, for waiter 0 alone.
 *
 * `waiter` is the generation in the run's `gate` checkpoint: 0 at the park,
 * one more for each `cogmo pipeline resume` and each pass of a handover's re-arm.
 */
export const pipelineGatePending = eventType("pipeline/gate.pending", {
  schema: z.object({
    runId: z.string(),
    gateKey: z.string(),
    waiter: z.number().int().nonnegative(),
    conversationId: z.string(),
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

/** Keyed on the gate and its waiter: the waiter's run id and every id it emits derive from it. */
export function buildPipelineGatePendingEvent(data: PipelineGatePendingData) {
  return {
    ...pipelineGatePending.create(data),
    id: `pipeline-gate-pending-${pipelineGateWaiterKey(data.gateKey, data.waiter)}`,
  };
}

const pipelineGateTapDecisions = ["approved", "cancelled"] as const;
const pipelineGateTimeoutDecisions = ["timeout_proceed", "timeout_abort"] as const;
export type PipelineGateTapDecision = (typeof pipelineGateTapDecisions)[number];
export type PipelineGateTimeoutDecision = (typeof pipelineGateTimeoutDecisions)[number];
export type PipelineGateDecision = PipelineGateTapDecision | PipelineGateTimeoutDecision;

const GateResolvedBaseSchema = z.object({
  runId: z.string(),
  gateKey: z.string(),
});

/**
 * A gate checkpoint was resolved — by a keyboard tap (`approved` /
 * `cancelled`) or by a waiter's timeout action, which names its `waiter`.
 * Consumed by `pipeline-gate-resolver`, which moves the run out of
 * `waiting_gate` and advances or cancels it. A timeout applies only from the
 * run's current waiter; a tap applies whatever the waiter.
 *
 * A tap's id carries the decision as well as the gate: a tap and a timeout
 * racing for the same gate are different events, both reach the resolver, and
 * its conditional `waiting_gate → running` transition picks the winner, so a
 * losing tap still hears that it came too late.
 */
export const pipelineGateResolved = eventType("pipeline/gate.resolved", {
  schema: z.discriminatedUnion("decision", [
    GateResolvedBaseSchema.extend({ decision: z.enum(pipelineGateTapDecisions) }),
    GateResolvedBaseSchema.extend({
      decision: z.enum(pipelineGateTimeoutDecisions),
      waiter: z.number().int().nonnegative(),
    }),
  ]),
});

/**
 * A tap's resolution, one id per intent: this decision on this gate. A
 * repeated tap of the same button lands on the same id, so it re-sends a
 * failed send and is dropped once delivered.
 */
export function buildPipelineGateTapEvent(
  data: z.infer<typeof GateResolvedBaseSchema> & { decision: PipelineGateTapDecision },
) {
  return {
    ...pipelineGateResolved.create(data),
    id: `pipeline-gate-resolved-${data.gateKey}-${data.decision}`,
  };
}

/**
 * The run has left this gate. Owed by the resolution that claims it, in the
 * claim's transaction, for the waiter it found; that waiter cancels on it. A
 * resolution that fails before committing owes nothing, so the gate's timeout
 * stays armed.
 */
export const pipelineGateSettled = eventType("pipeline/gate.settled", {
  schema: z.object({
    gateKey: z.string(),
    waiter: z.number().int().nonnegative(),
  }),
});

export function buildPipelineGateSettledEvent(data: z.infer<typeof pipelineGateSettled.schema>) {
  return {
    ...pipelineGateSettled.create(data),
    id: `pipeline-gate-settled-${pipelineGateWaiterKey(data.gateKey, data.waiter)}`,
  };
}

/**
 * A skill draft's wake: read the row again, and nothing else
 * (design/skill-drafts.md → The wake). Every edge transition owes one, and
 * the approve or deny of the deploy a draft waits on.
 */
export const skillDraftWake = eventType("skills/draft.wake", {
  schema: z.object({ draftId: z.string() }),
});

/**
 * What owes a draft's wake: the edge, with the park it leaves (`tap`) or makes
 * (`revise`), the approve or deny of the deploy it waits on, or a `run` over
 * every open draft: the hourly sweep's, or a Temporal rebuild's.
 */
type SkillDraftWakeCause =
  | { kind: "insert" }
  | { kind: "abandon" }
  | { kind: "tap" | "revise"; parkSeq: number }
  | { kind: "deploy"; deployId: string }
  | { kind: "run"; runId: string };

/** Build a `skills/draft.wake` under `skill-draft-wake-<draftId>-<cause>`, which happens once. */
export function buildSkillDraftWakeEvent(data: { draftId: string; cause: SkillDraftWakeCause }) {
  const suffix = match(data.cause)
    .with({ kind: "insert" }, { kind: "abandon" }, ({ kind }) => kind)
    .with({ kind: "tap" }, { kind: "revise" }, ({ kind, parkSeq }) => `${kind}-p${parkSeq}`)
    .with({ kind: "deploy" }, ({ kind, deployId }) => `${kind}-${deployId}`)
    .with({ kind: "run" }, ({ runId }) => runId)
    .exhaustive();
  return {
    ...skillDraftWake.create({ draftId: data.draftId }),
    id: `skill-draft-wake-${data.draftId}-${suffix}`,
  };
}
