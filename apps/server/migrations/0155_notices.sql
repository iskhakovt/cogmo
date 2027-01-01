CREATE TYPE "public"."notice_kind" AS ENUM('skill_result');--> statement-breakpoint
CREATE TYPE "public"."notice_reason" AS ENUM('no_reachable_channel', 'not_placed', 'no_open_chat', 'post_failed', 'outcome_lost');--> statement-breakpoint
CREATE TYPE "public"."notice_status" AS ENUM('sending', 'sent', 'failed', 'skipped');--> statement-breakpoint
CREATE TABLE "notices" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"kind" "notice_kind" NOT NULL,
	"key" text NOT NULL,
	"status" "notice_status" NOT NULL,
	"reason" "notice_reason",
	"conversation_id" uuid,
	"text" text,
	"subject" text,
	"profile_id" uuid,
	"origin" text,
	"shown_message_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_notices_key" UNIQUE("key"),
	CONSTRAINT "chk_notices_reason" CHECK (CASE "notices"."status" WHEN 'skipped' THEN ("notices"."reason" IN ('no_reachable_channel', 'not_placed')) IS TRUE WHEN 'failed' THEN ("notices"."reason" IN ('no_open_chat', 'post_failed', 'outcome_lost')) IS TRUE ELSE "notices"."reason" IS NULL END),
	CONSTRAINT "chk_notices_placed" CHECK (("notices"."status" = 'skipped') = ("notices"."conversation_id" IS NULL) AND ("notices"."status" = 'skipped') = ("notices"."text" IS NULL)),
	CONSTRAINT "chk_notices_about" CHECK (("notices"."subject" IS NULL) = ("notices"."profile_id" IS NULL) AND ("notices"."status" <> 'skipped' OR "notices"."subject" IS NULL) AND ("notices"."kind" <> 'skill_result' OR "notices"."status" = 'skipped' OR "notices"."subject" IS NOT NULL)),
	CONSTRAINT "chk_notices_shown" CHECK ("notices"."shown_message_id" IS NULL OR "notices"."status" IN ('sent', 'failed'))
);
--> statement-breakpoint
-- Each scheduled run's message moves with its id, outcome and the turn that
-- told of it, so one still `sending` or untold stays owed. A placed one takes its
-- skill's name, its run's profile and that profile's class now: no row says
-- which it had then. Another user's profile has an unknown origin (NULL). The
-- lock keeps a row written during the copy from going with the old table.
LOCK TABLE "skill_run_messages" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
INSERT INTO "notices" ("id", "kind", "key", "status", "reason", "conversation_id", "text", "subject", "profile_id", "origin", "shown_message_id", "created_at")
	SELECT "m"."id", 'skill_result', 'skill-result:' || "m"."run_id", "m"."status"::text::"notice_status", "m"."reason"::text::"notice_reason", "m"."conversation_id", "m"."text",
		CASE WHEN "c"."id" IS NOT NULL THEN "s"."name" END,
		CASE WHEN "c"."id" IS NOT NULL THEN "p"."id" END,
		CASE
			WHEN "c"."id" IS NULL OR "p"."id" IS NULL OR "p"."user_id" <> "c"."user_id" THEN NULL
			WHEN "p"."profile_class" IS NULL THEN 'origin:unclassed'
			ELSE 'profile_class:' || "p"."profile_class"
		END,
		"m"."shown_message_id", "m"."created_at"
	FROM "skill_run_messages" "m"
	INNER JOIN "skill_runs" "r" ON "r"."id" = "m"."run_id"
	INNER JOIN "skills" "s" ON "s"."id" = "r"."skill_id"
	LEFT JOIN "profiles" "p" ON "p"."id" = "r"."run_as_profile_id"
	LEFT JOIN "conversations" "c" ON "c"."id" = "m"."conversation_id";--> statement-breakpoint
DROP TABLE "skill_run_messages" CASCADE;--> statement-breakpoint
ALTER TABLE "notices" ADD CONSTRAINT "notices_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notices" ADD CONSTRAINT "notices_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notices" ADD CONSTRAINT "notices_shown_message_id_messages_id_fk" FOREIGN KEY ("shown_message_id") REFERENCES "public"."messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_notices_conversation_id" ON "notices" USING btree ("conversation_id");--> statement-breakpoint
DROP TYPE "public"."skill_run_message_reason";--> statement-breakpoint
DROP TYPE "public"."skill_run_message_status";