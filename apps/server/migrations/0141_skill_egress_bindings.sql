ALTER TYPE "public"."skill_egress_failure_reason" ADD VALUE 'credential_unavailable' BEFORE 'not_http';--> statement-breakpoint
ALTER TABLE "skill_egress" ADD COLUMN "bindings" jsonb;