CREATE TYPE "public"."coding_leftover_failure" AS ENUM('interrupted', 'no_identity', 'pull_request_unreadable', 'path', 'check_failed', 'delete_failed');--> statement-breakpoint
CREATE TYPE "public"."coding_leftover_kept_reason" AS ENUM('git_state', 'stash', 'staged', 'files', 'ignored_files', 'tag', 'commits');--> statement-breakpoint
CREATE TYPE "public"."coding_leftover_status" AS ENUM('waiting', 'removed', 'gone', 'kept');--> statement-breakpoint
CREATE TABLE "coding_leftovers" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"task_id" uuid NOT NULL,
	"status" "coding_leftover_status" NOT NULL,
	"kept_reason" "coding_leftover_kept_reason",
	"ended_seen_at" timestamp with time zone NOT NULL,
	"checked_at" timestamp with time zone,
	"failing_since" timestamp with time zone,
	"failing_reason" "coding_leftover_failure",
	"told_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "coding_leftovers_task_id_unique" UNIQUE("task_id"),
	CONSTRAINT "chk_coding_leftovers_reason_with_kept" CHECK (("coding_leftovers"."kept_reason" IS NOT NULL) = ("coding_leftovers"."status" = 'kept')),
	CONSTRAINT "chk_coding_leftovers_failing" CHECK (("coding_leftovers"."failing_since" IS NULL) = ("coding_leftovers"."failing_reason" IS NULL) AND ("coding_leftovers"."failing_since" IS NULL OR "coding_leftovers"."status" = 'waiting'))
);
--> statement-breakpoint
ALTER TABLE "coding_leftovers" ADD CONSTRAINT "coding_leftovers_task_id_coding_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."coding_tasks"("id") ON DELETE no action ON UPDATE no action;