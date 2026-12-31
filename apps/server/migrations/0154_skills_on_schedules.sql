ALTER TABLE "skills" DROP CONSTRAINT "chk_skills_next_run_at_iff_schedule";--> statement-breakpoint
ALTER TABLE "skills" DROP CONSTRAINT "chk_skills_run_as_iff_live_schedule";--> statement-breakpoint
DROP INDEX "idx_skills_due";--> statement-breakpoint
ALTER TABLE "schedules" ALTER COLUMN "timezone" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "skills" ADD COLUMN "schedule_id" uuid;--> statement-breakpoint
-- Each scheduled skill's cron and cursor become a schedule, which takes the
-- skill's id. One that ran out holds its last fired slot as its cursor, and the
-- first tick switches it off; SQL can't tell it from one that goes on. No slot is recorded as dispatched: a fire owed before
-- this has no row, and its claim writes one.
INSERT INTO "schedules" ("id", "kind", "cron", "timezone", "next_run_at", "last_run_at", "last_dispatched_for", "enabled", "lateness", "created_at")
SELECT "id", 'recurring', "schedule", NULL, "next_run_at", "last_fired_at", NULL, true, '{"kind":"next_occurrence"}', "created_at" FROM "skills" WHERE "schedule" IS NOT NULL;--> statement-breakpoint
UPDATE "skills" SET "schedule_id" = "id" WHERE "schedule" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "skills" ADD CONSTRAINT "skills_schedule_id_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."schedules"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "skills" DROP COLUMN "schedule";--> statement-breakpoint
ALTER TABLE "skills" DROP COLUMN "next_run_at";--> statement-breakpoint
ALTER TABLE "skills" DROP COLUMN "last_fired_at";--> statement-breakpoint
ALTER TABLE "skills" ADD CONSTRAINT "uniq_skills_schedule" UNIQUE("schedule_id");--> statement-breakpoint
ALTER TABLE "skills" ADD CONSTRAINT "chk_skills_run_as_iff_live_schedule" CHECK (("skills"."schedule_id" IS NOT NULL AND NOT "skills"."disabled") = ("skills"."run_as_user_id" IS NOT NULL) AND ("skills"."schedule_id" IS NOT NULL AND NOT "skills"."disabled") = ("skills"."run_as_profile_id" IS NOT NULL));