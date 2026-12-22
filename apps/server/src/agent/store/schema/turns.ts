import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { z } from "zod";
import { jsonbZod, pk, ts } from "../../../db/helpers.js";
import {
  ContentBlockSchema,
  InputTransformationSchema,
  MessageContentSchema,
} from "../../../llm/types.js";
import { RequestHeadSchema } from "../../transcript-head.js";
import { TURN_SOURCES } from "../../turn-authority.js";
import { conversations } from "./conversations.js";
import { messages } from "./transcript.js";

/**
 * Where a turn is (design/turn-workflow.md → States). `open` and `paused` hold
 * the conversation.
 */
export const turnStatus = pgEnum("turn_status", [
  "open",
  "completed",
  "failed",
  "paused",
  "interrupted",
]);
export type TurnStatusValue = (typeof turnStatus.enumValues)[number];

/** Why a turn is paused: the pausing kind its provider call ran out of attempts with. */
export const turnPauseReason = pgEnum("turn_pause_reason", [
  "auth",
  "billing",
  "provider_unavailable",
  "timed_out",
]);
export type TurnPauseReasonValue = (typeof turnPauseReason.enumValues)[number];

/**
 * Why a turn failed: a reported run (`internal`), an owner that ended with no
 * report or was lost with Temporal's state (`abandoned`), an admission replay that found every inbound row
 * deleted with its channel (`rows_deleted`), a request the provider
 * refused (`bad_request`, terminal), a provider failure at the pause ceiling
 * (`auth`, `billing`, `provider_unavailable`, `timed_out`), a native
 * cancel or termination (`cancelled`, `terminated`), an operator's abandon
 * (`operator`), or an interrupt before the turn's user row (`released`). See
 * design/turn-workflow.md → `turns`.
 */
export const turnFailureKind = pgEnum("turn_failure_kind", [
  "internal",
  "abandoned",
  "rows_deleted",
  "bad_request",
  "auth",
  "billing",
  "provider_unavailable",
  "timed_out",
  "cancelled",
  "terminated",
  "operator",
  "released",
]);
export type TurnFailureKindValue = (typeof turnFailureKind.enumValues)[number];

/**
 * The class of every inbound of a turn, one per batch: `user` and `scheduled`
 * rows a chat turn admitted, or the `exempt` prompt of a `pipeline` stage's
 * turn (design/stage-workflow.md → Storage).
 */
export const turnBatchSource = pgEnum("turn_batch_source", TURN_SOURCES);
export type TurnBatchSourceValue = (typeof turnBatchSource.enumValues)[number];

/**
 * Whether a settled turn owes the `inbound/ready` that wakes the rows it left,
 * and whether it was spent: `redriven` once the reconciler recorded it again,
 * which Consume spends as it spends `owed`.
 */
export const turnSettlementWake = pgEnum("turn_settlement_wake", [
  "none",
  "owed",
  "consumed",
  "redriven",
]);
export type TurnSettlementWakeValue = (typeof turnSettlementWake.enumValues)[number];

/**
 * One turn's execution record (design/turn-batching.md → Schema): its execution key, its status, the inbound ids it admitted
 * (never updated) and the rows it wrote. Each per-state CHECK names its
 * states as a list. Rows are kept: once a batch's inbounds are released, the
 * row is the only record of its membership.
 */
export const turns = pgTable(
  "turns",
  {
    id: pk(),
    // The turn workflow's id, or `inngest:<runId>` on a turn from before the major.
    executionKey: text("execution_key").notNull().unique("uq_turns_execution_key"),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id),
    status: turnStatus("status").notNull(),
    batchSource: turnBatchSource("batch_source").notNull(),
    // Set exactly in `failed` (chk_turns_failure_kind).
    failureKind: turnFailureKind("failure_kind"),
    // Set exactly in `paused` (chk_turns_pause_reason).
    pauseReason: turnPauseReason("pause_reason"),
    // Never updated; never empty (chk_turns_inbound_ids).
    inboundIds: uuid("inbound_ids").array().notNull(),
    // Rows other wakes authorised while the turn was open; may be empty.
    deferredIds: uuid("deferred_ids").array().notNull(),
    settlementWake: turnSettlementWake("settlement_wake").notNull(),
    // Null: the turn probed no elapsed cooldown. Else its `lastErroredAt`.
    probedCooldownEpoch: text("probed_cooldown_epoch"),
    // Null until the turn's user row is written; set in `completed` and `interrupted`.
    userMessageId: uuid("user_message_id").references(() => messages.id),
    // Set exactly in `completed` and `interrupted` (chk_turns_reply).
    replyMessageId: uuid("reply_message_id").references(() => messages.id),
    // The pause generation: 0 before any pause, the count of pauses after.
    pauses: integer("pauses").notNull(),
    // Null until the turn's first resume; then its latest, from which liveness ages an open turn.
    resumedAt: timestamp("resumed_at", { withTimezone: true }),
    // The `inbound/ready` id that asked the turn to stop; set once, never cleared.
    interruptWakeId: text("interrupt_wake_id"),
    createdAt: ts(),
  },
  (t) => [
    // The invariant the conversation write upholds; it decides nothing.
    uniqueIndex("uq_turns_open").on(t.conversationId).where(sql`status IN ('open', 'paused')`),
    // The reconciler's scan for settlement wakes never admitted.
    index("turns_settlement_owed_idx").on(t.createdAt).where(sql`settlement_wake = 'owed'`),
    // One request per wake: a retried route finds its answer by the wake's id.
    uniqueIndex("uq_turns_interrupt_wake")
      .on(t.interruptWakeId)
      .where(sql`interrupt_wake_id IS NOT NULL`),
    check("chk_turns_inbound_ids", sql`cardinality(${t.inboundIds}) > 0`),
    check("chk_turns_pauses", sql`${t.pauses} >= 0`),
    // Only a `user` turn is interrupted.
    check("chk_turns_interrupt", sql`${t.interruptWakeId} IS NULL OR ${t.batchSource} = 'user'`),
    check(
      "chk_turns_failure_kind",
      sql`(${t.status} IN ('failed')) = (${t.failureKind} IS NOT NULL)`,
    ),
    check(
      "chk_turns_pause_reason",
      sql`(${t.status} IN ('paused')) = (${t.pauseReason} IS NOT NULL)`,
    ),
    check(
      "chk_turns_reply",
      sql`(${t.status} IN ('completed', 'interrupted')) = (${t.replyMessageId} IS NOT NULL)`,
    ),
    check(
      "chk_turns_user_message",
      sql`${t.status} NOT IN ('completed', 'interrupted') OR ${t.userMessageId} IS NOT NULL`,
    ),
    // An interrupted turn was asked to stop.
    check(
      "chk_turns_interrupted",
      sql`${t.status} NOT IN ('interrupted') OR ${t.interruptWakeId} IS NOT NULL`,
    ),
    // A released turn was asked to stop before its user row.
    check(
      "chk_turns_released",
      sql`${t.failureKind} IS DISTINCT FROM 'released' OR (${t.interruptWakeId} IS NOT NULL AND ${t.userMessageId} IS NULL)`,
    ),
    // Every exit owes the wake for its deferred rows, and an abandoned or
    // released turn for its own. `failure_kind` is NULL outside `failed`, so
    // its term sits under the `failed` guard, which keeps the predicate from
    // reading NULL.
    check(
      "chk_turns_settlement_wake",
      sql`(${t.settlementWake} <> 'none') = (${t.status} IN ('completed', 'interrupted', 'failed') AND (cardinality(${t.deferredIds}) > 0 OR (${t.status} IN ('failed') AND ${t.failureKind} IN ('abandoned', 'released'))))`,
    ),
  ],
);

// --- The turn's child rows (design/turn-workflow.md → Storage) ---

const SnapshotSchema = z
  .object({ profileId: z.string(), model: z.string(), summarizationModel: z.string() })
  .strict();

const CoreMemoryScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  z.object({ kind: z.literal("unclassed") }).strict(),
  z
    .object({ kind: z.literal("classed"), profileClass: z.string(), restricted: z.boolean() })
    .strict(),
]);

const LimitsSourceSchema = z.enum(["db", "litellm", "default"]);

const FrozenModelLimitsSchema = z
  .object({
    contextWindow: z.number().int().positive(),
    maxOutputTokens: z.number().int().positive(),
    contextWindowSource: LimitsSourceSchema,
    maxOutputTokensSource: LimitsSourceSchema,
    attachments: z
      .object({
        requestBytes: z.number().int().nonnegative(),
        images: z.number().int().nonnegative(),
        textDocumentBytes: z.number().int().positive().optional(),
      })
      .strict(),
    compaction: z
      .object({
        clearToolResults: z
          .object({
            triggerTokens: z.number().int().nonnegative(),
            keep: z.number().int().nonnegative(),
            clearAtLeastTokens: z.number().int().nonnegative(),
          })
          .strict(),
        summarizeAboveTokens: z.number().int().nonnegative(),
        truncateAboveTokens: z.number().int().nonnegative(),
        skipCountingBelowTokens: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();

/**
 * What compaction did to a turn's view that its rows can't reproduce: the
 * view is `summary`, when set, then the rows from `keptFromMessageId` on, and
 * without a summary leads with the truncation marker when the first of those
 * rows is not a user row (design/turn-workflow.md → `turn_inputs`).
 */
const ViewRewriteSchema = z
  .object({ summary: z.string().nullable(), keptFromMessageId: z.string() })
  .strict();
export type ViewRewrite = z.infer<typeof ViewRewriteSchema>;

/**
 * The system prompt a turn sends: its epoch's snapshot row, or the text a
 * stage turn assembled over its own tools, which opens no epoch
 * (design/stage-workflow.md → Storage).
 */
const PromptPinSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("epoch"), snapshotId: z.string() }).strict(),
  z.object({ kind: z.literal("own"), rendered: z.string() }).strict(),
]);

/**
 * `turn_inputs.inputs`: what `prepareTurn` freezes for every later activity
 * of the turn. `lastTokens` is the previous reply's usage, null before the
 * first. The pins fix the view every iteration renders: the cutoff of the
 * summary its rows load under (null for none), the attachment cutoff, the
 * system prompt, and the rewrite the rows can't reproduce (null when they
 * reproduce the view).
 */
export const FrozenTurnInputsSchema = z
  .object({
    snapshot: SnapshotSchema,
    toolTable: z.string(),
    voiceMode: z.boolean(),
    coreMemoryScope: CoreMemoryScopeSchema,
    limits: FrozenModelLimitsSchema,
    lastTokens: z
      .object({ inputTokens: z.number().int().nullable(), outputTokens: z.number().int() })
      .strict()
      .nullable(),
    pins: z
      .object({
        compactionCutoff: z.string().nullable(),
        attachmentCutoff: z.string().nullable(),
        prompt: PromptPinSchema,
        viewRewrite: ViewRewriteSchema.nullable(),
      })
      .strict(),
  })
  .strict();
export type FrozenTurnInputsValue = z.infer<typeof FrozenTurnInputsSchema>;

/** One frozen-inputs row per turn, written once by `prepareTurn`. */
export const turnInputs = pgTable("turn_inputs", {
  id: pk(),
  turnId: uuid("turn_id")
    .notNull()
    .unique("uq_turn_inputs_turn")
    .references(() => turns.id),
  inputs: jsonbZod("inputs", FrozenTurnInputsSchema).notNull(),
  createdAt: ts(),
});

/** Where an iteration is. See design/turn-workflow.md → Iteration. */
export const turnIterationStatus = pgEnum("turn_iteration_status", [
  "open",
  "awaiting_tools",
  "completed",
  "degraded",
  "failed",
  "interrupted",
]);

/** Why an iteration ended the turn on the degraded off-ramp, set exactly in `degraded`. */
export const turnDegradeReason = pgEnum("turn_degrade_reason", [
  "empty_end_turn",
  "stream_truncation",
  "refusal",
  "context_overflow",
  "max_tokens",
  "stuck_loop",
  "stuck_loop_cumulative",
  "iteration_cap",
]);
export type TurnDegradeReasonValue = (typeof turnDegradeReason.enumValues)[number];

/** What one attempt forwarded to the stream: every text delta concatenated, every tool start's id. */
const EmittedLedgerSchema = z
  .object({ text: z.string(), toolUseIds: z.array(z.string()) })
  .strict();

const UsageSchema = z
  .object({
    inputTokens: z.number().int(),
    outputTokens: z.number().int(),
    cacheReadTokens: z.number().int().optional(),
    cacheCreationTokens: z.number().int().optional(),
    reasoningTokens: z.number().int().optional(),
  })
  .strict();

/** A degrade reason the classifier can name: every one but `iteration_cap`, which `insertCapIteration` writes. */
const DegradeSubtypeSchema = z.enum(turnDegradeReason.enumValues).exclude(["iteration_cap"]);

/** The post-stream classifier's verdict on a drained response (`classifyPostStream`). */
const PostStreamVerdictSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ok") }).strict(),
  z
    .object({
      kind: z.literal("repair"),
      subtype: z.enum(["empty_end_turn", "stream_truncation", "max_tokens"]),
      instructions: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("continuation_prompt"), text: z.string() }).strict(),
        z.object({ kind: z.literal("stream_replay") }).strict(),
        z
          .object({
            kind: z.literal("tool_args_cut_off"),
            toolUseId: z.string(),
            toolName: z.string(),
          })
          .strict(),
      ]),
    })
    .strict(),
  z
    .object({ kind: z.literal("degrade"), reason: z.string(), subtype: DegradeSubtypeSchema })
    .strict(),
  z.object({ kind: z.literal("truncated") }).strict(),
]);

const MessageSchema = z
  .object({ role: z.enum(["user", "assistant"]), content: MessageContentSchema })
  .strict();

/** A drained response: everything the turn rebuilds the iteration from, with no provider call. */
const DrainedOutcomeSchema = z
  .object({
    kind: z.literal("drained"),
    /** Tool inputs in canonical key order (`ToolUseBlockSchema`). */
    content: z.array(ContentBlockSchema),
    stopReason: z.enum(["end_turn", "tool_use", "max_tokens", "refusal", "context_overflow"]),
    model: z.string(),
    usage: UsageSchema,
    /** The repair budget the response consumed: a stream replay recovered it. */
    repaired: z.literal("stream_truncation").nullable(),
    emitted: EmittedLedgerSchema,
    head: RequestHeadSchema,
    /** What the provider reported changing in the request's input; absent when it reports nothing. */
    transformations: z.array(InputTransformationSchema).optional(),
    verdict: PostStreamVerdictSchema,
    /** The messages a repair appended for the next iteration, in order. */
    syntheticMessages: z.array(MessageSchema),
  })
  .strict();

/** What an attempt checkpointed before no response drained: the head is absent when it sent none. */
const PartialOutcomeSchema = z
  .object({
    kind: z.literal("partial"),
    emitted: EmittedLedgerSchema,
    head: RequestHeadSchema.optional(),
  })
  .strict();

/** `turn_iterations.outcome`; `chk_turn_iterations_outcome` ties its kind to the status. */
export const TurnIterationOutcomeSchema = z.discriminatedUnion("kind", [
  DrainedOutcomeSchema,
  PartialOutcomeSchema,
]);
export type TurnIterationOutcomeValue = z.infer<typeof TurnIterationOutcomeSchema>;

/**
 * One model call of a turn, `(turn_id, iteration)`, and its outcome, written
 * only by the lease that last claimed the row. See design/turn-workflow.md →
 * `turn_iterations`, → Iteration.
 */
export const turnIterations = pgTable(
  "turn_iterations",
  {
    id: pk(),
    turnId: uuid("turn_id")
      .notNull()
      .references(() => turns.id),
    iteration: integer("iteration").notNull(),
    lease: integer("lease").notNull(),
    status: turnIterationStatus("status").notNull(),
    // Null in `open`, optional in `failed`, `partial` in `interrupted`; its kind
    // follows the status (chk_turn_iterations_outcome).
    outcome: jsonbZod("outcome", TurnIterationOutcomeSchema),
    // Set exactly in `degraded` (chk_turn_iterations_degrade).
    degradeReason: turnDegradeReason("degrade_reason"),
    // Written once, by `degradedReply`, only in `degraded`.
    apology: text("apology"),
    createdAt: ts(),
  },
  (t) => [
    unique("uq_turn_iterations_turn_iteration").on(t.turnId, t.iteration),
    check("chk_turn_iterations_iteration", sql`${t.iteration} >= 1`),
    check("chk_turn_iterations_lease", sql`${t.lease} >= 1`),
    check(
      "chk_turn_iterations_outcome",
      sql`CASE ${t.status}
        WHEN 'open' THEN ${t.outcome} IS NULL
        WHEN 'failed' THEN ${t.outcome} IS NULL OR COALESCE(${t.outcome}->>'kind', '') IN ('drained', 'partial')
        WHEN 'degraded' THEN COALESCE(${t.outcome}->>'kind', '') =
          CASE WHEN ${t.degradeReason} IN ('stuck_loop', 'stuck_loop_cumulative') THEN 'drained' ELSE 'partial' END
        WHEN 'interrupted' THEN COALESCE(${t.outcome}->>'kind', '') = 'partial'
        ELSE COALESCE(${t.outcome}->>'kind', '') = 'drained' END`,
    ),
    check(
      "chk_turn_iterations_degrade",
      sql`(${t.status} IN ('degraded')) = (${t.degradeReason} IS NOT NULL)`,
    ),
    check("chk_turn_iterations_apology", sql`${t.apology} IS NULL OR ${t.status} IN ('degraded')`),
  ],
);

/** Where a tool call is. See design/turn-workflow.md → Tool call. */
export const turnToolResultStatus = pgEnum("turn_tool_result_status", [
  "started",
  "settled",
  "synthetic",
]);

/** Why a position's result was written without running its handler, set exactly in `synthetic`. */
export const turnToolSyntheticReason = pgEnum("turn_tool_synthetic_reason", [
  "volume_nudge",
  "cut_off",
  "unknown_tool",
  "not_started",
  "call_cap",
]);
export type TurnToolSyntheticReasonValue = (typeof turnToolSyntheticReason.enumValues)[number];

/**
 * `turn_tool_results.outcome`. `unknown`: no attempt settled, so the effect
 * may or may not have happened, and the model is told so. `rejected` carries a
 * `reason` where the turn's authority refused the call before its handler ran.
 */
export const TurnToolOutcomeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ok"), content: z.string() }).strict(),
  z
    .object({
      kind: z.literal("rejected"),
      message: z.string(),
      reason: z.enum(["needs_user_turn"]).exactOptional(),
    })
    .strict(),
  z.object({ kind: z.literal("error"), message: z.string() }).strict(),
  z.object({ kind: z.literal("unknown") }).strict(),
  z.object({ kind: z.literal("synthetic"), content: z.string() }).strict(),
]);
export type TurnToolOutcomeValue = z.infer<typeof TurnToolOutcomeSchema>;

/**
 * One tool call of an iteration, `(turn_id, iteration, position)`: its
 * `started` row is the durable tool-start marker, written before the handler
 * runs. See design/turn-workflow.md → `turn_tool_results`, → Tool call.
 */
export const turnToolResults = pgTable(
  "turn_tool_results",
  {
    id: pk(),
    turnId: uuid("turn_id").notNull(),
    iteration: integer("iteration").notNull(),
    position: integer("position").notNull(),
    lease: integer("lease").notNull(),
    toolUseId: text("tool_use_id").notNull(),
    toolName: text("tool_name").notNull(),
    status: turnToolResultStatus("status").notNull(),
    // Null exactly in `started`; its kind follows the status (chk_turn_tool_results_outcome).
    outcome: jsonbZod("outcome", TurnToolOutcomeSchema),
    // Set exactly in `synthetic` (chk_turn_tool_results_synthetic).
    syntheticReason: turnToolSyntheticReason("synthetic_reason"),
    createdAt: ts(),
  },
  (t) => [
    foreignKey({
      columns: [t.turnId, t.iteration],
      foreignColumns: [turnIterations.turnId, turnIterations.iteration],
      name: "fk_turn_tool_results_iteration",
    }),
    unique("uq_turn_tool_results_position").on(t.turnId, t.iteration, t.position),
    check("chk_turn_tool_results_position", sql`${t.position} >= 0`),
    check("chk_turn_tool_results_lease", sql`${t.lease} >= 1`),
    check(
      "chk_turn_tool_results_outcome",
      sql`CASE ${t.status}
        WHEN 'started' THEN ${t.outcome} IS NULL
        WHEN 'settled' THEN COALESCE(${t.outcome}->>'kind', '') IN ('ok', 'rejected', 'error', 'unknown')
        ELSE COALESCE(${t.outcome}->>'kind', '') = 'synthetic' END`,
    ),
    check(
      "chk_turn_tool_results_synthetic",
      sql`(${t.status} IN ('synthetic')) = (${t.syntheticReason} IS NOT NULL)`,
    ),
  ],
);
