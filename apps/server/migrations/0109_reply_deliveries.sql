CREATE TYPE "public"."reply_delivery_part" AS ENUM('text', 'voice');--> statement-breakpoint
CREATE TYPE "public"."reply_delivery_reason" AS ENUM('refused', 'no_text', 'out_of_attempts');--> statement-breakpoint
CREATE TYPE "public"."reply_delivery_status" AS ENUM('owed', 'streamed', 'delivered', 'skipped', 'failed');--> statement-breakpoint
CREATE TABLE "reply_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"reply_message_id" uuid NOT NULL,
	"owner_workflow_id" text NOT NULL,
	"session_id" uuid NOT NULL,
	"part" "reply_delivery_part" NOT NULL,
	"status" "reply_delivery_status" NOT NULL,
	"reason" "reply_delivery_reason",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_reply_deliveries_reply_session_part" UNIQUE("reply_message_id","session_id","part"),
	CONSTRAINT "chk_reply_deliveries_reason" CHECK (("reply_deliveries"."status" IN ('owed', 'streamed', 'delivered') AND "reply_deliveries"."reason" IS NULL) OR ("reply_deliveries"."status" = 'skipped' AND "reply_deliveries"."reason" IS NOT NULL AND "reply_deliveries"."reason" IN ('refused', 'no_text')) OR ("reply_deliveries"."status" = 'failed' AND "reply_deliveries"."reason" IS NOT DISTINCT FROM 'out_of_attempts'))
);
--> statement-breakpoint
ALTER TABLE "reply_deliveries" ADD CONSTRAINT "reply_deliveries_reply_message_id_messages_id_fk" FOREIGN KEY ("reply_message_id") REFERENCES "public"."messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reply_deliveries" ADD CONSTRAINT "reply_deliveries_session_id_channel_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."channel_sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "reply_deliveries_owed_idx" ON "reply_deliveries" USING btree ("created_at") WHERE status = 'owed';