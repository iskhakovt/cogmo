/**
 * The `0150_contradicted_by_message` migration names the turn that contradicted
 * a rule by its first message. Runs the committed file over rows in the shape
 * before it.
 */

import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { steeringRules } from "../agent/store/schema.js";
import { applyFirstMigrations, migrationIndex } from "../test/pending-migration.js";
import type { Database } from "./index.js";
import * as schema from "./schemas.js";

const BEFORE = migrationIndex("0150_contradicted_by_message");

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

/** A turn with a failed attempt beside it, and a rule in each state it can have touched. */
async function seed(): Promise<void> {
  await db.execute(sql`
    WITH u AS (INSERT INTO users DEFAULT VALUES RETURNING id),
    p AS (
      INSERT INTO profiles (name, base_prompt, model, tool_set)
      VALUES ('main', '', 'm', '{}') RETURNING id
    ),
    c AS (
      INSERT INTO conversations (user_id, profile_id, is_private)
      SELECT u.id, p.id, true FROM u, p RETURNING id
    ),
    o AS (
      INSERT INTO turn_observations
        (conversation_id, turn_cursor, turn_kind, phase, status, attempts, updated_at)
      SELECT c.id, uuidv7(), 'chat', 'corrections', 'applied', 0, now()
      FROM c
      RETURNING id, conversation_id, turn_cursor
    ),
    m AS (
      INSERT INTO messages
        (id, conversation_id, role, content, profile_id, model, last_inbound_message_id, output_tokens)
      SELECT r.id::uuid, o.conversation_id, r.role::message_role, to_jsonb(r.content), p.id, 'm',
        o.turn_cursor, -1
      FROM o, p, (VALUES
        ('01900000-0000-7000-8000-000000000001', 'user', 'failed attempt'),
        ('01900000-0000-7000-8000-000000000002', 'user', 'first'),
        ('01900000-0000-7000-8000-000000000003', 'assistant', 'answer')
      ) AS r (id, role, content)
      RETURNING id, conversation_id, last_inbound_message_id, content
    ),
    t AS (
      INSERT INTO turns
        (execution_key, conversation_id, status, failure_kind, batch_source, inbound_ids,
         deferred_ids, settlement_wake, user_message_id, pauses)
      SELECT 'k', conversation_id, 'failed', 'internal', 'user',
        ARRAY[last_inbound_message_id], '{}', 'none', id, 0
      FROM m WHERE content = '"failed attempt"'
    )
    INSERT INTO steering_rules
      (rule, category, status, source, priority, observation_count, stated_at,
       contradicted_in_turn_id, retracted_at, retired_reason)
    SELECT r.rule, 'style', r.status::steering_rule_status, 'correction', 100, 1,
      '2026-01-01T00:00:00Z',
      CASE WHEN r.contradicted THEN (SELECT id FROM o) END,
      CASE WHEN r.status = 'retired' THEN '2026-03-03T00:00:00Z'::timestamptz END,
      CASE WHEN r.status = 'retired' THEN 'contradicted'::steering_rule_retired_reason END
    FROM (VALUES
      ('live', 'live', false),
      ('learning', 'learning', true),
      ('retired', 'retired', true)
    ) AS r (rule, status, contradicted)`);
}

async function allRules() {
  return (await client.query("SELECT to_jsonb(r) AS rule FROM steering_rules r ORDER BY rule"))
    .rows;
}

it("names the turn by its first message, not a failed attempt's or its answer, and keeps the rest", async () => {
  await seed();
  const everythingElse = async () =>
    (
      await client.query(
        "SELECT to_jsonb(r) - 'contradicted_in_turn_id' AS rest FROM steering_rules r ORDER BY rule",
      )
    ).rows;
  const before = await everythingElse();

  await applyFirstMigrations(client, BEFORE + 1);

  const rows = await db
    .select({ rule: steeringRules.rule, contradictedIn: steeringRules.contradictedInTurnId })
    .from(steeringRules);
  const first = "01900000-0000-7000-8000-000000000002";
  expect(Object.fromEntries(rows.map((r) => [r.rule, r.contradictedIn]))).toEqual({
    live: null,
    learning: first,
    retired: first,
  });
  expect(await everythingElse()).toEqual(before);
}, 30_000);

it("rolls back, keeping every contradiction, when a recorded turn has no message of its own", async () => {
  await seed();
  await db.execute(sql`DELETE FROM messages WHERE content <> '"failed attempt"'`);
  const before = await allRules();

  await expect(applyFirstMigrations(client, BEFORE + 1)).rejects.toThrow();

  expect(await allRules()).toEqual(before);
}, 30_000);
