CREATE TYPE "public"."llm_effort" AS ENUM('low', 'medium', 'high', 'xhigh', 'max');--> statement-breakpoint
ALTER TABLE "model_providers" ADD COLUMN "effort" "llm_effort";