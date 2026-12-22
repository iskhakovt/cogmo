ALTER TYPE "public"."coding_task_failure_reason" ADD VALUE 'install_failed' BEFORE 'verify_failed';--> statement-breakpoint
ALTER TABLE "coding_repos" ADD COLUMN "verify_install_command" text;--> statement-breakpoint
ALTER TABLE "coding_repos" ADD COLUMN "author_runs_code" boolean;--> statement-breakpoint
-- Every repo's author has had a shell. The skills repo's gets none from here
-- on: nobody reads a drafted skill before its tests run.
UPDATE "coding_repos" SET "author_runs_code" = ("name" <> 'skills');--> statement-breakpoint
ALTER TABLE "coding_repos" ALTER COLUMN "author_runs_code" SET NOT NULL;
