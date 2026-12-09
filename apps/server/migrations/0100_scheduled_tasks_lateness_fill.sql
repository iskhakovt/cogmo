ALTER TABLE "scheduled_tasks" ADD COLUMN "lateness" jsonb;--> statement-breakpoint
-- Recurring tasks take the next-occurrence deadline; one-offs and catch-up tasks have no cutoff.
UPDATE "scheduled_tasks" SET "lateness" = CASE
  WHEN "kind" = 'recurring' AND NOT "catchup_missed" THEN '{"kind":"next_occurrence"}'::jsonb
  ELSE '{"kind":"none"}'::jsonb
END;
