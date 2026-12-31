ALTER TYPE "public"."scheduled_task_fire_skip_reason" RENAME TO "schedule_fire_skip_reason";--> statement-breakpoint
ALTER TYPE "public"."scheduled_task_fire_status" RENAME TO "schedule_fire_status";--> statement-breakpoint
CREATE TABLE "schedules" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"kind" "schedule_kind" NOT NULL,
	"cron" text,
	"timezone" text NOT NULL,
	"next_run_at" timestamp with time zone NOT NULL,
	"last_run_at" timestamp with time zone,
	"last_dispatched_for" timestamp with time zone,
	"enabled" boolean NOT NULL,
	"lateness" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_schedules_cron" CHECK (("schedules"."kind" <> 'recurring' OR "schedules"."cron" IS NOT NULL) AND ("schedules"."kind" <> 'one_off' OR "schedules"."cron" IS NULL)),
	CONSTRAINT "chk_schedules_lateness" CHECK ("schedules"."kind" = 'recurring' OR "schedules"."lateness"->>'kind' <> 'next_occurrence')
);
--> statement-breakpoint
ALTER TABLE "scheduled_task_fires" RENAME TO "schedule_fires";--> statement-breakpoint
ALTER TABLE "schedule_fires" RENAME COLUMN "task_id" TO "schedule_id";--> statement-breakpoint
ALTER TABLE "schedule_fires" DROP CONSTRAINT "uq_scheduled_task_fires_slot";--> statement-breakpoint
ALTER TABLE "schedule_fires" DROP CONSTRAINT "chk_scheduled_task_fires_skip_reason";--> statement-breakpoint
ALTER TABLE "schedule_fires" DROP CONSTRAINT "chk_scheduled_task_fires_resolved";--> statement-breakpoint
ALTER TABLE "schedule_fires" DROP CONSTRAINT "chk_scheduled_task_fires_missed_slots";--> statement-breakpoint
ALTER TABLE "scheduled_tasks" DROP CONSTRAINT "chk_scheduled_tasks_cron";--> statement-breakpoint
ALTER TABLE "scheduled_tasks" DROP CONSTRAINT "chk_scheduled_tasks_lateness";--> statement-breakpoint
ALTER TABLE "schedule_fires" DROP CONSTRAINT "scheduled_task_fires_task_id_scheduled_tasks_id_fk";
--> statement-breakpoint
DROP INDEX "scheduled_task_fires_owed_idx";--> statement-breakpoint
DROP INDEX "idx_scheduled_tasks_due";--> statement-breakpoint
ALTER TABLE "scheduled_tasks" ADD COLUMN "schedule_id" uuid;--> statement-breakpoint
-- Each task's cadence, cursor and watermark become its schedule. The schedule
-- takes the task's id, which its fires already hold in "schedule_id".
INSERT INTO "schedules" ("id", "kind", "cron", "timezone", "next_run_at", "last_run_at", "last_dispatched_for", "enabled", "lateness", "created_at")
SELECT "id", "kind", "cron", "timezone", "next_run_at", "last_run_at", "last_dispatched_for", "enabled", "lateness", "created_at" FROM "scheduled_tasks";--> statement-breakpoint
UPDATE "scheduled_tasks" SET "schedule_id" = "id";--> statement-breakpoint
ALTER TABLE "scheduled_tasks" ALTER COLUMN "schedule_id" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_schedules_due" ON "schedules" USING btree ("enabled","next_run_at");--> statement-breakpoint
ALTER TABLE "schedule_fires" ADD CONSTRAINT "schedule_fires_schedule_id_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."schedules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scheduled_tasks" ADD CONSTRAINT "scheduled_tasks_schedule_id_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."schedules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "schedule_fires_owed_idx" ON "schedule_fires" USING btree ("created_at") WHERE status = 'owed';--> statement-breakpoint
ALTER TABLE "scheduled_tasks" DROP COLUMN "kind";--> statement-breakpoint
ALTER TABLE "scheduled_tasks" DROP COLUMN "cron";--> statement-breakpoint
ALTER TABLE "scheduled_tasks" DROP COLUMN "timezone";--> statement-breakpoint
ALTER TABLE "scheduled_tasks" DROP COLUMN "next_run_at";--> statement-breakpoint
ALTER TABLE "scheduled_tasks" DROP COLUMN "last_run_at";--> statement-breakpoint
ALTER TABLE "scheduled_tasks" DROP COLUMN "last_dispatched_for";--> statement-breakpoint
ALTER TABLE "scheduled_tasks" DROP COLUMN "enabled";--> statement-breakpoint
ALTER TABLE "scheduled_tasks" DROP COLUMN "lateness";--> statement-breakpoint
ALTER TABLE "schedule_fires" ADD CONSTRAINT "uq_schedule_fires_slot" UNIQUE("schedule_id","scheduled_for");--> statement-breakpoint
ALTER TABLE "scheduled_tasks" ADD CONSTRAINT "uniq_scheduled_tasks_schedule" UNIQUE("schedule_id");--> statement-breakpoint
ALTER TABLE "schedule_fires" ADD CONSTRAINT "chk_schedule_fires_skip_reason" CHECK (("schedule_fires"."status" = 'skipped') = ("schedule_fires"."skip_reason" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "schedule_fires" ADD CONSTRAINT "chk_schedule_fires_resolved" CHECK (("schedule_fires"."status" <> 'owed') = ("schedule_fires"."resolved_at" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "schedule_fires" ADD CONSTRAINT "chk_schedule_fires_missed_slots" CHECK ("schedule_fires"."missed_slots" >= 0 AND "schedule_fires"."missed_slots" <= 1000);