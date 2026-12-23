CREATE TYPE "public"."direct_client_status" AS ENUM('active', 'revoked');--> statement-breakpoint
CREATE TABLE "direct_clients" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"name" text NOT NULL,
	"status" "direct_client_status" NOT NULL,
	"token_hash" text NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "direct_clients_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "chk_direct_clients_revoked_at" CHECK (("direct_clients"."status" = 'revoked') = ("direct_clients"."revoked_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "direct_reply_cursors" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"client_id" uuid NOT NULL,
	"next_position" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "direct_reply_cursors_client_id_unique" UNIQUE("client_id")
);
--> statement-breakpoint
ALTER TABLE "inbound_messages" DROP CONSTRAINT "chk_inbound_source_session";--> statement-breakpoint
ALTER TABLE "direct_reply_cursors" ADD CONSTRAINT "direct_reply_cursors_client_id_direct_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."direct_clients"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_direct_clients_active_name" ON "direct_clients" USING btree ("name") WHERE status = 'active'::direct_client_status;--> statement-breakpoint
ALTER TABLE "inbound_messages" ADD CONSTRAINT "chk_inbound_source_session" CHECK (("inbound_messages"."source" = 'user' AND "inbound_messages"."channel_session_id" IS NOT NULL)
        OR ("inbound_messages"."source" <> 'user' AND "inbound_messages"."channel_session_id" IS NULL AND "inbound_messages"."idempotency_key" IS NOT NULL));