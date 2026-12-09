CREATE TYPE "public"."scheduled_task_fire_skip_reason" AS ENUM('expired', 'superseded', 'no_reachable_channel', 'discarded');--> statement-breakpoint
CREATE TYPE "public"."scheduled_task_fire_status" AS ENUM('owed', 'dispatched', 'skipped');--> statement-breakpoint
CREATE TABLE "scheduled_task_fires" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"task_id" uuid NOT NULL,
	"scheduled_for" timestamp with time zone NOT NULL,
	"missed_slots" integer NOT NULL,
	"status" "scheduled_task_fire_status" NOT NULL,
	"expires_at" timestamp with time zone,
	"skip_reason" "scheduled_task_fire_skip_reason",
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_scheduled_task_fires_slot" UNIQUE("task_id","scheduled_for"),
	CONSTRAINT "chk_scheduled_task_fires_skip_reason" CHECK (("scheduled_task_fires"."status" = 'skipped') = ("scheduled_task_fires"."skip_reason" IS NOT NULL)),
	CONSTRAINT "chk_scheduled_task_fires_resolved" CHECK (("scheduled_task_fires"."status" <> 'owed') = ("scheduled_task_fires"."resolved_at" IS NOT NULL)),
	CONSTRAINT "chk_scheduled_task_fires_missed_slots" CHECK ("scheduled_task_fires"."missed_slots" >= 0 AND "scheduled_task_fires"."missed_slots" <= 1000)
);
--> statement-breakpoint
ALTER TABLE "scheduled_tasks" ADD COLUMN "last_dispatched_for" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "scheduled_task_fires" ADD CONSTRAINT "scheduled_task_fires_task_id_scheduled_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."scheduled_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "scheduled_task_fires_owed_idx" ON "scheduled_task_fires" USING btree ("created_at") WHERE status = 'owed';--> statement-breakpoint
-- A one-off that has fired is never due again; disable any an enable re-armed.
UPDATE "scheduled_tasks" SET "enabled" = false WHERE "kind" = 'one_off' AND "last_run_at" IS NOT NULL;
