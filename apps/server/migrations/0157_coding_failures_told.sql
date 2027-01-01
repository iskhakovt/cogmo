ALTER TYPE "public"."notice_status" ADD VALUE 'unposted';--> statement-breakpoint
ALTER TABLE "notices" DROP CONSTRAINT "chk_notices_shown";--> statement-breakpoint
ALTER TABLE "coding_tasks" ADD COLUMN "profile_id" uuid;--> statement-breakpoint
ALTER TABLE "coding_tasks" ADD COLUMN "origin" text;--> statement-breakpoint
ALTER TABLE "coding_tasks" ADD CONSTRAINT "coding_tasks_profile_id_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coding_tasks" ADD CONSTRAINT "chk_coding_tasks_origin_of_profile" CHECK ("coding_tasks"."origin" IS NULL OR "coding_tasks"."profile_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "notices" ADD CONSTRAINT "chk_notices_shown" CHECK ("notices"."shown_message_id" IS NULL OR "notices"."status" NOT IN ('sending', 'skipped'));