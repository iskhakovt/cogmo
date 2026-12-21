CREATE TYPE "public"."direct_reply_kind" AS ENUM('reply', 'voice', 'notice');--> statement-breakpoint
CREATE TABLE "direct_replies" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"client_id" uuid NOT NULL,
	"position" bigint NOT NULL,
	"platform_address" text NOT NULL,
	"kind" "direct_reply_kind" NOT NULL,
	"message_id" uuid,
	"text" text NOT NULL,
	"images" jsonb NOT NULL,
	"voice" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_direct_replies_client_position" UNIQUE("client_id","position"),
	CONSTRAINT "uq_direct_replies_client_address_message_kind" UNIQUE("client_id","platform_address","message_id","kind"),
	CONSTRAINT "chk_direct_replies_message" CHECK (("direct_replies"."kind" = 'notice') = ("direct_replies"."message_id" IS NULL)),
	CONSTRAINT "chk_direct_replies_voice" CHECK (("direct_replies"."kind" = 'voice') = ("direct_replies"."voice" IS NOT NULL)),
	CONSTRAINT "chk_direct_replies_voice_text" CHECK ("direct_replies"."kind" <> 'voice' OR "direct_replies"."text" = ''),
	CONSTRAINT "chk_direct_replies_images" CHECK ("direct_replies"."kind" = 'reply' OR jsonb_array_length("direct_replies"."images") = 0)
);
--> statement-breakpoint
ALTER TABLE "direct_replies" ADD CONSTRAINT "direct_replies_client_id_direct_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."direct_clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "direct_replies" ADD CONSTRAINT "direct_replies_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "direct_replies_created_at_idx" ON "direct_replies" USING btree ("created_at");