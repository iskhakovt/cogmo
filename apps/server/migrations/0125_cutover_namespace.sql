ALTER TYPE "public"."cutover_kind" ADD VALUE 'temporal_rebuild';--> statement-breakpoint
ALTER TYPE "public"."cutover_status" ADD VALUE 'superseded';--> statement-breakpoint
ALTER TABLE "orchestration_cutovers" DROP CONSTRAINT "uq_orchestration_cutovers_kind";--> statement-breakpoint
ALTER TABLE "orchestration_cutovers" ADD COLUMN "namespace_id" text NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_orchestration_cutovers_inngest" ON "orchestration_cutovers" USING btree ("kind") WHERE kind = 'inngest_to_temporal';--> statement-breakpoint
CREATE UNIQUE INDEX "uq_orchestration_cutovers_current" ON "orchestration_cutovers" USING btree ((true)) WHERE status IN ('rearming', 'done');--> statement-breakpoint
ALTER TABLE "orchestration_cutovers" ADD CONSTRAINT "uq_orchestration_cutovers_namespace" UNIQUE("namespace_id");