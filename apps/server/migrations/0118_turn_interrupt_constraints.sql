ALTER TABLE "turn_iterations" DROP CONSTRAINT "chk_turn_iterations_outcome";--> statement-breakpoint
ALTER TABLE "turns" DROP CONSTRAINT "chk_turns_reply";--> statement-breakpoint
ALTER TABLE "turns" DROP CONSTRAINT "chk_turns_user_message";--> statement-breakpoint
ALTER TABLE "turns" DROP CONSTRAINT "chk_turns_settlement_wake";--> statement-breakpoint
ALTER TABLE "turn_iterations" ADD CONSTRAINT "chk_turn_iterations_outcome" CHECK (CASE "turn_iterations"."status"
        WHEN 'open' THEN "turn_iterations"."outcome" IS NULL
        WHEN 'failed' THEN "turn_iterations"."outcome" IS NULL OR COALESCE("turn_iterations"."outcome"->>'kind', '') IN ('drained', 'partial')
        WHEN 'degraded' THEN COALESCE("turn_iterations"."outcome"->>'kind', '') =
          CASE WHEN "turn_iterations"."degrade_reason" IN ('stuck_loop', 'stuck_loop_cumulative') THEN 'drained' ELSE 'partial' END
        WHEN 'interrupted' THEN COALESCE("turn_iterations"."outcome"->>'kind', '') = 'partial'
        ELSE COALESCE("turn_iterations"."outcome"->>'kind', '') = 'drained' END);--> statement-breakpoint
ALTER TABLE "turns" ADD CONSTRAINT "chk_turns_interrupted" CHECK ("turns"."status" NOT IN ('interrupted') OR "turns"."interrupt_wake_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "turns" ADD CONSTRAINT "chk_turns_released" CHECK ("turns"."failure_kind" IS DISTINCT FROM 'released' OR ("turns"."interrupt_wake_id" IS NOT NULL AND "turns"."user_message_id" IS NULL));--> statement-breakpoint
ALTER TABLE "turns" ADD CONSTRAINT "chk_turns_reply" CHECK (("turns"."status" IN ('completed', 'interrupted')) = ("turns"."reply_message_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "turns" ADD CONSTRAINT "chk_turns_user_message" CHECK ("turns"."status" NOT IN ('completed', 'interrupted') OR "turns"."user_message_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "turns" ADD CONSTRAINT "chk_turns_settlement_wake" CHECK (("turns"."settlement_wake" <> 'none') = ("turns"."status" IN ('completed', 'interrupted', 'failed') AND (cardinality("turns"."deferred_ids") > 0 OR ("turns"."status" IN ('failed') AND "turns"."failure_kind" IN ('abandoned', 'released')))));