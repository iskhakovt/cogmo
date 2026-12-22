/**
 * Migration 0121 gives each provider's key a secrets row of its own. Runs the
 * migration SQL against PGlite over providers seeded with the shared
 * `<name>_api_key` rows, and reads the keys back through the store.
 */

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { imageProviders, llmProviders } from "../agent/store/schema.js";
import { deriveMasterKey, generateMasterKey, parseMasterKey } from "../secrets/encryption.js";
import { imageProviderSecretName, llmProviderSecretName } from "../secrets/names.js";
import { DrizzleSecretsStore } from "../secrets/store/index.js";
import { secrets } from "../secrets/store/schema.js";
import { expectDefined } from "../test/assertions.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import type { Database, Transactor } from "./index.js";

const MIGRATION_SQL = await readFile(
  fileURLToPath(new URL("../../migrations/0121_namespace_provider_secrets.sql", import.meta.url)),
  "utf8",
);
const store = new DrizzleSecretsStore(
  deriveMasterKey(parseMasterKey(generateMasterKey()), "cogmo/secrets-at-rest/v1"),
);

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
beforeEach(() => truncateAll(db));
afterAll(() => close());

const put = (name: string, plaintext: string) =>
  tx((trx) => store.putSecret(trx, { name, plaintext, description: `about ${name}` }));

async function llm(name: string, secretId: string) {
  await db.insert(llmProviders).values({ name, type: "anthropic", secretId, attrs: {} });
}

async function image(name: string, type: "fal" | "venice", secretId: string) {
  const baseUrl = type === "fal" ? null : "https://images.test/v1";
  await db.insert(imageProviders).values({ name, type, baseUrl, secretId, attrs: {} });
}

async function migrate() {
  for (const statement of MIGRATION_SQL.split("--> statement-breakpoint")) {
    await db.execute(sql.raw(statement));
  }
}

/** The name of the row a provider points at, and the key it decrypts to. */
async function keyOf(table: typeof llmProviders | typeof imageProviders, provider: string) {
  const [row] = await db
    .select({ id: secrets.id, name: secrets.name, validatedAt: secrets.validatedAt })
    .from(table)
    .innerJoin(secrets, eq(secrets.id, table.secretId))
    .where(eq(table.name, provider));
  const { id, name, validatedAt } = expectDefined(row, provider);
  return {
    name,
    validated: validatedAt !== null,
    key: await tx((t) => store.getSecretById(t, id)),
  };
}

describe("migration 0121 — provider secret names", () => {
  it("moves each provider to a copy of its key and keeps the old rows", async () => {
    await llm("claude", (await put("claude_api_key", "key-claude")).id);
    await tx((trx) => store.markValidated(trx, "claude_api_key"));
    await image("venice", "venice", (await put("venice_api_key", "key-venice")).id);

    await migrate();

    expect(await keyOf(llmProviders, "claude")).toEqual({
      name: llmProviderSecretName("claude"),
      validated: true,
      key: "key-claude",
    });
    expect(await keyOf(imageProviders, "venice")).toEqual({
      name: imageProviderSecretName({ name: "venice", type: "venice" }),
      validated: false,
      key: "key-venice",
    });
    expect(await tx((trx) => store.getSecret(trx, "claude_api_key"))).toBe("key-claude");
    expect(await tx((trx) => store.getSecret(trx, "venice_api_key"))).toBe("key-venice");
  });

  it("separates an LLM and an image provider that shared a row", async () => {
    const shared = (await put("openai_api_key", "key-last-written")).id;
    await llm("openai", shared);
    await image("openai", "venice", shared);

    await migrate();
    await put(llmProviderSecretName("openai"), "key-rotated");

    expect((await keyOf(llmProviders, "openai")).key).toBe("key-rotated");
    expect((await keyOf(imageProviders, "openai")).key).toBe("key-last-written");
  });

  it("leaves the built-in fal provider on fal_api_key, and moves an LLM provider named fal off it", async () => {
    const shared = (await put("fal_api_key", "key-fal")).id;
    await image("fal", "fal", shared);
    await llm("fal", shared);

    await migrate();

    expect((await keyOf(imageProviders, "fal")).name).toBe("fal_api_key");
    expect((await keyOf(llmProviders, "fal")).name).toBe("llm_provider:fal");
  });

  it("leaves a provider pointed at a row of another name, even where its new name exists", async () => {
    const shared = (await put("shared-gateway", "key-gateway")).id;
    await llm("work", shared);
    await image("fal", "fal", shared);
    await put("llm_provider:work", "key-other");
    await put("image_provider:fal", "key-other");

    await migrate();

    expect((await keyOf(llmProviders, "work")).key).toBe("key-gateway");
    expect((await keyOf(imageProviders, "fal")).key).toBe("key-gateway");
    expect(await db.select().from(secrets)).toHaveLength(3);
  });

  it("leaves a provider on its row where its new name already holds the same encrypted value", async () => {
    const old = await put("claude_api_key", "key-claude");
    await llm("claude", old.id);
    const [row] = await db.select().from(secrets).where(eq(secrets.id, old.id));
    const { ciphertext, nonce } = expectDefined(row, "old row");
    await db.insert(secrets).values({ name: llmProviderSecretName("claude"), ciphertext, nonce });

    await migrate();

    expect((await keyOf(llmProviders, "claude")).name).toBe("claude_api_key");
  });

  it("keeps each provider's own key where an old row already has the new name", async () => {
    // A provider named `llm_provider:work` stored its key under the name `work_api_key` now takes.
    await llm("llm_provider:work", (await put("llm_provider:work_api_key", "key-odd")).id);
    await llm("work_api_key", (await put("work_api_key_api_key", "key-plain")).id);

    await migrate();

    expect((await keyOf(llmProviders, "llm_provider:work")).key).toBe("key-odd");
    expect((await keyOf(llmProviders, "work_api_key")).key).toBe("key-plain");
  });
});
