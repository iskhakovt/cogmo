CREATE TYPE "public"."sandbox_object_reaped_reason" AS ENUM('removed_by_task', 'gone', 'superseded', 'ttl_expired', 'cascade', 'dead_instance', 'crash_reconcile');--> statement-breakpoint
ALTER TABLE "volumes" DROP CONSTRAINT "volumes_docker_id_unique";--> statement-breakpoint
ALTER TABLE "networks" ADD COLUMN "reaped_reason" "sandbox_object_reaped_reason";--> statement-breakpoint
ALTER TABLE "volumes" ADD COLUMN "reaped_reason" "sandbox_object_reaped_reason";--> statement-breakpoint
CREATE UNIQUE INDEX "uq_volumes_docker_id_created" ON "volumes" USING btree ("docker_id") WHERE status = 'created';--> statement-breakpoint
ALTER TABLE "networks" ADD CONSTRAINT "chk_networks_reaped_reason" CHECK (("networks"."status" = 'reaped') = ("networks"."reaped_reason" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "volumes" ADD CONSTRAINT "chk_volumes_reaped_reason" CHECK (("volumes"."status" = 'reaped') = ("volumes"."reaped_reason" IS NOT NULL));