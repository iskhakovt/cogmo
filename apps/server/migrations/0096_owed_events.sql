CREATE TYPE "public"."owed_event_refusal" AS ENUM('invalid_event', 'unparseable');--> statement-breakpoint
CREATE TYPE "public"."owed_event_status" AS ENUM('pending', 'refused');--> statement-breakpoint
CREATE TABLE "owed_events" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"event_id" text NOT NULL,
	"event" jsonb NOT NULL,
	"status" "owed_event_status" NOT NULL,
	"refusal_reason" "owed_event_refusal",
	"refusal_issues" text,
	CONSTRAINT "owed_events_event_id_unique" UNIQUE("event_id"),
	CONSTRAINT "chk_owed_events_event_id" CHECK ("owed_events"."event_id" <> ''),
	CONSTRAINT "chk_owed_events_refusal" CHECK (("owed_events"."status" = 'refused') = ("owed_events"."refusal_reason" IS NOT NULL AND "owed_events"."refusal_issues" IS NOT NULL) AND ("owed_events"."status" = 'pending') = ("owed_events"."refusal_reason" IS NULL AND "owed_events"."refusal_issues" IS NULL))
);
--> statement-breakpoint
CREATE INDEX "owed_events_pending_idx" ON "owed_events" USING btree ("id") WHERE status = 'pending';