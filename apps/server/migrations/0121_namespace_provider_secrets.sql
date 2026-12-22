-- Give each provider's key a row of its own: 'llm_provider:<name>' or
-- 'image_provider:<name>', where '<name>_api_key' could also be another
-- provider's row or a tool's. The encrypted value is copied as it is, and the
-- provider is pointed at the row the statement inserted: a provider on a row
-- of another name, or whose new name is taken, keeps the row it has.
-- The old rows stay: a skill, an MCP server or a tool may read one by name.
-- The built-in fal provider keeps 'fal_api_key', which its seed reads.
WITH moved AS (
  INSERT INTO "secrets" ("name", "ciphertext", "nonce", "description", "validated_at")
  SELECT 'llm_provider:' || p."name", s."ciphertext", s."nonce", s."description", s."validated_at"
  FROM "llm_providers" p
  JOIN "secrets" s ON s."id" = p."secret_id" AND s."name" = p."name" || '_api_key'
  ON CONFLICT ("name") DO NOTHING
  RETURNING "id", "name"
)
UPDATE "llm_providers" p SET "secret_id" = moved."id"
FROM moved WHERE moved."name" = 'llm_provider:' || p."name";
--> statement-breakpoint
WITH moved AS (
  INSERT INTO "secrets" ("name", "ciphertext", "nonce", "description", "validated_at")
  SELECT 'image_provider:' || p."name", s."ciphertext", s."nonce", s."description", s."validated_at"
  FROM "image_providers" p
  JOIN "secrets" s ON s."id" = p."secret_id" AND s."name" = p."name" || '_api_key'
  WHERE NOT (p."type" = 'fal' AND p."name" = 'fal')
  ON CONFLICT ("name") DO NOTHING
  RETURNING "id", "name"
)
UPDATE "image_providers" p SET "secret_id" = moved."id"
FROM moved WHERE moved."name" = 'image_provider:' || p."name";
