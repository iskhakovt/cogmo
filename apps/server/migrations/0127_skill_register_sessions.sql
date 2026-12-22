CREATE TYPE "public"."skill_register_phase" AS ENUM('register_install', 'register_code', 'done');--> statement-breakpoint
ALTER TYPE "public"."skill_egress_class" ADD VALUE 'verify_install';--> statement-breakpoint
ALTER TYPE "public"."skill_egress_class" ADD VALUE 'verify_code';--> statement-breakpoint
CREATE TABLE "skill_register_sessions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"skill_name" text NOT NULL,
	"tip_sha" text NOT NULL,
	"phase" "skill_register_phase" NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "skill_egress" ALTER COLUMN "run_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "skill_egress" ADD COLUMN "register_session_id" uuid;--> statement-breakpoint
ALTER TABLE "skill_egress" ADD CONSTRAINT "skill_egress_register_session_id_skill_register_sessions_id_fk" FOREIGN KEY ("register_session_id") REFERENCES "public"."skill_register_sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_skill_egress_register_session_id" ON "skill_egress" USING btree ("register_session_id");--> statement-breakpoint
ALTER TABLE "skill_egress" ADD CONSTRAINT "chk_skill_egress_subject" CHECK (num_nonnulls("skill_egress"."run_id", "skill_egress"."register_session_id") = 1);--> statement-breakpoint
ALTER TABLE "skill_egress" ADD CONSTRAINT "chk_skill_egress_class_subject" CHECK (("skill_egress"."credential_class" IN ('run', 'populate')) = ("skill_egress"."run_id" IS NOT NULL));