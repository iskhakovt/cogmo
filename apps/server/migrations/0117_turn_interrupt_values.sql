ALTER TYPE "public"."turn_failure_kind" ADD VALUE 'released';--> statement-breakpoint
ALTER TYPE "public"."turn_iteration_status" ADD VALUE 'interrupted';--> statement-breakpoint
ALTER TYPE "public"."turn_status" ADD VALUE 'interrupted';--> statement-breakpoint
ALTER TABLE "turns" ADD COLUMN "interrupt_wake_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_turns_interrupt_wake" ON "turns" USING btree ("interrupt_wake_id") WHERE interrupt_wake_id IS NOT NULL;--> statement-breakpoint
ALTER TABLE "turns" ADD CONSTRAINT "chk_turns_interrupt" CHECK ("turns"."interrupt_wake_id" IS NULL OR "turns"."batch_source" = 'user');