CREATE TYPE "public"."sandbox_object_kind" AS ENUM('network', 'volume');--> statement-breakpoint
CREATE TYPE "public"."sandbox_object_status" AS ENUM('created', 'reaped');--> statement-breakpoint
CREATE TABLE "sandbox_objects" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"kind" "sandbox_object_kind" NOT NULL,
	"docker_id" text NOT NULL,
	"parent_id" uuid,
	"root_task_id" uuid NOT NULL,
	"depth" integer NOT NULL,
	"labels" jsonb NOT NULL,
	"status" "sandbox_object_status" NOT NULL,
	"reaped_reason" "sandbox_object_reaped_reason",
	"ttl_expires_at" timestamp with time zone NOT NULL,
	"instance_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_sandbox_objects_reaped_reason" CHECK (("sandbox_objects"."status" = 'reaped') = ("sandbox_objects"."reaped_reason" IS NOT NULL))
);
--> statement-breakpoint
-- Rows move with their ids, lineage, status and reasons. The lock keeps a row
-- written during the copy from going with the old tables.
LOCK TABLE "networks", "volumes" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
INSERT INTO "sandbox_objects" ("id", "kind", "docker_id", "parent_id", "root_task_id", "depth", "labels", "status", "reaped_reason", "ttl_expires_at", "instance_id", "created_at")
	SELECT "id", 'network', "docker_id", "parent_id", "root_task_id", "depth", "labels", "status"::text::"sandbox_object_status", "reaped_reason", "ttl_expires_at", "instance_id", "created_at"
	FROM "networks";--> statement-breakpoint
INSERT INTO "sandbox_objects" ("id", "kind", "docker_id", "parent_id", "root_task_id", "depth", "labels", "status", "reaped_reason", "ttl_expires_at", "instance_id", "created_at")
	SELECT "id", 'volume', "docker_id", "parent_id", "root_task_id", "depth", "labels", "status"::text::"sandbox_object_status", "reaped_reason", "ttl_expires_at", "instance_id", "created_at"
	FROM "volumes";--> statement-breakpoint
DROP TABLE "networks" CASCADE;--> statement-breakpoint
DROP TABLE "volumes" CASCADE;--> statement-breakpoint
ALTER TABLE "sandbox_objects" ADD CONSTRAINT "sandbox_objects_parent_id_containers_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."containers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandbox_objects" ADD CONSTRAINT "sandbox_objects_instance_id_cogmo_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."cogmo_instances"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_sandbox_objects_instance_id" ON "sandbox_objects" USING btree ("instance_id");--> statement-breakpoint
CREATE INDEX "idx_sandbox_objects_root_task_id" ON "sandbox_objects" USING btree ("root_task_id");--> statement-breakpoint
CREATE INDEX "idx_sandbox_objects_status_ttl" ON "sandbox_objects" USING btree ("status","ttl_expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_sandbox_objects_network" ON "sandbox_objects" USING btree ("docker_id") WHERE kind = 'network';--> statement-breakpoint
CREATE UNIQUE INDEX "uq_sandbox_objects_created_volume" ON "sandbox_objects" USING btree ("docker_id") WHERE kind = 'volume' AND status = 'created';--> statement-breakpoint
DROP TYPE "public"."network_status";--> statement-breakpoint
DROP TYPE "public"."volume_status";