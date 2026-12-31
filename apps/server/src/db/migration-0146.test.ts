/**
 * The `0146_turn_origins` migration marks the memories waiting to be classified
 * as of unknown origin: the class their profile has now may not be the one they
 * were staged under. Runs the committed file over rows in the shape before it.
 */

import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pendingMemories, turnOrigins } from "../agent/store/schema.js";
import { applyFirstMigrations, migrationIndex } from "../test/pending-migration.js";
import type { Database } from "./index.js";
import * as schema from "./schemas.js";

const BEFORE = migrationIndex("0146_turn_origins");

let client: PGlite;
let db: Database;

beforeEach(async () => {
  client = new PGlite();
  await applyFirstMigrations(client, BEFORE);
  db = drizzle({ client, schema });
}, 60_000);

afterEach(async () => {
  await client.close();
});

describe("migration 0146", { timeout: 30_000 }, () => {
  it("takes no waiting memory's origin from the class its profile has now", async () => {
    await db.execute(sql`
      WITH u AS (INSERT INTO users DEFAULT VALUES RETURNING id),
      c AS (
        INSERT INTO profile_classes (user_id, name, description, restricted)
        SELECT id, 'open', 'd', false FROM u RETURNING user_id, name
      ),
      p AS (
        INSERT INTO profiles (user_id, name, base_prompt, model, tool_set, profile_class)
        SELECT user_id, 'classed', '', 'm', '{}', name FROM c RETURNING id, user_id
      )
      INSERT INTO pending_memories (user_id, profile_id, content, source)
      SELECT user_id, id, 'of a class', 'live_retain'::pending_memory_source FROM p
      UNION ALL SELECT user_id, NULL, 'of nobody', 'live_retain' FROM p
    `);

    await applyFirstMigrations(client, BEFORE + 1);

    const rows = await db
      .select({ origin: pendingMemories.origin, profileClass: pendingMemories.profileClass })
      .from(pendingMemories);
    expect(rows).toEqual([
      { origin: "unknown", profileClass: null },
      { origin: "unknown", profileClass: null },
    ]);
    // No turn from before it says whose words it holds.
    expect(await db.select().from(turnOrigins)).toEqual([]);
  });
});
