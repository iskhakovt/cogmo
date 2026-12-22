-- Give each provider's key a row of its own: 'llm_provider:<name>' or
-- 'image_provider:<name>', where '<name>_api_key' could also be another
-- provider's row or a tool's. The encrypted value is copied as it is, and the
-- provider is pointed at the copy. The old rows stay: a skill, an MCP server or
-- a tool may read one by name. The built-in fal provider keeps 'fal_api_key',
-- which its seed reads.
INSERT INTO "secrets" ("name", "ciphertext", "nonce", "description", "validated_at")
SELECT 'llm_provider:' || p."name", s."ciphertext", s."nonce", s."description", s."validated_at"
FROM "llm_providers" p
JOIN "secrets" s ON s."id" = p."secret_id" AND s."name" = p."name" || '_api_key';
--> statement-breakpoint
UPDATE "llm_providers" p SET "secret_id" = s."id"
FROM "secrets" s WHERE s."name" = 'llm_provider:' || p."name";
--> statement-breakpoint
INSERT INTO "secrets" ("name", "ciphertext", "nonce", "description", "validated_at")
SELECT 'image_provider:' || p."name", s."ciphertext", s."nonce", s."description", s."validated_at"
FROM "image_providers" p
JOIN "secrets" s ON s."id" = p."secret_id" AND s."name" = p."name" || '_api_key'
WHERE NOT (p."type" = 'fal' AND p."name" = 'fal');
--> statement-breakpoint
UPDATE "image_providers" p SET "secret_id" = s."id"
FROM "secrets" s WHERE s."name" = 'image_provider:' || p."name";
