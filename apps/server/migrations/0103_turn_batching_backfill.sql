-- Each inbound's batching from the cursor (design/turn-batching.md → Backfill):
-- a pipeline stage's prompt is exempt; a chat row at or below the greatest
-- cursor of its conversation's chat replies is legacy; any other is pending.
-- The greatest cursor, not the newest reply's: an overlap can leave the newest
-- reply on a smaller cursor than an older one's.
UPDATE "inbound_messages" AS i SET "batch_status" = (CASE
  WHEN i."source" = 'pipeline' THEN 'exempt'
  WHEN i."id" <= (
    SELECT m."last_inbound_message_id"
    FROM "messages" AS m
    LEFT JOIN "inbound_messages" AS c ON c."id" = m."last_inbound_message_id"
    WHERE m."conversation_id" = i."conversation_id"
      AND m."role" = 'assistant'
      AND (c."source" IS NULL OR c."source" <> 'pipeline')
    ORDER BY m."last_inbound_message_id" DESC
    LIMIT 1
  ) THEN 'legacy'
  ELSE 'pending'
END)::"inbound_batch_status";
