ALTER TABLE "aliases" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "alias" text;--> statement-breakpoint
-- A conversation's name moves onto its row.
UPDATE "conversations" c SET "alias" = a."alias"
	FROM "aliases" a
	WHERE a."conversation_id" = c."id" AND a."user_id" = c."user_id" AND c."is_private";--> statement-breakpoint
-- Only the owner names a conversation, and only a private one. A name that
-- breaks this was not copied, so the file rolls back rather than drop it.
DO $$ BEGIN
	IF (SELECT count(*) FROM "aliases") <> (SELECT count(*) FROM "conversations" WHERE "alias" IS NOT NULL) THEN
		RAISE EXCEPTION 'aliases holds a name whose owner is not the owner of its private conversation';
	END IF;
END $$;--> statement-breakpoint
DROP TABLE "aliases" CASCADE;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_conversations_user_alias" ON "conversations" USING btree ("user_id","alias") WHERE alias IS NOT NULL;
