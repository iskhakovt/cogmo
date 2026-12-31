CREATE TYPE "public"."pipeline_tools_notice" AS ENUM('owed', 'sent');--> statement-breakpoint
ALTER TABLE "pipeline_definitions" ADD COLUMN "tools_notice" "pipeline_tools_notice";--> statement-breakpoint
-- A stage without a tool list, or whose list holds a pattern, may have fewer
-- tools than when its version was activated. Its user is told once, for the
-- versions that can still run: the active ones, and those a run in flight holds.
UPDATE "pipeline_definitions" SET "tools_notice" = 'owed'
WHERE ("active" OR EXISTS (SELECT 1 FROM "pipeline_runs" r
		WHERE r."definition_id" = "pipeline_definitions"."id"
			AND r."status" NOT IN ('completed', 'failed', 'cancelled')))
	AND EXISTS (SELECT 1 FROM jsonb_array_elements("compiled"->'stages') s
		WHERE s->>'kind' = 'agentic' AND (s->'tools' IS NULL
			OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(s->'tools') t WHERE t !~ '^[A-Za-z0-9_.-]+$')));
