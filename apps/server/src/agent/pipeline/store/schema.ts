import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  integer,
  pgEnum,
  pgTable,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { jsonbZod, pk, ts } from "../../../db/helpers.js";
import { conversations, turns, users } from "../../store/schema.js";
import { GateResolutionSchema, StageCheckpointSchema, StageOutputsSchema } from "../run-types.js";
import { PipelineDefinitionSchema } from "../types.js";

/**
 * Versioned user-defined pipeline definitions (design/pipelines.md → Data
 * Model). Rows are immutable in every column except `active` — activation
 * is a status transition, like `coding_tasks.status`. The user's free text
 * is the editable source; editing recompiles into a new version row.
 */
export const pipelineDefinitions = pgTable(
  "pipeline_definitions",
  {
    id: pk(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    version: integer("version").notNull(),
    sourceText: text("source_text").notNull(),
    compiled: jsonbZod("compiled", PipelineDefinitionSchema).notNull(),
    active: boolean("active").notNull(),
    createdAt: ts(),
  },
  (t) => [
    uniqueIndex("uq_pipeline_definitions_version").on(t.userId, t.name, t.version),
    // At most one active version per (user, name) — activation flips the
    // old version off and the new one on in a single tx, deactivate-then-
    // activate so this index holds throughout.
    uniqueIndex("uq_pipeline_definitions_active").on(t.userId, t.name).where(sql`active = true`),
  ],
);

/**
 * Run status (design/pipelines.md → Data Model). The full set is declared
 * up front, so admission control (`queued`) and DB-parked waits
 * (`waiting_event`) need no `ALTER TYPE ADD VALUE`; neither is set yet. `waiting_gate` is the parked state of a gate
 * checkpoint: the stage runner sets it and returns, and the run leaves it
 * only through `pipeline-gate-resolver` — nothing stays in flight across
 * the wait except the timeout waiter's workflow.
 */
export const pipelineRunStatus = pgEnum("pipeline_run_status", [
  "queued",
  "running",
  "waiting_gate",
  "waiting_event",
  "completed",
  "failed",
  "cancelled",
]);

/**
 * Why a run ended (design/pipelines.md → Run lifecycle). A `failed` run
 * carries one of the first group, a `cancelled` run one of the second;
 * `chk_pipeline_runs_failure_reason_by_status` holds the pairing, and
 * `failure_detail` carries the variable part (an error class, a validation
 * message) when the reason has one.
 */
export const PIPELINE_RUN_FAILED_REASONS = [
  "stage_error",
  "unknown_stage",
  "unsupported_stage",
  "turn_degraded",
  "turn_truncated",
  "artifact_invalid",
  "gate_resolution_error",
] as const;

export const PIPELINE_RUN_CANCELLED_REASONS = ["cancelled_by_user", "gate_timeout"] as const;

export const pipelineRunFailureReason = pgEnum("pipeline_run_failure_reason", [
  ...PIPELINE_RUN_FAILED_REASONS,
  ...PIPELINE_RUN_CANCELLED_REASONS,
]);

/**
 * The status of the stage execution at the run's cursor
 * (design/stage-workflow.md → States). `none` has no checkpoint; `gate` is a
 * run parked at `waiting_gate`. `turn` is an agentic stage's held turn,
 * `ended` its completed one and `extracted` its reply's artifact.
 */
export const stagePhase = pgEnum("stage_phase", ["none", "gate", "turn", "ended", "extracted"]);

/**
 * One pipeline run — the source of truth for an in-flight execution. The
 * pinned `definition_id` carries the stages (in its `compiled` blob) and the
 * owning `user_id`, so no `user_id` is denormalized here (design/pipelines.md
 * → Data Model). `wait_key` / `wait_deadline` arrive with DB-parked `wait`
 * stages; a gate's deadline lives in its waiter workflow's timer, so gates
 * need neither column.
 */
export const pipelineRuns = pgTable(
  "pipeline_runs",
  {
    id: pk(),
    definitionId: uuid("definition_id")
      .notNull()
      .references(() => pipelineDefinitions.id),
    // The run's own conversation — gates and progress land here. A run always
    // owns one (NOT NULL), created at run start; same agent-store module, so a
    // real FK gives referential integrity for free.
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id),
    status: pipelineRunStatus("status").notNull(),
    // Stage id from the pinned definition the run currently sits on.
    currentStage: text("current_stage").notNull(),
    // `current_stage`'s position in the pinned definition, written with it.
    // With `iteration` it is the run's cursor, which every event id, gate key
    // and guard uses: a slug is user content, an index isn't.
    stageIndex: integer("stage_index").notNull(),
    // Loop counter for `current_stage`'s loop scope. Always 0 while loops are
    // unsupported; part of the `pipeline/stage.due` cursor.
    iteration: integer("iteration").notNull(),
    // The turn whose `start_pipeline` call opened the run. Nullable: a run
    // opened outside a turn has none.
    originTurnId: uuid("origin_turn_id").references(() => turns.id),
    // The stage execution's status at the cursor, and that phase's data. The
    // checkpoint is null in `none` alone (`chk_pipeline_runs_stage_phase`); a
    // run made terminal keeps both.
    stagePhase: stagePhase("stage_phase").notNull(),
    stageCheckpoint: jsonbZod("stage_checkpoint", StageCheckpointSchema),
    stageOutputs: jsonbZod("stage_outputs", StageOutputsSchema).notNull(),
    // Set with the terminal flip to `failed` / `cancelled`, null in every
    // other status (`chk_pipeline_runs_failure_reason_by_status`).
    failureReason: pipelineRunFailureReason("failure_reason"),
    failureDetail: text("failure_detail"),
    // Which resolution claimed the run's most recent gate. Nullable: a run
    // that hasn't resolved a gate yet has no claim. The claim outlives the
    // gate — it stays while the run moves on, and through a later park — but
    // a run parked on a gate never holds the claim on that gate
    // (`chk_pipeline_runs_parked_gate_unclaimed`).
    gateResolution: jsonbZod("gate_resolution", GateResolutionSchema),
    // Caller-supplied key for `start_pipeline`'s durable tool step — the
    // `ToolCallContext.idempotencyKey` of the call that opened the run.
    // Nullable: a run opened without a retrying context carries none, and
    // Postgres treats nulls as distinct under a plain UNIQUE.
    idempotencyKey: text("idempotency_key"),
    createdAt: ts(),
  },
  (t) => [
    unique("uniq_pipeline_runs_idempotency_key").on(t.idempotencyKey),
    check(
      "chk_pipeline_runs_failure_reason_by_status",
      sql`CASE ${t.status} WHEN 'failed' THEN ${t.failureReason} IS NOT NULL AND ${t.failureReason} IN (${enumLiterals(PIPELINE_RUN_FAILED_REASONS)}) WHEN 'cancelled' THEN ${t.failureReason} IS NOT NULL AND ${t.failureReason} IN (${enumLiterals(PIPELINE_RUN_CANCELLED_REASONS)}) ELSE ${t.failureReason} IS NULL AND ${t.failureDetail} IS NULL END`,
    ),
    // The gate-key format is `pipelineGateKey`'s (src/inngest/events.ts).
    check(
      "chk_pipeline_runs_parked_gate_unclaimed",
      sql`${t.status} <> 'waiting_gate' OR ${t.gateResolution} IS NULL OR (${t.gateResolution} ->> 'gateKey') <> (${t.id}::text || ':' || ${t.stageIndex}::text || ':' || ${t.iteration}::text)`,
    ),
    check("chk_pipeline_runs_stage_index", sql`${t.stageIndex} >= 0`),
    // The phase and its checkpoint, by status. `IS TRUE` makes a missing field
    // a violation, and nothing casts the JSON, so a malformed value is refused
    // rather than raised on. What is inside `ending` and `artifact`, and the
    // strings' format, are `StageCheckpointSchema`'s.
    check(
      "chk_pipeline_runs_stage_phase",
      sql`(${t.stagePhase} = 'none') = (${t.stageCheckpoint} IS NULL)
  AND (${t.status} <> 'waiting_gate' OR ${t.stagePhase} = 'gate')
  AND (${t.stagePhase} <> 'gate' OR ${t.status} IN ('waiting_gate', 'failed', 'cancelled'))
  AND (${t.stagePhase} NOT IN ('turn', 'ended', 'extracted') OR ${t.status} IN ('running', 'completed', 'failed', 'cancelled'))
  AND (${t.stageCheckpoint} IS NULL OR (${t.stageCheckpoint}->>'kind' = ${t.stagePhase}::text
    AND jsonb_typeof(${t.stageCheckpoint}->'stageIndex') = 'number'
    AND ${t.stageCheckpoint}->>'stageIndex' = ${t.stageIndex}::text
    AND jsonb_typeof(${t.stageCheckpoint}->'iteration') = 'number'
    AND ${t.stageCheckpoint}->>'iteration' = ${t.iteration}::text) IS TRUE)
  AND (${t.stagePhase} <> 'gate' OR (jsonb_typeof(${t.stageCheckpoint}->'waiter') = 'number'
    AND ${t.stageCheckpoint}->>'waiter' ~ '^(0|[1-9][0-9]{0,8})$') IS TRUE)
  AND (${t.stagePhase} IN ('none', 'gate') OR (jsonb_typeof(${t.stageCheckpoint}->'owner') = 'string'
    AND jsonb_typeof(${t.stageCheckpoint}->'turnId') = 'string') IS TRUE)
  AND (${t.stagePhase} <> 'ended' OR (jsonb_typeof(${t.stageCheckpoint}->'ending') = 'object') IS TRUE)
  AND (${t.stagePhase} <> 'extracted' OR (jsonb_typeof(${t.stageCheckpoint}->'artifact') IN ('object', 'null')) IS TRUE)`,
    ),
  ],
);

/** The enum labels as a SQL literal list — our own constants, so raw is safe. */
function enumLiterals(values: ReadonlyArray<string>) {
  return sql.raw(values.map((value) => `'${value}'`).join(", "));
}
