ALTER TABLE "steering_rules" DROP CONSTRAINT "chk_steering_rules_lifecycle";--> statement-breakpoint
ALTER TABLE "steering_rules" ADD COLUMN "origin" text;--> statement-breakpoint
-- A correction was written in the transaction that moved its turn to applied, so the two share
-- their now(). That names its user and the turn's messages: what each has on record, or, on a
-- message older than the record, the class its profile has today. Where they differ, or nothing
-- says, the origin stays unknown.
WITH words AS (
  SELECT r."id" AS rule_id, o."id" AS turn_id, c."user_id", m."id" AS message_id,
    m."role" = 'user' AND NOT (jsonb_typeof(m."content") = 'array' AND m."content" @? '$[*] ? (@.type == "tool_result" || @.harness == "continuation" || @.harness == "volume_nudge" || @.harness == "truncation_notice" || @.harness == "interrupt_notice")') AS opens,
    coalesce(m."origin", CASE
      WHEN p."user_id" <> c."user_id" THEN NULL
      WHEN p."profile_class" IS NULL THEN 'origin:unclassed'
      ELSE 'profile_class:' || p."profile_class"
    END) AS origin
  FROM "steering_rules" r
  JOIN "turn_observations" o
    ON o."updated_at" = r."created_at" AND o."phase" = 'corrections' AND o."status" = 'applied'
  JOIN "conversations" c ON c."id" = o."conversation_id"
  LEFT JOIN "messages" m
    ON m."conversation_id" = o."conversation_id" AND m."last_inbound_message_id" = o."turn_cursor"
  LEFT JOIN "profiles" p ON p."id" = m."profile_id"
  WHERE r."source" = 'correction'
), turns AS (
  SELECT rule_id, turn_id, user_id,
    CASE WHEN bool_or(opens) AND count(origin) = count(*) AND count(DISTINCT origin) = 1
      THEN min(origin) END AS origin
  FROM words GROUP BY rule_id, turn_id, user_id
), placed AS (
  SELECT rule_id, (array_agg(user_id))[1] AS user_id,
    CASE WHEN count(origin) = count(*) AND count(DISTINCT origin) = 1 THEN min(origin) END AS origin
  FROM turns GROUP BY rule_id HAVING count(DISTINCT user_id) = 1
)
UPDATE "steering_rules" r SET "user_id" = placed.user_id, "origin" = placed.origin
FROM placed WHERE placed.rule_id = r."id";--> statement-breakpoint
-- Any other learned rule is the one user's, where there is only one. Its class stays unknown.
UPDATE "steering_rules" SET "user_id" = (SELECT "id" FROM "users")
WHERE "source" IN ('correction', 'evolution') AND "user_id" IS NULL AND (SELECT count(*) FROM "users") = 1;--> statement-breakpoint
ALTER TABLE "steering_rules" ADD CONSTRAINT "chk_steering_rules_lifecycle" CHECK ((("steering_rules"."status" = 'retired') = ("steering_rules"."retracted_at" IS NOT NULL))
        AND (("steering_rules"."status" = 'retired') = ("steering_rules"."retired_reason" IS NOT NULL))
        AND ("steering_rules"."contradicted_in_turn_id" IS NULL OR "steering_rules"."status" IN ('learning', 'retired'))
        AND ("steering_rules"."status" <> 'learning' OR "steering_rules"."source" IN ('correction', 'evolution'))
        AND ("steering_rules"."status" <> 'disabled' OR "steering_rules"."source" IN ('manual', 'seed'))
        AND ("steering_rules"."source" <> 'instruction' OR "steering_rules"."user_id" IS NOT NULL)
        AND ("steering_rules"."user_id" IS NULL OR "steering_rules"."source" IN ('instruction', 'correction', 'evolution'))
        AND ("steering_rules"."origin" IS NULL OR ("steering_rules"."source" <> 'instruction' AND "steering_rules"."user_id" IS NOT NULL
          AND ("steering_rules"."origin" = 'origin:unclassed' OR "steering_rules"."origin" LIKE 'profile_class:_%')))
        AND (("steering_rules"."source" = 'instruction') = ("steering_rules"."quote" IS NOT NULL)));