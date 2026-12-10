CREATE TYPE "public"."turn_batch_source" AS ENUM('user', 'scheduled');--> statement-breakpoint
CREATE TYPE "public"."turn_failure_kind" AS ENUM('internal', 'abandoned', 'rows_deleted');--> statement-breakpoint
CREATE TYPE "public"."turn_settlement_wake" AS ENUM('none', 'owed', 'consumed');--> statement-breakpoint
CREATE TYPE "public"."turn_status" AS ENUM('open', 'completed', 'failed');--> statement-breakpoint
CREATE TYPE "public"."inbound_batch_status" AS ENUM('pending', 'claimed', 'answered', 'legacy', 'exempt');--> statement-breakpoint
CREATE TABLE "turns" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"execution_key" text NOT NULL,
	"conversation_id" uuid NOT NULL,
	"status" "turn_status" NOT NULL,
	"batch_source" "turn_batch_source" NOT NULL,
	"failure_kind" "turn_failure_kind",
	"inbound_ids" uuid[] NOT NULL,
	"deferred_ids" uuid[] NOT NULL,
	"settlement_wake" "turn_settlement_wake" NOT NULL,
	"probed_cooldown_epoch" text,
	"user_message_id" uuid,
	"reply_message_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_turns_execution_key" UNIQUE("execution_key"),
	CONSTRAINT "chk_turns_inbound_ids" CHECK (cardinality("turns"."inbound_ids") > 0),
	CONSTRAINT "chk_turns_failure_kind" CHECK (("turns"."status" IN ('failed')) = ("turns"."failure_kind" IS NOT NULL)),
	CONSTRAINT "chk_turns_reply" CHECK (("turns"."status" IN ('completed')) = ("turns"."reply_message_id" IS NOT NULL)),
	CONSTRAINT "chk_turns_user_message" CHECK ("turns"."status" NOT IN ('completed') OR "turns"."user_message_id" IS NOT NULL),
	CONSTRAINT "chk_turns_settlement_wake" CHECK (("turns"."settlement_wake" <> 'none') = (("turns"."status" IN ('completed') AND cardinality("turns"."deferred_ids") > 0) OR ("turns"."status" IN ('failed') AND "turns"."failure_kind" = 'abandoned')))
);
--> statement-breakpoint
ALTER TABLE "inbound_messages" ADD COLUMN "batch_status" "inbound_batch_status";--> statement-breakpoint
ALTER TABLE "inbound_messages" ADD COLUMN "turn_id" uuid;--> statement-breakpoint
ALTER TABLE "turns" ADD CONSTRAINT "turns_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "turns" ADD CONSTRAINT "turns_user_message_id_messages_id_fk" FOREIGN KEY ("user_message_id") REFERENCES "public"."messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "turns" ADD CONSTRAINT "turns_reply_message_id_messages_id_fk" FOREIGN KEY ("reply_message_id") REFERENCES "public"."messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_turns_open" ON "turns" USING btree ("conversation_id") WHERE status = 'open';--> statement-breakpoint
ALTER TABLE "inbound_messages" ADD CONSTRAINT "inbound_messages_turn_id_turns_id_fk" FOREIGN KEY ("turn_id") REFERENCES "public"."turns"("id") ON DELETE no action ON UPDATE no action;