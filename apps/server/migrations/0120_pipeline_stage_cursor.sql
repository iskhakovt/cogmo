CREATE TYPE "public"."stage_phase" AS ENUM('none', 'gate', 'turn', 'ended', 'extracted');--> statement-breakpoint
ALTER TABLE "pipeline_runs" DROP CONSTRAINT "chk_pipeline_runs_parked_gate_unclaimed";--> statement-breakpoint
-- A claim only lets the resolver that wrote it recognise its own commit on a retry, and no
-- resolver outlives the release that wrote the slug-form key. Kept, a claim of an earlier gate
-- whose stage is named with a number can equal a later gate's index-form key.
UPDATE "pipeline_runs" SET "gate_resolution" = NULL WHERE "gate_resolution" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "pipeline_runs" ADD COLUMN "stage_index" integer;--> statement-breakpoint
-- The position of current_stage in the pinned definition. A terminal run whose stage is absent
-- (unknown_stage) takes 0; the boot guard refuses any other before the first migration, and
-- SET NOT NULL fails on one that got past it.
UPDATE "pipeline_runs" AS r SET "stage_index" = COALESCE(
  (
    SELECT (s."position" - 1)::integer
    FROM "pipeline_definitions" AS d
    CROSS JOIN LATERAL jsonb_array_elements(d."compiled"->'stages') WITH ORDINALITY AS s("stage", "position")
    WHERE d."id" = r."definition_id" AND s."stage"->>'id' = r."current_stage"
    ORDER BY s."position"
    LIMIT 1
  ),
  CASE WHEN r."status" IN ('completed', 'failed', 'cancelled') THEN 0 END
);--> statement-breakpoint
ALTER TABLE "pipeline_runs" ALTER COLUMN "stage_index" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "pipeline_runs" ADD COLUMN "origin_turn_id" uuid;--> statement-breakpoint
ALTER TABLE "pipeline_runs" ADD COLUMN "stage_phase" "stage_phase";--> statement-breakpoint
ALTER TABLE "pipeline_runs" ADD COLUMN "stage_checkpoint" jsonb;--> statement-breakpoint
-- A parked run is in phase gate at waiter 0; every other run is in none, with no checkpoint.
UPDATE "pipeline_runs" SET
  "stage_phase" = (CASE WHEN "status" = 'waiting_gate' THEN 'gate' ELSE 'none' END)::"stage_phase",
  "stage_checkpoint" = CASE WHEN "status" = 'waiting_gate' THEN
    jsonb_build_object('kind', 'gate', 'stageIndex', "stage_index", 'iteration', "iteration", 'waiter', 0)
  END;--> statement-breakpoint
ALTER TABLE "pipeline_runs" ALTER COLUMN "stage_phase" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "pipeline_runs" ADD CONSTRAINT "pipeline_runs_origin_turn_id_turns_id_fk" FOREIGN KEY ("origin_turn_id") REFERENCES "public"."turns"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pipeline_runs" ADD CONSTRAINT "chk_pipeline_runs_stage_index" CHECK ("pipeline_runs"."stage_index" >= 0);--> statement-breakpoint
ALTER TABLE "pipeline_runs" ADD CONSTRAINT "chk_pipeline_runs_stage_phase" CHECK (("pipeline_runs"."stage_phase" = 'none') = ("pipeline_runs"."stage_checkpoint" IS NULL)
  AND ("pipeline_runs"."status" <> 'waiting_gate' OR "pipeline_runs"."stage_phase" = 'gate')
  AND ("pipeline_runs"."stage_phase" <> 'gate' OR "pipeline_runs"."status" IN ('waiting_gate', 'failed', 'cancelled'))
  AND ("pipeline_runs"."stage_phase" NOT IN ('turn', 'ended', 'extracted') OR "pipeline_runs"."status" IN ('running', 'completed', 'failed', 'cancelled'))
  AND ("pipeline_runs"."stage_checkpoint" IS NULL OR ("pipeline_runs"."stage_checkpoint"->>'kind' = "pipeline_runs"."stage_phase"::text
    AND jsonb_typeof("pipeline_runs"."stage_checkpoint"->'stageIndex') = 'number'
    AND "pipeline_runs"."stage_checkpoint"->>'stageIndex' = "pipeline_runs"."stage_index"::text
    AND jsonb_typeof("pipeline_runs"."stage_checkpoint"->'iteration') = 'number'
    AND "pipeline_runs"."stage_checkpoint"->>'iteration' = "pipeline_runs"."iteration"::text) IS TRUE)
  AND ("pipeline_runs"."stage_phase" <> 'gate' OR (jsonb_typeof("pipeline_runs"."stage_checkpoint"->'waiter') = 'number'
    AND "pipeline_runs"."stage_checkpoint"->>'waiter' ~ '^(0|[1-9][0-9]{0,8})$') IS TRUE)
  AND ("pipeline_runs"."stage_phase" IN ('none', 'gate') OR (jsonb_typeof("pipeline_runs"."stage_checkpoint"->'owner') = 'string'
    AND jsonb_typeof("pipeline_runs"."stage_checkpoint"->'turnId') = 'string') IS TRUE)
  AND ("pipeline_runs"."stage_phase" <> 'ended' OR (jsonb_typeof("pipeline_runs"."stage_checkpoint"->'ending') = 'object') IS TRUE)
  AND ("pipeline_runs"."stage_phase" <> 'extracted' OR (jsonb_typeof("pipeline_runs"."stage_checkpoint"->'artifact') IN ('object', 'null')) IS TRUE));--> statement-breakpoint
ALTER TABLE "pipeline_runs" ADD CONSTRAINT "chk_pipeline_runs_parked_gate_unclaimed" CHECK ("pipeline_runs"."status" <> 'waiting_gate' OR "pipeline_runs"."gate_resolution" IS NULL OR ("pipeline_runs"."gate_resolution" ->> 'gateKey') <> ("pipeline_runs"."id"::text || ':' || "pipeline_runs"."stage_index"::text || ':' || "pipeline_runs"."iteration"::text));