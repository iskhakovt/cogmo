CREATE TYPE "public"."skill_draft_blocked_reason" AS ENUM('checks_refused', 'task_failed', 'task_cancelled', 'main_moved', 'denied', 'repo_unconfigured', 'sandbox_unavailable', 'commit_unavailable', 'register_unavailable', 'skill_exists', 'internal');--> statement-breakpoint
CREATE TYPE "public"."skill_draft_status" AS ENUM('specifying', 'authoring', 'registering', 'awaiting_approval', 'blocked', 'live', 'abandoned');--> statement-breakpoint
CREATE TABLE "skill_drafts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"skill_name" text NOT NULL,
	"owner_user_id" uuid NOT NULL,
	"channel_type" text NOT NULL,
	"platform_address" text NOT NULL,
	"status" "skill_draft_status" NOT NULL,
	"attempt" integer NOT NULL,
	"park_seq" integer NOT NULL,
	"spec" jsonb NOT NULL,
	"state" jsonb NOT NULL,
	"blocked_reason" "skill_draft_blocked_reason",
	"idempotency_key" text NOT NULL,
	"transitioned_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_skill_drafts_idempotency_key" UNIQUE("idempotency_key"),
	CONSTRAINT "chk_skill_drafts_state_status" CHECK ("skill_drafts"."state"->>'status' IS NOT DISTINCT FROM "skill_drafts"."status"::text),
	CONSTRAINT "chk_skill_drafts_blocked_reason" CHECK (("skill_drafts"."status" = 'blocked') = ("skill_drafts"."blocked_reason" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "skill_drafts" ADD CONSTRAINT "skill_drafts_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_skill_drafts_open_name" ON "skill_drafts" USING btree ("skill_name") WHERE status NOT IN ('live', 'abandoned');