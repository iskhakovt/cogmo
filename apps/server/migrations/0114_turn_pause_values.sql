CREATE TYPE "public"."turn_pause_reason" AS ENUM('auth', 'billing', 'provider_unavailable', 'timed_out');--> statement-breakpoint
ALTER TYPE "public"."turn_status" ADD VALUE 'paused';--> statement-breakpoint
ALTER TABLE "turns" ADD COLUMN "pause_reason" "turn_pause_reason";