ALTER TABLE "steering_rules" DROP CONSTRAINT "steering_rules_contradicted_in_turn_id_turn_observations_id_fk";
--> statement-breakpoint
-- The turn that contradicted a rule is named by its first message instead of
-- the Observer's row for it. A failed attempt's message shares its turn's
-- cursor and isn't the turn's. A recorded turn with no such message keeps its
-- id, which the new foreign key refuses, so the file rolls back rather than
-- forget the contradiction.
UPDATE "steering_rules" SET "contradicted_in_turn_id" = COALESCE((
	SELECT m."id" FROM "turn_observations" o
		JOIN "messages" m ON m."conversation_id" = o."conversation_id" AND m."last_inbound_message_id" = o."turn_cursor"
		WHERE o."id" = "steering_rules"."contradicted_in_turn_id"
			AND NOT EXISTS (SELECT 1 FROM "turns" t WHERE t."user_message_id" = m."id"
				AND t."status" = 'failed' AND t."batch_source" IN ('user', 'scheduled'))
		ORDER BY m."id" LIMIT 1
), "contradicted_in_turn_id") WHERE "contradicted_in_turn_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "steering_rules" ADD CONSTRAINT "steering_rules_contradicted_in_turn_id_messages_id_fk" FOREIGN KEY ("contradicted_in_turn_id") REFERENCES "public"."messages"("id") ON DELETE set null ON UPDATE no action;
