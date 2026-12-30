ALTER TYPE "public"."evolution_trigger" ADD VALUE 'follow_up';--> statement-breakpoint
ALTER TABLE "evolution_events" ADD COLUMN "run_id" text;--> statement-breakpoint
ALTER TABLE "steering_rules" ADD COLUMN "stated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
-- An existing rule was last stated when the turn it records contradicted it,
-- else, as far as its row tells, when it was retired or written.
UPDATE "steering_rules" SET "stated_at" = COALESCE(
	(SELECT min(m."created_at") FROM "turn_observations" o
		JOIN "messages" m ON m."conversation_id" = o."conversation_id" AND m."last_inbound_message_id" = o."turn_cursor"
		WHERE o."id" = "steering_rules"."contradicted_in_turn_id"),
	"retracted_at",
	"created_at"
);--> statement-breakpoint
ALTER TABLE "evolution_events" ADD CONSTRAINT "uq_evolution_events_run" UNIQUE("run_id");