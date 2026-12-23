DROP INDEX "uq_turns_open";--> statement-breakpoint
ALTER TABLE "turns" ADD COLUMN "resumed_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_turns_open" ON "turns" USING btree ("conversation_id") WHERE status IN ('open', 'paused');--> statement-breakpoint
ALTER TABLE "turns" ADD CONSTRAINT "chk_turns_pause_reason" CHECK (("turns"."status" IN ('paused')) = ("turns"."pause_reason" IS NOT NULL));