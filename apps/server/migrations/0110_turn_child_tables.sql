CREATE TYPE "public"."turn_degrade_reason" AS ENUM('empty_end_turn', 'stream_truncation', 'refusal', 'context_overflow', 'max_tokens', 'stuck_loop', 'stuck_loop_cumulative', 'iteration_cap');--> statement-breakpoint
CREATE TYPE "public"."turn_iteration_status" AS ENUM('open', 'awaiting_tools', 'completed', 'degraded', 'failed');--> statement-breakpoint
CREATE TYPE "public"."turn_tool_result_status" AS ENUM('started', 'settled', 'synthetic');--> statement-breakpoint
CREATE TYPE "public"."turn_tool_synthetic_reason" AS ENUM('volume_nudge', 'cut_off', 'unknown_tool', 'not_started', 'call_cap');--> statement-breakpoint
ALTER TYPE "public"."turn_failure_kind" ADD VALUE 'bad_request';--> statement-breakpoint
ALTER TYPE "public"."turn_failure_kind" ADD VALUE 'auth';--> statement-breakpoint
ALTER TYPE "public"."turn_failure_kind" ADD VALUE 'billing';--> statement-breakpoint
ALTER TYPE "public"."turn_failure_kind" ADD VALUE 'provider_unavailable';--> statement-breakpoint
ALTER TYPE "public"."turn_failure_kind" ADD VALUE 'timed_out';--> statement-breakpoint
ALTER TYPE "public"."turn_failure_kind" ADD VALUE 'cancelled';--> statement-breakpoint
ALTER TYPE "public"."turn_failure_kind" ADD VALUE 'terminated';--> statement-breakpoint
CREATE TABLE "turn_inputs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"turn_id" uuid NOT NULL,
	"inputs" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_turn_inputs_turn" UNIQUE("turn_id")
);
--> statement-breakpoint
CREATE TABLE "turn_iterations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"turn_id" uuid NOT NULL,
	"iteration" integer NOT NULL,
	"lease" integer NOT NULL,
	"status" "turn_iteration_status" NOT NULL,
	"outcome" jsonb,
	"degrade_reason" "turn_degrade_reason",
	"apology" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_turn_iterations_turn_iteration" UNIQUE("turn_id","iteration"),
	CONSTRAINT "chk_turn_iterations_iteration" CHECK ("turn_iterations"."iteration" >= 1),
	CONSTRAINT "chk_turn_iterations_lease" CHECK ("turn_iterations"."lease" >= 1),
	CONSTRAINT "chk_turn_iterations_outcome" CHECK (CASE "turn_iterations"."status"
        WHEN 'open' THEN "turn_iterations"."outcome" IS NULL
        WHEN 'failed' THEN "turn_iterations"."outcome" IS NULL OR COALESCE("turn_iterations"."outcome"->>'kind', '') IN ('drained', 'partial')
        WHEN 'degraded' THEN COALESCE("turn_iterations"."outcome"->>'kind', '') =
          CASE WHEN "turn_iterations"."degrade_reason" IN ('stuck_loop', 'stuck_loop_cumulative') THEN 'drained' ELSE 'partial' END
        ELSE COALESCE("turn_iterations"."outcome"->>'kind', '') = 'drained' END),
	CONSTRAINT "chk_turn_iterations_degrade" CHECK (("turn_iterations"."status" IN ('degraded')) = ("turn_iterations"."degrade_reason" IS NOT NULL)),
	CONSTRAINT "chk_turn_iterations_apology" CHECK ("turn_iterations"."apology" IS NULL OR "turn_iterations"."status" IN ('degraded'))
);
--> statement-breakpoint
CREATE TABLE "turn_tool_results" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"turn_id" uuid NOT NULL,
	"iteration" integer NOT NULL,
	"position" integer NOT NULL,
	"lease" integer NOT NULL,
	"tool_use_id" text NOT NULL,
	"tool_name" text NOT NULL,
	"status" "turn_tool_result_status" NOT NULL,
	"outcome" jsonb,
	"synthetic_reason" "turn_tool_synthetic_reason",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_turn_tool_results_position" UNIQUE("turn_id","iteration","position"),
	CONSTRAINT "chk_turn_tool_results_position" CHECK ("turn_tool_results"."position" >= 0),
	CONSTRAINT "chk_turn_tool_results_lease" CHECK ("turn_tool_results"."lease" >= 1),
	CONSTRAINT "chk_turn_tool_results_outcome" CHECK (CASE "turn_tool_results"."status"
        WHEN 'started' THEN "turn_tool_results"."outcome" IS NULL
        WHEN 'settled' THEN COALESCE("turn_tool_results"."outcome"->>'kind', '') IN ('ok', 'rejected', 'error', 'unknown')
        ELSE COALESCE("turn_tool_results"."outcome"->>'kind', '') = 'synthetic' END),
	CONSTRAINT "chk_turn_tool_results_synthetic" CHECK (("turn_tool_results"."status" IN ('synthetic')) = ("turn_tool_results"."synthetic_reason" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "turns" ADD COLUMN "pauses" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "turn_inputs" ADD CONSTRAINT "turn_inputs_turn_id_turns_id_fk" FOREIGN KEY ("turn_id") REFERENCES "public"."turns"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "turn_iterations" ADD CONSTRAINT "turn_iterations_turn_id_turns_id_fk" FOREIGN KEY ("turn_id") REFERENCES "public"."turns"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "turn_tool_results" ADD CONSTRAINT "fk_turn_tool_results_iteration" FOREIGN KEY ("turn_id","iteration") REFERENCES "public"."turn_iterations"("turn_id","iteration") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "turns" ADD CONSTRAINT "chk_turns_pauses" CHECK ("turns"."pauses" >= 0);