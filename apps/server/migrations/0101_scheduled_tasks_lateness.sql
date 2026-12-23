ALTER TABLE "scheduled_tasks" ALTER COLUMN "lateness" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "scheduled_tasks" DROP COLUMN "catchup_missed";--> statement-breakpoint
ALTER TABLE "scheduled_tasks" ADD CONSTRAINT "chk_scheduled_tasks_lateness" CHECK ("scheduled_tasks"."kind" = 'recurring' OR "scheduled_tasks"."lateness"->>'kind' <> 'next_occurrence');