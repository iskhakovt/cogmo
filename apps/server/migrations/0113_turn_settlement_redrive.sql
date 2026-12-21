ALTER TYPE "public"."turn_settlement_wake" ADD VALUE 'redriven';--> statement-breakpoint
ALTER TABLE "turns" DROP CONSTRAINT "chk_turns_settlement_wake";--> statement-breakpoint
CREATE INDEX "turns_settlement_owed_idx" ON "turns" USING btree ("created_at") WHERE settlement_wake = 'owed';--> statement-breakpoint
ALTER TABLE "turns" ADD CONSTRAINT "chk_turns_settlement_wake" CHECK (("turns"."settlement_wake" <> 'none') = ("turns"."status" IN ('completed', 'failed') AND (cardinality("turns"."deferred_ids") > 0 OR ("turns"."status" IN ('failed') AND "turns"."failure_kind" IN ('abandoned')))));