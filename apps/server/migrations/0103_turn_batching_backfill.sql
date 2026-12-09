-- Each inbound's batching from the cursor (design/turn-batching.md → Backfill):
-- a pipeline stage's prompt is exempt; a chat row at or below the greatest
-- cursor of its conversation's chat replies is legacy; any other is pending.
-- The greatest cursor, not the newest reply's: an overlap can leave the newest
-- reply on a smaller cursor than an older one's. One scan of the replies,
-- grouped per conversation; `max` has no uuid aggregate, so it runs on text,
-- whose order is the uuid's for the canonical lowercase form Postgres prints.
WITH "covers" AS (
  SELECT m."conversation_id", max(m."last_inbound_message_id"::text)::uuid AS "cursor"
  FROM "messages" AS m
  LEFT JOIN "inbound_messages" AS c ON c."id" = m."last_inbound_message_id"
  WHERE m."role" = 'assistant'
    AND (c."source" IS NULL OR c."source" <> 'pipeline')
  GROUP BY m."conversation_id"
)
UPDATE "inbound_messages" AS i SET "batch_status" = (CASE
  WHEN i."source" = 'pipeline' THEN 'exempt'
  WHEN v."cursor" IS NOT NULL AND i."id" <= v."cursor" THEN 'legacy'
  ELSE 'pending'
END)::"inbound_batch_status"
FROM "inbound_messages" AS j
LEFT JOIN "covers" AS v ON v."conversation_id" = j."conversation_id"
WHERE j."id" = i."id";
