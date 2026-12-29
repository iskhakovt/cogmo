CREATE TYPE "public"."skill_run_message_reason" AS ENUM('no_reachable_channel', 'not_placed', 'no_open_chat', 'post_failed', 'outcome_lost');--> statement-breakpoint
CREATE TYPE "public"."skill_run_message_status" AS ENUM('sending', 'sent', 'failed', 'skipped');--> statement-breakpoint
CREATE TABLE "skill_run_messages" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"run_id" uuid NOT NULL,
	"status" "skill_run_message_status" NOT NULL,
	"reason" "skill_run_message_reason",
	"conversation_id" uuid,
	"text" text,
	"shown_message_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uniq_skill_run_messages_run_id" UNIQUE("run_id"),
	CONSTRAINT "chk_skill_run_messages_reason" CHECK (CASE "skill_run_messages"."status" WHEN 'skipped' THEN ("skill_run_messages"."reason" IN ('no_reachable_channel', 'not_placed')) IS TRUE WHEN 'failed' THEN ("skill_run_messages"."reason" IN ('no_open_chat', 'post_failed', 'outcome_lost')) IS TRUE ELSE "skill_run_messages"."reason" IS NULL END),
	CONSTRAINT "chk_skill_run_messages_placed" CHECK (("skill_run_messages"."status" = 'skipped') = ("skill_run_messages"."conversation_id" IS NULL) AND ("skill_run_messages"."status" = 'skipped') = ("skill_run_messages"."text" IS NULL)),
	CONSTRAINT "chk_skill_run_messages_shown" CHECK ("skill_run_messages"."shown_message_id" IS NULL OR "skill_run_messages"."status" IN ('sent', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "skill_run_messages" ADD CONSTRAINT "skill_run_messages_run_id_skill_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."skill_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_run_messages" ADD CONSTRAINT "skill_run_messages_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skill_run_messages" ADD CONSTRAINT "skill_run_messages_shown_message_id_messages_id_fk" FOREIGN KEY ("shown_message_id") REFERENCES "public"."messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_skill_run_messages_conversation_id" ON "skill_run_messages" USING btree ("conversation_id");