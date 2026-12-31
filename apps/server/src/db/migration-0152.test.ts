/**
 * The `0152_conversation_alias` migration moves each conversation's name from
 * the `aliases` table onto its row. Runs the committed file over rows in the
 * shape before it.
 */

import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { DrizzleAgentStore } from "../agent/store/index.js";
import { applyFirstMigrations, migrationIndex } from "../test/pending-migration.js";
import { executeRowsSchema } from "./helpers.js";
import type { Database } from "./index.js";
import * as schema from "./schemas.js";
import { transactor } from "./transactor.js";

const BEFORE = migrationIndex("0152_conversation_alias");
const IdRows = executeRowsSchema(z.object({ id: z.string() }));

let client: PGlite;
let db: Database;
let profileId: string;

beforeEach(async () => {
  client = new PGlite();
  await applyFirstMigrations(client, BEFORE);
  db = drizzle({ client, schema });
  profileId = await insertedId(sql`
    INSERT INTO profiles (name, base_prompt, model, tool_set)
    VALUES ('main', '', 'm', '{}') RETURNING id
  `);
}, 60_000);

afterEach(async () => {
  await client.close();
});

async function insertedId(query: ReturnType<typeof sql>): Promise<string> {
  const [row] = IdRows.parse(await db.execute(query));
  if (row === undefined) throw new Error("nothing inserted");
  return row.id;
}

const user = () => insertedId(sql`INSERT INTO users DEFAULT VALUES RETURNING id`);

const conversation = (userId: string, isPrivate = true) =>
  insertedId(sql`
    INSERT INTO conversations (user_id, profile_id, is_private)
    VALUES (${userId}, ${profileId}, ${isPrivate}) RETURNING id
  `);

const name = (userId: string, conversationId: string, alias: string) =>
  insertedId(sql`
    INSERT INTO aliases (user_id, conversation_id, alias)
    VALUES (${userId}, ${conversationId}, ${alias}) RETURNING id
  `);

describe("the conversation_alias migration", { timeout: 30_000 }, () => {
  it("keeps every name on its conversation, two users' equal ones included", async () => {
    const [ann, bob] = [await user(), await user()];
    const annsWork = await conversation(ann);
    const annsHome = await conversation(ann);
    const annsPlain = await conversation(ann);
    const bobsWork = await conversation(bob);
    await name(ann, annsWork, "work");
    await name(ann, annsHome, "home");
    await name(bob, bobsWork, "work");

    await applyFirstMigrations(client, BEFORE + 1);

    const store = new DrizzleAgentStore();
    await transactor(db)(async (tx) => {
      const find = (userId: string, alias: string) =>
        store.findConversationByAlias(tx, userId, alias);
      expect(await find(ann, "work")).toEqual({ conversationId: annsWork });
      expect(await find(ann, "home")).toEqual({ conversationId: annsHome });
      expect(await find(bob, "work")).toEqual({ conversationId: bobsWork });
      expect(await store.getAliasForConversation(tx, ann, annsPlain)).toBeUndefined();
    });
  });

  it.each([
    { what: "another user's conversation", isPrivate: true, own: false },
    { what: "a conversation that isn't private", isPrivate: false, own: true },
  ])("stops, changing nothing, at a name on $what", async ({ isPrivate, own }) => {
    const [ann, bob] = [await user(), await user()];
    await name(own ? ann : bob, await conversation(ann, isPrivate), "work");

    await expect(applyFirstMigrations(client, BEFORE + 1)).rejects.toThrow();

    const kept = await client.query("SELECT alias FROM aliases");
    expect(kept.rows).toEqual([{ alias: "work" }]);
  });
});
