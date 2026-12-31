CREATE TYPE "public"."memory_origin" AS ENUM('class', 'unclassed', 'unknown');--> statement-breakpoint
CREATE TABLE "turn_origins" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"conversation_id" uuid NOT NULL,
	"turn_cursor" uuid NOT NULL,
	"origin" "memory_origin" NOT NULL,
	"profile_class" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "turn_origins_turn_unique" UNIQUE NULLS NOT DISTINCT("conversation_id","turn_cursor","origin","profile_class"),
	CONSTRAINT "chk_turn_origins_class" CHECK (("turn_origins"."origin" = 'class') = ("turn_origins"."profile_class" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "pending_memories" ADD COLUMN "origin" "memory_origin";--> statement-breakpoint
-- The class a waiting row's profile has now may not be the one it had when it staged the row, so no row says whose words it holds.
UPDATE "pending_memories" SET "origin" = 'unknown';--> statement-breakpoint
ALTER TABLE "pending_memories" ALTER COLUMN "origin" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "pending_memories" ADD COLUMN "profile_class" text;--> statement-breakpoint
ALTER TABLE "turn_origins" ADD CONSTRAINT "turn_origins_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_memories" ADD CONSTRAINT "chk_pending_memories_origin" CHECK (("pending_memories"."origin" = 'class') = ("pending_memories"."profile_class" IS NOT NULL));