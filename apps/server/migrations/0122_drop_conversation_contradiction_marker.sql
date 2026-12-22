ALTER TABLE "steering_rules" DROP CONSTRAINT "chk_steering_rules_lifecycle";--> statement-breakpoint
ALTER TABLE "steering_rules" DROP CONSTRAINT "steering_rules_contradicted_in_conversation_id_conversations_id_fk";
--> statement-breakpoint
DROP INDEX "idx_steering_rules_contradicted_in_conversation";--> statement-breakpoint
ALTER TABLE "steering_rules" DROP COLUMN "contradicted_in_conversation_id";--> statement-breakpoint
ALTER TABLE "steering_rules" ADD CONSTRAINT "chk_steering_rules_lifecycle" CHECK ((("steering_rules"."status" = 'retired') = ("steering_rules"."retracted_at" IS NOT NULL))
        AND (("steering_rules"."status" = 'retired') = ("steering_rules"."retired_reason" IS NOT NULL))
        AND ("steering_rules"."contradicted_in_turn_id" IS NULL OR "steering_rules"."status" IN ('learning', 'retired'))
        AND ("steering_rules"."status" <> 'learning' OR "steering_rules"."source" IN ('correction', 'evolution'))
        AND ("steering_rules"."status" <> 'disabled' OR "steering_rules"."source" IN ('manual', 'seed'))
        AND (("steering_rules"."source" = 'instruction') = ("steering_rules"."user_id" IS NOT NULL))
        AND (("steering_rules"."source" = 'instruction') = ("steering_rules"."quote" IS NOT NULL)));